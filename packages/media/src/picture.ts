import type {
  PictureColorPrimaries,
  PictureColorTransfer,
  PictureInterpretation,
} from "./types.js";

export type PictureInterpretationPreset =
  | "srgb"
  | "sdr-bt709"
  | "linear-srgb"
  | "hlg-bt2020"
  | "pq-bt2020"
  | "display-p3"
  | "apple-log"
  | "s-log3"
  | "d-log-m"
  | "c-log3";

export const PICTURE_INTERPRETATION_PRESETS: readonly PictureInterpretationPreset[] = [
  "srgb",
  "sdr-bt709",
  "linear-srgb",
  "hlg-bt2020",
  "pq-bt2020",
  "display-p3",
  "apple-log",
  "s-log3",
  "d-log-m",
  "c-log3",
];

export const SRGB_OPAQUE_PICTURE: PictureInterpretation = {
  colorPrimaries: "bt709",
  colorTransfer: "srgb",
  colorMatrix: "rgb",
  colorRange: "full",
  bitDepth: 8,
  alphaMode: "opaque",
};

export const SRGB_STRAIGHT_PICTURE: PictureInterpretation = {
  ...SRGB_OPAQUE_PICTURE,
  alphaMode: "straight",
};

export const BT709_OPAQUE_PICTURE: PictureInterpretation = {
  colorPrimaries: "bt709",
  colorTransfer: "bt709",
  colorMatrix: "bt709",
  colorRange: "limited",
  bitDepth: 8,
  alphaMode: "opaque",
};

export function pictureInterpretationProfile(name: "srgb" | "sdr-bt709"): PictureInterpretation {
  return structuredClone(name === "srgb" ? SRGB_OPAQUE_PICTURE : BT709_OPAQUE_PICTURE);
}

/** Resolve a named color preset into its canonical primaries and transfer tags. */
export function picturePresetColorSpace(preset: PictureInterpretationPreset): {
  readonly colorPrimaries: PictureColorPrimaries;
  readonly colorTransfer: PictureColorTransfer;
} {
  switch (preset) {
    case "srgb": return { colorPrimaries: "bt709", colorTransfer: "srgb" };
    case "sdr-bt709": return { colorPrimaries: "bt709", colorTransfer: "bt709" };
    case "linear-srgb": return { colorPrimaries: "bt709", colorTransfer: "linear" };
    case "hlg-bt2020": return { colorPrimaries: "bt2020", colorTransfer: "arib-std-b67" };
    case "pq-bt2020": return { colorPrimaries: "bt2020", colorTransfer: "smpte2084" };
    case "display-p3": return { colorPrimaries: "smpte432", colorTransfer: "srgb" };
    case "apple-log": return { colorPrimaries: "bt2020", colorTransfer: "apple-log" };
    case "s-log3": return { colorPrimaries: "s-gamut3-cine", colorTransfer: "s-log3" };
    case "d-log-m": return { colorPrimaries: "d-gamut", colorTransfer: "d-log-m" };
    case "c-log3": return { colorPrimaries: "cinema-gamut", colorTransfer: "c-log3" };
  }
}

/**
 * Single authoritative even-pixel dimension alignment helper for YUV 4:2:0 / codec / proxy / cover sizing.
 * Defaults to nearest even integer (`round`) with `minimum = 2`; pass `rounding: "floor"` when fitting inside an upper bound.
 */
export function evenDimension(
  value: number,
  options: { readonly minimum?: number; readonly rounding?: "round" | "floor" } = {},
): number {
  const minimum = Math.max(2, Math.floor((options.minimum ?? 2) / 2) * 2);
  if (!Number.isFinite(value)) return minimum;
  const aligned = options.rounding === "floor"
    ? Math.floor(value / 2) * 2
    : Math.round(value / 2) * 2;
  return Math.max(minimum, aligned);
}
