import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  globalLibraryAssetKinds,
  globalLibraryCatalogFormat,
  type GlobalLibraryAssetKind,
  type GlobalLibraryAssetObject,
  type GlobalLibraryCardEntry,
  type GlobalLibraryCardPreview,
  type GlobalLibraryCatalogIndex,
  type GlobalLibraryPackageEntry,
  type GlobalLibrarySubcategoryEntry,
} from "../../types.js";
import { defaultGlobalLibraryCatalogSnapshot } from "../default-catalog.js";

export const defaultGlobalLibraryCatalogUrl = "https://library.hypit.ai/catalog/index.json";

export type LoadedCatalogIndex = {
  readonly index: GlobalLibraryCatalogIndex;
  readonly source: "snapshot" | "cache" | "remote";
};

export type NodeCatalogSource = {
  load(refresh?: boolean): Promise<LoadedCatalogIndex>;
};

const validAssetKinds = new Set<string>(globalLibraryAssetKinds);

export function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function fetchBytes(urlString: string, timeoutMs = 30_000, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted();
  if (urlString.startsWith("file://")) {
    return await readFile(fileURLToPath(urlString));
  }
  if (!urlString.startsWith("http://") && !urlString.startsWith("https://")) {
    if (isAbsolute(urlString)) return await readFile(urlString);
    throw new Error(`Unsupported Global Library URL scheme: ${urlString}`);
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      const effectiveSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
      const response = await fetch(urlString, { signal: effectiveSignal });
      if (!response.ok) {
        throw new Error(`Global Library request failed (${response.status} ${response.statusText}) for ${urlString}.`);
      }
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (signal?.aborted) throw error;
      if (attempt === 0) await new Promise(resolveDelay => setTimeout(resolveDelay, 250));
    }
  }
  throw lastError;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveCatalogUrl(raw: string, baseUrl: string | undefined): string {
  const trimmed = raw.trim();
  if (
    trimmed.startsWith("http://")
    || trimmed.startsWith("https://")
    || trimmed.startsWith("file://")
    || isAbsolute(trimmed)
  ) {
    return trimmed;
  }
  if (baseUrl !== undefined) {
    try {
      return new URL(trimmed, baseUrl).href;
    } catch {
      // Fall through to raw string when baseUrl is not a valid URL.
    }
  }
  return trimmed;
}

function resolvePreview(raw: unknown, baseUrl: string | undefined): GlobalLibraryCardPreview | undefined {
  if (!isPlainObject(raw)) return undefined;
  const poster = typeof raw.poster === "string" && raw.poster.trim().length > 0
    ? resolveCatalogUrl(raw.poster, baseUrl)
    : undefined;
  const motion = typeof raw.motion === "string" && raw.motion.trim().length > 0
    ? resolveCatalogUrl(raw.motion, baseUrl)
    : undefined;
  const audio = typeof raw.audio === "string" && raw.audio.trim().length > 0
    ? resolveCatalogUrl(raw.audio, baseUrl)
    : undefined;
  if (poster === undefined && motion === undefined && audio === undefined) return undefined;
  return {
    ...(poster === undefined ? {} : { poster }),
    ...(motion === undefined ? {} : { motion }),
    ...(audio === undefined ? {} : { audio }),
  };
}

function parseAssetObject(id: string, raw: unknown, baseUrl: string | undefined): GlobalLibraryAssetObject {
  if (!isPlainObject(raw)) {
    throw new Error(`Global Library asset ${id} must be an object.`);
  }
  if (typeof raw.kind !== "string" || !validAssetKinds.has(raw.kind)) {
    throw new Error(`Global Library asset ${id} has invalid kind.`);
  }
  if (typeof raw.name !== "string" || raw.name.trim().length === 0) {
    throw new Error(`Global Library asset ${id} requires a non-empty name.`);
  }
  if (typeof raw.url !== "string" || raw.url.trim().length === 0) {
    throw new Error(`Global Library asset ${id} requires a non-empty url.`);
  }
  return {
    kind: raw.kind as GlobalLibraryAssetKind,
    name: raw.name.trim(),
    url: resolveCatalogUrl(raw.url, baseUrl),
    ...(typeof raw.mediaType === "string" && raw.mediaType.trim().length > 0 ? { mediaType: raw.mediaType.trim() } : {}),
    ...(typeof raw.bytes === "number" && Number.isSafeInteger(raw.bytes) && raw.bytes >= 0 ? { bytes: raw.bytes } : {}),
    ...(typeof raw.sha256 === "string" && raw.sha256.trim().length > 0 ? { sha256: raw.sha256.trim() } : {}),
    ...(typeof raw.durationSeconds === "number" && Number.isFinite(raw.durationSeconds) && raw.durationSeconds >= 0
      ? { durationSeconds: raw.durationSeconds }
      : {}),
    ...(typeof raw.width === "number" && Number.isSafeInteger(raw.width) && raw.width > 0 ? { width: raw.width } : {}),
    ...(typeof raw.height === "number" && Number.isSafeInteger(raw.height) && raw.height > 0 ? { height: raw.height } : {}),
    ...(typeof raw.fps === "number" && Number.isFinite(raw.fps) && raw.fps > 0 ? { fps: raw.fps } : {}),
    ...(typeof raw.alpha === "boolean" ? { alpha: raw.alpha } : {}),
    ...(typeof raw.bpm === "number" && Number.isFinite(raw.bpm) && raw.bpm > 0 ? { bpm: raw.bpm } : {}),
    ...(typeof raw.loopable === "boolean" ? { loopable: raw.loopable } : {}),
    ...(typeof raw.license === "string" && raw.license.trim().length > 0 ? { license: raw.license.trim() } : {}),
  };
}

function parseCard(raw: unknown, index: number, baseUrl: string | undefined): GlobalLibraryCardEntry {
  if (!isPlainObject(raw)) {
    throw new Error(`Global Library card[${index}] must be an object.`);
  }
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) {
    throw new Error(`Global Library card[${index}] requires a non-empty id.`);
  }
  const preview = resolvePreview(raw.preview, baseUrl);
  if (raw.kind === "asset") {
    if (typeof raw.asset !== "string" || raw.asset.trim().length === 0) {
      throw new Error(`Global Library asset card ${raw.id} requires a non-empty asset reference.`);
    }
    return {
      ...(raw as unknown as Extract<GlobalLibraryCardEntry, { kind: "asset" }>),
      id: raw.id.trim(),
      asset: raw.asset.trim(),
      ...(preview === undefined ? {} : { preview }),
    };
  }
  if (raw.kind !== "component" && raw.kind !== "process" && raw.kind !== "adjust" && raw.kind !== "transition") {
    throw new Error(`Global Library card ${raw.id} has invalid kind ${String(raw.kind)}.`);
  }
  if (typeof raw.package !== "string" || raw.package.trim().length === 0) {
    throw new Error(`Global Library card ${raw.id} requires a non-empty package.`);
  }
  if (typeof raw.offering !== "string" || raw.offering.trim().length === 0) {
    throw new Error(`Global Library card ${raw.id} requires a non-empty offering.`);
  }
  return {
    ...(raw as unknown as Exclude<GlobalLibraryCardEntry, { kind: "asset" }>),
    id: raw.id.trim(),
    package: raw.package.trim(),
    offering: raw.offering.trim(),
    ...(preview === undefined ? {} : { preview }),
  };
}

export function parseCatalogIndex(raw: unknown, baseUrl?: string): GlobalLibraryCatalogIndex {
  if (!isPlainObject(raw)) {
    throw new Error("Global Library catalog index must be a JSON object.");
  }
  if (raw.format !== globalLibraryCatalogFormat) {
    throw new Error(`Global Library catalog index requires format ${globalLibraryCatalogFormat}.`);
  }
  if (!isPlainObject(raw.packages)) {
    throw new Error("Global Library catalog index requires a packages object.");
  }
  if (!isPlainObject(raw.assets)) {
    throw new Error("Global Library catalog index requires an assets object.");
  }
  if (!Array.isArray(raw.cards)) {
    throw new Error("Global Library catalog index requires a cards array.");
  }

  const packages: Record<string, GlobalLibraryPackageEntry> = {};
  for (const [name, entry] of Object.entries(raw.packages)) {
    if (!isPlainObject(entry) || typeof entry.version !== "string" || entry.version.trim().length === 0) {
      throw new Error(`Global Library package entry ${name} requires a version string.`);
    }
    packages[name] = {
      version: entry.version.trim(),
      ...(typeof entry.tarballUrl === "string" && entry.tarballUrl.trim().length > 0
        ? { tarballUrl: resolveCatalogUrl(entry.tarballUrl, baseUrl) }
        : {}),
      ...(typeof entry.sha256 === "string" && entry.sha256.trim().length > 0 ? { sha256: entry.sha256.trim() } : {}),
      ...(typeof entry.bytes === "number" && Number.isSafeInteger(entry.bytes) && entry.bytes >= 0 ? { bytes: entry.bytes } : {}),
      ...(typeof entry.minEngineVersion === "string" && entry.minEngineVersion.trim().length > 0
        ? { minEngineVersion: entry.minEngineVersion.trim() }
        : {}),
      ...(entry.bundled === true ? { bundled: true } : {}),
    };
  }

  const assets: Record<string, GlobalLibraryAssetObject> = {};
  for (const [id, entry] of Object.entries(raw.assets)) {
    assets[id] = parseAssetObject(id, entry, baseUrl);
  }

  const subcategories: Record<string, readonly GlobalLibrarySubcategoryEntry[]> = {};
  if (isPlainObject(raw.subcategories)) {
    for (const [category, list] of Object.entries(raw.subcategories)) {
      if (Array.isArray(list)) {
        subcategories[category] = list as readonly GlobalLibrarySubcategoryEntry[];
      }
    }
  }

  const cards = raw.cards.map((entry, idx) => parseCard(entry, idx, baseUrl));

  return {
    format: globalLibraryCatalogFormat,
    ...(typeof raw.updatedAt === "string" ? { updatedAt: raw.updatedAt } : {}),
    packages,
    assets,
    subcategories: subcategories as GlobalLibraryCatalogIndex["subcategories"],
    cards,
  };
}

function normalizeIndexUrl(configuredUrl: string): string {
  return configuredUrl.endsWith(".json")
    ? configuredUrl
    : `${configuredUrl.replace(/\/+$/u, "")}/catalog/index.json`;
}

export function createNodeCatalogSource(options: {
  readonly libraryRoot: string;
  readonly catalogUrl?: () => string | undefined;
  readonly defaultSnapshot?: GlobalLibraryCatalogIndex;
  readonly onRefreshed?: () => void;
}): NodeCatalogSource {
  const catalogCachePath = join(options.libraryRoot, "catalog", "index.json");
  const snapshot = options.defaultSnapshot ?? defaultGlobalLibraryCatalogSnapshot;
  let memoryIndex: LoadedCatalogIndex | undefined;

  return {
    async load(refresh = false): Promise<LoadedCatalogIndex> {
      if (!refresh && memoryIndex !== undefined) {
        return memoryIndex;
      }
      const previous = memoryIndex;
      const configuredUrl = options.catalogUrl?.()?.trim()
        || process.env.HYPIT_LIBRARY_CATALOG_URL?.trim()
        || defaultGlobalLibraryCatalogUrl;
      const indexUrl = configuredUrl ? normalizeIndexUrl(configuredUrl) : undefined;
      if (indexUrl !== undefined) {
        try {
          const bytes = await fetchBytes(indexUrl, 10_000);
          const parsed = parseCatalogIndex(JSON.parse(bytes.toString("utf8")), indexUrl);
          await mkdir(dirname(catalogCachePath), { recursive: true });
          await writeFile(catalogCachePath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
          memoryIndex = { index: parsed, source: "remote" };
          if (refresh || previous !== undefined) options.onRefreshed?.();
          return memoryIndex;
        } catch {
          // Offline-safe: fall through to local disk cache, then app-shipped snapshot.
        }
      }
      if (existsSync(catalogCachePath)) {
        try {
          const raw = JSON.parse(await readFile(catalogCachePath, "utf8")) as unknown;
          const parsed = parseCatalogIndex(raw, indexUrl);
          memoryIndex = { index: parsed, source: "cache" };
          return memoryIndex;
        } catch {
          // Corrupt disk cache falls through to app-shipped snapshot.
        }
      }
      memoryIndex = { index: parseCatalogIndex(snapshot, indexUrl), source: "snapshot" };
      return memoryIndex;
    },
  };
}
