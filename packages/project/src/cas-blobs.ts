import { assertProjectRelativePath } from "./document-registry.js";

export type CasBlobEntry = {
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
};

export type CasBlobMap = Readonly<Record<string, CasBlobEntry>>;

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAbsoluteFilePath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[/\\]/u.test(value);
}

function toFileUrl(absPath: string): URL {
  const normalized = absPath.replaceAll("\\", "/");
  const prefixed = normalized.startsWith("/") ? normalized : `/${normalized}`;
  const encoded = prefixed.split("/").map(seg => encodeURIComponent(seg)).join("/");
  return new URL(`file://${encoded}`);
}

function resolveBlobUrl(rawUrl: string, baseUrl: string | undefined, label: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} url must be a non-empty string.`);
  }
  if (baseUrl !== undefined) {
    const base = isAbsoluteFilePath(baseUrl) ? toFileUrl(baseUrl) : new URL(baseUrl);
    const resolved = isAbsoluteFilePath(trimmed) ? toFileUrl(trimmed) : new URL(trimmed, base);
    if (resolved.protocol !== base.protocol) {
      throw new Error(`${label} URL protocol "${resolved.protocol}" does not match catalog protocol "${base.protocol}".`);
    }
    return resolved.href;
  }
  return trimmed;
}

export function parseCasBlobMap(
  raw: unknown,
  baseUrl: string | undefined,
  label = "blobs",
): CasBlobMap | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new Error(`Expected ${label} to be an object.`);
  }
  const keys = Object.keys(raw).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (keys.length === 0) return undefined;
  const out: Record<string, CasBlobEntry> = {};
  for (const relPath of keys) {
    assertProjectRelativePath(relPath, `${label} path`);
    const entry = raw[relPath];
    if (!isPlainObject(entry)) {
      throw new Error(`Expected ${label}["${relPath}"] to be an object.`);
    }
    for (const key of Object.keys(entry)) {
      if (key !== "url" && key !== "sha256" && key !== "bytes") {
        throw new Error(`Unexpected field "${key}" in ${label}["${relPath}"].`);
      }
    }
    if (typeof entry.url !== "string" || entry.url.trim().length === 0) {
      throw new Error(`${label}["${relPath}"].url must be a non-empty string.`);
    }
    if (!isSha256Hex(entry.sha256)) {
      throw new Error(`${label}["${relPath}"].sha256 must be a 64-character lowercase SHA-256 hex digest.`);
    }
    if (typeof entry.bytes !== "number" || !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0) {
      throw new Error(`${label}["${relPath}"].bytes must be a positive integer.`);
    }
    out[relPath] = {
      url: resolveBlobUrl(entry.url, baseUrl, `${label}["${relPath}"]`),
      sha256: entry.sha256,
      bytes: entry.bytes,
    };
  }
  return out;
}
