import type {
  MediaSourcePreviewBlock,
  MediaSourcePreviewRequest,
  PicturePreviewRate,
  PreviewWireBlock,
  ResolvedMedia,
} from "../../index.js";

export type ProjectMediaSourcePreviewQuery =
  | {
      readonly preset: "filmstrip";
      readonly media: string;
      readonly version?: string;
      readonly samplesPerSecond: PicturePreviewRate;
      readonly block: number;
    }
  | {
      readonly preset: "waveform";
      readonly media: string;
      readonly version?: string;
      readonly samplesPerPeak: number;
      readonly block: number;
      readonly audioStream?: number;
    };

export type ProjectMediaSourcePreviewResult = {
  readonly blocks: readonly PreviewWireBlock[];
  readonly immutable: boolean;
};

export class ProjectMediaPreviewVersionMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectMediaPreviewVersionMismatchError";
  }
}

export type MediaPosterView = {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly width?: number;
  readonly height?: number;
  readonly durationSeconds?: number;
  readonly etag: string;
};

export type MediaResourcePosterSource = {
  readonly mediaType: string;
  readonly size?: number;
  readonly bytes: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
};

export type MediaResourcePosterRequest = {
  /** Canonical content-immutable identity used for content-addressed disk caching. */
  readonly cacheIdentity: string;
  readonly mediaType: string;
  readonly open: () => Promise<MediaResourcePosterSource>;
};

export type ProjectMediaViewExecutor = {
  sourcePreview(media: ResolvedMedia, request: MediaSourcePreviewRequest, signal: AbortSignal): Promise<
    readonly (MediaSourcePreviewBlock & { readonly bytes?: Uint8Array })[]>;
  poster?(media: ResolvedMedia, signal: AbortSignal): Promise<MediaPosterView>;
  resourcePoster?(request: MediaResourcePosterRequest, signal: AbortSignal): Promise<MediaPosterView>;
  close(): Promise<void>;
};

export type ProjectMediaViews = {
  sourcePreview(query: ProjectMediaSourcePreviewQuery, signal: AbortSignal): Promise<ProjectMediaSourcePreviewResult>;
  readPoster?(media: string, signal: AbortSignal): Promise<MediaPosterView>;
  readResourcePoster?(request: MediaResourcePosterRequest, signal: AbortSignal): Promise<MediaPosterView>;
  close(): Promise<void>;
};
