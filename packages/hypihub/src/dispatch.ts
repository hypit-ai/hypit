import type { JsonValue } from "@hypit/execution";
import type {
  BackendCollection, BackendDeferred, BackendFailure, BackendOutputs, BackendOutputWriter, BackendPending, BackendPoll,
  BackendReceipt,
} from "@hypit/execution/backend";
import { failed, record, rejectedSubmission, transient, type HypiHubClient } from "./client.js";
import { HypiHubHttpError, HypiHubServiceError, hypiHubJobFailure } from "./errors.js";

export type OrderedJobAsset = {
  readonly asset: Readonly<Record<string, unknown>>;
  readonly ordinal: number;
};

export const isJobComplete = (status: unknown): boolean => status === "completed" || status === "succeeded";
export const isJobCancelled = (status: unknown): boolean => status === "cancelled" || status === "canceled";
export const isJobActive = (status: unknown): boolean =>
  status === "queued" || status === "running" || status === "in_progress";

export function jobPath(jobId: string): string {
  return `/jobs/${encodeURIComponent(jobId)}`;
}

/** Check whether a remote HypiHub job or direct recovery attempt exceeded `operationTimeout`. */
export function checkJobDeadline(
  client: HypiHubClient,
  receipt: BackendReceipt,
  label: string,
  code: string,
  timeoutMessage: string,
): BackendFailure | undefined {
  const startedAt = record(receipt.resume, label).startedAt;
  if (typeof startedAt !== "number" || !Number.isSafeInteger(startedAt)) {
    throw new Error(`Invalid HypiHub ${label} start time.`);
  }
  return Date.now() - startedAt >= client.operationTimeout
    ? failed(new Error(timeoutMessage), code)
    : undefined;
}

/**
 * Shared pre-submission wrapper for job and direct routes: checks per-model 429 cooldown,
 * executes preparation (catalogue lookup, `verifyOffering`, input upload, body serialization),
 * and converts retryable 429 responses into bounded deferrals.
 */
export async function prepareHypiHubSubmission<Prepared>(
  client: HypiHubClient,
  capabilityId: string,
  invocation: string,
  signal: AbortSignal,
  prepare: () => Promise<Prepared>,
): Promise<{ readonly ok: true; readonly value: Prepared } | { readonly ok: false; readonly result: BackendDeferred | BackendFailure }> {
  const cooldown = client.submissionCooldown(capabilityId);
  if (cooldown !== undefined) return { ok: false, result: cooldown };
  try {
    return { ok: true, value: await prepare() };
  } catch (error) {
    signal.throwIfAborted();
    const deferred = client.deferSubmission(invocation, capabilityId, error);
    if (deferred !== undefined) return { ok: false, result: deferred };
    client.clearSubmissionRetry(invocation);
    return { ok: false, result: failed(error, "hypihub-prepare-failed") };
  }
}

/**
 * Shared HTTP submission wrapper for job and direct routes: converts unacknowledged HTTP 429
 * into bounded deferrals, maps 4xx rejections to `BackendFailure`, and clears retry state on success.
 */
export async function dispatchHypiHubRequest<Result>(
  client: HypiHubClient,
  capabilityId: string,
  invocation: string,
  send: () => Promise<Result>,
  isAcknowledged?: () => boolean,
): Promise<{ readonly ok: true; readonly value: Result } | { readonly ok: false; readonly result: BackendDeferred | BackendFailure }> {
  try {
    const value = await send();
    client.clearSubmissionRetry(invocation);
    return { ok: true, value };
  } catch (error) {
    if (!isAcknowledged?.()) {
      const deferred = client.deferSubmission(invocation, capabilityId, error);
      if (deferred !== undefined) return { ok: false, result: deferred };
      if (rejectedSubmission(error)) {
        client.clearSubmissionRetry(invocation);
        return { ok: false, result: failed(error, "hypihub-submission-rejected") };
      }
    }
    throw error;
  }
}

/** Interpret one `/jobs/:id` response into a `BackendPoll` outcome. */
export function interpretHypiHubJobPoll(
  client: HypiHubClient,
  job: Record<string, unknown>,
  jobId: string,
): BackendPoll {
  if (isJobComplete(job.status)) return { status: "ready" };
  if (isJobCancelled(job.status)) return { status: "cancelled" };
  if (isJobActive(job.status)) return client.pending(undefined, String(job.status));
  return failed(
    hypiHubJobFailure(job, jobId) ?? new HypiHubServiceError("hypihub-job-status", "Hypit returned an unrecognized job status."),
    "hypihub-job-failed",
  );
}

/** Map a job status lookup error into a retryable pending state or terminal failure. */
export function handleHypiHubJobPollError(
  client: HypiHubClient,
  error: unknown,
  signal: AbortSignal,
  progress: string,
  retryStatuses: readonly number[] = [],
): BackendPending | BackendFailure {
  signal.throwIfAborted();
  const authorization = client.credentialPending(error);
  if (authorization !== undefined) return authorization;
  if (transient(error) || (error instanceof HypiHubHttpError && retryStatuses.includes(error.status))) {
    return client.pending(error, progress);
  }
  return failed(error, "hypihub-job-lookup-failed");
}

export type CollectJobAssetsOptions = {
  readonly client: HypiHubClient;
  readonly jobId: string;
  readonly output: "image" | "video" | "audio";
  readonly fallbackMime: string;
  readonly writer: BackendOutputWriter;
  readonly signal: AbortSignal;
  readonly assetNames?: (assets: readonly OrderedJobAsset[]) => readonly string[];
  readonly resultValue?: (names: readonly string[], assets: readonly OrderedJobAsset[]) => Promise<JsonValue> | JsonValue;
};

/**
 * Shared job asset collector for async job routes.
 * Fetches `/jobs/:id/assets`, filters by media kind, sorts by `ordinal`, downloads into the Delivery Spool,
 * and converts transient/auth/not-ready errors into pending retries.
 */
export async function collectHypiHubJobAssets(options: CollectJobAssetsOptions): Promise<BackendCollection> {
  const { client, jobId, output, fallbackMime, writer, signal } = options;
  const names: string[] = [];
  let files: OrderedJobAsset[] = [];
  try {
    const assets = await client.json(`${jobPath(jobId)}/assets`, signal);
    if (!Array.isArray(assets.items) || assets.items.length === 0) {
      return client.pending(undefined, "waiting for job assets");
    }
    files = assets.items.map((raw, index) => {
      const asset = record(raw, "job asset");
      return { asset, ordinal: typeof asset.ordinal === "number" ? asset.ordinal : index };
    }).filter(({ asset }) => asset.kind === undefined || asset.kind === output)
      .sort((first, second) => first.ordinal - second.ordinal);
    if (files.length === 0) throw new Error(`Hypit job ${jobId} has no ${output} assets.`);
    const plannedNames = options.assetNames?.(files);
    if (plannedNames !== undefined && plannedNames.length !== files.length) {
      throw new Error(`Hypit job ${jobId} returned ${files.length} ${output} assets, expected ${plannedNames.length}.`);
    }
    for (const [index, { asset }] of files.entries()) {
      const name = plannedNames?.[index] ?? `${output}-${index + 1}`;
      const fallback = typeof asset.mime_type === "string" && asset.mime_type.startsWith(`${output}/`)
        ? asset.mime_type : fallbackMime;
      const bytes = await client.download(asset.url, signal, fallback);
      const size = typeof asset.bytes === "number" && Number.isSafeInteger(asset.bytes) && asset.bytes > 0
        ? asset.bytes : undefined;
      await writer.writeResource(output, name, size === undefined ? bytes : { ...bytes, size });
      names.push(name);
    }
  } catch (error) {
    signal.throwIfAborted();
    const authorization = client.credentialPending(error);
    if (authorization !== undefined) return authorization;
    if (transient(error) || error instanceof HypiHubHttpError
      && ([401, 403, 404].includes(error.status) || error.code === "job_asset_not_ready")) {
      return client.pending(error, "retrying job assets");
    }
    if (error instanceof HypiHubHttpError) return failed(error, "hypihub-asset-download-failed");
    throw error;
  }
  const value: JsonValue = options.resultValue !== undefined
    ? await options.resultValue(names, files)
    : { [`${output}s`]: names };
  return { status: "complete", values: { [output]: value } };
}

/** Decode a synchronous HypiHub audio HTTP response (binary audio stream or JSON preview envelope) into Publication outputs. */
export async function receiveDirectAudio(
  client: HypiHubClient,
  response: Response,
  fallback: string,
  writer: BackendOutputWriter,
  signal: AbortSignal,
): Promise<BackendOutputs> {
  if (!response.headers.get("content-type")?.includes("json")) {
    await writer.writeResource("audio", "audio-1", client.resource(response, fallback));
    return { status: "complete", values: { audio: { audios: ["audio-1"] } } };
  }
  const envelope = record(await response.json(), "audio response");
  const audio = Array.isArray(envelope.previews) ? envelope.previews : [envelope];
  if (audio.length === 0) throw new Error("Hypit audio returned no audio.");
  const names: string[] = [];
  for (const [index, item] of audio.entries()) {
    const preview = record(item, "audio preview");
    const name = `audio-${index + 1}`;
    const mediaType = typeof preview.mime_type === "string" && preview.mime_type.startsWith("audio/") ? preview.mime_type : fallback;
    if (typeof preview.b64_json === "string" && preview.b64_json !== "") {
      if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(preview.b64_json) || preview.b64_json.length % 4 !== 0) {
        throw new Error("Hypit audio returned invalid Base64 audio.");
      }
      const bytes = Buffer.from(preview.b64_json, "base64");
      await writer.writeResource("audio", name, { mediaType, bytes: [bytes] });
    } else {
      await writer.writeResource("audio", name, await client.download(preview.url, signal, mediaType));
    }
    names.push(name);
  }
  return { status: "complete", values: { audio: { audios: names } } };
}
