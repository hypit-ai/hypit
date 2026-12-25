import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createCdnChannelSyncer,
  defaultOfficialCdnOrigin,
  normalizeCdnChannelUrl,
} from "@hypit/project/node";
import type { GlobalLibraryCatalogIndex } from "../../types.js";
import { defaultGlobalLibraryCatalogSnapshot } from "../default-catalog.js";
import {
  isEngineVersionSatisfied,
  parseCatalogIndex,
  sha256Hex,
  type ParseCatalogIndexOptions,
} from "./catalog-parse.js";

export { isEngineVersionSatisfied, parseCatalogIndex, sha256Hex, type ParseCatalogIndexOptions };

export const defaultGlobalLibraryCatalogUrl = `${defaultOfficialCdnOrigin}/library/v1/latest.json`;

export type LoadedCatalogIndex = {
  readonly index: GlobalLibraryCatalogIndex;
  readonly source: "snapshot" | "cache" | "remote";
  readonly revision?: string;
};

export type LibraryGrantedObject = {
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
};

export type LibraryContentGrantResolver = {
  resolvePackage(input: {
    readonly packageName: string;
    readonly revision?: string;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly tarball: LibraryGrantedObject;
    readonly blobs?: Readonly<Record<string, LibraryGrantedObject>>;
  }>;
  resolveAsset(input: {
    readonly assetId: string;
    readonly revision?: string;
    readonly signal?: AbortSignal;
  }): Promise<LibraryGrantedObject>;
};

export function isProtectedCdnUrl(urlString: string | undefined): boolean {
  if (urlString === undefined) return false;
  try {
    const parsed = new URL(urlString);
    return (parsed.protocol === "https:" || parsed.protocol === "http:")
      && parsed.pathname.startsWith("/protected/");
  } catch {
    return false;
  }
}

export type NodeCatalogSource = {
  load(refresh?: boolean): Promise<LoadedCatalogIndex>;
  close?(): void;
};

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

export function createNodeCatalogSource(options: {
  readonly libraryRoot: string;
  readonly catalogUrl?: () => string | undefined;
  readonly defaultSnapshot?: GlobalLibraryCatalogIndex;
  readonly onRefreshed?: () => void;
}): NodeCatalogSource {
  const snapshot = options.defaultSnapshot ?? defaultGlobalLibraryCatalogSnapshot;
  const resolveUrl = (): string | undefined => {
    const configuredUrl = options.catalogUrl?.()?.trim()
      || process.env.HYPIT_LIBRARY_CATALOG_URL?.trim()
      || defaultGlobalLibraryCatalogUrl;
    return configuredUrl ? normalizeCdnChannelUrl(configuredUrl, "library/v1") : undefined;
  };

  const syncer = createCdnChannelSyncer<GlobalLibraryCatalogIndex>({
    channel: "library/v1",
    cacheDir: join(options.libraryRoot, "catalog"),
    resolveUrl,
    revalidateIntervalMs: 30_000,
    backgroundTimeoutMs: 4_000,
    refreshTimeoutMs: 8_000,
    parse: (raw, context) => parseCatalogIndex(raw, context.baseUrl),
    loadBundled: async baseUrl => {
      const parsed = parseCatalogIndex(snapshot, baseUrl);
      const bytes = Buffer.from(JSON.stringify(parsed));
      return { value: parsed, revision: sha256Hex(bytes) };
    },
    onUpdated: () => options.onRefreshed?.(),
  });

  return {
    async load(refresh = false): Promise<LoadedCatalogIndex> {
      const loaded = await syncer.load({ refresh });
      return {
        index: loaded.value,
        source: loaded.source === "bundled" ? "snapshot" : loaded.source,
        revision: loaded.revision,
      };
    },
    close() {
      syncer.close();
    },
  };
}
