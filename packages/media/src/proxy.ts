import { mediaPictureExtent } from "./interpretation.js";
import { evenDimension } from "./picture.js";
import type { MediaInterpretation, ResolvedMedia, SignalPictureMember } from "./types.js";

/**
 * One derived preview rendition a Host may cache for an accepted picture.
 * A profile names output bounds, not a pixel size: rotation and sample aspect ratio are baked
 * into the proxy, so both bounds apply to displayed pixels.
 */
export type MediaProxyProfile = {
  readonly id: string;
  readonly maxWidth: number;
  readonly maxHeight: number;
  /** Maximum acceptable keyframe interval (frames) before generating a short-GOP scrub proxy. */
  readonly maxGopFrames?: number;
};

/** One generated proxy file. The executor writes `address` and returns the file's interpretation. */
export type MediaProxyGeneration = {
  readonly media: ResolvedMedia;
  readonly profile: MediaProxyProfile;
  readonly address: string;
  readonly signal: AbortSignal;
};

export type MediaProxyGenerator = (generation: MediaProxyGeneration) => Promise<MediaInterpretation>;

const profileIdPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

function bound(value: unknown, label: string): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0 || (value as number) > 16_384) {
    throw new Error(`${label} must be an integer from 1 through 16384.`);
  }
}

export function verifyMediaProxyProfile(value: unknown): asserts value is MediaProxyProfile {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Media proxy profile must be an object.");
  }
  const profile = value as Partial<MediaProxyProfile>;
  if (typeof profile.id !== "string" || !profileIdPattern.test(profile.id)) {
    throw new Error("Media proxy profile id is invalid.");
  }
  bound(profile.maxWidth, "Media proxy profile maxWidth");
  bound(profile.maxHeight, "Media proxy profile maxHeight");
  if (profile.maxGopFrames !== undefined) {
    if (!Number.isSafeInteger(profile.maxGopFrames) || profile.maxGopFrames <= 0 || profile.maxGopFrames > 10_000) {
      throw new Error("Media proxy profile maxGopFrames must be an integer from 1 through 10000.");
    }
  }
}

/** The displayed picture extent a proxy encodes for this profile. */
export function mediaProxyExtent(picture: SignalPictureMember, profile: MediaProxyProfile): {
  readonly width: number;
  readonly height: number;
} {
  verifyMediaProxyProfile(profile);
  const extent = mediaPictureExtent(picture);
  const maxWidth = evenDimension(profile.maxWidth, { rounding: "floor" });
  const maxHeight = evenDimension(profile.maxHeight, { rounding: "floor" });
  const scale = Math.min(1, maxWidth / extent.widthPx, maxHeight / extent.heightPx);
  return {
    width: Math.min(maxWidth, evenDimension(extent.widthPx * scale, { rounding: "floor" })),
    height: Math.min(maxHeight, evenDimension(extent.heightPx * scale, { rounding: "floor" })),
  };
}

/**
 * Whether the accepted picture exceeds the profile's display extent or keyframe-interval bound
 * and would benefit from a lower-resolution or short-GOP preview proxy.
 */
export function mediaProxyNeeded(interpretation: MediaInterpretation, profile: MediaProxyProfile): boolean {
  verifyMediaProxyProfile(profile);
  const picture = interpretation.picture;
  if (picture === undefined || picture.kind !== "signal") return false;
  const extent = mediaPictureExtent(picture);
  if (extent.widthPx > profile.maxWidth || extent.heightPx > profile.maxHeight) return true;
  if (
    profile.maxGopFrames !== undefined
    && picture.maxGopFrames !== undefined
    && picture.maxGopFrames > profile.maxGopFrames
  ) {
    return true;
  }
  return false;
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
