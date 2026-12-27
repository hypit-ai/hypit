import type { PackLocalizedText } from "@hypit/application";
import type { ExactTemporalValue, TemporalRange } from "@hypit/temporal/algebra";
import type {
  NleComponentTimelineAppearance,
  NlePictureFrame,
  NlePictureTransform,
  NleProcessControlTime,
  NleProcessScope,
} from "../index.js";

export const shelfFormat = "hypit.shelf.v1" as const;

export const shelfCardCategories = [
  "asset",
  "audio",
  "text",
  "component",
  "effect",
  "transition",
] as const;

export type ShelfCardCategory = typeof shelfCardCategories[number];

/** Only direct audiovisual media may appear as Asset cards on the NLE Shelf. */
export const shelfAssetKinds = ["video", "image", "audio"] as const;
export type ShelfAssetKind = typeof shelfAssetKinds[number];

/** Visual preview for image/video asset cards (first-frame poster + optional hover motion) and capability cards (cover + optional hover motion). */
export type ShelfVisualPreview = {
  readonly poster?: string;
  readonly motion?: string;
};

/** Waveform preview for audio asset cards: normalized [0, 1] peak samples computed at publish/build time. */
export type ShelfAudioPreview = {
  readonly waveform?: readonly number[];
};

export type ShelfCardPreview = ShelfVisualPreview | ShelfAudioPreview;

export type ShelfSubcategoryEntry = {
  readonly id: string;
  readonly label: PackLocalizedText;
};

/** Materialization overrides applied on top of the referenced package Offering prototype. */
export type ShelfCardOverrides = {
  readonly name?: PackLocalizedText;
  readonly parameters?: Readonly<Record<string, unknown>>;
  readonly duration?: ExactTemporalValue;
  readonly frame?: NlePictureFrame;
  readonly transform?: NlePictureTransform;
  readonly controlTime?: NleProcessControlTime;
  readonly activeRange?: TemporalRange;
  /** Map of component/operator asset slot -> Pack-relative path under `card.packId`'s `assets/`. */
  readonly assets?: Readonly<Record<string, string>>;
};

/** Static runtime metadata exported at build/publish time so ready cards drag/drop without pre-adoption. */
export type ShelfCardRuntime =
  | {
      readonly kind: "component";
      readonly timeline: NleComponentTimelineAppearance;
      readonly defaultDuration: ExactTemporalValue;
    }
  | {
      readonly kind: "process";
      readonly medium: "picture" | "audio";
      readonly scopes: readonly NleProcessScope[];
      readonly temporal: boolean;
      readonly edgeTimed?: boolean;
      readonly defaultDuration?: ExactTemporalValue;
    }
  | {
      readonly kind: "transition";
      readonly defaultDuration: ExactTemporalValue;
    };

type ShelfCardBase = {
  readonly id: string;
  readonly packId: string;
  readonly category: ShelfCardCategory;
  readonly subcategories?: readonly string[];
  readonly title: PackLocalizedText;
  readonly description?: PackLocalizedText;
  readonly tags?: readonly string[];
};

/** Archetype 3: capability / preset card rendered with a cover image (+ optional hover motion). */
export type ShelfComponentCard = ShelfCardBase & {
  readonly kind: "component" | "process" | "transition";
  readonly package: string;
  readonly offering: string;
  readonly preview?: ShelfVisualPreview;
  readonly runtime: ShelfCardRuntime;
  readonly overrides?: ShelfCardOverrides;
};

/** Archetype 1: visual media asset card (video / image) rendered with its first frame (+ optional hover motion). */
export type ShelfVisualAssetCard = ShelfCardBase & {
  readonly kind: "asset";
  /** Clean Pack-relative path under `card.packId`'s `assets/` directory. */
  readonly asset: string;
  readonly assetKind: "video" | "image";
  readonly preview?: ShelfVisualPreview;
  readonly durationSeconds?: number;
  readonly width?: number;
  readonly height?: number;
};

/** Archetype 2: audio media asset card rendered with its waveform. */
export type ShelfAudioAssetCard = ShelfCardBase & {
  readonly kind: "asset";
  /** Clean Pack-relative path under `card.packId`'s `assets/` directory. */
  readonly asset: string;
  readonly assetKind: "audio";
  readonly preview?: ShelfAudioPreview;
  readonly durationSeconds?: number;
};

export type ShelfAssetCard = ShelfVisualAssetCard | ShelfAudioAssetCard;

export type ShelfCard = ShelfComponentCard | ShelfAssetCard;

export type ShelfSnapshot = {
  readonly format: typeof shelfFormat;
  readonly updatedAt?: string;
  readonly subcategories: Readonly<Partial<Record<ShelfCardCategory, readonly ShelfSubcategoryEntry[]>>>;
  readonly cards: readonly ShelfCard[];
};

export type ProjectedShelfComponentCard = ShelfComponentCard & {
  readonly ready: boolean;
  readonly incompatible?: boolean;
};

export type ProjectedShelfVisualAssetCard = ShelfVisualAssetCard & {
  readonly ready: boolean;
  readonly incompatible?: boolean;
};

export type ProjectedShelfAudioAssetCard = ShelfAudioAssetCard & {
  readonly ready: boolean;
  readonly incompatible?: boolean;
};

export type ProjectedShelfAssetCard = ProjectedShelfVisualAssetCard | ProjectedShelfAudioAssetCard;

export type ProjectedShelfCard = ProjectedShelfComponentCard | ProjectedShelfAssetCard;

export type NleShelfProjection = {
  readonly format: typeof shelfFormat;
  readonly source: "bundled" | "cache" | "remote";
  readonly revision?: string;
  readonly updatedAt?: string;
  readonly subcategories: Readonly<Partial<Record<ShelfCardCategory, readonly ShelfSubcategoryEntry[]>>>;
  readonly cards: readonly ProjectedShelfCard[];
};

export type NleShelfChangeListener = () => void;

/** Read-only NLE Shelf curation catalog (`shelf/v1` channel + local Pack readiness projection). */
export type NleShelfCatalog = {
  observe(options?: { readonly refresh?: boolean }): Promise<NleShelfProjection>;
  subscribe(listener: NleShelfChangeListener): () => void;
  close?(): void | Promise<void>;
};
