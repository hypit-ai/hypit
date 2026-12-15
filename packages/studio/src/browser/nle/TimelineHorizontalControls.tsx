import { TIMELINE_START_PADDING } from "@hypit/nle/timeline";
import { CircleMinus, CirclePlus, Scan } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { IconButton } from "./common.js";
import { useNleT } from "./i18n.js";
import type { PlayheadClock } from "./playhead-clock.js";
import {
  computeScrollbarGeometry,
  scrollbarTrackPaddingPx as trackPaddingPx,
  type TimelineCamera,
} from "./timeline-camera.js";

/**
 * Isolated toolbar zoom controls subscribed directly to `TimelineCamera`.
 * Updating zoom via wheel, slider, or buttons never triggers a `<Timeline>` React re-render.
 */
export const TimelineZoomControls = memo(function TimelineZoomControls({
  camera,
  playheadClock,
}: {
  readonly camera: TimelineCamera;
  readonly playheadClock: PlayheadClock;
}) {
  const t = useNleT();
  const railRef = useRef<HTMLSpanElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [bounds, setBounds] = useState<{ readonly atMin: boolean; readonly atMax: boolean }>(() => {
    const snap = camera.getSnapshot();
    return { atMin: snap.zoom <= snap.minZoom + 1e-6, atMax: snap.zoom >= snap.maxZoom - 1e-6 };
  });

  useEffect(() => {
    const sync = () => {
      const snap = camera.getSnapshot();
      const pct = snap.zoomPosition * 100;
      if (railRef.current !== null) railRef.current.style.setProperty("--fill", `${pct}%`);
      if (inputRef.current !== null) inputRef.current.value = String(pct);
      const atMin = snap.zoom <= snap.minZoom + 1e-6;
      const atMax = snap.zoom >= snap.maxZoom - 1e-6;
      setBounds(prev => prev.atMin === atMin && prev.atMax === atMax ? prev : { atMin, atMax });
    };
    sync();
    return camera.subscribe(sync);
  }, [camera]);

  const initialPct = camera.getSnapshot().zoomPosition * 100;

  return <>
    <IconButton label={t("timeline.fit")} onClick={() => camera.fit()}>
      <Scan size={18} strokeWidth={1.6}/>
    </IconButton>
    <div className="nle-zoom">
      <IconButton
        label={t("timeline.zoomOut")}
        disabled={bounds.atMin}
        onClick={() => camera.stepZoom(-1, playheadClock.read())}
      >
        <CircleMinus size={18} strokeWidth={1.6}/>
      </IconButton>
      <div className="nle-zoom-slider">
        <span
          ref={railRef}
          className="nle-zoom-rail"
          aria-hidden="true"
          style={{ "--fill": `${initialPct}%` } as React.CSSProperties}
        />
        <input
          ref={inputRef}
          type="range"
          aria-label={t("timeline.zoom")}
          min="0"
          max="100"
          step="any"
          defaultValue={initialPct}
          onChange={event => camera.setZoomPosition(Number(event.target.value) / 100, playheadClock.read())}
        />
      </div>
      <IconButton
        label={t("timeline.zoomIn")}
        disabled={bounds.atMax}
        onClick={() => camera.stepZoom(1, playheadClock.read())}
      >
        <CirclePlus size={18} strokeWidth={1.6}/>
      </IconButton>
    </div>
  </>;
});

/**
 * Shared 1D imperative virtual scrollbar driven directly by `TimelineCamera`.
 * Both horizontal (`axis: "x"`) and vertical (`axis: "y"`) scrollbars share this single
 * implementation — GPU `translate3d`, `visibility: hidden` anti-deadlock, and 0 React re-renders.
 */
const TimelineVirtualScrollbar = memo(function TimelineVirtualScrollbar({
  camera,
  axis,
}: {
  readonly camera: TimelineCamera;
  readonly axis: "x" | "y";
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ readonly startCoord: number; readonly startOffset: number; readonly maxTrackTravel: number; readonly maxScroll: number } | undefined>(undefined);
  const horizontal = axis === "x";

  const readOffset = () => horizontal ? camera.getScrollLeft() : camera.getScrollTop();
  const writeOffset = (offset: number) => {
    if (horizontal) camera.setScrollLeft(offset, true);
    else camera.setScrollTop(offset, true);
  };

  const computeGeometry = () => {
    const snap = camera.getSnapshot();
    const trackEl = trackRef.current;
    if (horizontal) {
      return computeScrollbarGeometry(
        snap.scrollLeft,
        TIMELINE_START_PADDING + snap.contentWidth,
        snap.viewportWidth,
        trackEl ? trackEl.clientWidth : 0,
      );
    }
    return computeScrollbarGeometry(
      snap.scrollTop,
      snap.contentHeight,
      snap.viewportHeight,
      trackEl ? trackEl.clientHeight : 0,
    );
  };

  useLayoutEffect(() => {
    const sync = () => {
      const trackEl = trackRef.current;
      const thumbEl = thumbRef.current;
      if (trackEl === null || thumbEl === null) return;
      const g = computeGeometry();
      if (!g.visible) {
        trackEl.dataset.hidden = "true";
        return;
      }
      delete trackEl.dataset.hidden;
      if (horizontal) {
        thumbEl.style.width = `${g.thumbSize.toFixed(1)}px`;
        thumbEl.style.transform = `translate3d(${g.thumbOffset.toFixed(1)}px, 0, 0)`;
      } else {
        thumbEl.style.height = `${g.thumbSize.toFixed(1)}px`;
        thumbEl.style.transform = `translate3d(0, ${g.thumbOffset.toFixed(1)}px, 0)`;
      }
    };
    sync();
    const unsub = camera.subscribe(sync);
    const trackEl = trackRef.current;
    const ro = trackEl ? new ResizeObserver(sync) : undefined;
    if (trackEl) ro?.observe(trackEl);
    return () => {
      unsub();
      ro?.disconnect();
    };
  }, [camera, horizontal]);

  const onTrackPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    const trackEl = trackRef.current;
    if (trackEl === null) return;
    event.preventDefault();
    event.stopPropagation();
    const g = computeGeometry();
    if (!g.visible) return;
    const rect = trackEl.getBoundingClientRect();
    const clickPos = horizontal ? event.clientX - rect.left : event.clientY - rect.top;
    const targetThumbPos = Math.max(0, Math.min(g.maxTrackTravel, clickPos - trackPaddingPx - g.thumbSize / 2));
    const nextScroll = (targetThumbPos / g.maxTrackTravel) * g.maxScroll;
    writeOffset(nextScroll);
    dragRef.current = {
      startCoord: horizontal ? event.clientX : event.clientY,
      startOffset: readOffset(),
      maxTrackTravel: g.maxTrackTravel,
      maxScroll: g.maxScroll,
    };
    trackEl.dataset.dragging = "true";
    try { trackEl.setPointerCapture(event.pointerId); } catch {}
  };

  const onThumbPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    const trackEl = trackRef.current;
    if (trackEl === null) return;
    event.preventDefault();
    event.stopPropagation();
    const g = computeGeometry();
    if (!g.visible) return;
    dragRef.current = {
      startCoord: horizontal ? event.clientX : event.clientY,
      startOffset: readOffset(),
      maxTrackTravel: g.maxTrackTravel,
      maxScroll: g.maxScroll,
    };
    trackEl.dataset.dragging = "true";
    try { trackEl.setPointerCapture(event.pointerId); } catch {}
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag === undefined) return;
    const delta = (horizontal ? event.clientX : event.clientY) - drag.startCoord;
    const nextScroll = drag.startOffset + (delta / drag.maxTrackTravel) * drag.maxScroll;
    writeOffset(nextScroll);
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current === undefined) return;
    dragRef.current = undefined;
    const trackEl = trackRef.current;
    if (trackEl !== null) {
      delete trackEl.dataset.dragging;
      try { trackEl.releasePointerCapture(event.pointerId); } catch {}
    }
  };

  const trackClass = horizontal ? "nle-h-scrollbar" : "nle-v-scrollbar";
  const thumbClass = horizontal ? "nle-h-scrollbar-thumb" : "nle-v-scrollbar-thumb";

  return (
    <div
      ref={trackRef}
      className={trackClass}
      aria-hidden="true"
      onPointerDown={onTrackPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
    >
      <div
        ref={thumbRef}
        className={thumbClass}
        onPointerDown={onThumbPointerDown}
      />
    </div>
  );
});

export const TimelineHorizontalScrollbar = memo(function TimelineHorizontalScrollbar({
  camera,
}: {
  readonly camera: TimelineCamera;
}) {
  return <TimelineVirtualScrollbar camera={camera} axis="x"/>;
});

export const TimelineVerticalScrollbar = memo(function TimelineVerticalScrollbar({
  camera,
}: {
  readonly camera: TimelineCamera;
}) {
  return <TimelineVirtualScrollbar camera={camera} axis="y"/>;
});
