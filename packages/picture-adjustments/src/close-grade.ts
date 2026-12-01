import { htmlRgbCurveSamples, type HtmlRgbCurveName } from "@hypit/html-program";
import { evaluateShapePreservingCurve } from "@hypit/nle/surface";
import type { NlePictureProcessEffect } from "@hypit/nle-delivery";
import {
  gradeCurveDefinitions,
  type GradeCurveName, type GradeParameters, type GradeWheel,
} from "./grade.js";

function smoothstep(low: number, high: number, value: number): number {
  const t = Math.min(1, Math.max(0, (value - low) / (high - low)));
  return t * t * (3 - 2 * t);
}

type RgbTransfer = Extract<NlePictureProcessEffect, { readonly rgbTransfer: unknown }>["rgbTransfer"];
const mappedRows = { luma: "luma", red: "red", green: "green", blue: "blue" } as const;
const selectiveRows = {
  hueToSaturation: "hueCurveChroma",
  lightnessToSaturation: "lightnessChroma",
  saturationToSaturation: "saturationChroma",
  saturationToLightness: "saturationLightness",
} as const;

export function closeGrade(grade: GradeParameters): RgbTransfer {
  const { exposure, contrast, highlights = 0, shadows = 0, whites = 0, blacks = 0 } = grade.light;
  const { temperature, tint, saturation, vibrance = 0 } = grade.color;
  const { sharpen = 0, grain = 0, fade = 0, clarity = 0, vignette = 0 } = grade.detail ?? {};
  const red = 2 ** (temperature / 2), green = 2 ** (-tint / 2), blue = 2 ** (-temperature / 2);
  const gain = 2 ** exposure / (0.2126 * red + 0.7152 * green + 0.0722 * blue);
  const linear = exposure === 0 && contrast === 0 && temperature === 0 && tint === 0 && saturation === 0 ? undefined
    : { gains: [red * gain, green * gain, blue * gain] as const, contrast: 2 ** contrast, pivot: 0.18, saturation: 1 + saturation };

  const rows: Partial<Record<HtmlRgbCurveName, readonly number[]>> = {};
  const sampleRow = (name: HtmlRgbCurveName, sample: (x: number) => number) => {
    const row = Array.from({ length: htmlRgbCurveSamples }, (_, i) => Math.fround(sample(i / (htmlRgbCurveSamples - 1))));
    if (row.some(value => value !== 0)) rows[name] = row;
  };
  const curve = (name: GradeCurveName) => {
    const points = grade.curves?.[name];
    const kind = gradeCurveDefinitions[name].kind;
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
    const component = (wheel: GradeWheel, axis: "lightness" | "a" | "b") => grade.wheels?.[wheel]?.[axis] ?? 0;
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

  const ranges = (grade.hsl ?? []).flatMap(({ select, adjust: { hue = 0, saturation = 0, lightness = 0 } }) =>
    hue || saturation || lightness ? [{ ...select, adjustment: [hue / 360, saturation, lightness] as const }] : []);
  return {
    ...(linear === undefined ? {} : { linear }),
    ...(Object.keys(rows).length === 0 && vibrance === 0 && ranges.length === 0 ? {} : { correction: {
      curves: rows, ...(vibrance === 0 ? {} : { vibrance }),
      ...(ranges.length === 0 ? {} : { ranges }),
    } }),
    ...(grade.lut === undefined ? {} : { lut: grade.lut }),
    ...(sharpen || clarity || vignette || grain ? { detail: {
      sharpen, clarity, vignette, ...(grain === 0 ? {} : { grain }),
    } } : {}),
  };
}
