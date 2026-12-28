import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  createCdnChannelSyncer,
  defaultOfficialCdnOrigin,
  normalizeCdnChannelUrl,
} from "@hypit/application/node";
import {
  shelfFormat,
  type NleShelfCatalog,
  type NleShelfChangeListener,
  type NleShelfProjection,
  type ProjectedShelfCard,
  type ShelfSnapshot,
} from "./shelf.js";
import { parseShelfSnapshot, type ParseShelfOptions } from "./shelf-parse.js";

export { parseShelfSnapshot, type ParseShelfOptions };

export const defaultOfficialShelfCatalogUrl = `${defaultOfficialCdnOrigin}/shelf/v1/latest.json`;

const defaultShelfJsonUrl = new URL("../../shelf/default.json", import.meta.url);
const shelfRevalidateIntervalMs = 6 * 60 * 60 * 1000;

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function loadDefaultNleShelfSnapshot(baseUrl?: string): {
  readonly value: ShelfSnapshot;
  readonly revision: string;
  readonly rawBytes: Buffer;
  readonly publishedAt: string;
} {
  const rawBytes = readFileSync(defaultShelfJsonUrl);
  const value = parseShelfSnapshot(JSON.parse(rawBytes.toString("utf8")), baseUrl, { strict: true });
  if (value.updatedAt === undefined) {
    throw new Error("Bundled shelf snapshot requires a canonical ISO-8601 UTC updatedAt timestamp.");
  }
  return {
    value,
    revision: sha256Hex(rawBytes),
    rawBytes,
    publishedAt: value.updatedAt,
  };
}

export function resolveOfficialShelfCatalogUrl(override?: string | null): string | undefined {
  if (override === null) return undefined;
  const raw = override !== undefined
    ? override.trim()
    : (process.env.HYPIT_SHELF_CATALOG_URL?.trim() || defaultOfficialShelfCatalogUrl);
  const lower = raw.toLowerCase();
  if (raw === "" || lower === "off" || lower === "none") return undefined;
  return normalizeCdnChannelUrl(raw, "shelf/v1");
}

/** Minimal read-only Pack inventory handle injected from the host composition root (zero ApplicationHost coupling). */
export type NleShelfPacksSource = {
  observe(): Promise<{
    readonly packs: readonly {
      readonly id: string;
      readonly state: string;
      readonly incompatible?: boolean;
    }[];
  }>;
  subscribe(listener: () => void): () => void;
};

export type CreateNleShelfCatalogOptions = {
  readonly dataRoot?: string;
  readonly cacheRoot?: string;
  readonly packs?: NleShelfPacksSource;
  /** Explicit CDN URL override, callback, or `null` to disable remote sync. */
  readonly catalogUrl?: string | null | (() => string | null | undefined);
};

/** Create the process-shared read-only NLE Shelf catalog (`shelf/v1` CDN syncer + local Pack readiness join). */
export function createNleShelfCatalog(
  options: CreateNleShelfCatalogOptions = {},
): NleShelfCatalog {
  const baseCache = options.cacheRoot ?? (options.dataRoot === undefined ? undefined : join(options.dataRoot, "cache"));
  const shelfCacheDir = baseCache === undefined ? undefined : resolve(baseCache, "channels", "shelf");
  const listeners = new Set<NleShelfChangeListener>();
  let closed = false;

  const emit = () => {
    if (closed) return;
    for (const listener of listeners) {
      try { listener(); } catch { /* Observers cannot veto shelf updates. */ }
    }
  };

  const resolveCatalogUrl = (): string | undefined => {
    const raw = typeof options.catalogUrl === "function" ? options.catalogUrl() : options.catalogUrl;
    return resolveOfficialShelfCatalogUrl(raw);
  };

  let bundledCache: {
    readonly baseUrl: string | undefined;
    readonly loaded: ReturnType<typeof loadDefaultNleShelfSnapshot>;
  } | undefined;
  const loadBundled = (baseUrl: string | undefined) => {
    if (bundledCache !== undefined && bundledCache.baseUrl === baseUrl) return bundledCache.loaded;
    const loaded = loadDefaultNleShelfSnapshot(baseUrl);
    bundledCache = { baseUrl, loaded };
    return loaded;
  };

  const syncer = shelfCacheDir === undefined
    ? undefined
    : createCdnChannelSyncer<ShelfSnapshot>({
        channel: "shelf/v1",
        cacheDir: shelfCacheDir,
        resolveUrl: resolveCatalogUrl,
        revalidateIntervalMs: shelfRevalidateIntervalMs,
        backgroundTimeoutMs: 4_000,
        refreshTimeoutMs: 8_000,
        parse: (raw, context) => parseShelfSnapshot(raw, context.baseUrl, {
          onWarning: message => console.warn(`[hypit-shelf] ${message}`),
        }),
        loadBundled: async baseUrl => loadBundled(baseUrl),
        onUpdated: () => emit(),
      });

  const unsubscribePacks = options.packs?.subscribe(() => emit());

  return {
    async observe(observeOptions?: { readonly refresh?: boolean }): Promise<NleShelfProjection> {
      const [loaded, packsProjection] = await Promise.all([
        syncer === undefined
          ? Promise.resolve({
              ...loadBundled(resolveCatalogUrl()),
              source: "bundled" as const,
            })
          : syncer.load({ refresh: observeOptions?.refresh === true }),
        options.packs === undefined ? Promise.resolve({ packs: [] }) : options.packs.observe(),
      ]);
      const packsById = new Map(packsProjection.packs.map(pack => [pack.id, pack] as const));
      const cards: ProjectedShelfCard[] = loaded.value.cards.map(card => {
        const ownerPack = packsById.get(card.packId);
        const ready = ownerPack?.state === "ready";
        const incompatible = ownerPack?.incompatible === true;
        return {
          ...card,
          ready,
          ...(incompatible ? { incompatible: true } : {}),
        };
      });
      const updatedAt = loaded.value.updatedAt ?? loaded.publishedAt;
      return {
        format: shelfFormat,
        source: loaded.source,
        revision: loaded.revision,
        ...(updatedAt === undefined ? {} : { updatedAt }),
        subcategories: loaded.value.subcategories,
        cards,
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    checkNow() {
      if (closed) return;
      syncer?.checkNow();
    },
    close() {
      closed = true;
      unsubscribePacks?.();
      syncer?.close();
      listeners.clear();
    },
  };
}
