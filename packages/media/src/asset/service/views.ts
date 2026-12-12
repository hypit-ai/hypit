import type { MediaSourcePreviewBlock, MediaSourcePreviewRequest, MediaStoryboardAtlas, MediaViewRequest, ResolvedMedia } from "../../index.js";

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
  render?(media: ResolvedMedia, request: MediaViewRequest, signal: AbortSignal): Promise<{
    readonly bytes: Uint8Array;
    readonly mediaType: "image/png" | "image/jpeg" | "audio/wav";
    readonly atlas?: MediaStoryboardAtlas;
  }>;
  sourcePreview(media: ResolvedMedia, request: MediaSourcePreviewRequest, signal: AbortSignal): Promise<
    readonly (MediaSourcePreviewBlock & { readonly bytes?: Uint8Array })[]>;
  poster?(media: ResolvedMedia, signal: AbortSignal): Promise<MediaPosterView>;
  resourcePoster?(request: MediaResourcePosterRequest, signal: AbortSignal): Promise<MediaPosterView>;
  close(): Promise<void>;
};

export type ProjectMediaViews = {
  readSourcePreview(
    request: MediaSourcePreviewRequest & { readonly media: string },
    signal: AbortSignal,
  ): Promise<readonly (MediaSourcePreviewBlock & { readonly bytes?: Uint8Array })[]>;
  readPoster?(media: string, signal: AbortSignal): Promise<MediaPosterView>;
  readResourcePoster?(request: MediaResourcePosterRequest, signal: AbortSignal): Promise<MediaPosterView>;
  close(): Promise<void>;
};
