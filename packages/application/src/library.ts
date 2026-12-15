import type { ProjectHost } from "@hypit/project";
import type {
  GlobalLibraryProjectedAsset,
  GlobalLibraryProjectedPackage,
  GlobalLibraryProjection,
} from "./types.js";

export type ApplicationLibraryChangeScope = "catalog" | "components" | "assets";

export type ApplicationLibraryChangeEvent = {
  readonly scope: ApplicationLibraryChangeScope;
};

export type ApplicationLibraryChangeListener = (event: ApplicationLibraryChangeEvent) => void;

export type EnsureLibraryComponentResult = {
  readonly package: string;
  readonly version: string;
  readonly directory: string;
  readonly bundled: boolean;
  readonly downloaded: boolean;
};

export type AdoptLibraryComponentOptions = {
  readonly version?: string;
  /** Optional catalog offering id required to exist in the adopted package (triggers safe upgrade if missing). */
  readonly requiredOffering?: string;
  /** Allow overwriting locally modified files when upgrading an existing adopted package. */
  readonly forceUpgrade?: boolean;
};

export type AdoptLibraryComponentResult = EnsureLibraryComponentResult & {
  /** Project-relative adopted directory (under `components/library/<safePkg>`). */
  readonly adoptedPath: string;
  readonly reused: boolean;
  readonly upgraded?: boolean;
};

export type EnsureLibraryAssetResult = {
  readonly id: string;
  readonly filename: string;
  readonly cachePath: string;
  readonly mediaType: string;
  readonly downloaded: boolean;
};

export type ResidentLibraryAsset = {
  readonly id: string;
  readonly filename: string;
  readonly cachePath: string;
  readonly mediaType: string;
  readonly sha256?: string;
};

export type AdoptLibraryAssetOptions = {
  /** Optional localized display name (for example from an AssetCard title) with collision-safe deduplication. */
  readonly displayName?: string;
  /** Ordinary virtual folder name in `assets/library.json` for first-time adoption (defaults to `"Library"`; `null` places in root). */
  readonly folderName?: string | null;
};

export type AdoptLibraryAssetResult = EnsureLibraryAssetResult & {
  readonly adoptedPath: string;
  readonly reused: boolean;
};

export type PrepareLibraryCardInput = {
  readonly cardId: string;
  readonly project?: ProjectHost;
  readonly locale?: string;
};

export type PrepareLibraryPackageCardResult = {
  readonly kind: "component" | "process" | "adjust" | "transition";
  readonly cardId: string;
  readonly package: string;
  readonly offering: string;
  readonly version: string;
  readonly bundled: boolean;
  readonly downloaded: boolean;
  readonly adoptedPath?: string;
  readonly reused?: boolean;
  /** Map of component/operator asset slot name -> adopted project-relative path (under `assets/library/`). */
  readonly resolvedAssets: Readonly<Record<string, string>>;
  readonly adoptedAssets: readonly AdoptLibraryAssetResult[];
};

export type PrepareLibraryAssetCardResult = {
  readonly kind: "asset";
  readonly cardId: string;
  readonly assetId: string;
  readonly filename: string;
  readonly mediaType: string;
  readonly downloaded: boolean;
  readonly adoptedPath?: string;
  readonly reused?: boolean;
};

export type PrepareLibraryCardResult = PrepareLibraryPackageCardResult | PrepareLibraryAssetCardResult;

export type ApplicationComponentLibraryProjection = {
  readonly source: GlobalLibraryProjection["source"];
  readonly updatedAt?: string;
  readonly packages: Readonly<Record<string, GlobalLibraryProjectedPackage>>;
};

export type ApplicationAssetLibraryProjection = {
  readonly source: GlobalLibraryProjection["source"];
  readonly updatedAt?: string;
  readonly assets: Readonly<Record<string, GlobalLibraryProjectedAsset>>;
};

/** Global official/distributed component package cache & project adopter owned by ApplicationHost. */
export interface ApplicationComponentLibraryService {
  observe(options?: { readonly refresh?: boolean }): Promise<ApplicationComponentLibraryProjection>;
  ensure(packageName: string, version?: string): Promise<EnsureLibraryComponentResult>;
  adoptToProject(
    packageName: string,
    project: ProjectHost,
    options?: AdoptLibraryComponentOptions,
  ): Promise<AdoptLibraryComponentResult>;
}

/** Global distributed asset cache & project adopter owned by ApplicationHost. */
export interface ApplicationAssetLibraryService {
  observe(options?: { readonly refresh?: boolean }): Promise<ApplicationAssetLibraryProjection>;
  resolveResident(assetId: string): Promise<ResidentLibraryAsset | undefined>;
  ensure(assetId: string): Promise<EnsureLibraryAssetResult>;
  adoptToProject(
    assetId: string,
    project: ProjectHost,
    options?: AdoptLibraryAssetOptions,
  ): Promise<AdoptLibraryAssetResult>;
}

/**
 * Symmetric Global Library domain owned by ApplicationHost (strictly mirroring ProjectHost's `assets` & `components`).
 * Serves pure Hypit distribution caching plus idempotent project adoption (`prepareCard`), with zero project runtime coupling.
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
