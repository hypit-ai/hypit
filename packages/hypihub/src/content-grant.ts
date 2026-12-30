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
  /** The current version when absent. */
  readonly version?: number;
};

export type HypiHubGrantedObject = {
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
};

export type HypiHubContentGrantResponse = {
  readonly format: "hypit.content-grant.v1";
  readonly packId: string;
  readonly version: number;
  readonly expiresAt: string;
  readonly object: HypiHubGrantedObject;
  /** What the server extracted from the Pack: its project facts, and the category, duration and waveform of its cards. */
  readonly contents: Readonly<Record<string, unknown>>;
};

export class HypiHubContentGrantError extends Error {
  constructor(
    /** The code HypiHub answered with, for example `entitlement_required` or `content_taken_down`. */
    readonly code: string,
    message: string,
    readonly status: number,
    /** Page where the needed subscription can be taken out. */
    readonly unlockUrl?: string,
    /** The subscription that `entitlement_required` asks for: `pro`, `ultra` or `invite`. */
    readonly access?: string,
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
  expectedVersion: number | undefined,
  expectedCdnOrigin: string,
): HypiHubContentGrantResponse {
  const obj = asRecord(raw);
  const contents = asRecord(obj?.contents);
  if (
    obj === undefined
    || obj.format !== "hypit.content-grant.v1"
    || obj.packId !== expectedPackId
    || typeof obj.version !== "number"
    || !Number.isSafeInteger(obj.version)
    || typeof obj.expiresAt !== "string"
    || obj.expiresAt.trim().length === 0
    || contents === undefined
  ) {
    throw new Error("Invalid HypiHub content grant response.");
  }
  if (expectedVersion !== undefined && obj.version !== expectedVersion) {
    throw new Error("HypiHub granted another version than the one asked for.");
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
    version: obj.version,
    expiresAt,
    object,
    contents,
  };
}

/** Codes for an answer that does not carry one, such as the error page of a gateway. */
const fallbackCodes: Readonly<Record<number, string>> = {
  400: "invalid_request", 401: "missing_token", 404: "not_found", 410: "content_taken_down", 429: "rate_limited", 503: "grant_unavailable",
};

const neededSubscription: Readonly<Record<string, string>> = {
  pro: "a Pro or Ultra subscription, or a redeem code",
  ultra: "an Ultra subscription or a redeem code",
  invite: "a redeem code or an invitation",
};

function grantErrorMessage(input: {
  readonly code: string;
  readonly status: number;
  readonly packId: string;
  readonly version: number | undefined;
  readonly answered: string | undefined;
  readonly access: string | undefined;
  readonly unlockUrl: string | undefined;
}): string {
  const { code, status, packId, version, answered, access, unlockUrl } = input;
  if (code === "entitlement_required") {
    return `Pack "${packId}" needs ${neededSubscription[access ?? ""] ?? "a subscription or a redeem code"}.`
      + `${unlockUrl === undefined || access === "invite" ? "" : ` Subscribe at ${unlockUrl}.`} Use a code with \`hypit pack redeem <code>\`.`;
  }
  if (status === 401) return `Sign in to Hypit to install Pack "${packId}". Run \`hypit auth login\`.`;
  if (status === 404) return version === undefined ? `Pack "${packId}" does not exist.` : `Pack "${packId}" has no version ${version} that can be installed.`;
  if (status === 410) return `Pack "${packId}" has been taken down.`;
  return answered ?? `Pack "${packId}" cannot be installed right now (HTTP ${status}).`;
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
 * Ask HypiHub for a Pack. An account that may install it gets a short-lived Cloud CDN Signed URL for exactly its
 * archive, together with the version and what the server knows about the contents.
 */
export async function requestHypiHubContentGrant(
  request: HypiHubContentGrantRequest,
  options: RequestHypiHubContentGrantOptions = {},
): Promise<HypiHubContentGrantResponse> {
  const packId = validatePackId(request.packId);
  const { version } = request;
  if (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) {
    throw new HypiHubContentGrantError("invalid_request", "A Pack version is a positive integer.", 400);
  }

  const base = hypiHubBaseUrl(options.baseUrl ?? options.credential?.origin);
  const expectedCdnOrigin = resolveAllowedCdnOrigin(options.expectedCdnOrigin);
  const target = new URL("/v1/content/grant", base).toString();
  const fetcher = options.fetch ?? globalThis.fetch;
  const body = JSON.stringify({ packId, ...(version === undefined ? {} : { version }) });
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
      throw new HypiHubContentGrantError("grant_unavailable", `HypiHub cannot be reached. ${error.message}`, 503);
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
    const code = typeof errObj?.code === "string" ? errObj.code : fallbackCodes[response.status] ?? "grant_failed";
    const unlockUrl = validateUnlockUrl(errObj?.unlockUrl, base.origin);
    const access = typeof errObj?.access === "string" ? errObj.access : undefined;
    const retryAfter = Number(response.headers.get("retry-after") ?? Number.NaN);
    const answered = typeof errObj?.message === "string" && errObj.message.trim().length > 0
      ? safeHypiHubReason(errObj.message.trim())
      : undefined;
    throw new HypiHubContentGrantError(
      code,
      grantErrorMessage({ code, status: response.status, packId, version, answered, access, unlockUrl }),
      response.status,
      unlockUrl,
      access,
      Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : undefined,
      requestId,
    );
  }

  return parseGrantResponse(parsed, packId, version, expectedCdnOrigin);
}
