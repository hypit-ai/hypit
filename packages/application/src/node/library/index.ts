import { join, resolve } from "node:path";
import type { ApplicationJobTracker } from "../../jobs.js";
import type {
  AdoptLibraryAssetResult,
  ApplicationLibraryChangeEvent,
  ApplicationLibraryChangeListener,
  ApplicationLibraryService,
  PrepareLibraryCardInput,
  PrepareLibraryCardResult,
} from "../../library.js";
import {
  resolveGlobalLibraryText,
  type GlobalLibraryCatalogIndex,
  type GlobalLibraryProjectedCard,
  type GlobalLibraryProjection,
} from "../../types.js";
import { createNodeApplicationAssetLibrary, type NodeApplicationAssetLibrary } from "./assets.js";
import {
  createNodeCatalogSource,
  defaultGlobalLibraryCatalogUrl,
  isEngineVersionSatisfied,
  parseCatalogIndex,
  type ParseCatalogIndexOptions,
} from "./catalog-source.js";
import {
  createNodeApplicationComponentLibrary,
  extractTarGzSafely,
  type BundledLibraryPackage,
  type NodeApplicationComponentLibrary,
} from "./components.js";

export {
  defaultGlobalLibraryCatalogUrl,
  extractTarGzSafely,
  isEngineVersionSatisfied,
  parseCatalogIndex,
  type BundledLibraryPackage,
  type ParseCatalogIndexOptions,
};

export type OpenNodeApplicationLibraryOptions = {
  readonly dataRoot: string;
  /** Optional shared CAS blob cache directory (defaults to `<dataRoot>/library/blobs`). */
  readonly blobCacheDir?: string;
  readonly bundledPackages?: readonly BundledLibraryPackage[];
  /** Running Hypit engine semver (used to evaluate `minEngineVersion` compatibility). */
  readonly engineVersion?: string;
  /** Optional dynamic catalog URL resolver (e.g. `settings.registryUrl` or `HYPIT_LIBRARY_CATALOG_URL`). */
  readonly catalogUrl?: () => string | undefined;
  /** Optional override for the app-shipped offline fallback catalog snapshot. */
  readonly defaultSnapshot?: GlobalLibraryCatalogIndex;
  /** Optional shared ApplicationHost job tracker for reporting download activity and cancellation. */
  readonly jobs?: ApplicationJobTracker;
};

export interface NodeApplicationLibraryService extends ApplicationLibraryService {
  readonly root: string;
  readonly componentsDir: string;
  readonly assetsDir: string;
  readonly components: NodeApplicationComponentLibrary;
  readonly assets: NodeApplicationAssetLibrary;
}

export function openNodeApplicationLibrary(
  options: OpenNodeApplicationLibraryOptions,
): NodeApplicationLibraryService {
  const libraryRoot = resolve(options.dataRoot, "library");
  const componentsDir = join(libraryRoot, "components");
  const assetsDir = join(libraryRoot, "assets");
  const listeners = new Set<ApplicationLibraryChangeListener>();

  const emit = (event: ApplicationLibraryChangeEvent) => {
    for (const listener of listeners) {
      try { listener(event); } catch { /* Observers cannot veto library updates. */ }
    }
  };

  const catalog = createNodeCatalogSource({
    libraryRoot,
    ...(options.catalogUrl === undefined ? {} : { catalogUrl: options.catalogUrl }),
    ...(options.defaultSnapshot === undefined ? {} : { defaultSnapshot: options.defaultSnapshot }),
    onRefreshed: () => emit({ scope: "catalog" }),
  });

  const components = createNodeApplicationComponentLibrary({
    componentsDir,
    ...(options.blobCacheDir === undefined ? {} : { blobCacheDir: options.blobCacheDir }),
    catalog,
    ...(options.bundledPackages === undefined ? {} : { bundledPackages: options.bundledPackages }),
    ...(options.engineVersion === undefined ? {} : { engineVersion: options.engineVersion }),
    ...(options.jobs === undefined ? {} : { jobs: options.jobs }),
    onChanged: () => emit({ scope: "components" }),
  });

  const assets = createNodeApplicationAssetLibrary({
    assetsDir,
    catalog,
    ...(options.jobs === undefined ? {} : { jobs: options.jobs }),
    onChanged: () => emit({ scope: "assets" }),
  });

  async function observe(observeOptions?: { readonly refresh?: boolean }): Promise<GlobalLibraryProjection> {
    const { index, source } = await catalog.load(observeOptions?.refresh === true);
    const comp = await components.observe({ refresh: false });
    const assetView = await assets.observe({ refresh: false });

    const projectedCards: GlobalLibraryProjectedCard[] = [];
    for (const card of index.cards) {
      if (card.kind === "asset") {
        const assetEntry = assetView.assets[card.asset];
        if (assetEntry === undefined) continue;
        projectedCards.push({
          ...card,
          assetKind: assetEntry.kind,
          resident: assetEntry.resident,
          ...(assetEntry.durationSeconds === undefined ? {} : { durationSeconds: assetEntry.durationSeconds }),
          ...(assetEntry.width === undefined ? {} : { width: assetEntry.width }),
          ...(assetEntry.height === undefined ? {} : { height: assetEntry.height }),
        });
      } else {
        const pkg = comp.packages[card.package];
        const companionRefs = Object.values(card.overrides?.assets ?? {});
        const companionsResident = companionRefs.every(ref =>
          ref.startsWith("assets/") || assetView.assets[ref]?.resident === true,
        );
        projectedCards.push({
          ...card,
          version: pkg?.version ?? "0.1.0",
          ...(pkg?.bundled === true ? { bundled: true } : {}),
          ...(pkg?.incompatible === true ? { incompatible: true } : {}),
          resident: pkg?.resident === true && companionsResident,
        });
      }
    }

    return {
      source,
      ...(index.updatedAt === undefined ? {} : { updatedAt: index.updatedAt }),
      packages: comp.packages,
      assets: assetView.assets,
      subcategories: index.subcategories,
      cards: projectedCards,
    };
  }

  async function prepareCard(input: PrepareLibraryCardInput): Promise<PrepareLibraryCardResult> {
    const cardId = input.cardId.trim();
    if (cardId.length === 0) throw new Error("Card preparation requires a non-empty cardId.");
    let loaded = await catalog.load(false);
    let card = loaded.index.cards.find(entry => entry.id === cardId);
    if (card === undefined) {
      loaded = await catalog.load(true);
      card = loaded.index.cards.find(entry => entry.id === cardId);
    }
    if (card === undefined) {
      throw new Error(`Global Library card ${cardId} was not found in the catalog.`);
    }

    if (card.kind === "asset") {
      if (input.project === undefined) {
        const ensured = await assets.ensure(card.asset);
        return {
          kind: "asset",
          cardId: card.id,
          assetId: card.asset,
          filename: ensured.filename,
          mediaType: ensured.mediaType,
          downloaded: ensured.downloaded,
        };
      }
      const displayName = resolveGlobalLibraryText(card.title, input.locale) || undefined;
      const adopted = await assets.adoptToProject(
        card.asset,
        input.project,
        displayName === undefined ? undefined : { displayName },
      );
      return {
        kind: "asset",
        cardId: card.id,
        assetId: card.asset,
        filename: adopted.filename,
        mediaType: adopted.mediaType,
        downloaded: adopted.downloaded,
        adoptedPath: adopted.adoptedPath,
        reused: adopted.reused,
      };
    }

    let pkgVersion: string;
    let pkgBundled: boolean;
    let pkgDownloaded: boolean;
    let adoptedPath: string | undefined;
    let reused: boolean | undefined;

    if (input.project === undefined) {
      const ensured = await components.ensure(card.package);
      pkgVersion = ensured.version;
      pkgBundled = ensured.bundled;
      pkgDownloaded = ensured.downloaded;
    } else {
      const adopted = await components.adoptToProject(card.package, input.project, {
        requiredOffering: card.offering,
      });
      pkgVersion = adopted.version;
      pkgBundled = adopted.bundled;
      pkgDownloaded = adopted.downloaded;
      adoptedPath = adopted.adoptedPath;
      reused = adopted.reused;
    }

    const resolvedAssets: Record<string, string> = {};
    const adoptedAssets: AdoptLibraryAssetResult[] = [];
    const declaredAssets = Object.entries(card.overrides?.assets ?? {});
    if (declaredAssets.length > 0) {
      for (const [slot, assetRef] of declaredAssets) {
        const knownGlobal = Object.hasOwn(loaded.index.assets, assetRef);
        if (input.project === undefined) {
          if (knownGlobal) {
            await assets.ensure(assetRef);
          }
          continue;
        }
        if (knownGlobal) {
          const matchingAssetCard = loaded.index.cards.find(entry => entry.kind === "asset" && entry.asset === assetRef);
          const displayName = matchingAssetCard !== undefined
            ? resolveGlobalLibraryText(matchingAssetCard.title, input.locale) || undefined
            : resolveGlobalLibraryText(card.title, input.locale) || undefined;
          const adopted = await assets.adoptToProject(
            assetRef,
            input.project,
            displayName === undefined ? undefined : { displayName },
          );
          resolvedAssets[slot] = adopted.adoptedPath;
          adoptedAssets.push(adopted);
        } else if (assetRef.startsWith("assets/")) {
          resolvedAssets[slot] = assetRef;
        } else {
          throw new Error(`Global Library card ${cardId} references unknown asset ${assetRef} for slot ${slot}.`);
        }
      }
    }

    return {
      kind: card.kind,
      cardId: card.id,
      package: card.package,
      offering: card.offering,
      version: pkgVersion,
      bundled: pkgBundled,
      downloaded: pkgDownloaded,
      ...(adoptedPath === undefined ? {} : { adoptedPath }),
      ...(reused === undefined ? {} : { reused }),
      resolvedAssets,
      adoptedAssets,
    };
  }

  return {
    root: libraryRoot,
    componentsDir,
    assetsDir,
    components,
    assets,
    observe,
    refreshCatalog: () => observe({ refresh: true }),
    prepareCard,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      catalog.close?.();
      listeners.clear();
    },
  };
}
