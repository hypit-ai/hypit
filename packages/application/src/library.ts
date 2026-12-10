import type { ProjectHost, ProjectManifest } from "@hypit/project";
import type {
  GlobalLibraryProjectedAsset,
  GlobalLibraryProjectedCard,
  GlobalLibraryProjectedPackage,
  GlobalLibraryProjection,
} from "./types.js";

export type ApplicationLibraryChangeScope = "catalog" | "components" | "assets";

export type ApplicationLibraryChangeEvent = {
  readonly scope: ApplicationLibraryChangeScope;
};

export type ApplicationLibraryChangeListener = (event: ApplicationLibraryChangeEvent) => void;

export type EnsureLibraryComponentInput = {
  readonly package: string;
  readonly version?: string;
  readonly offering?: string;
  /** Optional open ProjectHost to link this package into `hypit.project.json` and refresh live components. */
  readonly project?: ProjectHost;
};

export type EnsureLibraryComponentResult = {
  readonly package: string;
  readonly version: string;
  readonly directory: string;
  readonly bundled: boolean;
  readonly downloaded: boolean;
  readonly manifest?: ProjectManifest;
};

export type EnsureProjectPackagesResult = {
  readonly ensured: readonly string[];
  readonly skipped: readonly string[];
};

export type EjectComponentResult = {
  readonly id: string;
  readonly package: string;
  readonly directory: string;
};

export type EnsureLibraryAssetResult = {
  readonly id: string;
  readonly filename: string;
  readonly cachePath: string;
  readonly mediaType: string;
  readonly downloaded: boolean;
};

export type AdoptLibraryAssetResult = EnsureLibraryAssetResult & {
  readonly adoptedPath: string;
  readonly reused: boolean;
};

export type PrepareLibraryCardInput = {
  readonly cardId: string;
  readonly project?: ProjectHost;
};

export type PrepareLibraryCardResult = {
  readonly cardId: string;
  readonly package: string;
  readonly offering: string;
  readonly version: string;
  readonly bundled: boolean;
  readonly downloaded: boolean;
  /** Map of component/operator asset slot name -> adopted project-relative path (under `assets/library/`). */
  readonly resolvedAssets: Readonly<Record<string, string>>;
  readonly adoptedAssets: readonly AdoptLibraryAssetResult[];
};

export type ApplicationComponentLibraryProjection = {
  readonly source: GlobalLibraryProjection["source"];
  readonly updatedAt?: string;
  readonly packages: Readonly<Record<string, GlobalLibraryProjectedPackage>>;
  readonly subcategories: GlobalLibraryProjection["subcategories"];
  readonly cards: readonly GlobalLibraryProjectedCard[];
};

export type ApplicationAssetLibraryProjection = {
  readonly source: GlobalLibraryProjection["source"];
  readonly updatedAt?: string;
  readonly assets: readonly GlobalLibraryProjectedAsset[];
};

/** Global official/distributed component package service owned by ApplicationHost. */
export interface ApplicationComponentLibraryService {
  observe(options?: { readonly refresh?: boolean }): Promise<ApplicationComponentLibraryProjection>;
  ensurePackage(input: EnsureLibraryComponentInput): Promise<EnsureLibraryComponentResult>;
  ensureProjectPackages(manifest: ProjectManifest, projectRoot?: string): Promise<EnsureProjectPackagesResult>;
  ejectToProject(input: {
    readonly project: ProjectHost;
    readonly package: string;
    readonly slug?: string;
  }): Promise<EjectComponentResult>;
}

/** Global distributed asset service owned by ApplicationHost. */
export interface ApplicationAssetLibraryService {
  observe(options?: { readonly refresh?: boolean }): Promise<ApplicationAssetLibraryProjection>;
  ensure(assetId: string): Promise<EnsureLibraryAssetResult>;
  adoptToProject(assetId: string, project: ProjectHost): Promise<AdoptLibraryAssetResult>;
}

/**
 * Symmetric Global Library domain owned by ApplicationHost (strictly mirroring ProjectHost's `assets` & `components`).
 * Serves pure Hypit distribution caching plus the declarative Card Entry Protocol (`prepareCard`).
 */
export interface ApplicationLibraryService {
  readonly components: ApplicationComponentLibraryService;
  readonly assets: ApplicationAssetLibraryService;
  observe(options?: { readonly refresh?: boolean }): Promise<GlobalLibraryProjection>;
  refreshCatalog(): Promise<GlobalLibraryProjection>;
  prepareCard(input: PrepareLibraryCardInput): Promise<PrepareLibraryCardResult>;
  subscribe(listener: ApplicationLibraryChangeListener): () => void;
  close?(): void | Promise<void>;
}
