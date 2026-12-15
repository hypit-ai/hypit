import { nleLinkedItems } from "../project.js";
import type { NleStudioDropDestination } from "../session/protocol.js";
import { isTimelineBracketRowKind, type NleTimelineScene, type NleTimelineSceneItem, type NleTimelineSceneTrack } from "../surface/projection-types.js";
import {
  TIMELINE_LABEL_WIDTH,
  TIMELINE_MIN_CLIP_WIDTH,
  TIMELINE_ORIGIN,
  TIMELINE_PLAYHEAD_HANDLE,
  TIMELINE_RULER_HEIGHT,
} from "./geometry.js";
import type { TimelineIndex, TransitionTarget } from "./index.js";
import {
  layoutClips,
  rowAt,
  type TimelineEdits,
  type TimelineFloatingClip,
  type TimelineFocus,
  type TimelineLayout,
  type TimelineRect,
  type TrackLayout,
  type TrimEdge,
} from "./layout.js";

type Row = TimelineLayout[number];
type Clip = Row["clips"][number];
type Cut = Row["cuts"][number];

export type TimelineToolMode = "select" | "cut" | "left" | "right";
export type TimelineCursor = "default" | "grab" | "ew-resize" | "pointer" | "crosshair" | "not-allowed";

export type TimelineHit =
  | { readonly kind: "empty" | "ruler" }
  | { readonly kind: "playhead" }
  | { readonly kind: "track" | "gap"; readonly row: Row }
  | { readonly kind: "pending"; readonly id: string }
  | { readonly kind: "clip"; readonly row: Row; readonly clip: Clip }
  | { readonly kind: "trim"; readonly row: Row; readonly clip: Clip; readonly edge: TrimEdge }
  | { readonly kind: "transition" | "crossfade"; readonly row: Row; readonly cut: Cut }
  | { readonly kind: "roll"; readonly row: Row; readonly cut: Cut }
  | { readonly kind: "resize"; readonly row: Row; readonly cut: Cut; readonly edge: TrimEdge };

export type TimelineHitInput = {
  readonly layout: TimelineLayout;
  readonly pixels: number;
  readonly clientWidth: number;
  readonly clientHeight: number;
  readonly scrollLeft: number;
  readonly scrollTop: number;
  readonly pending?: ReadonlyMap<string, TimelineFloatingClip> | undefined;
};

function edgeAt(x: number, left: number, span: number, width: number): TrimEdge | undefined {
  if (x < left || x >= left + span) return undefined;
  if (x < left + width) return "start";
  if (x >= left + span - width) return "end";
  return undefined;
}

/** X is relative to frame zero. Y includes the ruler and top padding. Handles sit above cut bodies. */
function hitRow(row: Row, x: number, y: number, pending: ReadonlyMap<string, TimelineFloatingClip> | undefined): TimelineHit {
  const gap = { kind: "gap", row } as const;
  if (y < row.contentTop || y >= row.contentBottom) return gap;
  const inCut = y >= row.contentTop + 1 && y < row.contentBottom - 1;
  let body: Cut | undefined;
  for (let i = row.cuts.length - 1; i >= 0; i--) {
    const cut = row.cuts[i]!;
    if (cut.resize && inCut) {
      const edge = edgeAt(x, cut.handleLeft, cut.handleSpan, cut.resize.width);
      if (edge) return { kind: "resize", row, cut, edge };
    }
    if (cut.roll && x >= cut.roll.left && x < cut.roll.left + cut.roll.width) return { kind: "roll", row, cut };
    if (inCut && x >= cut.left && x < cut.left + cut.width) body ??= cut;
  }
  let clip: Clip | undefined;
  for (let i = row.clips.length - 1; i >= 0; i--) {
    const candidate = row.clips[i]!;
    if (x < candidate.left || x >= candidate.left + candidate.width || pending?.has(candidate.item.id)) continue;
    if (candidate.trim) {
      const edge = edgeAt(x, candidate.left, candidate.span, candidate.trimWidth);
      if (edge && candidate.trim[edge]) return { kind: "trim", row, clip: candidate, edge };
    }
    // An expanded minimum-width tail must not obscure the next clip's real interval.
    if (!clip || (x >= clip.left + clip.span && x < candidate.left + candidate.span)) clip = candidate;
  }
  if (body) return { kind: body.window.kind, row, cut: body };
  return clip ? { kind: "clip", row, clip } : gap;
}

/** Pure DOM-free hit test against viewport-local pointer coordinates `(localX, localY)`. */
export function hitTimeline(input: TimelineHitInput, localX: number, localY: number, playhead?: number): TimelineHit {
  const { layout, pixels, clientWidth, clientHeight, scrollLeft, scrollTop, pending } = input;
  if (localX < 0 || localY < 0 || localX >= clientWidth || localY >= clientHeight) return { kind: "empty" };
  const x = localX + scrollLeft - TIMELINE_ORIGIN;
  if (localY < TIMELINE_RULER_HEIGHT) {
    if (playhead !== undefined && localY < TIMELINE_PLAYHEAD_HANDLE.height) {
      const center = TIMELINE_ORIGIN + playhead * pixels - scrollLeft;
      if (center >= TIMELINE_LABEL_WIDTH && center < clientWidth && Math.abs(localX - center) < TIMELINE_PLAYHEAD_HANDLE.width / 2) {
        return { kind: "playhead" };
      }
    }
    return { kind: localX < TIMELINE_LABEL_WIDTH ? "empty" : "ruler" };
  }
  const y = localY + scrollTop;
  if (localX >= TIMELINE_LABEL_WIDTH && pending !== undefined && pending.size > 0) {
    for (const [id, item] of pending) {
      const left = item.startFrame * pixels;
      const width = Math.max(TIMELINE_MIN_CLIP_WIDTH, item.durationFrames * pixels);
      if (x >= left && x < left + width && y >= item.contentY && y < item.contentY + item.height) {
        return { kind: "pending", id };
      }
    }
  }
  const row = layout[rowAt(layout, y)];
  if (!row || y < row.top) return { kind: "empty" };
  if (localX < TIMELINE_LABEL_WIDTH) return { kind: "track", row };
  return hitRow(row, x, y, pending);
}

/** Canonical handle key for Canvas hover highlighting (replaces DOM `dataset.timelineHandle`). */
export function timelineHitHandleKey(hit: TimelineHit): string | undefined {
  switch (hit.kind) {
    case "trim": return `trim/${hit.edge}/${hit.clip.item.id}`;
    case "roll": return hit.cut.roll?.blocked ? undefined : `roll/${hit.cut.window.id}`;
    case "resize": return hit.cut.resize?.blocked ? undefined : `resize/${hit.edge}/${hit.cut.window.id}`;
    default: return undefined;
  }
}

/** Canonical CSS cursor derived strictly from the headless hit result and active tool. */
export function timelineHitCursor(hit: TimelineHit, tool: TimelineToolMode): TimelineCursor {
  if (tool === "left" || tool === "right") {
    return hit.kind === "empty" || hit.kind === "ruler" || hit.kind === "playhead" || hit.kind === "track"
      ? "default" : "crosshair";
  }
  switch (hit.kind) {
    case "trim":
      return hit.row.track.locked ? "not-allowed" : "ew-resize";
    case "roll":
      return hit.cut.roll?.blocked ? "default" : "ew-resize";
    case "resize":
      return hit.cut.resize?.blocked ? "default" : "ew-resize";
    case "transition":
    case "crossfade":
      return hit.row.track.locked ? "not-allowed" : "pointer";
    case "clip":
      if (hit.row.track.locked) return "not-allowed";
      return tool === "cut" ? "crosshair" : "grab";
    case "pending":
      return tool === "select" ? "grab" : "default";
    default:
      return "default";
  }
}

/** Resolve a logical focus target against the latest layout so keyboard commands use current edit limits. */
export function focusedTimelineHit(layout: TimelineLayout, focus: TimelineFocus): TimelineHit | undefined {
  if (focus.kind === "playhead") return { kind: "playhead" };
  for (const row of layout) {
    if (focus.kind === "clip") {
      const clip = row.clips.find(value => value.item.id === focus.id);
      if (clip) return { kind: "clip", row, clip };
    } else {
      const cut = row.cuts.find(({ window }) => window.kind === focus.kind && window.id === focus.id);
      if (!cut) continue;
      if (!focus.handle) return { kind: focus.kind, row, cut };
      if (focus.handle === "roll") return cut.roll ? { kind: "roll", row, cut } : undefined;
      return cut.resize ? { kind: "resize", row, cut, edge: focus.handle } : undefined;
    }
  }
  return undefined;
}

/** Ordered keyboard focus stops in the timeline without mounting DOM target mirrors. */
export function focusStops(layout: TimelineLayout): TimelineFocus[] {
  const stops: TimelineFocus[] = [{ kind: "playhead" }];
  for (const row of layout) {
    const clips = [...row.clips].sort((a, b) => a.left - b.left);
    for (const clip of clips) stops.push({ kind: "clip", id: clip.item.id });
    const cuts = [...row.cuts].sort((a, b) => a.left - b.left);
    for (const cut of cuts) {
      const { kind, id } = cut.window;
      stops.push({ kind, id });
      if (cut.roll) stops.push({ kind, id, handle: "roll" });
      if (cut.resize) {
        stops.push({ kind, id, handle: "start" });
        stops.push({ kind, id, handle: "end" });
      }
    }
  }
  return stops;
}

function sameFocus(a: TimelineFocus | undefined, b: TimelineFocus): boolean {
  if (a === undefined || a.kind !== b.kind) return false;
  if (a.kind === "playhead") return true;
  if (a.kind === "clip" && b.kind === "clip") return a.id === b.id;
  if (a.kind !== "clip" && b.kind !== "clip" && b.kind !== "playhead") {
    return a.id === b.id && a.handle === b.handle;
  }
  return false;
}

/** Step logical keyboard focus forward/backward; returns `undefined` when leaving the timeline stop list. */
export function stepTimelineFocus(
  layout: TimelineLayout,
  current: TimelineFocus | undefined,
  direction: 1 | -1,
): TimelineFocus | undefined {
  const stops = focusStops(layout);
  if (stops.length === 0) return undefined;
  if (current === undefined) return direction === 1 ? stops[0] : stops[stops.length - 1];
  const idx = stops.findIndex(stop => sameFocus(current, stop));
  if (idx < 0) return direction === 1 ? stops[0] : stops[stops.length - 1];
  const next = idx + direction;
  return next >= 0 && next < stops.length ? stops[next] : undefined;
}

/** Content-space bounding rect of a focused item/handle (for scroll-into-view and keyboard menu anchoring). */
export function focusAnchorRect(
  layout: TimelineLayout,
  focus: TimelineFocus,
  pixels: number,
  playhead: number,
): TimelineRect | undefined {
  if (focus.kind === "playhead") {
    const x = TIMELINE_ORIGIN + playhead * pixels;
    return {
      left: x - TIMELINE_PLAYHEAD_HANDLE.width / 2,
      right: x + TIMELINE_PLAYHEAD_HANDLE.width / 2,
      top: 0,
      bottom: TIMELINE_PLAYHEAD_HANDLE.height,
    };
  }
  const hit = focusedTimelineHit(layout, focus);
  if (!hit || !("row" in hit)) return undefined;
  const top = hit.row.contentTop;
  const bottom = hit.row.contentBottom;
  if (hit.kind === "clip") {
    const left = TIMELINE_ORIGIN + hit.clip.left;
    return { left, right: left + hit.clip.width, top, bottom };
  }
  if (hit.kind === "transition" || hit.kind === "crossfade") {
    const left = TIMELINE_ORIGIN + hit.cut.left;
    return { left, right: left + hit.cut.width, top, bottom };
  }
  if (hit.kind === "roll" && hit.cut.roll) {
    const left = TIMELINE_ORIGIN + hit.cut.roll.left;
    return { left, right: left + hit.cut.roll.width, top, bottom };
  }
  if (hit.kind === "resize" && hit.cut.resize) {
    const offset = hit.edge === "start" ? 0 : hit.cut.handleSpan - hit.cut.resize.width;
    const left = TIMELINE_ORIGIN + hit.cut.handleLeft + offset;
    return { left, right: left + hit.cut.resize.width, top, bottom };
  }
  return undefined;
}

/** Marquee coordinates include the label column and may span several scrolled viewports. */
export function findClipsInTimelineRect(
  tracks: TrackLayout,
  edits: TimelineEdits,
  rect: TimelineRect,
  pixels: number,
): string[] {
  const hits: string[] = [];
  const left = rect.left - TIMELINE_ORIGIN;
  const right = rect.right - TIMELINE_ORIGIN;
  if (right <= 0) return hits;
  for (let i = rowAt(tracks.rows, rect.top); i < tracks.rows.length; i++) {
    const row = tracks.rows[i]!;
    if (row.contentTop >= rect.bottom) break;
    if (row.contentBottom <= rect.top) continue;
    for (const clip of layoutClips(edits, row.track.id, pixels, left, right)) hits.push(clip.item.id);
  }
  return hits;
}

export type TimelineDropEdge = "top" | "bottom";

/** Prefer an insertion gap near a row boundary. Keep the outer gaps sticky during auto-scroll. */
export function timelineDropAt({ rows }: TrackLayout, y: number, edge?: TimelineDropEdge) {
  const first = rows[0];
  const last = rows.at(-1);
  if (!first || !last) return { gap: { before: undefined as string | undefined, medium: undefined as "picture" | "audio" | undefined } };
  const rowMedium = (row: TrackLayout["rows"][number]): "picture" | "audio" =>
    row.track.zone === "audio" ? "audio" : "picture";
  if (y <= first.top + (edge === "top" ? 12 : 6)) {
    return { edge: "top" as const, gap: { before: first.track.id, medium: rowMedium(first) } };
  }
  if (y >= last.bottom - (edge === "bottom" ? 12 : 6)) {
    return { edge: "bottom" as const, gap: { before: undefined as string | undefined, medium: rowMedium(last) } };
  }
  const lo = rowAt(rows, y);
  const row = rows[lo]!;
  // Empty bracket rows never accept clip bodies; split their height cleanly into top/bottom insertion gaps.
  if (isTimelineBracketRowKind(row.track.kind)) {
    const mid = (row.top + row.bottom) / 2;
    return y < mid
      ? { gap: { before: row.track.id, medium: "picture" as const } }
      : { gap: { before: rows[lo + 1]?.track.id, medium: "picture" as const } };
  }
  if (row.track.zone === "offscreen") {
    if (y - row.top <= 6 && lo > 0 && rows[lo - 1]!.track.zone === "picture") {
      return { gap: { before: row.track.id, medium: "picture" as const } };
    }
    if (row.bottom - y <= 6 && rows[lo + 1]?.track.zone === "audio") {
      return { gap: { before: rows[lo + 1]!.track.id, medium: "audio" as const } };
    }
    return { track: row.track.id };
  }
  if (y - row.top <= 6) return { gap: { before: row.track.id, medium: rowMedium(row) } };
  if (row.bottom - y <= 6) return { gap: { before: rows[lo + 1]?.track.id, medium: rowMedium(row) } };
  return { track: row.track.id };
}

/** Pure DOM-free drop target locator in viewport-local coordinates. */
export function locateTimelineDropInViewport(
  tracks: TrackLayout | null,
  localX: number,
  localY: number,
  clientWidth: number,
  clientHeight: number,
  scrollTop: number,
  edge?: TimelineDropEdge,
) {
  const inside = tracks !== null && localX >= TIMELINE_LABEL_WIDTH && localX < clientWidth && localY >= 0 && localY < clientHeight;
  const location = inside ? timelineDropAt(tracks, Math.max(localY, TIMELINE_RULER_HEIGHT) + scrollTop, edge) : undefined;
  return {
    inside,
    edge: location && "edge" in location ? location.edge : undefined,
    track: location && "track" in location ? location.track : undefined,
    gap: location && "gap" in location ? location.gap : undefined,
  };
}

/**
 * Canonical gap-drop validity rule matching backend `allocateTimelinePlacement` / `planTimelineDrop`:
 * verifies zone compatibility (picture vs audio), enclosing `<stack>` / `<space>` lock state,
 * and `<space>` restrictions for Adjust items and Transition endpoints.
 */
export function canPlaceInTimelineGap(
  tracks: TrackLayout,
  index: TimelineIndex,
  gap: { readonly before?: string | undefined; readonly medium?: "picture" | "audio" | undefined },
  medium: "picture" | "audio" | "audiovisual",
  options?: { readonly adjust?: boolean; readonly hasTransitionEndpoints?: boolean },
): boolean {
  const { before, medium: gapMedium } = gap;
  if (gapMedium === "audio" && medium === "picture") return false;
  if (gapMedium === "picture" && medium === "audio") return false;
  if (gapMedium === "audio" || medium === "audio") return true;
  const pictureRows = tracks.rows.filter(row => row.track.zone === "picture");
  if (pictureRows.length === 0) return true;
  let gapIndex = pictureRows.length;
  if (before !== undefined) {
    const rawIndex = tracks.rows.findIndex(row => row.track.id === before);
    if (rawIndex >= 0) {
      gapIndex = tracks.rows.slice(0, rawIndex).filter(row => row.track.zone === "picture").length;
    }
  }
  if (gapIndex === 0 || gapIndex >= pictureRows.length) return true;
  const above = pictureRows[gapIndex - 1]!.track;
  const below = pictureRows[gapIndex]!.track;
  let parentId: string | undefined;
  let inSpace = false;
  if (above.kind === "stack-open") {
    parentId = above.containerId ?? above.id;
  } else if (above.kind === "space-open") {
    parentId = above.containerId ?? above.id;
    inSpace = true;
  } else if (above.kind === "camera") {
    parentId = above.parentContainer;
    inSpace = true;
  } else if (below.kind === "stack-close") {
    parentId = below.containerId;
  } else if (below.kind === "space-close") {
    parentId = below.containerId;
    inSpace = true;
  } else {
    parentId = above.parentContainer;
    inSpace = above.inSpace === true
      || (parentId !== undefined && index.tracks.get(parentId)?.kind === "space-open");
  }
  if (parentId !== undefined && index.tracks.get(parentId)?.locked === true) return false;
  if (inSpace && (options?.adjust === true || options?.hasTransitionEndpoints === true)) return false;
  return true;
}

export type TimelineDropTarget =
  | { readonly kind: "track"; readonly track: string }
  | { readonly kind: "gap"; readonly before?: string | undefined; readonly medium?: "picture" | "audio" | undefined };

export type ResolvedTimelineDropTarget = {
  readonly target: TimelineDropTarget;
  readonly track?: NleTimelineSceneTrack | undefined;
  readonly source: "direct-gap" | "direct-track" | "insert-gap";
};

export function toStudioDropDestination(target: TimelineDropTarget): NleStudioDropDestination {
  return target.kind === "track"
    ? { track: target.track }
    : {
        gap: true,
        ...(target.before === undefined ? {} : { before: target.before }),
        ...(target.medium === undefined ? {} : { medium: target.medium }),
      };
}

/** True when `[start, start + duration)` does not overlap any stationary item on `track`. */
export function trackHasRoom(
  track: NleTimelineSceneTrack,
  start: number,
  duration: number,
  excludeIds?: ReadonlySet<string>,
): boolean {
  const end = start + duration;
  return track.items.every(clip =>
    (excludeIds?.has(clip.id) ?? false)
    || end <= clip.startFrame
    || start >= clip.startFrame + clip.durationFrames,
  );
}

/**
 * Resolve the nearest SVML-valid track insertion gap boundary for `medium` (`"picture" | "audio" | "audiovisual"`),
 * strictly honoring `picture` / `offscreen` / `audio` zone boundaries, enclosing `<stack>` / `<space>` locks,
 * and `<space>` restrictions for adjust items and transition endpoints.
 */
export function resolveNearestValidZoneGap(
  tracks: TrackLayout,
  index: TimelineIndex,
  pointerContentY: number,
  medium: "picture" | "audio" | "audiovisual",
  options?: { readonly adjust?: boolean; readonly hasTransitionEndpoints?: boolean },
): Extract<TimelineDropTarget, { readonly kind: "gap" }> {
  const { rows } = tracks;
  if (rows.length === 0) {
    return { kind: "gap", medium: medium === "audio" ? "audio" : "picture" };
  }
  const bottomY = rows.at(-1)!.bottom;
  const candidateY = (idx: number) => (idx < rows.length ? rows[idx]!.top : bottomY);

  const candidates: { readonly before: string | undefined; readonly medium: "picture" | "audio"; readonly y: number }[] = [];

  if (medium === "picture" || medium === "audiovisual") {
    let pictureEnd = 0;
    while (pictureEnd < rows.length && rows[pictureEnd]!.track.zone === "picture") pictureEnd += 1;
    for (let idx = 0; idx <= pictureEnd; idx += 1) {
      const before = rows[idx]?.track.id;
      const gap = { ...(before === undefined ? {} : { before }), medium: "picture" as const };
      if (canPlaceInTimelineGap(tracks, index, gap, "picture", options)) {
        candidates.push({ before, medium: "picture", y: candidateY(idx) });
      }
    }
  }

  if (medium === "audio" || medium === "audiovisual") {
    let audioStart = rows.findIndex(row => row.track.zone === "audio");
    if (audioStart < 0) audioStart = rows.length;
    for (let idx = audioStart; idx <= rows.length; idx += 1) {
      const before = rows[idx]?.track.id;
      candidates.push({ before, medium: "audio", y: candidateY(idx) });
    }
  }

  if (candidates.length === 0) {
    return { kind: "gap", medium: medium === "audio" ? "audio" : "picture" };
  }

  let best = candidates[0]!;
  let bestDistance = Math.abs(pointerContentY - best.y);
  for (let i = 1; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    const distance = Math.abs(pointerContentY - candidate.y);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  return {
    kind: "gap",
    ...(best.before === undefined ? {} : { before: best.before }),
    medium: best.medium,
  };
}

/**
 * Single-owner SVML timeline drop target resolver shared by Bin/Catalog drags and existing clip drags.
 *
 * Direct-or-insert precedence (no cross-track jumping, no snap-back to source track):
 * 1. Direct gap -> accepted if valid in SVML zone/container rules; otherwise clamped to nearest valid zone gap
 *    when `allowFallback && allowFallbackGap` (`direct-gap`).
 * 2. Direct track that is unlocked, non-bracket, compatible, and placeable (`canPlaceOnTrack`) -> `direct-track`.
 * 3. Any other location inside the timeline (occupied track, locked track, incompatible track, or blank area)
 *    when `allowFallback && allowFallbackGap` -> nearest SVML-valid zone gap (`insert-gap`) so releasing
 *    inserts a new track right at the drop position.
 */
export function resolveTimelineDropTarget(input: {
  readonly tracks: TrackLayout;
  readonly index: TimelineIndex;
  readonly pointerContentY: number;
  readonly medium: "picture" | "audio" | "audiovisual";
  readonly directTrack: NleTimelineSceneTrack | undefined;
  readonly directGap: { readonly before?: string | undefined; readonly medium?: "picture" | "audio" | undefined } | undefined;
  /** Structural/role compatibility predicate (independent of track lock state). */
  readonly isCompatible: (track: NleTimelineSceneTrack) => boolean;
  readonly canPlaceOnTrack: (track: NleTimelineSceneTrack) => boolean;
  readonly allowFallback: boolean;
  readonly allowFallbackGap?: boolean;
  readonly gapOptions?: { readonly adjust?: boolean; readonly hasTransitionEndpoints?: boolean };
}): ResolvedTimelineDropTarget | undefined {
  const {
    tracks,
    index,
    pointerContentY,
    medium,
    directTrack,
    directGap,
    isCompatible,
    canPlaceOnTrack,
    allowFallback,
    allowFallbackGap = true,
    gapOptions,
  } = input;

  if (directGap !== undefined) {
    if (!allowFallbackGap) return undefined;
    if (canPlaceInTimelineGap(tracks, index, directGap, medium, gapOptions)) {
      return {
        target: {
          kind: "gap",
          ...(directGap.before === undefined ? {} : { before: directGap.before }),
          ...(directGap.medium === undefined ? {} : { medium: directGap.medium }),
        },
        source: "direct-gap",
      };
    }
    if (!allowFallback) return undefined;
    return {
      target: resolveNearestValidZoneGap(tracks, index, pointerContentY, medium, gapOptions),
      source: "direct-gap",
    };
  }

  if (
    directTrack !== undefined
    && !isTimelineBracketRowKind(directTrack.kind)
    && !directTrack.locked
    && isCompatible(directTrack)
    && canPlaceOnTrack(directTrack)
  ) {
    return {
      target: { kind: "track", track: directTrack.id },
      track: directTrack,
      source: "direct-track",
    };
  }

  if (!allowFallback || !allowFallbackGap) return undefined;
  return {
    target: resolveNearestValidZoneGap(tracks, index, pointerContentY, medium, gapOptions),
    source: "insert-gap",
  };
}

/**
 * Revalidate an earlier drop destination against a refreshed SVML timeline scene
 * (e.g., after async global library adoption). Falls back to a valid SVML insertion gap
 * whenever the target track disappeared, became locked/incompatible, lost room, or a gap became invalid.
 */
export function revalidateTimelineDropDestination(input: {
  readonly tracks: TrackLayout;
  readonly index: TimelineIndex;
  readonly destination: NleStudioDropDestination;
  readonly medium: "picture" | "audio" | "audiovisual";
  readonly isCompatible?: (track: NleTimelineSceneTrack) => boolean;
  readonly canPlaceOnTrack?: (track: NleTimelineSceneTrack) => boolean;
  readonly gapOptions?: { readonly adjust?: boolean; readonly hasTransitionEndpoints?: boolean };
}): NleStudioDropDestination {
  const { tracks, index, destination, medium, isCompatible, canPlaceOnTrack, gapOptions } = input;
  const fallbackBottomY = tracks.rows.at(-1)?.bottom ?? 0;
  if ("track" in destination) {
    const track = index.tracks.get(destination.track);
    if (
      track !== undefined
      && !isTimelineBracketRowKind(track.kind)
      && !track.locked
      && (isCompatible?.(track) ?? true)
      && (canPlaceOnTrack?.(track) ?? true)
    ) {
      return destination;
    }
    const rowTop = tracks.byId.get(destination.track)?.top ?? fallbackBottomY;
    return toStudioDropDestination(resolveNearestValidZoneGap(tracks, index, rowTop, medium, gapOptions));
  }
  const hasBefore = destination.before === undefined || index.tracks.has(destination.before);
  if (hasBefore && canPlaceInTimelineGap(tracks, index, destination, medium, gapOptions)) {
    return destination;
  }
  const rowTop = (destination.before !== undefined ? tracks.byId.get(destination.before)?.top : undefined) ?? fallbackBottomY;
  return toStudioDropDestination(resolveNearestValidZoneGap(tracks, index, rowTop, medium, gapOptions));
}

/** Replacing the transition under the pointer takes precedence over placing one at a nearby cut. */
export function transitionCutAt(index: TimelineIndex, at: number, track: string, radius: number): TransitionTarget | undefined {
  let nearest: TransitionTarget | undefined;
  for (const cut of index.queryTransitionTargets(at - radius, at + radius, true)) {
    if (cut.track !== track) continue;
    if (cut.endFrame !== undefined) {
      if (at >= cut.frame && at < cut.endFrame) return cut;
    } else if (!nearest || Math.abs(cut.frame - at) < Math.abs(nearest.frame - at)) {
      nearest = cut;
    }
  }
  return nearest;
}

export function editableSelection(scene: NleTimelineScene, ids: readonly string[]): string[] {
  const available = new Set(scene.tracks.filter(track => !track.locked).flatMap(track => track.items.map(item => item.id)));
  return [...new Set(ids)].filter(id => available.has(id));
}

export type TimelineGroupSelectionDescriptor =
  | { readonly kind: "unlink"; readonly id: string; readonly wholeGroup: boolean; readonly disabled: boolean }
  | { readonly kind: "link"; readonly partial: boolean; readonly disabled: boolean };

/** Pure locale-free group selection rule for context menus and shortcuts. */
export function describeGroupSelection(
  index: TimelineIndex,
  ids: readonly string[],
): TimelineGroupSelectionDescriptor | undefined {
  const selected = new Set(ids);
  const groups = [...new Set(ids.map(id => index.groups.get(id)).filter(group => group !== undefined))];
  const singleGroup = groups.length === 1 ? groups[0] : undefined;
  if (singleGroup !== undefined && ids.every(item => singleGroup.items.includes(item))) {
    return {
      kind: "unlink",
      id: singleGroup.id,
      wholeGroup: singleGroup.items.length === selected.size,
      disabled: index.editable(singleGroup.items).length !== singleGroup.items.length,
    };
  }
  if (selected.size < 2) return undefined;
  const partial = groups.some(group => group.items.some(item => !selected.has(item)));
  return {
    kind: "link",
    partial,
    disabled: partial || index.editable(ids).length !== selected.size,
  };
}

export function directionalSelection(scene: NleTimelineScene, frame: number, direction: "left" | "right"): string[] {
  const seeds = scene.tracks.filter(track => !track.locked).flatMap(track =>
    track.items
      .filter(item => (direction === "left" ? item.startFrame < frame : item.startFrame + item.durationFrames > frame))
      .map(item => item.id),
  );
  return [...nleLinkedItems(scene, seeds)];
}

export function selectionAtFrame(index: TimelineIndex, ids: readonly string[], frame: number): NleTimelineSceneItem[] {
  return index.itemsInOrder(new Set(ids)).filter(item => item.startFrame < frame && frame < item.startFrame + item.durationFrames);
}
