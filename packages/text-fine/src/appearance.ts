import type { HtmlTextPaintLayer } from "@hypit/picture-program";
import type { NleInspectorFieldDraft, NleInspectorFormDraft, NleInspectorText } from "@hypit/nle/surface";
import type { TextFineBackdrop } from "./types.js";

type Effect = Extract<HtmlTextPaintLayer, { kind: "shadow" | "glow" | "long-shadow" }>;
type Stroke = Extract<HtmlTextPaintLayer, { kind: "stroke" }>;

const initialStroke: Stroke = { kind: "stroke", paint: { kind: "solid", color: "#000000" }, widthPx: 0, placement: "outside" };
const defaultFill = { kind: "fill", paint: { kind: "solid", color: "#000000" } } as const;
const effectDefaults = {
  glow: { kind: "glow", color: "#ffffff00", blurPx: 8, spreadPx: 1 },
  shadow: { kind: "shadow", color: "#00000000", offsetX: 4, offsetY: 4, blurPx: 6, spreadPx: 0 },
  "long-shadow": { kind: "long-shadow", color: "#00000000", distancePx: 12, angleDeg: 45 },
} as const satisfies { [Kind in Effect["kind"]]: Extract<Effect, { kind: Kind }> };

const alpha = (color: string) => color.length === 7 ? 255 : Number.parseInt(color.slice(7), 16);
const channel = (color: string) => color.slice(0, 7);
const colorWith = (color: string, opacity: number) => opacity === 255 ? channel(color)
  : channel(color) + opacity.toString(16).padStart(2, "0");

const initialBackdrop: TextFineBackdrop = { background: "#00000000", paddingX: 16, paddingY: 8, borderRadius: 8 };
const backdropGeometry = {
  paddingX: { key: "backdrop.paddingX", fallback: "Horizontal padding" },
  paddingY: { key: "backdrop.paddingY", fallback: "Vertical padding" },
  borderRadius: { key: "backdrop.radius", fallback: "Corner radius" },
} as const;

export function textBackdropControls(text: NleInspectorText, backdrop = initialBackdrop) {
  const prefix = (field: string) => `backdrop:${field}`;
  const operation = (field: string) => (value: string | number | boolean) => ({ kind: "backdrop.set", field, value });
  const fields: NleInspectorFieldDraft[] = [
    { id: prefix("background"), label: text("backdrop.color", "Background"), control: "color", value: channel(backdrop.background), operation: operation("background") },
    { id: prefix("opacity"), label: text("paint.opacity", "Opacity"), control: "number", value: Math.round(alpha(backdrop.background) * 100 / 255),
      minimum: 0, maximum: 100, step: 1, unit: "%", slider: {}, operation: operation("opacity") },
    ...Object.entries(backdropGeometry).map(([field, label]) => ({
      id: prefix(field), label: text(label.key, label.fallback), control: "number" as const, value: backdrop[field as keyof typeof backdropGeometry],
      minimum: 0, maximum: 200, step: 1, operation: operation(field),
    })),
  ];
  return { fields, group: { id: "backdrop", label: text("backdrop.group", "Backdrop"), fields: fields.map(field => field.id), collapsed: true as const },
    pair: { label: text("backdrop.padding", "Padding"), fields: [prefix("paddingX"), prefix("paddingY")], prefixes: ["X", "Y"] } as const };
}

export function editTextBackdrop(backdrop = initialBackdrop, field: unknown, value: unknown): TextFineBackdrop {
  if (field === "background" && typeof value === "string" && /^#[\da-f]{6}$/iu.test(value)) {
    return { ...backdrop, background: colorWith(value, alpha(backdrop.background)) };
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    if (field === "opacity" && value >= 0 && value <= 100) {
      return { ...backdrop, background: colorWith(backdrop.background, Math.round(value * 255 / 100)) };
    }
    if (typeof field === "string" && Object.hasOwn(backdropGeometry, field) && value >= 0 && value <= 200) {
      return { ...backdrop, [field]: value };
    }
  }
  throw new Error("Fine Text backdrop edit is invalid.");
}

const strokeWidth = { key: "paint.strokeWidth", fallback: "Width", minimum: 0, maximum: 40, step: 0.1, slider: {} } as const;
const diffusionFields = {
  blurPx: { key: "paint.blur", fallback: "Blur", minimum: 0, maximum: 100, slider: {} },
  spreadPx: { key: "paint.spread", fallback: "Spread", minimum: 0, maximum: 100, slider: {} },
} as const;

const effectNumbers = {
  shadow: { ...diffusionFields,
    offsetX: { key: "paint.offsetX", fallback: "Offset X" }, offsetY: { key: "paint.offsetY", fallback: "Offset Y" } },
  glow: { ...diffusionFields, blurPx: { ...diffusionFields.blurPx, maximum: 200 } },
  "long-shadow": { distancePx: { key: "paint.distance", fallback: "Distance", minimum: 0 }, angleDeg: { key: "paint.angle", fallback: "Angle", unit: "°" } },
} as const;

const paintFieldId = (layer: HtmlTextPaintLayer["kind"], id: string) => `${layer}:${id}`;

function paintField(layer: HtmlTextPaintLayer["kind"], id: string, field: Omit<NleInspectorFieldDraft, "id" | "operation">): NleInspectorFieldDraft {
  return { ...field, id: paintFieldId(layer, id), operation: value => ({ kind: "paint.set", layer, field: id, value }) };
}

function effectColorFields(layer: Effect["kind"] | "stroke", color: string, text: NleInspectorText) {
  return [
    paintField(layer, "color", { label: text("paint.color", "Color"), control: "color", value: channel(color) }),
    paintField(layer, "opacity", { label: text("paint.opacity", "Opacity"), control: "number",
      value: Number((alpha(color) * 100 / 255).toFixed(1)), minimum: 0, maximum: 100, step: 1, unit: "%", slider: {} }),
  ];
}

export function textFillColor(paints: readonly HtmlTextPaintLayer[]): string {
  const fill = paints.findLast(paint => paint.kind === "fill")?.paint;
  return fill?.kind === "solid" ? fill.color : fill?.stops[0]?.color ?? defaultFill.paint.color;
}

export function textPaintControls(paints: readonly HtmlTextPaintLayer[], text: NleInspectorText) {
  const fill = paints.findLast(paint => paint.kind === "fill")?.paint ?? defaultFill.paint;
  const stroke = paints.findLast(paint => paint.kind === "stroke") ?? initialStroke;
  const { key: strokeWidthKey, fallback: strokeWidthFallback, ...strokeWidthSpec } = strokeWidth;
  const strokeFields = [
    ...(stroke.paint.kind === "solid" ? effectColorFields("stroke", stroke.paint.color, text) : []),
    paintField("stroke", "widthPx", { ...strokeWidthSpec, label: text(strokeWidthKey, strokeWidthFallback), control: "number", value: stroke.widthPx }),
  ];
  const labels = {
    shadow: text("paint.shadow", "Shadow"),
    glow: text("paint.glow", "Outer glow"),
    "long-shadow": text("paint.longShadow", "Long shadow"),
  };
  const effects = Object.values(effectDefaults).map(initial => {
    const effect = paints.findLast((paint): paint is Effect => paint.kind === initial.kind) ?? initial;
    const values: Readonly<Record<string, string | number | undefined>> = { spreadPx: 0, ...effect };
    return {
      id: effect.kind, label: labels[effect.kind],
      fields: [
        ...effectColorFields(effect.kind, effect.color, text),
        ...Object.entries(effectNumbers[effect.kind]).map(([id, options]) => {
          const { key, fallback, ...rest } = options;
          return paintField(effect.kind, id, { ...rest, label: text(key, fallback), control: "number", value: Number(values[id] ?? 0), step: 0.1 });
        }),
      ],
    };
  });
  const groups = [{ id: "stroke", label: text("paint.stroke", "Stroke"), fields: strokeFields }, ...effects];
  const fillFields: readonly NleInspectorFieldDraft[] = fill.kind === "solid" ? [
    paintField("fill", "color", { label: text("paint.textColor", "Text color"), control: "color", value: channel(fill.color) }),
    paintField("fill", "opacity", { label: text("paint.opacity", "Opacity"), control: "number", value: Math.round(alpha(fill.color) * 100 / 255),
      minimum: 0, maximum: 100, step: 1, unit: "%", slider: {} }),
  ] : [{ id: paintFieldId("fill", "color"), label: text("paint.textColor", "Text color"), control: "readout", value: text("paint.gradient", "Gradient") }];
  return {
    fillFields,
    effectFields: groups.flatMap(group => group.fields),
    groups: groups.map(({ fields, ...group }) => ({
      ...group, fields: fields.map(field => field.id), collapsed: true as const,
    })),
    pairs: [
      { label: text("paint.offset", "Offset"), fields: [paintFieldId("shadow", "offsetX"), paintFieldId("shadow", "offsetY")], prefixes: ["X", "Y"] },
      { label: text("paint.extension", "Extension"), fields: [paintFieldId("long-shadow", "distancePx"), paintFieldId("long-shadow", "angleDeg")], prefixes: ["D", "∠"] },
    ] satisfies NonNullable<NleInspectorFormDraft["pairs"]>,
  };
}

export function editTextPaint(
  paints: readonly HtmlTextPaintLayer[], layer: unknown, field: unknown, value: unknown,
): readonly HtmlTextPaintLayer[] {
  const color = typeof value === "string" && /^#[\da-f]{6}$/iu.test(value) ? value : undefined;
  const number = typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const editColor = (current: string): string | undefined => {
    if (field === "color" && color !== undefined) return colorWith(color, alpha(current));
    if (field === "opacity" && number !== undefined && number >= 0 && number <= 100) {
      return colorWith(current, Math.round(number * 255 / 100));
    }
  };
  const index = paints.findLastIndex(paint => paint.kind === layer);
  const current = paints[index];
  const next = [...paints];
  const hasGlyphPaint = paints.some(paint => paint.kind !== "box");
  if (layer === "fill") {
    const paint = current?.kind === "fill" ? current.paint : defaultFill.paint;
    if (paint.kind !== "solid") throw new Error("Fine Text has no solid fill to edit.");
    const fillColor = editColor(paint.color);
    if (fillColor === undefined) throw new Error("Fine Text fill edit is invalid.");
    next[index < 0 ? next.length : index] = { kind: "fill", paint: { kind: "solid", color: fillColor } };
    return next;
  }
  if (layer === "stroke") {
    const stroke = current?.kind === "stroke" ? current : initialStroke;
    const strokeColor = stroke.paint.kind === "solid" ? editColor(stroke.paint.color) : undefined;
    let replacement: Stroke;
    if (field === "widthPx" && number !== undefined && number >= strokeWidth.minimum && number <= strokeWidth.maximum) {
      replacement = { ...stroke, widthPx: number };
    } else if (strokeColor !== undefined) {
      replacement = { ...stroke, paint: { kind: "solid", color: strokeColor } };
    } else throw new Error("Fine Text stroke edit is invalid.");
    if (index >= 0) next[index] = replacement;
    else {
      if (!hasGlyphPaint) next.push(defaultFill);
      const fillIndex = next.findIndex(paint => paint.kind === "fill");
      next.splice(fillIndex < 0 ? next.length : fillIndex, 0, replacement);
    }
    return next;
  }
  if (layer !== "shadow" && layer !== "glow" && layer !== "long-shadow") throw new Error("Fine Text paint is invalid.");
  const effect = current?.kind === layer ? current : effectDefaults[layer];
  const effectColor = editColor(effect.color);
  let replacement: Effect;
  if (effectColor !== undefined) replacement = { ...effect, color: effectColor };
  else {
    const options: Readonly<Record<string, { readonly key: string; readonly minimum?: number; readonly maximum?: number }>> = effectNumbers[layer];
    const bounds = typeof field === "string" && Object.hasOwn(options, field) ? options[field] : undefined;
    if (typeof field !== "string" || bounds === undefined || number === undefined
      || number < (bounds.minimum ?? -Infinity) || number > (bounds.maximum ?? Infinity)) {
      throw new Error("Fine Text effect edit is invalid.");
    }
    replacement = { ...effect, [field]: number };
  }
  if (index >= 0) next[index] = replacement;
  else {
    if (!hasGlyphPaint) next.push(defaultFill);
    next.unshift(replacement);
  }
  return next;
}
