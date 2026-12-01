import type { HtmlLut3d } from "./lut3d.js";

/** Coefficients for an SDR sRGB transfer in linear light. */
export type HtmlLinearRgbTransfer = {
  readonly gains: readonly [number, number, number];
  readonly contrast: number;
  readonly pivot: number;
  readonly saturation: number;
};

export const htmlRgbCurveNames = [
  "tone", "luma", "red", "green", "blue", "wheelL", "wheelA", "wheelB", "hue", "hueCurveChroma",
  "hueLightness", "lightnessChroma", "saturationChroma", "saturationLightness",
] as const;
export type HtmlRgbCurveName = typeof htmlRgbCurveNames[number];
export const htmlRgbCurveSamples = 1025;

/** Sampled offsets in the RGB transfer's fixed processing order. Missing rows contribute zero. */
export type HtmlRgbCorrection = {
  readonly curves: Readonly<Partial<Record<HtmlRgbCurveName, readonly number[]>>>;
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
export type HtmlPictureDetail = {
  readonly sharpen: number;
  readonly clarity: number;
  readonly vignette: number;
  readonly grain?: number;
};

/** Transform the RGB of a drawable Picture, preserving its extent and alpha. */
export type HtmlRgbTransfer = {
  readonly linear?: HtmlLinearRgbTransfer;
  readonly correction?: HtmlRgbCorrection;
  readonly lut?: { readonly table: HtmlLut3d; readonly amount: number };
  readonly detail?: HtmlPictureDetail;
};

export function assertHtmlRgbTransfer(transfer: HtmlRgbTransfer): void {
  const { linear, correction, lut, detail } = transfer;
  if (linear !== undefined && (linear.gains.length !== 3
    || !linear.gains.every(value => Number.isFinite(Math.fround(value)) && value > 0)
    || !Number.isFinite(Math.fround(linear.contrast)) || linear.contrast <= 0
    || !Number.isFinite(linear.pivot) || linear.pivot < 0 || linear.pivot > 1
    || !Number.isFinite(Math.fround(linear.saturation)) || linear.saturation < 0)) {
    throw new Error("HTML Picture RGB transfer has invalid linear coefficients.");
  }
  if (correction !== undefined) {
    if (correction.vibrance !== undefined && (!Number.isFinite(correction.vibrance) || Math.abs(correction.vibrance) > 1)) {
      throw new Error("HTML Picture RGB transfer has invalid vibrance.");
    }
    for (const [name, row] of Object.entries(correction.curves)) {
      if (!htmlRgbCurveNames.some(value => value === name) || !Array.isArray(row) || row.length !== htmlRgbCurveSamples
        || !row.every(value => Number.isFinite(Math.fround(value)))) {
        throw new Error(`HTML Picture RGB transfer has an invalid ${name} curve.`);
      }
    }
    if (correction.ranges !== undefined && correction.ranges.some(({ color, range, adjustment }) =>
      !/^#[\da-f]{6}$/iu.test(color) || !Number.isFinite(range.radius) || range.radius <= 0
      || !(range.kind === "hue" && range.radius <= 180 || range.kind === "color" && range.radius <= 1)
      || adjustment.length !== 3 || adjustment.some(value => !Number.isFinite(Math.fround(value))))) {
      throw new Error("HTML Picture RGB transfer has invalid color ranges.");
    }
  }
  if (lut !== undefined && (!Number.isFinite(lut.amount) || lut.amount < 0 || lut.amount > 1)) {
    throw new Error("HTML Picture RGB transfer LUT amount is outside [0, 1].");
  }
  if (detail !== undefined && (!(detail.sharpen >= 0 && detail.sharpen <= 1)
    || !(detail.clarity >= -1 && detail.clarity <= 1) || !(detail.vignette >= -1 && detail.vignette <= 1)
    || (detail.grain !== undefined && !(detail.grain >= 0 && detail.grain <= 1)))) {
    throw new Error("HTML Picture detail coefficients are invalid.");
  }
}
