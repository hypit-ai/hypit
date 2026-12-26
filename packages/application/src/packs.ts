import type { ProjectHost } from "@hypit/project";

export const packManifestFormat = "hypit.pack.v1" as const;
export const packsIndexFormat = "hypit.packs-index.v1" as const;

export const packCardCategories = [
  "asset",
  "text",
  "component",
  "effect",
  "transition",
] as const;

export type PackCardCategory = typeof packCardCategories[number];

export const packAssetKinds = [
  "video",
  "image",
  "audio",
  "lut",
  "font",
  "lottie",
  "model-3d",
  "data",
] as const;

export type PackAssetKind = typeof packAssetKinds[number];

export const packEntitlements = ["free", "login", "claim", "pro"] as const;
export type PackEntitlement = typeof packEntitlements[number];

export type PackLocalizedText = string | Readonly<Record<string, string>>;

export type PackAuthor = {
  readonly name: string;
  readonly handle?: string;
  readonly url?: string;
};

export type PackBoxArtObi = {
  readonly title: string;
  readonly subtitle?: string;
};

export type PackBoxArt = {
  readonly cover?: string;
  readonly motion?: string;
  readonly palette?: readonly string[];
  readonly spineTitle?: string;
  readonly obi?: PackBoxArtObi;
};

export type PackExactTime = {
  readonly ticks: string;
  readonly timeBase: {
    readonly numerator: number;
    readonly denominator: number;
  };
};

export type PackTimeRange = {
  readonly start: PackExactTime;
  readonly end: PackExactTime;
};

export type PackPictureFrame = {
  readonly width: number;
  readonly height: number;
  readonly fit: "fill" | "contain" | "cover";
  readonly contentX?: number;
  readonly contentY?: number;
  readonly cropLeft?: number;
  readonly cropTop?: number;
  readonly cropRight?: number;
  readonly cropBottom?: number;
};

export type PackPictureTransform = {
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
  readonly scaleX?: number;
  readonly scaleY?: number;
  readonly rotationX?: number;
  readonly rotationY?: number;
  readonly rotationZ?: number;
  readonly perspective?: number;
  readonly backfaceVisible?: boolean;
  readonly anchorX?: number;
  readonly anchorY?: number;
  readonly mirrored?: boolean;
  readonly parent?: string;
};

export type PackProcessControlTime =
  | {
      readonly edge: "start" | "end";
      readonly duration: PackExactTime;
      readonly controlDuration: PackExactTime;
    }
  | {
      readonly pieces: readonly Record<string, unknown>[];
      readonly controlDuration?: PackExactTime;
    };

export type PackCardPreview = {
  readonly poster?: string;
  readonly motion?: string;
  readonly audio?: string;
};

export type PackSubcategoryEntry = {
  readonly id: string;
  readonly label: PackLocalizedText;
};

/** Materialization overrides applied on top of the referenced package Offering prototype. */
export type PackCardOverrides = {
  readonly name?: PackLocalizedText;
  readonly parameters?: Readonly<Record<string, unknown>>;
  readonly duration?: PackExactTime;
  readonly frame?: PackPictureFrame;
  readonly transform?: PackPictureTransform;
  readonly controlTime?: PackProcessControlTime;
  readonly activeRange?: PackTimeRange;
  /** Map of component/operator asset slot -> relative path under this Pack's `assets/` (e.g. `fonts/KomikaAxis.ttf`). */
  readonly assets?: Readonly<Record<string, string>>;
};

type PackCardBase = {
  readonly id: string;
  readonly category: PackCardCategory;
  readonly subcategories?: readonly string[];
  readonly title: PackLocalizedText;
  readonly description?: PackLocalizedText;
  readonly tags?: readonly string[];
  readonly preview?: PackCardPreview;
};

export type PackComponentCardEntry = PackCardBase & {
  readonly kind: "component" | "process" | "transition";
  readonly package: string;
  readonly offering: string;
  readonly medium?: "picture" | "audio";
  /** Optional timeline visual archetype hint for `component` cards before package adoption. */
  readonly timeline?: "card" | "text" | "stamp";
  /** Optional scope hint for `process` cards so ready cards highlight valid drop targets before adoption. */
  readonly scopes?: readonly ("item" | "adjust" | "track" | "bus")[];
  /** True for edge-anchored animation effects (`entrance` / `exit`) so stack targets can validate before adoption. */
  readonly edgeTimed?: boolean;
  readonly overrides?: PackCardOverrides;
};

export type PackAssetCardEntry = PackCardBase & {
  readonly kind: "asset";
  /** Relative path under this Pack's `assets/` directory (e.g. `sfx/whoosh.wav`). */
  readonly asset: string;
  readonly assetKind?: PackAssetKind;
  readonly durationSeconds?: number;
  readonly width?: number;
  readonly height?: number;
};

export type PackCardEntry = PackComponentCardEntry | PackAssetCardEntry;

/** Single unified Pack manifest (`pack.json`), shared by local sources, installed Packs, and remote public manifests. */
export type PackManifest = {
  readonly format: typeof packManifestFormat;
  readonly id: string;
  readonly version: string;
  readonly title: PackLocalizedText;
  readonly description?: PackLocalizedText;
  readonly author?: PackAuthor;
  readonly minEngineVersion?: string;
  readonly boxArt?: PackBoxArt;
  readonly subcategories?: Readonly<Partial<Record<PackCardCategory, readonly PackSubcategoryEntry[]>>>;
  /** Completely optional: Agent-first Packs need zero cards; curated GUI Packs declare cards here. */
  readonly cards?: readonly PackCardEntry[];
};

export type PackSlotsSummary = {
  readonly hasSkill: boolean;
  readonly hasComponents: boolean;
  readonly hasAssets: boolean;
  readonly hasTimeline: boolean;
  readonly hasCanvas: boolean;
  readonly hasScripts: boolean;
  readonly componentCount: number;
  readonly assetCount: number;
  readonly cardCount: number;
};

export type RemotePackIndexEntry = {
  readonly id: string;
  readonly version: string;
  readonly title: PackLocalizedText;
  readonly description?: PackLocalizedText;
  readonly author?: PackAuthor;
  readonly entitlement: PackEntitlement;
  readonly bytes: number;
  readonly sha256?: string;
  readonly minEngineVersion?: string;
  readonly boxArt?: PackBoxArt;
  readonly slots?: Partial<PackSlotsSummary>;
  readonly manifestUrl?: string;
  /** Optional direct `.zip` archive URL (used for local `file://` / test servers or public mirrors; protected paths go through content grant). */
  readonly archiveUrl?: string;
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

export type ProjectedPackCard =
  | (PackComponentCardEntry & {
      readonly packId: string;
      readonly ready: boolean;
      readonly incompatible?: boolean;
    })
  | (PackAssetCardEntry & {
      readonly packId: string;
      readonly assetKind: PackAssetKind;
      readonly ready: boolean;
    });

export type ProjectedPack = {
  readonly id: string;
  readonly version: string;
  readonly title: PackLocalizedText;
  readonly description?: PackLocalizedText;
  readonly author?: PackAuthor;
  readonly minEngineVersion?: string;
  readonly incompatible?: boolean;
  readonly boxArt?: PackBoxArt;
  readonly entitlement?: PackEntitlement;
  readonly bytes?: number;
  readonly pinned: boolean;
  /** Disk truth: `"ready"` when `<dataRoot>/packs/<id>/pack.json` exists, else `"available"`. */
  readonly state: "available" | "ready";
  /** True when mounted via symlink/junction (`hypit pack link`). */
  readonly linked?: boolean;
  /** True when the remote catalog publishes a newer version than the locally installed `pack.json`. */
  readonly updateAvailable?: boolean;
  readonly remoteVersion?: string;
  /** Absolute directory on disk when `state === "ready"`. */
  readonly directory?: string;
  readonly slots: PackSlotsSummary;
  readonly subcategories?: Readonly<Partial<Record<PackCardCategory, readonly PackSubcategoryEntry[]>>>;
  readonly cards: readonly ProjectedPackCard[];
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
};

export type ApplicationPacksChangeListener = (event: ApplicationPacksChangeEvent) => void;

export type InstallPackOptions = {
  readonly update?: boolean;
  readonly force?: boolean;
  readonly claimCode?: string;
  readonly signal?: AbortSignal;
};

export type InstallPackResult = {
  readonly packId: string;
  readonly version: string;
  readonly directory: string;
  readonly downloaded: boolean;
  readonly updated: boolean;
  readonly bytes?: number;
};

export type RemovePackResult = {
  readonly packId: string;
  readonly removed: boolean;
  readonly unlinked: boolean;
};

export type LinkPackResult = {
  readonly packId: string;
  readonly version: string;
  readonly directory: string;
  readonly target: string;
};

export type AdoptPackComponentInput = {
  readonly packId: string;
  readonly slug: string;
  readonly project: ProjectHost;
  readonly overwrite?: boolean;
  readonly claimCode?: string;
  readonly signal?: AbortSignal;
};

export type AdoptPackComponentServiceResult = {
  readonly packId: string;
  readonly slug: string;
  readonly package: string;
  readonly adoptedPath: string;
  readonly reused: boolean;
  readonly installedPack: boolean;
};

export type AdoptPackAssetInput = {
  readonly packId: string;
  readonly relPath: string;
  readonly project: ProjectHost;
  readonly overwrite?: boolean;
  readonly claimCode?: string;
  readonly signal?: AbortSignal;
};

export type AdoptPackAssetServiceResult = {
  readonly packId: string;
  readonly relPath: string;
  readonly adoptedPath: string;
  readonly mediaType: string;
  readonly reused: boolean;
  readonly installedPack: boolean;
};

export type PreparePackCardInput = {
  readonly packId: string;
  readonly cardId: string;
  readonly project?: ProjectHost;
  readonly overwrite?: boolean;
  readonly claimCode?: string;
  readonly signal?: AbortSignal;
};

export type PreparePackComponentCardResult = {
  readonly kind: "component" | "process" | "transition";
  readonly packId: string;
  readonly cardId: string;
  readonly package: string;
  readonly offering: string;
  readonly installedPack: boolean;
  readonly adoptedPath?: string;
  readonly reused?: boolean;
  /** Map of component/operator asset slot -> adopted project-relative path under `assets/packs/<packId>/`. */
  readonly resolvedAssets: Readonly<Record<string, string>>;
  readonly adoptedAssets: readonly AdoptPackAssetServiceResult[];
};

export type PreparePackAssetCardResult = {
  readonly kind: "asset";
  readonly packId: string;
  readonly cardId: string;
  readonly relPath: string;
  readonly mediaType: string;
  readonly installedPack: boolean;
  readonly adoptedPath?: string;
  readonly reused?: boolean;
};

export type PreparePackCardResult = PreparePackComponentCardResult | PreparePackAssetCardResult;

export type NewProjectFromPackInput = {
  readonly packId: string;
  readonly destinationDir: string;
  readonly name?: string;
  readonly overwrite?: boolean;
  readonly claimCode?: string;
  readonly signal?: AbortSignal;
};

export type NewProjectFromPackResult = {
  readonly packId: string;
  readonly version: string;
  readonly projectRoot: string;
  readonly name: string;
  readonly installedPack: boolean;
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
 * Unified local Pack store + remote `packs/v1` catalog syncer + idempotent project adopter owned by ApplicationHost.
 * `<HYPIT_DATA_ROOT>/packs/<packId>/` is the sole local truth (including the pre-seeded `hypit` core Pack).
 */
export interface ApplicationPacksService {
  observe(options?: { readonly refresh?: boolean }): Promise<PacksProjection>;
  inspect(packId: string, options?: { readonly refresh?: boolean }): Promise<ProjectedPack>;
  install(packId: string, options?: InstallPackOptions): Promise<InstallPackResult>;
  remove(packId: string): Promise<RemovePackResult>;
  link(sourceDir: string): Promise<LinkPackResult>;
  unlink(packId: string): Promise<RemovePackResult>;
  adoptComponent(input: AdoptPackComponentInput): Promise<AdoptPackComponentServiceResult>;
  adoptAsset(input: AdoptPackAssetInput): Promise<AdoptPackAssetServiceResult>;
  prepareCard(input: PreparePackCardInput): Promise<PreparePackCardResult>;
  newProjectFromPack(input: NewProjectFromPackInput): Promise<NewProjectFromPackResult>;
  resolveLocalAsset(packId: string, relPath: string): Promise<ResolvedPackLocalAsset | undefined>;
  subscribe(listener: ApplicationPacksChangeListener): () => void;
  close?(): void | Promise<void>;
}

export function resolvePackText(
  value: PackLocalizedText | undefined,
  locale?: string,
): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  const requested = locale?.trim();
  if (requested) {
    const exact = value[requested];
    if (typeof exact === "string" && exact.length > 0) return exact;
    const base = requested.split(/[-_]/u)[0]?.toLowerCase();
    if (base) {
      for (const [key, text] of Object.entries(value)) {
        if (key.toLowerCase() === base || key.toLowerCase().startsWith(`${base}-`)) {
          if (typeof text === "string" && text.length > 0) return text;
        }
      }
    }
  }
  if (typeof value.en === "string" && value.en.length > 0) return value.en;
  const first = Object.values(value).find(entry => typeof entry === "string" && entry.length > 0);
  return first ?? "";
}
