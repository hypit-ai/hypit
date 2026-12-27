import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parsePackPackageName } from "@hypit/application";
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

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function loadDefaultNleShelfSnapshot(): {
  readonly value: ShelfSnapshot;
  readonly revision: string;
  readonly rawBytes: Buffer;
} {
  const rawBytes = readFileSync(defaultShelfJsonUrl);
  const value = parseShelfSnapshot(JSON.parse(rawBytes.toString("utf8")), undefined, { strict: true });
  return {
    value,
    revision: sha256Hex(rawBytes),
    rawBytes,
  };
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
  readonly catalogUrl?: () => string | undefined;
};

/** Create the process-shared read-only NLE Shelf catalog (`shelf/v1` CDN syncer + local Pack readiness join). */
export function createNleShelfCatalog(
  options: CreateNleShelfCatalogOptions = {},
): NleShelfCatalog {
  const baseCache = options.cacheRoot ?? (options.dataRoot === undefined ? undefined : join(options.dataRoot, "cache"));
  const shelfCacheDir = baseCache === undefined ? undefined : resolve(baseCache, "shelf");
  const listeners = new Set<NleShelfChangeListener>();
  let closed = false;

  const emit = () => {
    if (closed) return;
    for (const listener of listeners) {
      try { listener(); } catch { /* Observers cannot veto shelf updates. */ }
    }
  };

  const resolveCatalogUrl = (): string | undefined => {
    const configured = options.catalogUrl?.()?.trim()
      || process.env.HYPIT_SHELF_CATALOG_URL?.trim()
      || defaultOfficialShelfCatalogUrl;
    if (!configured || configured === "off" || configured === "none") return undefined;
    return normalizeCdnChannelUrl(configured, "shelf/v1");
  };

  let bundledCache: ReturnType<typeof loadDefaultNleShelfSnapshot> | undefined;
  const syncer = shelfCacheDir === undefined
    ? undefined
    : createCdnChannelSyncer<ShelfSnapshot>({
        channel: "shelf/v1",
        cacheDir: shelfCacheDir,
        resolveUrl: resolveCatalogUrl,
        revalidateIntervalMs: 30_000,
        backgroundTimeoutMs: 4_000,
        refreshTimeoutMs: 8_000,
        parse: (raw, context) => parseShelfSnapshot(raw, context.baseUrl),
        loadBundled: async () => (bundledCache ??= loadDefaultNleShelfSnapshot()),
        onUpdated: () => emit(),
      });

  const unsubscribePacks = options.packs?.subscribe(() => emit());

  return {
    async observe(observeOptions?: { readonly refresh?: boolean }): Promise<NleShelfProjection> {
      const [loaded, packsProjection] = await Promise.all([
        syncer === undefined
          ? Promise.resolve({
              ...(bundledCache ??= loadDefaultNleShelfSnapshot()),
              source: "bundled" as const,
            })
          : syncer.load({ refresh: observeOptions?.refresh === true }),
        options.packs === undefined ? Promise.resolve({ packs: [] }) : options.packs.observe(),
      ]);
      const packsById = new Map(packsProjection.packs.map(pack => [pack.id, pack] as const));
      const cards: ProjectedShelfCard[] = loaded.value.cards.map(card => {
        const ownerPack = packsById.get(card.packId);
        const ownerReady = ownerPack?.state === "ready";
        const ownerIncompatible = ownerPack?.incompatible === true;
        if (card.kind === "asset") {
          return {
            ...card,
            ready: ownerReady,
            ...(ownerIncompatible ? { incompatible: true } : {}),
          };
        }
        const parsedPkg = parsePackPackageName(card.package);
        const runtimePack = parsedPkg !== undefined && parsedPkg.packId !== card.packId
          ? packsById.get(parsedPkg.packId)
          : ownerPack;
        const ready = ownerReady && runtimePack?.state === "ready";
        const incompatible = ownerIncompatible || runtimePack?.incompatible === true;
        return {
          ...card,
          ready,
          ...(incompatible ? { incompatible: true } : {}),
        };
      });
      return {
        format: shelfFormat,
        source: loaded.source,
        revision: loaded.revision,
        ...(loaded.value.updatedAt === undefined ? {} : { updatedAt: loaded.value.updatedAt }),
        subcategories: loaded.value.subcategories,
        cards,
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      closed = true;
      unsubscribePacks?.();
      syncer?.close();
      listeners.clear();
    },
  };
}
