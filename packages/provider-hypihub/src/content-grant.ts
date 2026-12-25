import {
  fetchWithHypiHubCredential,
  hypiHubBaseUrl,
  type HypiHubAuthentication,
} from "./authentication.js";
import { transport } from "./http.js";
import { safeHypiHubReason } from "./errors.js";

export type HypiHubContentGrantKind = "package" | "asset" | "template" | "pack";

export type HypiHubContentGrantRequest = {
  readonly kind: HypiHubContentGrantKind;
  readonly id: string;
  readonly revision?: string;
  readonly includeExample?: boolean;
  readonly claimCode?: string;
};

export type HypiHubGrantedObject = {
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
};

export type HypiHubGrantedPackage = {
  readonly tarball: HypiHubGrantedObject;
  readonly blobs?: Readonly<Record<string, HypiHubGrantedObject>>;
};

export type HypiHubContentGrantResponse = {
  readonly format: "hypit.content-grant.v1";
  readonly kind: HypiHubContentGrantKind;
  readonly id: string;
  readonly revision: string;
  readonly expiresAt: string;
  readonly objects: {
    readonly archive?: HypiHubGrantedObject;
    readonly readme?: HypiHubGrantedObject;
    readonly tarball?: HypiHubGrantedObject;
    readonly asset?: HypiHubGrantedObject;
    readonly blobs?: Readonly<Record<string, HypiHubGrantedObject>>;
    readonly packages?: Readonly<Record<string, HypiHubGrantedPackage>>;
  };
};

export type HypiHubContentGrantErrorCode =
  | "auth_required"
  | "entitlement_required"
  | "content_not_found"
  | "rate_limited"
  | "grant_failed";

export class HypiHubContentGrantError extends Error {
  constructor(
    readonly code: HypiHubContentGrantErrorCode,
    message: string,
    readonly status: number,
    readonly unlockUrl?: string,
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

function parseGrantedBlobMap(raw: unknown, label: string): Readonly<Record<string, HypiHubGrantedObject>> | undefined {
  if (raw === undefined) return undefined;
  const obj = asRecord(raw);
  if (obj === undefined) throw new Error(`Invalid content grant blob map at ${label}.`);
  const out: Record<string, HypiHubGrantedObject> = {};
  for (const [relPath, entry] of Object.entries(obj)) {
    out[relPath] = parseGrantedObject(entry, `${label}[${relPath}]`);
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

function parseGrantedPackages(raw: unknown, label: string): Readonly<Record<string, HypiHubGrantedPackage>> | undefined {
  if (raw === undefined) return undefined;
  const obj = asRecord(raw);
  if (obj === undefined) throw new Error(`Invalid content grant packages map at ${label}.`);
  const out: Record<string, HypiHubGrantedPackage> = {};
  for (const [pkgName, entry] of Object.entries(obj)) {
    const rec = asRecord(entry);
    if (rec === undefined) throw new Error(`Invalid content grant package entry ${label}[${pkgName}].`);
    const tarball = parseGrantedObject(rec.tarball, `${label}[${pkgName}].tarball`);
    const blobs = parseGrantedBlobMap(rec.blobs, `${label}[${pkgName}].blobs`);
    out[pkgName] = { tarball, ...(blobs === undefined ? {} : { blobs }) };
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

function parseGrantResponse(raw: unknown): HypiHubContentGrantResponse {
  const obj = asRecord(raw);
  const objects = asRecord(obj?.objects);
  if (
    obj === undefined
    || obj.format !== "hypit.content-grant.v1"
    || (obj.kind !== "package" && obj.kind !== "asset" && obj.kind !== "template" && obj.kind !== "pack")
    || typeof obj.id !== "string"
    || typeof obj.revision !== "string"
    || typeof obj.expiresAt !== "string"
    || objects === undefined
  ) {
    throw new Error("Invalid HypiHub content grant response.");
  }
  const archive = objects.archive === undefined ? undefined : parseGrantedObject(objects.archive, "objects.archive");
  const readme = objects.readme === undefined ? undefined : parseGrantedObject(objects.readme, "objects.readme");
  const tarball = objects.tarball === undefined ? undefined : parseGrantedObject(objects.tarball, "objects.tarball");
  const asset = objects.asset === undefined ? undefined : parseGrantedObject(objects.asset, "objects.asset");
  const blobs = parseGrantedBlobMap(objects.blobs, "objects.blobs");
  const packages = parseGrantedPackages(objects.packages, "objects.packages");
  return {
    format: "hypit.content-grant.v1",
    kind: obj.kind,
    id: obj.id,
    revision: obj.revision,
    expiresAt: obj.expiresAt,
    objects: {
      ...(archive === undefined ? {} : { archive }),
      ...(readme === undefined ? {} : { readme }),
      ...(tarball === undefined ? {} : { tarball }),
      ...(asset === undefined ? {} : { asset }),
      ...(blobs === undefined ? {} : { blobs }),
      ...(packages === undefined ? {} : { packages }),
    },
  };
}

/**
 * Exchange HypiHub authentication / entitlement for short-lived Cloud CDN Signed URLs
 * scoped strictly to the requested protected library package, asset, template, or pack.
 */
export async function requestHypiHubContentGrant(
  request: HypiHubContentGrantRequest,
  options: RequestHypiHubContentGrantOptions = {},
): Promise<HypiHubContentGrantResponse> {
  const base = hypiHubBaseUrl(options.baseUrl);
  const target = new URL("/v1/content/grant", base).toString();
  const fetcher = options.fetch ?? globalThis.fetch;
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 20_000);
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  const body = JSON.stringify({
    kind: request.kind,
    id: request.id,
    ...(request.revision === undefined ? {} : { revision: request.revision }),
    ...(request.includeExample === undefined ? {} : { includeExample: request.includeExample }),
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
      || rawCode === "rate_limited"
      ? rawCode
      : response.status === 401
        ? "auth_required"
        : response.status === 403
          ? "entitlement_required"
          : response.status === 404
            ? "content_not_found"
            : response.status === 429
              ? "rate_limited"
              : "grant_failed";
    const unlockUrl = typeof errObj?.unlockUrl === "string" && errObj.unlockUrl.trim().length > 0
      ? errObj.unlockUrl.trim()
      : undefined;
    const rawMessage = typeof errObj?.message === "string" && errObj.message.trim().length > 0
      ? safeHypiHubReason(errObj.message.trim())
      : code === "auth_required"
        ? `Sign in to Hypit to download ${request.kind} "${request.id}".`
        : code === "entitlement_required"
          ? `Access to ${request.kind} "${request.id}" is locked.${unlockUrl ? ` Unlock at ${unlockUrl}` : ""}`
          : `Content grant failed (HTTP ${response.status}) for ${request.kind} "${request.id}".`;
    throw new HypiHubContentGrantError(code, rawMessage, response.status, unlockUrl);
  }

  return parseGrantResponse(parsed);
}
