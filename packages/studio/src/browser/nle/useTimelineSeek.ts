import type { TemporalRate } from "@hypit/temporal/algebra";
import { studioGridPosition } from "@hypit/nle/session/shared";
import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { timelineOrigin, timelineStartPadding, snapTimelineEdges, type TimelineSnap } from './timelineGeometry.js';
import { trackPointerGesture } from './pointer-gesture.js';

function edgeScrollSpeed(distance: number): number {
  return Math.min(48, Math.max(2, distance / 2.5 + (distance > 28 ? (distance - 28) * 0.5 : 0)));
}

export type SeekPhase = "scrub" | "commit";

export function useTimelineSeek(scroller: RefObject<HTMLDivElement | null>, pixels: number, endFrame: number,
  snapBoundaries: readonly number[] | undefined, onSeek: (frame: number, phase: SeekPhase) => void, enabled: boolean, rate: TemporalRate, frameGrid: boolean) {
  const cancel = useRef<() => void>(() => {});
  const [active, setActive] = useState(false);
  const [snapped, setSnapped] = useState(false);
  const seek = useRef(onSeek); seek.current = onSeek;
  useLayoutEffect(() => () => cancel.current(), [pixels, endFrame, enabled, frameGrid]);

  const start = (event: ReactPointerEvent<HTMLElement>, anchorFrame?: number) => {
    const viewport = scroller.current;
    if (!viewport || !enabled || event.button !== 0 || !event.isPrimary) return;
    cancel.current(); event.preventDefault(); event.stopPropagation();
    const handle = event.currentTarget;
    setActive(true);
    // The arrow cursor stays while scrubbing, whatever the pointer passes over.
    document.documentElement.classList.add('nle-seeking');
    let x = event.clientX, animation = 0, last = -1;
    const grabOffset = anchorFrame === undefined ? 0
      : anchorFrame * pixels - (x - viewport.getBoundingClientRect().left - timelineOrigin + viewport.scrollLeft);
    let dragged = false, alt = event.altKey;
    let heldSnap: TimelineSnap | undefined;
    const locate = (phase: SeekPhase = "scrub") => {
      const bounds = viewport.getBoundingClientRect();
      const scrollLeft = viewport.scrollLeft;
      const maxScrollLeft = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
      const visibleMin = scrollLeft > 0 ? Math.max(0, (scrollLeft - timelineStartPadding) / pixels) : 0;
      const visibleMax = (scrollLeft + viewport.clientWidth - timelineOrigin - 1) / pixels;
      const unclamped = (x - bounds.left - timelineOrigin + scrollLeft + grabOffset) / pixels;
      const clampedRight = scrollLeft < maxScrollLeft - 1 ? Math.min(visibleMax, unclamped) : unclamped;
      const raw = Math.max(visibleMin, clampedRight);
      heldSnap = raw > 0 && raw < endFrame && !alt && snapBoundaries
        ? snapTimelineEdges([raw], undefined, snapBoundaries, pixels, {
          held: heldSnap,
          allows: value => value.frame >= visibleMin && value.frame <= endFrame,
        })
        : undefined;
      let at = raw <= 0
        ? 0
        : raw >= endFrame
          ? endFrame
          : Math.min(endFrame, heldSnap?.frame ?? studioGridPosition(raw, rate, frameGrid));
      if (scrollLeft > 0 && at < visibleMin) {
        at = Math.min(endFrame, frameGrid ? Math.ceil(visibleMin) : visibleMin);
      }
      setSnapped(heldSnap !== undefined);
      if (phase === "commit" || at !== last) { last = at; seek.current(at, phase); }
    };
    const move = (next: PointerEvent) => {
      dragged ||= x !== next.clientX;
      x = next.clientX;
      alt = next.altKey;
      locate("scrub");
    };
    const cleanup = (commit: boolean) => {
      cancelAnimationFrame(animation);
      document.documentElement.classList.remove('nle-seeking');
      setActive(false); setSnapped(false); cancel.current = () => {};
      if (commit && last >= 0) seek.current(last, "commit");
    };
    const up = (next: PointerEvent) => {
      dragged ||= x !== next.clientX;
      x = next.clientX;
      alt = next.altKey;
      locate("commit");
      cleanup(false);
    };
    const scroll = () => {
      const bounds = viewport.getBoundingClientRect(), right = bounds.left + viewport.clientWidth;
      const leftEdge = bounds.left + timelineOrigin + 24;
      const rightEdge = right - 24;
      const delta = x < leftEdge ? -edgeScrollSpeed(leftEdge - x)
        : x > rightEdge ? edgeScrollSpeed(x - rightEdge) : 0;
      if (dragged && delta) {
        const before = viewport.scrollLeft;
        viewport.scrollLeft += delta;
        if (viewport.scrollLeft !== before) locate("scrub");
      }
      animation = requestAnimationFrame(scroll);
    };
    cancel.current = trackPointerGesture(handle, event.pointerId, { move, release: up, cancel: () => cleanup(true) });
    locate("scrub"); animation = requestAnimationFrame(scroll);
  };
  return { start, active, snapped };
}
