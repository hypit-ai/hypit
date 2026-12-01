import { findNleComposition } from "../project.js";
import type { NleEditingContext } from "./types.js";
import { indexNleComposition } from "../indexing.js";
import type { NleProject } from "../types.js";
import type {
  NleTimelineAffordancePolicy,
  NleTimelineItemCapabilities,
} from "./projection-types.js";

export const allNleTimelineAffordances: NleTimelineAffordancePolicy = {
  move: true,
  trimStart: true,
  trimEnd: true,
  split: true,
};

/** Resolve semantic Timeline editing support for the active Composition. */
export function resolveNleTimelineItemCapabilities(
  project: NleProject,
  editing: NleEditingContext,
): readonly NleTimelineItemCapabilities[] {
  const composition = findNleComposition(project, editing.activeComposition);
  const index = indexNleComposition(composition);
  const matteSources = new Set(composition.mattes.map(relation => relation.matte));
  const lockedMatteContent = new Set(composition.mattes
    .filter(relation => editing.lockedTracks.has(index.item(relation.matte)!.track.id))
    .map(relation => relation.content));
  return composition.tracks.flatMap((track) => track.items.map((item) => {
    const writable = !editing.lockedTracks.has(track.id);
    return {
      item: item.id,
      move: writable,
      trimStart: writable,
      trimEnd: writable,
      split: writable && !matteSources.has(item.id) && !lockedMatteContent.has(item.id),
    };
  }));
}
