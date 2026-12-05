import { randomUUID } from "node:crypto";
import { applyNleTransaction, indexNleComposition, isNleMatteTarget, isNlePicturePresent, nleItemCovers,
  type NleCommand, type NleComposition, type NleProject } from "../index.js";
import type { NleStudioRelationSourcesProjection, NleStudioRelationSourceSelection } from "./protocol.js";

type RelationTimeline = {
  readonly project: NleProject;
  readonly composition: NleComposition;
  readonly lockedTracks: ReadonlySet<string>;
};

export function planMatteBinding(composition: NleComposition, content: string, source: string): NleCommand {
  const matte = { id: `matte-${randomUUID()}`, content, matte: source };
  return { kind: "matte.add", composition: composition.id, matte };
}

export function projectRelationSources(context: RelationTimeline, request: NleStudioRelationSourceSelection): NleStudioRelationSourcesProjection {
  return projectMatteSources(context, request.item);
}

function projectMatteSources(context: RelationTimeline, content: string): NleStudioRelationSourcesProjection {
  const index = indexNleComposition(context.composition);
  const target = index.item(content);
  if (target === undefined || !isNleMatteTarget(target.item, target.track) || !target.item.enabled
    || context.composition.mattes.some(value => value.content === content)) {
    return { sources: [], unavailable: "ineligible" };
  }
  let matchingSource = false;
  let coveringSource = false;
  let writableSource = false;
  const sources = context.composition.tracks.flatMap(track => track.items.flatMap(item => {
    if (track.kind !== "picture" || !isNlePicturePresent(item) || !item.enabled || item.id === content) return [];
    matchingSource = true;
    if (!nleItemCovers(item, target.item)) return [];
    coveringSource = true;
    if (context.lockedTracks.has(target.track.id) || context.lockedTracks.has(track.id)) return [];
    writableSource = true;
    try {
      applyNleTransaction(context.project, { commands: [planMatteBinding(context.composition, content, item.id)] });
      return [item.id];
    } catch {
      return [];
    }
  }));
  if (sources.length > 0) return { sources };
  if (!matchingSource) return { sources, unavailable: "no-source" };
  if (!coveringSource) return { sources, unavailable: "outside-range" };
  return { sources, unavailable: writableSource ? "ineligible" : "locked" };
}
