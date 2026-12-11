import { labelWidth, rulerHeight, timelineOrigin } from "./timelineGeometry.js";
import { pointInRect, type TimelineLayout, type TrimEdge } from "./timeline-layout.js";

export type TimelineTool = "select" | "cut" | "left" | "right";

export type TimelineHitTarget =
  | { readonly kind: "header"; readonly trackId?: string | undefined }
  | { readonly kind: "playhead-handle"; readonly frame: number }
  | { readonly kind: "ruler"; readonly frame: number }
  | { readonly kind: "ruler-margin" }
  | { readonly kind: "pending-clip"; readonly itemId: string; readonly trackId: string }
  | { readonly kind: "transition-trim"; readonly transitionId: string; readonly trackId: string; readonly edge: TrimEdge; readonly blocked: boolean }
  | { readonly kind: "roll-handle"; readonly transitionId: string; readonly trackId: string; readonly edge: TrimEdge; readonly blocked: boolean }
  | { readonly kind: "clip-trim"; readonly itemId: string; readonly trackId: string; readonly edge: TrimEdge; readonly locked: boolean }
  | { readonly kind: "transition"; readonly transitionId: string; readonly trackId: string }
  | { readonly kind: "clip"; readonly itemId: string; readonly trackId: string; readonly locked: boolean }
  | { readonly kind: "track-blank"; readonly trackId: string; readonly trackIndex: number; readonly inContent: boolean }
  | { readonly kind: "empty-space" };

export function assertNever(value: never): never {
  throw new Error(`Unhandled timeline union branch: ${JSON.stringify(value)}`);
}

/**
 * Pure hit-testing over `TimelineLayout` in scroller viewport coordinates `(viewportX, viewportY)`.
 * Mirrors DOM stacking order:
 *   1. Sticky left header (`viewportX < labelWidth`)
 *   2. Sticky playhead handle (`z-index: 7`, clipped left at `labelWidth`)
 *   3. Sticky ruler scale (`z-index: 5`, `viewportY < rulerHeight`)
 *   4. Pending floating clip previews (`z-index: 100`, select tool only)
 *   5. Track layer:
 *      - transition trim handles & roll handles (`z-index: 5`, rendered after clips)
 *      - clip trim handles (`z-index: 5`, rendered before transitions)
 *      - transition blocks (`z-index: 4`)
 *      - clips (`z-index: auto`, skipping `pendingMove` which has `pointer-events: none`)
 *      - track blank / empty space
 */
export function hitTestTimeline(layout: TimelineLayout, viewportX: number, viewportY: number): TimelineHitTarget {
  const contentX = viewportX + layout.viewport.left;
  const contentY = viewportY + layout.viewport.top;

  if (viewportX < labelWidth) {
    if (viewportY < rulerHeight) return { kind: "header" };
    const track = layout.tracks.find(row => contentY >= row.top && contentY < row.bottom);
    return track === undefined ? { kind: "header" } : { kind: "header", trackId: track.track.id };
  }

  if (
    layout.playhead.handleViewportRect !== undefined
    && pointInRect(viewportX, viewportY, layout.playhead.handleViewportRect)
  ) {
    return { kind: "playhead-handle", frame: layout.playhead.frame };
  }

  if (viewportY < rulerHeight) {
    if (
      viewportY < layout.ruler.scaleBottom
      && contentX >= layout.ruler.scaleLeft
      && contentX < layout.ruler.scaleRight
    ) {
      return { kind: "ruler", frame: Math.max(0, (contentX - timelineOrigin) / layout.pixels) };
    }
    return { kind: "ruler-margin" };
  }

  if (layout.tool === "select") {
    for (let i = layout.pendingClips.length - 1; i >= 0; i -= 1) {
      const pending = layout.pendingClips[i]!;
      if (pointInRect(viewportX, viewportY, pending.viewportRect)) {
        return { kind: "pending-clip", itemId: pending.itemId, trackId: pending.trackId };
      }
    }
  }

  const track = layout.tracks.find(row => contentY >= row.top && contentY < row.bottom);
  if (track === undefined) return { kind: "empty-space" };

  // z-index: 5 — transition handles (rendered after clips in DOM, so on top of clip trim handles)
  for (let i = track.transitions.length - 1; i >= 0; i -= 1) {
    const tr = track.transitions[i]!;
    if (tr.trimHandles !== undefined) {
      if (pointInRect(contentX, contentY, tr.trimHandles.endRect)) {
        return { kind: "transition-trim", transitionId: tr.id, trackId: track.track.id, edge: "end", blocked: tr.trimHandles.blocked };
      }
      if (pointInRect(contentX, contentY, tr.trimHandles.startRect)) {
        return { kind: "transition-trim", transitionId: tr.id, trackId: track.track.id, edge: "start", blocked: tr.trimHandles.blocked };
      }
    }
    if (tr.rollHandle !== undefined && pointInRect(contentX, contentY, tr.rollHandle.rect)) {
      return { kind: "roll-handle", transitionId: tr.id, trackId: track.track.id, edge: tr.rollHandle.edge, blocked: tr.rollHandle.blocked };
    }
  }

  // z-index: 5 — clip trim handles (end rendered after start)
  for (let i = track.clips.length - 1; i >= 0; i -= 1) {
    const clip = track.clips[i]!;
    if (clip.trimEndRect !== undefined && pointInRect(contentX, contentY, clip.trimEndRect)) {
      return { kind: "clip-trim", itemId: clip.item.id, trackId: track.track.id, edge: "end", locked: clip.locked };
    }
    if (clip.trimStartRect !== undefined && pointInRect(contentX, contentY, clip.trimStartRect)) {
      return { kind: "clip-trim", itemId: clip.item.id, trackId: track.track.id, edge: "start", locked: clip.locked };
    }
  }

  // z-index: 4 — transition blocks
  for (let i = track.transitions.length - 1; i >= 0; i -= 1) {
    const tr = track.transitions[i]!;
    if (pointInRect(contentX, contentY, tr.rect)) {
      return { kind: "transition", transitionId: tr.id, trackId: track.track.id };
    }
  }

  // z-index: auto — clips (skip pendingMove which has pointer-events: none)
  for (let i = track.clips.length - 1; i >= 0; i -= 1) {
    const clip = track.clips[i]!;
    if (clip.pendingMove) continue;
    if (pointInRect(contentX, contentY, clip.rect)) {
      return { kind: "clip", itemId: clip.item.id, trackId: track.track.id, locked: clip.locked };
    }
  }

  const inContent = contentX >= timelineOrigin
    && contentX < timelineOrigin + layout.contentWidth
    && contentY >= track.contentTop
    && contentY < track.contentBottom;
  return { kind: "track-blank", trackId: track.track.id, trackIndex: track.index, inContent };
}

/** Exhaustive cursor resolution matching CSS rules in nle.css. */
export function cursorForTimelineHit(hit: TimelineHitTarget, tool: TimelineTool): string {
  switch (hit.kind) {
    case "header":
    case "playhead-handle":
    case "ruler":
    case "ruler-margin":
      return "default";
    case "pending-clip":
      return "grab";
    case "transition-trim":
    case "roll-handle":
      return hit.blocked ? "default" : "ew-resize";
    case "clip-trim":
      return hit.locked ? "not-allowed" : "ew-resize";
    case "transition":
      return "pointer";
    case "clip":
      if (tool === "cut" || tool === "left" || tool === "right") return "crosshair";
      return hit.locked ? "not-allowed" : "grab";
    case "track-blank":
    case "empty-space":
      return tool === "left" || tool === "right" ? "crosshair" : "default";
    default:
      return assertNever(hit);
  }
}
