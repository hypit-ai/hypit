import type { NleCanvas, NlePictureLayout } from "@hypit/nle";
import type { NleAuthoringContribution, NleComponentDefinitionContribution,
  NleInspectorPresentationContribution } from "@hypit/nle/surface";
import type { NleRenderContribution } from "@hypit/nle-delivery";
import type { HypitPackageModule } from "@hypit/project";
import { editShape, inspectShape, readElementColor, renderShape, shapePresets } from "./shape.js";

const packageName = "@hypit/picture-elements";
const duration = { ticks: "5", timeBase: { numerator: 1, denominator: 1 } };
const roles = ["sticker", "shape"] as const;
type Role = typeof roles[number];
const component = (role: Role) => ({ package: packageName, symbol: role });
const stickers = {
  arrow: { title: "手绘箭头", color: "#ef6349",
    geometry: '<path d="M12 70Q38 47 69 35L51 27 79 15 94 43 77 51 73 42Q41 58 28 83Z"/>' },
  star: { title: "手绘星标", color: "#f4ad38",
    geometry: '<path d="M50 8 62 36 93 38 70 58 77 90 50 73 22 90 29 58 7 38 38 36Z"/>' },
} as const;

function readSticker(parameters: Readonly<Record<string, unknown>>) {
  const { element, color } = parameters;
  if (typeof element !== "string" || !Object.hasOwn(stickers, element)) {
    throw new Error("Picture sticker requires an available element.");
  }
  return { element, color: readElementColor(color), geometry: stickers[element as keyof typeof stickers].geometry };
}

function editSticker(operation: unknown, parameters: Readonly<Record<string, unknown>>) {
  if (operation === null || typeof operation !== "object" || !("kind" in operation) || operation.kind !== "color" || !("value" in operation)) {
    throw new Error("Picture sticker edit requires a color.");
  }
  return { element: readSticker(parameters).element, color: readElementColor(operation.value) };
}

function layout(role: Role, canvas: NleCanvas): NlePictureLayout {
  const edge = Math.min(canvas.width, canvas.height) * (role === "sticker" ? .24 : .42);
  return { x: (canvas.width - edge) / 2, y: (canvas.height - edge) / 2, width: edge, height: edge,
    fit: "fill" };
}

const definitions = {
  kind: "hypit.nle-component-definition",
  package: packageName,
  components: roles.map(role => ({ component: component(role), role, sourceTime: () => ({ kind: "constant" as const }) })),
} satisfies NleComponentDefinitionContribution;

const authoring = {
  kind: "hypit.nle-authoring",
  package: packageName,
  components: [
    { component: component("sticker"), editParameters: (operation, { item }) => editSticker(operation, item.parameters) },
    { component: component("shape"), editParameters: (operation, { item }) => editShape(operation, item.parameters) },
  ],
  operators: [],
} satisfies NleAuthoringContribution;

const inspector = {
  kind: "hypit.nle-inspector-presentation",
  package: packageName,
  components: [
    { component: component("sticker"), title: "贴纸", project: ({ item }) => ({
      fields: [{ id: "color", label: "颜色", control: "color", value: readSticker(item.parameters).color,
        operation: value => ({ kind: "color", value }) }],
    }) },
    { component: component("shape"), title: "形状", project: ({ item }) => inspectShape(item.parameters) },
  ],
  operators: [],
} satisfies NleInspectorPresentationContribution;

const render = {
  components: [
    { symbol: "sticker", prepare(item) {
      const { geometry, color } = readSticker(item.parameters);
      return {
        region: { x: 0, y: 0, width: 100, height: 100 },
        visual: {
          html: `<svg viewBox="0 0 100 100" fill="${color}" stroke="#ffffff" stroke-width="6" stroke-linejoin="round" aria-hidden="true">${geometry}</svg>`,
          css: ":scope > svg { position:absolute; inset:0; width:100%; height:100%; display:block }",
        },
      };
    } },
    { symbol: "shape", prepare: item => renderShape(item.parameters, item.sourceSize) },
  ],
} satisfies NleRenderContribution;

export const hypitPackage = {
  package: packageName,
  contributions: [
    { kind: definitions.kind, value: definitions },
    { kind: authoring.kind, value: authoring },
    { kind: inspector.kind, value: inspector },
    { kind: "hypit.nle-render", value: render },
  ],
  catalog: [
    ...Object.entries(stickers).map(([id, { title, color }]) => ({
      id, title, kind: "hypit.nle-component",
      value: { component: component("sticker"), duration, parameters: { element: id, color },
        layout: (canvas: NleCanvas) => layout("sticker", canvas) },
    })),
    ...shapePresets.map(({ id, title }) => ({
      id, title, kind: "hypit.nle-component",
      value: { component: component("shape"), duration, parameters: { kind: id },
        layout: (canvas: NleCanvas) => layout("shape", canvas) },
    })),
  ],
} satisfies HypitPackageModule;
