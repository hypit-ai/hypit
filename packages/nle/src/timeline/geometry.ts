import { isTimelineBracketRowKind, type NleTimelineSceneItem, type NleTimelineSceneTrack } from "../surface/projection-types.js";
import type { NleTimelineAppearance } from "../types.js";

/** Canonical layout constants shared by the headless NLE timeline engine and any rendering surface. */
export const TIMELINE_LABEL_WIDTH = 124;
export const TIMELINE_RULER_HEIGHT = 30;
export const TIMELINE_ROW_HEIGHT = 62;
export const TIMELINE_COMPACT_ROW_HEIGHT = 36;
export const TIMELINE_START_PADDING = 8;
export const TIMELINE_END_PADDING = 12;
export const TIMELINE_ORIGIN = TIMELINE_LABEL_WIDTH + TIMELINE_START_PADDING;
export const TIMELINE_SNAP_PIXELS = 7;
export const TIMELINE_SNAP_RELEASE_PIXELS = 11;
export const TIMELINE_MIN_CLIP_WIDTH = 8;
export const TIMELINE_MIN_CUT_WIDTH = 12;
export const TIMELINE_HANDLE_WIDTH = 8;
export const TIMELINE_PLAYHEAD_HANDLE = { width: 14, height: 22 } as const;
export const EMPTY_TIMELINE_MIN_ZOOM = 4;
export const DEFAULT_MAX_TIMELINE_ZOOM = 4000;

export function timelineAppearanceHeight(appearance: NleTimelineAppearance): number {
  return appearance === "card" ? TIMELINE_ROW_HEIGHT : TIMELINE_COMPACT_ROW_HEIGHT;
}

export function timelineRowHeight(
  row: Pick<NleTimelineSceneTrack, "kind" | "items"> | { readonly appearance: NleTimelineAppearance } | undefined,
): number {
  if (row === undefined) return TIMELINE_ROW_HEIGHT;
  if ("appearance" in row) return timelineAppearanceHeight(row.appearance);
  if (isTimelineBracketRowKind(row.kind) || row.kind === "camera" || row.kind === "rig") {
    return TIMELINE_COMPACT_ROW_HEIGHT;
  }
  if (row.kind === "audio" || row.items.length === 0) return TIMELINE_ROW_HEIGHT;
  return row.items.some(item => item.appearance === "card") ? TIMELINE_ROW_HEIGHT : TIMELINE_COMPACT_ROW_HEIGHT;
}

export function timelineItemLabel(item: Pick<NleTimelineSceneItem, "appearance" | "display">): string {
  if (item.appearance === "text" && item.display.text?.trim()) return item.display.text;
  return item.display.title;
}

/** Studio interactive placement rule: Present clips mix freely across Picture/Signal Tracks; Adjust (`"bar"`) stays separate from Present and out of 3D Spaces/Signals. */
/** Structural/role track compatibility for placement (ignoring track lock state). */
export function matchesTimelinePlacementTrack(
  track: NleTimelineSceneTrack,
  kind: "picture" | "audio",
  appearance: NleTimelineAppearance,
): boolean {
  if (kind === "audio") return track.kind === "audio";
  if (track.kind !== "picture" && track.kind !== "signal") return false;
  const isAdjust = appearance === "bar";
  if (isAdjust && (track.inSpace === true || track.kind === "signal")) return false;
  return track.items.every(item => (item.kind === "adjust") === isAdjust);
}

export function acceptsTimelinePlacement(
  track: NleTimelineSceneTrack,
  kind: "picture" | "audio",
  appearance: NleTimelineAppearance,
): boolean {
  if (track.locked) return false;
  return matchesTimelinePlacementTrack(track, kind, appearance);
}

/** Convert viewport-local X coordinate + horizontal scroll into continuous timeline edit frames. */
export function timelineFrameAtX(localX: number, scrollLeft: number, pixelsPerFrame: number): number {
  return (localX - TIMELINE_ORIGIN + scrollLeft) / pixelsPerFrame;
}

export type TimelineBoundary = { readonly frame: number; readonly item: string };

export function boundaryIndex(boundaries: readonly TimelineBoundary[], frame: number, after = false): number {
  let lo = 0;
  let hi = boundaries.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (after ? boundaries[mid]!.frame <= frame : boundaries[mid]!.frame < frame) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export type TimelineSnap = {
  readonly frame: number;
  readonly movingEdge: number;
  readonly correction: number;
};

/** Retain the grabbed edge first, then prefer the playhead to nearby authored boundaries. */
export function snapTimelineEdges(
  edges: readonly number[],
  playhead: number | undefined,
  boundaries: readonly TimelineBoundary[],
  pixels: number,
  { held, excluding, pending = [], allows = () => true }: {
    readonly held?: TimelineSnap | undefined;
    readonly excluding?: ReadonlySet<string> | undefined;
    readonly pending?: readonly number[] | undefined;
    readonly allows?: ((snap: TimelineSnap) => boolean) | undefined;
  } = {},
): TimelineSnap | undefined {
  const candidate = (frame: number, movingEdge: number, threshold: number): TimelineSnap | undefined => {
    const edge = edges[movingEdge];
    if (edge === undefined || Math.abs((frame - edge) * pixels) > threshold) return undefined;
    const snap = { frame, movingEdge, correction: frame - edge };
    return allows(snap) ? snap : undefined;
  };
  const present = (frame: number): boolean => {
    if (frame === playhead || pending.includes(frame)) return true;
    for (let i = boundaryIndex(boundaries, frame); boundaries[i]?.frame === frame; i++) {
      if (!excluding?.has(boundaries[i]!.item)) return true;
    }
    return false;
  };
  if (held !== undefined && present(held.frame)) {
    const retained = candidate(held.frame, held.movingEdge, TIMELINE_SNAP_RELEASE_PIXELS);
    if (retained !== undefined) return retained;
  }
  let best: TimelineSnap | undefined;
  const consider = (frame: number, edge: number): void => {
    const snap = candidate(frame, edge, TIMELINE_SNAP_PIXELS);
    if (snap && (!best || Math.abs(snap.correction) < Math.abs(best.correction))) best = snap;
  };
  if (playhead !== undefined) {
    for (let edge = 0; edge < edges.length; edge++) consider(playhead, edge);
    if (best) return best;
  }
  const radius = TIMELINE_SNAP_PIXELS / pixels;
  for (let edge = 0; edge < edges.length; edge++) {
    const origin = edges[edge]!;
    for (let i = boundaryIndex(boundaries, origin - radius); i < boundaries.length; i++) {
      const target = boundaries[i]!;
      if (target.frame > origin + radius) break;
      if (!excluding?.has(target.item)) consider(target.frame, edge);
    }
    for (const frame of pending) consider(frame, edge);
  }
  return best;
}

export type NeighborSnapAlignment = {
  readonly item: string;
  readonly edge: "start" | "end";
  readonly neighbor: string;
};

export type NeighborSnap = {
  readonly alignment: NeighborSnapAlignment;
  readonly frame: number;
  readonly delta: number;
};

export function snapNeighbor(
  moving: readonly NleTimelineSceneItem[],
  stationary: (left: number, right: number, touching: boolean) => NleTimelineSceneItem[],
  excluding: ReadonlySet<string>,
  raw: number,
  minimum: number,
  pixels: number,
  held: NeighborSnap | undefined,
): NeighborSnap | undefined {
  if (held !== undefined && Math.abs(held.delta - raw) * pixels <= TIMELINE_SNAP_RELEASE_PIXELS) return held;
  let nearest: NeighborSnap | undefined;
  const radius = TIMELINE_SNAP_PIXELS / pixels;
  for (const item of moving) {
    for (const edge of ["start", "end"] as const) {
      const origin = edge === "start" ? item.startFrame : item.startFrame + item.durationFrames;
      const target = origin + raw;
      for (const neighbor of stationary(target - radius, target + radius, true)) {
        if (excluding.has(neighbor.id)) continue;
        const frame = edge === "start" ? neighbor.startFrame + neighbor.durationFrames : neighbor.startFrame;
        const delta = frame - origin;
        if (delta < minimum || Math.abs(delta - raw) * pixels > TIMELINE_SNAP_PIXELS) continue;
        if (!nearest || Math.abs(delta - raw) < Math.abs(nearest.delta - raw)) {
          nearest = { alignment: { item: item.id, edge, neighbor: neighbor.id }, frame, delta };
        }
      }
    }
  }
  return nearest;
}
