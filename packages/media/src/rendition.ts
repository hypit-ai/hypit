import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import { inferAudiovisualMediaType, normalizeMediaType } from "./media-types.js";
import type { MediaRational, MediaResource, PictureInterpretation } from "./types.js";

/** Explicit browser-side video transport contract: ISO-BMFF WebCodecs HTTP Range container stream. */
export type VideoRenditionTransport = "container-stream";

/** Provenance of the playable rendition selected by ProjectAssetService. */
export type VideoRenditionOrigin = "source" | "remux" | "transcode" | "proxy";

/** Optional alpha-channel packing inside an opaque 8-bit H.264 container stream (top = RGB, bottom = Alpha luma). */
export type VideoPackedAlpha = "vertical-stack";

/** Caller intent for selecting a playable video rendition. */
export type VideoRenditionIntent = "interactive" | "delivery";

/** Closed display geometry and color interpretation attached to one video rendition. */
export type VideoPictureInterpretation = {
  readonly codedWidth: number;
  readonly codedHeight: number;
  readonly sampleAspectRatio: MediaRational;
  readonly rotationDegrees: 0 | 90 | 180 | 270;
  readonly picture: PictureInterpretation;
};

/**
 * Authoritative playable video rendition resolved by ProjectAssetService.
 * Preview seek/play, segment caching, and delivery all consume this exact contract.
 */
export type ResolvedVideoRendition = {
  readonly transport: "container-stream";
  readonly origin: VideoRenditionOrigin;
  readonly resource: MediaResource;
  readonly streamIndex: number;
  readonly presentationStart: ExactTemporalValue;
  readonly interpretation: VideoPictureInterpretation;
  readonly packedAlpha?: VideoPackedAlpha;
};

const isoBmffMediaTypes = new Set(["video/mp4", "video/quicktime"]);
const remuxableVideoMediaTypes = new Set([
  "video/x-matroska",
  "video/mp2t",
  "video/x-flv",
  "video/x-msvideo",
  "video/mpeg",
  "video/webm",
]);

function resolveContainerMediaType(address: string, mediaType?: string): string | undefined {
  const cleanPath = address.split(/[?#]/u, 1)[0] ?? "";
  const inferred = inferAudiovisualMediaType(cleanPath);
  if (inferred !== undefined) return inferred;
  return mediaType === undefined ? undefined : normalizeMediaType(mediaType);
}

/** Whether a video resource uses an ISO-BMFF container readable by browser WebCodecs demuxing. */
export function isIsoBmffVideoContainer(address: string, mediaType?: string): boolean {
  const resolved = resolveContainerMediaType(address, mediaType);
  if (resolved !== undefined && isoBmffMediaTypes.has(resolved)) return true;
  return mediaType !== undefined && isoBmffMediaTypes.has(normalizeMediaType(mediaType));
}

/** Whether a video container is eligible for lossless `-c:v copy` faststart MP4 remuxing. */
export function isRemuxableVideoContainer(address: string, mediaType?: string): boolean {
  const resolved = resolveContainerMediaType(address, mediaType);
  if (resolved !== undefined && remuxableVideoMediaTypes.has(resolved)) return true;
  return mediaType !== undefined && remuxableVideoMediaTypes.has(normalizeMediaType(mediaType));
}
