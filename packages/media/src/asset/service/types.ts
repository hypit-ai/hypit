import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import type { MediaInterpretation, MediaRational, PictureInterpretation, ResolvedMedia } from "../../index.js";
import type { MediaAssetReference, ProjectAssetReference, ProjectMediaAssetReinterpretPatch } from "../index.js";
import type { ProjectAssetFolderTree } from "./folders.js";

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
      readonly size?: number;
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
  /** Real filesystem directory tree under `<project>/assets/`. */
  readonly root: ProjectAssetFolderTree;
};

export type ProjectMediaCatalog = ProjectAssetCatalog;

export type ResolvedProjectAsset = {
  readonly kind: ProjectAssetKind;
  readonly reference: ProjectAssetReference;
  readonly address: string;
  readonly mediaType: string;
  readonly size: number;
  readonly version: string;
  /** Embedded ResolvedMedia for audiovisual kinds (`video` / `image` / `audio`). */
  readonly media?: ResolvedMedia;
};

export type ProjectAssetMutationHooks = {
  /** Reject deletion when any target asset path is strongly referenced by NLE or Canvas. */
  readonly assertUnused: (assets: readonly ProjectAssetReference[]) => Promise<void>;
  /** Synchronize NLE/Canvas path references when an asset or folder is moved or renamed. */
  readonly rewritePaths?: (rewrites: ReadonlyMap<string, string>) => Promise<void>;
};

export type ProjectAssetEditResult = {
  readonly catalog: ProjectAssetCatalog;
  readonly rewrites?: Readonly<Record<string, string>>;
};

export type ProjectAssetScanResult = {
  readonly entries: readonly ProjectAssetCatalogEntry[];
  readonly root: ProjectAssetFolderTree;
};

export type ProjectAssetCollectionAdapter = {
  scan(): Promise<ProjectAssetScanResult>;
  interpret(reference: MediaAssetReference, files?: ProjectMediaFiles): Promise<MediaInterpretation>;
  resolveMedia(reference: MediaAssetReference, files?: ProjectMediaFiles): Promise<ResolvedMedia>;
  resolveAsset(reference: ProjectAssetReference, files?: ProjectMediaFiles): Promise<ResolvedProjectAsset>;
  reinterpretAsset(reference: MediaAssetReference, patch: ProjectMediaAssetReinterpretPatch): Promise<boolean>;
  renameAsset(
    reference: ProjectAssetReference,
    name: string,
    hooks: ProjectAssetMutationHooks,
  ): Promise<ReadonlyMap<string, string> | undefined>;
  moveAsset(
    reference: ProjectAssetReference,
    folder: string | null,
    hooks: ProjectAssetMutationHooks,
  ): Promise<ReadonlyMap<string, string> | undefined>;
  removeAsset(
    reference: ProjectAssetReference,
    hooks: ProjectAssetMutationHooks,
  ): Promise<boolean>;
  createFolder(parent: string | null, name: string): Promise<string>;
  renameFolder(
    folder: string,
    name: string,
    hooks: ProjectAssetMutationHooks,
  ): Promise<ReadonlyMap<string, string> | undefined>;
  moveFolder(
    folder: string,
    parent: string | null,
    hooks: ProjectAssetMutationHooks,
  ): Promise<ReadonlyMap<string, string> | undefined>;
  removeFolder(
    folder: string,
    hooks: ProjectAssetMutationHooks,
  ): Promise<boolean>;
};

/**
 * Neutral local-file adoption request for copying an existing file into `<project>/assets/<...>`.
 * Keeps `@hypit/media` agnostic of Pack, Shelf, or caller orchestration layers.
 */
export type AdoptProjectFileRequest = {
  readonly sourcePath: string;
  /** Explicit project-relative destination path under `assets/` (e.g. `assets/packs/<packId>/<relPath>`). */
  readonly targetPath: string;
  readonly mediaType?: string;
  readonly overwrite?: boolean;
  /** Refresh catalog after commit (default true; pass false in batch callers that invoke `refresh()` once). */
  readonly refresh?: boolean;
};

export type AdoptProjectFileResult = {
  readonly kind: ProjectAssetKind;
  readonly reference: ProjectAssetReference;
  readonly reused: boolean;
  readonly catalog?: ProjectAssetCatalog;
};

/**
 * Neutral stream-based adoption request for any supported audiovisual media or production asset.
 * Keeps `@hypit/media` agnostic of Execution, Canvas, and transport layers.
 */
export type AdoptProjectStreamRequest = {
  readonly bytes: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
  /** Optional declared MIME type (e.g. from HTTP Content-Type or an external resource descriptor). */
  readonly mediaType?: string;
  /** Preferred filename or stem used for extension/classification and destination naming. */
  readonly sourceName?: string;
  /** Optional explicit project-relative destination path under `assets/`. */
  readonly target?: ProjectAssetReference;
  /** Optional destination subfolder path relative to `assets/` (created if absent; ignored when `target` is given). */
  readonly folder?: string | null;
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
