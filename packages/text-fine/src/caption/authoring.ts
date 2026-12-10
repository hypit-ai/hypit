import type { NleCanvas, NleComponentItem, NleParameterRecord, NlePictureLayout } from "@hypit/nle";
import { componentItem, projectSourceRange } from "@hypit/nle/authoring";
import { compareExactTemporalValues as compare, subtractExactTemporalValues as subtract, type ExactTemporalValue } from "@hypit/temporal/algebra";
import { captionPartsForRuns, type CaptionAttribute } from "./content.js";
import { planCaptionCues, type PlanCaptionCuesOptions, type PlannedCaptionCue, type TimedCaptionToken } from "./planner.js";
import { captionStylePresets, type CaptionStylePresetName } from "./presets.js";
import type { CaptionSegmentTiming } from "./timing.js";

const component = { package: "@hypit/text-fine", symbol: "caption" } as const;

export { captionStylePresets, type CaptionStylePresetName } from "./presets.js";
export {
  captionExactTime,
  planCaptionCues,
  type PlanCaptionCuesOptions,
  type PlannedCaptionCue,
  type PlannedCaptionToken,
  type TimedCaptionInputTime,
  type TimedCaptionToken,
} from "./planner.js";

export type CaptionScriptWord = {
  readonly separatorBefore: string;
  readonly text: string;
  readonly attributes: readonly CaptionAttribute[];
};

export type CaptionScriptUnit = {
  readonly id: string;
  readonly window: { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue };
  readonly words: readonly CaptionScriptWord[];
};

export type CaptionScriptCue = {
  readonly id: string;
  readonly role?: string;
  readonly window: { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue };
  readonly units: readonly CaptionScriptUnit[];
};

export function captionItemFromScriptCue(
  cue: CaptionScriptCue,
  placement: Parameters<typeof projectSourceRange>[1],
  options: {
    readonly id: string;
    readonly documentId: string;
    readonly picture: Parameters<typeof componentItem>[0]["picture"];
    readonly style?: Readonly<Record<string, unknown>>;
    readonly styleRecordId?: string;
    readonly window?: { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue };
  },
) {
  const { id, documentId, picture, style, styleRecordId, window = cue.window } = options;
  if (style === undefined && styleRecordId === undefined) {
    throw new Error(`Fine Caption ${id} requires either inline style or styleRecordId.`);
  }
  const cueId = `${documentId}:cue:${cue.id}`;
  if (compare(window.start, cue.window.start) > 0 || compare(window.end, cue.window.end) < 0) {
    throw new Error(`Fine Caption ${cueId} visibility must contain its spoken time.`);
  }
  const range = projectSourceRange(window, placement, cueId);
  const duration = subtract(range.end, range.start);
  if (compare(range.start, range.end) >= 0) throw new Error(`Fine Caption ${cueId} needs a positive visibility duration.`);
  const timings: Record<string, CaptionSegmentTiming> = {};
  const parts = cue.units.flatMap(unit => {
    const unitId = `${documentId}:unit:${unit.id}`;
    const { start, end } = projectSourceRange(unit.window, placement, unitId);
    const runs = unit.words.map(word => ({
      text: word.separatorBefore + word.text,
      ...(word.attributes.length === 0 ? {} : { attributes: word.attributes }),
    }));
    timings[unitId] = { start: subtract(start, range.start), end: subtract(end, range.start) };
    return captionPartsForRuns(runs, unitId);
  });
  const caption = { cueId, documentId, role: cue.role ?? "caption", parts, timings };
  return componentItem({
    id,
    at: range.start,
    duration,
    component,
    picture,
    ...(styleRecordId === undefined ? {} : { parameterRefs: [styleRecordId] }),
    parameters: styleRecordId === undefined ? { style, caption } : { caption },
  });
}

export type CaptionTrackLayoutSpec = {
  readonly canvas: NleCanvas;
  /** Maximum subtitle frame width as a fraction of canvas width (default 0.86). */
  readonly widthRatio?: number;
  /** Single-line subtitle box height in canvas pixels (default 10% of the shorter canvas edge). */
  readonly lineHeightPx?: number;
  /** Distance from the bottom edge of the canvas as a fraction of canvas height (default 0.12). */
  readonly bottomMarginRatio?: number;
  /**
   * "fixed" (default): every cue shares the same centered max-width/height box (fit: contain, bottom-aligned);
   * "per-line": multiplies box height by each cue's explicit lineCount so multi-line cues grow upward at constant font height.
   */
  readonly heightMode?: "fixed" | "per-line";
};

export type CaptionItemsFromCuesOptions = {
  readonly idPrefix?: string;
  readonly styleRecordId?: string;
  readonly styleName?: string;
  /** Preset name or custom style object. Defaults to "cleanOutline". */
  readonly style?: CaptionStylePresetName | Readonly<Record<string, unknown>>;
  /** Either a standard centered bottom layout spec or a custom per-cue layout callback. */
  readonly layout: CaptionTrackLayoutSpec | ((cue: PlannedCaptionCue, index: number) => NlePictureLayout);
};

export type CaptionTrackMaterialization = {
  readonly cues: readonly PlannedCaptionCue[];
  readonly styleRecord: NleParameterRecord;
  readonly items: readonly NleComponentItem[];
};

function resolveStyle(input: CaptionItemsFromCuesOptions["style"]): Readonly<Record<string, unknown>> {
  if (input === undefined) return structuredClone(captionStylePresets.cleanOutline);
  if (typeof input === "string") return structuredClone(captionStylePresets[input]);
  return structuredClone(input);
}

function resolveCueLayout(
  layout: CaptionItemsFromCuesOptions["layout"],
  cue: PlannedCaptionCue,
  index: number,
): NlePictureLayout {
  if (typeof layout === "function") return layout(cue, index);
  const { canvas, widthRatio = 0.86, bottomMarginRatio = 0.12, heightMode = "fixed" } = layout;
  const lineHeightPx = layout.lineHeightPx ?? Math.round(Math.min(canvas.width, canvas.height) * 0.1);
  const width = canvas.width * widthRatio;
  const height = heightMode === "per-line" ? lineHeightPx * cue.lineCount : lineHeightPx;
  return {
    x: (canvas.width - width) / 2,
    y: canvas.height * (1 - bottomMarginRatio) - height,
    width,
    height,
    fit: "contain",
    contentX: 0.5,
    contentY: 1,
  };
}

/** Materialize planned Cues into a shared style parameter-record and linked NLE caption items. */
export function captionItemsFromCues(
  cues: readonly PlannedCaptionCue[],
  options: CaptionItemsFromCuesOptions,
): CaptionTrackMaterialization {
  const {
    idPrefix = "caption",
    styleRecordId = `${idPrefix}-style`,
    styleName = idPrefix === "caption" ? "Caption style" : `${idPrefix} style`,
    layout,
  } = options;
  const style = resolveStyle(options.style);
  const styleRecord: NleParameterRecord = {
    id: styleRecordId,
    name: styleName,
    target: "component",
    component,
    group: "style",
    parameters: { style },
  };
  const items = cues.map((cue, index) => componentItem({
    id: `${idPrefix}-${index + 1}`,
    at: cue.start,
    duration: cue.duration,
    component,
    picture: { layout: resolveCueLayout(layout, cue, index) },
    parameterRefs: [styleRecordId],
    parameters: {
      caption: {
        cueId: cue.cueId,
        documentId: cue.documentId,
        role: cue.role,
        parts: cue.parts,
        timings: cue.timings,
      },
    },
  }));
  return { cues, styleRecord, items };
}

/**
 * One-step multilingual TSX/Agent entry point: plans timed tokens into balanced Cues and returns
 * a shared style parameter-record plus linked NLE caption items ready for <Track> or `hypit nle apply`.
 */
export function captionItemsFromTokens(
  tokens: readonly TimedCaptionToken[],
  options: PlanCaptionCuesOptions & CaptionItemsFromCuesOptions,
): CaptionTrackMaterialization {
  const cues = planCaptionCues(tokens, options);
  return captionItemsFromCues(cues, options);
}
