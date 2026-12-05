import type { NleInspectorFieldDraft, NleInspectorFormDraft } from "@hypit/nle/surface";
import type { NleComponentPicture } from "@hypit/nle/delivery";

const sourceSize = 100;

export const shapePresets = [
  { id: "rectangle", title: "矩形", icon: "square" },
  { id: "circle", title: "圆形", icon: "circle" },
] as const;

type Shape = {
  readonly kind: typeof shapePresets[number]["id"];
  readonly fill: { readonly color: string; readonly opacity: number };
};

export function readElementColor(value: unknown): string {
  if (typeof value !== "string" || !/^#[a-f\d]{6}$/iu.test(value)) {
    throw new Error("Picture element color must be a six-digit hex RGB value.");
  }
  return value;
}

function fields(value: unknown, allowed: readonly string[], label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some(key => !allowed.includes(key))) {
    throw new Error(`Expected a valid ${label} object.`);
  }
  return value as Record<string, unknown>;
}

function inRange(value: unknown, minimum: number, maximum: number, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum) {
    throw new Error(`${label} must be between ${minimum} and ${maximum}.`);
  }
  return value;
}

function readShape(parameters: unknown): Shape {
  const { kind = "rectangle", fill = {} } = fields(parameters, ["kind", "fill"], "shape parameters");
  const preset = shapePresets.find(preset => preset.id === kind);
  if (preset === undefined) throw new Error("Shape requires a rectangle or circle.");
  const { color = "#ffffff", opacity = 1 } = fields(fill, ["color", "opacity"], "shape fill");
  return {
    kind: preset.id,
    fill: { color: readElementColor(color), opacity: inRange(opacity, 0, 1, "Shape fill opacity") },
  };
}

function field(id: string, draft: Omit<NleInspectorFieldDraft, "id" | "operation">): NleInspectorFieldDraft {
  return { ...draft, id, operation: value => ({ field: id, value }) };
}

export function inspectShape(parameters: Readonly<Record<string, unknown>>): NleInspectorFormDraft {
  const { kind, fill } = readShape(parameters);
  return {
    fields: [
      field("kind", { label: "类型", control: "select", display: "segments", value: kind,
        options: shapePresets.map(({ id, title, icon }) => ({ value: id, label: title, icon })) }),
      field("color", { label: "颜色", control: "color", value: fill.color }),
      field("opacity", { label: "不透明度", control: "number", value: fill.opacity * 100,
        minimum: 0, maximum: 100, step: 1, unit: "%", slider: {} }),
    ],
  };
}

export function editShape(operation: unknown, parameters: Readonly<Record<string, unknown>>) {
  const { field: key, value } = fields(operation, ["field", "value"], "shape edit");
  const shape = readShape(parameters);
  if (value === undefined) throw new Error("Shape edit requires a value.");
  if (key === "kind") return readShape({ ...shape, kind: value });
  if (key === "color" || key === "opacity") {
    const next = key === "opacity" ? inRange(value, 0, 100, "Shape fill opacity") / 100 : value;
    return readShape({ ...shape, fill: { ...shape.fill, [key]: next } });
  }
  throw new Error("Shape edit requires a shape field.");
}

export function renderShape(
  parameters: Readonly<Record<string, unknown>>,
  size?: { readonly width: number; readonly height: number },
): NleComponentPicture {
  const { kind, fill } = readShape(parameters);
  const width = size?.width ?? sourceSize;
  const height = size?.height ?? sourceSize;
  const rx = width / 2;
  const ry = height / 2;
  const geometry = kind === "circle"
    ? `<ellipse cx="${rx}" cy="${ry}" rx="${rx}" ry="${ry}"/>`
    : `<rect width="${width}" height="${height}"/>`;
  return {
    region: { x: 0, y: 0, width, height },
    visual: {
      html: `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" fill="${fill.color}" fill-opacity="${fill.opacity}" aria-hidden="true">${geometry}</svg>`,
      css: ":scope > svg { position:absolute; inset:0; width:100%; height:100%; display:block }",
    },
  };
}
