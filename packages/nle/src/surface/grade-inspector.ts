import {
  assertNleGrade, neutralNleGradeCurve, nleGradeCurveMaxPoints, nleGradeCurveMinimumSpacing, nleGradeCurves,
  nleGradeHslValues, nleGradeNumbers, nleGradeWheels, nleGradeWheelValues,
  type NleGrade, type NleGradeCurveName, type NleGradeCurvePoint, type NleGradeNumber, type NleGradeWheelName,
} from "../grade.js";
import type {
  NleAdjustmentInspectorDraft, NleInspectorFieldDraft, NleInspectorFormDraft, NleInspectorSlider,
} from "./projection-types.js";

export const nleGradeMessages = {
  "zh-CN": {
    "grade.title": "调节",
    "grade.exposure": "曝光", "grade.contrast": "对比度", "grade.highlights": "高光", "grade.shadows": "阴影",
    "grade.whites": "白位", "grade.blacks": "黑位", "grade.temperature": "色温", "grade.tint": "色调",
    "grade.saturation": "饱和度", "grade.vibrance": "自然饱和度", "grade.sharpen": "锐化", "grade.grain": "颗粒",
    "grade.fade": "褪色", "grade.clarity": "清晰度", "grade.vignette": "暗角",
    "grade.hsl.hue": "色相偏移", "grade.hsl.saturation": "饱和度", "grade.hsl.lightness": "明度",
    "grade.hsl.ranges": "色域", "grade.hsl.add": "取色并添加色域", "grade.hsl.remove": "删除色域",
    "grade.wheel.global": "全局", "grade.wheel.shadows": "阴影", "grade.wheel.midtones": "中间调", "grade.wheel.highlights": "高光",
    "grade.curve.luma": "明度", "grade.curve.red": "红", "grade.curve.green": "绿", "grade.curve.blue": "蓝",
    "grade.curve.hueToHue": "色相 → 色相", "grade.curve.hueToSaturation": "色相 → 饱和度",
    "grade.curve.hueToLightness": "色相 → 明度", "grade.curve.lightnessToSaturation": "明度 → 饱和度",
    "grade.curve.saturationToSaturation": "饱和度 → 饱和度", "grade.curve.saturationToLightness": "饱和度 → 明度",
    "grade.lut.path": "路径", "grade.lut.amount": "强度",
  },
  en: {
    "grade.title": "Adjustment",
    "grade.exposure": "Exposure", "grade.contrast": "Contrast", "grade.highlights": "Highlights", "grade.shadows": "Shadows",
    "grade.whites": "Whites", "grade.blacks": "Blacks", "grade.temperature": "Temperature", "grade.tint": "Tint",
    "grade.saturation": "Saturation", "grade.vibrance": "Vibrance", "grade.sharpen": "Sharpen", "grade.grain": "Grain",
    "grade.fade": "Fade", "grade.clarity": "Clarity", "grade.vignette": "Vignette",
    "grade.hsl.hue": "Hue shift", "grade.hsl.saturation": "Saturation", "grade.hsl.lightness": "Lightness",
    "grade.hsl.ranges": "Color ranges", "grade.hsl.add": "Pick a color to add a range", "grade.hsl.remove": "Remove range",
    "grade.wheel.global": "Global", "grade.wheel.shadows": "Shadows", "grade.wheel.midtones": "Midtones", "grade.wheel.highlights": "Highlights",
    "grade.curve.luma": "Luma", "grade.curve.red": "Red", "grade.curve.green": "Green", "grade.curve.blue": "Blue",
    "grade.curve.hueToHue": "Hue vs hue", "grade.curve.hueToSaturation": "Hue vs saturation",
    "grade.curve.hueToLightness": "Hue vs lightness", "grade.curve.lightnessToSaturation": "Lightness vs saturation",
    "grade.curve.saturationToSaturation": "Saturation vs saturation", "grade.curve.saturationToLightness": "Saturation vs lightness",
    "grade.lut.path": "Path", "grade.lut.amount": "Amount",
  },
} as const;
export type NleGradeMessage = keyof typeof nleGradeMessages["zh-CN"];
type Text = (key: NleGradeMessage) => string;

const areaFields = {
  light: ["exposure", "contrast", "highlights", "shadows", "whites", "blacks"],
  color: ["temperature", "tint", "saturation", "vibrance"],
  detail: ["sharpen", "clarity", "vignette", "grain", "fade"],
} as const satisfies Readonly<Record<string, readonly NleGradeNumber[]>>;
const colorRails: Readonly<Partial<Record<NleGradeNumber, NleInspectorSlider["rail"]>>> = {
  temperature: "temperature", tint: "tint", saturation: "saturation", vibrance: "vibrance",
};
const steps: Readonly<Partial<Record<NleGradeNumber, number>>> = { exposure: 0.05 };
const toneCurveNames = ["luma", "red", "green", "blue"] as const satisfies readonly NleGradeCurveName[];
const selectionCurveNames = [
  "hueToSaturation", "hueToHue", "hueToLightness", "lightnessToSaturation", "saturationToSaturation", "saturationToLightness",
] as const satisfies readonly NleGradeCurveName[];

/** Operations carried by grade Inspector controls. */
export type NleGradeEdit =
  | { readonly field: NleGradeNumber; readonly value: unknown }
  | { readonly group: "hsl"; readonly action: "add"; readonly value: unknown }
  | { readonly group: "hsl"; readonly row: string; readonly action: "remove" }
  | { readonly group: "hsl"; readonly row: string; readonly field: keyof typeof nleGradeHslValues; readonly value: unknown }
  | { readonly group: "wheels"; readonly kind: "amount"; readonly value: unknown }
  | { readonly group: "wheels"; readonly kind: "reset"; readonly wheel: string }
  | { readonly group: "wheels"; readonly kind: "offset"; readonly wheel: string; readonly a: unknown; readonly b: unknown }
  | { readonly group: "wheels"; readonly kind: "lightness"; readonly wheel: string; readonly value: unknown }
  | { readonly group: "curves"; readonly row: string; readonly action: string; readonly point?: unknown; readonly x?: unknown; readonly y?: unknown }
  | { readonly group: "lut"; readonly field: "path" | "amount"; readonly value: unknown };

/** Absent values mean no change, so an edit back to zero removes the value. */
function withNumber<T extends object>(value: T, key: string, next: unknown): T {
  const { [key]: _previous, ...rest } = value as Record<string, unknown>;
  return (next === 0 ? rest : { ...rest, [key]: next }) as T;
}

export function editNleGrade(grade: NleGrade, operation: unknown): NleGrade {
  if (typeof operation !== "object" || operation === null) throw new Error("NLE grade edit is invalid.");
  const edit = operation as Readonly<Record<string, unknown>>;
  const checked = (value: NleGrade) => {
    assertNleGrade(value);
    return value;
  };
  if (typeof edit.field === "string" && edit.group === undefined && Object.hasOwn(nleGradeNumbers, edit.field)) {
    return checked(withNumber(grade, edit.field, edit.value));
  }
  if (edit.group === "hsl") {
    const ranges = grade.hsl ?? [];
    if (edit.action === "add" && typeof edit.value === "string") {
      return checked({ ...grade, hsl: [...ranges, {
        id: crypto.randomUUID(), color: edit.value.toUpperCase(), range: "color", radius: 0.14,
      }] });
    }
    if (ranges.some(range => range.id === edit.row)) {
      if (edit.action === "remove") return checked({ ...grade, hsl: ranges.filter(range => range.id !== edit.row) });
      if (typeof edit.field === "string" && Object.hasOwn(nleGradeHslValues, edit.field)) {
        return checked({ ...grade, hsl: ranges.map(range => range.id === edit.row ? withNumber(range, edit.field as string, edit.value) : range) });
      }
    }
    throw new Error("NLE grade HSL edit is invalid.");
  }
  if (edit.group === "wheels") {
    const wheels = { ...grade.wheels };
    if (edit.kind === "amount") {
      // Full strength is the default.
      const { amount: _previous, ...rest } = wheels;
      const next = edit.value === 1 ? rest : { ...rest, amount: edit.value as number };
      const { wheels: _wheels, ...base } = grade;
      return checked(Object.keys(next).length === 0 ? base : { ...grade, wheels: next });
    }
    if (typeof edit.wheel === "string" && nleGradeWheels.some(wheel => wheel === edit.wheel)) {
      const name = edit.wheel as NleGradeWheelName;
      if (edit.kind === "reset") delete wheels[name];
      else if (edit.kind === "offset") wheels[name] = withNumber(withNumber({ ...wheels[name] }, "a", edit.a), "b", edit.b);
      else if (edit.kind === "lightness") wheels[name] = withNumber({ ...wheels[name] }, "lightness", edit.value);
      else throw new Error("NLE grade color wheel edit is invalid.");
      if (wheels[name] !== undefined && Object.keys(wheels[name]!).length === 0) delete wheels[name];
      const { wheels: _previous, ...rest } = grade;
      return checked(Object.keys(wheels).length === 0 ? rest : { ...grade, wheels });
    }
    throw new Error("NLE grade color wheel edit is invalid.");
  }
  if (edit.group === "curves" && typeof edit.row === "string" && Object.hasOwn(nleGradeCurves, edit.row)) {
    const name = edit.row as NleGradeCurveName;
    const curves = { ...grade.curves };
    if (edit.action === "reset") {
      delete curves[name];
      const { curves: _previous, ...rest } = grade;
      return checked(Object.keys(curves).length === 0 ? rest : { ...grade, curves });
    }
    const points: NleGradeCurvePoint[] = [...(curves[name] ?? neutralNleGradeCurve(name))];
    const index = points.findIndex(point => point.id === edit.point);
    if (edit.action === "insert" && points.length < nleGradeCurveMaxPoints && typeof edit.point === "string"
      && typeof edit.x === "number" && typeof edit.y === "number") {
      const x = edit.x;
      const right = points.findIndex(point => point.x > x);
      if (right <= 0) throw new Error("NLE grade curve insertion must lie between points.");
      points.splice(right, 0, { id: edit.point, x, y: edit.y });
    } else if (edit.action === "move" && index >= 0 && typeof edit.x === "number" && typeof edit.y === "number") {
      points[index] = { ...points[index]!, x: edit.x, y: edit.y };
      if (nleGradeCurves[name].kind === "hue" && (index === 0 || index === points.length - 1)) {
        const opposite = index === 0 ? points.length - 1 : 0;
        points[opposite] = { ...points[opposite]!, y: edit.y };
      }
    } else if (edit.action === "remove" && index > 0 && index < points.length - 1) {
      points.splice(index, 1);
    } else {
      throw new Error("NLE grade curve edit is invalid.");
    }
    return checked({ ...grade, curves: { ...curves, [name]: points } });
  }
  if (edit.group === "lut" && edit.field === "path" && typeof edit.value === "string") {
    const { lut, ...rest } = grade;
    const path = edit.value.trim();
    if (path === "") {
      const { lutAmount: _animated, ...animations } = rest.animations ?? {};
      const { animations: _previous, ...base } = rest;
      return checked(Object.keys(animations).length === 0 ? base : { ...base, animations });
    }
    return checked({ ...rest, lut: { path, amount: lut?.amount ?? 1 } });
  }
  if (edit.group === "lut" && edit.field === "amount" && grade.lut !== undefined) {
    return checked({ ...grade, lut: { ...grade.lut, amount: edit.value as number } });
  }
  throw new Error("NLE grade edit is invalid.");
}

function numberField(
  id: string, label: string, range: { readonly minimum: number; readonly maximum: number },
  value: number, step: number, operation: (value: number) => NleGradeEdit, rail?: NleInspectorSlider["rail"], unit?: string,
): NleInspectorFieldDraft {
  return {
    id, label, control: "number", value, minimum: range.minimum, maximum: range.maximum, step,
    ...(unit === undefined ? {} : { unit }),
    slider: { origin: 0, ...(rail === undefined ? {} : { rail }) },
    operation: next => operation(Number(next)),
  };
}

function numbers(grade: NleGrade, fields: readonly NleGradeNumber[], t: Text): NleInspectorFormDraft {
  return { fields: fields.map(field => numberField(field, t(`grade.${field}`), nleGradeNumbers[field], grade[field] ?? 0,
    steps[field] ?? 0.01, value => ({ field, value }), colorRails[field])) };
}

function curvePlot(grade: NleGrade, names: readonly NleGradeCurveName[], t: Text, display?: "stacked"): NleInspectorFormDraft {
  return { fields: [], curvePlot: {
    ...(display === undefined ? {} : { display }),
    minimumSpacing: nleGradeCurveMinimumSpacing,
    maximumPoints: nleGradeCurveMaxPoints,
    curves: names.map(name => {
      const definition = nleGradeCurves[name];
      const initial = neutralNleGradeCurve(name);
      return {
        id: name, label: t(`grade.curve.${name}`), input: definition.input, points: grade.curves?.[name] ?? initial, initialPoints: initial,
        ...(definition.kind === "mapping" ? {} : { offset: { maximum: definition.maximum, ...(name === "hueToHue" ? { unit: "°" } : {}) } }),
      };
    }),
    operation: (row, { kind, ...change }) => ({ group: "curves", row, action: kind, ...change }),
  } };
}

/** Inspector forms of one grade, one per editing area. */
export function projectNleGrade(grade: NleGrade, t: Text): NleAdjustmentInspectorDraft {
  const lutFields: NleInspectorFieldDraft[] = [{
    id: "path", label: t("grade.lut.path"), control: "text", value: grade.lut?.path ?? "",
    operation: value => ({ group: "lut", field: "path", value }),
  }];
  if (grade.lut !== undefined) lutFields.push({
    id: "amount", label: t("grade.lut.amount"), control: "number", value: grade.lut.amount * 100,
    minimum: 0, maximum: 100, step: 1, unit: "%", slider: { origin: 0 },
    operation: value => ({ group: "lut", field: "amount", value: Number(value) / 100 }),
  });
  const wheelValues = nleGradeWheelValues;
  return {
    color: numbers(grade, areaFields.color, t),
    light: numbers(grade, areaFields.light, t),
    detail: numbers(grade, areaFields.detail, t),
    lut: { fields: lutFields },
    hsl: { fields: [], collections: [{
      id: "ranges", label: t("grade.hsl.ranges"), display: "swatches",
      sample: {
        id: "hsl-add", label: t("grade.hsl.add"), control: "color", value: "#808080",
        operation: value => ({ group: "hsl", action: "add", value }),
      },
      rows: (grade.hsl ?? []).map(range => ({
        id: range.id, label: range.color, swatch: range.color,
        fields: (Object.keys(nleGradeHslValues) as (keyof typeof nleGradeHslValues)[]).map(field => numberField(
          `${range.id}:${field}`, t(`grade.hsl.${field}`), nleGradeHslValues[field], range[field] ?? 0,
          field === "hue" ? 1 : field === "lightness" ? 0.005 : 0.01,
          value => ({ group: "hsl", row: range.id, field, value }),
          { color: range.color, channel: field === "saturation" ? "chroma" : field }, field === "hue" ? "°" : undefined,
        )),
        ...(range.hue || range.saturation || range.lightness ? { modified: true } : {}),
        actions: [{ id: "remove", label: t("grade.hsl.remove"), icon: "trash", operation: () => ({ group: "hsl", row: range.id, action: "remove" }) }],
      })),
    }] },
    curves: curvePlot(grade, toneCurveNames, t),
    "selective-curves": curvePlot(grade, selectionCurveNames, t, "stacked"),
    wheels: { fields: [], colorWheels: {
      amount: grade.wheels?.amount ?? 1,
      offsetMaximum: wheelValues.a.maximum, offsetStep: 0.001,
      lightnessMaximum: wheelValues.lightness.maximum, lightnessStep: 0.005,
      wheels: nleGradeWheels.map(id => {
        const { a = 0, b = 0, lightness = 0 } = grade.wheels?.[id] ?? {};
        return { id, label: t(`grade.wheel.${id}`), a, b, lightness };
      }),
      operation: edit => ({ group: "wheels", ...edit }),
    } },
  };
}
