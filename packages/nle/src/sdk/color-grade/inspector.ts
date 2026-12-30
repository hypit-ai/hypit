import type { NleAssetReference, NleParameterGroup } from "../../index.js";
import type {
  NleInspectorFieldDraft,
  NleInspectorFormDraft,
  NleInspectorSlider,
  NleInspectorSubSectionDraft,
} from "../../surface/index.js";
import {
  assertColorFineGrade,
  assertColorFineParameters,
  colorFineCurveMaxPoints,
  colorFineCurveMinimumSpacing,
  colorFineCurves,
  colorFineHslValues,
  colorFineNumbers,
  colorFineWheels,
  colorFineWheelValues,
  neutralColorFineCurve,
  neutralColorFineGrade,
  type ColorFineCurveName,
  type ColorFineCurvePoint,
  type ColorFineGrade,
  type ColorFineNumber,
  type ColorFineParameters,
  type ColorFineWheelName,
} from "./parameters.js";

type Text = (key: string, fallback: string) => string;

const areaFields = {
  light: ["exposure", "contrast", "highlights", "shadows", "whites", "blacks", "rolloff"],
  color: ["temperature", "tint", "saturation", "vibrance"],
  detail: ["sharpen", "clarity", "vignette", "grain", "fade"],
} as const satisfies Readonly<Record<string, readonly ColorFineNumber[]>>;

const fieldFallbacks: Readonly<Record<ColorFineNumber, string>> = {
  exposure: "Exposure", contrast: "Contrast", highlights: "Highlights", shadows: "Shadows", whites: "Whites", blacks: "Blacks", rolloff: "Highlight rolloff",
  temperature: "Temperature", tint: "Tint", saturation: "Saturation", vibrance: "Vibrance",
  sharpen: "Sharpen", grain: "Grain", fade: "Fade", clarity: "Clarity", vignette: "Vignette",
};
const hslFallbacks = { hue: "Hue shift", saturation: "Saturation", lightness: "Lightness" } as const;
const wheelFallbacks: Readonly<Record<ColorFineWheelName, string>> = {
  global: "Global", shadows: "Shadows", midtones: "Midtones", highlights: "Highlights",
};
const curveFallbacks: Readonly<Record<ColorFineCurveName, string>> = {
  luma: "Luma", red: "Red", green: "Green", blue: "Blue",
  hueToHue: "Hue vs hue", hueToSaturation: "Hue vs saturation", hueToLightness: "Hue vs lightness",
  lightnessToSaturation: "Lightness vs saturation", saturationToSaturation: "Saturation vs saturation", saturationToLightness: "Saturation vs lightness",
};

const colorRails: Readonly<Partial<Record<ColorFineNumber, NleInspectorSlider["rail"]>>> = {
  temperature: "temperature", tint: "tint", saturation: "saturation", vibrance: "vibrance",
};
const steps: Readonly<Partial<Record<ColorFineNumber, number>>> = { exposure: 0.05 };
const toneCurveNames = ["luma", "red", "green", "blue"] as const satisfies readonly ColorFineCurveName[];
const selectionCurveNames = [
  "hueToSaturation", "hueToHue", "hueToLightness", "lightnessToSaturation", "saturationToSaturation", "saturationToLightness",
] as const satisfies readonly ColorFineCurveName[];

function withNumber<T extends object>(value: T, key: string, next: unknown): T {
  const { [key]: _previous, ...rest } = value as Record<string, unknown>;
  return (next === 0 ? rest : { ...rest, [key]: next }) as T;
}

export function editColorFine(operation: unknown, current: Readonly<Record<string, unknown>>): ColorFineParameters {
  assertColorFineParameters(current);
  const grade: ColorFineGrade = current.grade ?? {};
  if (typeof operation !== "object" || operation === null) throw new Error("Color Fine edit is invalid.");
  const edit = operation as Readonly<Record<string, unknown>>;
  const checked = (value: ColorFineGrade): ColorFineParameters => {
    assertColorFineGrade(value);
    return { grade: value };
  };
  if (typeof edit.field === "string" && edit.group === undefined && Object.hasOwn(colorFineNumbers, edit.field)) {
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
      if (typeof edit.field === "string" && Object.hasOwn(colorFineHslValues, edit.field)) {
        return checked({ ...grade, hsl: ranges.map(range => range.id === edit.row ? withNumber(range, edit.field as string, edit.value) : range) });
      }
    }
    throw new Error("Color Fine HSL edit is invalid.");
  }
  if (edit.group === "wheels") {
    const wheels = { ...grade.wheels };
    if (edit.kind === "amount") {
      const { amount: _previous, ...rest } = wheels;
      const next = edit.value === 1 ? rest : { ...rest, amount: edit.value as number };
      const { wheels: _wheels, ...base } = grade;
      return checked(Object.keys(next).length === 0 ? base : { ...grade, wheels: next });
    }
    if (typeof edit.wheel === "string" && colorFineWheels.some(wheel => wheel === edit.wheel)) {
      const name = edit.wheel as ColorFineWheelName;
      if (edit.kind === "reset") delete wheels[name];
      else if (edit.kind === "offset") wheels[name] = withNumber(withNumber({ ...wheels[name] }, "a", edit.a), "b", edit.b);
      else if (edit.kind === "lightness") wheels[name] = withNumber({ ...wheels[name] }, "lightness", edit.value);
      else throw new Error("Color Fine color wheel edit is invalid.");
      if (wheels[name] !== undefined && Object.keys(wheels[name]!).length === 0) delete wheels[name];
      const { wheels: _previous, ...rest } = grade;
      return checked(Object.keys(wheels).length === 0 ? rest : { ...grade, wheels });
    }
    throw new Error("Color Fine color wheel edit is invalid.");
  }
  if (edit.group === "curves" && typeof edit.row === "string" && Object.hasOwn(colorFineCurves, edit.row)) {
    const name = edit.row as ColorFineCurveName;
    const curves = { ...grade.curves };
    if (edit.action === "reset") {
      delete curves[name];
      const { curves: _previous, ...rest } = grade;
      return checked(Object.keys(curves).length === 0 ? rest : { ...grade, curves });
    }
    const points: ColorFineCurvePoint[] = [...(curves[name] ?? neutralColorFineCurve(name))];
    const index = points.findIndex(point => point.id === edit.point);
    if (edit.action === "insert" && points.length < colorFineCurveMaxPoints && typeof edit.point === "string"
      && typeof edit.x === "number" && typeof edit.y === "number") {
      const x = edit.x;
      const right = points.findIndex(point => point.x > x);
      if (right <= 0) throw new Error("Color Fine curve insertion must lie between points.");
      points.splice(right, 0, { id: edit.point, x, y: edit.y });
    } else if (edit.action === "move" && index >= 0 && typeof edit.x === "number" && typeof edit.y === "number") {
      points[index] = { ...points[index]!, x: edit.x, y: edit.y };
      if (colorFineCurves[name].kind === "hue" && (index === 0 || index === points.length - 1)) {
        const opposite = index === 0 ? points.length - 1 : 0;
        points[opposite] = { ...points[opposite]!, y: edit.y };
      }
    } else if (edit.action === "remove" && index > 0 && index < points.length - 1) {
      points.splice(index, 1);
    } else {
      throw new Error("Color Fine curve edit is invalid.");
    }
    return checked({ ...grade, curves: { ...curves, [name]: points } });
  }
  if (edit.group === "lut" && edit.field === "amount") {
    const amount = edit.value as number;
    const { lut: _previous, ...rest } = grade;
    return checked(amount === 1 ? rest : { ...rest, lut: { amount } });
  }
  throw new Error("Color Fine edit is invalid.");
}

function numberField(
  id: string, label: string, range: { readonly minimum: number; readonly maximum: number },
  value: number, step: number, operation: (value: number) => unknown, rail?: NleInspectorSlider["rail"], unit?: string,
): NleInspectorFieldDraft {
  return {
    id, label, control: "number", value, minimum: range.minimum, maximum: range.maximum, step,
    ...(unit === undefined ? {} : { unit }),
    slider: { origin: 0, ...(rail === undefined ? {} : { rail }) },
    operation: next => operation(Number(next)),
  };
}

function numbers(grade: ColorFineGrade, fields: readonly ColorFineNumber[], text: Text): NleInspectorFormDraft {
  return { fields: fields.map(field => numberField(`grade.${field}`, text(`grade.${field}`, fieldFallbacks[field]), colorFineNumbers[field], grade[field] ?? 0,
    steps[field] ?? 0.01, value => ({ field, value }), colorRails[field])) };
}

function curvePlot(grade: ColorFineGrade, names: readonly ColorFineCurveName[], text: Text, display?: "stacked"): NleInspectorFormDraft {
  return { fields: [], curvePlot: {
    ...(display === undefined ? {} : { display }),
    minimumSpacing: colorFineCurveMinimumSpacing,
    maximumPoints: colorFineCurveMaxPoints,
    curves: names.map(name => {
      const definition = colorFineCurves[name];
      const initial = neutralColorFineCurve(name);
      return {
        id: name, label: text(`grade.curve.${name}`, curveFallbacks[name]), input: definition.input,
        points: grade.curves?.[name] ?? initial, initialPoints: initial,
        ...(definition.kind === "mapping" ? {} : { offset: { maximum: definition.maximum, ...(name === "hueToHue" ? { unit: "°" } : {}) } }),
      };
    }),
    operation: (row, { kind, ...change }) => ({ group: "curves", row, action: kind, ...change }),
  } };
}

export const colorFineParameterGroup: NleParameterGroup = { id: "grade" };

export function projectColorFine(
  parameters: Readonly<Record<string, unknown>>,
  assets: Readonly<Record<string, NleAssetReference>> | undefined,
  text: Text,
): readonly NleInspectorSubSectionDraft[] {
  assertColorFineParameters(parameters);
  const rawGrade: ColorFineGrade = parameters.grade ?? {};
  const grade: ColorFineGrade = rawGrade.hsl === undefined ? { ...neutralColorFineGrade(), ...rawGrade } : rawGrade;
  const lutPath = assets?.["grade.lut"]?.path ?? "";
  const lutFields: NleInspectorFieldDraft[] = [{
    id: "grade.lut",
    label: text("grade.lut.path", "LUT"),
    control: "asset-input",
    assetSlot: "grade.lut",
    assetKinds: ["lut"],
    value: lutPath,
  }];
  if (lutPath !== "") lutFields.push({
    id: "grade.lut.amount", label: text("grade.lut.amount", "Amount"), control: "number", value: (grade.lut?.amount ?? 1) * 100,
    minimum: 0, maximum: 100, step: 1, unit: "%", slider: { origin: 0 },
    operation: value => ({ group: "lut", field: "amount", value: Number(value) / 100 }),
  });
  const wheelValues = colorFineWheelValues;
  return [
    {
      id: "preset",
      fields: [{
        id: "grade-source",
        label: text("grade.preset", "Preset"),
        control: "managed-parameter",
        value: "",
        parameterGroup: colorFineParameterGroup,
      }],
    },
    { id: "light", label: text("area.light", "Light"), ...numbers(grade, areaFields.light, text) },
    { id: "color", label: text("area.color", "Color"), ...numbers(grade, areaFields.color, text) },
    { id: "detail", label: text("area.detail", "Detail & texture"), ...numbers(grade, areaFields.detail, text) },
    { id: "lut", label: text("area.lut", "LUT"), collapsed: true, fields: lutFields },
    {
      id: "hsl", label: text("area.hsl", "HSL"), collapsed: true, fields: [],
      collections: [{
        id: "ranges", label: text("grade.hsl.ranges", "Color ranges"), display: "swatches",
        sample: {
          id: "hsl-add", label: text("grade.hsl.add", "Pick a color to add a range"), control: "color", value: "#808080",
          operation: value => ({ group: "hsl", action: "add", value }),
        },
        rows: (grade.hsl ?? []).map(range => ({
          id: range.id, label: range.color, swatch: range.color,
          fields: (Object.keys(colorFineHslValues) as (keyof typeof colorFineHslValues)[]).map(field => numberField(
            `${range.id}:${field}`, text(`grade.hsl.${field}`, hslFallbacks[field]), colorFineHslValues[field], range[field] ?? 0,
            field === "hue" ? 1 : field === "lightness" ? 0.005 : 0.01,
            value => ({ group: "hsl", row: range.id, field, value }),
            { color: range.color, channel: field === "saturation" ? "chroma" : field }, field === "hue" ? "°" : undefined,
          )),
          ...(range.hue || range.saturation || range.lightness ? { modified: true } : {}),
          actions: [{ id: "remove", label: text("grade.hsl.remove", "Remove range"), icon: "trash",
            operation: () => ({ group: "hsl", row: range.id, action: "remove" }) }],
        })),
      }],
    },
    { id: "curves", label: text("area.curves", "Luma & RGB curves"), collapsed: true, ...curvePlot(grade, toneCurveNames, text) },
    { id: "selective-curves", label: text("area.selective-curves", "Selective curves"), collapsed: true, ...curvePlot(grade, selectionCurveNames, text, "stacked") },
    {
      id: "wheels", label: text("area.wheels", "Color wheels"), collapsed: true, fields: [],
      colorWheels: {
        amount: grade.wheels?.amount ?? 1,
        offsetMaximum: wheelValues.a.maximum, offsetStep: 0.001,
        lightnessMaximum: wheelValues.lightness.maximum, lightnessStep: 0.005,
        wheels: colorFineWheels.map(id => {
          const { a = 0, b = 0, lightness = 0 } = grade.wheels?.[id] ?? {};
          return { id, label: text(`grade.wheel.${id}`, wheelFallbacks[id]), a, b, lightness };
        }),
        operation: edit => ({ group: "wheels", ...edit }),
      },
    },
  ];
}
