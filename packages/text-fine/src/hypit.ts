import { htmlTextDecorationLines } from "@hypit/picture-program";
import type { NleCanvas, PackageSymbol } from "@hypit/nle";
import { type NleRenderContribution, type NleTextTypography } from "@hypit/nle/delivery";
import {
  createNleAuthoringContribution,
  createNleInspectorPresentationContribution,
  nleComponentDefinitionKind,
  type NleComponentDefinitionContribution,
  type NleComponentAuthoringContext,
  type NleInspectorFieldDraft,
  type NleInspectorFormDraft,
} from "@hypit/nle/surface";
import { editTextBackdrop, editTextPaint, textBackdropControls, textFillColor, textPaintControls } from "./appearance.js";
import { editTextFineDocument, plainText } from "./document.js";
import { assertTextFineParameters, textFineHasMotion } from "./parameters.js";
import { renderTextFine } from "./render.js";
import type { TextFineParameters } from "./types.js";
import {
  captionCatalogEntry,
  captionComponent,
  captionInspector,
  captionSourceTime,
  captionStyleGroup,
  editCaptionParameters,
  readCaptionText,
  renderCaption,
} from "./caption/index.js";

export type * from "./types.js";

const packageName = "@hypit/text-fine";
const component = { package: packageName, symbol: "fine" } satisfies PackageSymbol;

const typographyFields = {
  fontSizePx: { label: "字号", control: "number", minimum: 1 },
  fontWeight: { label: "字重", control: "number", minimum: 1, maximum: 1000, step: 1 },
  letterSpacingPx: { label: "字间距", control: "number", step: 0.1 },
  lineHeight: { label: "行高", control: "number", minimum: 0.01, step: 0.01 },
  wordSpacingPx: { label: "词间空格", control: "number", step: 0.1 },
} as const;

const styleButtons = [
  { field: "bold", icon: "bold" },
  { field: "italic", icon: "italic" },
  { field: "underline", icon: "underline" },
  { field: "strikethrough", icon: "strikethrough" },
] as const;
const alignments = [{ value: "left", label: "左对齐", icon: "align-left" },
  { value: "center", label: "居中", icon: "align-center" },
  { value: "right", label: "右对齐", icon: "align-right" }] as const;
const justify = { value: "justify", label: "两端对齐", icon: "align-justify" } as const;

function inspector({ item }: NleComponentAuthoringContext): NleInspectorFormDraft {
  const parameters = item.parameters;
  assertTextFineParameters(parameters);
  const { typography, placement } = parameters;
  const fields: NleInspectorFieldDraft[] = [{
    id: "fonts", label: "字体", control: "font-stack", value: typography.fonts ?? [],
    fontOperation: value => ({ kind: "fonts.set", value }),
  }];
  const addMetric = (field: keyof typeof typographyFields, target = fields) => {
    const value = typography[field] ?? (field === "letterSpacingPx" || field === "wordSpacingPx" ? 0 : undefined);
    if (value !== undefined) target.push({ id: field, value, ...typographyFields[field],
      operation: next => ({ kind: "typography.set", field, value: next }) });
  };
  addMetric("fontSizePx");
  addMetric("fontWeight");
  const decorationLines = parameters.decoration?.line.split(" ") ?? [];
  fields.push(
    { id: "bold", label: "粗体", control: "boolean", value: (typography.fontWeight ?? 400) >= 700,
      operation: value => ({ kind: "typography.set", field: "fontWeight", value: value === true ? 700 : 400 }) },
    { id: "italic", label: "斜体", control: "boolean", value: typography.fontStyle !== undefined && typography.fontStyle !== "normal",
      operation: value => ({ kind: "italic.set", value }) },
    { id: "underline", label: "下划线", control: "boolean", value: decorationLines.includes("underline"),
      operation: value => ({ kind: "decoration.set", line: "underline", value }) },
    { id: "strikethrough", label: "删除线", control: "boolean", value: decorationLines.includes("line-through"),
      operation: value => ({ kind: "decoration.set", line: "line-through", value }) },
  );
  if (placement.kind === "paragraph" || placement.kind === "flow") fields.push({
    id: "align", label: "文字对齐", control: "select", display: "segments",
    value: placement.kind === "paragraph" ? placement.align : placement.inlineAlign,
    options: placement.kind === "paragraph" ? alignments : [...alignments, justify],
    operation: value => ({ kind: "placement.align", value }),
  });
  if (placement.kind !== "paragraph") for (const axis of ["width", "height"] as const) {
    fields.push({ id: axis, label: axis === "width" ? "排版宽度" : "排版高度", control: "number",
      minimum: 1, value: placement.size[axis],
      operation: value => ({ kind: "placement.resize", axis, value }) });
  }

  const spacing: NleInspectorFieldDraft[] = [];
  addMetric("letterSpacingPx", spacing);
  addMetric("wordSpacingPx", spacing);
  addMetric("lineHeight", spacing);
  const paint = textPaintControls(parameters.paints);
  const backdrop = textBackdropControls(parameters.backdrop);
  return {
    fields: [{
      id: "body", label: "正文", control: "multiline", value: plainText(parameters.children),
      textOperation: edit => ({ kind: "text.replace", ...edit }),
    }, ...fields, ...paint.fillFields, ...spacing, ...backdrop.fields, ...paint.effectFields],
    groups: [
      { id: "spacing", label: "间距", fields: spacing.map(field => field.id), collapsed: true },
      backdrop.group,
      ...paint.groups,
    ],
    toggleRows: [{ label: "字形", buttons: styleButtons }],
    pairs: [
      ...(placement.kind === "paragraph" ? [] :
        [{ label: "排版尺寸", fields: ["width", "height"], prefixes: ["W", "H"] }] as const),
      backdrop.pair, ...paint.pairs,
    ],
  };
}

function editTypography(typography: NleTextTypography, field: string, value: unknown): NleTextTypography {
  if (!Object.hasOwn(typographyFields, field)) throw new Error(`Unknown Fine Text typography field ${field}.`);
  const bounds = typographyFields[field as keyof typeof typographyFields] as { readonly minimum?: number; readonly maximum?: number };
  if (typeof value !== "number" || !Number.isFinite(value) || value < (bounds.minimum ?? -Infinity)
    || value > (bounds.maximum ?? Infinity) || field === "fontWeight" && !Number.isInteger(value)) {
    throw new Error(`Fine Text typography field ${field} has an invalid value.`);
  }
  return { ...typography, [field]: value };
}

function editParameters(operation: unknown, { item }: NleComponentAuthoringContext): TextFineParameters {
  if (operation === null || typeof operation !== "object" || Array.isArray(operation)) {
    throw new Error(`Fine Text ${item.id} edit must be an object.`);
  }
  const edit = operation as Readonly<Record<string, unknown>>;
  const parameters = item.parameters;
  assertTextFineParameters(parameters);
  let next: TextFineParameters;
  switch (edit.kind) {
    case "text.replace":
      next = editTextFineDocument(parameters, edit.before, edit.replacements);
      break;
    case "placement.align": {
      const { value } = edit;
      const placement = parameters.placement;
      if (placement.kind === "flow" && value === "justify") {
        next = { ...parameters, placement: { ...placement, inlineAlign: value } };
      } else if (value === "left" || value === "center" || value === "right") {
        if (placement.kind === "paragraph") next = { ...parameters, placement: { ...placement, align: value } };
        else if (placement.kind === "flow") next = { ...parameters, placement: { ...placement, inlineAlign: value } };
        else throw new Error(`Fine Text ${item.id} placement does not support alignment.`);
      } else {
        throw new Error(`Fine Text ${item.id} alignment is invalid.`);
      }
      break;
    }
    case "placement.resize": {
      const { axis, value } = edit;
      const placement = parameters.placement;
      if (placement.kind === "paragraph" || (axis !== "width" && axis !== "height") || typeof value !== "number") {
        throw new Error(`Fine Text ${item.id} placement edit requires a dimension and size.`);
      }
      next = { ...parameters, placement: { ...placement, size: { ...placement.size, [axis]: value } } };
      break;
    }
    case "typography.set":
      next = { ...parameters, typography: editTypography(parameters.typography, String(edit.field), edit.value) };
      break;
    case "italic.set": {
      if (typeof edit.value !== "boolean") throw new Error(`Fine Text ${item.id} italic edit is invalid.`);
      next = { ...parameters, typography: { ...parameters.typography, fontStyle: edit.value ? "italic" : "normal" } };
      break;
    }
    case "fonts.set": {
      const { value } = edit;
      if (!Array.isArray(value)) throw new Error(`Fine Text ${item.id} requires an ordered font list.`);
      const { fonts: _fonts, ...typography } = parameters.typography;
      next = { ...parameters, typography: value.length === 0 ? typography : { ...typography, fonts: [...value] } };
      break;
    }
    case "paint.set":
      next = { ...parameters, paints: editTextPaint(parameters.paints, edit.layer, edit.field, edit.value) };
      break;
    case "backdrop.set":
      next = { ...parameters, backdrop: editTextBackdrop(parameters.backdrop, edit.field, edit.value) };
      break;
    case "decoration.set": {
      const { decoration, ...rest } = parameters;
      const { line, value } = edit;
      if (typeof value !== "boolean" || (line !== "underline" && line !== "line-through")) {
        throw new Error(`Fine Text ${item.id} decoration edit is invalid.`);
      }
      const lines = new Set(decoration?.line.split(" "));
      if (value) lines.add(line);
      else lines.delete(line);
      const combined = htmlTextDecorationLines.find(candidate => {
        const parts = candidate.split(" ");
        return parts.length === lines.size && parts.every(part => lines.has(part));
      });
      const { offsetPx, ...paint } = decoration ?? {
        color: textFillColor(parameters.paints), thicknessPx: Math.max(1, (parameters.typography.fontSizePx ?? 16) * 0.05),
      };
      next = combined === undefined ? rest : { ...rest, decoration: {
        ...paint, line: combined, ...(lines.has("underline") && offsetPx !== undefined ? { offsetPx } : {}),
      } };
      break;
    }
    default:
      throw new Error(`Fine Text ${item.id} edit is unavailable.`);
  }
  assertTextFineParameters(next);
  return next;
}

const authoring = createNleAuthoringContribution({ package: packageName, components: [
  { component, editParameters },
  { component: captionComponent, editParameters: editCaptionParameters },
] });
const definition = { kind: nleComponentDefinitionKind, package: packageName, components: [
  {
    component, role: "text",
    sourceTime: parameters => {
      assertTextFineParameters(parameters);
      return { kind: textFineHasMotion(parameters) ? "timed" : "constant" };
    },
    readText: parameters => {
      assertTextFineParameters(parameters);
      return plainText(parameters.children);
    },
  },
  {
    component: captionComponent, role: "subtitle",
    parameterGroups: [captionStyleGroup],
    sourceTime: captionSourceTime,
    readText: readCaptionText,
  },
] } satisfies NleComponentDefinitionContribution;
const inspectorContribution = createNleInspectorPresentationContribution({
  package: packageName,
  components: [
    { component, title: "文本", project: inspector },
    { component: captionComponent, title: "字幕", project: captionInspector },
  ],
});
const render = {
  components: [
    { symbol: component.symbol, prepare: renderTextFine },
    { symbol: captionComponent.symbol, prepare: renderCaption },
  ],
} satisfies NleRenderContribution;

const starter: TextFineParameters = {
  typography: { fonts: ["system-ui", "sans-serif"], fontSizePx: 64, fontWeight: 700, lineHeight: 1.15,
    letterSpacingPx: 0, wordSpacingPx: 0 },
  paints: [{ kind: "fill", paint: { kind: "solid", color: "#ffffff" } }],
  children: [{ kind: "text", id: "text", text: "Title" }],
  placement: { kind: "paragraph", align: "center" },
};

export const hypitPackage = {
  package: packageName,
  contributions: [
    ...[authoring, definition, inspectorContribution].map(value => ({ kind: value.kind, value })),
    { kind: "hypit.nle-render", value: render },
  ],
  catalog: [
    {
      id: "text", kind: "hypit.nle-component", title: "Fine Text", value: {
        component, parameters: starter,
        layout: ({ width, height }: NleCanvas) => {
          const boxWidth = width * 0.8;
          const boxHeight = Math.min(width, height) * 0.1;
          return { x: (width - boxWidth) / 2, y: (height - boxHeight) / 2, width: boxWidth, height: boxHeight, fit: "contain" as const };
        },
        duration: { ticks: "3", timeBase: { numerator: 1, denominator: 1 } },
      },
    },
    captionCatalogEntry,
  ],
};
