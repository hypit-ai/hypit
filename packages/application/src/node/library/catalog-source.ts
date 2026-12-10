import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  globalLibraryAssetKinds,
  globalLibraryCardCategories,
  globalLibraryCatalogFormat,
  type GlobalLibraryAssetKind,
  type GlobalLibraryAssetObject,
  type GlobalLibraryCardCategory,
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
  close?(): void;
};

export type ParseCatalogIndexOptions = {
  /** Throw on invalid or dangling cards instead of skipping them (recommended for publish/build validation). */
  readonly strict?: boolean;
};

const validAssetKinds = new Set<string>(globalLibraryAssetKinds);
const validCardCategories = new Set<string>(globalLibraryCardCategories);
const validProcessScopes = new Set(["item", "track", "bus"]);

const assetKindExtensions: Readonly<Record<GlobalLibraryAssetKind, readonly string[]>> = {
  video: [".mp4", ".mov", ".webm", ".mkv"],
  image: [".png", ".jpg", ".jpeg", ".webp", ".avif", ".svg", ".exr"],
  audio: [".mp3", ".wav", ".flac", ".aac", ".m4a", ".ogg"],
  lut: [".cube"],
  font: [".woff2", ".woff", ".ttf", ".otf"],
  lottie: [".lottie.json", ".lottie"],
  "model-3d": [".glb", ".gltf"],
  data: [".json", ".csv", ".srt", ".vtt"],
};

export function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function parseSemver(version: string): readonly [number, number, number, string | undefined] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(version.trim());
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4]];
}

/** Returns true when `current` satisfies `>= minimum` (or when either version is absent/unparseable). */
export function isEngineVersionSatisfied(current: string | undefined, minimum: string | undefined): boolean {
  if (current === undefined || minimum === undefined) return true;
  const cur = parseSemver(current);
  const min = parseSemver(minimum);
  if (cur === undefined || min === undefined) return true;
  for (let i = 0; i < 3; i += 1) {
    if (cur[i]! !== min[i]!) return cur[i]! > min[i]!;
  }
  if (min[3] === undefined) return cur[3] === undefined;
  if (cur[3] === undefined) return true;
  return cur[3] >= min[3];
}

export async function fetchBytes(
  urlString: string,
  timeoutMs = 30_000,
  signal?: AbortSignal,
  attempts = 2,
): Promise<Buffer> {
  signal?.throwIfAborted();
  if (urlString.startsWith("file://")) {
    return await readFile(fileURLToPath(urlString));
  }
  if (!urlString.startsWith("http://") && !urlString.startsWith("https://")) {
    if (isAbsolute(urlString)) return await readFile(urlString);
    throw new Error(`Unsupported Global Library URL scheme: ${urlString}`);
  }
  const maxAttempts = Math.max(1, attempts);
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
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
      if (attempt + 1 < maxAttempts) await new Promise(resolveDelay => setTimeout(resolveDelay, 250));
    }
  }
  throw lastError;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isLocalCatalogUrl(urlString: string): boolean {
  if (urlString.startsWith("file://") || isAbsolute(urlString)) return true;
  try {
    const parsed = new URL(urlString);
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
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
  const kind = raw.kind as GlobalLibraryAssetKind;
  if (typeof raw.name !== "string" || raw.name.trim().length === 0) {
    throw new Error(`Global Library asset ${id} requires a non-empty name.`);
  }
  const name = raw.name.trim();
  if (name.includes("/") || name.includes("\\") || name === "." || name === "..") {
    throw new Error(`Global Library asset ${id} name "${name}" must be a single filename.`);
  }
  const lower = name.toLowerCase();
  const allowedExts = assetKindExtensions[kind];
  if (!allowedExts.some(ext => lower.endsWith(ext))) {
    throw new Error(
      `Global Library asset ${id} (${kind}) filename "${name}" must end with one of: ${allowedExts.join(", ")}.`,
    );
  }
  if (typeof raw.url !== "string" || raw.url.trim().length === 0) {
    throw new Error(`Global Library asset ${id} requires a non-empty url.`);
  }
  return {
    kind,
    name,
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
  const id = raw.id.trim();
  if (typeof raw.category !== "string" || !validCardCategories.has(raw.category)) {
    throw new Error(`Global Library card ${id} has invalid category ${String(raw.category)}.`);
  }
  const category = raw.category as GlobalLibraryCardCategory;
  if (typeof raw.title !== "string" && !isPlainObject(raw.title)) {
    throw new Error(`Global Library card ${id} requires a title.`);
  }
  const preview = resolvePreview(raw.preview, baseUrl);
  if (raw.kind === "asset") {
    if (typeof raw.asset !== "string" || raw.asset.trim().length === 0) {
      throw new Error(`Global Library asset card ${id} requires a non-empty asset reference.`);
    }
    return {
      ...(raw as unknown as Extract<GlobalLibraryCardEntry, { kind: "asset" }>),
      id,
      category,
      asset: raw.asset.trim(),
      ...(preview === undefined ? {} : { preview }),
    };
  }
  if (raw.kind !== "component" && raw.kind !== "process" && raw.kind !== "adjust" && raw.kind !== "transition") {
    throw new Error(`Global Library card ${id} has invalid kind ${String(raw.kind)}.`);
  }
  if (typeof raw.package !== "string" || raw.package.trim().length === 0) {
    throw new Error(`Global Library card ${id} requires a non-empty package.`);
  }
  if (typeof raw.offering !== "string" || raw.offering.trim().length === 0) {
    throw new Error(`Global Library card ${id} requires a non-empty offering.`);
  }
  let scopes: readonly ("item" | "track" | "bus")[] | undefined;
  if (raw.scopes !== undefined) {
    if (!Array.isArray(raw.scopes) || raw.scopes.length === 0
      || !raw.scopes.every(scope => typeof scope === "string" && validProcessScopes.has(scope))) {
      throw new Error(`Global Library card ${id} has invalid scopes.`);
    }
    scopes = raw.scopes as readonly ("item" | "track" | "bus")[];
  }
  let onItem: "picture" | "audio" | undefined;
  if (raw.onItem !== undefined) {
    if (raw.onItem !== "picture" && raw.onItem !== "audio") {
      throw new Error(`Global Library card ${id} has invalid onItem ${String(raw.onItem)}.`);
    }
    onItem = raw.onItem;
  }
  return {
    ...(raw as unknown as Exclude<GlobalLibraryCardEntry, { kind: "asset" }>),
    id,
    category,
    package: raw.package.trim(),
    offering: raw.offering.trim(),
    ...(scopes === undefined ? {} : { scopes }),
    ...(onItem === undefined ? {} : { onItem }),
    ...(preview === undefined ? {} : { preview }),
  };
}

export function parseCatalogIndex(
  raw: unknown,
  baseUrl?: string,
  options: ParseCatalogIndexOptions = {},
): GlobalLibraryCatalogIndex {
  const strict = options.strict === true;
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
    try {
      assets[id] = parseAssetObject(id, entry, baseUrl);
    } catch (error) {
      if (strict) throw error;
    }
  }

  const subcategories: Record<string, readonly GlobalLibrarySubcategoryEntry[]> = {};
  if (isPlainObject(raw.subcategories)) {
    for (const [category, list] of Object.entries(raw.subcategories)) {
      if (!validCardCategories.has(category)) {
        if (strict) throw new Error(`Global Library subcategories references unknown category ${category}.`);
        continue;
      }
      if (Array.isArray(list)) {
        subcategories[category] = list as readonly GlobalLibrarySubcategoryEntry[];
      }
    }
  }

  const cards: GlobalLibraryCardEntry[] = [];
  const seenCardIds = new Set<string>();
  for (let idx = 0; idx < raw.cards.length; idx += 1) {
    try {
      const card = parseCard(raw.cards[idx], idx, baseUrl);
      if (seenCardIds.has(card.id)) {
        throw new Error(`Global Library catalog repeats card id "${card.id}".`);
      }
      if (card.kind === "asset") {
        if (!Object.hasOwn(assets, card.asset)) {
          throw new Error(`Global Library asset card "${card.id}" references missing asset "${card.asset}".`);
        }
      } else {
        if (!Object.hasOwn(packages, card.package)) {
          throw new Error(`Global Library card "${card.id}" references missing package "${card.package}".`);
        }
        for (const [slot, assetRef] of Object.entries(card.overrides?.assets ?? {})) {
          if (!assetRef.startsWith("assets/") && !Object.hasOwn(assets, assetRef)) {
            throw new Error(
              `Global Library card "${card.id}" override asset slot "${slot}" references missing asset "${assetRef}".`,
            );
          }
        }
      }
      if (strict && card.subcategories !== undefined) {
        const declared = subcategories[card.category];
        if (declared !== undefined && declared.length > 0) {
          const allowedSubs = new Set(declared.map(sub => sub.id));
          for (const subId of card.subcategories) {
            if (!allowedSubs.has(subId)) {
              throw new Error(
                `Global Library card "${card.id}" references undeclared subcategory "${subId}" for category "${card.category}".`,
              );
            }
          }
        }
      }
      seenCardIds.add(card.id);
      cards.push(card);
    } catch (error) {
      if (strict) throw error;
    }
  }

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
  const catalogMetaPath = join(options.libraryRoot, "catalog", "meta.json");
  const snapshot = options.defaultSnapshot ?? defaultGlobalLibraryCatalogSnapshot;
  let memoryIndex: LoadedCatalogIndex | undefined;
  let memoryUrl: string | undefined;
  let memoryFingerprint: string | undefined;
  let revalidating: Promise<void> | undefined;
  let lastRemoteAttemptAt = 0;
  let closed = false;

  const resolveCurrentUrl = (): string | undefined => {
    const configuredUrl = options.catalogUrl?.()?.trim()
      || process.env.HYPIT_LIBRARY_CATALOG_URL?.trim()
      || defaultGlobalLibraryCatalogUrl;
    return configuredUrl ? normalizeIndexUrl(configuredUrl) : undefined;
  };

  async function readCachedForUrl(expectedUrl: string | undefined): Promise<GlobalLibraryCatalogIndex | undefined> {
    if (!existsSync(catalogCachePath)) return undefined;
    try {
      if (existsSync(catalogMetaPath)) {
        const meta = JSON.parse(await readFile(catalogMetaPath, "utf8")) as { url?: unknown };
        if (typeof meta.url === "string" && expectedUrl !== undefined && meta.url !== expectedUrl) {
          return undefined;
        }
      } else if (expectedUrl !== undefined && expectedUrl !== defaultGlobalLibraryCatalogUrl) {
        return undefined;
      }
      const raw = JSON.parse(await readFile(catalogCachePath, "utf8")) as unknown;
      return parseCatalogIndex(raw, expectedUrl);
    } catch {
      return undefined;
    }
  }

  async function writeDiskCache(index: GlobalLibraryCatalogIndex, sourceUrl: string): Promise<void> {
    await mkdir(dirname(catalogCachePath), { recursive: true });
    await writeFile(catalogCachePath, `${JSON.stringify(index, null, 2)}\n`, "utf8");
    await writeFile(catalogMetaPath, `${JSON.stringify({ url: sourceUrl, cachedAt: new Date().toISOString() }, null, 2)}\n`, "utf8");
  }

  async function fetchRemote(indexUrl: string, timeoutMs: number, attempts: number): Promise<LoadedCatalogIndex> {
    lastRemoteAttemptAt = Date.now();
    const bytes = await fetchBytes(indexUrl, timeoutMs, undefined, attempts);
    const parsed = parseCatalogIndex(JSON.parse(bytes.toString("utf8")), indexUrl);
    await writeDiskCache(parsed, indexUrl);
    return { index: parsed, source: "remote" };
  }

  function scheduleBackgroundRevalidate(indexUrl: string): void {
    if (closed || revalidating !== undefined) return;
    if (Date.now() - lastRemoteAttemptAt < 30_000) return;
    const targetUrl = indexUrl;
    const task = (async () => {
      try {
        const fresh = await fetchRemote(targetUrl, 4_000, 1);
        if (closed || resolveCurrentUrl() !== targetUrl) return;
        const nextFingerprint = JSON.stringify(fresh.index);
        const changed = memoryIndex?.source !== "remote" || memoryFingerprint !== nextFingerprint;
        memoryIndex = fresh;
        memoryUrl = targetUrl;
        memoryFingerprint = nextFingerprint;
        if (changed) options.onRefreshed?.();
      } catch {
        // Offline-safe background SWR silently keeps disk cache / snapshot.
      }
    })().finally(() => {
      if (revalidating === task) revalidating = undefined;
    });
    revalidating = task;
  }

  return {
    async load(refresh = false): Promise<LoadedCatalogIndex> {
      const indexUrl = resolveCurrentUrl();
      if (memoryIndex !== undefined && memoryUrl !== indexUrl) {
        memoryIndex = undefined;
        memoryFingerprint = undefined;
        lastRemoteAttemptAt = 0;
      }

      if (!refresh && memoryIndex !== undefined) {
        if (indexUrl !== undefined && memoryIndex.source !== "remote") {
          scheduleBackgroundRevalidate(indexUrl);
        }
        return memoryIndex;
      }

      if (refresh) {
        const previous = memoryIndex;
        if (indexUrl !== undefined) {
          try {
            const fresh = await fetchRemote(indexUrl, 8_000, 2);
            memoryIndex = fresh;
            memoryUrl = indexUrl;
            memoryFingerprint = JSON.stringify(fresh.index);
            if (previous !== undefined || refresh) options.onRefreshed?.();
            return fresh;
          } catch {
            // Fall through to cache / snapshot when explicit refresh fails offline.
          }
        }
      } else if (indexUrl !== undefined && isLocalCatalogUrl(indexUrl)) {
        // Local file:// or loopback HTTP catalogs respond in milliseconds; fetch directly for fresh state.
        try {
          const fresh = await fetchRemote(indexUrl, 2_000, 1);
          memoryIndex = fresh;
          memoryUrl = indexUrl;
          memoryFingerprint = JSON.stringify(fresh.index);
          return fresh;
        } catch {
          // Fall through to cache / snapshot.
        }
      }

      const cached = await readCachedForUrl(indexUrl);
      if (cached !== undefined) {
        memoryIndex = { index: cached, source: "cache" };
        memoryUrl = indexUrl;
        memoryFingerprint = JSON.stringify(cached);
        if (!refresh && indexUrl !== undefined) scheduleBackgroundRevalidate(indexUrl);
        return memoryIndex;
      }

      const parsedSnapshot = parseCatalogIndex(snapshot, indexUrl);
      memoryIndex = { index: parsedSnapshot, source: "snapshot" };
      memoryUrl = indexUrl;
      memoryFingerprint = JSON.stringify(parsedSnapshot);
      if (!refresh && indexUrl !== undefined) scheduleBackgroundRevalidate(indexUrl);
      return memoryIndex;
    },

    close() {
      closed = true;
    },
  };
}
