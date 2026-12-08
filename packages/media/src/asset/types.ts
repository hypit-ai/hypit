import type {
  MediaInspection,
  MediaInterpretation,
  MediaResource,
  MediaSelectionRequest,
} from "../index.js";

export const mediaAssetDocumentFormat = "hypit.media-asset";

export type MediaAssetReference = {
  /** Project-relative path to the Media Asset manifest. */
  readonly path: string;
};

export type ProjectAssetReference = {
  /** Project-relative path to any Project Asset (.media.json manifest or production asset file). */
  readonly path: string;
};

export type MediaAssetFile = {
  /** Portable path relative to the Media Asset manifest. */
  readonly path: string;
  readonly mediaType: string;
};

export type MediaAssetDocument = {
  readonly format: typeof mediaAssetDocumentFormat;
  readonly media: {
    readonly file: MediaAssetFile;
    readonly interpretation: MediaInterpretation;
    readonly adoptedAt: string;
    readonly displayName?: string;
  };
};

export type MediaAssetFileResolution = { readonly kind: "media" };

export type MediaAssetFileResolver = (
  file: MediaAssetFile,
  resolution: MediaAssetFileResolution,
) => MediaResource | Promise<MediaResource>;

export type MediaAdoptionProgress = {
  readonly stage: "inspect" | "interpret" | "copy" | "publish" | "complete";
  readonly source: string;
  readonly target?: string;
};

export type MediaAdoptionContext = {
  readonly signal?: AbortSignal;
  readonly progress?: (update: MediaAdoptionProgress) => void;
};

export type MediaAssetInterpretationInput = {
  readonly file: MediaAssetFile;
  readonly inspection: MediaInspection;
  readonly selection: MediaSelectionRequest;
  readonly adoptedAt: string;
};
