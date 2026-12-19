import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import type { MediaRational, PictureInterpretation, ResolvedMedia } from "../../index.js";
import type { MediaAssetDocument, MediaAssetReference, ProjectAssetReference } from "../index.js";
import type { ProjectMediaAssetReinterpretPatch } from "./asset-edit.js";

export interface ProjectMediaFiles {
  resolve(path: string): { readonly path: string; readonly address: string; readonly size: number; readonly version: string };
  read(path: string): { readonly path: string; readonly version: string; readonly bytes: Uint8Array };
}

/** Audiovisual media families interpreted by @hypit/media. */
export type ProjectMediaFamily = "image" | "video" | "audio";

/** Non-audiovisual production asset kinds indexed by ProjectAssetService. */
export type ProjectProductionAssetKind = "lut" | "font" | "lottie" | "model-3d" | "data";

/** All eight supported user-owned project asset kinds. */
export type ProjectAssetKind = ProjectMediaFamily | ProjectProductionAssetKind;

export function isAudiovisualAssetKind(kind: ProjectAssetKind): kind is ProjectMediaFamily {
  return kind === "image" || kind === "video" || kind === "audio";
}

export type ProjectLutAssetMetadata = {
  readonly size: number;
  readonly title?: string;
};

export type ProjectFontAssetMetadata = {
  readonly format: "woff2" | "woff" | "ttf" | "otf";
  readonly family?: string;
};

export type ProjectLottieAssetMetadata = {
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly frames?: number;
};

export type ProjectModel3dAssetMetadata = {
  readonly format: "glb" | "gltf";
};

export type ProjectDataAssetMetadata = {
  readonly format: "json" | "csv" | "srt" | "vtt";
};

export type ProjectMediaCatalogPicture = {
  readonly kind: "constant" | "signal";
  readonly version?: string;
  readonly displayAspectRatio: number;
  readonly codedWidth: number;
  readonly codedHeight: number;
  readonly rotationDegrees: 0 | 90 | 180 | 270;
  readonly averageFrameRate?: MediaRational;
  readonly picture?: PictureInterpretation;
};

export type ProjectMediaCatalogAudioStream = {
  readonly streamIndex: number;
  readonly channels?: number;
  readonly sampleRate?: number;
  readonly language?: string;
  readonly title?: string;
  readonly selected?: boolean;
};

export type ProjectMediaCatalogEntry =
  | {
      readonly state: "available" | "missing";
      readonly reference: ProjectAssetReference;
      readonly kind: ProjectMediaFamily;
      readonly mediaType: string;
      readonly adoptedAt: string;
      readonly displayName: string;
      readonly family: ProjectMediaFamily;
      readonly fileExtension?: string;
      readonly duration?: ExactTemporalValue;
      readonly picture?: ProjectMediaCatalogPicture;
      readonly audio: boolean;
      readonly audioVersion?: string;
      readonly audioStreams?: readonly ProjectMediaCatalogAudioStream[];
      readonly diagnostic?: string;
    }
  | {
      readonly state: "available" | "missing";
      readonly reference: ProjectAssetReference;
      readonly kind: ProjectProductionAssetKind;
      readonly mediaType: string;
      readonly adoptedAt: string;
      readonly displayName: string;
      readonly family?: never;
      readonly fileExtension?: string;
      readonly size?: number;
      readonly version?: string;
      readonly audio: false;
      readonly lut?: ProjectLutAssetMetadata;
      readonly font?: ProjectFontAssetMetadata;
      readonly lottie?: ProjectLottieAssetMetadata;
      readonly model3d?: ProjectModel3dAssetMetadata;
      readonly data?: ProjectDataAssetMetadata;
      readonly diagnostic?: string;
    }
  | {
      readonly state: "invalid";
      readonly reference: ProjectAssetReference;
      readonly diagnostic: string;
    };

export type ProjectAssetCatalogEntry = ProjectMediaCatalogEntry;

export type ProjectAssetCatalog = {
  /** Process-local generation of this open collection. */
  readonly generation: number;
  readonly entries: readonly ProjectAssetCatalogEntry[];
};

export type ProjectMediaCatalog = ProjectAssetCatalog;

export type ResolvedProjectAsset = {
  readonly kind: ProjectAssetKind;
  readonly reference: ProjectAssetReference;
  readonly address: string;
  readonly mediaType: string;
  readonly size: number;
  readonly version: string;
};

export type ProjectAssetCollectionAdapter = {
  scan(): Promise<readonly ProjectAssetCatalogEntry[]>;
  readLibrary(): Promise<{ readonly revision: string; readonly source?: string }>;
  writeLibrary(source: string, expectedRevision: string): Promise<string>;
  open(reference: MediaAssetReference): Promise<MediaAssetDocument>;
  renameAsset(reference: ProjectAssetReference, displayName: string): Promise<boolean>;
  reinterpretAsset?(reference: MediaAssetReference, patch: ProjectMediaAssetReinterpretPatch): Promise<boolean>;
  stageAssetRemoval(reference: ProjectAssetReference): Promise<{
    restore(): Promise<void>;
    discard(): Promise<void>;
  } | undefined>;
  resolveMedia(reference: MediaAssetReference, files?: ProjectMediaFiles): Promise<ResolvedMedia>;
  resolveAsset(reference: ProjectAssetReference, files?: ProjectMediaFiles): Promise<ResolvedProjectAsset>;
};

export type AdoptLibraryProjectAssetRequest = {
  readonly id: string;
  readonly sourcePath: string;
  readonly sourceName: string;
  readonly mediaType?: string;
  /** Preferred display name; deduplicated against existing project assets on first adoption. */
  readonly displayName?: string;
  /** Ordinary virtual folder name in `assets/library.json` for first-time adoption (defaults to `"Library"`; `null` places in root). */
  readonly folderName?: string | null;
};

export type AdoptLibraryProjectAssetResult = {
  readonly reference: ProjectAssetReference;
  readonly reused: boolean;
  readonly catalog: ProjectAssetCatalog;
};

/**
 * Neutral stream-based adoption request for any supported audiovisual media or production asset.
 * Keeps `@hypit/media` agnostic of Execution, Canvas, and transport layers.
 */
export type AdoptProjectStreamRequest = {
  readonly bytes: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
  /** Optional declared MIME type (e.g. from HTTP Content-Type or an external resource descriptor). */
  readonly mediaType?: string;
  /** Preferred filename or stem used for extension/classification and default naming. */
  readonly sourceName?: string;
  /** Optional explicit project-relative destination path (`assets/...` or `assets/.../name.media.json`). */
  readonly target?: ProjectAssetReference;
  /** Optional existing virtual folder ID in `assets/library.json`. */
  readonly folder?: string;
  /** Optional ordinary virtual folder name in `assets/library.json` (created at root if absent; ignored when `folder` ID is given). */
  readonly folderName?: string | null;
  /** Preferred display name in `.media.json` (for audiovisual assets). */
  readonly displayName?: string;
  /** When `target` already exists and is available, reuse it idempotently without consuming or overwriting it. */
  readonly reuseIfPresent?: boolean;
};

export type AdoptProjectStreamResult = {
  readonly kind: ProjectAssetKind;
  readonly reference: ProjectAssetReference;
  readonly reused: boolean;
  readonly catalog: ProjectAssetCatalog;
};

export type ProjectAssetServiceListener = (catalog: ProjectAssetCatalog) => void;
