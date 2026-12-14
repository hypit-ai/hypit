import { memo, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { CircleMinus, CirclePlus, Scan } from "lucide-react";
import { IconButton } from "./common.js";
import { useNleT } from "./i18n.js";
import type { PlayheadClock } from "./playhead-clock.js";
import type { TimelineCamera } from "./timeline-camera.js";
import { timelineStartPadding } from "./timelineGeometry.js";

const minThumbWidthPx = 28;
const trackPaddingPx = 2;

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
 * Lightweight imperative horizontal scrollbar driven directly by `TimelineCamera`.
 * Renders with GPU `translate3d` and 0 React re-renders during continuous wheel zoom & panning.
 */
export const TimelineHorizontalScrollbar = memo(function TimelineHorizontalScrollbar({
  camera,
}: {
  readonly camera: TimelineCamera;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ readonly startX: number; readonly startLeft: number; readonly maxTrackTravel: number; readonly maxScroll: number } | undefined>(undefined);

  const computeGeometry = () => {
    const trackEl = trackRef.current;
    const snap = camera.getSnapshot();
    const trackW = trackEl ? trackEl.clientWidth : snap.viewportWidth;
    const totalScrollable = timelineStartPadding + snap.contentWidth;
    const maxScroll = snap.maxScrollLeft;
    if (trackW <= 0 || maxScroll <= 0.5 || totalScrollable <= snap.viewportWidth) {
      return { visible: false as const, thumbW: 0, thumbX: 0, maxTrackTravel: 0, maxScroll: 0 };
    }
    const usableW = Math.max(1, trackW - trackPaddingPx * 2);
    const thumbW = Math.min(usableW, Math.max(minThumbWidthPx, (snap.viewportWidth / totalScrollable) * usableW));
    const maxTrackTravel = Math.max(1, usableW - thumbW);
    const thumbX = trackPaddingPx + (snap.scrollLeft / maxScroll) * maxTrackTravel;
    return { visible: true as const, thumbW, thumbX, maxTrackTravel, maxScroll };
  };

  useEffect(() => {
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
      thumbEl.style.width = `${g.thumbW.toFixed(1)}px`;
      thumbEl.style.transform = `translate3d(${g.thumbX.toFixed(1)}px, 0, 0)`;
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
  }, [camera]);

  const onTrackPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    const trackEl = trackRef.current;
    if (trackEl === null) return;
    event.preventDefault();
    event.stopPropagation();
    const g = computeGeometry();
    if (!g.visible) return;
    const rect = trackEl.getBoundingClientRect();
    const clickX = event.clientX - rect.left;
    const targetThumbLeft = Math.max(0, Math.min(g.maxTrackTravel, clickX - trackPaddingPx - g.thumbW / 2));
    const nextScroll = (targetThumbLeft / g.maxTrackTravel) * g.maxScroll;
    camera.setScrollLeft(nextScroll, true);
    dragRef.current = {
      startX: event.clientX,
      startLeft: camera.getScrollLeft(),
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
      startX: event.clientX,
      startLeft: camera.getScrollLeft(),
      maxTrackTravel: g.maxTrackTravel,
      maxScroll: g.maxScroll,
    };
    trackEl.dataset.dragging = "true";
    try { trackEl.setPointerCapture(event.pointerId); } catch {}
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag === undefined) return;
    const dx = event.clientX - drag.startX;
    const nextScroll = drag.startLeft + (dx / drag.maxTrackTravel) * drag.maxScroll;
    camera.setScrollLeft(nextScroll, true);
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

  return (
    <div
      ref={trackRef}
      className="nle-h-scrollbar"
      data-hidden="true"
      aria-hidden="true"
      onPointerDown={onTrackPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
    >
      <div
        ref={thumbRef}
        className="nle-h-scrollbar-thumb"
        onPointerDown={onThumbPointerDown}
      />
    </div>
  );
});
