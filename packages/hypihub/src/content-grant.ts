import { setTimeout as delay } from "node:timers/promises";
import {
  fetchWithHypiHubCredential,
  hypiHubBaseUrl,
  type HypiHubCredentialSource,
} from "./authentication.js";
import { HypiHubTransportError, transport } from "./http.js";
import { safeHypiHubReason } from "./errors.js";

export const DEFAULT_PACKS_CDN_ORIGIN = "https://cdn.hypit.ai";

const PACK_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/u;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;
const PROTECTED_PACK_FILE_PATTERN = /^[0-9a-f]{12}\.zip$/u;

export type HypiHubContentGrantRequest = {
  readonly packId: string;
  readonly revision?: string;
  readonly claimCode?: string;
};

export type HypiHubGrantedObject = {
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
};

export type HypiHubContentGrantResponse = {
  readonly format: "hypit.content-grant.v1";
  readonly packId: string;
  readonly revision: string;
  readonly expiresAt: string;
  readonly object: HypiHubGrantedObject;
};

export type HypiHubContentGrantErrorCode =
  | "invalid_request"
  | "auth_required"
  | "missing_token"
  | "invalid_token"
  | "invalid_api_key"
  | "key_expired"
  | "key_disabled"
  | "account_disabled"
  | "insufficient_scope"
  | "entitlement_required"
  | "content_not_found"
  | "content_revision_mismatch"
  | "content_taken_down"
  | "rate_limited"
  | "grant_unavailable"
  | "identity_unavailable"
  | "grant_failed";

export class HypiHubContentGrantError extends Error {
  constructor(
    readonly code: HypiHubContentGrantErrorCode,
    message: string,
    readonly status: number,
    readonly unlockUrl?: string,
    readonly retryAfterSeconds?: number,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "HypiHubContentGrantError";
  }
}

export type RequestHypiHubContentGrantOptions = {
  readonly baseUrl?: string;
  readonly expectedCdnOrigin?: string;
  readonly credential?: HypiHubCredentialSource;
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1" || lower === "[::1]";
}

function resolveAllowedCdnOrigin(raw?: string): string {
  if (raw === undefined || raw.trim().length === 0) return DEFAULT_PACKS_CDN_ORIGIN;
  const parsed = new URL(raw.trim());
  const allowedScheme = parsed.protocol === "https:"
    || (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname));
  if (!allowedScheme || parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error("Invalid expected CDN origin for content grant verification.");
  }
  return parsed.origin;
}

function validatePackId(raw: string): string {
  const packId = raw.trim();
  if (
    packId.length === 0
    || packId.length > 64
    || packId.includes("--")
    || !PACK_ID_PATTERN.test(packId)
  ) {
    throw new HypiHubContentGrantError(
      "invalid_request",
      `Invalid Pack id "${packId}".`,
      400,
    );
  }
  return packId;
}

function validateUnlockUrl(raw: unknown, hubOrigin: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username.length > 0 || parsed.password.length > 0) return undefined;
    const allowedOrigin = parsed.origin === hubOrigin
      || parsed.origin === "https://hypit.ai"
      || parsed.origin === "https://staging.hypit.ai";
    if (!allowedOrigin) return undefined;
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function validateSignedObjectUrl(rawUrl: string, expectedPackId: string, expectedCdnOrigin: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid content grant object URL.");
  }
  if (parsed.origin !== expectedCdnOrigin) {
    throw new Error("Content grant object URL origin does not match expected CDN origin.");
  }
  if (parsed.username.length > 0 || parsed.password.length > 0 || parsed.hash.length > 0) {
    throw new Error("Content grant object URL contains disallowed components.");
  }
  const expectedPrefix = `/protected/packs/${expectedPackId}/`;
  if (!parsed.pathname.startsWith(expectedPrefix)) {
    throw new Error("Content grant object URL path does not match requested Pack.");
  }
  const filename = parsed.pathname.slice(expectedPrefix.length);
  if (!PROTECTED_PACK_FILE_PATTERN.test(filename)) {
    throw new Error("Content grant object URL filename format is invalid.");
  }
  if (parsed.search.length <= 1) {
    throw new Error("Content grant object URL is missing signature query parameters.");
  }
  return rawUrl;
}

function parseGrantedObject(
  raw: unknown,
  label: string,
  expectedPackId: string,
  expectedCdnOrigin: string,
): HypiHubGrantedObject {
  const obj = asRecord(raw);
  if (
    obj === undefined
    || typeof obj.url !== "string"
    || obj.url.trim().length === 0
    || typeof obj.sha256 !== "string"
    || !SHA256_HEX_PATTERN.test(obj.sha256)
    || typeof obj.bytes !== "number"
    || !Number.isSafeInteger(obj.bytes)
    || obj.bytes <= 0
  ) {
    throw new Error(`Invalid content grant object at ${label}.`);
  }
  const url = validateSignedObjectUrl(obj.url.trim(), expectedPackId, expectedCdnOrigin);
  return { url, sha256: obj.sha256, bytes: obj.bytes };
}

function parseGrantResponse(
  raw: unknown,
  expectedPackId: string,
  expectedRevision: string | undefined,
  expectedCdnOrigin: string,
): HypiHubContentGrantResponse {
  const obj = asRecord(raw);
  if (
    obj === undefined
    || obj.format !== "hypit.content-grant.v1"
    || typeof obj.packId !== "string"
    || obj.packId.trim() !== expectedPackId
    || typeof obj.revision !== "string"
    || !SHA256_HEX_PATTERN.test(obj.revision)
    || typeof obj.expiresAt !== "string"
    || obj.expiresAt.trim().length === 0
  ) {
    throw new Error("Invalid HypiHub content grant response.");
  }
  if (expectedRevision !== undefined && obj.revision !== expectedRevision) {
    throw new Error("HypiHub content grant revision did not match requested catalog revision.");
  }
  const expiresAt = obj.expiresAt.trim();
  const expiresMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
    throw new Error("HypiHub content grant response is already expired.");
  }
  const object = parseGrantedObject(obj.object, "object", expectedPackId, expectedCdnOrigin);
  return {
    format: "hypit.content-grant.v1",
    packId: expectedPackId,
    revision: obj.revision,
    expiresAt,
    object,
  };
}

function resolveGrantErrorCode(status: number, rawCode: string | undefined): HypiHubContentGrantErrorCode {
  if (status === 409 && rawCode === "content_revision_mismatch") {
    return "content_revision_mismatch";
  }
  switch (rawCode) {
    case "invalid_request":
    case "auth_required":
    case "missing_token":
    case "invalid_token":
    case "invalid_api_key":
    case "key_expired":
    case "key_disabled":
    case "account_disabled":
    case "insufficient_scope":
    case "entitlement_required":
    case "content_not_found":
    case "content_taken_down":
    case "rate_limited":
    case "grant_unavailable":
    case "identity_unavailable":
      return rawCode;
    default:
      break;
  }
  if (status === 400) return "invalid_request";
  if (status === 401) return "auth_required";
  if (status === 410) return "content_taken_down";
  if (status === 429) return "rate_limited";
  if (status === 503) return "grant_unavailable";
  return "grant_failed";
}

function defaultGrantErrorMessage(
  code: HypiHubContentGrantErrorCode,
  status: number,
  packId: string,
  unlockUrl: string | undefined,
): string {
  switch (code) {
    case "auth_required":
    case "missing_token":
    case "invalid_token":
      return `Sign in to Hypit to download Pack "${packId}".`;
    case "invalid_api_key":
    case "key_expired":
    case "key_disabled":
    case "account_disabled":
      return `Hypit credentials cannot access Pack "${packId}" (${code}).`;
    case "insufficient_scope":
      return `Current credential scope cannot download Pack "${packId}". Sign in with a user account.`;
    case "entitlement_required":
      return `Access to Pack "${packId}" is locked.${unlockUrl ? ` Unlock at ${unlockUrl}` : ""}`;
    case "content_revision_mismatch":
      return "Refresh the Pack list and retry.";
    case "content_not_found":
      return `Pack "${packId}" was not found in the current catalog.`;
    case "content_taken_down":
      return `Pack "${packId}" is no longer available.`;
    case "rate_limited":
      return `Too many Pack download requests. Try again shortly.`;
    case "grant_unavailable":
    case "identity_unavailable":
      return `Hypit content authorization is temporarily unavailable (${code}).`;
    default:
      return `Content grant failed (HTTP ${status}) for Pack "${packId}".`;
  }
}

function isTransientStatus(status: number): boolean {
  return status === 500 || status === 502 || status === 503 || status === 504;
}

const MAX_TRANSIENT_RETRIES = 2;

function transientBackoffMs(attemptIndex: number): number {
  const base = attemptIndex === 0 ? 350 : 900;
  return base + Math.floor(Math.random() * 250);
}

/**
 * Exchange HypiHub authentication / entitlement for a short-lived Cloud CDN Signed URL
 * scoped strictly to the requested Pack `.zip` archive.
 */
export async function requestHypiHubContentGrant(
  request: HypiHubContentGrantRequest,
  options: RequestHypiHubContentGrantOptions = {},
): Promise<HypiHubContentGrantResponse> {
  const packId = validatePackId(request.packId);
  let revision: string | undefined;
  if (request.revision !== undefined) {
    if (typeof request.revision !== "string" || !SHA256_HEX_PATTERN.test(request.revision)) {
      throw new HypiHubContentGrantError(
        "invalid_request",
        "Content grant revision must be a 64-character lowercase hex SHA-256.",
        400,
      );
    }
    revision = request.revision;
  }
  let claimCode: string | undefined;
  if (request.claimCode !== undefined) {
    const trimmed = request.claimCode.trim();
    if (trimmed.length > 0) {
      if (trimmed.length > 128) {
        throw new HypiHubContentGrantError(
          "invalid_request",
          "Content grant claimCode exceeds 128 characters.",
          400,
        );
      }
      claimCode = trimmed;
    }
  }

  const base = hypiHubBaseUrl(options.baseUrl ?? options.credential?.origin);
  const expectedCdnOrigin = resolveAllowedCdnOrigin(options.expectedCdnOrigin);
  const target = new URL("/v1/content/grant", base).toString();
  const fetcher = options.fetch ?? globalThis.fetch;
  const body = JSON.stringify({
    packId,
    ...(revision === undefined ? {} : { revision }),
    ...(claimCode === undefined ? {} : { claimCode }),
  });
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
  };

  let response: Response | undefined;
  for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt += 1) {
    options.signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 20_000);
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
    try {
      const next = options.credential !== undefined
        ? await fetchWithHypiHubCredential(fetcher, options.credential, target, {
          method: "POST",
          headers,
          body,
          signal,
        })
        : await transport(fetcher(target, {
          method: "POST",
          headers,
          body,
          signal,
          redirect: "error",
        }));
      response = next;
      if (isTransientStatus(next.status) && attempt < MAX_TRANSIENT_RETRIES) {
        await next.body?.cancel().catch(() => undefined);
        await delay(transientBackoffMs(attempt), undefined, options.signal === undefined ? undefined : { signal: options.signal });
        continue;
      }
      break;
    } catch (error) {
      if (options.signal?.aborted || !(error instanceof HypiHubTransportError)) throw error;
      if (attempt < MAX_TRANSIENT_RETRIES) {
        await delay(transientBackoffMs(attempt), undefined, options.signal === undefined ? undefined : { signal: options.signal });
        continue;
      }
      throw error;
    }
  }

  if (response === undefined) {
    throw new HypiHubContentGrantError("grant_unavailable", `Content grant failed for Pack "${packId}".`, 503);
  }

  const requestId = response.headers.get("x-request-id")?.trim() || undefined;
  const rawText = await response.text();
  let parsed: Record<string, unknown> | undefined;
  try { parsed = asRecord(JSON.parse(rawText)); } catch { /* Non-JSON gateway failure. */ }

  if (!response.ok) {
    const errObj = asRecord(parsed?.error);
    const rawCode = typeof errObj?.code === "string" ? errObj.code : undefined;
    const code = resolveGrantErrorCode(response.status, rawCode);
    const unlockUrl = code === "entitlement_required"
      ? validateUnlockUrl(errObj?.unlockUrl, base.origin)
      : undefined;
    const retryAfterHeader = response.headers.get("retry-after");
    const retryAfterNum = retryAfterHeader !== null ? Number(retryAfterHeader) : Number.NaN;
    const retryAfterSeconds = Number.isFinite(retryAfterNum) && retryAfterNum > 0
      ? Math.ceil(retryAfterNum)
      : undefined;
    const rawMessage = typeof errObj?.message === "string" && errObj.message.trim().length > 0
      ? safeHypiHubReason(errObj.message.trim())
      : defaultGrantErrorMessage(code, response.status, packId, unlockUrl);
    throw new HypiHubContentGrantError(
      code,
      rawMessage,
      response.status,
      unlockUrl,
      retryAfterSeconds,
      requestId,
    );
  }

  return parseGrantResponse(parsed, packId, revision, expectedCdnOrigin);
}
