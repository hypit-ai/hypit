import { assertNleAnimatedTrack, type NleAnimatedTrack } from "@hypit/nle";
import { assertProjectRelativePath } from "@hypit/project";

export const gradeOperator = { package: "@hypit/picture-adjustments", symbol: "grade" } as const;

type NumericControl = {
  readonly label: string;
  readonly minimum: number;
  readonly maximum: number;
  readonly step: number;
  readonly unit?: string;
};
const signed = (label: string): NumericControl => ({ label, minimum: -1, maximum: 1, step: 0.01 });
const unit = (label: string): NumericControl => ({ label, minimum: 0, maximum: 1, step: 0.01 });
const lightness = (label: string): NumericControl => ({ label, minimum: -0.25, maximum: 0.25, step: 0.005 });

export const gradeControls = {
  light: {
    exposure: { label: "曝光", minimum: -4, maximum: 4, step: 0.05 },
    contrast: signed("对比度"),
    highlights: signed("高光"),
    shadows: signed("阴影"),
    whites: signed("白位"),
    blacks: signed("黑位"),
  },
  color: {
    temperature: signed("色温"),
    tint: signed("色调"),
    saturation: signed("饱和度"),
    vibrance: signed("自然饱和度"),
  },
  detail: {
    sharpen: unit("锐化"), grain: unit("颗粒"), fade: unit("褪色"),
    clarity: signed("清晰度"), vignette: signed("暗角"),
  },
  hsl: {
    hue: { label: "色相偏移", minimum: -180, maximum: 180, step: 1, unit: "°" },
    saturation: signed("饱和度"),
    lightness: lightness("明度"),
  },
  wheels: {
    a: { label: "红绿偏移", minimum: -0.1, maximum: 0.1, step: 0.001 },
    b: { label: "黄蓝偏移", minimum: -0.1, maximum: 0.1, step: 0.001 },
    lightness: lightness("明度"),
  },
} as const;

const initialHslColors = ["#F04343", "#F58F34", "#EBC623", "#4ABE52", "#39C6C8", "#428CF1", "#905AE4", "#E044B2"] as const;
export const gradeWheels = { global: "全局", shadows: "阴影", midtones: "中间调", highlights: "高光" } as const;

export const gradeCurveDefinitions = {
  luma: { ...unit("明度"), kind: "mapping", input: "lightness" },
  red: { ...unit("红"), kind: "mapping", input: "red" },
  green: { ...unit("绿"), kind: "mapping", input: "green" },
  blue: { ...unit("蓝"), kind: "mapping", input: "blue" },
  hueToHue: { ...gradeControls.hsl.hue, label: "色相 → 色相", kind: "hue", input: "hue" },
  hueToSaturation: { ...signed("色相 → 饱和度"), kind: "hue", input: "hue" },
  hueToLightness: { ...lightness("色相 → 明度"), kind: "hue", input: "hue" },
  lightnessToSaturation: { ...signed("明度 → 饱和度"), kind: "delta", input: "lightness" },
  saturationToSaturation: { ...signed("饱和度 → 饱和度"), kind: "delta", input: "saturation" },
  saturationToLightness: { ...lightness("饱和度 → 明度"), kind: "delta", input: "saturation" },
} as const;

export type GradeCurveName = keyof typeof gradeCurveDefinitions;
export type GradeCurvePoint = { readonly id: string; readonly x: number; readonly y: number };
export const gradeCurveMaxPoints = 32;
export const gradeCurveMinimumSpacing = 1 / 1024;

export type GradeNumbers<Group extends keyof typeof gradeControls> =
  Readonly<Partial<Record<keyof typeof gradeControls[Group], number>>>;
type GradeLight = GradeNumbers<"light"> & { readonly exposure: number; readonly contrast: number };
type GradeColor = GradeNumbers<"color"> & { readonly temperature: number; readonly tint: number; readonly saturation: number };
export type GradeHslRange = {
  readonly id: string;
  readonly select: {
    readonly color: string;
    /** Hue radius in degrees, or distance in OKLab for a sampled color. */
    readonly range: { readonly kind: "hue" | "color"; readonly radius: number };
  };
  readonly adjust: GradeNumbers<"hsl">;
};
export type GradeWheel = keyof typeof gradeWheels;

export const gradeAnimatedFields = {
  exposure: gradeControls.light.exposure,
  contrast: gradeControls.light.contrast,
  temperature: gradeControls.color.temperature,
  tint: gradeControls.color.tint,
  saturation: gradeControls.color.saturation,
  sharpen: gradeControls.detail.sharpen,
  clarity: gradeControls.detail.clarity,
  vignette: gradeControls.detail.vignette,
  grain: gradeControls.detail.grain,
  lutAmount: unit("LUT 强度"),
} as const;
export type GradeAnimatedField = keyof typeof gradeAnimatedFields;

export type GradeParameters = {
  readonly light: GradeLight;
  readonly color: GradeColor;
  readonly hsl?: readonly GradeHslRange[];
  readonly curves?: Readonly<Partial<Record<GradeCurveName, readonly GradeCurvePoint[]>>>;
  readonly wheels?: Readonly<Partial<Record<GradeWheel, GradeNumbers<"wheels">>>> & { readonly amount?: number };
  readonly detail?: GradeNumbers<"detail">;
  readonly lut?: { readonly path: string; readonly amount: number };
  readonly animations?: Readonly<Partial<Record<GradeAnimatedField, NleAnimatedTrack>>>;
};

export function neutralGradeParameters(): GradeParameters {
  return {
    light: { exposure: 0, contrast: 0 }, color: { temperature: 0, tint: 0, saturation: 0 },
    hsl: initialHslColors.map((color, index) => ({
      id: `range-${index + 1}`, select: { color, range: { kind: "hue", radius: 45 } },
      adjust: { hue: 0, saturation: 0, lightness: 0 },
    })),
  };
}

function object(value: unknown, fields: readonly string[], label: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)
    || Object.keys(value).some(key => !fields.includes(key))) {
    throw new Error(`${label} has invalid fields.`);
  }
  return value as Readonly<Record<string, unknown>>;
}

function number(value: unknown, range: Pick<NumericControl, "minimum" | "maximum">, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < range.minimum || value > range.maximum) {
    throw new Error(`${label} must be in [${range.minimum}, ${range.maximum}].`);
  }
  return value;
}

function readNumbers(value: unknown, controls: Readonly<Record<string, NumericControl>>, label: string) {
  return Object.fromEntries(Object.entries(object(value, Object.keys(controls), label)).map(([key, raw]) =>
    [key, number(raw, controls[key]!, `${label}.${key}`)]));
}

function readHslRanges(value: unknown): readonly GradeHslRange[] {
  if (!Array.isArray(value)) throw new Error("Picture grade HSL requires a list of color ranges.");
  const ids = new Set<string>();
  return value.map((entry, index) => {
    const label = `Picture grade HSL[${index}]`;
    const { id, select, adjust } = object(entry, ["id", "select", "adjust"], label);
    if (typeof id !== "string" || !/^[a-z0-9][a-z0-9_-]*$/iu.test(id) || ids.has(id)) {
      throw new Error(`${label} requires a unique range id.`);
    }
    ids.add(id);
    const { color, range } = object(select, ["color", "range"], `${label}.select`);
    if (typeof color !== "string" || !/^#[\da-f]{6}$/iu.test(color)) throw new Error(`${label} requires an sRGB hex color.`);
    const { kind, radius } = object(range, ["kind", "radius"], `${label}.select.range`);
    if (kind !== "hue" && kind !== "color") throw new Error(`${label} requires a hue or color range.`);
    return { id, select: { color: color.toUpperCase(), range: { kind, radius: number(radius,
      kind === "hue" ? { minimum: 1, maximum: 180 } : { minimum: 0.005, maximum: 1 }, `${label} radius`) } },
    adjust: readNumbers(adjust, gradeControls.hsl, `${label}.adjust`) };
  });
}

export function neutralGradeCurve(name: GradeCurveName): readonly GradeCurvePoint[] {
  return [{ id: "start", x: 0, y: 0 }, { id: "end", x: 1, y: gradeCurveDefinitions[name].kind === "mapping" ? 1 : 0 }];
}

function readCurve(value: unknown, name: GradeCurveName): readonly GradeCurvePoint[] {
  const definition = gradeCurveDefinitions[name];
  const label = `Picture grade curve ${name}`;
  if (!Array.isArray(value) || value.length < 2 || value.length > gradeCurveMaxPoints) {
    throw new Error(`${label} requires 2–${gradeCurveMaxPoints} points.`);
  }
  const points = value.map((entry, index): GradeCurvePoint => {
    const point = object(entry, ["id", "x", "y"], `${label} point ${index + 1}`);
    if (typeof point.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/u.test(point.id)) {
      throw new Error(`${label} requires a point ID.`);
    }
    return { id: point.id, x: number(point.x, unit("X"), `${label} X`), y: number(point.y, definition, `${label} Y`) };
  });
  if (new Set(points.map(point => point.id)).size !== points.length
    || points[0]!.x !== 0 || points.at(-1)!.x !== 1
    || points.some((point, index) => index > 0 && point.x - points[index - 1]!.x < gradeCurveMinimumSpacing - 1e-12)) {
    throw new Error(`${label} requires unique IDs and ordered, separated points from X=0 to X=1.`);
  }
  if (definition.kind === "hue" && points[0]!.y !== points.at(-1)!.y) {
    throw new Error(`${label} must join continuously at the hue boundary.`);
  }
  return points;
}

export function readGradeParameters(value: unknown): GradeParameters {
  const grade = object(value, ["light", "color", "hsl", "curves", "wheels", "detail", "lut", "animations"], "Picture grade");
  const light = readNumbers(grade.light, gradeControls.light, "Picture grade light");
  const color = readNumbers(grade.color, gradeControls.color, "Picture grade color");
  const hsl = grade.hsl === undefined ? undefined : readHslRanges(grade.hsl);
  const curves = grade.curves === undefined ? undefined : Object.fromEntries(
    Object.entries(object(grade.curves, Object.keys(gradeCurveDefinitions), "Picture grade curves")).map(([key, raw]) =>
      [key, readCurve(raw, key as GradeCurveName)]));
  const wheels = grade.wheels === undefined ? undefined : Object.fromEntries(
    Object.entries(object(grade.wheels, ["amount", ...Object.keys(gradeWheels)], "Picture grade wheels")).map(([key, raw]) =>
      [key, key === "amount" ? number(raw, unit("强度"), "Picture grade wheels.amount")
        : readNumbers(raw, gradeControls.wheels, `Picture grade wheel ${key}`)]));
  const detail = grade.detail === undefined ? undefined : readNumbers(grade.detail, gradeControls.detail, "Picture grade detail");
  const animations = grade.animations === undefined ? undefined : (() => {
    const raw = object(grade.animations, Object.keys(gradeAnimatedFields), "Picture grade animations");
    const result: Partial<Record<GradeAnimatedField, NleAnimatedTrack>> = {};
    for (const [key, track] of Object.entries(raw)) {
      if (track === undefined) continue;
      const field = key as GradeAnimatedField;
      const range = gradeAnimatedFields[field];
      assertNleAnimatedTrack(track, `Picture grade animations.${field}`, { min: range.minimum, max: range.maximum });
      result[field] = track;
    }
    return Object.keys(result).length === 0 ? undefined : result;
  })();
  const base: GradeParameters = {
    light: {
      ...light, exposure: number(light.exposure, gradeControls.light.exposure, "Exposure"),
      contrast: number(light.contrast, gradeControls.light.contrast, "Contrast"),
    },
    color: {
      ...color, temperature: number(color.temperature, gradeControls.color.temperature, "Temperature"),
      tint: number(color.tint, gradeControls.color.tint, "Tint"),
      saturation: number(color.saturation, gradeControls.color.saturation, "Saturation"),
    },
    ...(hsl === undefined ? {} : { hsl }),
    ...(curves === undefined ? {} : { curves }),
    ...(wheels === undefined ? {} : { wheels }),
    ...(detail === undefined ? {} : { detail }),
    ...(animations === undefined ? {} : { animations }),
  };
  if (grade.lut === undefined) return base;
  const lut = object(grade.lut, ["path", "amount"], "Picture grade LUT");
  if (typeof lut.path !== "string" || !/\.cube$/iu.test(lut.path)) {
    throw new Error("Picture grade LUT requires a .cube path.");
  }
  assertProjectRelativePath(lut.path, "Picture grade LUT path");
  return { ...base, lut: { path: lut.path, amount: number(lut.amount, unit("强度"), "LUT amount") } };
}
