import {
  assertPackComponentSlug,
  assertPackId,
  assertRemotePackId,
  HypitError,
  isValidPackComponentSlug,
  isValidPackId,
  isValidRemotePackId,
  maxPackIdLength,
  maxPackWaveformSamples,
  normalizePackAssetRelPath,
  packAssetAdoptedPath,
  packAssetKinds,
  packCardAssetKinds,
  packCardKey,
  packComponentAdoptedPath,
  packComponentBrowserEntryCandidates,
  packComponentEntryCandidates,
  packComponentPackageName,
  packDisplayFormat,
  packEntitlements,
  packManifestFormat,
  packsIndexFormat,
  parsePackAudioPreview,
  parsePackCard,
  parsePackDisplay,
  parsePackId,
  parsePackLocalizedText,
  parsePackPackageName,
  parsePackVisualPreview,
  reservedPackNamespaces,
  resolvePackText,
  resolvePackUrl,
  type PackAssetCard,
  type PackAssetKind,
  type PackAudioAssetCard,
  type PackAudioPreview,
  type PackAuthor,
  type PackCard,
  type PackCardAssetKind,
  type PackCardPreview,
  type PackDisplay,
  type PackDisplayCover,
  type PackDisplayVideo,
  type PackEntitlement,
  type PackLocalizedText,
  type PackManifest,
  type PackOfferingCard,
  type PackSlotsSummary,
  type PackVisualAssetCard,
  type PackVisualPreview,
  type ParsePackDisplayOptions,
  type ProjectHost,
} from "@hypit/project";

export {
  assertPackComponentSlug,
  assertPackId,
  assertRemotePackId,
  isValidPackComponentSlug,
  isValidPackId,
  isValidRemotePackId,
  maxPackIdLength,
  maxPackWaveformSamples,
  normalizePackAssetRelPath,
  packAssetAdoptedPath,
  packAssetKinds,
  packCardAssetKinds,
  packCardKey,
  packComponentAdoptedPath,
  packComponentBrowserEntryCandidates,
  packComponentEntryCandidates,
  packComponentPackageName,
  packDisplayFormat,
  packEntitlements,
  packManifestFormat,
  packsIndexFormat,
  parsePackAudioPreview,
  parsePackCard,
  parsePackDisplay,
  parsePackId,
  parsePackLocalizedText,
  parsePackPackageName,
  parsePackVisualPreview,
  reservedPackNamespaces,
  resolvePackText,
  resolvePackUrl,
  type PackAssetCard,
  type PackAssetKind,
  type PackAudioAssetCard,
  type PackAudioPreview,
  type PackAuthor,
  type PackCard,
  type PackCardAssetKind,
  type PackCardPreview,
  type PackDisplay,
  type PackDisplayCover,
  type PackDisplayVideo,
  type PackEntitlement,
  type PackLocalizedText,
  type PackManifest,
  type PackOfferingCard,
  type PackSlotsSummary,
  type PackVisualAssetCard,
  type PackVisualPreview,
  type ParsePackDisplayOptions,
};

export type RemotePackIndexEntry = {
  readonly id: string;
  readonly title: PackLocalizedText;
  readonly description?: PackLocalizedText;
  readonly author?: PackAuthor;
  readonly entitlement: PackEntitlement;
  readonly bytes: number;
  readonly minEngineVersion?: string;
  readonly publishedAt?: string;
  readonly slots?: Partial<PackSlotsSummary>;
};

export type PacksRemoteIndex = {
  readonly format: typeof packsIndexFormat;
  readonly updatedAt?: string;
  readonly packs: readonly RemotePackIndexEntry[];
};

export type PackLocalComponent = {
  readonly slug: string;
  readonly package: string;
  readonly path: string;
  readonly kind: "file" | "directory";
};

export type PackLocalAsset = {
  readonly relPath: string;
  readonly name: string;
  readonly kind: PackAssetKind;
  readonly mediaType: string;
  readonly bytes: number;
};

export type ProjectedPack = {
  readonly id: string;
  readonly title: PackLocalizedText;
  readonly description?: PackLocalizedText;
  readonly author?: PackAuthor;
  readonly minEngineVersion?: string;
  readonly incompatible?: boolean;
  readonly entitlement?: PackEntitlement;
  readonly bytes?: number;
  readonly publishedAt?: string;
  /** True when this Pack is pre-installed with the App release via `bundledPacks`. */
  readonly bundled?: boolean;
  /** Read-only local cache state: `"ready"` when materialized in `<dataRoot>/packs/<id>/`, else `"available"`. */
  readonly state: "available" | "ready";
  /** Absolute directory on disk when `state === "ready"`. */
  readonly directory?: string;
  readonly slots: PackSlotsSummary;
  readonly components?: readonly PackLocalComponent[];
  readonly assets?: readonly PackLocalAsset[];
};

export type PacksProjection = {
  readonly source: "local" | "cache" | "remote";
  readonly revision?: string;
  readonly updatedAt?: string;
  readonly packs: readonly ProjectedPack[];
};

export type ApplicationPacksChangeEvent = {
  readonly packId?: string;
  readonly catalogUpdated?: boolean;
};

export type ApplicationPacksChangeListener = (event: ApplicationPacksChangeEvent) => void;

export type InstallPackOptions = {
  /** Re-download and atomically replace an existing local cache directory. */
  readonly force?: boolean;
  readonly claimCode?: string;
  readonly signal?: AbortSignal;
};

export type InstallPackResult = {
  readonly packId: string;
  readonly directory: string;
  readonly downloaded: boolean;
  readonly bytes?: number;
};

export type RemovePackResult = {
  readonly packId: string;
  readonly removed: boolean;
};

/** Precondition error raised by pure-local adoption or project creation when required Pack(s) are not cached locally. */
export class PackNotInstalledError extends HypitError {
  readonly missingPackIds: readonly string[];

  constructor(missingPackIds: readonly string[]) {
    const ids = [...new Set(missingPackIds)].sort();
    super(
      "precondition",
      "pack-not-installed",
      `Required Pack(s) not installed locally: ${ids.join(", ")}. Install them first via pack.install.`,
      { subject: { missingPackIds: ids.join(",") } },
    );
    this.missingPackIds = ids;
  }
}

/** Raised when a locally materialized Pack cache does not contain a requested component, offering, or asset. */
export class PackItemMissingError extends HypitError {
  readonly packId: string;
  readonly itemKind: "component" | "offering" | "asset";
  readonly target: string;

  constructor(input: {
    readonly packId: string;
    readonly itemKind: "component" | "offering" | "asset";
    readonly target: string;
    readonly message: string;
  }) {
    super(
      "conflict",
      "pack-item-missing",
      input.message,
      {
        subject: {
          packId: input.packId,
          itemKind: input.itemKind,
          target: input.target,
        },
      },
    );
    this.packId = input.packId;
    this.itemKind = input.itemKind;
    this.target = input.target;
  }
}

export type PackAdoptItem =
  | { readonly kind: "component"; readonly packId: string; readonly slug: string; readonly offering?: string }
  | { readonly kind: "asset"; readonly packId: string; readonly path: string };

export type AdoptPackItemsInput = {
  readonly project: ProjectHost;
  readonly items: readonly PackAdoptItem[];
};

export type AdoptedPackComponentEntry = {
  readonly kind: "component";
  readonly packId: string;
  readonly slug: string;
  readonly package: string;
  readonly adoptedPath: string;
  readonly reused: boolean;
};

export type AdoptedPackAssetEntry = {
  readonly kind: "asset";
  readonly packId: string;
  readonly relPath: string;
  readonly adoptedPath: string;
  readonly mediaType: string;
  readonly reused: boolean;
  /** Package name that declared this asset as a companion when auto-adopted. */
  readonly companionOf?: string;
};

export type AdoptPackItemsResult = {
  readonly components: readonly AdoptedPackComponentEntry[];
  readonly assets: readonly AdoptedPackAssetEntry[];
};

export type NewProjectFromPackInput = {
  readonly packId: string;
  readonly destinationDir: string;
  readonly name?: string;
  readonly overwrite?: boolean;
};

export type NewProjectFromPackResult = {
  readonly packId: string;
  readonly projectRoot: string;
  readonly name: string;
  readonly hasTimeline: boolean;
  readonly hasCanvas: boolean;
  readonly copiedComponents: readonly string[];
  readonly skillPath?: string;
};

export type ResolvedPackLocalAsset = {
  readonly packId: string;
  readonly relPath: string;
  readonly absPath: string;
  readonly mediaType: string;
  readonly bytes: number;
};

/**
 * Read-only local Pack projection cache + remote `packs/v1` catalog syncer + pure-local idempotent batch project adopter.
 * `<HYPIT_DATA_ROOT>/packs/<packId>/` is a disposable read-only cache; `Project Boundary` is the sole writable space.
 */
export interface ApplicationPacksService {
  readonly bundledPackIds?: ReadonlySet<string>;
  observe(options?: { readonly refresh?: boolean }): Promise<PacksProjection>;
  inspect(packId: string, options?: { readonly refresh?: boolean }): Promise<ProjectedPack>;
  install(packId: string, options?: InstallPackOptions): Promise<InstallPackResult>;
  remove(packId: string): Promise<RemovePackResult>;
  /** Pure-local idempotent batch adoption into a project; never overwrites existing project files. */
  adopt(input: AdoptPackItemsInput): Promise<AdoptPackItemsResult>;
  /** Pure-local project creation from a cached Pack (self + configured bundled Packs only). */
  newProjectFromPack(input: NewProjectFromPackInput): Promise<NewProjectFromPackResult>;
  resolveLocalAsset(packId: string, relPath: string): Promise<ResolvedPackLocalAsset | undefined>;
  subscribe(listener: ApplicationPacksChangeListener): () => void;
  close?(): void | Promise<void>;
}
