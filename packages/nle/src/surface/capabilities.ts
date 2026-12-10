import { findNleComposition } from "../project.js";
import type { NleEditingContext } from "./types.js";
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
  return [...composition.picture.tracks, ...composition.audio.tracks].flatMap((track) => track.items.map((item) => {
    const writable = !editing.lockedTracks.has(track.id);
    return {
      item: item.id,
      move: writable,
      trimStart: writable,
      trimEnd: writable,
      split: writable,
    };
  }));
}
