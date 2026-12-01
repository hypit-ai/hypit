import { randomUUID } from "node:crypto";
import { applyNleTransaction, indexNleComposition, isNleMatteTarget, isNlePicturePresent, nleItemCovers, nleLayoutItemSourceMap,
  type NleCommand, type NleComposition, type NleLayoutSource, type NleProject } from "@hypit/nle";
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

export function projectRelationSources(context: RelationTimeline, request: NleStudioRelationSourceSelection,
  readLayoutSource: (path: string) => NleLayoutSource): NleStudioRelationSourcesProjection {
  return request.relation === "matte" ? projectMatteSources(context, request.item)
    : projectLayoutSources(context, request.item, readLayoutSource);
}

function projectLayoutSources(context: RelationTimeline, content: string,
  readLayoutSource: (path: string) => NleLayoutSource): NleStudioRelationSourcesProjection {
  const target = indexNleComposition(context.composition).item(content);
  if (target === undefined || !isNlePicturePresent(target.item) || "item" in target.item.picture.layout) {
    return { sources: [], unavailable: "ineligible" };
  }
  if (context.lockedTracks.has(target.track.id)) return { sources: [], unavailable: "locked" };
  const enabled = context.composition.tracks.flatMap(track => track.kind === "layout"
    ? track.items.flatMap(item => item.kind === "layout" && item.enabled ? [item] : []) : []);
  if (enabled.length === 0) return { sources: [], unavailable: "no-source" };
  const covering = enabled.filter(item => nleItemCovers(item, target.item));
  if (covering.length === 0) return { sources: [], unavailable: "outside-range" };
  const sources = covering.flatMap(item => {
    try {
      nleLayoutItemSourceMap(item, readLayoutSource(item.path));
      return [item.id];
    } catch {
      return [];
    }
  });
  return sources.length > 0 ? { sources } : { sources, unavailable: "invalid-source" };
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
