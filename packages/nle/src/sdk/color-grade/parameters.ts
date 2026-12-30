import type { DescribeNleParameters, NleParameterFields } from "../../surface/index.js";
import { assertNleAnimatedTrack, type NleAnimationMap } from "../../index.js";

const signed = { minimum: -1, maximum: 1 } as const;
const unit = { minimum: 0, maximum: 1 } as const;

export const colorFineNumbers = {
  exposure: { minimum: -4, maximum: 4 },
  contrast: signed, highlights: signed, shadows: signed, whites: signed, blacks: signed, rolloff: unit,
  temperature: signed, tint: signed, saturation: signed, vibrance: signed,
  sharpen: unit, grain: unit, fade: unit, clarity: signed, vignette: signed,
} as const;
export type ColorFineNumber = keyof typeof colorFineNumbers;

export const colorFineWheels = ["shadows", "midtones", "highlights", "global"] as const;
export type ColorFineWheelName = typeof colorFineWheels[number];
export const colorFineWheelValues = {
  a: { minimum: -0.1, maximum: 0.1 },
  b: { minimum: -0.1, maximum: 0.1 },
  lightness: { minimum: -0.25, maximum: 0.25 },
} as const;
export type ColorFineWheel = Readonly<Partial<Record<keyof typeof colorFineWheelValues, number>>>;

const wheelAnimatedPaths = [
  "grade.wheels.amount",
  "grade.wheels.shadows.a", "grade.wheels.shadows.b", "grade.wheels.shadows.lightness",
  "grade.wheels.midtones.a", "grade.wheels.midtones.b", "grade.wheels.midtones.lightness",
  "grade.wheels.highlights.a", "grade.wheels.highlights.b", "grade.wheels.highlights.lightness",
  "grade.wheels.global.a", "grade.wheels.global.b", "grade.wheels.global.lightness",
] as const;

export const colorFineAnimatedProperties = [
  "grade.exposure", "grade.contrast", "grade.highlights", "grade.shadows", "grade.whites", "grade.blacks", "grade.rolloff",
  "grade.temperature", "grade.tint", "grade.saturation", "grade.vibrance",
  "grade.sharpen", "grade.grain", "grade.fade", "grade.clarity", "grade.vignette",
  "grade.lut.amount",
  ...wheelAnimatedPaths,
] as const;
export const colorFineAnimatablePaths = colorFineAnimatedProperties.map(path => {
  const inner = path.slice("grade.".length);
  const bounds = inner === "lut.amount" || inner === "wheels.amount"
    ? unit
    : inner.startsWith("wheels.")
      ? colorFineWheelValues[inner.split(".")[2] as keyof typeof colorFineWheelValues]
      : colorFineNumbers[inner as ColorFineNumber];
  return {
    path, type: "number" as const, min: bounds.minimum, max: bounds.maximum,
    ...(path === "grade.lut.amount" ? { requiresAsset: { slot: "grade.lut", kind: "lut" } } : {}),
  };
});

export const colorFineHslValues = {
  hue: { minimum: -180, maximum: 180 },
  saturation: signed,
  lightness: { minimum: -0.25, maximum: 0.25 },
} as const;
const radiusBounds = { hue: { minimum: 1, maximum: 180 }, color: { minimum: 0.005, maximum: 1 } };
export type ColorFineHslRange = {
  readonly id: string;
  readonly color: string;
  readonly range: "hue" | "color";
  readonly radius: number;
} & Readonly<Partial<Record<keyof typeof colorFineHslValues, number>>>;

export const colorFineCurves = {
  luma: { kind: "mapping", input: "lightness", ...unit },
  red: { kind: "mapping", input: "red", ...unit },
  green: { kind: "mapping", input: "green", ...unit },
  blue: { kind: "mapping", input: "blue", ...unit },
  hueToHue: { kind: "hue", input: "hue", ...colorFineHslValues.hue },
  hueToSaturation: { kind: "hue", input: "hue", ...signed },
  hueToLightness: { kind: "hue", input: "hue", ...colorFineHslValues.lightness },
  lightnessToSaturation: { kind: "delta", input: "lightness", ...signed },
  saturationToSaturation: { kind: "delta", input: "saturation", ...signed },
  saturationToLightness: { kind: "delta", input: "saturation", ...colorFineHslValues.lightness },
} as const;
export type ColorFineCurveName = keyof typeof colorFineCurves;
export type ColorFineCurvePoint = { readonly id: string; readonly x: number; readonly y: number };
export const colorFineCurveMaxPoints = 32;
export const colorFineCurveMinimumSpacing = 1 / 1024;

export type ColorFineGrade = Readonly<Partial<Record<ColorFineNumber, number>>> & {
  readonly lut?: { readonly amount: number };
  readonly wheels?: Readonly<Partial<Record<ColorFineWheelName, ColorFineWheel>>> & { readonly amount?: number };
  readonly hsl?: readonly ColorFineHslRange[];
  readonly curves?: Readonly<Partial<Record<ColorFineCurveName, readonly ColorFineCurvePoint[]>>>;
};

export type ColorFineParameters = {
  readonly grade?: ColorFineGrade;
};

type Bounds = { readonly minimum: number; readonly maximum: number };
const numeric = (bounds: Bounds) => ({ kind: "number" as const, min: bounds.minimum, max: bounds.maximum });
const numbers = (bounds: Readonly<Record<string, Bounds>>) =>
  Object.fromEntries(Object.entries(bounds).map(([key, range]) => [key, numeric(range)]));

const gradeFields: NleParameterFields = {
  ...numbers(colorFineNumbers),
  lut: { kind: "group", fields: { amount: numeric(unit) } },
  wheels: { kind: "group", fields: {
    amount: numeric(unit),
    ...Object.fromEntries(colorFineWheels.map(name => [name, { kind: "group", fields: numbers(colorFineWheelValues) }])),
  } },
  hsl: { kind: "list", minItems: 0, item: {
    color: { kind: "color", description: "Uppercase sRGB hex color" },
    range: { kind: "select", options: Object.keys(radiusBounds) },
    radius: { kind: "number", description: Object.entries(radiusBounds)
      .map(([name, range]) => name + " " + range.minimum + "–" + range.maximum).join(", ") },
    ...numbers(colorFineHslValues),
  } },
  curves: { kind: "group", fields: Object.fromEntries(Object.entries(colorFineCurves).map(([key, curve]) => [key, {
    kind: "list", minItems: 2, maxItems: colorFineCurveMaxPoints,
    description: "Ordered points from x=0 to x=1 with minimum spacing " + colorFineCurveMinimumSpacing +
      (curve.kind === "hue" ? ". The first and last y must match." : "."),
    item: { x: numeric(unit), y: numeric(curve) },
  }])) },
};
const fields: NleParameterFields = {
  grade: { kind: "group", fields: gradeFields },
};
export const colorFineDeclaredAssetSlots = [{ slot: "grade.lut", kinds: ["lut"] }] as const;
export const describeColorFineParameters: DescribeNleParameters = values => ({
  fields,
  values,
  assetSlots: ["grade.lut"],
  declaredAssetSlots: colorFineDeclaredAssetSlots,
});

const initialHslColors = ["#F04343", "#F58F34", "#EBC623", "#4ABE52", "#39C6C8", "#428CF1", "#905AE4", "#E044B2"] as const;

export function neutralColorFineGrade(): ColorFineGrade {
  return { hsl: initialHslColors.map((color, index) => ({ id: `range-${index + 1}`, color, range: "hue", radius: 45 })) };
}

export function neutralColorFineParameters(): ColorFineParameters {
  return { grade: neutralColorFineGrade() };
}

export function neutralColorFineCurve(name: ColorFineCurveName): readonly ColorFineCurvePoint[] {
  return [{ id: "start", x: 0, y: 0 }, { id: "end", x: 1, y: colorFineCurves[name].kind === "mapping" ? 1 : 0 }];
}

function fail(message: string): never {
  throw new Error(message);
}

function record(value: unknown, fields: readonly string[], label: string): asserts value is Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${label} must be an object.`);
  const unknown = Object.keys(value).find(key => !fields.includes(key));
  if (unknown !== undefined) fail(`${label} has unknown field ${unknown}.`);
}

function inRange(value: unknown, range: { readonly minimum: number; readonly maximum: number }, label: string): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < range.minimum || value > range.maximum) {
    fail(`${label} must be in [${range.minimum}, ${range.maximum}].`);
  }
}

function assertCurve(value: unknown, name: ColorFineCurveName, label: string): void {
  const definition = colorFineCurves[name];
  if (!Array.isArray(value) || value.length < 2 || value.length > colorFineCurveMaxPoints) {
    fail(`${label} requires 2–${colorFineCurveMaxPoints} points.`);
  }
  const ids = new Set<string>();
  value.forEach((point, index) => {
    record(point, ["id", "x", "y"], `${label} point ${index + 1}`);
    if (typeof point.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/u.test(point.id) || ids.has(point.id)) {
      fail(`${label} requires unique point IDs.`);
    }
    ids.add(point.id);
    inRange(point.x, unit, `${label} X`);
    inRange(point.y, definition, `${label} Y`);
  });
  const points = value as readonly ColorFineCurvePoint[];
  if (points[0]!.x !== 0 || points.at(-1)!.x !== 1
    || points.some((point, index) => index > 0 && point.x - points[index - 1]!.x < colorFineCurveMinimumSpacing - 1e-12)) {
    fail(`${label} requires ordered, separated points from X=0 to X=1.`);
  }
  if (definition.kind === "hue" && points[0]!.y !== points.at(-1)!.y) fail(`${label} must join continuously at the hue boundary.`);
}

export function assertColorFineGrade(value: unknown, label = "Color Fine.grade"): asserts value is ColorFineGrade {
  const numbers = Object.keys(colorFineNumbers);
  record(value, [...numbers, "lut", "wheels", "hsl", "curves"], label);
  for (const field of numbers) {
    if (value[field] !== undefined) inRange(value[field], colorFineNumbers[field as ColorFineNumber], `${label}.${field}`);
  }
  if (value.lut !== undefined) {
    record(value.lut, ["amount"], `${label}.lut`);
    inRange(value.lut.amount, unit, `${label}.lut.amount`);
  }
  if (value.wheels !== undefined) {
    const wheels = value.wheels;
    record(wheels, ["amount", ...colorFineWheels], `${label}.wheels`);
    if (wheels.amount !== undefined) inRange(wheels.amount, unit, `${label}.wheels.amount`);
    for (const name of colorFineWheels) {
      const wheel = wheels[name];
      if (wheel === undefined) continue;
      record(wheel, Object.keys(colorFineWheelValues), `${label}.wheels.${name}`);
      for (const [axis, range] of Object.entries(colorFineWheelValues)) {
        if (wheel[axis] !== undefined) inRange(wheel[axis], range, `${label}.wheels.${name}.${axis}`);
      }
    }
  }
  if (value.hsl !== undefined) {
    if (!Array.isArray(value.hsl)) fail(`${label}.hsl must be a list.`);
    const ids = new Set<string>();
    value.hsl.forEach((range: unknown, index) => {
      const rangeLabel = `${label}.hsl[${index}]`;
      record(range, ["id", "color", "range", "radius", ...Object.keys(colorFineHslValues)], rangeLabel);
      if (typeof range.id !== "string" || !/^[a-z0-9][a-z0-9_-]*$/iu.test(range.id) || ids.has(range.id)) {
        fail(`${rangeLabel} requires a unique range id.`);
      }
      ids.add(range.id);
      if (typeof range.color !== "string" || !/^#[\dA-F]{6}$/u.test(range.color)) fail(`${rangeLabel} requires an uppercase sRGB hex color.`);
      if (range.range !== "hue" && range.range !== "color") fail(`${rangeLabel} range must be hue or color.`);
      inRange(range.radius, radiusBounds[range.range], `${rangeLabel}.radius`);
      for (const [field, bounds] of Object.entries(colorFineHslValues)) {
        if (range[field] !== undefined) inRange(range[field], bounds, `${rangeLabel}.${field}`);
      }
    });
  }
  if (value.curves !== undefined) {
    record(value.curves, Object.keys(colorFineCurves), `${label}.curves`);
    for (const [name, points] of Object.entries(value.curves)) {
      if (points !== undefined) assertCurve(points, name as ColorFineCurveName, `${label}.curves.${name}`);
    }
  }
}

export function assertColorFineParameters(value: unknown, label = "Color Fine"): asserts value is ColorFineParameters {
  record(value, ["grade"], label);
  if (value.grade !== undefined) assertColorFineGrade(value.grade, `${label}.grade`);
}

export function assertColorFineAnimations(
  animations: NleAnimationMap | undefined,
  hasLut: boolean,
  label = "Color Fine",
): void {
  if (animations === undefined) return;
  for (const [property, track] of Object.entries(animations)) {
    if (track === undefined) continue;
    const declaration = colorFineAnimatablePaths.find(entry => entry.path === property);
    if (!declaration) {
      fail(`${label} cannot animate unknown parameter "${property}".`);
    }
    if (declaration.requiresAsset && !hasLut) {
      fail(`${label} animation "grade.lut.amount" requires a LUT.`);
    }
    assertNleAnimatedTrack(track, `${label} animation "${property}"`, {
      expectedType: "number",
      bounds: { min: declaration.min, max: declaration.max },
    });
  }
}
