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

function curveSmoothstep(low: number, high: number, value: number): number {
  const t = Math.min(1, Math.max(0, (value - low) / (high - low)));
  return t * t * (3 - 2 * t);
}

/** Shared tone-region curve sampler (`shadows`, `highlights`, `blacks`, `whites`) for RGB-transfer grading and builtin evaluators. */
export function sampleToneCurveRow(
  highlights: number,
  shadows: number,
  whites: number,
  blacks: number,
): readonly number[] | undefined {
  if (!highlights && !shadows && !whites && !blacks) return undefined;
  const row = new Array<number>(pictureRgbCurveSamples);
  let nonZero = false;
  for (let i = 0; i < pictureRgbCurveSamples; i += 1) {
    const l = i / (pictureRgbCurveSamples - 1);
    const v = Math.fround(
      0.19 * shadows * curveSmoothstep(0, 0.25, l) * (1 - curveSmoothstep(0.25, 0.58, l))
      + 0.19 * highlights * curveSmoothstep(0.40, 0.75, l) * (1 - curveSmoothstep(0.75, 1, l))
      + 0.14 * blacks * (1 - curveSmoothstep(0, 0.25, l))
      + 0.14 * whites * curveSmoothstep(0.75, 1, l),
    );
    if (v !== 0) nonZero = true;
    row[i] = v;
  }
  return nonZero ? row : undefined;
}

/** Shared luma + black-fade offset row sampler (`baseLumaOffsets[i] = mapped(x) - x`). */
export function sampleFadeLumaRow(
  fade: number,
  baseLumaOffsets?: readonly number[],
): readonly number[] | undefined {
  if (!(fade > 0)) return baseLumaOffsets;
  const row = new Array<number>(pictureRgbCurveSamples);
  let nonZero = false;
  for (let i = 0; i < pictureRgbCurveSamples; i += 1) {
    const x = i / (pictureRgbCurveSamples - 1);
    const mapped = x + (baseLumaOffsets?.[i] ?? 0);
    const v = Math.fround(mapped + 0.28 * fade * (1 - mapped) ** 2 - x);
    if (v !== 0) nonZero = true;
    row[i] = v;
  }
  return nonZero ? row : undefined;
}

/** Shared OkLab color-wheel axis curve sampler (`global`, `shadows`, `midtones`, `highlights` scaled by `amount`). */
export function sampleWheelCurveRow(
  amount: number,
  global: number,
  shadows: number,
  midtones: number,
  highlights: number,
): readonly number[] | undefined {
  if (!(amount > 0) || (!global && !shadows && !midtones && !highlights)) return undefined;
  const row = new Array<number>(pictureRgbCurveSamples);
  let nonZero = false;
  for (let i = 0; i < pictureRgbCurveSamples; i += 1) {
    const l = i / (pictureRgbCurveSamples - 1);
    const s = curveSmoothstep(0.2, 0.55, l);
    const h = curveSmoothstep(0.55, 0.88, l);
    const v = Math.fround(amount * (global + (1 - s) * shadows + (s - h) * midtones + h * highlights));
    if (v !== 0) nonZero = true;
    row[i] = v;
  }
  return nonZero ? row : undefined;
}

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
