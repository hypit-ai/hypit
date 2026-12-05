import type { NleTimelineScene } from '@hypit/nle/surface';
import { exactTemporalZero, type ExactTemporalValue } from '@hypit/temporal/algebra';
import { studioFramePosition, studioPositionTime } from "@hypit/nle/session/shared";

/** Pixel coordinates are projections. Recover authored values before submitting an edit. */
export function createTimelineTimeIndex(scene: NleTimelineScene, bounds: readonly ExactTemporalValue[] = []) {
  const times = new Map<number, ExactTemporalValue>([[0, exactTemporalZero()]]);
  for (const track of scene.tracks) for (const item of track.items) {
    times.set(item.startFrame, item.start);
    times.set(item.startFrame + item.durationFrames, item.end);
  }
  for (const value of bounds) times.set(studioFramePosition(value, scene.editRate), value);
  return (position: number): ExactTemporalValue => times.get(position) ?? studioPositionTime(position, scene.editRate);
}
