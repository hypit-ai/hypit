import { mediaPictureExtent } from "./interpretation.js";
import { evenDimension } from "./picture.js";
import type { MediaInterpretation, ResolvedMedia, SignalPictureMember } from "./types.js";

/** Longest and shortest displayed edge of a preview proxy, for either orientation. */
export const MEDIA_PROXY_LONG_EDGE = 1920;
export const MEDIA_PROXY_SHORT_EDGE = 1080;

/** Sources whose keyframes are further apart than this decode too many frames per seek. */
export const MEDIA_PROXY_MAX_KEYFRAME_SECONDS = 4;

/** One generated proxy file. The executor writes `address` and returns the file's interpretation. */
export type MediaProxyGeneration = {
  /** Project path of the accepted Media, for job titles and diagnostics. */
  readonly label: string;
  readonly media: ResolvedMedia;
  readonly address: string;
  readonly signal: AbortSignal;
};

function proxyScale(width: number, height: number): number {
  return Math.min(
    1,
    MEDIA_PROXY_LONG_EDGE / Math.max(width, height),
    MEDIA_PROXY_SHORT_EDGE / Math.min(width, height),
  );
}

/** The displayed picture extent a proxy encodes. */
export function mediaProxyExtent(picture: SignalPictureMember): { readonly width: number; readonly height: number } {
  const extent = mediaPictureExtent(picture);
  const scale = proxyScale(extent.widthPx, extent.heightPx);
  return {
    width: evenDimension(extent.widthPx * scale, { rounding: "floor" }),
    height: evenDimension(extent.heightPx * scale, { rounding: "floor" }),
  };
}

/** Whether the accepted picture is larger than a proxy, or its keyframes are too far apart to seek quickly. */
export function mediaProxyNeeded(interpretation: MediaInterpretation): boolean {
  const picture = interpretation.picture;
  if (picture === undefined || picture.kind !== "signal") return false;
  const extent = mediaPictureExtent(picture);
  if (proxyScale(extent.widthPx, extent.heightPx) < 1) return true;
  const rate = picture.averageFrameRate;
  if (picture.maxGopFrames === undefined || rate === undefined) return false;
  return picture.maxGopFrames * rate.denominator > MEDIA_PROXY_MAX_KEYFRAME_SECONDS * rate.numerator;
}

/**
 * Whether an opaque preview proxy represents this picture cleanly.
 * 8-bit SDR BT.709 sources encode to closed-GOP H.264; high-bit-depth, HDR, Log, or wide-gamut
 * sources encode to 10-bit VP9 Profile 2 preserving original colorimetry and scene-linear headroom.
 */
export function mediaProxySupported(interpretation: MediaInterpretation): boolean {
  const picture = interpretation.picture;
  if (picture === undefined || picture.kind !== "signal") return false;
  return picture.interpretation.picture.alphaMode === "opaque";
}
