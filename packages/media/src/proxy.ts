import { pictureRequiresHostDecode } from "./color-transform.js";
import { mediaPictureExtent } from "./interpretation.js";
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
}

/** The displayed picture extent a proxy encodes for this profile. */
export function mediaProxyExtent(picture: SignalPictureMember, profile: MediaProxyProfile): {
  readonly width: number;
  readonly height: number;
} {
  verifyMediaProxyProfile(profile);
  const extent = mediaPictureExtent(picture);
  const even = (value: number) => Math.max(2, Math.floor(value / 2) * 2);
  const maxWidth = even(profile.maxWidth);
  const maxHeight = even(profile.maxHeight);
  const scale = Math.min(1, maxWidth / extent.widthPx, maxHeight / extent.heightPx);
  return {
    width: Math.min(maxWidth, even(extent.widthPx * scale)),
    height: Math.min(maxHeight, even(extent.heightPx * scale)),
  };
}

/** Whether the accepted picture exceeds the profile or requires host-side decode and would benefit from a proxy. */
export function mediaProxyNeeded(interpretation: MediaInterpretation, profile: MediaProxyProfile): boolean {
  verifyMediaProxyProfile(profile);
  const picture = interpretation.picture;
  if (picture === undefined || picture.kind !== "signal") return false;
  if (picture.interpretation.picture.alphaMode === "opaque" && pictureRequiresHostDecode(picture.interpretation.picture)) {
    return true;
  }
  const extent = mediaPictureExtent(picture);
  return extent.widthPx > profile.maxWidth || extent.heightPx > profile.maxHeight;
}

/** Whether an opaque 8-bit SDR BT.709 proxy represents this picture cleanly (including CST-normalized HDR/10-bit/Log). */
export function mediaProxySupported(interpretation: MediaInterpretation): boolean {
  const picture = interpretation.picture;
  if (picture === undefined || picture.kind !== "signal") return false;
  return picture.interpretation.picture.alphaMode === "opaque";
}
