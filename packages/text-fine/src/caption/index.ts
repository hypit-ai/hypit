import { randomUUID } from "node:crypto";
import { compareExactTemporalValues } from "@hypit/temporal";
import type { NleCanvas, PackageSymbol } from "@hypit/nle";
import type { NleComponentPicture, NleComponentPreparation } from "@hypit/nle/delivery";
import type {
  NleComponentAuthoringContext,
  NleInspectorFieldDraft,
  NleInspectorFormDraft,
  NleInspectorText,
} from "@hypit/nle/surface";

type NleInspectorRowDraft = NonNullable<NleInspectorFormDraft["collections"]>[number]["rows"][number];
import { compileCaptionFine, validateCaptionLineLimit } from "./component.js";
import { captionStylePresets } from "./presets.js";
import { editStyle, styleInspector } from "./style-inspector.js";
import {
  captionPartsForRuns,
  captionText,
  editCaptionParts,
  isCaptionSeparator,
  readCaptionContent,
  type CaptionContentDocument,
} from "./content.js";
import { validateCaptionSegmentTime, type CaptionSegmentTiming } from "./timing.js";

export const captionComponent = { package: "@hypit.text/text-fine", symbol: "caption" } satisfies PackageSymbol;
export const captionStyleGroup = { id: "style" } as const;
const captionDuration = { ticks: "2", timeBase: { numerator: 1, denominator: 1 } } as const;

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

export function captionStyle(parameters: unknown): Record<string, unknown> {
  const input = record(parameters, "Fine Caption parameters");
  const fields = Object.keys(input);
  if (fields.length !== 2 || !fields.includes("caption") || !fields.includes("style")) {
    throw new Error("Fine Caption parameters require caption and style.");
  }
  return record(input.style, "Fine Caption style");
}

export function readCaptionText(parameters: unknown): string {
  const input = record(parameters, "Fine Caption parameters");
  return captionText(readCaptionContent(input.caption, "Fine Caption").parts);
}

export function captionSourceTime(parameters: unknown): { readonly kind: "timed" } {
  const input = record(parameters, "Fine Caption parameters");
  const { parts } = readCaptionContent(input.caption, "Fine Caption");
  validateCaptionLineLimit(parts, captionStyle(parameters));
  return { kind: "timed" };
}

function formatIndexed(template: string, index: number): string {
  return template.replaceAll("{index}", String(index));
}

export function captionInspector(context: NleComponentAuthoringContext, text: NleInspectorText): NleInspectorFormDraft {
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
      id, label: boundaryLabel, control: "text",
      value: captionText(trailing ? parts.slice(segment.end) : parts.slice(segment.from, segment.start)),
      operation: value => ({ kind: "segment.separator.set", id: segment.id, trailing, value }),
    });
    const rowFields: NleInspectorFieldDraft[] = [
      {
        id: textField, label: formatIndexed(text("caption.segment.content", "Segment {index} text"), segmentNumber), control: "multiline", value: captionText(parts.slice(segment.start, segment.end)),
        textOperation: edit => ({ kind: "segment.text.edit", id: segment.id, edit }),
      },
      {
        id: range, label: formatIndexed(text("caption.segment.timing", "Segment {index} timing"), segmentNumber), control: "exact-time-range", value: segment.timing ?? null,
        timeRangeOperation: value => ({ kind: "segment.timing.set", id: segment.id, value }),
      },
      ...(first ? [] : [boundary(separator, formatIndexed(text("caption.segment.leadingSpace", "Space before segment {index}"), segmentNumber), false)]),
      {
        id: moveBefore, label: formatIndexed(text("caption.segment.reorder", "Reorder segment {index}"), segmentNumber), control: "text", value: "",
        operation: before => ({ kind: "segment.move", id: segment.id, before }),
      },
      ...(last ? [
        {
          id: append, label: text("caption.segment.append", "Add segment"), control: "text", value: "",
          operation: content => ({ kind: "segment.append", id: segment.id, content }),
        } satisfies NleInspectorFieldDraft,
        boundary(trailingSeparator, text("caption.segment.trailingSpace", "Trailing space"), true),
      ] : []),
    ];
    return {
      id: segment.id, label,
      timedText: {
        text: textField, range, moveBefore,
        ...(first ? {} : { separator }),
        ...(last ? { append, trailingSeparator } : {}),
      },
      fields: rowFields,
      actions: first ? [] : [{
        id: "remove", label: formatIndexed(text("caption.segment.remove", "Delete segment {index}"), segmentNumber), icon: "trash" as const,
        operation: () => ({ kind: "segment.remove", id: segment.id }),
      }],
    };
  });
  const style = styleInspector(captionStyle(context.item.parameters), text, context.item.assets);
  return {
    ...style,
    fields: [
      { id: "style-source", label: text("caption.styleSource", "Style"), control: "managed-parameter", value: "", parameterGroup: captionStyleGroup },
      ...style.fields,
    ],
    collections: [{ id: "caption-times", label: text("caption.segments", "Segments"), display: "timed-text", rows }],
  };
}

export function editCaptionParameters(operation: unknown, context: NleComponentAuthoringContext): Record<string, unknown> {
  const parameters = structuredClone(record(context.item.parameters, `Caption ${context.item.id} parameters`));
  const selected = record(operation, `Caption ${context.item.id} operation`);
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

export function renderCaption(item: NleComponentPreparation): NleComponentPicture {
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

function captionDefaultPlacement({ width, height }: NleCanvas) {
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

function makeCaptionCatalogEntry(
  id: string,
  title: string,
  titleMessage: string,
  style: Readonly<Record<string, unknown>>,
) {
  return {
    id,
    title,
    titleMessage,
    kind: "hypit.nle-component" as const,
    value: {
      component: captionComponent,
      duration: captionDuration,
      placement: captionDefaultPlacement,
      parameters: {
        caption: {
          parts: [{ text: "Subtitle", segment: "segment" }],
          timings: { segment: { start: { ...captionDuration, ticks: "0" }, end: captionDuration } },
        },
        style: structuredClone(style),
      },
    },
  };
}

export const captionCatalogEntry = makeCaptionCatalogEntry("caption", "Caption", "caption.title", {
  motionRate: { numerator: 30, denominator: 1 },
  typography: { fonts: ["system-ui", "sans-serif"], fontSizePx: 58, fontWeight: 800, lineHeight: 1.05, letterSpacingPx: 0 },
  color: "#ffffff",
});

export const captionCatalogEntries = [
  captionCatalogEntry,
  makeCaptionCatalogEntry("caption-outline", "Clean Outline", "caption.preset.outline", captionStylePresets.cleanOutline),
  makeCaptionCatalogEntry("caption-pill", "Dark Pill", "caption.preset.pill", captionStylePresets.pillBar),
  makeCaptionCatalogEntry("caption-pop", "Word Pop", "caption.preset.pop", captionStylePresets.wordPop),
  makeCaptionCatalogEntry("caption-wipe", "Karaoke Wipe", "caption.preset.wipe", captionStylePresets.karaokeWipe),
] as const;
