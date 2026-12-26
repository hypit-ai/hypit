import {
  fetchWithHypiHubCredential,
  hypiHubBaseUrl,
  type HypiHubAuthentication,
} from "./authentication.js";
import { transport } from "./http.js";
import { safeHypiHubReason } from "./errors.js";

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
  | "auth_required"
  | "entitlement_required"
  | "content_not_found"
  | "content_taken_down"
  | "rate_limited"
  | "grant_failed";

export class HypiHubContentGrantError extends Error {
  constructor(
    readonly code: HypiHubContentGrantErrorCode,
    message: string,
    readonly status: number,
    readonly unlockUrl?: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "HypiHubContentGrantError";
  }
}

export type RequestHypiHubContentGrantOptions = {
  readonly baseUrl?: string;
  readonly auth?: HypiHubAuthentication;
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function parseGrantedObject(raw: unknown, label: string): HypiHubGrantedObject {
  const obj = asRecord(raw);
  if (
    obj === undefined
    || typeof obj.url !== "string"
    || obj.url.trim().length === 0
    || typeof obj.sha256 !== "string"
    || !/^[0-9a-f]{64}$/u.test(obj.sha256)
    || typeof obj.bytes !== "number"
    || !Number.isSafeInteger(obj.bytes)
    || obj.bytes <= 0
  ) {
    throw new Error(`Invalid content grant object at ${label}.`);
  }
  return { url: obj.url.trim(), sha256: obj.sha256, bytes: obj.bytes };
}

function parseGrantResponse(raw: unknown): HypiHubContentGrantResponse {
  const obj = asRecord(raw);
  if (
    obj === undefined
    || obj.format !== "hypit.content-grant.v1"
    || typeof obj.packId !== "string"
    || obj.packId.trim().length === 0
    || typeof obj.revision !== "string"
    || !/^[0-9a-f]{64}$/u.test(obj.revision)
    || typeof obj.expiresAt !== "string"
    || obj.expiresAt.trim().length === 0
  ) {
    throw new Error("Invalid HypiHub content grant response.");
  }
  const object = parseGrantedObject(obj.object, "object");
  return {
    format: "hypit.content-grant.v1",
    packId: obj.packId.trim(),
    revision: obj.revision,
    expiresAt: obj.expiresAt.trim(),
    object,
  };
}

/**
 * Exchange HypiHub authentication / entitlement for a short-lived Cloud CDN Signed URL
 * scoped strictly to the requested Pack `.zip` archive.
 */
export async function requestHypiHubContentGrant(
  request: HypiHubContentGrantRequest,
  options: RequestHypiHubContentGrantOptions = {},
): Promise<HypiHubContentGrantResponse> {
  const packId = request.packId.trim();
  if (packId.length === 0) {
    throw new Error("Content grant requires a non-empty packId.");
  }
  const base = hypiHubBaseUrl(options.baseUrl);
  const target = new URL("/v1/content/grant", base).toString();
  const fetcher = options.fetch ?? globalThis.fetch;
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 20_000);
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  const body = JSON.stringify({
    packId,
    ...(request.revision === undefined ? {} : { revision: request.revision }),
    ...(request.claimCode === undefined ? {} : { claimCode: request.claimCode }),
  });

  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
  };
  let response: Response;
  if (options.auth?.credential !== undefined) {
    response = await fetchWithHypiHubCredential(fetcher, options.auth.credential, target, {
      method: "POST",
      headers,
      body,
      signal,
    });
  } else {
    if (options.auth?.apiKey !== undefined && options.auth.apiKey.trim().length > 0) {
      headers.authorization = `Bearer ${options.auth.apiKey.trim()}`;
    }
    response = await transport(fetcher(target, {
      method: "POST",
      headers,
      body,
      signal,
      redirect: "error",
    }));
  }

  const rawText = await response.text();
  let parsed: Record<string, unknown> | undefined;
  try { parsed = asRecord(JSON.parse(rawText)); } catch { /* Non-JSON gateway failure. */ }

  if (!response.ok) {
    const errObj = asRecord(parsed?.error);
    const rawCode = typeof errObj?.code === "string" ? errObj.code : undefined;
    const code: HypiHubContentGrantErrorCode = rawCode === "auth_required"
      || rawCode === "entitlement_required"
      || rawCode === "content_not_found"
      || rawCode === "content_taken_down"
      || rawCode === "rate_limited"
      ? rawCode
      : response.status === 401
        ? "auth_required"
        : response.status === 403
          ? "entitlement_required"
          : response.status === 404
            ? "content_not_found"
            : response.status === 410
              ? "content_taken_down"
              : response.status === 429
                ? "rate_limited"
                : "grant_failed";
    const unlockUrl = typeof errObj?.unlockUrl === "string" && errObj.unlockUrl.trim().length > 0
      ? errObj.unlockUrl.trim()
      : undefined;
    const retryAfterHeader = response.headers.get("retry-after");
    const retryAfterNum = retryAfterHeader !== null ? Number(retryAfterHeader) : Number.NaN;
    const retryAfterSeconds = Number.isFinite(retryAfterNum) && retryAfterNum > 0
      ? Math.ceil(retryAfterNum)
      : undefined;
    const rawMessage = typeof errObj?.message === "string" && errObj.message.trim().length > 0
      ? safeHypiHubReason(errObj.message.trim())
      : code === "auth_required"
        ? `Sign in to Hypit to install Pack "${packId}".`
        : code === "entitlement_required"
          ? `Access to Pack "${packId}" is locked.${unlockUrl ? ` Unlock at ${unlockUrl}` : ""}`
          : code === "content_taken_down"
            ? `Pack "${packId}" is no longer available.`
            : `Content grant failed (HTTP ${response.status}) for Pack "${packId}".`;
    throw new HypiHubContentGrantError(code, rawMessage, response.status, unlockUrl, retryAfterSeconds);
  }

  return parseGrantResponse(parsed);
}
