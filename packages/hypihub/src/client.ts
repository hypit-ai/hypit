import { randomInt } from "node:crypto";
import type { ExecutionResourceSource } from "@hypit/execution";
import type { BackendContext, BackendDeferred, BackendFailure, BackendPending } from "@hypit/execution/backend";
import type { ModelReference } from "@hypit/execution/model";
import { HypiHubHttpError, HypiHubServiceError, safeHypiHubReason } from "./errors.js";
import { HypiHubResponseError, HypiHubTransportError, transport } from "./http.js";
import { HypiHubUploader } from "./upload.js";
import { fetchWithHypiHubCredential, hypiHubBaseUrl, type HypiHubCredentialSource } from "./authentication.js";
import { HypiHubOAuthError } from "./oauth.js";

export type HypiHubOptions = {
  readonly credential: HypiHubCredentialSource;
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly pollIntervalMs?: number;
  readonly requestTimeoutMs?: number;
  readonly operationTimeoutMs?: number;
  readonly uploadConcurrency?: number;
};

export function record(value: unknown, subject: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HypiHubResponseError(`Invalid HypiHub ${subject}.`);
  }
  return value as Record<string, unknown>;
}

export function failed(error: unknown, code: string): BackendFailure {
  const specific = error instanceof HypiHubServiceError || error instanceof HypiHubHttpError || error instanceof HypiHubOAuthError
    ? error.code : code;
  return { status: "failed", failure: { code: specific, message: safeHypiHubReason(error instanceof Error ? error.message : String(error)) } };
}

export function transient(error: unknown): boolean {
  return error instanceof HypiHubTransportError
    || error instanceof HypiHubHttpError && (error.status === 408 || error.status === 429 || error.status >= 500);
}

export function rejectedSubmission(error: unknown): boolean {
  return error instanceof HypiHubOAuthError || error instanceof HypiHubHttpError && error.status >= 400 && error.status < 500
    && ![408, 409, 425].includes(error.status);
}

function positive(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) throw new Error(`${label} must be a positive timeout or count.`);
  return value;
}

function mediaType(response: Response, fallback: string): string {
  const declared = response.headers.get("content-type")?.split(";", 1)[0]?.trim();
  return !declared || declared === "application/octet-stream" ? fallback : declared;
}

async function* streamBody(body: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  const reader = body.getReader();
  try {
    while (true) {
      const chunk = await transport(reader.read());
      if (chunk.done) return;
      yield chunk.value;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function readBytes(input: ExecutionResourceSource, max: number, signal: AbortSignal): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of input.bytes) {
    signal.throwIfAborted();
    size += chunk.byteLength;
    if (size > max) throw new Error(`HypiHub reference exceeds ${max} bytes.`);
    chunks.push(chunk);
  }
  if (size === 0) throw new Error("HypiHub reference is empty.");
  return Buffer.concat(chunks, size);
}

export type HypiHubAccountProfile = {
  readonly id?: string;
  readonly name: string;
  readonly email?: string;
  readonly avatarUrl?: string;
  readonly bio?: string;
};

export type HypiHubAccountBalance = {
  readonly credits?: number;
  readonly usd?: number;
  readonly updatedAt: string;
};

function firstString(...values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function firstNumber(...values: readonly unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim().length > 0) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

export function parseHypiHubProfile(raw: unknown): HypiHubAccountProfile {
  const root = record(raw, "account profile");
  const nested = root.user !== null && typeof root.user === "object" && !Array.isArray(root.user)
    ? root.user as Record<string, unknown>
    : root.data !== null && typeof root.data === "object" && !Array.isArray(root.data)
      ? root.data as Record<string, unknown>
      : root;
  const email = firstString(nested.email, root.email);
  const name = firstString(nested.display_name, nested.displayName, nested.name, nested.username, nested.nickname, email) ?? "Hypit User";
  const id = firstString(nested.id, nested.sub, nested.user_id, root.id);
  const avatarUrl = firstString(nested.avatar, nested.avatar_url, nested.avatarUrl, nested.picture, root.avatar, root.avatar_url);
  const bio = firstString(nested.bio, root.bio);
  return {
    ...(id === undefined ? {} : { id }),
    name,
    ...(email === undefined ? {} : { email }),
    ...(avatarUrl === undefined ? {} : { avatarUrl }),
    ...(bio === undefined ? {} : { bio }),
  };
}

export function parseHypiHubBalance(raw: unknown): HypiHubAccountBalance {
  const root = record(raw, "account balance");
  const nested = root.balance !== null && typeof root.balance === "object" && !Array.isArray(root.balance)
    ? root.balance as Record<string, unknown>
    : root.data !== null && typeof root.data === "object" && !Array.isArray(root.data)
      ? root.data as Record<string, unknown>
      : root;
  const credits = firstNumber(
    nested.credits,
    nested.balance_credits,
    nested.available_credits,
    nested.remaining_credits,
    root.credits,
    root.balance_credits,
    typeof root.balance === "number" ? root.balance : undefined,
  );
  const usd = firstNumber(nested.usd, nested.balance_usd, nested.available_usd, root.usd, root.balance_usd);
  return {
    ...(credits === undefined ? {} : { credits }),
    ...(usd === undefined ? {} : { usd }),
    updatedAt: new Date().toISOString(),
  };
}

const MAX_SUBMIT_DEFERRALS = 8;
const MAX_SUBMIT_DEFER_WINDOW_MS = 5 * 60_000;
const BASE_SUBMIT_DEFER_MS = 2_000;
const MAX_SUBMIT_DEFER_MS = 60_000;
const MAX_MODEL_COOLDOWN_MS = 10_000;

const nonRetryableRateLimitCodes: ReadonlySet<string> = new Set([
  "upload_daily_limit",
  "upload_storage_limit",
  "daily_limit",
  "daily_limit_exceeded",
  "monthly_limit",
  "monthly_limit_exceeded",
  "quota_exceeded",
  "insufficient_credits",
  "insufficient_balance",
]);

function isRetryableRateLimit(error: unknown): error is HypiHubHttpError {
  return error instanceof HypiHubHttpError
    && error.status === 429
    && !nonRetryableRateLimitCodes.has(error.code.toLowerCase());
}

export class HypiHubClient {
  readonly #basePath: string;
  readonly interval: number;
  readonly operationTimeout: number;
  readonly #requestTimeout: number;
  readonly #uploadConcurrency: number;
  readonly #credential: HypiHubCredentialSource;
  readonly #authenticatedFetch: typeof globalThis.fetch;
  readonly #fetch: typeof globalThis.fetch;
  readonly #submitRetries = new Map<string, { attempts: number; readonly firstAt: number }>();
  readonly #modelCooldowns = new Map<string, number>();

  constructor(options: HypiHubOptions) {
    const url = hypiHubBaseUrl(options.baseUrl ?? options.credential.origin);
    this.#basePath = url.pathname.replace(/\/+$/u, "").replace(/\/v1$/u, "");
    this.interval = positive(options.pollIntervalMs ?? 5_000, "HypiHub poll interval");
    this.operationTimeout = positive(options.operationTimeoutMs ?? 30 * 60_000, "HypiHub operation timeout");
    this.#requestTimeout = positive(options.requestTimeoutMs ?? 5 * 60_000, "HypiHub request timeout");
    this.#uploadConcurrency = positive(options.uploadConcurrency ?? 4, "HypiHub upload concurrency");
    this.#fetch = options.fetch ?? globalThis.fetch;
    if (options.baseUrl !== undefined && options.credential.origin !== url.origin) {
      throw new Error("The HypiHub credential belongs to a different origin.");
    }
    this.#credential = options.credential;
    this.#authenticatedFetch = (target, init) => fetchWithHypiHubCredential(
      this.#fetch, this.#credential, String(target), init ?? {},
    );
  }

  get origin(): string {
    return hypiHubBaseUrl(this.#credential.origin).origin;
  }

  get base(): string {
    return `${this.origin}${this.#basePath}/v1`;
  }

  get publicModelsUrl(): string {
    return `${this.origin}/api/hub/public/models`;
  }

  inspectAccess() {
    return this.#credential.inspectAccess?.();
  }

  async inspectCatalogue(token: string, signal: AbortSignal) {
    const target = `${this.base}/models`;
    const response = await transport(this.#fetch(target, { redirect: "error",
      headers: { authorization: `Bearer ${token}` }, signal }));
    if (!response.ok) {
      const body = await transport(response.text()).catch(() => "");
      throw new HypiHubHttpError(response.status, response, body, { method: "GET", url: target });
    }
    return record(await transport(response.json()), "model catalogue");
  }

  /** Fetch HypiHub's unauthenticated public model & reference-price catalogue with ETag revalidation. */
  async publicModels(signal: AbortSignal, etag?: string): Promise<
    | { readonly status: 304; readonly etag?: string }
    | { readonly status: 200; readonly etag?: string; readonly body: Record<string, unknown> }
  > {
    const target = this.publicModelsUrl;
    const headers: Record<string, string> = { accept: "application/json" };
    if (etag !== undefined && etag !== "") headers["if-none-match"] = etag;
    const response = await transport(this.#fetch(target, {
      redirect: "error",
      headers,
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    }));
    const responseEtag = response.headers.get("etag") ?? undefined;
    if (response.status === 304) {
      return { status: 304, ...(responseEtag === undefined ? {} : { etag: responseEtag }) };
    }
    if (!response.ok) {
      const body = await transport(response.text()).catch(() => "");
      throw new HypiHubHttpError(response.status, response, body, { method: "GET", url: target });
    }
    const body = record(await transport(response.json()), "public model catalogue");
    return { status: 200, ...(responseEtag === undefined ? {} : { etag: responseEtag }), body };
  }

  pending(error?: unknown, progress?: string): BackendPending {
    return { status: "pending", retryAfterMs: Math.max(1, Math.ceil(
      (error instanceof HypiHubHttpError ? error.retryAfterMs : undefined) ?? this.interval)),
      ...(progress === undefined ? {} : { progress }) };
  }

  /** Polite per-model cooldown before dispatching another submission right after a 429 on that model. */
  submissionCooldown(capabilityId: string): BackendDeferred | undefined {
    const until = this.#modelCooldowns.get(capabilityId);
    if (until === undefined) return undefined;
    const now = Date.now();
    if (until <= now) {
      this.#modelCooldowns.delete(capabilityId);
      return undefined;
    }
    const remaining = until - now;
    const jitterMax = Math.min(1_000, Math.round(remaining * 0.25));
    const jitter = jitterMax > 0 ? randomInt(0, jitterMax + 1) : 0;
    return {
      status: "deferred",
      retryAfterMs: Math.max(1, remaining + jitter),
      progress: "rate limited, waiting to submit",
    };
  }

  /**
   * Convert an explicit pre-dispatch HTTP 429 into a bounded, jittered deferral that releases
   * the local execution slot until `Retry-After` / backoff elapses. Returns `undefined` when
   * the error is not a retryable rate limit or the retry budget is exhausted.
   */
  deferSubmission(invocation: string, capabilityId: string, error: unknown): BackendDeferred | undefined {
    if (!isRetryableRateLimit(error)) return undefined;
    const now = Date.now();
    for (const [key, entry] of this.#submitRetries) {
      if (now - entry.firstAt > MAX_SUBMIT_DEFER_WINDOW_MS * 2) this.#submitRetries.delete(key);
    }
    const existing = this.#submitRetries.get(invocation);
    const state = existing ?? { attempts: 0, firstAt: now };
    state.attempts += 1;
    this.#submitRetries.set(invocation, state);
    if (state.attempts > MAX_SUBMIT_DEFERRALS || now - state.firstAt >= MAX_SUBMIT_DEFER_WINDOW_MS) {
      this.#submitRetries.delete(invocation);
      return undefined;
    }
    const exponential = Math.min(MAX_SUBMIT_DEFER_MS, BASE_SUBMIT_DEFER_MS * 2 ** (state.attempts - 1));
    const serverDelay = error.retryAfterMs;
    // Respect a server's Retry-After; do not shorten it to fit our budget.
    if (serverDelay !== undefined && now - state.firstAt + serverDelay >= MAX_SUBMIT_DEFER_WINDOW_MS) {
      this.#submitRetries.delete(invocation);
      return undefined;
    }
    const base = serverDelay !== undefined && serverDelay > 0 ? serverDelay : exponential;
    const jitterMax = Math.min(1_500, Math.round(base * 0.2));
    const jitter = jitterMax > 0 ? randomInt(0, jitterMax + 1) : 0;
    const retryAfterMs = Math.max(1, Math.round(base + jitter));
    const cooldownUntil = now + Math.min(base, MAX_MODEL_COOLDOWN_MS);
    const previousCooldown = this.#modelCooldowns.get(capabilityId) ?? 0;
    if (cooldownUntil > previousCooldown) this.#modelCooldowns.set(capabilityId, cooldownUntil);
    return {
      status: "deferred",
      retryAfterMs,
      progress: "rate limited, retrying",
    };
  }

  clearSubmissionRetry(invocation: string): void {
    this.#submitRetries.delete(invocation);
  }

  credentialPending(error: unknown): BackendPending | undefined {
    if (!(error instanceof HypiHubOAuthError)) return undefined;
    return this.pending(error, error.code === "hypihub-authorization-required"
      ? "Reconnect the Hypit account to resume this task" : "Waiting for Hypit authorization");
  }

  async response(path: string, signal: AbortSignal, init: RequestInit = {}, onResponse?: (response: Response) => Promise<void>) {
    const target = `${this.base}${path}`;
    const response = await this.#authenticatedFetch(target, { ...init,
      signal: AbortSignal.any([signal, AbortSignal.timeout(this.#requestTimeout)]) });
    if (onResponse !== undefined) await onResponse(response);
    if (response.ok) return response;
    const body = await transport(response.text()).catch(() => "");
    throw new HypiHubHttpError(response.status, response, body, { method: init.method ?? "GET", url: target });
  }

  async profile(signal: AbortSignal): Promise<HypiHubAccountProfile> {
    return parseHypiHubProfile(await this.json("/profile", signal));
  }

  async balance(signal: AbortSignal): Promise<HypiHubAccountBalance> {
    return parseHypiHubBalance(await this.json("/balance", signal));
  }

  async json(path: string, signal: AbortSignal, init?: RequestInit, onResponse?: (response: Response) => Promise<void>) {
    const response = await this.response(path, signal, init, onResponse);
    return record(await transport(response.json()), "response");
  }

  post(body: object, invocation: string): RequestInit {
    return { method: "POST", headers: { "content-type": "application/json", "idempotency-key": invocation,
      "x-request-id": invocation }, body: JSON.stringify(body) };
  }

  async download(urlValue: unknown, signal: AbortSignal, fallback: string): Promise<ExecutionResourceSource> {
    if (typeof urlValue !== "string") throw new HypiHubResponseError("HypiHub asset has no download URL.");
    const url = new URL(urlValue);
    if (url.protocol !== "https:" || url.username || url.password) throw new HypiHubResponseError("Invalid HypiHub asset URL.");
    const response = await transport(this.#fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(this.#requestTimeout)]) }));
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new HypiHubHttpError(response.status, response, "", { method: "GET", url: url.origin });
    }
    return this.resource(response, fallback);
  }

  resource(response: Response, fallback: string): ExecutionResourceSource {
    if (response.body === null) throw new HypiHubResponseError("HypiHub media response is empty.");
    return { mediaType: mediaType(response, fallback), bytes: streamBody(response.body) };
  }

  /** Opens invocation-owned bytes once per resource and classification, in request order. */
  inputs(context: BackendContext) {
    const uploaded = new Map<string, Promise<string>>();
    const scopedFetch = (fetcher: typeof globalThis.fetch): typeof globalThis.fetch =>
      (url, init) => fetcher(url, { ...init, signal: AbortSignal.any([
        context.signal, ...(init?.signal ? [init.signal] : []),
      ]) });
    const uploader = new HypiHubUploader({
      baseUrl: this.base, requestTimeoutMs: this.#requestTimeout, uploadConcurrency: this.#uploadConcurrency,
      credentialId: this.#credential.id,
      fetch: scopedFetch(this.#fetch),
      authenticatedFetch: scopedFetch(this.#authenticatedFetch),
    });
    return {
      url: async (ref: ModelReference, reviewVisual?: true): Promise<string> => {
        const key = JSON.stringify([ref.resource, reviewVisual ?? null]);
        let work = uploaded.get(key);
        if (work === undefined) {
          const source = context.openInput(ref.resource);
          source.close?.();
          work = uploader.upload({
            mediaType: source.mediaType,
            ...(source.size === undefined ? {} : { size: source.size }),
            ...(source.filePath === undefined
              ? { openStream: () => context.openInput(ref.resource).bytes }
              : { filePath: source.filePath }),
            ...(reviewVisual === undefined ? {} : { isPersonReference: reviewVisual }),
            signal: context.signal,
          });
          uploaded.set(key, work);
        }
        return await work;
      },
      inline: async (ref: ModelReference, maxBytes: number): Promise<string> => {
        const source = context.openInput(ref.resource);
        try {
          const bytes = await readBytes(source, maxBytes, context.signal);
          return `data:${source.mediaType};base64,${bytes.toString("base64")}`;
        } finally {
          source.close?.();
        }
      },
    };
  }
}

export type HypiHubInputs = ReturnType<HypiHubClient["inputs"]>;
