import { join, resolve } from "node:path";
import type { BundledNodeHypitPackage, NodeProjectPackageLocator } from "@hypit/project/node";
import type { ApplicationJobTracker } from "../../jobs.js";
import type {
  AdoptLibraryAssetResult,
  ApplicationLibraryChangeEvent,
  ApplicationLibraryChangeListener,
  ApplicationLibraryService,
  PrepareLibraryCardInput,
  PrepareLibraryCardResult,
} from "../../library.js";
import type { GlobalLibraryCatalogIndex, GlobalLibraryProjection } from "../../types.js";
import { createNodeApplicationAssetLibrary, type NodeApplicationAssetLibrary } from "./assets.js";
import { createNodeCatalogSource, defaultGlobalLibraryCatalogUrl } from "./catalog-source.js";
import { createNodeApplicationComponentLibrary, extractTarGzSafely, type NodeApplicationComponentLibrary } from "./components.js";

export { defaultGlobalLibraryCatalogUrl, extractTarGzSafely };

export type OpenNodeApplicationLibraryOptions = {
  readonly dataRoot: string;
  readonly bundledPackages?: readonly BundledNodeHypitPackage[];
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
  packageLocator(): NodeProjectPackageLocator;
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
    catalog,
    ...(options.bundledPackages === undefined ? {} : { bundledPackages: options.bundledPackages }),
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
    const refresh = observeOptions?.refresh === true;
    // Load once via components (which refreshes shared catalog source if requested), then read cached assets.
    const comp = await components.observe({ refresh });
    const assetView = await assets.observe({ refresh: false });
    return {
      source: comp.source,
      ...(comp.updatedAt === undefined ? {} : { updatedAt: comp.updatedAt }),
      packages: comp.packages,
      subcategories: comp.subcategories,
      cards: comp.cards,
      assets: assetView.assets,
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

    const ensuredComponent = await components.ensurePackage({
      package: card.package,
      offering: card.offering,
      ...(input.project === undefined ? {} : { project: input.project }),
    });

    const resolvedAssets: Record<string, string> = {};
    const adoptedAssets: AdoptLibraryAssetResult[] = [];
    const declaredAssets = Object.entries(card.overrides?.assets ?? {});
    if (declaredAssets.length > 0) {
      const knownGlobalAssets = new Set(loaded.index.assets.map(entry => entry.id));
      for (const [slot, assetRef] of declaredAssets) {
        if (input.project === undefined) {
          if (knownGlobalAssets.has(assetRef)) {
            await assets.ensure(assetRef);
          }
          continue;
        }
        if (knownGlobalAssets.has(assetRef)) {
          const adopted = await assets.adoptToProject(assetRef, input.project);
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
      cardId: card.id,
      package: ensuredComponent.package,
      offering: card.offering,
      version: ensuredComponent.version,
      bundled: ensuredComponent.bundled,
      downloaded: ensuredComponent.downloaded,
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
    packageLocator: () => components.packageLocator(),
    observe,
    refreshCatalog: () => observe({ refresh: true }),
    prepareCard,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      listeners.clear();
    },
  };
}
