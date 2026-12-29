import {
  compareExactTemporalValues,
  exactTemporalFrameCount,
  exactTemporalZero,
  scaleExactTemporalValue,
  subtractExactTemporalValues,
  type ExactTemporalValue,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import type { NleStudioTimeRange, NleStudioTimelineProjection } from "../session/protocol.js";
import { studioFramePosition, studioFrameTime, studioPositionTime } from "../session/timeline-time.js";
import type { NleTimelineScene, NleTimelineSceneItem } from "../surface/projection-types.js";
import type { TimelineBoundary } from "./geometry.js";

export type TimelineCut =
  | { readonly kind: "transition"; readonly source: NleTimelineScene["transitions"][number] }
  | { readonly kind: "crossfade"; readonly source: NleTimelineScene["crossfades"][number] };

export function cutKey(kind: TimelineCut["kind"], id: string): string {
  return `${kind}:${id}`;
}

export type TransitionTarget = NleTimelineScene["transitionCuts"][number] & {
  readonly transition?: string;
  readonly endFrame?: number;
};

/** Absolute edit positions and durations occupy different domains, even at the same frame number. */
export function createTimelineTimeIndex(projection: NleStudioTimelineProjection) {
  const { scene, trimRanges, rollRanges } = projection;
  const rate = scene.editRate;
  const times = new Map<number, ExactTemporalValue>([[0, exactTemporalZero()]]);
  const range = (value: NleStudioTimeRange) => ({
    minimum: studioFramePosition(value.minimum, rate),
    maximum: studioFramePosition(value.maximum, rate),
  });
  function indexRange(value: NleStudioTimeRange) {
    const bounds = range(value);
    times.set(bounds.minimum, value.minimum);
    times.set(bounds.maximum, value.maximum);
    return bounds;
  }
  const trims: Record<string, { readonly start?: { readonly minimum: number; readonly maximum: number }; readonly end?: { readonly minimum: number; readonly maximum: number } }> =
    Object.fromEntries(Object.entries(trimRanges).map(([id, edges]) => [id, {
      ...(edges.start ? { start: indexRange(edges.start) } : {}),
      ...(edges.end ? { end: indexRange(edges.end) } : {}),
    }]));
  const rolls: Record<string, { readonly minimum: number; readonly maximum: number }> =
    Object.fromEntries(Object.entries(rollRanges).map(([id, bounds]) => [id, indexRange(bounds)]));
  for (const track of scene.tracks) {
    for (const item of track.items) {
      times.set(item.startFrame, item.start);
      times.set(item.startFrame + item.durationFrames, item.end);
    }
  }
  // startFrame + durationFrames can differ from the projection of the exact end.
  times.set(scene.editEndFrame, scene.editEnd);
  function at(position: number, frame: number, playhead: ExactTemporalValue): ExactTemporalValue {
    if (position === frame) return playhead;
    return times.get(position) ?? studioPositionTime(position, rate);
  }
  return { at, trims, rolls, range };
}

export type TimelineTimeIndex = ReturnType<typeof createTimelineTimeIndex>;

/** An arrow moves to the adjacent whole frame, including for a fractional authored duration. */
export function stepCutDuration(duration: ExactTemporalValue, direction: number, rate: TemporalRate): number {
  const ceil = exactTemporalFrameCount(duration, rate);
  if (direction < 0) return ceil - 1;
  return compareExactTemporalValues(studioFrameTime(ceil, rate), duration) === 0 ? ceil + 1 : ceil;
}

export function cutDurationAtEdge(edge: "start" | "end", at: ExactTemporalValue, cut: ExactTemporalValue): ExactTemporalValue {
  return scaleExactTemporalValue(subtractExactTemporalValues(at, cut), {
    numerator: edge === "start" ? -2 : 2,
    denominator: 1,
  });
}

/** Intervals are indexed in edit frames, independent of zoom and track order. */
function intervals<T>(entries: readonly T[], start: (entry: T) => number, end: (entry: T) => number) {
  const sorted = entries.every((entry, i) => !i || start(entries[i - 1]!) <= start(entry))
    ? entries : entries.toSorted((a, b) => start(a) - start(b));
  const ends = new Float64Array(sorted.length);
  let maxEnd = 0;
  for (let i = 0; i < sorted.length; i++) {
    maxEnd = Math.max(maxEnd, end(sorted[i]!));
    ends[i] = maxEnd;
  }
  function query(left: number, right: number, touching = false): T[] {
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (touching ? ends[mid]! < left : ends[mid]! <= left) low = mid + 1;
      else high = mid;
    }
    const result: T[] = [];
    for (let i = low; i < sorted.length; i++) {
      const entry = sorted[i]!;
      if (touching ? start(entry) > right : start(entry) >= right) break;
      if (touching ? end(entry) >= left : end(entry) > left) result.push(entry);
    }
    return result;
  }
  return { sorted, query };
}

function indexTrack(items: readonly NleTimelineSceneItem[], relations: readonly TimelineCut[]) {
  const clips = intervals(items, item => item.startFrame, item => item.startFrame + item.durationFrames);
  const cuts = intervals(relations, cut => cut.source.startFrame, cut => cut.source.endFrame);
  const gaps: { readonly start: number; readonly end: number }[] = [];
  let end = 0;
  for (const item of clips.sorted) {
    if (end < item.startFrame) gaps.push({ start: end, end: item.startFrame });
    end = Math.max(end, item.startFrame + item.durationFrames);
  }
  return { clips: clips.query, cuts: cuts.query, gaps };
}

export type TimelineIndex = ReturnType<typeof createTimelineIndex>;

/** Derived once per Session projection. A lock change can replace it at the same project revision. */
export function createTimelineIndex(projection: NleStudioTimelineProjection) {
  const { scene } = projection;
  const tracks = new Map(scene.tracks.map(track => [track.id, track]));
  const items = new Map<string, NleTimelineSceneItem>();
  const order = new Map<string, number>();
  const boundaries: TimelineBoundary[] = [];
  for (const track of scene.tracks) {
    for (const item of track.items) {
      order.set(item.id, items.size);
      items.set(item.id, item);
      if (item.startFrame > 0) boundaries.push({ frame: item.startFrame, item: item.id });
      boundaries.push({ frame: item.startFrame + item.durationFrames, item: item.id });
    }
  }
  boundaries.sort((a, b) => a.frame - b.frame);

  const cuts = new Map<string, TimelineCut>();
  const cutsByItem = new Map<string, TimelineCut[]>();
  const cutsByTrack = new Map<string, TimelineCut[]>();
  function register(cut: TimelineCut): void {
    const { id, outgoing, incoming } = cut.source;
    const track = items.get(outgoing)!.track;
    cuts.set(cutKey(cut.kind, id), cut);
    const row = cutsByTrack.get(track) ?? [];
    row.push(cut);
    cutsByTrack.set(track, row);
    for (const endpoint of [outgoing, incoming]) {
      const adjacent = cutsByItem.get(endpoint) ?? [];
      adjacent.push(cut);
      cutsByItem.set(endpoint, adjacent);
    }
  }
  for (const source of scene.transitions) register({ kind: "transition", source });
  for (const source of scene.crossfades) register({ kind: "crossfade", source });

  function trackOf(id: string) {
    const item = items.get(id);
    return item && tracks.get(item.track);
  }

  const rows = new Map(scene.tracks.map(track => [track.id, indexTrack(track.items, cutsByTrack.get(track.id) ?? [])]));
  const transitionTargets: TransitionTarget[] = [...scene.transitionCuts];
  for (const { id, outgoing, incoming, startFrame, endFrame } of scene.transitions) {
    const track = trackOf(incoming)!;
    if (!track.locked) transitionTargets.push({ frame: startFrame, track: track.id, endFrame, outgoing, incoming, transition: id });
  }
  const targets = intervals(transitionTargets, target => target.frame, target => target.endFrame ?? target.frame);
  const groups = new Map<string, NleTimelineScene["groups"][number]>();
  for (const group of scene.groups) {
    for (const id of group.items) groups.set(id, group);
  }

  function itemsInOrder(ids: Iterable<string>): NleTimelineSceneItem[] {
    const selected: NleTimelineSceneItem[] = [];
    for (const id of ids) {
      const item = items.get(id);
      if (item) selected.push(item);
    }
    return selected.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  }

  function activeAt(frame: number): Set<string> {
    const active = new Set<string>();
    for (const track of scene.tracks) {
      if (!track.enabled || track.disabledByAncestor) continue;
      for (const item of rows.get(track.id)!.clips(frame, frame, true)) {
        if (item.enabled && frame < item.startFrame + item.durationFrames) active.add(item.id);
      }
    }
    return active;
  }

  function editable(ids: readonly string[]): string[] {
    return [...new Set(ids)].filter(id => trackOf(id)?.locked === false);
  }

  return {
    scene,
    tracks,
    items,
    rows,
    cuts,
    cutsByItem,
    groups,
    boundaries,
    itemsInOrder,
    editable,
    activeAt,
    trackOf,
    transitionTargets,
    queryTransitionTargets: targets.query,
    mediaByItem: new Map(projection.itemMedia.map(({ item, media }) => [item, media])),
    hasPictureTransitions: scene.transitions.some(value => value.enabled),
    audioBusById: new Map(scene.audioBuses.map(bus => [bus.id, bus.name])),
    time: createTimelineTimeIndex(projection),
  };
}
