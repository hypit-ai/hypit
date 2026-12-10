import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  globalLibraryCatalogFormat,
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

export function parseCatalogIndex(raw: unknown): GlobalLibraryCatalogIndex {
  if (!isPlainObject(raw)) {
    throw new Error("Global Library catalog index must be a JSON object.");
  }
  if (raw.format !== globalLibraryCatalogFormat) {
    throw new Error(`Global Library catalog index requires format ${globalLibraryCatalogFormat}.`);
  }
  if (!isPlainObject(raw.packages)) {
    throw new Error("Global Library catalog index requires a packages object.");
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
      ...(typeof entry.tarballUrl === "string" && entry.tarballUrl.length > 0 ? { tarballUrl: entry.tarballUrl } : {}),
      ...(typeof entry.sha256 === "string" && entry.sha256.length > 0 ? { sha256: entry.sha256 } : {}),
      ...(typeof entry.bytes === "number" && Number.isSafeInteger(entry.bytes) && entry.bytes >= 0 ? { bytes: entry.bytes } : {}),
      ...(typeof entry.minEngineVersion === "string" && entry.minEngineVersion.length > 0 ? { minEngineVersion: entry.minEngineVersion } : {}),
      ...(entry.bundled === true ? { bundled: true } : {}),
    };
  }
  const subcategories: Record<string, readonly GlobalLibrarySubcategoryEntry[]> = {};
  if (isPlainObject(raw.subcategories)) {
    for (const [category, list] of Object.entries(raw.subcategories)) {
      if (Array.isArray(list)) {
        subcategories[category] = list as readonly GlobalLibrarySubcategoryEntry[];
      }
    }
  }
  return {
    format: globalLibraryCatalogFormat,
    ...(typeof raw.updatedAt === "string" ? { updatedAt: raw.updatedAt } : {}),
    packages,
    subcategories: subcategories as GlobalLibraryCatalogIndex["subcategories"],
    cards: raw.cards as GlobalLibraryCatalogIndex["cards"],
    assets: Array.isArray(raw.assets) ? raw.assets as GlobalLibraryCatalogIndex["assets"] : [],
  };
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
      if (configuredUrl) {
        try {
          const indexUrl = configuredUrl.endsWith(".json")
            ? configuredUrl
            : `${configuredUrl.replace(/\/+$/u, "")}/catalog/index.json`;
          const bytes = await fetchBytes(indexUrl, 10_000);
          const parsed = parseCatalogIndex(JSON.parse(bytes.toString("utf8")));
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
          const parsed = parseCatalogIndex(raw);
          memoryIndex = { index: parsed, source: "cache" };
          return memoryIndex;
        } catch {
          // Corrupt disk cache falls through to app-shipped snapshot.
        }
      }
      memoryIndex = { index: snapshot, source: "snapshot" };
      return memoryIndex;
    },
  };
}
