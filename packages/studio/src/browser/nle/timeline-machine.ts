import { studioGridPosition, studioPointerTimeBase } from "@hypit/nle/session/shared";
import type { NleTimelineScene } from "@hypit/nle/surface";
import { directionalSelection, editableSelection } from "./selection.js";
import {
  snapTimelineEdges,
  timelineOrigin,
  timelineStartPadding,
  type TimelineSnap,
} from "./timelineGeometry.js";
import {
  assertNever,
  cursorForTimelineHit,
  hitTestTimeline,
  type TimelineHitTarget,
  type TimelineTool,
} from "./timeline-hit-test.js";
import {
  canSplitAt,
  type TimelineLayout,
  type TimelinePositionRange,
  type TimelineTrimRange,
  type TrimEdge,
} from "./timeline-layout.js";

export type TimelineFocusedHandle =
  | { readonly kind: "roll-handle"; readonly transitionId: string }
  | { readonly kind: "transition-trim"; readonly transitionId: string; readonly edge: TrimEdge };

export type TimelinePointerInput = {
  readonly viewportX: number;
  readonly viewportY: number;
  readonly button: number;
  readonly isPrimary: boolean;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
};

export type TimelineContextMenuInput = {
  readonly viewportX: number;
  readonly viewportY: number;
  readonly clientX: number;
  readonly clientY: number;
};

export type TimelineKeyInput = {
  readonly key: string;
  readonly code: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
};

export type TimelineInteractionContext = {
  readonly scene: NleTimelineScene;
  readonly layout: TimelineLayout;
  readonly selection: readonly string[];
  readonly selectedTransition: string | undefined;
  readonly focusedHandle: TimelineFocusedHandle | undefined;
  readonly focusedClipId: string | undefined;
  readonly snap: boolean;
  readonly frameGrid: boolean;
  readonly snapBoundaries: readonly number[];
  readonly playheadFrame: number;
  readonly trimRanges: Readonly<Record<string, TimelineTrimRange>>;
};

export type TimelineIntent =
  | { readonly kind: "noop" }
  | { readonly kind: "start-seek"; readonly anchorFrame?: number | undefined }
  | { readonly kind: "select"; readonly ids: readonly string[] }
  | { readonly kind: "select-transition"; readonly transitionId: string }
  | { readonly kind: "start-marquee" }
  | { readonly kind: "start-item-drag"; readonly itemId: string; readonly trackId: string; readonly fromPending: boolean }
  | {
    readonly kind: "start-clip-trim";
    readonly itemId: string;
    readonly trackId: string;
    readonly edge: TrimEdge;
    readonly origin: number;
    readonly minimum: number;
    readonly maximum: number;
    readonly nextSelection: readonly string[];
  }
  | {
    readonly kind: "start-roll";
    readonly transitionId: string;
    readonly outgoing: string;
    readonly incoming: string;
    readonly origin: number;
    readonly range: TimelinePositionRange;
  }
  | {
    readonly kind: "start-transition-resize";
    readonly transitionId: string;
    readonly outgoing: string;
    readonly incoming: string;
    readonly edge: TrimEdge;
    readonly origin: number;
    readonly middle: number;
    readonly range: TimelinePositionRange;
  }
  | { readonly kind: "split"; readonly items: readonly string[]; readonly frame: number }
  | { readonly kind: "enter-composition"; readonly itemId: string }
  | { readonly kind: "open-clip-menu"; readonly itemId: string; readonly trackId: string; readonly clientX: number; readonly clientY: number }
  | { readonly kind: "open-track-menu"; readonly trackId: string; readonly frame: number; readonly clientX: number; readonly clientY: number }
  | { readonly kind: "nudge-roll"; readonly transitionId: string; readonly outgoing: string; readonly incoming: string; readonly position: number }
  | { readonly kind: "nudge-transition-duration"; readonly transitionId: string; readonly duration: number };

export type TimelinePointerDownResult = {
  readonly hit: TimelineHitTarget;
  readonly intent: TimelineIntent;
  readonly nextFocusedHandle: TimelineFocusedHandle | undefined;
  readonly nextFocusedClipId: string | undefined;
};

export type TimelineHoverResult = {
  readonly hit: TimelineHitTarget;
  readonly cursor: string;
  readonly cutCursor: { readonly track: string; readonly frame: number } | undefined;
};

export function quantizeTimelineFrame(value: number, scene: Pick<NleTimelineScene, "editRate">, frameGrid: boolean): number {
  return studioGridPosition(value, scene.editRate, frameGrid);
}

/** Resolve snapped/quantized frame position inside a clip from scroller content X. */
export function resolveFrameInClip(
  contentX: number,
  clipStartFrame: number,
  clipRectLeft: number,
  context: Pick<TimelineInteractionContext, "scene" | "layout" | "snap" | "frameGrid" | "snapBoundaries" | "playheadFrame">,
  altKey: boolean,
): number {
  const { scene, layout, snap, frameGrid, snapBoundaries, playheadFrame } = context;
  const raw = clipStartFrame + (contentX - clipRectLeft) / layout.pixels;
  const snapped = snap && !altKey
    ? snapTimelineEdges([raw], playheadFrame, snapBoundaries, layout.pixels)?.frame
    : undefined;
  return snapped ?? quantizeTimelineFrame(raw, scene, frameGrid);
}

function handleClipPointerDown(
  hit: Extract<TimelineHitTarget, { kind: "clip" | "clip-trim" }>,
  input: TimelinePointerInput,
  context: TimelineInteractionContext,
): TimelinePointerDownResult {
  const { scene, layout, selection, trimRanges } = context;
  const clip = layout.clipById.get(hit.itemId);
  if (clip === undefined) {
    return { hit, intent: { kind: "noop" }, nextFocusedHandle: undefined, nextFocusedClipId: undefined };
  }
  const contentX = input.viewportX + layout.viewport.left;
  const localFrame = resolveFrameInClip(contentX, clip.item.startFrame, clip.rect.left, context, input.altKey);

  switch (layout.tool) {
    case "cut": {
      if (!hit.locked && canSplitAt(clip.item, localFrame, layout.clipTransitions.get(clip.item.id))) {
        return {
          hit,
          intent: { kind: "split", items: [clip.item.id], frame: localFrame },
          nextFocusedHandle: undefined,
          nextFocusedClipId: clip.item.id,
        };
      }
      return { hit, intent: { kind: "noop" }, nextFocusedHandle: undefined, nextFocusedClipId: clip.item.id };
    }
    case "left":
    case "right": {
      return {
        hit,
        intent: { kind: "select", ids: directionalSelection(scene, localFrame, layout.tool) },
        nextFocusedHandle: undefined,
        nextFocusedClipId: clip.item.id,
      };
    }
    case "select": {
      if (hit.kind === "clip-trim") {
        const range = trimRanges[clip.item.id]?.[hit.edge];
        if (hit.locked || range === undefined) {
          return { hit, intent: { kind: "noop" }, nextFocusedHandle: undefined, nextFocusedClipId: clip.item.id };
        }
        const start = clip.startFrame;
        const end = start + clip.durationFrames;
        const minStep = layout.fps / studioPointerTimeBase;
        const minimum = hit.edge === "end" ? Math.max(range.minimum, start + minStep) : range.minimum;
        const maximum = hit.edge === "start" ? Math.min(range.maximum, end - minStep) : range.maximum;
        const nextSelection = input.metaKey || input.ctrlKey
          ? [...new Set([...selection, clip.item.id])]
          : [clip.item.id];
        return {
          hit,
          intent: {
            kind: "start-clip-trim",
            itemId: clip.item.id,
            trackId: hit.trackId,
            edge: hit.edge,
            origin: hit.edge === "start" ? start : end,
            minimum,
            maximum,
            nextSelection,
          },
          nextFocusedHandle: undefined,
          nextFocusedClipId: clip.item.id,
        };
      }
      if (hit.locked) {
        return { hit, intent: { kind: "noop" }, nextFocusedHandle: undefined, nextFocusedClipId: clip.item.id };
      }
      if (input.metaKey || input.ctrlKey) {
        const toggled = selection.includes(clip.item.id)
          ? selection.filter(id => id !== clip.item.id)
          : [...selection, clip.item.id];
        return {
          hit,
          intent: { kind: "select", ids: toggled },
          nextFocusedHandle: undefined,
          nextFocusedClipId: clip.item.id,
        };
      }
      return {
        hit,
        intent: { kind: "start-item-drag", itemId: clip.item.id, trackId: hit.trackId, fromPending: false },
        nextFocusedHandle: undefined,
        nextFocusedClipId: clip.item.id,
      };
    }
    default:
      return assertNever(layout.tool);
  }
}

/** Pure pointer-down dispatcher covering all 8 timeline interaction categories with `never` exhaustiveness. */
export function resolveTimelinePointerDown(
  input: TimelinePointerInput,
  context: TimelineInteractionContext,
): TimelinePointerDownResult {
  const { scene, layout } = context;
  const hit = hitTestTimeline(layout, input.viewportX, input.viewportY);
  if (input.button !== 0 || !input.isPrimary) {
    return { hit, intent: { kind: "noop" }, nextFocusedHandle: context.focusedHandle, nextFocusedClipId: context.focusedClipId };
  }

  switch (hit.kind) {
    case "header":
    case "ruler-margin":
      return { hit, intent: { kind: "noop" }, nextFocusedHandle: undefined, nextFocusedClipId: undefined };

    case "playhead-handle":
      return {
        hit,
        intent: { kind: "start-seek", anchorFrame: hit.frame },
        nextFocusedHandle: undefined,
        nextFocusedClipId: undefined,
      };

    case "ruler":
      return {
        hit,
        intent: { kind: "start-seek" },
        nextFocusedHandle: undefined,
        nextFocusedClipId: undefined,
      };

    case "pending-clip":
      return {
        hit,
        intent: { kind: "start-item-drag", itemId: hit.itemId, trackId: hit.trackId, fromPending: true },
        nextFocusedHandle: undefined,
        nextFocusedClipId: hit.itemId,
      };

    case "transition-trim": {
      const tr = layout.transitionById.get(hit.transitionId);
      const nextFocusedHandle: TimelineFocusedHandle = { kind: "transition-trim", transitionId: hit.transitionId, edge: hit.edge };
      if (tr?.trimHandles === undefined || hit.blocked) {
        return { hit, intent: { kind: "noop" }, nextFocusedHandle, nextFocusedClipId: undefined };
      }
      return {
        hit,
        intent: {
          kind: "start-transition-resize",
          transitionId: tr.id,
          outgoing: tr.outgoing,
          incoming: tr.incoming,
          edge: hit.edge,
          origin: hit.edge === "start" ? tr.start : tr.end,
          middle: tr.middle,
          range: tr.trimHandles.range,
        },
        nextFocusedHandle,
        nextFocusedClipId: undefined,
      };
    }

    case "roll-handle": {
      const tr = layout.transitionById.get(hit.transitionId);
      const nextFocusedHandle: TimelineFocusedHandle = { kind: "roll-handle", transitionId: hit.transitionId };
      if (tr?.rollHandle === undefined || hit.blocked) {
        return { hit, intent: { kind: "noop" }, nextFocusedHandle, nextFocusedClipId: undefined };
      }
      return {
        hit,
        intent: {
          kind: "start-roll",
          transitionId: tr.id,
          outgoing: tr.outgoing,
          incoming: tr.incoming,
          origin: tr.middle,
          range: tr.rollHandle.range,
        },
        nextFocusedHandle,
        nextFocusedClipId: undefined,
      };
    }

    case "transition":
      return {
        hit,
        intent: { kind: "select-transition", transitionId: hit.transitionId },
        nextFocusedHandle: undefined,
        nextFocusedClipId: undefined,
      };

    case "clip-trim":
    case "clip":
      return handleClipPointerDown(hit, input, context);

    case "track-blank":
    case "empty-space": {
      switch (layout.tool) {
        case "select":
          return {
            hit,
            intent: { kind: "start-marquee" },
            nextFocusedHandle: undefined,
            nextFocusedClipId: undefined,
          };
        case "left":
        case "right": {
          const contentX = input.viewportX + layout.viewport.left;
          const at = Math.max(0, quantizeTimelineFrame((contentX - timelineOrigin) / layout.pixels, scene, context.frameGrid));
          return {
            hit,
            intent: { kind: "select", ids: directionalSelection(scene, at, layout.tool) },
            nextFocusedHandle: undefined,
            nextFocusedClipId: undefined,
          };
        }
        case "cut":
          return { hit, intent: { kind: "noop" }, nextFocusedHandle: undefined, nextFocusedClipId: undefined };
        default:
          return assertNever(layout.tool);
      }
    }

    default:
      return assertNever(hit);
  }
}

/** Pure pointer-hover resolver: computes cursor and cut-tool hover line without DOM listeners. */
export function resolveTimelinePointerHover(
  viewportX: number,
  viewportY: number,
  altKey: boolean,
  context: Pick<TimelineInteractionContext, "scene" | "layout" | "snap" | "frameGrid" | "snapBoundaries" | "playheadFrame">,
): TimelineHoverResult {
  const { layout } = context;
  const hit = hitTestTimeline(layout, viewportX, viewportY);
  const cursor = cursorForTimelineHit(hit, layout.tool);

  let cutCursor: { readonly track: string; readonly frame: number } | undefined;
  if (layout.tool === "cut" && hit.kind === "clip" && !hit.locked) {
    const clip = layout.clipById.get(hit.itemId);
    if (clip !== undefined) {
      const contentX = viewportX + layout.viewport.left;
      const at = resolveFrameInClip(contentX, clip.item.startFrame, clip.rect.left, context, altKey);
      if (canSplitAt(clip.item, at, layout.clipTransitions.get(clip.item.id))) {
        cutCursor = { track: hit.trackId, frame: at };
      }
    }
  }

  return { hit, cursor, cutCursor };
}

/** Pure double-click resolver (entering nested composition on clip double-click). */
export function resolveTimelineDoubleClick(
  viewportX: number,
  viewportY: number,
  layout: TimelineLayout,
): TimelineIntent {
  const hit = hitTestTimeline(layout, viewportX, viewportY);
  if (hit.kind === "clip") {
    const clip = layout.clipById.get(hit.itemId);
    if (clip?.item.nestedComposition !== undefined) {
      return { kind: "enter-composition", itemId: clip.item.id };
    }
  }
  return { kind: "noop" };
}

/** Pure context-menu resolver emitting virtual `(clientX, clientY)` popup intents for ClipMenu & TrackMenu. */
export function resolveTimelineContextMenu(
  input: TimelineContextMenuInput,
  layout: TimelineLayout,
): TimelineIntent {
  const hit = hitTestTimeline(layout, input.viewportX, input.viewportY);
  switch (hit.kind) {
    case "clip":
    case "clip-trim": {
      if (hit.locked) return { kind: "noop" };
      return { kind: "open-clip-menu", itemId: hit.itemId, trackId: hit.trackId, clientX: input.clientX, clientY: input.clientY };
    }
    case "pending-clip": {
      const track = layout.trackById.get(hit.trackId);
      if (track === undefined || track.track.locked) return { kind: "noop" };
      return { kind: "open-clip-menu", itemId: hit.itemId, trackId: hit.trackId, clientX: input.clientX, clientY: input.clientY };
    }
    case "track-blank": {
      const track = layout.trackById.get(hit.trackId);
      if (track === undefined || track.track.locked) return { kind: "noop" };
      const contentX = input.viewportX + layout.viewport.left;
      const frame = hit.inContent
        ? Math.max(0, Math.floor((contentX - timelineOrigin) / layout.pixels))
        : 0;
      return { kind: "open-track-menu", trackId: hit.trackId, frame, clientX: input.clientX, clientY: input.clientY };
    }
    case "header":
    case "playhead-handle":
    case "ruler":
    case "ruler-margin":
    case "transition-trim":
    case "roll-handle":
    case "transition":
    case "empty-space":
      return { kind: "noop" };
    default:
      return assertNever(hit);
  }
}

/**
 * Pure container-level keyboard dispatcher taking over former DOM-element `onKeyDown` handlers:
 *  - `Enter` on focused clip -> selects that clip (editableSelection).
 *  - `ArrowLeft`/`ArrowRight` on focused roll handle -> nudges cut by 1 frame within rollRange.
 *  - `ArrowLeft`/`ArrowRight` on focused transition trim handle (or selected transition) -> nudges duration by 1 frame.
 */
export function resolveTimelineKeyDown(
  input: TimelineKeyInput,
  context: Pick<TimelineInteractionContext, "scene" | "layout" | "selectedTransition" | "focusedHandle" | "focusedClipId">,
): { readonly intent: TimelineIntent; readonly handled: boolean } {
  if (input.metaKey || input.ctrlKey || input.altKey) {
    return { intent: { kind: "noop" }, handled: false };
  }

  if (input.key === "Enter" && context.focusedClipId !== undefined) {
    if (context.layout.clipById.has(context.focusedClipId)) {
      return {
        intent: { kind: "select", ids: editableSelection(context.scene, [context.focusedClipId]) },
        handled: true,
      };
    }
  }

  const step = input.key === "ArrowLeft" ? -1 : input.key === "ArrowRight" ? 1 : 0;
  if (step === 0) return { intent: { kind: "noop" }, handled: false };

  const { focusedHandle, selectedTransition, layout } = context;

  if (focusedHandle?.kind === "roll-handle") {
    const tr = layout.transitionById.get(focusedHandle.transitionId);
    const roll = tr?.rollHandle;
    if (tr !== undefined && roll !== undefined) {
      const next = step < 0 ? Math.ceil(tr.middle) - 1 : Math.floor(tr.middle) + 1;
      if (!roll.blocked && next >= roll.range.minimum && next <= roll.range.maximum) {
        return {
          intent: { kind: "nudge-roll", transitionId: tr.id, outgoing: tr.outgoing, incoming: tr.incoming, position: next },
          handled: true,
        };
      }
      return { intent: { kind: "noop" }, handled: true };
    }
  }

  const activeTransitionId = focusedHandle?.kind === "transition-trim"
    ? focusedHandle.transitionId
    : (!input.shiftKey ? selectedTransition : undefined);
  const activeEdge: TrimEdge = focusedHandle?.kind === "transition-trim" ? focusedHandle.edge : "end";

  if (activeTransitionId !== undefined) {
    const tr = layout.transitionById.get(activeTransitionId);
    const trims = tr?.trimHandles;
    if (tr !== undefined && trims !== undefined) {
      const direction = activeEdge === "start" ? -step : step;
      const current = tr.end - tr.start;
      const next = direction < 0 ? Math.ceil(current - 1e-8) - 1 : Math.floor(current + 1e-8) + 1;
      if (!trims.blocked && next >= trims.range.minimum && next <= trims.range.maximum) {
        return {
          intent: { kind: "nudge-transition-duration", transitionId: tr.id, duration: next },
          handled: true,
        };
      }
      return { intent: { kind: "noop" }, handled: true };
    }
  }

  return { intent: { kind: "noop" }, handled: false };
}

/** Pure blank-click seek computation (mirrors Timeline.tsx `onBlankClick`). */
export function resolveBlankClickSeek(
  contentX: number,
  seekEnd: number,
  context: Pick<TimelineInteractionContext, "scene" | "layout" | "snap" | "frameGrid" | "snapBoundaries">,
): number {
  const { scene, layout, snap, frameGrid, snapBoundaries } = context;
  const raw = Math.max(0, (contentX - timelineOrigin) / layout.pixels);
  const snapped = snap ? snapTimelineEdges([raw], undefined, snapBoundaries, layout.pixels)?.frame : undefined;
  const at = snapped ?? quantizeTimelineFrame(raw, scene, frameGrid);
  return Math.max(0, Math.min(seekEnd, at));
}

export type BoundaryDragParams = {
  readonly origin: number;
  readonly minimum: number;
  readonly maximum: number;
  readonly pixels: number;
  readonly snap: boolean;
  readonly playheadFrame: number;
  readonly boundaries: readonly number[];
  readonly project: (value: number) => number;
};

export type BoundaryDragProposal = {
  readonly position: number;
  readonly snapFrame: number | undefined;
  readonly heldSnap: TimelineSnap | undefined;
};

/** Pure boundary drag step (clip trim, roll edit, symmetric transition resize). */
export function stepBoundaryDrag(
  params: BoundaryDragParams,
  deltaPx: number,
  altKey: boolean,
  previousHeldSnap: TimelineSnap | undefined,
): { readonly proposal: BoundaryDragProposal | undefined; readonly heldSnap: TimelineSnap | undefined } {
  const { origin, minimum, maximum, pixels, snap, playheadFrame, boundaries, project } = params;
  if (maximum < minimum) return { proposal: undefined, heldSnap: undefined };
  const delta = deltaPx / pixels;
  const raw = origin + delta;
  const at = Math.max(minimum, Math.min(maximum, project(raw)));
  const advances = (candidate: number) => (candidate - origin) * delta > 0;
  const heldSnap = snap && !altKey
    ? snapTimelineEdges([raw], playheadFrame, boundaries, pixels, {
      held: previousHeldSnap,
      allows: value => value.frame >= minimum && value.frame <= maximum && advances(value.frame),
    })
    : undefined;
  const resolved = heldSnap?.frame ?? at;
  if (!advances(resolved)) {
    return { proposal: undefined, heldSnap };
  }
  return {
    proposal: { position: resolved, snapFrame: heldSnap?.frame, heldSnap },
    heldSnap,
  };
}

export type SeekStepParams = {
  readonly pointerViewportX: number;
  readonly scrollLeft: number;
  readonly scrollWidth: number;
  readonly clientWidth: number;
  readonly pixels: number;
  readonly endFrame: number;
  readonly grabOffsetPx: number;
  readonly altKey: boolean;
  readonly snapBoundaries: readonly number[] | undefined;
  readonly heldSnap: TimelineSnap | undefined;
  readonly scene: Pick<NleTimelineScene, "editRate">;
  readonly frameGrid: boolean;
};

/** Pure seek position calculation matching `useTimelineSeek.ts`. */
export function computeSeekStep(params: SeekStepParams): {
  readonly frame: number;
  readonly snapped: boolean;
  readonly heldSnap: TimelineSnap | undefined;
} {
  const {
    pointerViewportX,
    scrollLeft,
    scrollWidth,
    clientWidth,
    pixels,
    endFrame,
    grabOffsetPx,
    altKey,
    snapBoundaries,
    heldSnap: prevHeld,
    scene,
    frameGrid,
  } = params;
  const maxScrollLeft = Math.max(0, scrollWidth - clientWidth);
  const visibleMin = scrollLeft > 0 ? Math.max(0, (scrollLeft - timelineStartPadding) / pixels) : 0;
  const visibleMax = (scrollLeft + clientWidth - timelineOrigin - 1) / pixels;
  const unclamped = (pointerViewportX - timelineOrigin + scrollLeft + grabOffsetPx) / pixels;
  const clampedRight = scrollLeft < maxScrollLeft - 1 ? Math.min(visibleMax, unclamped) : unclamped;
  const raw = Math.max(visibleMin, clampedRight);
  const heldSnap = raw > 0 && raw < endFrame && !altKey && snapBoundaries !== undefined
    ? snapTimelineEdges([raw], undefined, snapBoundaries, pixels, {
      held: prevHeld,
      allows: value => value.frame >= visibleMin && value.frame <= endFrame,
    })
    : undefined;
  let at = raw <= 0
    ? 0
    : raw >= endFrame
      ? endFrame
      : Math.min(endFrame, heldSnap?.frame ?? quantizeTimelineFrame(raw, scene, frameGrid));
  if (scrollLeft > 0 && at < visibleMin) {
    at = Math.min(endFrame, frameGrid ? Math.ceil(visibleMin) : visibleMin);
  }
  return { frame: at, snapped: heldSnap !== undefined, heldSnap };
}

/** Pure tool shortcut resolver (A/Escape -> select, B -> cut, [ -> left, ] -> right). */
export function resolveTimelineToolKey(input: TimelineKeyInput): TimelineTool | undefined {
  if (input.metaKey || input.ctrlKey || input.altKey) return undefined;
  if (input.code === "KeyA" || input.key === "Escape") return "select";
  if (input.code === "KeyB") return "cut";
  if (input.code === "BracketLeft") return "left";
  if (input.code === "BracketRight") return "right";
  return undefined;
}
