import {
  assertPackComponentSlug,
  assertPackId,
  assertRemotePackId,
  HypitError,
  isValidPackComponentSlug,
  isValidPackId,
  isValidRemotePackId,
  maxPackIdLength,
  maxPackTags,
  maxPackWaveformSamples,
  normalizePackAssetRelPath,
  packAccessLevels,
  packAssetAdoptedPath,
  packAssetKinds,
  packCardAssetKinds,
  packCardKey,
  packCategories,
  packCommunityFormat,
  packComponentAdoptedPath,
  packComponentBrowserEntryCandidates,
  packComponentEntryCandidates,
  packComponentPackageName,
  packDisplayFormat,
  packManifestFormat,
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
  type PackAccess,
  type PackAssetCard,
  type PackAssetKind,
  type PackAudioAssetCard,
  type PackAudioPreview,
  type PackAuthor,
  type PackCard,
  type PackCardAssetKind,
  type PackCardCategory,
  type PackCardPreview,
  type PackCategory,
  type PackCommunity,
  type PackContentsFacts,
  type PackDisplay,
  type PackDisplayCover,
  type PackDisplayVideo,
  type PackLocalizedText,
  type PackManifest,
  type PackOfferingCard,
  type PackProblem,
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
  maxPackTags,
  maxPackWaveformSamples,
  normalizePackAssetRelPath,
  packAccessLevels,
  packAssetAdoptedPath,
  packAssetKinds,
  packCardAssetKinds,
  packCardKey,
  packCategories,
  packCommunityFormat,
  packComponentAdoptedPath,
  packComponentBrowserEntryCandidates,
  packComponentEntryCandidates,
  packComponentPackageName,
  packDisplayFormat,
  packManifestFormat,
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
  type PackAccess,
  type PackAssetCard,
  type PackAssetKind,
  type PackAudioAssetCard,
  type PackAudioPreview,
  type PackAuthor,
  type PackCard,
  type PackCardAssetKind,
  type PackCardPreview,
  type PackCategory,
  type PackCommunity,
  type PackContentsFacts,
  type PackDisplay,
  type PackDisplayCover,
  type PackDisplayVideo,
  type PackLocalizedText,
  type PackManifest,
  type PackOfferingCard,
  type PackProblem,
  type PackSlotsSummary,
  type PackVisualAssetCard,
  type PackVisualPreview,
  type ParsePackDisplayOptions,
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
  readonly access?: PackAccess;
  readonly category?: PackCategory;
  readonly tags?: readonly string[];
  readonly bytes?: number;
  readonly approvedAt?: string;
  /** True when this Pack is pre-installed with the App release via `bundledPacks`. */
  readonly bundled?: boolean;
  /** Read-only local cache state: `"ready"` when materialized in `<dataRoot>/packs/<id>/`, else `"available"`. */
  readonly state: "available" | "ready";
  /** Version installed on this computer. */
  readonly version?: number;
  /** Version the community currently offers. */
  readonly latestVersion?: number;
  /** An administrator took the installed Pack down. */
  readonly removed?: boolean;
  /** An administrator took the installed version down. */
  readonly versionRemoved?: boolean;
  /** Absolute directory on disk when `state === "ready"`. */
  readonly directory?: string;
  readonly slots: PackSlotsSummary;
  readonly components?: readonly PackLocalComponent[];
  readonly assets?: readonly PackLocalAsset[];
};

/** Conditions for the community part of the list, the parameters of `GET /v1/community/packs`. */
export type CommunityPackQuery = {
  readonly q?: string;
  readonly author?: string;
  readonly category?: string;
  readonly tag?: string;
  readonly access?: string;
  readonly sort?: string;
  readonly cursor?: string;
  readonly limit?: number;
};

export type PacksProjection = {
  /** Installed Packs, followed by the Packs of the community that are not installed when it was asked for. */
  readonly packs: readonly ProjectedPack[];
  readonly community?: {
    /** Why the community could not be read. The installed Packs are complete either way. */
    readonly error?: string;
    readonly nextCursor: string | null;
    /** Packs in the community that match, installed ones included. */
    readonly total: number | null;
  };
};

type InstalledPackCardFacts = {
  readonly category: PackCardCategory;
  readonly durationSeconds?: number;
  /** Normalized [0, 1] peak samples of an audio asset. */
  readonly waveform?: readonly number[];
};

/** Component card of an installed Pack. Preview paths stay relative to the Pack, for example `media/title.webp`. */
export type InstalledPackOfferingCard = PackOfferingCard & InstalledPackCardFacts;
/** Media card of an installed Pack: a file under the Pack's `assets/`. */
export type InstalledPackAssetCard = PackAssetCard & InstalledPackCardFacts;
export type InstalledPackCard = InstalledPackOfferingCard | InstalledPackAssetCard;

export type InstalledPackCardGroup = {
  readonly id: string;
  readonly title: PackLocalizedText;
  readonly incompatible?: boolean;
  /** Changes whenever the Pack's files are replaced, so a file address carrying it is never stale. */
  readonly revision: string;
  /** In the order the Pack lists them. */
  readonly cards: readonly InstalledPackCard[];
};

export type PackCardsProjection = {
  /** Installed Packs that have cards: bundled ones first, then the others in the order they were installed. */
  readonly packs: readonly InstalledPackCardGroup[];
};

export type ApplicationPacksChangeEvent = {
  readonly packId?: string;
};

export type ApplicationPacksChangeListener = (event: ApplicationPacksChangeEvent) => void;

export type InstallPackOptions = {
  /** Version to install. The current version of the community by default. */
  readonly version?: number;
  /** Re-download and atomically replace an existing local cache directory. */
  readonly force?: boolean;
  readonly signal?: AbortSignal;
};

export type InstallPackResult = {
  readonly packId: string;
  /** Absent for a Pack that comes with Hypit. */
  readonly version?: number;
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

export type PackComponentConflict = { readonly packId: string; readonly slug: string; readonly package: string };

/** Raised when a project has another copy of a component than the Pack, for example from an older version of it. */
export class PackComponentExistsError extends HypitError {
  constructor(readonly conflicts: readonly PackComponentConflict[]) {
    const names = conflicts.map(entry => entry.package);
    super(
      "conflict",
      "pack-component-exists",
      `The project already has a different copy of ${names.join(", ")}. Choose to keep it or to replace it. Replacing changes the clips that use it.`,
      { subject: { packages: names.join(",") } },
    );
  }
}

/** A component, effect or transition that a package brings. */
export type ProjectPackageSymbol = { readonly package: string; readonly symbol: string };

/** Raised when the timeline of a project would no longer open with the components of the installed Pack. Nothing has changed. */
export class PackComponentIncompatibleError extends HypitError {
  constructor(
    readonly packages: readonly string[],
    /** What the timeline uses and the Pack no longer has. */
    readonly missing: readonly ProjectPackageSymbol[],
    reason?: string,
  ) {
    super(
      "conflict",
      "pack-component-incompatible",
      missing.length > 0
        ? `The timeline uses ${missing.map(entry => `"${entry.symbol}" of ${entry.package}`).join(", ")}, which the installed Pack does not have. `
          + "The project keeps its copy. Remove the clips that use it before you replace the component."
        : `The timeline does not open with ${packages.join(", ")} of the installed Pack, so nothing was changed. ${reason ?? ""}`.trimEnd(),
      { subject: { packages: packages.join(",") } },
    );
  }
}

export type PackAdoptItem =
  | { readonly kind: "component"; readonly packId: string; readonly slug: string; readonly offering?: string }
  | { readonly kind: "asset"; readonly packId: string; readonly path: string };

export type AdoptPackItemsInput = {
  readonly project: ProjectHost;
  readonly items: readonly PackAdoptItem[];
  /**
   * What to do with a component the project has a different copy of. `replace` also replaces the assets that come
   * with it. Without a choice nothing changes and `PackComponentExistsError` names the components.
   */
  readonly existing?: "keep" | "replace";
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

export type ResolvedPackLocalFile = {
  readonly packId: string;
  readonly relPath: string;
  readonly absPath: string;
  readonly mediaType: string;
  readonly bytes: number;
};

/**
 * Installed Packs, the community they come from and pure-local idempotent batch adoption into projects.
 * `<HYPIT_DATA_ROOT>/packs/<packId>/` is a disposable read-only cache; `Project Boundary` is the sole writable space.
 */
export interface ApplicationPacksService {
  readonly bundledPackIds?: ReadonlySet<string>;
  /** Installed Packs, read from disk. With `community` also one page of the community. */
  observe(options?: { readonly community?: CommunityPackQuery }): Promise<PacksProjection>;
  inspect(packId: string): Promise<ProjectedPack>;
  /** Ask the community for newer versions of the installed Packs and for ones that were taken down. */
  checkUpdates(signal?: AbortSignal): Promise<void>;
  install(packId: string, options?: InstallPackOptions): Promise<InstallPackResult>;
  remove(packId: string): Promise<RemovePackResult>;
  /**
   * Pure-local idempotent batch adoption into a project. Existing files change only with `existing: "replace"`, and
   * only when the timeline of the project still opens afterwards.
   */
  adopt(input: AdoptPackItemsInput): Promise<AdoptPackItemsResult>;
  /** Pure-local project creation from a cached Pack (self + configured bundled Packs only). */
  newProjectFromPack(input: NewProjectFromPackInput): Promise<NewProjectFromPackResult>;
  /** Cards of every installed Pack, read from local files only. */
  cards(): Promise<PackCardsProjection>;
  resolveLocalAsset(packId: string, relPath: string): Promise<ResolvedPackLocalFile | undefined>;
  /** Resolve an image, video or audio file under the Pack's `media/`. */
  resolveLocalMedia(packId: string, relPath: string): Promise<ResolvedPackLocalFile | undefined>;
  subscribe(listener: ApplicationPacksChangeListener): () => void;
  close?(): void | Promise<void>;
}
