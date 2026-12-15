import { findNleComposition } from "../project.js";
import type { NleEditingContext } from "./types.js";
import { flattenNlePictureSpaces, flattenNlePictureTracks, type NleProject } from "../types.js";
import { resolveEffectiveLockedTracks } from "./projection.js";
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
  const { effective: locked } = resolveEffectiveLockedTracks(composition, editing.lockedTracks);
  const caps = (trackId: string, itemIds: readonly string[]): readonly NleTimelineItemCapabilities[] => {
    const writable = !locked.has(trackId);
    return itemIds.map(item => ({
      item,
      move: writable,
      trimStart: writable,
      trimEnd: writable,
      split: writable,
    }));
  };
  return [
    ...flattenNlePictureTracks(composition.picture.tracks).flatMap(track => caps(track.id, track.items.map(item => item.id))),
    ...flattenNlePictureSpaces(composition.picture.tracks).flatMap(space =>
      space.camera === undefined ? [] : caps(space.camera.id, space.camera.items.map(item => item.id))),
    ...(composition.picture.signals ?? []).flatMap(signal => caps(signal.id, signal.items.map(item => item.id))),
    ...(composition.picture.rigs ?? []).flatMap(rig => caps(rig.id, rig.items.map(item => item.id))),
    ...composition.audio.tracks.flatMap(track => caps(track.id, track.items.map(item => item.id))),
  ];
}
