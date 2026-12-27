import type { NleCanvas, PackageSymbol } from "@hypit/nle";
import { collectFontSlotPaths, type NleRenderContribution, type NleTextTypography } from "@hypit/nle/delivery";
import {
  createNleAuthoringContribution,
  createNleInspectorPresentationContribution,
  nleComponentDefinitionKind,
  type NleComponentDefinitionContribution,
  type NleComponentAuthoringContext,
  type NleInspectorFieldDraft,
  type NleInspectorFormDraft,
  type NleInspectorText,
} from "@hypit/nle/surface";
import { editTextBackdrop, editTextPaint, textBackdropControls, textFillColor, textPaintControls } from "./appearance.js";
import { editTextFineDocument, plainText } from "./document.js";
import { textFineLocalization } from "./localization.js";
import { assertTextFineParameters, textFineHasMotion } from "./parameters.js";
import { renderTextFine } from "./render.js";
import { textDecorationLines, type TextFineParameters } from "./types.js";
import {
  captionCatalogEntries,
  captionComponent,
  captionInspector,
  captionSourceTime,
  captionStyleGroup,
  editCaptionParameters,
  readCaptionText,
  renderCaption,
} from "./caption/index.js";

export type * from "./types.js";

const packageName = "@hypit.core/text-fine";
const component = { package: packageName, symbol: "fine" } satisfies PackageSymbol;
const textStyleGroup = { id: "style" } as const;
const textStyleFontSlots = [{ slot: "style.font", kinds: ["font"] }] as const;

const typographyFields = {
  fontSizePx: { key: "text.fontSize", fallback: "Font size", control: "number", minimum: 1 },
  fontWeight: { key: "text.fontWeight", fallback: "Weight", control: "number", minimum: 1, maximum: 1000, step: 1 },
  letterSpacingPx: { key: "text.letterSpacing", fallback: "Letter spacing", control: "number", step: 0.1 },
  lineHeight: { key: "text.lineHeight", fallback: "Line height", control: "number", minimum: 0.01, step: 0.01 },
  wordSpacingPx: { key: "text.wordSpacing", fallback: "Word spacing", control: "number", step: 0.1 },
} as const;

const styleButtons = [
  { field: "bold", icon: "bold" },
  { field: "italic", icon: "italic" },
  { field: "underline", icon: "underline" },
  { field: "strikethrough", icon: "strikethrough" },
] as const;
const alignmentDefs = [
  { value: "left", key: "text.align.left", fallback: "Align left", icon: "align-left" },
  { value: "center", key: "text.align.center", fallback: "Center", icon: "align-center" },
  { value: "right", key: "text.align.right", fallback: "Align right", icon: "align-right" },
] as const;
const justifyDef = { value: "justify", key: "text.align.justify", fallback: "Justify", icon: "align-justify" } as const;

function inspector({ item }: NleComponentAuthoringContext, text: NleInspectorText): NleInspectorFormDraft {
  const parameters = item.parameters;
  assertTextFineParameters(parameters);
  const { style, placement } = parameters;
  const { typography } = style;
  const fields: NleInspectorFieldDraft[] = [{
    id: "fonts",
    label: text("text.fonts", "Font"),
    control: "font-stack",
    fontAssetSlot: "style.font",
    value: {
      assets: collectFontSlotPaths(item.assets, "style.font"),
      families: typography.fonts ?? [],
    },
    fontOperation: families => ({ kind: "fonts.set", value: families }),
  }];
  const addMetric = (field: keyof typeof typographyFields, target = fields) => {
    const value = typography[field] ?? (field === "letterSpacingPx" || field === "wordSpacingPx" ? 0 : undefined);
    if (value !== undefined) {
      const { key, fallback, ...spec } = typographyFields[field];
      target.push({ id: field, value, ...spec, label: text(key, fallback),
        operation: next => ({ kind: "typography.set", field, value: next }) });
    }
  };
  addMetric("fontSizePx");
  addMetric("fontWeight");
  const decorationLines = style.decoration?.line.split(" ") ?? [];
  fields.push(
    { id: "bold", label: text("text.bold", "Bold"), control: "boolean", value: (typography.fontWeight ?? 400) >= 700,
      operation: value => ({ kind: "typography.set", field: "fontWeight", value: value === true ? 700 : 400 }) },
    { id: "italic", label: text("text.italic", "Italic"), control: "boolean", value: typography.fontStyle !== undefined && typography.fontStyle !== "normal",
      operation: value => ({ kind: "italic.set", value }) },
    { id: "underline", label: text("text.underline", "Underline"), control: "boolean", value: decorationLines.includes("underline"),
      operation: value => ({ kind: "decoration.set", line: "underline", value }) },
    { id: "strikethrough", label: text("text.strikethrough", "Strikethrough"), control: "boolean", value: decorationLines.includes("line-through"),
      operation: value => ({ kind: "decoration.set", line: "line-through", value }) },
  );
  const alignments = alignmentDefs.map(({ value, key, fallback, icon }) => ({ value, label: text(key, fallback), icon }));
  const justify = { value: justifyDef.value, label: text(justifyDef.key, justifyDef.fallback), icon: justifyDef.icon };
  if (placement.kind === "paragraph" || placement.kind === "flow") fields.push({
    id: "align", label: text("text.align", "Alignment"), control: "select", display: "segments",
    value: placement.kind === "paragraph" ? placement.align : placement.inlineAlign,
    options: placement.kind === "paragraph" ? alignments : [...alignments, justify],
    operation: value => ({ kind: "placement.align", value }),
  });
  if (placement.kind !== "paragraph") for (const axis of ["width", "height"] as const) {
    fields.push({ id: axis, label: axis === "width" ? text("text.layoutWidth", "Layout width") : text("text.layoutHeight", "Layout height"), control: "number",
      minimum: 1, value: placement.size[axis],
      operation: value => ({ kind: "placement.resize", axis, value }) });
  }

  const spacing: NleInspectorFieldDraft[] = [];
  addMetric("letterSpacingPx", spacing);
  addMetric("wordSpacingPx", spacing);
  addMetric("lineHeight", spacing);
  const paint = textPaintControls(style.paints, text);
  const backdrop = textBackdropControls(text, style.backdrop);
  return {
    fields: [{
      id: "body", label: text("text.body", "Body"), control: "multiline", value: plainText(parameters.children),
      textOperation: edit => ({ kind: "text.replace", ...edit }),
    }, {
      id: "style-source", label: text("text.styleSource", "Style"), control: "managed-parameter", value: "",
      parameterGroup: textStyleGroup,
    }, ...fields, ...paint.fillFields, ...spacing, ...backdrop.fields, ...paint.effectFields],
    groups: [
      { id: "spacing", label: text("text.spacing", "Spacing"), fields: spacing.map(field => field.id), collapsed: true },
      backdrop.group,
      ...paint.groups,
    ],
    toggleRows: [{ label: text("text.fontStyle", "Style"), buttons: styleButtons }],
    pairs: [
      ...(placement.kind === "paragraph" ? [] :
        [{ label: text("text.layoutSize", "Layout size"), fields: ["width", "height"], prefixes: ["W", "H"] }] as const),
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
      next = { ...parameters, style: { ...parameters.style, typography: editTypography(parameters.style.typography, String(edit.field), edit.value) } };
      break;
    case "italic.set": {
      if (typeof edit.value !== "boolean") throw new Error(`Fine Text ${item.id} italic edit is invalid.`);
      next = { ...parameters, style: { ...parameters.style, typography: { ...parameters.style.typography, fontStyle: edit.value ? "italic" : "normal" } } };
      break;
    }
    case "fonts.set": {
      const { value } = edit;
      if (!Array.isArray(value)) throw new Error(`Fine Text ${item.id} requires an ordered font list.`);
      const { fonts: _fonts, ...typography } = parameters.style.typography;
      next = { ...parameters, style: { ...parameters.style, typography: value.length === 0 ? typography : { ...typography, fonts: [...value] } } };
      break;
    }
    case "paint.set":
      next = { ...parameters, style: { ...parameters.style, paints: editTextPaint(parameters.style.paints, edit.layer, edit.field, edit.value) } };
      break;
    case "backdrop.set": {
      const nextBackdrop = editTextBackdrop(parameters.style.backdrop, edit.field, edit.value);
      const { backdrop: _prev, ...restStyle } = parameters.style;
      next = { ...parameters, style: nextBackdrop === undefined ? restStyle : { ...restStyle, backdrop: nextBackdrop } };
      break;
    }
    case "decoration.set": {
      const { decoration, ...restStyle } = parameters.style;
      const { line, value } = edit;
      if (typeof value !== "boolean" || (line !== "underline" && line !== "line-through")) {
        throw new Error(`Fine Text ${item.id} decoration edit is invalid.`);
      }
      const lines = new Set(decoration?.line.split(" "));
      if (value) lines.add(line);
      else lines.delete(line);
      const combined = textDecorationLines.find(candidate => {
        const parts = candidate.split(" ");
        return parts.length === lines.size && parts.every(part => lines.has(part));
      });
      const { offsetPx, ...paint } = decoration ?? {
        color: textFillColor(parameters.style.paints), thicknessPx: Math.max(1, (parameters.style.typography.fontSizePx ?? 16) * 0.05),
      };
      next = {
        ...parameters,
        style: combined === undefined ? restStyle : {
          ...restStyle,
          decoration: {
            ...paint, line: combined, ...(lines.has("underline") && offsetPx !== undefined ? { offsetPx } : {}),
          },
        },
      };
      break;
    }
    default:
      throw new Error(`Fine Text ${item.id} edit is unavailable.`);
  }
  assertTextFineParameters(next);
  return next;
}

const authoring = createNleAuthoringContribution({ package: packageName, components: [
  { component, declaredAssetSlots: textStyleFontSlots, editParameters },
  { component: captionComponent, declaredAssetSlots: textStyleFontSlots, editParameters: editCaptionParameters },
] });
const definition = { kind: nleComponentDefinitionKind, package: packageName, components: [
  {
    component, timeline: "text",
    parameterGroups: [textStyleGroup],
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
    component: captionComponent, timeline: "text",
    parameterGroups: [captionStyleGroup],
    sourceTime: captionSourceTime,
    readText: readCaptionText,
  },
] } satisfies NleComponentDefinitionContribution;
const inspectorContribution = createNleInspectorPresentationContribution({
  package: packageName,
  components: [
    { component, title: "Text", titleMessage: "text.title", project: inspector },
    { component: captionComponent, title: "Caption", titleMessage: "caption.title", project: captionInspector },
  ],
});
const render = {
  components: [
    { symbol: component.symbol, prepare: renderTextFine },
    { symbol: captionComponent.symbol, prepare: renderCaption },
  ],
} satisfies NleRenderContribution;

const starter: TextFineParameters = {
  style: {
    typography: { fonts: ["system-ui", "sans-serif"], fontSizePx: 64, fontWeight: 700, lineHeight: 1.15,
      letterSpacingPx: 0, wordSpacingPx: 0 },
    paints: [{ kind: "fill", paint: { kind: "solid", color: "#ffffff" } }],
  },
  children: [{ kind: "text", id: "text", text: "Title" }],
  placement: { kind: "paragraph", align: "center" },
};

export const hypitPackage = {
  package: packageName,
  localization: textFineLocalization,
  contributions: [
    ...[authoring, definition, inspectorContribution].map(value => ({ kind: value.kind, value })),
    { kind: "hypit.nle-render", value: render },
  ],
  catalog: [
    {
      id: "text", kind: "hypit.nle-component", title: "Text", titleMessage: "text.title", value: {
        component, parameters: starter,
        placement: ({ width, height }: NleCanvas) => {
          const boxWidth = width * 0.8;
          const boxHeight = Math.min(width, height) * 0.1;
          return {
            frame: { width: boxWidth, height: boxHeight, fit: "contain" as const },
            transform: { x: (width - boxWidth) / 2, y: (height - boxHeight) / 2 },
          };
        },
        duration: { ticks: "3", timeBase: { numerator: 1, denominator: 1 } },
      },
    },
    ...captionCatalogEntries,
  ],
};
