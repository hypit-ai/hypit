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

/** Declarative bitmask of which RGB-transfer stages are time-varying on an animated `rgb-transfer` node. */
export type PictureRgbTransferAnimatedStages = {
  readonly linear?: boolean;
  readonly correction?: boolean;
  readonly detail?: boolean;
  readonly lutAmount?: boolean;
};

export function assertPictureRgbTransferAnimatedStages(
  stages: PictureRgbTransferAnimatedStages,
  label = "Picture RGB transfer animatedStages",
): void {
  if (stages === null || typeof stages !== "object" || Array.isArray(stages)) {
    throw new Error(`${label} must be an object.`);
  }
  for (const key of ["linear", "correction", "detail", "lutAmount"] as const) {
    if (stages[key] !== undefined && typeof stages[key] !== "boolean") {
      throw new Error(`${label}.${key} must be a boolean.`);
    }
  }
}

/** Shared linear light RGB-transfer coefficient builder (single source of truth for white-balance, exposure, contrast, saturation & rolloff). */
export function computeLinearRgbTransfer(params: {
  readonly exposure: number;
  readonly contrast: number;
  readonly temperature: number;
  readonly tint: number;
  readonly saturation: number;
  readonly rolloff: number;
}): PictureLinearRgbTransfer | undefined {
  const { exposure, contrast, temperature, tint, saturation, rolloff } = params;
  if (exposure === 0 && contrast === 0 && temperature === 0 && tint === 0 && saturation === 0 && rolloff === 0) {
    return undefined;
  }
  const red = 2 ** (temperature / 2);
  const green = 2 ** (-tint / 2);
  const blue = 2 ** (-temperature / 2);
  const gain = 2 ** exposure / (0.2126 * red + 0.7152 * green + 0.0722 * blue);
  return {
    gains: [red * gain, green * gain, blue * gain] as const,
    contrast: 2 ** contrast,
    pivot: 0.18,
    saturation: 1 + saturation,
    ...(rolloff === 0 ? {} : { highlightRolloff: rolloff }),
  };
}

export type PictureRgbTransferStaticCorrection = {
  readonly curves?: Readonly<Partial<Record<PictureRgbCurveName, readonly number[]>>>;
  readonly baseLumaOffsets?: readonly number[];
  readonly ranges?: PictureRgbCorrection["ranges"];
};

export type PictureRgbTransferDynamicOverride = {
  linear?: PictureLinearRgbTransfer | undefined;
  correction?: PictureRgbCorrection | undefined;
  detail?: PictureDetail | undefined;
  lutAmount?: number | undefined;
};

/** Shared parametric RGB-transfer evaluator used by the native `"rgb-transfer-params"` builtin evaluator. */
export function evaluateParametricRgbTransfer(
  readClamped: (key: string, lo: number, hi: number) => number,
  staticCorrection: PictureRgbTransferStaticCorrection | undefined,
  stages: PictureRgbTransferAnimatedStages,
): PictureRgbTransferDynamicOverride {
  const out: PictureRgbTransferDynamicOverride = {};
  if (stages.linear) {
    out.linear = computeLinearRgbTransfer({
      exposure: readClamped("exposure", -4, 4),
      contrast: readClamped("contrast", -1, 1),
      temperature: readClamped("temperature", -1, 1),
      tint: readClamped("tint", -1, 1),
      saturation: readClamped("saturation", -1, 1),
      rolloff: readClamped("rolloff", 0, 1),
    });
  }
  if (stages.correction) {
    const highlights = readClamped("highlights", -1, 1);
    const shadows = readClamped("shadows", -1, 1);
    const whites = readClamped("whites", -1, 1);
    const blacks = readClamped("blacks", -1, 1);
    const fade = readClamped("fade", 0, 1);
    const vibrance = readClamped("vibrance", -1, 1);
    const wheelAmount = readClamped("wheels.amount", 0, 1);
    const curves: Partial<Record<PictureRgbCurveName, readonly number[]>> = {
      ...(staticCorrection?.curves ?? {}),
    };
    const toneRow = sampleToneCurveRow(highlights, shadows, whites, blacks);
    if (toneRow !== undefined) curves.tone = toneRow;
    const lumaRow = sampleFadeLumaRow(fade, staticCorrection?.baseLumaOffsets);
    if (lumaRow !== undefined) curves.luma = lumaRow;
    const wheelL = sampleWheelCurveRow(
      wheelAmount,
      readClamped("wheels.global.lightness", -0.25, 0.25),
      readClamped("wheels.shadows.lightness", -0.25, 0.25),
      readClamped("wheels.midtones.lightness", -0.25, 0.25),
      readClamped("wheels.highlights.lightness", -0.25, 0.25),
    );
    if (wheelL !== undefined) curves.wheelL = wheelL;
    const wheelA = sampleWheelCurveRow(
      wheelAmount,
      readClamped("wheels.global.a", -0.1, 0.1),
      readClamped("wheels.shadows.a", -0.1, 0.1),
      readClamped("wheels.midtones.a", -0.1, 0.1),
      readClamped("wheels.highlights.a", -0.1, 0.1),
    );
    if (wheelA !== undefined) curves.wheelA = wheelA;
    const wheelB = sampleWheelCurveRow(
      wheelAmount,
      readClamped("wheels.global.b", -0.1, 0.1),
      readClamped("wheels.shadows.b", -0.1, 0.1),
      readClamped("wheels.midtones.b", -0.1, 0.1),
      readClamped("wheels.highlights.b", -0.1, 0.1),
    );
    if (wheelB !== undefined) curves.wheelB = wheelB;
    const ranges = staticCorrection?.ranges;
    const hasRanges = ranges !== undefined && ranges.length > 0;
    out.correction = (Object.keys(curves).length === 0 && vibrance === 0 && !hasRanges)
      ? undefined
      : {
          curves,
          ...(vibrance === 0 ? {} : { vibrance }),
          ...(hasRanges ? { ranges } : {}),
        };
  }
  if (stages.detail) {
    const sharpen = readClamped("sharpen", 0, 1);
    const clarity = readClamped("clarity", -1, 1);
    const vignette = readClamped("vignette", -1, 1);
    const grain = readClamped("grain", 0, 1);
    out.detail = (sharpen || clarity || vignette || grain)
      ? { sharpen, clarity, vignette, ...(grain === 0 ? {} : { grain }) }
      : undefined;
  }
  if (stages.lutAmount) {
    out.lutAmount = readClamped("lut.amount", 0, 1);
  }
  return out;
}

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
