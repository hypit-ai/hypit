import {
  computeLinearRgbTransfer,
  pictureRgbCurveSamples,
  sampleFadeLumaRow,
  sampleToneCurveRow,
  sampleWheelCurveRow,
  type PictureAnimatedTrack,
  type PictureLut3d,
  type PictureRgbCurveName,
} from "@hypit/picture-program";
import { compileNleAnimatedTrack, type CompiledNleAnimatedTrack, type NleAnimationMap } from "../../index.js";
import type { NlePictureProcessEffect, NleProcessRenderContext } from "../../delivery/index.js";
import { evaluateShapePreservingCurve } from "../../surface/index.js";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import {
  assertColorFineAnimations,
  assertColorFineParameters,
  colorFineCurves,
  type ColorFineCurveName,
  type ColorFineGrade,
  type ColorFineWheelName,
} from "./parameters.js";

type RgbTransferEffect = Extract<NlePictureProcessEffect, { readonly rgbTransfer: unknown }>;
type RgbTransfer = RgbTransferEffect["rgbTransfer"];

const mappedRows = { luma: "luma", red: "red", green: "green", blue: "blue" } as const;
const selectiveRows = {
  hueToSaturation: "hueCurveChroma",
  lightnessToSaturation: "lightnessChroma",
  saturationToSaturation: "saturationChroma",
  saturationToLightness: "saturationLightness",
} as const;

function closeTransfer(grade: ColorFineGrade, lutTable?: PictureLut3d): {
  readonly rgbTransfer: RgbTransfer;
  readonly baseLumaOffsets?: readonly number[];
  readonly staticCurves: Partial<Record<PictureRgbCurveName, readonly number[]>>;
} {
  const {
    exposure = 0, contrast = 0, highlights = 0, shadows = 0, whites = 0, blacks = 0, rolloff = 0,
    temperature = 0, tint = 0, saturation = 0, vibrance = 0,
    sharpen = 0, grain = 0, fade = 0, clarity = 0, vignette = 0,
  } = grade;
  const linear = computeLinearRgbTransfer({ exposure, contrast, temperature, tint, saturation, rolloff });

  const rows: Partial<Record<PictureRgbCurveName, readonly number[]>> = {};
  const staticCurves: Partial<Record<PictureRgbCurveName, readonly number[]>> = {};
  const sampleRow = (
    target: Partial<Record<PictureRgbCurveName, readonly number[]>>,
    name: PictureRgbCurveName,
    sample: (x: number) => number,
  ) => {
    const row = Array.from({ length: pictureRgbCurveSamples }, (_, i) => Math.fround(sample(i / (pictureRgbCurveSamples - 1))));
    if (row.some(value => value !== 0)) target[name] = row;
  };
  const curve = (name: ColorFineCurveName) => {
    const points = grade.curves?.[name];
    const kind = colorFineCurves[name].kind;
    if (points === undefined || points.every(point => point.y === (kind === "mapping" ? point.x : 0))) return;
    return evaluateShapePreservingCurve(points, kind === "hue");
  };

  const toneRow = sampleToneCurveRow(highlights, shadows, whites, blacks);
  if (toneRow !== undefined) rows.tone = toneRow;

  let baseLumaOffsets: readonly number[] | undefined;
  for (const name of Object.keys(mappedRows) as (keyof typeof mappedRows)[]) {
    const sample = curve(name);
    if (name === "luma") {
      if (sample !== undefined) {
        const raw = Array.from({ length: pictureRgbCurveSamples }, (_, i) => {
          const x = i / (pictureRgbCurveSamples - 1);
          return Math.fround(sample(x) - x);
        });
        if (raw.some(value => value !== 0)) baseLumaOffsets = raw;
      }
      const lumaRow = sampleFadeLumaRow(fade, baseLumaOffsets);
      if (lumaRow !== undefined) rows.luma = lumaRow;
    } else if (sample !== undefined) {
      const targetRow = mappedRows[name];
      sampleRow(staticCurves, targetRow, x => sample(x) - x);
      const sampled = staticCurves[targetRow];
      if (sampled !== undefined) rows[targetRow] = sampled;
    }
  }

  const amount = grade.wheels?.amount ?? 1;
  if (grade.wheels !== undefined && amount > 0) {
    const component = (wheel: ColorFineWheelName, axis: "lightness" | "a" | "b") => grade.wheels?.[wheel]?.[axis] ?? 0;
    for (const [axis, row] of [["lightness", "wheelL"], ["a", "wheelA"], ["b", "wheelB"]] as const) {
      const wheelRow = sampleWheelCurveRow(
        amount,
        component("global", axis),
        component("shadows", axis),
        component("midtones", axis),
        component("highlights", axis),
      );
      if (wheelRow !== undefined) rows[row] = wheelRow;
    }
  }

  const hue = curve("hueToHue"), hueLightness = curve("hueToLightness");
  if (hue !== undefined) {
    sampleRow(staticCurves, "hue", h => hue(h) / 360);
    if (staticCurves.hue !== undefined) rows.hue = staticCurves.hue;
  }
  if (hueLightness !== undefined) {
    sampleRow(staticCurves, "hueLightness", hueLightness);
    if (staticCurves.hueLightness !== undefined) rows.hueLightness = staticCurves.hueLightness;
  }
  for (const name of Object.keys(selectiveRows) as (keyof typeof selectiveRows)[]) {
    const sample = curve(name);
    if (sample !== undefined) {
      const targetRow = selectiveRows[name];
      sampleRow(staticCurves, targetRow, sample);
      const sampled = staticCurves[targetRow];
      if (sampled !== undefined) rows[targetRow] = sampled;
    }
  }

  const ranges = (grade.hsl ?? []).flatMap(({ color, range, radius, hue = 0, saturation = 0, lightness = 0 }) =>
    hue || saturation || lightness ? [{ color, range: { kind: range, radius }, adjustment: [hue / 360, saturation, lightness] as const }] : []);
  return {
    rgbTransfer: {
      ...(linear === undefined ? {} : { linear }),
      ...(Object.keys(rows).length === 0 && vibrance === 0 && ranges.length === 0 ? {} : { correction: {
        curves: rows, ...(vibrance === 0 ? {} : { vibrance }),
        ...(ranges.length === 0 ? {} : { ranges }),
      } }),
      ...(lutTable === undefined ? {} : { lut: { table: lutTable, amount: grade.lut?.amount ?? 1 } }),
      ...(sharpen || clarity || vignette || grain ? { detail: {
        sharpen, clarity, vignette, ...(grain === 0 ? {} : { grain }),
      } } : {}),
    },
    ...(baseLumaOffsets === undefined ? {} : { baseLumaOffsets }),
    staticCurves,
  };
}

export function renderColorFine(
  parameters: unknown,
  duration: ExactTemporalValue,
  animations?: NleAnimationMap,
  resources?: NleProcessRenderContext["resources"],
  compiledAnimations?: Readonly<Record<string, CompiledNleAnimatedTrack>>,
): RgbTransferEffect {
  assertColorFineParameters(parameters);
  const grade: ColorFineGrade = parameters.grade ?? {};
  const lutAsset = resources?.assets?.["grade.lut"];
  if (lutAsset !== undefined && lutAsset.kind !== "lut") {
    throw new Error(`Color Fine asset-input "grade.lut" (${lutAsset.reference.path}) requires a .cube LUT asset, got ${lutAsset.kind}.`);
  }
  const lutTable = lutAsset === undefined ? undefined : resources!.resolveLutAsset(lutAsset.reference.path);
  assertColorFineAnimations(animations, lutTable !== undefined);
  const closed = closeTransfer(grade, lutTable);
  const { rgbTransfer } = closed;
  const animatedParams: Record<string, PictureAnimatedTrack> = {};
  const stripGradePrefix = (key: string) => key.startsWith("grade.") ? key.slice("grade.".length) : key;
  if (compiledAnimations !== undefined) {
    for (const [key, track] of Object.entries(compiledAnimations)) {
      if (track !== undefined) animatedParams[stripGradePrefix(key)] = track;
    }
  } else {
    for (const [key, track] of Object.entries(animations ?? {})) {
      if (track !== undefined) animatedParams[stripGradePrefix(key)] = compileNleAnimatedTrack(track, duration);
    }
  }
  if (Object.keys(animatedParams).length === 0) return { rgbTransfer };
  const controls = [...new Set(["time", ...Object.values(animatedParams).map(track => track.control ?? "time")])];
  const wheelAnim = Boolean(
    animatedParams["wheels.amount"]
    || Object.keys(animatedParams).some(key => key.startsWith("wheels.")),
  );
  const correctionAnim = Boolean(
    animatedParams.highlights || animatedParams.shadows || animatedParams.whites
    || animatedParams.blacks || animatedParams.fade || animatedParams.vibrance || wheelAnim,
  );
  const wheelBase = (w: ColorFineWheelName, axis: "a" | "b" | "lightness") => grade.wheels?.[w]?.[axis] ?? 0;
  const animatedStages = {
    linear: Boolean(animatedParams.exposure || animatedParams.contrast || animatedParams.rolloff || animatedParams.temperature || animatedParams.tint || animatedParams.saturation),
    correction: correctionAnim,
    detail: Boolean(animatedParams.sharpen || animatedParams.clarity || animatedParams.vignette || animatedParams.grain),
    lutAmount: Boolean(animatedParams["lut.amount"]),
  };
  return {
    rgbTransfer,
    controls,
    builtinEvaluator: "rgb-transfer-params",
    animatedStages,
    animatedParams,
    data: {
      base: {
        exposure: grade.exposure ?? 0, contrast: grade.contrast ?? 0,
        highlights: grade.highlights ?? 0, shadows: grade.shadows ?? 0,
        whites: grade.whites ?? 0, blacks: grade.blacks ?? 0,
        rolloff: grade.rolloff ?? 0,
        temperature: grade.temperature ?? 0, tint: grade.tint ?? 0,
        saturation: grade.saturation ?? 0, vibrance: grade.vibrance ?? 0,
        sharpen: grade.sharpen ?? 0, clarity: grade.clarity ?? 0,
        vignette: grade.vignette ?? 0, grain: grade.grain ?? 0,
        fade: grade.fade ?? 0,
        "lut.amount": lutTable === undefined ? 0 : (grade.lut?.amount ?? 1),
        "wheels.amount": grade.wheels?.amount ?? 1,
        "wheels.shadows.a": wheelBase("shadows", "a"),
        "wheels.shadows.b": wheelBase("shadows", "b"),
        "wheels.shadows.lightness": wheelBase("shadows", "lightness"),
        "wheels.midtones.a": wheelBase("midtones", "a"),
        "wheels.midtones.b": wheelBase("midtones", "b"),
        "wheels.midtones.lightness": wheelBase("midtones", "lightness"),
        "wheels.highlights.a": wheelBase("highlights", "a"),
        "wheels.highlights.b": wheelBase("highlights", "b"),
        "wheels.highlights.lightness": wheelBase("highlights", "lightness"),
        "wheels.global.a": wheelBase("global", "a"),
        "wheels.global.b": wheelBase("global", "b"),
        "wheels.global.lightness": wheelBase("global", "lightness"),
      },
      animated: animatedStages,
      ...(correctionAnim ? {
        staticCorrection: {
          ...(Object.keys(closed.staticCurves).length > 0 ? { curves: closed.staticCurves } : {}),
          ...(closed.baseLumaOffsets === undefined ? {} : { baseLumaOffsets: closed.baseLumaOffsets }),
          ...(rgbTransfer.correction?.ranges !== undefined ? { ranges: rgbTransfer.correction.ranges } : {}),
        },
      } : {}),
    },
  };
}
