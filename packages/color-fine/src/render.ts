import { htmlRgbCurveSamples, type HtmlPictureAnimatedTrack, type HtmlRgbCurveName } from "@hypit/picture-program";
import { compileNleAnimatedTrack, type NleAnimationMap } from "@hypit/nle";
import type { NlePictureProcessEffect, NleProcessRenderContext } from "@hypit/nle/delivery";
import { evaluateShapePreservingCurve } from "@hypit/nle/surface";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import {
  assertColorFineAnimations,
  assertColorFineParameters,
  colorFineCurves,
  type ColorFineCurveName,
  type ColorFineParameters,
  type ColorFineWheelName,
} from "./parameters.js";

type RgbTransferEffect = Extract<NlePictureProcessEffect, { readonly rgbTransfer: unknown }>;
type RgbTransfer = RgbTransferEffect["rgbTransfer"];

const gradeAnimationEvaluator = `return (frame) => {
  const b = data.base, anim = data.animated;
  const val = (k, lo, hi) => Math.max(lo, Math.min(hi, context.param(k, frame, b[k])));
  const out = {};
  if (anim.linear) {
    const exposure = val("exposure", -4, 4);
    const contrast = val("contrast", -1, 1);
    const temperature = val("temperature", -1, 1);
    const tint = val("tint", -1, 1);
    const saturation = val("saturation", -1, 1);
    if (exposure === 0 && contrast === 0 && temperature === 0 && tint === 0 && saturation === 0) {
      out.linear = undefined;
    } else {
      const red = Math.pow(2, temperature / 2);
      const green = Math.pow(2, -tint / 2);
      const blue = Math.pow(2, -temperature / 2);
      const gain = Math.pow(2, exposure) / (0.2126 * red + 0.7152 * green + 0.0722 * blue);
      out.linear = { gains: [red * gain, green * gain, blue * gain], contrast: Math.pow(2, contrast), pivot: 0.18, saturation: 1 + saturation };
    }
  }
  if (anim.detail) {
    const sharpen = val("sharpen", 0, 1);
    const clarity = val("clarity", -1, 1);
    const vignette = val("vignette", -1, 1);
    const grain = val("grain", 0, 1);
    out.detail = sharpen || clarity || vignette || grain ? { sharpen, clarity, vignette, ...(grain === 0 ? {} : { grain }) } : undefined;
  }
  if (anim.lutAmount) out.lutAmount = val("lut.amount", 0, 1);
  return out;
};`;

function smoothstep(low: number, high: number, value: number): number {
  const t = Math.min(1, Math.max(0, (value - low) / (high - low)));
  return t * t * (3 - 2 * t);
}

const mappedRows = { luma: "luma", red: "red", green: "green", blue: "blue" } as const;
const selectiveRows = {
  hueToSaturation: "hueCurveChroma",
  lightnessToSaturation: "lightnessChroma",
  saturationToSaturation: "saturationChroma",
  saturationToLightness: "saturationLightness",
} as const;

function closeTransfer(grade: ColorFineParameters, lutPath?: string): RgbTransfer {
  const {
    exposure = 0, contrast = 0, highlights = 0, shadows = 0, whites = 0, blacks = 0,
    temperature = 0, tint = 0, saturation = 0, vibrance = 0,
    sharpen = 0, grain = 0, fade = 0, clarity = 0, vignette = 0,
  } = grade;
  const red = 2 ** (temperature / 2), green = 2 ** (-tint / 2), blue = 2 ** (-temperature / 2);
  const gain = 2 ** exposure / (0.2126 * red + 0.7152 * green + 0.0722 * blue);
  const linear = exposure === 0 && contrast === 0 && temperature === 0 && tint === 0 && saturation === 0 ? undefined
    : { gains: [red * gain, green * gain, blue * gain] as const, contrast: 2 ** contrast, pivot: 0.18, saturation: 1 + saturation };

  const rows: Partial<Record<HtmlRgbCurveName, readonly number[]>> = {};
  const sampleRow = (name: HtmlRgbCurveName, sample: (x: number) => number) => {
    const row = Array.from({ length: htmlRgbCurveSamples }, (_, i) => Math.fround(sample(i / (htmlRgbCurveSamples - 1))));
    if (row.some(value => value !== 0)) rows[name] = row;
  };
  const curve = (name: ColorFineCurveName) => {
    const points = grade.curves?.[name];
    const kind = colorFineCurves[name].kind;
    if (points === undefined || points.every(point => point.y === (kind === "mapping" ? point.x : 0))) return;
    return evaluateShapePreservingCurve(points, kind === "hue");
  };

  if (highlights || shadows || whites || blacks) sampleRow("tone", l =>
    0.19 * shadows * smoothstep(0, 0.25, l) * (1 - smoothstep(0.25, 0.58, l))
    + 0.19 * highlights * smoothstep(0.40, 0.75, l) * (1 - smoothstep(0.75, 1, l))
    + 0.14 * blacks * (1 - smoothstep(0, 0.25, l))
    + 0.14 * whites * smoothstep(0.75, 1, l));

  for (const name of Object.keys(mappedRows) as (keyof typeof mappedRows)[]) {
    const sample = curve(name);
    if (name === "luma" && fade > 0) {
      sampleRow("luma", x => {
        const mapped = sample?.(x) ?? x;
        return mapped + 0.28 * fade * (1 - mapped) ** 2 - x;
      });
    } else if (sample !== undefined) sampleRow(mappedRows[name], x => sample(x) - x);
  }

  const amount = grade.wheels?.amount ?? 1;
  if (grade.wheels !== undefined && amount > 0) {
    const component = (wheel: ColorFineWheelName, axis: "lightness" | "a" | "b") => grade.wheels?.[wheel]?.[axis] ?? 0;
    for (const [axis, row] of [["lightness", "wheelL"], ["a", "wheelA"], ["b", "wheelB"]] as const) {
      const global = component("global", axis), low = component("shadows", axis);
      const middle = component("midtones", axis), high = component("highlights", axis);
      if (global || low || middle || high) sampleRow(row, l => {
        const s = smoothstep(0.2, 0.55, l), h = smoothstep(0.55, 0.88, l);
        return amount * (global + (1 - s) * low + (s - h) * middle + h * high);
      });
    }
  }

  const hue = curve("hueToHue"), hueLightness = curve("hueToLightness");
  if (hue !== undefined) sampleRow("hue", h => hue(h) / 360);
  if (hueLightness !== undefined) sampleRow("hueLightness", hueLightness);
  for (const name of Object.keys(selectiveRows) as (keyof typeof selectiveRows)[]) {
    const sample = curve(name);
    if (sample !== undefined) sampleRow(selectiveRows[name], sample);
  }

  const ranges = (grade.hsl ?? []).flatMap(({ color, range, radius, hue = 0, saturation = 0, lightness = 0 }) =>
    hue || saturation || lightness ? [{ color, range: { kind: range, radius }, adjustment: [hue / 360, saturation, lightness] as const }] : []);
  return {
    ...(linear === undefined ? {} : { linear }),
    ...(Object.keys(rows).length === 0 && vibrance === 0 && ranges.length === 0 ? {} : { correction: {
      curves: rows, ...(vibrance === 0 ? {} : { vibrance }),
      ...(ranges.length === 0 ? {} : { ranges }),
    } }),
    ...(lutPath === undefined ? {} : { lut: { path: lutPath, amount: grade.lut?.amount ?? 1 } }),
    ...(sharpen || clarity || vignette || grain ? { detail: {
      sharpen, clarity, vignette, ...(grain === 0 ? {} : { grain }),
    } } : {}),
  };
}

export function renderColorFine(
  parameters: unknown,
  duration: ExactTemporalValue,
  animations?: NleAnimationMap,
  resources?: NleProcessRenderContext["resources"],
): RgbTransferEffect {
  assertColorFineParameters(parameters);
  const lutAsset = resources?.assets?.lut;
  if (lutAsset !== undefined && lutAsset.kind !== "lut") {
    throw new Error(`Color Fine asset-input "lut" (${lutAsset.reference.path}) requires a .cube LUT asset, got ${lutAsset.kind}.`);
  }
  const lutPath = lutAsset?.reference.path;
  assertColorFineAnimations(animations, lutPath !== undefined);
  const rgbTransfer = closeTransfer(parameters, lutPath);
  const animatedParams: Record<string, HtmlPictureAnimatedTrack> = {};
  for (const [key, track] of Object.entries(animations ?? {})) {
    if (track !== undefined) animatedParams[key] = compileNleAnimatedTrack(track, duration);
  }
  if (Object.keys(animatedParams).length === 0) return { rgbTransfer };
  return {
    rgbTransfer,
    controls: ["time"],
    evaluate: gradeAnimationEvaluator,
    animatedParams,
    data: {
      base: {
        exposure: parameters.exposure ?? 0, contrast: parameters.contrast ?? 0, temperature: parameters.temperature ?? 0,
        tint: parameters.tint ?? 0, saturation: parameters.saturation ?? 0, sharpen: parameters.sharpen ?? 0,
        clarity: parameters.clarity ?? 0, vignette: parameters.vignette ?? 0, grain: parameters.grain ?? 0,
        "lut.amount": lutPath === undefined ? 0 : (parameters.lut?.amount ?? 1),
      },
      animated: {
        linear: Boolean(animatedParams.exposure || animatedParams.contrast || animatedParams.temperature || animatedParams.tint || animatedParams.saturation),
        detail: Boolean(animatedParams.sharpen || animatedParams.clarity || animatedParams.vignette || animatedParams.grain),
        lutAmount: Boolean(animatedParams["lut.amount"]),
      },
    },
  };
}
