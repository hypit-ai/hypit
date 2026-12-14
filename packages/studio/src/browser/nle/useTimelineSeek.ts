import type { TemporalRate } from "@hypit/temporal/algebra";
import { studioGridPosition } from "@hypit/nle/session/shared";
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import type { TimelineCamera } from './timeline-camera.js';
import { timelineOrigin, timelineStartPadding, snapTimelineEdges, type TimelineSnap } from './timelineGeometry.js';
import { trackPointerGesture } from './pointer-gesture.js';
import { startEdgeAutoScroll } from './edge-auto-scroll.js';

export type SeekPhase = "scrub" | "commit";

export function useTimelineSeek(scroller: RefObject<HTMLDivElement | null>, camera: TimelineCamera, endFrame: number,
  snapBoundaries: readonly number[] | undefined, onSeek: (frame: number, phase: SeekPhase) => void, enabled: boolean, rate: TemporalRate, frameGrid: boolean) {
  const cancel = useRef<() => void>(() => {});
  const [active, setActive] = useState(false);
  const [snapped, setSnapped] = useState(false);
  const seek = useRef(onSeek); seek.current = onSeek;
  useLayoutEffect(() => () => cancel.current(), [endFrame, enabled, frameGrid]);
  useEffect(() => camera.subscribeZoom(() => cancel.current()), [camera]);

  const start = (event: ReactPointerEvent<HTMLElement>, anchorFrame?: number) => {
    const viewport = scroller.current;
    if (!viewport || !enabled || event.button !== 0 || !event.isPrimary) return;
    cancel.current(); event.preventDefault(); event.stopPropagation();
    const handle = event.currentTarget;
    setActive(true);
    // The arrow cursor stays while scrubbing, whatever the pointer passes over.
    document.documentElement.classList.add('nle-seeking');
    let x = event.clientX, last = -1;
    let stopAutoScroll = () => {};
    const startPixels = camera.getPixels();
    const grabOffset = anchorFrame === undefined ? 0
      : anchorFrame * startPixels - (x - viewport.getBoundingClientRect().left - timelineOrigin + camera.getScrollLeft());
    let dragged = false, alt = event.altKey;
    let heldSnap: TimelineSnap | undefined;
    const locate = (phase: SeekPhase = "scrub") => {
      const bounds = viewport.getBoundingClientRect();
      const pixels = camera.getPixels();
      const scrollLeft = camera.getScrollLeft();
      const maxScrollLeft = camera.getMaxScrollLeft();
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
      stopAutoScroll();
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
    cancel.current = trackPointerGesture(handle, event.pointerId, { move, release: up, cancel: () => cleanup(true) });
    locate("scrub");
    stopAutoScroll = startEdgeAutoScroll({
      viewport: () => viewport,
      pointer: () => ({ x, y: 0 }),
      active: () => dragged,
      horizontal: { insetStart: timelineOrigin, maxSpeedPxPerSec: 1_800 },
      vertical: false,
      onScroll: () => locate("scrub"),
    });
  };
  return { start, active, snapped };
}
