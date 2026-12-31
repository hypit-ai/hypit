import type { AsyncEndpoint, EndpointCredential, EndpointInvocationContext, EndpointOutcome } from "@hypit/hypit/endpoint";
import { EndpointServiceError, credentialRef, defineEndpoint, wakeAfter } from "@hypit/hypit/endpoint";
import { EndpointHttpError, EndpointResponseError, EndpointTransportError, withRequestDeadline } from "@hypit/hypit/endpoint/http";
import type { CredentialRef, ResourceStore } from "@hypit/hypit/endpoint";
import type { GenerationArtifactUrlResolver } from "@hypit/generation";
import { canonicalize } from "@hypit/hypit/protocol";
import type { BlobRef, CanonicalValue, CapabilityRef } from "@hypit/hypit/protocol";

import { SeedVideoHttpError, SeedVideoServiceError, seedVideoTaskFailure } from "./errors.js";
import { seedVideoRouteForCapability, seedVideoRoutes } from "./routes.js";
import type { SeedVideoRoute } from "./routes.js";

export const seedVideoProviderModuleRef = { name: "@hypit/provider-seedvideo", version: "1" } as const;

export type CreateSeedVideoProviderOptions = {
  readonly instance?: string;
  readonly pool?: string;
  readonly baseUrl?: string;
  readonly apiKey?: CredentialRef;
  readonly defaultConcurrency?: number;
  readonly actionLimits?: import("@hypit/hypit/endpoint").EndpointActionLimits;
  readonly pollIntervalMs?: number;
  readonly requestTimeoutMs?: number;
  readonly operationTimeoutMs?: number;
  readonly fetch?: typeof globalThis.fetch;
  /** Optional hook to expose a Resource at a public HTTPS URL instead of inline Base64 data URIs. */
  readonly publicAssetUrl?: (
    artifact: BlobRef,
    artifacts: ResourceStore,
    fields?: Readonly<Record<string, string | number | boolean>>,
  ) => Promise<string>;
};

type Handle = {
  readonly contract: "hypit.seedvideo-operation@1";
  readonly taskId: string;
  readonly route: string;
  readonly startedAt: number;
  readonly url?: string;
};

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function object(value: unknown, subject: string): Record<string, unknown> {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${subject} must be an object`);
  return value as Record<string, unknown>;
}

function apiBaseUrl(value: string): string {
  let trimmed = value.trim();
  while (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
  assert(trimmed.length > 0, "SeedVideo base URL is empty");
  return trimmed;
}

function apiKey(credentials: Readonly<Record<string, EndpointCredential>>): string {
  const value = credentials.apiKey?.secret;
  if (typeof value !== "string" || value.length === 0) {
    throw new SeedVideoServiceError(
      "SEEDVIDEO_CREDENTIAL_UNAVAILABLE",
      "SeedVideo apiKey credential is unavailable; create a key at https://seedvideo.space/dashboard?utm_source=hypit",
    );
  }
  return value;
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failure(error: unknown): EndpointOutcome {
  if (!(error instanceof EndpointServiceError || error instanceof EndpointHttpError
    || error instanceof EndpointTransportError || error instanceof EndpointResponseError)) throw error;
  const code = error instanceof EndpointServiceError || error instanceof EndpointHttpError ? error.code : "SEEDVIDEO_ERROR";
  return { status: "failed", failure: { code, message: failureMessage(error) } };
}

function retrying(error: unknown, handle: CanonicalValue, pollIntervalMs: number, deadlineAt?: number): EndpointOutcome | undefined {
  const delay = error instanceof EndpointTransportError ? pollIntervalMs
    : error instanceof EndpointHttpError && (error.status === 429 || error.status >= 500)
      ? error.retryAfterMs ?? pollIntervalMs : undefined;
  if (delay === undefined) return undefined;
  const now = Date.now();
  return { status: "pending", handle, wakeAt: Math.min(now + delay, deadlineAt ?? Number.MAX_SAFE_INTEGER), progress: { phase: "retrying" } };
}

function unknownSubmission(error: unknown): EndpointOutcome | undefined {
  return error instanceof EndpointTransportError ? {
    status: "failed",
    failure: {
      code: "SEEDVIDEO_SUBMISSION_UNKNOWN",
      message: `SeedVideo submission transport failed; remote outcome is unknown: ${error.message}`,
    },
  } : undefined;
}

function httpsUrl(value: unknown, subject: string): string {
  assert(typeof value === "string" && /^https?:\/\//u.test(value), `${subject} has no download URL`);
  return value;
}

function mediaKind(mediaType: string): "image" | "video" | "audio" | undefined {
  const kind = mediaType.split("/", 1)[0];
  return kind === "image" || kind === "video" || kind === "audio" ? kind : undefined;
}

class SeedVideoClient {
  constructor(
    readonly baseUrl: string,
    readonly timeout: number,
    readonly fetcher: typeof globalThis.fetch,
  ) {}

  async json(path: string, key: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    return await withRequestDeadline(this.timeout, async ({ signal, wait }) => {
      const response = await wait(this.fetcher(`${this.baseUrl}${path}`, {
        ...init,
        signal,
        headers: {
          authorization: `Bearer ${key}`,
          "user-agent": "hypit-provider-seedvideo/0.1.0",
          ...(init.headers ?? {}),
        },
      }));
      const text = await wait(response.text());
      if (!response.ok) {
        let model: string | undefined;
        try {
          if (typeof init.body === "string") {
            const parsed = JSON.parse(init.body) as Record<string, unknown>;
            if (typeof parsed.model === "string") model = parsed.model;
          }
        } catch { /* ignore */ }
        throw new SeedVideoHttpError(response.status, response, text, {
          method: init.method ?? "GET",
          path,
          ...(model === undefined ? {} : { model }),
        });
      }
      let body: unknown;
      try {
        body = text.length === 0 ? {} : JSON.parse(text);
      } catch {
        throw new EndpointResponseError(`SeedVideo returned invalid JSON (${response.status})`);
      }
      return object(body, "SeedVideo response");
    }, () => new EndpointTransportError("SeedVideo request timed out", { timeout: true }));
  }

  async download(url: string): Promise<{ readonly bytes: Uint8Array; readonly mediaType: string }> {
    return await withRequestDeadline(this.timeout, async ({ signal, wait }) => {
      const response = await wait(this.fetcher(url, { signal }));
      if (!response.ok) throw new SeedVideoHttpError(response.status, response, "", { method: "GET", path: url });
      return {
        bytes: new Uint8Array(await wait(response.arrayBuffer())),
        mediaType: response.headers.get("content-type")?.split(";", 1)[0] ?? "video/mp4",
      };
    });
  }
}

function resolverFor(
  route: SeedVideoRoute,
  context: EndpointInvocationContext,
  publicAssetUrl: CreateSeedVideoProviderOptions["publicAssetUrl"],
): GenerationArtifactUrlResolver {
  const resolved = new Map<string, Promise<string>>();
  return (artifact, fields) => {
    const existing = resolved.get(artifact.resource);
    if (existing !== undefined) return existing;
    const promise = (async () => {
      if (publicAssetUrl !== undefined) return await publicAssetUrl(artifact, context.resources, fields);
      const kind = mediaKind(artifact.mediaType);
      const limit = kind === undefined ? undefined : route.mediaLimits[kind];
      assert(limit !== undefined, `SeedVideo ${route.model} does not accept inline ${artifact.mediaType} references`);
      assert(
        artifact.size <= limit,
        `SeedVideo ${route.model} accepts ${kind} references up to ${limit / 1_000_000} MB inline; use publicAssetUrl for ${artifact.resource} (${artifact.size} bytes)`,
      );
      const bytes = await context.resources.get(artifact.resource);
      assert(bytes !== undefined && bytes.byteLength === artifact.size, `Reference Resource ${artifact.resource} is unavailable or has changed`);
      return `data:${artifact.mediaType};base64,${Buffer.from(bytes).toString("base64")}`;
    })();
    resolved.set(artifact.resource, promise);
    return promise;
  };
}

async function prepare(
  context: EndpointInvocationContext,
  publicAssetUrl: CreateSeedVideoProviderOptions["publicAssetUrl"],
) {
  const route = seedVideoRouteForCapability(context.need.capability);
  assert(route !== undefined, "SeedVideo does not implement this exact capability");
  const request = route.prepare(context.need.constraints);
  await context.reportProgress?.({ phase: `Preparing SeedVideo request: ${request.model}` });
  const body = JSON.stringify(await request.compile(resolverFor(route, context, publicAssetUrl)));
  assert(
    Buffer.byteLength(body) <= route.mediaLimits.body,
    `SeedVideoAPI accepts JSON bodies up to ${route.mediaLimits.body / 1_000_000} MB; configure publicAssetUrl for large references`,
  );
  return { route, model: request.model, body };
}

async function store(client: SeedVideoClient, urls: readonly string[], resources: ResourceStore): Promise<BlobRef[]> {
  const blobs: BlobRef[] = [];
  for (const url of urls) {
    const downloaded = await client.download(url);
    blobs.push(await resources.put(downloaded.bytes, downloaded.mediaType));
  }
  return blobs;
}

function endpoint(
  client: SeedVideoClient,
  pollIntervalMs: number,
  maxOperationMs: number,
  publicAssetUrl: CreateSeedVideoProviderOptions["publicAssetUrl"],
): AsyncEndpoint {
  return {
    async start(context) {
      try {
        const { route, model, body } = await prepare(context, publicAssetUrl);
        await context.reportProgress?.({ phase: `Submitting SeedVideo request: ${model}` });
        let response: Record<string, unknown>;
        try {
          response = await client.json("/v1/videos/generations", apiKey(context.credentials), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
          });
        } catch (error) {
          const unknown = unknownSubmission(error);
          if (unknown !== undefined) return unknown;
          throw error;
        }
        const id = response.task_id;
        if (typeof id !== "string" || id.length === 0) {
          throw new EndpointResponseError("SeedVideo response has no task_id");
        }
        const handle: Handle = {
          contract: "hypit.seedvideo-operation@1",
          taskId: id,
          route: route.key,
          startedAt: Date.now(),
        };
        const receipt = { id: handle.taskId };
        await context.checkpoint?.({ handle: canonicalize(handle), receipt });
        return { ...wakeAfter(canonicalize(handle), pollIntervalMs, Date.now(), { phase: "submitted" }), receipt };
      } catch (error) {
        return failure(error);
      }
    },
    async poll(context) {
      let operationDeadlineAt: number | undefined;
      try {
        const handle = object(context.handle, "SeedVideo handle") as unknown as Handle;
        const route = seedVideoRouteForCapability(context.need.capability);
        assert(route !== undefined && handle.contract === "hypit.seedvideo-operation@1" && handle.route === route.key, "SeedVideo handle is invalid");
        const receipt = { id: handle.taskId };
        operationDeadlineAt = handle.startedAt + maxOperationMs;
        if (Date.now() >= operationDeadlineAt) {
          return {
            status: "failed",
            receipt,
            failure: {
              code: "SEEDVIDEO_OPERATION_TIMEOUT",
              message: `SeedVideo task ${handle.taskId} exceeded operationTimeoutMs (${maxOperationMs})`,
            },
          };
        }
        const task = await client.json(`/v1/videos/tasks/${encodeURIComponent(handle.taskId)}`, apiKey(context.credentials));
        const status = String(task.status);
        if (status === "queued" || status === "pending" || status === "processing" || status === "running") {
          return { ...wakeAfter(canonicalize(handle), pollIntervalMs, Date.now(), { phase: status }), receipt };
        }
        const rejected = seedVideoTaskFailure(task, handle.taskId);
        if (rejected !== undefined) return { ...failure(rejected), receipt };
        if (status !== "succeeded") throw new EndpointResponseError(`SeedVideo returned unknown task status ${status}`);
        return { status: "ready", handle: canonicalize({ ...handle, url: httpsUrl(task.video_url, "SeedVideo task") }), receipt };
      } catch (error) {
        return retrying(error, context.handle, pollIntervalMs, operationDeadlineAt) ?? failure(error);
      }
    },
    async collect(context) {
      try {
        const handle = object(context.handle, "SeedVideo handle") as unknown as Handle;
        const route = seedVideoRouteForCapability(context.need.capability);
        assert(route !== undefined && handle.route === route.key, "SeedVideo collection route differs");
        await context.reportProgress?.({ phase: "Receiving generated video" });
        const blobs = await store(client, [httpsUrl(handle.url, "SeedVideo handle")], context.resources);
        return { status: "completed", result: { value: route.packageResult(blobs) }, receipt: { id: handle.taskId } };
      } catch (error) {
        return retrying(error, context.handle, pollIntervalMs) ?? failure(error);
      }
    },
  };
}

export function createSeedVideoProvider(options: CreateSeedVideoProviderOptions = {}) {
  const requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
  const operationTimeoutMs = options.operationTimeoutMs ?? 20 * 60_000;
  for (const [name, value] of Object.entries({ requestTimeoutMs, operationTimeoutMs })) {
    assert(Number.isSafeInteger(value) && value > 0, `SeedVideo ${name} must be a positive integer`);
  }
  const client = new SeedVideoClient(
    apiBaseUrl(options.baseUrl ?? "https://seedvideo.space"),
    requestTimeoutMs,
    options.fetch ?? globalThis.fetch,
  );
  const asyncEndpoint = endpoint(client, options.pollIntervalMs ?? 6_000, operationTimeoutMs, options.publicAssetUrl);
  return defineEndpoint({
    instance: options.instance ?? "seedvideo.default",
    pool: options.pool ?? options.instance ?? "seedvideo.default",
    pricing: { kind: "page", url: "https://seedvideo.space/pricing?utm_source=hypit" },
    credentials: { apiKey: options.apiKey ?? credentialRef("local", "seedvideo.api-key") },
    credentialInputs: { apiKey: { label: "SeedVideoAPI key" } },
    defaultConcurrency: options.defaultConcurrency ?? 4,
    ...(options.actionLimits === undefined ? {} : { actionLimits: options.actionLimits }),
    capabilities: seedVideoRoutes.map((route) => ({
      capability: route.capability,
      returns: route.returns,
      lifecycle: "asynchronous" as const,
      endpoint: asyncEndpoint,
      capacity: route.capability.name,
      supports: route.supports,
    })),
  });
}
