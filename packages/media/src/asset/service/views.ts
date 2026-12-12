import type { MediaSourcePreviewBlock, MediaSourcePreviewRequest, MediaStoryboardAtlas, MediaViewRequest, ResolvedMedia } from "../../index.js";

export type ProjectMediaViewExecutor = {
  render?(media: ResolvedMedia, request: MediaViewRequest, signal: AbortSignal): Promise<{
    readonly bytes: Uint8Array;
    readonly mediaType: "image/png" | "audio/wav";
    readonly atlas?: MediaStoryboardAtlas;
  }>;
  sourcePreview(media: ResolvedMedia, request: MediaSourcePreviewRequest, signal: AbortSignal): Promise<
    readonly (MediaSourcePreviewBlock & { readonly bytes?: Uint8Array })[]>;
  close(): Promise<void>;
};

export type ProjectMediaViews = {
  readSourcePreview(
    request: MediaSourcePreviewRequest & { readonly media: string },
    signal: AbortSignal,
  ): Promise<readonly (MediaSourcePreviewBlock & { readonly bytes?: Uint8Array })[]>;
  close(): Promise<void>;
};
