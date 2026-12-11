import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import { pictureRequiresHostDecode } from "./color-transform.js";
import type { MediaRational, MediaResource, PictureInterpretation } from "./types.js";

/** Explicit browser-side video transport contract. Zero implicit fallback chains. */
export type VideoRenditionTransport = "container-stream" | "host-frame-stream";

/** Provenance of the playable rendition selected by ProjectAssetService. */
export type VideoRenditionOrigin = "source" | "remux" | "proxy";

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
export type ResolvedVideoRendition =
  | {
      readonly transport: "container-stream";
      readonly origin: VideoRenditionOrigin;
      readonly resource: MediaResource;
      readonly streamIndex: number;
      readonly presentationStart: ExactTemporalValue;
      readonly interpretation: VideoPictureInterpretation;
    }
  | {
      readonly transport: "host-frame-stream";
      readonly origin: "source";
      readonly resource: MediaResource;
      readonly streamIndex: number;
      readonly presentationStart: ExactTemporalValue;
      readonly interpretation: VideoPictureInterpretation;
    };

const isoBmffMediaTypes = new Set(["video/mp4", "video/quicktime"]);
const isoBmffExtensions = new Set([".mp4", ".m4v", ".mov"]);
const remuxableVideoExtensions = new Set([".mkv", ".ts", ".mts", ".m2ts", ".flv", ".avi", ".mpg", ".mpeg"]);
const remuxableVideoMediaTypes = new Set([
  "video/x-matroska",
  "video/mp2t",
  "video/x-flv",
  "video/x-msvideo",
  "video/mpeg",
]);

function fileExtension(address: string): string {
  const clean = address.split(/[?#]/u, 1)[0] ?? "";
  const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const base = slash >= 0 ? clean.slice(slash + 1) : clean;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

/** Whether a video container is eligible for lossless `-c:v copy` faststart MP4 remuxing. */
export function isRemuxableVideoContainer(address: string, mediaType?: string): boolean {
  const ext = fileExtension(address);
  if (remuxableVideoExtensions.has(ext)) return true;
  return mediaType !== undefined && remuxableVideoMediaTypes.has(mediaType.toLowerCase());
}

/**
 * Deterministically classify whether a video resource can enter browser ISO-BMFF WebCodecs
 * decoding directly (`container-stream`) or must read decoded RGBA/PNG frames from the Host
 * (`host-frame-stream`).
 */
export function classifyVideoContainerTransport(input: {
  readonly mediaType: string;
  readonly address: string;
  readonly alphaMode: PictureInterpretation["alphaMode"];
  readonly bitDepth?: PictureInterpretation["bitDepth"];
  readonly colorTransfer?: PictureInterpretation["colorTransfer"];
}): VideoRenditionTransport {
  if (pictureRequiresHostDecode({
    alphaMode: input.alphaMode,
    bitDepth: input.bitDepth ?? 8,
    colorTransfer: input.colorTransfer ?? "bt709",
  })) {
    return "host-frame-stream";
  }
  const mediaType = input.mediaType.toLowerCase();
  if (isoBmffMediaTypes.has(mediaType) || isoBmffExtensions.has(fileExtension(input.address))) {
    return "container-stream";
  }
  return "host-frame-stream";
}
