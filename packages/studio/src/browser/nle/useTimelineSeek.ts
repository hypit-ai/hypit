import type { TemporalRate } from "@hypit/temporal/algebra";
import { studioGridPosition } from "@hypit/nle/session/shared";
import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { labelWidth, snapTimelineEdges, timelineOrigin, type TimelineSnap } from './timelineGeometry.js';
import { trackPointerGesture } from './pointer-gesture.js';

export function useTimelineSeek(scroller: RefObject<HTMLDivElement | null>, pixels: number, endFrame: number,
  snapBoundaries: readonly number[] | undefined, onSeek: (frame: number) => void, enabled: boolean, rate: TemporalRate, frameGrid: boolean) {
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
    const locate = () => {
      const bounds = viewport.getBoundingClientRect();
      const pointer = Math.max(bounds.left + labelWidth, Math.min(bounds.left + viewport.clientWidth, x));
      const raw = Math.max(0, (pointer - bounds.left - timelineOrigin + viewport.scrollLeft + grabOffset) / pixels);
      heldSnap = raw < endFrame && !alt && snapBoundaries
        ? snapTimelineEdges([raw], undefined, snapBoundaries, pixels, { held: heldSnap, allows: value => value.frame <= endFrame })
        : undefined;
      const at = raw >= endFrame ? endFrame : Math.min(endFrame, heldSnap?.frame ?? studioGridPosition(raw, rate, frameGrid));
      setSnapped(heldSnap !== undefined);
      if (at !== last) { last = at; seek.current(at); }
    };
    const move = (next: PointerEvent) => {
      dragged ||= x !== next.clientX;
      x = next.clientX;
      alt = next.altKey;
      locate();
    };
    const cleanup = () => {
      cancelAnimationFrame(animation);
      document.documentElement.classList.remove('nle-seeking');
      setActive(false); setSnapped(false); cancel.current = () => {};
    };
    const up = (next: PointerEvent) => { move(next); cleanup(); };
    const scroll = () => {
      const bounds = viewport.getBoundingClientRect(), right = bounds.left + viewport.clientWidth;
      const delta = x < bounds.left + labelWidth + 16 ? -Math.min(12, (bounds.left + labelWidth + 16 - x) / 3)
        : x > right - 16 ? Math.min(12, (x - right + 16) / 3) : 0;
      if (dragged && delta) { viewport.scrollLeft += delta; locate(); }
      animation = requestAnimationFrame(scroll);
    };
    cancel.current = trackPointerGesture(handle, event.pointerId, { move, release: up, cancel: cleanup });
    locate(); animation = requestAnimationFrame(scroll);
  };
  return { start, active, snapped };
}
