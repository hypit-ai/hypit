import type { ExactTemporalValue, TemporalRate } from "@hypit/temporal/algebra";
import type { NleTimelineScene, NleTimelineSceneItem, NleTimelineSceneTrack } from "@hypit/nle/surface";
import type { NleStudioTransitionPictureEdgeRoom, NleStudioTransitionPictureRoom } from "@hypit/nle/session/protocol";
import { timecode } from "./timecode.js";
import {
  labelWidth,
  rowHeight,
  rowSize,
  rulerHeight,
  timelineItemLabel,
  timelineOrigin,
  timelineStartPadding,
  timelineTrackPresentation,
  type TimelineTrackPresentation,
} from "./timelineGeometry.js";

export type TimelineRect = {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
};

export type TrimEdge = "start" | "end";
export type TimelineBadge = "composition" | "group";

export type TimelinePreviewTrim = {
  readonly edge: TrimEdge;
  readonly position: number;
  readonly at: ExactTemporalValue;
};

export type PendingTrim = TimelinePreviewTrim & { readonly item: string };

export type BoundaryChange =
  | { readonly kind: "item-edges"; readonly edits: readonly PendingTrim[] }
  | { readonly kind: "transition-duration"; readonly transition: string; readonly duration: number };

export type BoundaryDraft = {
  readonly change: BoundaryChange;
  readonly snapFrame: number | undefined;
};

export type TimelinePositionRange = {
  readonly minimum: number;
  readonly maximum: number;
};

export type TimelineTrimRange = {
  readonly start?: TimelinePositionRange | undefined;
  readonly end?: TimelinePositionRange | undefined;
};

export type TransitionWindow = {
  readonly id: string;
  readonly start: number;
  readonly end: number;
  readonly middle: number;
  readonly cut: number;
  readonly outgoing: string;
  readonly incoming: string;
};

export type ClipTransitions = {
  readonly incoming?: TransitionWindow | undefined;
  readonly outgoing?: TransitionWindow | undefined;
};

export type TransitionRoom = Pick<TransitionWindow, "incoming" | "outgoing"> & {
  readonly room: NleStudioTransitionPictureRoom[string];
  readonly cut: number;
  readonly outgoingStart: number;
  readonly incomingEnd: number;
};

export type TimelineGap = {
  readonly start: number;
  readonly end: number;
};

export type TimelineRulerTick = {
  readonly frame: number;
  readonly x: number;
  readonly minorX: number | undefined;
  readonly label: string;
};

export type TimelineLayoutRuler = {
  readonly height: number;
  readonly scaleLeft: number;
  readonly scaleRight: number;
  readonly scaleBottom: number;
  readonly frameStep: number | undefined;
  readonly ticks: readonly TimelineRulerTick[];
  readonly frameHighlight: { readonly left: number; readonly width: number; readonly visible: boolean };
};

export type TimelineLayoutPlayhead = {
  readonly frame: number;
  readonly contentX: number;
  readonly viewportX: number;
  readonly visible: boolean;
  readonly adsorbed: boolean;
  readonly handleViewportRect: TimelineRect | undefined;
};

export type TimelineLayoutClip = {
  readonly item: NleTimelineSceneItem;
  readonly trackId: string;
  readonly trackIndex: number;
  readonly role: NleTimelineSceneTrack["role"];
  readonly presentation: TimelineTrackPresentation;
  readonly rect: TimelineRect;
  readonly contentRect: TimelineRect;
  readonly spanPx: number;
  readonly startFrame: number;
  readonly durationFrames: number;
  readonly selected: boolean;
  readonly moving: boolean;
  readonly pendingMove: boolean;
  readonly enabled: boolean;
  readonly locked: boolean;
  readonly dropTarget: boolean;
  readonly hasTransitions: boolean;
  readonly transitionLeadingPx: number;
  readonly transitionTrailingPx: number;
  readonly transitionTitleStartPx: number;
  readonly transitionTitleEndPx: number;
  readonly trimNarrow: boolean;
  readonly trimStartRect: TimelineRect | undefined;
  readonly trimEndRect: TimelineRect | undefined;
  readonly title: string;
  readonly durationLabel: string;
  readonly badges: readonly TimelineBadge[];
  readonly cutLineContentX: number | undefined;
};

export type TimelineLayoutTransition = {
  readonly id: string;
  readonly trackId: string;
  readonly trackIndex: number;
  readonly outgoing: string;
  readonly incoming: string;
  readonly start: number;
  readonly end: number;
  readonly middle: number;
  readonly cut: number;
  readonly rect: TimelineRect;
  readonly title: string;
  readonly durationLabel: string;
  readonly label: string;
  readonly selected: boolean;
  readonly dropTarget: boolean;
  readonly leftHoldPx: number;
  readonly rightHoldPx: number;
  readonly rollHandle: {
    readonly edge: TrimEdge;
    readonly rect: TimelineRect;
    readonly blocked: boolean;
    readonly range: TimelinePositionRange;
  } | undefined;
  readonly trimHandles: {
    readonly startRect: TimelineRect;
    readonly endRect: TimelineRect;
    readonly blocked: boolean;
    readonly range: TimelinePositionRange;
  } | undefined;
};

export type TimelineLayoutPendingClip = {
  readonly itemId: string;
  readonly trackId: string;
  readonly viewportRect: TimelineRect;
};

export type TimelineLayoutTrack = {
  readonly track: NleTimelineSceneTrack;
  readonly index: number;
  readonly top: number;
  readonly bottom: number;
  readonly height: number;
  readonly contentTop: number;
  readonly contentBottom: number;
  readonly contentHeight: number;
  readonly clipStripHeight: number;
  readonly highlighted: boolean;
  readonly reordering: boolean;
  readonly gaps: readonly TimelineGap[];
  readonly clips: readonly TimelineLayoutClip[];
  readonly transitions: readonly TimelineLayoutTransition[];
};

export type TimelineLayoutViewport = {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
};

export type TimelineLayout = {
  readonly viewport: TimelineLayoutViewport;
  readonly pixels: number;
  readonly fps: number;
  readonly contentWidth: number;
  readonly totalWidth: number;
  readonly trackPadding: number;
  readonly totalContentHeight: number;
  readonly ruler: TimelineLayoutRuler;
  readonly playhead: TimelineLayoutPlayhead;
  readonly tracks: readonly TimelineLayoutTrack[];
  readonly trackById: ReadonlyMap<string, TimelineLayoutTrack>;
  readonly clipById: ReadonlyMap<string, TimelineLayoutClip>;
  readonly transitionById: ReadonlyMap<string, TimelineLayoutTransition>;
  readonly clipTransitions: ReadonlyMap<string, ClipTransitions>;
  readonly pendingClips: readonly TimelineLayoutPendingClip[];
  readonly tool: "select" | "cut" | "left" | "right";
};

export type ComputeTimelineLayoutInput = {
  readonly scene: NleTimelineScene;
  readonly visibleTracks: readonly NleTimelineSceneTrack[];
  readonly viewport: TimelineLayoutViewport;
  readonly pixels: number;
  readonly contentWidth: number;
  readonly endFrame: number;
  readonly playheadFrame: number;
  readonly tool: "select" | "cut" | "left" | "right";
  readonly selectionSet: ReadonlySet<string>;
  readonly selectedTransition: string | undefined;
  readonly movingIds: ReadonlySet<string>;
  readonly pendingMoveIds: ReadonlySet<string>;
  readonly pendingFloatingClips?: readonly {
    readonly itemId: string;
    readonly trackId: string;
    readonly viewportRect: TimelineRect;
  }[] | undefined;
  readonly previewTrims: ReadonlyMap<string, readonly PendingTrim[]>;
  readonly durationEdits: ReadonlyMap<string, number>;
  readonly pendingTrims: readonly PendingTrim[];
  readonly pendingChanges: readonly BoundaryChange[];
  readonly trimRanges: Readonly<Record<string, TimelineTrimRange>>;
  readonly rollRanges: Readonly<Record<string, TimelinePositionRange>>;
  readonly transitionDurationRanges: Readonly<Record<string, TimelinePositionRange>>;
  readonly transitionTitles: Readonly<Record<string, string>>;
  readonly defaultTransitionTitle: string;
  readonly pictureRoom?: ReadonlyMap<string, TransitionRoom> | undefined;
  readonly shiftedByMedia?: ReadonlySet<string> | undefined;
  readonly shiftFrames?: number | undefined;
  readonly highlightedTrack?: string | undefined;
  readonly reorderingTrackId?: string | undefined;
  readonly dropItemId?: string | undefined;
  readonly dropTransitionId?: string | undefined;
  readonly cutCursor?: { readonly track: string; readonly frame: number } | undefined;
  readonly guideFrame?: number | undefined;
  readonly seekSnapped?: boolean | undefined;
  readonly handlesVisible?: boolean | undefined;
};

const frameIntervals = [1, 2, 5, 10, 15];
const secondIntervals = [1, 2, 5, 10, 30, 60, 120, 300, 600];

export function makeRect(left: number, top: number, width: number, height: number): TimelineRect {
  const safeW = Math.max(0, width);
  const safeH = Math.max(0, height);
  return { left, top, right: left + safeW, bottom: top + safeH, width: safeW, height: safeH };
}

export function pointInRect(x: number, y: number, rect: TimelineRect): boolean {
  return x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
}

export function heldPictureFrames(
  half: number,
  edge: NleStudioTransitionPictureEdgeRoom | undefined,
  delta: number,
  direction: 1 | -1,
): number {
  if (edge === undefined) return 0;
  const projected = edge.roll === undefined
    ? 0
    : Math.max(edge.roll.minimumDeltaFrames, Math.min(edge.roll.maximumDeltaFrames, delta));
  return Math.max(0, Math.min(half, half - edge.movingFrames - direction * projected));
}

export function itemWindow(item: Pick<NleTimelineSceneItem, "id" | "startFrame" | "durationFrames">, pending: readonly PendingTrim[]) {
  let start = item.startFrame;
  let end = start + item.durationFrames;
  for (const trim of pending) {
    if (trim.item === item.id) {
      if (trim.edge === "start" && trim.position < end) start = trim.position;
      if (trim.edge === "end" && trim.position > start) end = trim.position;
    }
  }
  return { start, duration: end - start };
}

export function canSplitAt(
  item: Pick<NleTimelineSceneItem, "startFrame" | "durationFrames" | "affordances">,
  at: number,
  transitions: ClipTransitions | undefined,
): boolean {
  const epsilon = 1e-8;
  return item.affordances.split
    && at > item.startFrame + epsilon
    && at < item.startFrame + item.durationFrames - epsilon
    && (transitions?.incoming === undefined || at >= transitions.incoming.end - epsilon)
    && (transitions?.outgoing === undefined || at <= transitions.outgoing.start + epsilon);
}

export function computeTrackGaps(items: readonly Pick<NleTimelineSceneItem, "startFrame" | "durationFrames">[]): readonly TimelineGap[] {
  const intervals = [...items].sort((left, right) => left.startFrame - right.startFrame);
  let end = 0;
  const gaps: TimelineGap[] = [];
  for (const item of intervals) {
    if (end < item.startFrame) gaps.push({ start: end, end: item.startFrame });
    end = Math.max(end, item.startFrame + item.durationFrames);
  }
  return gaps;
}

export function computeClipBadges(item: Pick<NleTimelineSceneItem, "nestedComposition" | "group">): readonly TimelineBadge[] {
  const badges: TimelineBadge[] = [];
  if (item.nestedComposition !== undefined) badges.push("composition");
  if (item.group !== undefined) badges.push("group");
  return badges;
}

export function computeRulerTicks(
  timeViewportLeft: number,
  viewportWidth: number,
  endFrame: number,
  pixels: number,
  fps: number,
): { readonly frameStep: number | undefined; readonly ticks: readonly TimelineRulerTick[] } {
  const rate = Math.max(1, Math.round(fps));
  const stepFrame = frameIntervals.find(step => step < rate && step * pixels >= 64);
  const tickSeconds = 78 / (pixels * fps);
  const seconds = secondIntervals.find(step => step >= tickSeconds) ?? Math.ceil(tickSeconds / 600) * 600;
  const step = stepFrame ?? Math.max(1, Math.round(seconds * fps));
  const tickWidth = step * pixels;
  const first = Math.max(0, Math.floor((timeViewportLeft - viewportWidth) / tickWidth) - 1);
  const last = Math.min(Math.floor(endFrame / step), Math.ceil((timeViewportLeft + 2 * viewportWidth) / tickWidth) + 1);
  const midpoint = stepFrame === undefined ? step / 2 : Math.floor(step / 2);
  const hasMinor = stepFrame !== 1;
  const ticks: TimelineRulerTick[] = [];
  for (let index = 0; index <= last - first; index += 1) {
    const value = (first + index) * step;
    const x = timelineOrigin + value * pixels;
    let label: string;
    if (stepFrame === undefined) {
      label = timecode(value, fps);
    } else {
      const offset = value % rate;
      label = offset === 0 ? timecode(value, fps).split(":").slice(0, -1).join(":") : `${offset}f`;
    }
    ticks.push({
      frame: value,
      x,
      minorX: hasMinor ? x + midpoint * pixels : undefined,
      label,
    });
  }
  return { frameStep: stepFrame, ticks };
}

export function computeTrackPadding(visibleTracks: readonly Pick<NleTimelineSceneTrack, "role">[], viewportHeight: number): number {
  const tracksHeight = visibleTracks.reduce((height, track) => height + rowSize(track), 0);
  return Math.max(rowHeight, Math.floor((viewportHeight - rulerHeight - tracksHeight) / 2));
}

/**
 * Pure layout computation for the entire timeline track & ruler area in scroller content coordinates.
 * Matches DOM box-model geometry (.nle-ruler, .nle-track, .nle-track-content, .nle-clip, .nle-trim,
 * .nle-transition-block, .nle-roll-handle, .nle-transition-trims, .nle-playhead-control) to the pixel.
 */
export function computeTimelineLayout(input: ComputeTimelineLayoutInput): TimelineLayout {
  const {
    scene,
    visibleTracks,
    viewport,
    pixels,
    contentWidth,
    endFrame,
    playheadFrame,
    tool,
    selectionSet,
    selectedTransition,
    movingIds,
    pendingMoveIds,
    pendingFloatingClips = [],
    previewTrims,
    durationEdits,
    pendingTrims,
    pendingChanges,
    trimRanges,
    rollRanges,
    transitionDurationRanges,
    transitionTitles,
    defaultTransitionTitle,
    pictureRoom,
    shiftedByMedia,
    shiftFrames = 0,
    highlightedTrack,
    reorderingTrackId,
    dropItemId,
    dropTransitionId,
    cutCursor,
    guideFrame,
    seekSnapped = false,
    handlesVisible = true,
  } = input;

  const fps = scene.editRate.numerator / scene.editRate.denominator;
  const trackPadding = computeTrackPadding(visibleTracks, viewport.height);
  const sceneItems = new Map<string, NleTimelineSceneItem>();
  for (const track of scene.tracks) {
    for (const item of track.items) sceneItems.set(item.id, item);
  }

  // Resolve transitions per track and per clip endpoint.
  const trackTransitionsMap = new Map<string, TransitionWindow[]>();
  const clipTransitions = new Map<string, ClipTransitions>();
  const wider = (current: TransitionWindow | undefined, candidate: TransitionWindow) =>
    current === undefined || (candidate.end - candidate.start) > (current.end - current.start) ? candidate : current;

  for (const { id, outgoing, incoming, durationFrames, cutFrame } of scene.transitions) {
    const left = sceneItems.get(outgoing);
    if (left === undefined) continue;
    const leftEdge = previewTrims.get(outgoing)?.findLast(edit => edit.edge === "end");
    const rightEdge = previewTrims.get(incoming)?.findLast(edit => edit.edge === "start");
    const mediaOffset = shiftedByMedia?.has(incoming) ? shiftFrames : 0;
    const cut = leftEdge?.position === rightEdge?.position ? leftEdge?.position ?? cutFrame : cutFrame;
    const middle = cut + mediaOffset;
    const half = (durationEdits.get(id) ?? durationFrames) / 2;
    const transition: TransitionWindow = { id, outgoing, incoming, cut, start: middle - half, end: middle + half, middle };
    const windows = trackTransitionsMap.get(left.track) ?? [];
    windows.push(transition);
    trackTransitionsMap.set(left.track, windows);
    clipTransitions.set(outgoing, { ...clipTransitions.get(outgoing), outgoing: wider(clipTransitions.get(outgoing)?.outgoing, transition) });
    clipTransitions.set(incoming, { ...clipTransitions.get(incoming), incoming: wider(clipTransitions.get(incoming)?.incoming, transition) });
  }

  const tracks: TimelineLayoutTrack[] = [];
  const trackById = new Map<string, TimelineLayoutTrack>();
  const clipById = new Map<string, TimelineLayoutClip>();
  const transitionById = new Map<string, TimelineLayoutTransition>();

  let y = rulerHeight + trackPadding;
  for (let trackIndex = 0; trackIndex < visibleTracks.length; trackIndex += 1) {
    const track = visibleTracks[trackIndex]!;
    const height = rowSize(track);
    const top = y;
    const bottom = y + height;
    // Matches CSS: .nle-track-top + .nle-track has 1px border-top; all .nle-track have 1px border-bottom;
    // .nle-track-content has margin-block: 3px.
    const borderTop = trackIndex === 0 ? 1 : 0;
    const borderBottom = 1;
    const contentTop = top + borderTop + 3;
    const contentBottom = bottom - borderBottom - 3;
    const contentHeight = Math.max(1, contentBottom - contentTop);
    // .nle-clip has 1px transparent border around .nle-clip-content.
    const clipStripHeight = Math.max(1, contentHeight - 2);
    const presentation = timelineTrackPresentation(track.role);

    const clips: TimelineLayoutClip[] = [];
    for (const item of track.items) {
      const edits = previewTrims.get(item.id);
      const unshifted = itemWindow(item, edits ?? []);
      const current = shiftedByMedia?.has(item.id) ? { ...unshifted, start: unshifted.start + shiftFrames } : unshifted;
      const clipLeftLocal = current.start * pixels;
      const spanPx = current.duration * pixels;
      const clipWidth = Math.max(8, spanPx);
      const rect = makeRect(timelineOrigin + clipLeftLocal, contentTop, clipWidth, contentHeight);
      const contentRect = makeRect(rect.left + 1, rect.top + 1, Math.max(0, rect.width - 2), Math.max(0, rect.height - 2));

      const selected = selectionSet.has(item.id);
      const moving = movingIds.has(item.id);
      const pendingMove = pendingMoveIds.has(item.id);
      const trim = trimRanges[item.id];
      const transitions = clipTransitions.get(item.id);

      const transitionLeadingPx = transitions?.incoming === undefined
        ? 0
        : Math.max(0, transitions.incoming.middle * pixels - clipLeftLocal);
      const transitionTrailingPx = transitions?.outgoing === undefined
        ? 0
        : Math.max(0, clipLeftLocal + clipWidth - transitions.outgoing.middle * pixels);
      const transitionTitleStartPx = transitions?.incoming === undefined
        ? 0
        : Math.max(0, transitions.incoming.end * pixels - clipLeftLocal);
      const transitionTitleEndPx = transitions?.outgoing === undefined
        ? 0
        : Math.max(0, clipLeftLocal + clipWidth - transitions.outgoing.start * pixels);

      const trimNarrow = spanPx < 8;
      const showTrimHandles = selected && !moving && tool === "select" && !trimNarrow && (trim?.start !== undefined || trim?.end !== undefined);
      const trimHandleWidth = Math.min(8, spanPx * 0.25);
      const trimStartRect = showTrimHandles && trim?.start !== undefined
        ? makeRect(timelineOrigin + clipLeftLocal, contentTop, trimHandleWidth, contentHeight)
        : undefined;
      const trimEndRect = showTrimHandles && trim?.end !== undefined
        ? makeRect(timelineOrigin + clipLeftLocal + spanPx - trimHandleWidth, contentTop, trimHandleWidth, contentHeight)
        : undefined;

      const cutVisible = tool === "cut"
        && cutCursor?.track === track.id
        && cutCursor.frame >= item.startFrame
        && cutCursor.frame <= item.startFrame + item.durationFrames;

      const layoutClip: TimelineLayoutClip = {
        item,
        trackId: track.id,
        trackIndex,
        role: track.role,
        presentation,
        rect,
        contentRect,
        spanPx,
        startFrame: current.start,
        durationFrames: current.duration,
        selected,
        moving,
        pendingMove,
        enabled: item.enabled,
        locked: track.locked,
        dropTarget: dropItemId === item.id,
        hasTransitions: transitions !== undefined,
        transitionLeadingPx,
        transitionTrailingPx,
        transitionTitleStartPx,
        transitionTitleEndPx,
        trimNarrow,
        trimStartRect,
        trimEndRect,
        title: timelineItemLabel(item, track.role),
        durationLabel: timecode(current.duration, fps),
        badges: computeClipBadges(item),
        cutLineContentX: cutVisible ? timelineOrigin + cutCursor.frame * pixels : undefined,
      };
      clips.push(layoutClip);
      clipById.set(item.id, layoutClip);
    }

    const transitions: TimelineLayoutTransition[] = [];
    for (const window of trackTransitionsMap.get(track.id) ?? []) {
      const { id, start, end, middle, cut, outgoing, incoming } = window;
      const transitionWidth = (end - start) * pixels;
      const title = transitionTitles[id] ?? defaultTransitionTitle;
      const durationLabel = timecode(end - start, fps);
      const label = `${title} / ${durationLabel}`;
      const selected = selectedTransition === id;
      const rollRange = rollRanges[id];
      const durationRange = transitionDurationRanges[id];
      const rollEdge: TrimEdge | undefined = selectionSet.has(outgoing) ? "end" : selectionSet.has(incoming) ? "start" : undefined;
      const endpointsBusy = pendingTrims.some(edit => edit.item === outgoing || edit.item === incoming);
      const rollBlocked = endpointsBusy || pendingChanges.some(edit => edit.kind === "transition-duration" && edit.transition === id);

      const cached = pictureRoom?.get(id);
      const resolved = cached?.incoming === incoming && cached.outgoing === outgoing ? cached : undefined;
      const leftItem = sceneItems.get(outgoing);
      const rightItem = sceneItems.get(incoming);
      const delta = resolved !== undefined && leftItem !== undefined && rightItem !== undefined
        && Math.abs(resolved.outgoingStart - leftItem.startFrame) < 1e-8
        && Math.abs(resolved.incomingEnd - rightItem.startFrame - rightItem.durationFrames) < 1e-8
        ? cut - resolved.cut
        : 0;
      const half = (end - start) / 2;
      const leftHoldPx = heldPictureFrames(half, resolved?.room.incoming, delta, 1) * pixels;
      const rightHoldPx = heldPictureFrames(half, resolved?.room.outgoing, delta, -1) * pixels;

      // .nle-transition-block has inset-block: 1px inside .nle-track-content
      const rect = makeRect(timelineOrigin + start * pixels, contentTop + 1, transitionWidth, Math.max(0, contentHeight - 2));

      let rollHandle: TimelineLayoutTransition["rollHandle"];
      if (handlesVisible && tool === "select" && !selected && rollEdge !== undefined && rollRange !== undefined) {
        const rollLeft = timelineOrigin + middle * pixels - (rollEdge === "end" ? 8 : 0);
        rollHandle = {
          edge: rollEdge,
          rect: makeRect(rollLeft, contentTop, 8, contentHeight),
          blocked: rollBlocked,
          range: rollRange,
        };
      }

      let trimHandles: TimelineLayoutTransition["trimHandles"];
      if (
        handlesVisible
        && tool === "select"
        && selected
        && durationRange !== undefined
        && (durationRange.maximum > durationRange.minimum || Math.abs(end - start - durationRange.minimum) > 1e-8)
      ) {
        const handleSpan = Math.max(12, transitionWidth);
        const containerLeft = timelineOrigin + middle * pixels - handleSpan / 2;
        const handleW = Math.min(8, handleSpan * 0.5);
        trimHandles = {
          startRect: makeRect(containerLeft, contentTop + 1, handleW, Math.max(0, contentHeight - 2)),
          endRect: makeRect(containerLeft + handleSpan - handleW, contentTop + 1, handleW, Math.max(0, contentHeight - 2)),
          blocked: endpointsBusy,
          range: durationRange,
        };
      }

      const layoutTransition: TimelineLayoutTransition = {
        id,
        trackId: track.id,
        trackIndex,
        outgoing,
        incoming,
        start,
        end,
        middle,
        cut,
        rect,
        title,
        durationLabel,
        label,
        selected,
        dropTarget: dropTransitionId === id,
        leftHoldPx,
        rightHoldPx,
        rollHandle,
        trimHandles,
      };
      transitions.push(layoutTransition);
      transitionById.set(id, layoutTransition);
    }

    const layoutTrack: TimelineLayoutTrack = {
      track,
      index: trackIndex,
      top,
      bottom,
      height,
      contentTop,
      contentBottom,
      contentHeight,
      clipStripHeight,
      highlighted: highlightedTrack === track.id,
      reordering: reorderingTrackId === track.id,
      gaps: computeTrackGaps(track.items),
      clips,
      transitions,
    };
    tracks.push(layoutTrack);
    trackById.set(track.id, layoutTrack);
    y = bottom;
  }

  const totalContentHeight = Math.max(viewport.height, y + trackPadding);
  const timeViewportLeft = viewport.left - timelineStartPadding;
  const { frameStep, ticks } = computeRulerTicks(timeViewportLeft, viewport.width, endFrame, pixels, fps);
  const ruler: TimelineLayoutRuler = {
    height: rulerHeight,
    scaleLeft: timelineOrigin,
    scaleRight: timelineOrigin + contentWidth,
    scaleBottom: rulerHeight - 1, // 1px border-bottom on .nle-ruler
    frameStep,
    ticks,
    frameHighlight: {
      left: timelineOrigin + playheadFrame * pixels,
      width: pixels,
      visible: pixels >= 8,
    },
  };

  const playheadPosition = timelineStartPadding + playheadFrame * pixels;
  const playheadContentX = labelWidth + playheadPosition;
  const playheadViewportX = playheadContentX - viewport.left;
  const playheadVisible = playheadPosition >= viewport.left && playheadPosition < viewport.left + viewport.width;
  const handleLeft = Math.max(labelWidth, playheadViewportX - 7);
  const handleRight = playheadViewportX + 7;
  const playhead: TimelineLayoutPlayhead = {
    frame: playheadFrame,
    contentX: playheadContentX,
    viewportX: playheadViewportX,
    visible: playheadVisible,
    adsorbed: guideFrame === playheadFrame || seekSnapped,
    handleViewportRect: playheadVisible && handleRight > handleLeft
      ? makeRect(handleLeft, 0, handleRight - handleLeft, 22)
      : undefined,
  };

  return {
    viewport,
    pixels,
    fps,
    contentWidth,
    totalWidth: timelineOrigin + contentWidth,
    trackPadding,
    totalContentHeight,
    ruler,
    playhead,
    tracks,
    trackById,
    clipById,
    transitionById,
    clipTransitions,
    pendingClips: pendingFloatingClips,
    tool,
  };
}

/** O(1) playhead projection update so live playhead ticks/scrubs never rebuild track/clip layout. */
export function withLayoutPlayhead(
  layout: TimelineLayout,
  playheadFrame: number,
  guideFrame?: number,
  seekSnapped = false,
): TimelineLayout {
  if (
    layout.playhead.frame === playheadFrame
    && layout.playhead.adsorbed === (guideFrame === playheadFrame || seekSnapped)
  ) {
    return layout;
  }
  const { viewport, pixels } = layout;
  const playheadPosition = timelineStartPadding + playheadFrame * pixels;
  const playheadContentX = labelWidth + playheadPosition;
  const playheadViewportX = playheadContentX - viewport.left;
  const playheadVisible = playheadPosition >= viewport.left && playheadPosition < viewport.left + viewport.width;
  const handleLeft = Math.max(labelWidth, playheadViewportX - 7);
  const handleRight = playheadViewportX + 7;
  return {
    ...layout,
    ruler: {
      ...layout.ruler,
      frameHighlight: {
        left: timelineOrigin + playheadFrame * pixels,
        width: pixels,
        visible: pixels >= 8,
      },
    },
    playhead: {
      frame: playheadFrame,
      contentX: playheadContentX,
      viewportX: playheadViewportX,
      visible: playheadVisible,
      adsorbed: guideFrame === playheadFrame || seekSnapped,
      handleViewportRect: playheadVisible && handleRight > handleLeft
        ? makeRect(handleLeft, 0, handleRight - handleLeft, 22)
        : undefined,
    },
  };
}

export type PureTimelineDropLocation = {
  readonly inside: boolean;
  readonly edge: "top" | "bottom" | undefined;
  readonly track: string | undefined;
  readonly gap: { readonly before?: string | undefined } | undefined;
};

/**
 * Pure geometric replacement for DOM-scraping `locateTimelineDrop`.
 * Takes pointer position in scroller-viewport coordinates `(viewportX, viewportY)`.
 */
export function locateDropInLayout(
  layout: Pick<TimelineLayout, "viewport" | "tracks">,
  viewportX: number,
  viewportY: number,
  { edge }: { readonly edge?: "top" | "bottom" | undefined } = {},
): PureTimelineDropLocation {
  const { viewport, tracks } = layout;
  const scrollerWidth = labelWidth + viewport.width;
  const inside = viewportX >= labelWidth && viewportX < scrollerWidth
    && viewportY >= 0 && viewportY < viewport.height;
  let track: string | undefined;
  let gapIndex: number | undefined;
  let nextEdge: "top" | "bottom" | undefined;

  if (inside) {
    // Allow dragging upward onto the sticky ruler while clamping hit-testing to the topmost visible content row.
    const contentY = Math.max(rulerHeight, viewportY) + viewport.top;
    const first = tracks[0];
    const last = tracks.at(-1);
    const tolerance = 6;
    if (first === undefined || last === undefined) {
      gapIndex = 0;
    } else if (contentY <= first.top + (edge === "top" ? 12 : tolerance)) {
      gapIndex = 0;
      nextEdge = "top";
    } else if (contentY >= last.bottom - (edge === "bottom" ? 12 : tolerance)) {
      gapIndex = tracks.length;
      nextEdge = "bottom";
    } else {
      const boundary = tracks.findIndex(candidate => Math.abs(contentY - candidate.top) <= tolerance);
      if (boundary >= 0) {
        gapIndex = boundary;
      } else {
        const hit = tracks.find(candidate => contentY >= candidate.top && contentY < candidate.bottom);
        track = hit?.track.id;
      }
    }
  }

  return {
    inside,
    edge: nextEdge,
    track: gapIndex === undefined ? track : undefined,
    gap: gapIndex === undefined ? undefined : { before: tracks[gapIndex]?.track.id },
  };
}

/** Compute track insertion line Y coordinate in scroller content coordinates purely from layout. */
export function insertionLineTopInLayout(
  layout: Pick<TimelineLayout, "tracks" | "trackPadding">,
  gap: { readonly before?: string | undefined } | undefined,
): number | undefined {
  if (gap === undefined) return undefined;
  if (gap.before === undefined) {
    const last = layout.tracks.at(-1);
    return last === undefined ? rulerHeight + layout.trackPadding : last.bottom;
  }
  return layout.tracks.find(row => row.track.id === gap.before)?.top;
}
