import type { JsonValue, QuoteInputs } from "@hypit/execution";
import type { Capability } from "@hypit/execution/model";
import { bindProviderEndpoint, type ProviderReceipt } from "@hypit/execution/provider";
import { operationPath, verifyOffering, type HypiHubCard, type Operation, type Selection } from "./catalog.js";
import { failed, record, rejectedSubmission, transient, type HypiHubInputs } from "./client.js";
import { HypiHubHttpError, HypiHubServiceError, hypiHubJobFailure } from "./errors.js";
import { HypiHubOAuthError } from "./oauth.js";
import { quoteHypiHub, type HypiHubUsage } from "./pricing.js";
import type { HypiHubProviderContext } from "./provider.js";

export type JobRoute<Request extends JsonValue> = {
  readonly capability: Capability<Request>;
  readonly output: "image" | "video";
  /** Choice fields whose values HypiHub enumerates as tool parameters, by HypiHub parameter name. */
  readonly tool?: Readonly<Record<string, string>>;
  operation(request: Request): Operation;
  select(request: Request, model: string): Selection;
  body(request: Request, input: HypiHubInputs, card: HypiHubCard): Promise<object>;
  mime(request: Request): string;
  /** What the request meters under HypiHub's rate card. */
  usage(request: Request, inputs: QuoteInputs): HypiHubUsage;
};
const complete = (status: unknown) => status === "completed" || status === "succeeded";
const cancelled = (status: unknown) => status === "cancelled" || status === "canceled";

function jobPath(receipt: ProviderReceipt): string {
  return `/jobs/${encodeURIComponent(receipt.id)}`;
}

function expiry(client: HypiHubProviderContext["client"], receipt: ProviderReceipt) {
  const startedAt = record(receipt.resume, "job receipt").startedAt;
  if (typeof startedAt !== "number" || !Number.isSafeInteger(startedAt)) throw new Error("Invalid HypiHub job start time.");
  return Date.now() - startedAt >= client.operationTimeout
    ? failed(new Error("HypiHub job exceeded its deadline. Check its receipt for the remote outcome."), "hypihub-job-timeout")
    : undefined;
}

export function bindHypiHubJob<Request extends JsonValue>(provider: HypiHubProviderContext, route: JobRoute<Request>) {
  const { client, models } = provider;
  return bindProviderEndpoint<Request>({
    kind: "job", id: provider.id, title: provider.title, capability: route.capability,
    support: signal => provider.support(route.capability,
      { operation: route.output === "video" ? "videos" : "images", ...(route.tool === undefined ? {} : { tool: route.tool }) }, signal),
    async quote(request, inputs, signal) {
      try {
        const card = await models.require(route.capability.id, route.operation(request), signal);
        return quoteHypiHub(card, route.usage(request, inputs));
      } catch (error) {
        if (error instanceof HypiHubOAuthError) {
          return { kind: "unavailable", reason: "Sign in to your Hypit account to view plan pricing." };
        }
        throw error;
      }
    },
    async submit(context) {
      let selection: Selection;
      let body: object;
      try {
        const card = await models.require(route.capability.id, route.operation(context.request), context.signal);
        selection = route.select(context.request, card.id);
        await verifyOffering(client, selection, context.signal);
        body = await route.body(context.request, client.inputs(context), card);
      } catch (error) {
        context.signal.throwIfAborted();
        return failed(error, "hypihub-prepare-failed");
      }
      let job;
      try {
        job = await client.json(operationPath(selection.operation), context.signal,
          client.post({ model: selection.model, ...body }, context.invocation));
      } catch (error) {
        if (rejectedSubmission(error)) return failed(error, "hypihub-submission-rejected");
        throw error;
      }
      const task = job.id ?? job.job_id;
      if (typeof task !== "string" || task.trim() === "") throw new Error("HypiHub submission has no job receipt.");
      const receipt = { id: task, resume: { startedAt: Date.now() } };
      const rejected = hypiHubJobFailure(job, receipt.id);
      if (rejected !== undefined) return { ...failed(rejected, "hypihub-job-failed"), receipt };
      return complete(job.status) ? { status: "ready", receipt } : { ...client.pending(undefined, "submitted"), receipt };
    },
    async poll({ receipt, signal }) {
      const expired = expiry(client, receipt);
      if (expired !== undefined) return expired;
      try {
        const job = await client.json(jobPath(receipt), signal);
        if (complete(job.status)) return { status: "ready" };
        if (cancelled(job.status)) return { status: "cancelled" };
        if (job.status === "queued" || job.status === "running" || job.status === "in_progress") {
          return client.pending(undefined, job.status);
        }
        return failed(hypiHubJobFailure(job, receipt.id) ?? new HypiHubServiceError("hypihub-job-status",
          "HypiHub returned an unrecognized job status."), "hypihub-job-failed");
      } catch (error) {
        signal.throwIfAborted();
        const authorization = client.credentialPending(error);
        if (authorization !== undefined) return authorization;
        if (transient(error)) return client.pending(error, "retrying job status");
        return failed(error, "hypihub-job-lookup-failed");
      }
    },
    async collect({ receipt, request, signal, writeResource }) {
      const expired = expiry(client, receipt);
      if (expired !== undefined) return expired;
      const names: string[] = [];
      try {
        const assets = await client.json(`${jobPath(receipt)}/assets`, signal);
        if (!Array.isArray(assets.items) || assets.items.length === 0) return client.pending(undefined, "waiting for job assets");
        const files = assets.items.map((raw, index) => {
          const asset = record(raw, "job asset");
          return { asset, ordinal: typeof asset.ordinal === "number" ? asset.ordinal : index };
        }).filter(({ asset }) => asset.kind === undefined || asset.kind === route.output)
          .sort((first, second) => first.ordinal - second.ordinal);
        if (files.length === 0) throw new Error(`HypiHub job ${receipt.id} has no ${route.output} assets.`);
        for (const [index, { asset }] of files.entries()) {
          const name = `${route.output}-${index + 1}`;
          const fallback = typeof asset.mime_type === "string" && asset.mime_type.startsWith(`${route.output}/`)
            ? asset.mime_type : route.mime(request);
          const bytes = await client.download(asset.url, signal, fallback);
          const size = typeof asset.bytes === "number" && Number.isSafeInteger(asset.bytes) && asset.bytes > 0
            ? asset.bytes : undefined;
          await writeResource(route.output, name, size === undefined ? bytes : { ...bytes, size });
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
      return { status: "complete", values: { [route.output]: { [`${route.output}s`]: names } } };
    },
  });
}
