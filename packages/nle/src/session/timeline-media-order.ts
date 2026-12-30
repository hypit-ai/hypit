import { exactTemporalRational, rationalToNumber, type ExactTemporalValue } from "@hypit/temporal/algebra";
import { flattenNlePictureTracks, type NlePictureItem, type NleProject } from "../index.js";
import { enumerateNlePictureItemAssetPaths } from "../references.js";

const seconds = (value: ExactTemporalValue): number => rationalToNumber(exactTemporalRational(value));

/**
 * Every file the project's timelines show, in the order a viewer of `composition` reaches it from the
 * playhead: what is on screen, then what comes next, then what already passed, then other timelines.
 */
export function timelineMediaByUrgency(project: NleProject, composition: string, playheadSeconds: number): readonly string[] {
  const compositions = new Map(project.compositions.map(value => [value.id, value] as const));
  const distance = new Map<string, number>();
  const visit = (id: string, distanceOf: (item: NlePictureItem) => number, parents: ReadonlySet<string>): void => {
    const target = compositions.get(id);
    if (target === undefined || parents.has(id)) return;
    const nested = new Set(parents).add(id);
    for (const track of [...flattenNlePictureTracks(target.picture.tracks), ...(target.picture.signals ?? [])]) {
      for (const item of track.items) {
        const value = distanceOf(item);
        for (const path of enumerateNlePictureItemAssetPaths(item)) {
          distance.set(path, Math.min(distance.get(path) ?? Infinity, value));
        }
        if (item.kind === "present" && item.source === "composition") visit(item.composition, () => value, nested);
      }
    }
  };
  visit(composition, item => {
    const start = seconds(item.start);
    const end = start + seconds(item.duration);
    if (playheadSeconds < start) return start - playheadSeconds;
    return playheadSeconds < end ? 0 : 1e6 + playheadSeconds - end;
  }, new Set());
  for (const id of compositions.keys()) if (id !== composition) visit(id, () => 1e9, new Set());
  return [...distance].sort((a, b) => a[1] - b[1]).map(([path]) => path);
}
