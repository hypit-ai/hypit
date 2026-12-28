import type { PackLocalizedText } from "@hypit/application";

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

/** Visual preview for image/video asset cards (poster + optional hover motion) and Offering cards (cover + optional hover motion). */
export type ShelfVisualPreview = {
  readonly poster?: string;
  readonly motion?: string;
};

/** Public preview for audio asset cards: static normalized [0, 1] peak samples and optional public audition clip URL. */
export type ShelfAudioPreview = {
  readonly waveform?: readonly number[];
  readonly audio?: string;
};

export type ShelfCardPreview = ShelfVisualPreview | ShelfAudioPreview;

export type ShelfSubcategoryEntry = {
  readonly id: string;
  readonly label: PackLocalizedText;
};

type ShelfCardBase = {
  readonly id: string;
  readonly packId: string;
  readonly category: ShelfCardCategory;
  readonly subcategories?: readonly string[];
  readonly title: PackLocalizedText;
  readonly description?: PackLocalizedText;
};

/** Offering card referencing a Pack component package Offering (`@<packId>/<slug>#<offering>`). */
export type ShelfOfferingCard = ShelfCardBase & {
  readonly kind: "offering";
  readonly package: string;
  readonly offering: string;
  readonly preview?: ShelfVisualPreview;
};

/** Visual media asset card (`video` / `image`) referencing a Pack asset under `assets/`. */
export type ShelfVisualAssetCard = ShelfCardBase & {
  readonly kind: "asset";
  /** Clean Pack-relative path under `card.packId`'s `assets/` directory. */
  readonly asset: string;
  readonly assetKind: "video" | "image";
  readonly preview?: ShelfVisualPreview;
  readonly durationSeconds?: number;
};

/** Audio media asset card (`audio`) referencing a Pack asset under `assets/`. */
export type ShelfAudioAssetCard = ShelfCardBase & {
  readonly kind: "asset";
  /** Clean Pack-relative path under `card.packId`'s `assets/` directory. */
  readonly asset: string;
  readonly assetKind: "audio";
  readonly preview?: ShelfAudioPreview;
  readonly durationSeconds?: number;
};

export type ShelfAssetCard = ShelfVisualAssetCard | ShelfAudioAssetCard;

export type ShelfCard = ShelfOfferingCard | ShelfAssetCard;

export type ShelfSnapshot = {
  readonly format: typeof shelfFormat;
  readonly updatedAt?: string;
  readonly subcategories: Readonly<Partial<Record<ShelfCardCategory, readonly ShelfSubcategoryEntry[]>>>;
  readonly cards: readonly ShelfCard[];
};

export type ProjectedShelfOfferingCard = ShelfOfferingCard & {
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

export type ProjectedShelfCard = ProjectedShelfOfferingCard | ProjectedShelfAssetCard;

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
  checkNow?(): void;
  close?(): void | Promise<void>;
};
