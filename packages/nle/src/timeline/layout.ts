import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import type {
  NleStudioDropDestination,
  NleStudioTimelinePreview,
  NleStudioTimelineProjection,
  NleStudioTransitionPictureEdgeRoom,
  NleStudioTransitionPictureRoom,
} from "../session/protocol.js";
import { studioFramePosition } from "../session/timeline-time.js";
import type { NleTimelineSceneItem, NleTimelineSceneTrack } from "../surface/projection-types.js";
import type { NleTimelineAppearance } from "../types.js";
import {
  TIMELINE_HANDLE_WIDTH,
  TIMELINE_MIN_CLIP_WIDTH,
  TIMELINE_MIN_CUT_WIDTH,
  TIMELINE_ROW_HEIGHT,
  TIMELINE_RULER_HEIGHT,
  timelineRowHeight,
} from "./geometry.js";
import { cutKey, type TimelineCut, type TimelineIndex } from "./index.js";

export type TimelineRect = { readonly left: number; readonly right: number; readonly top: number; readonly bottom: number };
export type TimelineViewport = { readonly left: number; readonly top: number; readonly width: number; readonly height: number };
export type TrimEdge = "start" | "end";
export type TimelinePreviewTrim = { readonly item: string; readonly edge: TrimEdge; readonly position: number; readonly at: ExactTemporalValue };
export type BoundaryChange =
  | ({ readonly kind: "trim" } & TimelinePreviewTrim)
  | { readonly kind: "roll"; readonly outgoing: string; readonly incoming: string; readonly position: number; readonly at: ExactTemporalValue }
  | { readonly kind: "cut-duration"; readonly cutKind: TimelineCut["kind"]; readonly id: string; readonly duration: ExactTemporalValue };

export function previewTrims(change: BoundaryChange): TimelinePreviewTrim[] {
  switch (change.kind) {
    case "trim": return [change];
    case "roll": return [
      { item: change.outgoing, edge: "end", position: change.position, at: change.at },
      { item: change.incoming, edge: "start", position: change.position, at: change.at },
    ];
    case "cut-duration": return [];
  }
}

export type TransitionRoom = {
  readonly incoming: string;
  readonly outgoing: string;
  readonly room: NleStudioTransitionPictureRoom[string];
  readonly cut: number;
  readonly outgoingStart: number;
  readonly incomingEnd: number;
};

export type TimelineBadge = "composition" | "group";

export function clipBadges(item: NleTimelineSceneItem): TimelineBadge[] {
  const badges: TimelineBadge[] = [];
  if (item.nestedComposition !== undefined) badges.push("composition");
  if (item.group !== undefined) badges.push("group");
  return badges;
}

/**
 * Floating clip ghost rendered directly on the timeline Canvas during clip moves and pending move commits.
 * `contentY` is in scroll-content vertical space (origin at top of `.nle-tracks`), so scrolling moves it naturally.
 */
export type TimelineFloatingClip = {
  readonly id: string;
  readonly title: string;
  readonly appearance: NleTimelineAppearance;
  readonly start: ExactTemporalValue;
  readonly startFrame: number;
  readonly durationFrames: number;
  readonly contentY: number;
  readonly height: number;
  readonly pending?: boolean;
  readonly invalid?: boolean;
  readonly badges?: readonly TimelineBadge[];
  readonly preview?: NleStudioTimelinePreview;
};

/**
 * Unified declarative slot for external placements (Bin/Catalog drag-in, pending media drop,
 * and asynchronous library card acquisition placeholders) rendered directly on the timeline Canvas.
 */
export type TimelinePendingSlot = {
  readonly id: string;
  readonly appearance: NleTimelineAppearance;
  readonly label: string;
  readonly frame: number;
  readonly durationFrames: number;
  /** Vertical center/top in timeline scroll-content Y coordinates; falls back to target track or insertion top. */
  readonly contentTop: number;
  readonly target?: NleStudioDropDestination;
  readonly preview?: NleStudioTimelinePreview;
  readonly shifted?: readonly string[];
  readonly snapFrame?: number;
  readonly blocked?: boolean;
  readonly status?: "preview" | "pending" | "acquiring";
  readonly progress?: number;
};

export function layoutTracks(tracks: readonly NleTimelineSceneTrack[], height: number) {
  const total = tracks.reduce((sum, track) => sum + timelineRowHeight(track), 0);
  const padding = Math.max(TIMELINE_ROW_HEIGHT, Math.floor((height - TIMELINE_RULER_HEIGHT - total) / 2));
  let y = TIMELINE_RULER_HEIGHT + padding;
  const zoneCounts = { picture: 0, offscreen: 0, audio: 0 };
  const rows = tracks.map((track, i) => {
    zoneCounts[track.zone]++;
    const top = y;
    y += timelineRowHeight(track);
    // The first row also has a top border. Track content has 3px margins and a 1px clip border.
    const contentTop = top + (i === 0 ? 4 : 3);
    const contentBottom = y - 4;
    return { track, top, bottom: y, contentTop, contentBottom, stripHeight: contentBottom - contentTop - 2 };
  });
  const byId = new Map(rows.map(row => [row.track.id, row]));
  return {
    rows,
    byId,
    padding,
    totalHeight: y + padding,
    zoneCounts,
    insertionTop: (before?: string) => (before === undefined ? y : byId.get(before)?.top),
  };
}

export type TrackLayout = ReturnType<typeof layoutTracks>;

export function rowAt(rows: TrackLayout["rows"], y: number): number {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid]!.bottom <= y) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function itemWindow(item: NleTimelineSceneItem, trims: readonly TimelinePreviewTrim[] | undefined) {
  let start = item.startFrame;
  let end = start + item.durationFrames;
  for (const trim of trims ?? []) {
    if (trim.edge === "start" && trim.position < end) start = trim.position;
    if (trim.edge === "end" && trim.position > start) end = trim.position;
  }
  return { start, duration: end - start };
}

/** Sparse changes over a stable projection. A drag only changes its endpoints and adjacent cuts. */
export function timelineEdits(
  index: TimelineIndex,
  pending: readonly BoundaryChange[],
  draft: BoundaryChange | undefined,
  shifted: ReadonlySet<string>,
  shift: number,
) {
  const trims = new Map<string, TimelinePreviewTrim[]>();
  const durations = new Map<string, ExactTemporalValue>();
  for (const change of draft ? [...pending, draft] : pending) {
    if (change.kind === "cut-duration") {
      durations.set(cutKey(change.cutKind, change.id), change.duration);
      continue;
    }
    for (const edit of previewTrims(change)) {
      const prior = trims.get(edit.item) ?? [];
      prior.push(edit);
      trims.set(edit.item, prior);
    }
  }
  function clipWindow(item: NleTimelineSceneItem) {
    const current = itemWindow(item, trims.get(item.id));
    if (shifted.has(item.id)) current.start += shift;
    return current;
  }
  function cutWindow(relation: TimelineCut) {
    const { kind, source } = relation;
    const { id, enabled, outgoing, incoming, cutFrame } = source;
    const left = trims.get(outgoing)?.findLast(edit => edit.edge === "end");
    const right = trims.get(incoming)?.findLast(edit => edit.edge === "start");
    const roll = left?.position === right?.position ? left : undefined;
    const cut = roll?.position ?? cutFrame;
    const offset = shifted.has(incoming) ? shift : 0;
    const middle = cut + offset;
    const duration = durations.get(cutKey(kind, id));
    const frames = duration === undefined ? source.durationFrames : studioFramePosition(duration, index.scene.editRate);
    return {
      id,
      kind,
      enabled,
      outgoing,
      incoming,
      cut,
      middle,
      authoredCut: cutFrame,
      cutTime: roll?.at ?? index.items.get(outgoing)!.end,
      duration: duration ?? source.duration,
      frames,
      start: !roll && !duration ? source.startFrame + offset : middle - frames / 2,
      end: !roll && !duration ? source.endFrame + offset : middle + frames / 2,
      curve: relation.kind === "crossfade" ? relation.source.curve : undefined,
    };
  }
  function adjacent(id: string) {
    const relations = index.cutsByItem.get(id);
    if (!relations) return undefined;
    const result: { incoming?: CutRelationWindow; outgoing?: CutRelationWindow } = {};
    for (const relation of relations) {
      const window = cutWindow(relation);
      const edge = window.outgoing === id ? "outgoing" : "incoming";
      if (!result[edge] || result[edge].frames < window.frames) result[edge] = window;
    }
    return result;
  }
  return { index, trims, durations, shift: shifted.size ? shift : 0, clipWindow, cutWindow, adjacent };
}

export type TimelineEdits = ReturnType<typeof timelineEdits>;
export type CutRelationWindow = ReturnType<TimelineEdits["cutWindow"]>;

export function canSplitAt(item: NleTimelineSceneItem, at: number, transitions: ReturnType<TimelineEdits["adjacent"]>): boolean {
  const epsilon = 1e-8;
  return item.affordances.split
    && at > item.startFrame + epsilon
    && at < item.startFrame + item.durationFrames - epsilon
    && (transitions?.incoming === undefined || at >= transitions.incoming.end - epsilon)
    && (transitions?.outgoing === undefined || at <= transitions.outgoing.start + epsilon);
}

export type TimelineFocus =
  | { readonly kind: "clip"; readonly id: string }
  | { readonly kind: TimelineCut["kind"]; readonly id: string; readonly handle?: "roll" | TrimEdge }
  | { readonly kind: "playhead" };

/** Pin by track and by relation kind. A selected cut keeps both endpoint clips laid out. */
export function timelinePins(
  edits: TimelineEdits,
  selection: ReadonlySet<string>,
  moving: ReadonlySet<string>,
  submitted: Iterable<string>,
  drop: string | undefined,
  transition: string | undefined,
  crossfade: string | undefined,
  dropTransition: string | undefined,
  focus: TimelineFocus | undefined,
) {
  const { index, trims, durations } = edits;
  const clips = new Map<string, Set<NleTimelineSceneItem>>();
  const cuts = new Map<string, Set<TimelineCut>>();
  function pinItem(id: string): void {
    const item = index.items.get(id);
    if (!item) return;
    const row = clips.get(item.track) ?? new Set();
    row.add(item);
    clips.set(item.track, row);
  }
  function pinCut(cut: TimelineCut | undefined, endpoints: boolean): void {
    if (!cut) return;
    const { outgoing, incoming } = cut.source;
    const track = index.items.get(outgoing)!.track;
    const row = cuts.get(track) ?? new Set();
    row.add(cut);
    cuts.set(track, row);
    if (endpoints) {
      pinItem(outgoing);
      pinItem(incoming);
    }
  }
  if (focus?.kind === "clip") pinItem(focus.id);
  else if (focus && focus.kind !== "playhead") pinCut(index.cuts.get(cutKey(focus.kind, focus.id)), true);
  for (const id of [...selection, ...trims.keys()]) {
    pinItem(id);
    for (const cut of index.cutsByItem.get(id) ?? []) pinCut(cut, false);
  }
  for (const id of moving) pinItem(id);
  for (const id of submitted) pinItem(id);
  if (drop !== undefined) pinItem(drop);
  for (const key of durations.keys()) pinCut(index.cuts.get(key), true);
  for (const id of [transition, dropTransition]) {
    if (id !== undefined) pinCut(index.cuts.get(cutKey("transition", id)), true);
  }
  if (crossfade !== undefined) pinCut(index.cuts.get(cutKey("crossfade", crossfade)), true);
  return { clips, cuts };
}

function candidates<T>(
  query: (left: number, right: number) => T[],
  left: number,
  right: number,
  shift: number,
  pinned: ReadonlySet<T> | undefined,
  visible: boolean,
): Set<T> {
  const hits = new Set(visible ? query(left, right) : []);
  if (visible && shift !== 0) {
    for (const value of query(left - shift, right - shift)) hits.add(value);
  }
  if (pinned) {
    for (const value of pinned) hits.add(value);
  }
  return hits;
}

/** Horizontal coordinates are relative to frame zero, vertical coordinates to the scroller content. */
export function layoutClips(
  edits: TimelineEdits,
  track: string,
  pixels: number,
  left: number,
  right: number,
  pinned?: ReadonlySet<NleTimelineSceneItem>,
  visible = true,
) {
  const row = edits.index.rows.get(track)!;
  const clips = candidates(row.clips, (left - TIMELINE_MIN_CLIP_WIDTH) / pixels, right / pixels, edits.shift, pinned, visible);
  // A trim can extend into a marquee before its receipt updates the authored index.
  if (!pinned) {
    for (const id of edits.trims.keys()) {
      const item = edits.index.items.get(id);
      if (item?.track === track) clips.add(item);
    }
  }
  const result = [];
  for (const item of clips) {
    const current = edits.clipWindow(item);
    const x = current.start * pixels;
    const span = current.duration * pixels;
    const width = Math.max(TIMELINE_MIN_CLIP_WIDTH, span);
    if ((!visible || x + width <= left || x >= right) && !pinned?.has(item)) continue;
    const transitions = edits.adjacent(item.id);
    const { incoming, outgoing } = transitions ?? {};
    result.push({
      item,
      current,
      left: x,
      width,
      span,
      transitions,
      leading: incoming && Math.max(0, incoming.middle * pixels - x),
      titleStart: incoming && Math.max(0, incoming.end * pixels - x),
      trailing: outgoing && Math.max(0, x + width - outgoing.middle * pixels),
      titleEnd: outgoing && Math.max(0, x + width - outgoing.start * pixels),
    });
  }
  return result;
}

function layoutCuts(
  edits: TimelineEdits,
  track: string,
  pixels: number,
  left: number,
  right: number,
  pinned: ReadonlySet<TimelineCut> | undefined,
  visible: boolean,
) {
  const row = edits.index.rows.get(track)!;
  const margin = TIMELINE_MIN_CUT_WIDTH / (2 * pixels);
  const cuts = candidates(row.cuts, left / pixels - margin, right / pixels + margin, edits.shift, pinned, visible);
  const result = [];
  for (const cut of cuts) {
    const window = edits.cutWindow(cut);
    const width = window.frames * pixels;
    const handleSpan = Math.max(TIMELINE_MIN_CUT_WIDTH, width);
    const handleLeft = window.middle * pixels - handleSpan / 2;
    if ((!visible || handleLeft + handleSpan <= left || handleLeft >= right) && !pinned?.has(cut)) continue;
    result.push({ window, left: window.start * pixels, width, handleLeft, handleSpan });
  }
  return result;
}

export function timelineWindow(viewport: TimelineViewport, interacting: boolean, purpose: "clips" | "prefetch") {
  const width = viewport.width || 900;
  const height = viewport.height || 600;
  const scale = purpose === "prefetch" ? 2 : 1;
  const extraX = interacting ? 160 : scale * Math.max(480, Math.round(width * 0.75));
  const extraY = interacting ? 64 : scale * Math.max(900, Math.round(height * 0.5));
  return {
    left: Math.max(0, viewport.left - extraX),
    right: viewport.left + width + extraX,
    top: viewport.top + TIMELINE_RULER_HEIGHT - extraY,
    bottom: viewport.top + height + extraY,
  };
}

export type TimelineLayoutControls = {
  readonly projection: NleStudioTimelineProjection;
  readonly selection: ReadonlySet<string>;
  readonly moving: ReadonlySet<string>;
  readonly transition: string | undefined;
  readonly crossfade: string | undefined;
  readonly handles: boolean;
  readonly pending: readonly BoundaryChange[];
};

export function layoutTimeline(
  tracks: TrackLayout,
  edits: TimelineEdits,
  pins: ReturnType<typeof timelinePins>,
  viewport: TimelineViewport,
  pixels: number,
  interacting: boolean,
  controls: TimelineLayoutControls,
) {
  const { time } = edits.index;
  const { projection, selection, moving, pending } = controls;
  const busy = new Set(pending.flatMap(previewTrims).map(edit => edit.item));
  const { left, right, top, bottom } = timelineWindow(viewport, interacting, "clips");
  return tracks.rows.map(row => {
    const id = row.track.id;
    const visible = row.bottom > top && row.top < bottom;
    const handles = controls.handles && !row.track.locked;
    const clips = layoutClips(edits, id, pixels, left, right, pins.clips.get(id), visible).map(clip => {
      const item = clip.item.id;
      const selected = selection.has(item);
      const trim = handles && selected && !moving.has(item) && clip.span >= TIMELINE_MIN_CLIP_WIDTH ? time.trims[item] : undefined;
      return { ...clip, selected, trim, trimWidth: Math.min(TIMELINE_HANDLE_WIDTH, clip.span / 4) };
    });
    const cuts = layoutCuts(edits, id, pixels, left, right, pins.cuts.get(id), visible).map(cut => {
      const { kind, id: cutId, outgoing, incoming, middle, frames } = cut.window;
      const selected = controls[kind] === cutId;
      const blocked = busy.has(outgoing) || busy.has(incoming);
      const range = time.rolls[cutId];
      const edge = selection.has(outgoing) ? ("end" as const) : selection.has(incoming) ? ("start" as const) : undefined;
      const roll = handles && !selected && range && edge ? {
        edge,
        range,
        width: TIMELINE_HANDLE_WIDTH,
        left: middle * pixels - (edge === "end" ? TIMELINE_HANDLE_WIDTH : 0),
        blocked: blocked || pending.some(edit => edit.kind === "cut-duration" && edit.cutKind === kind && edit.id === cutId),
      } : undefined;
      const bounds = kind === "crossfade" ? projection.crossfadeDurationRanges[cutId] : projection.transitionDurationRanges[cutId];
      const limits = bounds && time.range(bounds);
      const resize = handles && selected && bounds && limits
        && (limits.maximum > limits.minimum || Math.abs(frames - limits.minimum) > 1e-8)
        ? { bounds, limits, blocked, width: Math.min(TIMELINE_HANDLE_WIDTH, cut.handleSpan / 2) } : undefined;
      return { ...cut, selected, roll, resize };
    });
    return { ...row, gaps: edits.index.rows.get(id)!.gaps, clips, cuts };
  });
}

export type TimelineLayout = ReturnType<typeof layoutTimeline>;

function heldPictureFrames(
  half: number,
  edge: NleStudioTransitionPictureEdgeRoom | undefined,
  delta: number,
  direction: 1 | -1,
): number {
  if (edge === undefined) return 0;
  const projected = edge.roll === undefined ? 0
    : Math.max(edge.roll.minimumDeltaFrames, Math.min(edge.roll.maximumDeltaFrames, delta));
  return Math.max(0, Math.min(half, half - edge.movingFrames - direction * projected));
}

export function cutCoverage(
  window: CutRelationWindow,
  index: TimelineIndex,
  audio: NleStudioTimelineProjection["crossfadeAudioRoom"],
  picture: ReadonlyMap<string, TransitionRoom> | undefined,
) {
  const { id, kind, incoming, outgoing, cut, authoredCut, frames } = window;
  const half = frames / 2;
  if (kind === "crossfade") {
    const room = audio[id];
    const delta = cut - authoredCut;
    const tail = room === undefined ? half : Math.max(0, room.outgoingTailFrames - delta);
    const lead = room === undefined ? half : Math.max(0, room.incomingLeadFrames + delta);
    return {
      leftHold: 0,
      rightHold: 0,
      outEndRatio: 0.5 + Math.min(half, tail) / frames,
      inStartRatio: 0.5 - Math.min(half, lead) / frames,
    };
  }
  const cached = picture?.get(id);
  const resolved = cached?.incoming === incoming && cached.outgoing === outgoing ? cached : undefined;
  const left = index.items.get(outgoing)!;
  const right = index.items.get(incoming)!;
  const delta = resolved && Math.abs(resolved.outgoingStart - left.startFrame) < 1e-8
    && Math.abs(resolved.incomingEnd - right.startFrame - right.durationFrames) < 1e-8 ? cut - resolved.cut : 0;
  return {
    leftHold: heldPictureFrames(half, resolved?.room.incoming, delta, 1),
    rightHold: heldPictureFrames(half, resolved?.room.outgoing, delta, -1),
    outEndRatio: 1,
    inStartRatio: 0,
  };
}
