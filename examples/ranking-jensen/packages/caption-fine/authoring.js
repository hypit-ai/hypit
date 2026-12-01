import { componentItem, projectSourceRange } from "@hypit/nle/authoring";
import { compareExactTemporalValues as compare, subtractExactTemporalValues as subtract } from "@hypit/temporal/algebra";
import { captionPartsForRuns } from "./content.js";

const component = { package: "@hypit/caption-fine", symbol: "fine" };

export function captionItemFromScriptCue(cue, placement, { id, documentId, picture, style, window = cue.window }) {
  const cueId = `${documentId}:cue:${cue.id}`;
  if (compare(window.start, cue.window.start) > 0 || compare(window.end, cue.window.end) < 0) {
    throw new Error(`Fine Caption ${cueId} visibility must contain its spoken time.`);
  }
  const range = projectSourceRange(window, placement, cueId);
  const duration = subtract(range.end, range.start);
  if (compare(range.start, range.end) >= 0) throw new Error(`Fine Caption ${cueId} needs a positive visibility duration.`);
  const timings = {};
  const parts = cue.units.flatMap(unit => {
    const id = `${documentId}:unit:${unit.id}`;
    const { start, end } = projectSourceRange(unit.window, placement, id);
    const runs = unit.words.map(word => ({
      text: word.separatorBefore + word.text,
      ...(word.attributes.length === 0 ? {} : { attributes: word.attributes }),
    }));
    timings[id] = { start: subtract(start, range.start), end: subtract(end, range.start) };
    return captionPartsForRuns(runs, id);
  });
  return componentItem({ id, at: range.start, duration, component, picture,
    parameters: { style, caption: { cueId, documentId, role: cue.role ?? "caption", parts, timings } } });
}
