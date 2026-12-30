import { randomUUID } from "node:crypto";
import { compareExactTemporalValues } from "@hypit/temporal";
import type { HypitComponentLocalization, HypitComponentModule, LocalizedLabel } from "@hypit/project";
import type { NleCanvas, NlePicturePlacement } from "../../index.js";
import {
  collectFontSlotPaths,
  nleRenderContributionKind,
  type NleComponentPicture,
  type NleComponentPreparation,
  type NleRenderContribution,
  type NleTextTypography,
} from "../../delivery/index.js";
import {
  createNleAuthoringContribution,
  createNleInspectorPresentationContribution,
  nleComponentDefinitionKind,
  type NleComponentAuthoringContext,
  type NleComponentDefinitionContribution,
  type NleInspectorFieldDraft,
  type NleInspectorFormDraft,
  type NleInspectorText,
} from "../../surface/index.js";
import {
  deepMergeParameters,
  finalizeLocalizationBag,
  mergeComponentLocalizations,
  nleComponentSpecKind,
  normalizeDuration,
  resolveTitleBinding,
  type HypitSdkDescriptor,
  type LocalizationBag,
  type NleComponentSpecContribution,
  type SdkDuration,
} from "../define.js";
import { editTextBackdrop, editTextPaint, textBackdropControls, textFillColor, textPaintControls } from "./appearance.js";
import { editTextFineDocument, plainText } from "./document.js";
import { assertTextFineParameters, textFineHasMotion } from "./parameters.js";
import { renderTextFine } from "./render.js";
import { textDecorationLines, type TextFineParameters } from "./types.js";
import { compileCaptionFine, validateCaptionLineLimit } from "./caption/component.js";
import {
  captionPartsForRuns,
  captionText,
  editCaptionParts,
  isCaptionSeparator,
  readCaptionContent,
  type CaptionContentDocument,
} from "./caption/content.js";
import { editStyle, styleInspector } from "./caption/style-inspector.js";
import { validateCaptionSegmentTime, type CaptionSegmentTiming } from "./caption/timing.js";

export type * from "./types.js";
export { captionStylePresets, type CaptionStylePresetName } from "./caption/presets.js";

type NleInspectorRowDraft = NonNullable<NleInspectorFormDraft["collections"]>[number]["rows"][number];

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

function textInspector({ item }: NleComponentAuthoringContext, text: NleInspectorText): NleInspectorFormDraft {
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
      target.push({
        id: field,
        value,
        ...spec,
        label: text(key, fallback),
        operation: next => ({ kind: "typography.set", field, value: next }),
      });
    }
  };
  addMetric("fontSizePx");
  addMetric("fontWeight");
  const decorationLines = style.decoration?.line.split(" ") ?? [];
  fields.push(
    {
      id: "bold", label: text("text.bold", "Bold"), control: "boolean", value: (typography.fontWeight ?? 400) >= 700,
      operation: value => ({ kind: "typography.set", field: "fontWeight", value: value === true ? 700 : 400 }),
    },
    {
      id: "italic", label: text("text.italic", "Italic"), control: "boolean",
      value: typography.fontStyle !== undefined && typography.fontStyle !== "normal",
      operation: value => ({ kind: "italic.set", value }),
    },
    {
      id: "underline", label: text("text.underline", "Underline"), control: "boolean",
      value: decorationLines.includes("underline"),
      operation: value => ({ kind: "decoration.set", line: "underline", value }),
    },
    {
      id: "strikethrough", label: text("text.strikethrough", "Strikethrough"), control: "boolean",
      value: decorationLines.includes("line-through"),
      operation: value => ({ kind: "decoration.set", line: "line-through", value }),
    },
  );
  const alignments = alignmentDefs.map(({ value, key, fallback, icon }) => ({ value, label: text(key, fallback), icon }));
  const justify = { value: justifyDef.value, label: text(justifyDef.key, justifyDef.fallback), icon: justifyDef.icon };
  if (placement.kind === "paragraph" || placement.kind === "flow") {
    fields.push({
      id: "align", label: text("text.align", "Alignment"), control: "select", display: "segments",
      value: placement.kind === "paragraph" ? placement.align : placement.inlineAlign,
      options: placement.kind === "paragraph" ? alignments : [...alignments, justify],
      operation: value => ({ kind: "placement.align", value }),
    });
  }
  if (placement.kind !== "paragraph") {
    for (const axis of ["width", "height"] as const) {
      fields.push({
        id: axis,
        label: axis === "width" ? text("text.layoutWidth", "Layout width") : text("text.layoutHeight", "Layout height"),
        control: "number",
        minimum: 1,
        value: placement.size[axis],
        operation: value => ({ kind: "placement.resize", axis, value }),
      });
    }
  }

  const spacing: NleInspectorFieldDraft[] = [];
  addMetric("letterSpacingPx", spacing);
  addMetric("wordSpacingPx", spacing);
  addMetric("lineHeight", spacing);
  const paint = textPaintControls(style.paints, text);
  const backdrop = textBackdropControls(text, style.backdrop);
  return {
    fields: [
      {
        id: "body", label: text("text.body", "Body"), control: "multiline", value: plainText(parameters.children),
        textOperation: edit => ({ kind: "text.replace", ...edit }),
      },
      {
        id: "style-source", label: text("text.styleSource", "Style"), control: "managed-parameter", value: "",
        parameterGroup: textStyleGroup,
      },
      ...fields, ...paint.fillFields, ...spacing, ...backdrop.fields, ...paint.effectFields,
    ],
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
    || value > (bounds.maximum ?? Infinity) || (field === "fontWeight" && !Number.isInteger(value))) {
    throw new Error(`Fine Text typography field ${field} has an invalid value.`);
  }
  return { ...typography, [field]: value };
}

function editTextParameters(operation: unknown, { item }: NleComponentAuthoringContext): TextFineParameters {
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
      next = {
        ...parameters,
        style: { ...parameters.style, typography: editTypography(parameters.style.typography, String(edit.field), edit.value) },
      };
      break;
    case "italic.set": {
      if (typeof edit.value !== "boolean") throw new Error(`Fine Text ${item.id} italic edit is invalid.`);
      next = {
        ...parameters,
        style: { ...parameters.style, typography: { ...parameters.style.typography, fontStyle: edit.value ? "italic" : "normal" } },
      };
      break;
    }
    case "fonts.set": {
      const { value } = edit;
      if (!Array.isArray(value)) throw new Error(`Fine Text ${item.id} requires an ordered font list.`);
      const { fonts: _fonts, ...typography } = parameters.style.typography;
      next = {
        ...parameters,
        style: { ...parameters.style, typography: value.length === 0 ? typography : { ...typography, fonts: [...value] } },
      };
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
        color: textFillColor(parameters.style.paints),
        thicknessPx: Math.max(1, (parameters.style.typography.fontSizePx ?? 16) * 0.05),
      };
      next = {
        ...parameters,
        style: combined === undefined ? restStyle : {
          ...restStyle,
          decoration: {
            ...paint,
            line: combined,
            ...(lines.has("underline") && offsetPx !== undefined ? { offsetPx } : {}),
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

const defaultTextStarter: TextFineParameters = {
  style: {
    typography: {
      fonts: ["system-ui", "sans-serif"],
      fontSizePx: 64,
      fontWeight: 700,
      lineHeight: 1.15,
      letterSpacingPx: 0,
      wordSpacingPx: 0,
    },
    paints: [{ kind: "fill", paint: { kind: "solid", color: "#ffffff" } }],
  },
  children: [{ kind: "text", id: "text", text: "Title" }],
  placement: { kind: "paragraph", align: "center" },
};

function defaultTextPlacement({ width, height }: NleCanvas): NlePicturePlacement {
  const boxWidth = width * 0.8;
  const boxHeight = Math.min(width, height) * 0.1;
  return {
    frame: { width: boxWidth, height: boxHeight, fit: "contain" as const },
    transform: { x: (width - boxWidth) / 2, y: (height - boxHeight) / 2 },
  };
}

export type CreateTextComponentOptions = {
  readonly title?: LocalizedLabel;
  readonly duration?: SdkDuration;
  readonly placement?: NlePicturePlacement | ((canvas: NleCanvas) => NlePicturePlacement);
  readonly defaultParameters?: TextFineParameters;
  readonly localization?: HypitComponentLocalization;
};

/** Narrow SDK primitive building a full rich-typography text Component. */
export function createTextComponent(options: CreateTextComponentOptions = {}): HypitSdkDescriptor {
  const defaults = structuredClone(options.defaultParameters ?? defaultTextStarter);
  assertTextFineParameters(defaults);
  const placement = options.placement ?? defaultTextPlacement;
  const duration = normalizeDuration(options.duration, 3);
  const titleLabel = options.title ?? "Text";

  return {
    hypitSdkKind: "component",
    toHypitComponent(componentName: string): HypitComponentModule {
      const locBag: LocalizationBag = new Map();
      const specTitle = resolveTitleBinding("sdk.title", titleLabel, locBag);
      const authoring = createNleAuthoringContribution({
        component: componentName,
        components: [{
          component: componentName,
          declaredAssetSlots: textStyleFontSlots,
          editParameters: editTextParameters,
        }],
      });
      const definition: NleComponentDefinitionContribution = {
        kind: nleComponentDefinitionKind,
        component: componentName,
        components: [{
          component: componentName,
          timeline: "text",
          parameterGroups: [textStyleGroup],
          sourceTime: parameters => {
            assertTextFineParameters(parameters);
            return { kind: textFineHasMotion(parameters) ? "timed" : "constant" };
          },
          readText: parameters => {
            assertTextFineParameters(parameters);
            return plainText(parameters.children);
          },
        }],
      };
      const inspectorContribution = createNleInspectorPresentationContribution({
        component: componentName,
        components: [{
          component: componentName,
          title: specTitle.title,
          ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
          project: textInspector,
        }],
      });
      const render: NleRenderContribution = {
        component: { prepare: renderTextFine },
      };
      const componentSpec: NleComponentSpecContribution = {
        kind: nleComponentSpecKind,
        component: componentName,
        role: "present",
        title: specTitle.title,
        ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
        timeline: "text",
        duration,
        defaultParameters: defaults as unknown as Readonly<Record<string, unknown>>,
        placement,
        normalizeParameters: raw => {
          const merged = deepMergeParameters(defaults as unknown as Readonly<Record<string, unknown>>, raw);
          assertTextFineParameters(merged);
          return merged;
        },
      };
      const localization = mergeComponentLocalizations(finalizeLocalizationBag(locBag), options.localization);
      return {
        component: componentName,
        title: specTitle.title,
        ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
        ...(localization === undefined ? {} : { localization }),
        contributions: [
          { kind: nleComponentSpecKind, value: componentSpec },
          { kind: nleComponentDefinitionKind, value: definition },
          { kind: authoring.kind, value: authoring },
          { kind: inspectorContribution.kind, value: inspectorContribution },
          { kind: nleRenderContributionKind, value: render },
        ],
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Timed Caption component builder
// ---------------------------------------------------------------------------

function recordObject(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function captionStyle(parameters: unknown): Record<string, unknown> {
  const input = recordObject(parameters, "Fine Caption parameters");
  const fields = Object.keys(input);
  if (fields.length !== 2 || !fields.includes("caption") || !fields.includes("style")) {
    throw new Error("Fine Caption parameters require caption and style.");
  }
  return recordObject(input.style, "Fine Caption style");
}

function readCaptionText(parameters: unknown): string {
  const input = recordObject(parameters, "Fine Caption parameters");
  return captionText(readCaptionContent(input.caption, "Fine Caption").parts);
}

function captionSourceTime(parameters: unknown): { readonly kind: "timed" } {
  const input = recordObject(parameters, "Fine Caption parameters");
  const { parts } = readCaptionContent(input.caption, "Fine Caption");
  validateCaptionLineLimit(parts, captionStyle(parameters));
  return { kind: "timed" };
}

function formatIndexed(template: string, index: number): string {
  return template.replaceAll("{index}", String(index));
}

function captionInspector(context: NleComponentAuthoringContext, text: NleInspectorText): NleInspectorFormDraft {
  const { parameters } = context.item;
  const { parts, segments } = readCaptionContent(parameters.caption, `Caption ${context.item.id}`);
  const rows: NleInspectorRowDraft[] = segments.map((segment, index) => {
    const prefix = `segment:${segment.id}`;
    const textField = `${prefix}:text`;
    const range = `${prefix}:range`;
    const separator = `${prefix}:separator`;
    const moveBefore = `${prefix}:move-before`;
    const first = index === 0;
    const last = index === segments.length - 1;
    const append = `${prefix}:append`;
    const trailingSeparator = `${prefix}:trailing-separator`;
    const segmentNumber = index + 1;
    const label = formatIndexed(text("caption.segment", "Segment {index}"), segmentNumber);
    const boundary = (id: string, boundaryLabel: string, trailing: boolean): NleInspectorFieldDraft => ({
      id,
      label: boundaryLabel,
      control: "text",
      value: captionText(trailing ? parts.slice(segment.end) : parts.slice(segment.from, segment.start)),
      operation: value => ({ kind: "segment.separator.set", id: segment.id, trailing, value }),
    });
    const rowFields: NleInspectorFieldDraft[] = [
      {
        id: textField,
        label: formatIndexed(text("caption.segment.content", "Segment {index} text"), segmentNumber),
        control: "multiline",
        value: captionText(parts.slice(segment.start, segment.end)),
        textOperation: edit => ({ kind: "segment.text.edit", id: segment.id, edit }),
      },
      {
        id: range,
        label: formatIndexed(text("caption.segment.timing", "Segment {index} timing"), segmentNumber),
        control: "exact-time-range",
        value: segment.timing ?? null,
        timeRangeOperation: value => ({ kind: "segment.timing.set", id: segment.id, value }),
      },
      ...(first ? [] : [boundary(separator, formatIndexed(text("caption.segment.leadingSpace", "Space before segment {index}"), segmentNumber), false)]),
      {
        id: moveBefore,
        label: formatIndexed(text("caption.segment.reorder", "Reorder segment {index}"), segmentNumber),
        control: "text",
        value: "",
        operation: before => ({ kind: "segment.move", id: segment.id, before }),
      },
      ...(last ? [
        {
          id: append,
          label: text("caption.segment.append", "Add segment"),
          control: "text",
          value: "",
          operation: content => ({ kind: "segment.append", id: segment.id, content }),
        } satisfies NleInspectorFieldDraft,
        boundary(trailingSeparator, text("caption.segment.trailingSpace", "Trailing space"), true),
      ] : []),
    ];
    return {
      id: segment.id,
      label,
      timedText: {
        text: textField,
        range,
        moveBefore,
        ...(first ? {} : { separator }),
        ...(last ? { append, trailingSeparator } : {}),
      },
      fields: rowFields,
      actions: first ? [] : [{
        id: "remove",
        label: formatIndexed(text("caption.segment.remove", "Delete segment {index}"), segmentNumber),
        icon: "trash" as const,
        operation: () => ({ kind: "segment.remove", id: segment.id }),
      }],
    };
  });
  const style = styleInspector(captionStyle(context.item.parameters), text, context.item.assets);
  return {
    ...style,
    fields: [
      { id: "style-source", label: text("caption.styleSource", "Style"), control: "managed-parameter", value: "", parameterGroup: textStyleGroup },
      ...style.fields,
    ],
    collections: [{ id: "caption-times", label: text("caption.segments", "Segments"), display: "timed-text", rows }],
  };
}

function editCaptionParameters(operation: unknown, context: NleComponentAuthoringContext): Record<string, unknown> {
  const parameters = structuredClone(recordObject(context.item.parameters, `Caption ${context.item.id} parameters`));
  const selected = recordObject(operation, `Caption ${context.item.id} operation`);
  const kind = selected.kind;
  if (typeof kind === "string" && ["segment.text.edit", "segment.timing.set", "segment.separator.set",
    "segment.append", "segment.move", "segment.remove"].includes(kind)) {
    const caption = parameters.caption as CaptionContentDocument;
    const label = `Caption ${context.item.id}`;
    const { parts, segments } = readCaptionContent(caption, label);
    const index = segments.findIndex(entry => entry.id === selected.id);
    const segment = segments[index];
    if (segment === undefined) throw new Error(`Caption ${context.item.id} has no segment ${String(selected.id)}.`);
    switch (kind) {
      case "segment.text.edit": {
        const edited = editCaptionParts(parts.slice(segment.start, segment.end), segment.id, selected.edit);
        if (!edited.some(part => part.segment !== undefined)) throw new Error("Caption segment requires visible text.");
        parts.splice(segment.start, segment.end - segment.start, ...edited);
        break;
      }
      case "segment.timing.set": {
        if (selected.value === null) {
          delete caption.timings[segment.id];
          break;
        }
        validateCaptionSegmentTime(selected.value, `${label} segment ${segment.id}`);
        const { start, end } = selected.value as CaptionSegmentTiming;
        const previous = segment.timing;
        caption.timings = {
          ...caption.timings,
          [segment.id]: {
            start: previous && compareExactTemporalValues(start, previous.start) === 0 ? previous.start : start,
            end: previous && compareExactTemporalValues(end, previous.end) === 0 ? previous.end : end,
          },
        };
        break;
      }
      case "segment.separator.set": {
        if (!isCaptionSeparator(selected.value) || typeof selected.trailing !== "boolean"
          || (selected.trailing ? index !== segments.length - 1 : index === 0)) {
          throw new Error("Caption separator requires whitespace at an editable boundary.");
        }
        const [from, to] = selected.trailing ? [segment.end, parts.length] : [segment.from, segment.start];
        if (captionText(parts.slice(from, to)) !== selected.value) {
          parts.splice(from, to - from, ...(selected.value === "" ? [] : [{ text: selected.value }]));
        }
        break;
      }
      case "segment.append": {
        if (index !== segments.length - 1 || typeof selected.content !== "string") {
          throw new Error("Caption append requires text at the end of the list.");
        }
        const added = captionPartsForRuns([{ text: selected.content }], `segment-${randomUUID()}`);
        if (!added.some(part => part.segment !== undefined)) throw new Error("Caption segment requires visible text.");
        parts.push(...added);
        break;
      }
      case "segment.move": {
        const before = selected.before === "" ? segments.length : segments.findIndex(row => row.id === selected.before);
        if (before < 0) throw new Error("Caption segment move requires an existing destination.");
        const destination = before > index ? before - 1 : before;
        if (destination === index) break;
        const bodies = segments.map(row => parts.slice(row.start, row.end));
        const [moved] = bodies.splice(index, 1);
        bodies.splice(destination, 0, moved!);
        caption.parts = [
          ...segments.flatMap((row, slot) => [...parts.slice(row.from, row.start), ...bodies[slot]!]),
          ...parts.slice(segments.at(-1)!.end),
        ];
        break;
      }
      case "segment.remove":
        if (index === 0) throw new Error("Caption requires its first segment.");
        parts.splice(segment.from, segment.end - segment.from);
        delete caption.timings[segment.id];
        break;
    }
    readCaptionContent(caption, label);
    validateCaptionLineLimit(caption.parts, captionStyle(parameters));
    return parameters;
  }
  parameters.style = editStyle(selected, captionStyle(parameters), context.item.id);
  const captionDoc = parameters.caption as CaptionContentDocument;
  validateCaptionLineLimit(captionDoc.parts, parameters.style as Record<string, unknown>);
  return parameters;
}

function renderCaption(item: NleComponentPreparation): NleComponentPicture {
  return compileCaptionFine(
    {
      id: `${item.id}:source`,
      parameters: item.parameters,
      ...(item.frame === undefined ? {} : { frame: item.frame }),
    },
    {
      assets: item.resources.assets,
      resolveFontAsset: item.resources.resolveFontAsset,
      rootFontSlot: "style.font",
    },
  );
}

function defaultCaptionPlacement({ width, height }: NleCanvas): NlePicturePlacement {
  const boxWidth = width * 0.86;
  const boxHeight = Math.round(Math.min(width, height) * 0.22);
  return {
    frame: {
      width: boxWidth,
      height: boxHeight,
      fit: "contain" as const,
      contentX: 0.5,
      contentY: 1,
    },
    transform: {
      x: (width - boxWidth) / 2,
      y: height * 0.88 - boxHeight,
    },
  };
}

const defaultCaptionStyle: Readonly<Record<string, unknown>> = {
  motionRate: { numerator: 30, denominator: 1 },
  typography: { fonts: ["system-ui", "sans-serif"], fontSizePx: 58, fontWeight: 800, lineHeight: 1.05, letterSpacingPx: 0 },
  color: "#ffffff",
};

export type CreateCaptionComponentOptions = {
  readonly title?: LocalizedLabel;
  readonly duration?: SdkDuration;
  readonly placement?: NlePicturePlacement | ((canvas: NleCanvas) => NlePicturePlacement);
  readonly defaultStyle?: Readonly<Record<string, unknown>>;
  readonly localization?: HypitComponentLocalization;
};

/** Narrow SDK primitive building a timed-segment Caption Component. */
export function createCaptionComponent(options: CreateCaptionComponentOptions = {}): HypitSdkDescriptor {
  const duration = normalizeDuration(options.duration, 2);
  const placement = options.placement ?? defaultCaptionPlacement;
  const titleLabel = options.title ?? "Caption";
  const defaultParameters: Readonly<Record<string, unknown>> = {
    caption: {
      parts: [{ text: "Subtitle", segment: "segment" }],
      timings: { segment: { start: { ...duration, ticks: "0" }, end: duration } },
    },
    style: structuredClone(options.defaultStyle ?? defaultCaptionStyle),
  };

  return {
    hypitSdkKind: "component",
    toHypitComponent(componentName: string): HypitComponentModule {
      const locBag: LocalizationBag = new Map();
      const specTitle = resolveTitleBinding("sdk.title", titleLabel, locBag);
      const authoring = createNleAuthoringContribution({
        component: componentName,
        components: [{
          component: componentName,
          declaredAssetSlots: textStyleFontSlots,
          editParameters: editCaptionParameters,
        }],
      });
      const definition: NleComponentDefinitionContribution = {
        kind: nleComponentDefinitionKind,
        component: componentName,
        components: [{
          component: componentName,
          timeline: "text",
          parameterGroups: [textStyleGroup],
          sourceTime: captionSourceTime,
          readText: readCaptionText,
        }],
      };
      const inspectorContribution = createNleInspectorPresentationContribution({
        component: componentName,
        components: [{
          component: componentName,
          title: specTitle.title,
          ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
          project: captionInspector,
        }],
      });
      const render: NleRenderContribution = {
        component: { prepare: renderCaption },
      };
      const componentSpec: NleComponentSpecContribution = {
        kind: nleComponentSpecKind,
        component: componentName,
        role: "present",
        title: specTitle.title,
        ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
        timeline: "text",
        duration,
        defaultParameters,
        placement,
        normalizeParameters: raw => {
          const next = {
            caption: Object.hasOwn(raw, "caption") ? structuredClone(raw.caption) : structuredClone(defaultParameters.caption),
            style: Object.hasOwn(raw, "style") ? structuredClone(raw.style) : structuredClone(defaultParameters.style),
          };
          captionSourceTime(next);
          return next;
        },
      };
      const localization = mergeComponentLocalizations(finalizeLocalizationBag(locBag), options.localization);
      return {
        component: componentName,
        title: specTitle.title,
        ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
        ...(localization === undefined ? {} : { localization }),
        contributions: [
          { kind: nleComponentSpecKind, value: componentSpec },
          { kind: nleComponentDefinitionKind, value: definition },
          { kind: authoring.kind, value: authoring },
          { kind: inspectorContribution.kind, value: inspectorContribution },
          { kind: nleRenderContributionKind, value: render },
        ],
      };
    },
  };
}
