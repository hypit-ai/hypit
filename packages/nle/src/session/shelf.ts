import {
  packCardAssetKinds,
  type PackAssetCard,
  type PackAudioAssetCard,
  type PackAudioPreview,
  type PackCardAssetKind,
  type PackCardPreview,
  type PackLocalizedText,
  type PackOfferingCard,
  type PackVisualAssetCard,
  type PackVisualPreview,
} from "@hypit/project";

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
export const shelfAssetKinds = packCardAssetKinds;
export type ShelfAssetKind = PackCardAssetKind;

export type ShelfVisualPreview = PackVisualPreview;
export type ShelfAudioPreview = PackAudioPreview;
export type ShelfCardPreview = PackCardPreview;

export type ShelfSubcategoryEntry = {
  readonly id: string;
  readonly label: PackLocalizedText;
};

type ShelfCardOverlay = {
  readonly category: ShelfCardCategory;
  readonly subcategories?: readonly string[];
};

/** Offering card referencing a Pack component package Offering (`@<packId>/<slug>#<offering>`). */
export type ShelfOfferingCard = PackOfferingCard & ShelfCardOverlay;

/** Visual media asset card (`video` / `image`) referencing a Pack asset under `assets/`. */
export type ShelfVisualAssetCard = PackVisualAssetCard & ShelfCardOverlay;

/** Audio media asset card (`audio`) referencing a Pack asset under `assets/`. */
export type ShelfAudioAssetCard = PackAudioAssetCard & ShelfCardOverlay;

export type ShelfAssetCard = PackAssetCard & ShelfCardOverlay;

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
