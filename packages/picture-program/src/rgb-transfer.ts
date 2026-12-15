import type { PictureLut3d } from "./lut3d.js";

/** Coefficients for an SDR/HDR RGB transfer in linear light. */
export type PictureLinearRgbTransfer = {
  readonly gains: readonly [number, number, number];
  readonly contrast: number;
  readonly pivot: number;
  readonly saturation: number;
  /** Optional piecewise C1 soft-shoulder highlight rolloff in [0, 1] (0 = identity/off). */
  readonly highlightRolloff?: number;
};

export const pictureRgbCurveNames = [
  "tone", "luma", "red", "green", "blue", "wheelL", "wheelA", "wheelB", "hue", "hueCurveChroma",
  "hueLightness", "lightnessChroma", "saturationChroma", "saturationLightness",
] as const;
export type PictureRgbCurveName = typeof pictureRgbCurveNames[number];
export const pictureRgbCurveSamples = 1025;

/** Sampled offsets in the RGB transfer's fixed processing order. Missing rows contribute zero. */
export type PictureRgbCorrection = {
  readonly curves: Readonly<Partial<Record<PictureRgbCurveName, readonly number[]>>>;
  readonly vibrance?: number;
  readonly ranges?: readonly {
    readonly color: string;
    /** Hue radius in degrees, or radius in OKLab distance. */
    readonly range: { readonly kind: "hue" | "color"; readonly radius: number };
    /** Hue offset in turns, relative chroma adjustment, and OKLab lightness offset. */
    readonly adjustment: readonly [number, number, number];
  }[];
};

/** Post-colour operations on the drawable raster. Positive vignette darkens the edges. */
export type PictureDetail = {
  readonly sharpen: number;
  readonly clarity: number;
  readonly vignette: number;
  readonly grain?: number;
};

/** Transform the RGB of a drawable Picture, preserving its extent and alpha. */
export type PictureRgbTransfer = {
  readonly linear?: PictureLinearRgbTransfer;
  readonly correction?: PictureRgbCorrection;
  readonly lut?: { readonly table: PictureLut3d; readonly amount: number };
  readonly detail?: PictureDetail;
};

export function assertPictureRgbTransfer(transfer: PictureRgbTransfer): void {
  const { linear, correction, lut, detail } = transfer;
  if (linear !== undefined && (linear.gains.length !== 3
    || !linear.gains.every(value => Number.isFinite(Math.fround(value)) && value > 0)
    || !Number.isFinite(Math.fround(linear.contrast)) || linear.contrast <= 0
    || !Number.isFinite(linear.pivot) || linear.pivot < 0 || linear.pivot > 1
    || !Number.isFinite(Math.fround(linear.saturation)) || linear.saturation < 0
    || (linear.highlightRolloff !== undefined && (!Number.isFinite(Math.fround(linear.highlightRolloff))
      || linear.highlightRolloff < 0 || linear.highlightRolloff > 1)))) {
    throw new Error("Picture RGB transfer has invalid linear coefficients.");
  }
  if (correction !== undefined) {
    if (correction.vibrance !== undefined && (!Number.isFinite(correction.vibrance) || Math.abs(correction.vibrance) > 1)) {
      throw new Error("Picture RGB transfer has invalid vibrance.");
    }
    for (const [name, row] of Object.entries(correction.curves)) {
      if (!pictureRgbCurveNames.some(value => value === name) || !Array.isArray(row) || row.length !== pictureRgbCurveSamples
        || !row.every(value => Number.isFinite(Math.fround(value)))) {
        throw new Error(`Picture RGB transfer has an invalid ${name} curve.`);
      }
    }
    if (correction.ranges !== undefined && correction.ranges.some(({ color, range, adjustment }) =>
      !/^#[\da-f]{6}$/iu.test(color) || !Number.isFinite(range.radius) || range.radius <= 0
      || !(range.kind === "hue" && range.radius <= 180 || range.kind === "color" && range.radius <= 1)
      || adjustment.length !== 3 || adjustment.some(value => !Number.isFinite(Math.fround(value))))) {
      throw new Error("Picture RGB transfer has invalid color ranges.");
    }
  }
  if (lut !== undefined && (!Number.isFinite(lut.amount) || lut.amount < 0 || lut.amount > 1)) {
    throw new Error("Picture RGB transfer LUT amount is outside [0, 1].");
  }
  if (detail !== undefined && (!(detail.sharpen >= 0 && detail.sharpen <= 1)
    || !(detail.clarity >= -1 && detail.clarity <= 1) || !(detail.vignette >= -1 && detail.vignette <= 1)
    || (detail.grain !== undefined && !(detail.grain >= 0 && detail.grain <= 1)))) {
    throw new Error("Picture detail coefficients are invalid.");
  }
}
