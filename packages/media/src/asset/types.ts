import type {
  MediaRational,
  PictureAlphaMode,
  PictureColorMatrix,
  PictureColorPrimaries,
  PictureColorRange,
  PictureColorTransfer,
  PictureInterpretationPreset,
} from "../index.js";

export const projectAssetOverridesFile = "assets.json" as const;
export const projectAssetOverridesFormat = "hypit.assets.v1" as const;

export type MediaAssetReference = {
  /** Project-relative path to an audiovisual media file under `assets/`. */
  readonly path: string;
};

export type ProjectAssetReference = {
  /** Project-relative path to any Project Asset file under `assets/`. */
  readonly path: string;
};

/** Non-temporal interpretation overrides applied non-destructively to an audiovisual Project Asset. */
export type ProjectMediaAssetReinterpretPatch = {
  readonly colorPreset?: PictureInterpretationPreset;
  readonly colorPrimaries?: PictureColorPrimaries;
  readonly colorTransfer?: PictureColorTransfer;
  readonly colorMatrix?: PictureColorMatrix;
  readonly colorRange?: PictureColorRange;
  readonly alphaMode?: PictureAlphaMode;
  readonly rotationDegrees?: 0 | 90 | 180 | 270;
  readonly sampleAspectRatio?: MediaRational;
  readonly audioStreamIndex?: number;
};

/** Author-supplied localized text for an asset: either a single literal string or a BCP-47 locale map. */
export type ProjectAssetLocalizedText = string | Readonly<Record<string, string>>;

/** Display metadata for a Project Asset under `assets/` (for example multilingual titles in catalogs and Studio). */
export type ProjectAssetMetadata = {
  readonly title?: ProjectAssetLocalizedText;
  readonly description?: ProjectAssetLocalizedText;
};

export type ProjectAssetOverridesDocument = {
  readonly format: typeof projectAssetOverridesFormat;
  readonly overrides: Readonly<Record<string, ProjectMediaAssetReinterpretPatch>>;
  readonly metadata?: Readonly<Record<string, ProjectAssetMetadata>>;
};

export type MediaAdoptionProgress = {
  readonly stage: "inspect" | "interpret" | "copy" | "publish" | "complete";
  readonly source: string;
  readonly target?: string;
};

export type MediaAdoptionContext = {
  readonly signal?: AbortSignal;
  readonly progress?: (update: MediaAdoptionProgress) => void;
};
