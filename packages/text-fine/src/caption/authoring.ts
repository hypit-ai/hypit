import { componentItem, projectSourceRange } from "@hypit/nle/authoring";
import { compareExactTemporalValues as compare, subtractExactTemporalValues as subtract, type ExactTemporalValue } from "@hypit/temporal/algebra";
import { captionPartsForRuns, type CaptionAttribute } from "./content.js";
import type { CaptionSegmentTiming } from "./timing.js";

const component = { package: "@hypit/text-fine", symbol: "caption" } as const;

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
    readonly style: Readonly<Record<string, unknown>>;
    readonly window?: { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue };
  },
) {
  const { id, documentId, picture, style, window = cue.window } = options;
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
  return componentItem({
    id, at: range.start, duration, component, picture,
    parameters: { style, caption: { cueId, documentId, role: cue.role ?? "caption", parts, timings } },
  });
}
