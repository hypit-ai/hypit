import type { NleStudioRenderSegmentsProjection, NleStudioTimelinePreview } from "@hypit/nle/session/protocol";
import type { TemporalRate } from "@hypit/temporal/algebra";
import { memo, useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import type { PlayheadClock } from "./playhead-clock.js";
import { usePreviewThemeRevision } from "./preview-theme.js";
import { createPreviewDemandSession } from "./source-preview.js";
import type { TimelineCamera } from "./timeline-camera.js";
import {
  readTimelineCanvasTheme,
  TimelineCanvasRenderer,
  type ExitingTrackSnapshot,
  type LiveTrackMotion,
  type TimelineCanvasTheme,
} from "./timeline-canvas-renderer.js";
import type { TimelineHitTarget } from "./timeline-hit-test.js";
import type { PendingTrim, TimelineLayout, TimelineLayoutTrack } from "./timeline-layout.js";
import { labelWidth } from "./timelineGeometry.js";

export type TimelineCanvasProps = {
  readonly scroller: RefObject<HTMLDivElement | null>;
  readonly camera: TimelineCamera;
  readonly playheadClock: PlayheadClock;
  readonly getLiveLayout: () => TimelineLayout;
  readonly trackSignature: string;
  readonly previewSources: Readonly<Record<string, NleStudioTimelinePreview | undefined>>;
  readonly previewTrims: ReadonlyMap<string, readonly PendingTrim[]>;
  readonly generation: number;
  readonly editRate: TemporalRate;
  readonly hoveredHitRef: RefObject<TimelineHitTarget | undefined>;
  readonly invalidateRef: RefObject<() => void>;
  readonly marqueeBox: { readonly left: number; readonly top: number; readonly width: number; readonly height: number } | undefined;
  readonly insertionTop: number | undefined;
  readonly guideFrame: number | undefined;
  readonly emptyHint: string;
  readonly fileDropHint: { readonly frame: number; readonly text: string } | undefined;
  readonly renderSegments?: NleStudioRenderSegmentsProjection | undefined;
  readonly composition: string;
  readonly reducedMotion: boolean;
};

const trackMotionWindowMs = 320;
const zoomDemandSettleMs = 80;

/**
 * Sticky single-Canvas 2D timeline renderer.
 * Subscribes directly to `TimelineCamera`, `playheadClock`, native vertical scroller events,
 * and `source-preview.ts` via a single `requestAnimationFrame` dirty-flag loop
 * (0 React re-renders on zoom/pan/scroll/scrub/play/preview arrival).
 */
export const TimelineCanvas = memo(function TimelineCanvas(props: TimelineCanvasProps) {
  const { scroller, camera, playheadClock } = props;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rendererRef = useRef<TimelineCanvasRenderer | null>(null);
  const themeRef = useRef<{ readonly rev: number; readonly theme: TimelineCanvasTheme } | null>(null);
  const themeRev = usePreviewThemeRevision();

  const propsRef = useRef(props);
  propsRef.current = props;

  const drawRef = useRef<() => void>(() => {});
  const rafRef = useRef<number>(0);
  const dirtyRef = useRef<boolean>(false);
  const demandSessionRef = useRef<ReturnType<typeof createPreviewDemandSession> | null>(null);
  const lastTrackSnapshotsRef = useRef(new Map<string, TimelineLayoutTrack>());
  const prevTrackSigRef = useRef<string>("");
  const trackMotionUntilRef = useRef<number>(0);
  const sizeRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
  const lastSeenZoomRef = useRef<number>(Number.NaN);
  const zoomDemandTimerRef = useRef<number | undefined>(undefined);

  const scheduleDraw = () => {
    dirtyRef.current = true;
    if (rafRef.current !== 0) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      if (dirtyRef.current) {
        dirtyRef.current = false;
        drawRef.current();
      }
    });
  };

  drawRef.current = () => {
    const canvas = canvasRef.current;
    const host = scroller.current;
    if (canvas === null || host === null) return;

    const current = propsRef.current;
    let viewW = sizeRef.current.w;
    let viewH = sizeRef.current.h;
    if (viewW === 0 || viewH === 0) {
      viewW = Math.max(0, host.clientWidth - labelWidth);
      viewH = Math.max(0, host.clientHeight);
      sizeRef.current = { w: viewW, h: viewH };
    }
    if (viewW === 0 || viewH === 0) return;

    const dpr = window.devicePixelRatio || 1;
    const backingW = Math.max(1, Math.round(viewW * dpr));
    const backingH = Math.max(1, Math.round(viewH * dpr));
    if (canvas.width !== backingW) canvas.width = backingW;
    if (canvas.height !== backingH) canvas.height = backingH;
    const cssW = `${viewW}px`;
    const cssH = `${viewH}px`;
    if (canvas.style.width !== cssW) canvas.style.width = cssW;
    if (canvas.style.height !== cssH) canvas.style.height = cssH;

    const ctx = canvas.getContext("2d");
    if (ctx === null) return;

    if (rendererRef.current === null) rendererRef.current = new TimelineCanvasRenderer();
    if (themeRef.current === null || themeRef.current.rev !== themeRev) {
      themeRef.current = { rev: themeRev, theme: readTimelineCanvasTheme(host) };
    }

    const liveLayout = current.getLiveLayout();
    const scrollTop = liveLayout.viewport.top;

    const nowMs = performance.now();
    let trackMotions: Map<string, LiveTrackMotion> | undefined;
    let exitingTracks: ExitingTrackSnapshot[] | undefined;
    let trackMotionActive = false;

    if (!current.reducedMotion && nowMs < trackMotionUntilRef.current) {
      const scrollerRect = host.getBoundingClientRect();
      const domRows = host.querySelectorAll<HTMLElement>(".nle-track[data-track-id]");
      for (let i = 0; i < domRows.length; i += 1) {
        const row = domRows[i]!;
        const id = row.dataset.trackId;
        if (id === undefined) continue;
        const rowRect = row.getBoundingClientRect();
        const liveTop = rowRect.top - scrollerRect.top + scrollTop;
        const opacity = Number(getComputedStyle(row).opacity);
        const safeOpacity = Number.isFinite(opacity) ? opacity : 1;
        const layoutTrack = liveLayout.trackById.get(id);
        if (layoutTrack !== undefined) {
          const topOffset = liveTop - layoutTrack.top;
          if (Math.abs(topOffset) > 0.25 || safeOpacity < 0.995) {
            trackMotions ??= new Map();
            trackMotions.set(id, { topOffset, opacity: safeOpacity });
            trackMotionActive = true;
          }
        } else if (safeOpacity > 0.01) {
          const snapshot = lastTrackSnapshotsRef.current.get(id);
          if (snapshot !== undefined) {
            exitingTracks ??= [];
            exitingTracks.push({ track: snapshot, liveTop, opacity: safeOpacity });
            trackMotionActive = true;
          }
        }
      }
      if (!trackMotionActive) {
        // Keep sampling briefly right after a track layout change so Framer Motion's first frame is never missed.
        trackMotionActive = nowMs < trackMotionUntilRef.current - (trackMotionWindowMs - 64);
      }
    }

    const result = rendererRef.current.render(ctx, viewW, viewH, dpr, themeRef.current.theme, {
      layout: liveLayout,
      previewSources: current.previewSources,
      previewTrims: current.previewTrims,
      generation: current.generation,
      editRate: current.editRate,
      hoveredHit: current.hoveredHitRef.current,
      marqueeBox: current.marqueeBox,
      insertionTop: current.insertionTop,
      guideFrame: current.guideFrame,
      emptyHint: current.emptyHint,
      fileDropHint: current.fileDropHint,
      renderSegments: current.renderSegments,
      reducedMotion: current.reducedMotion,
      nowMs,
      trackMotions,
      exitingTracks,
    });
    const liveZoom = camera.getZoom();
    const zoomChangedThisFrame = !Number.isNaN(lastSeenZoomRef.current)
      && Math.abs(liveZoom - lastSeenZoomRef.current) >= 1e-6;
    lastSeenZoomRef.current = liveZoom;
    if (!zoomChangedThisFrame) {
      if (zoomDemandTimerRef.current !== undefined) {
        clearTimeout(zoomDemandTimerRef.current);
        zoomDemandTimerRef.current = undefined;
      }
      demandSessionRef.current?.sync(result.demands);
    } else {
      // During active wheel/pinch zoom frames, display cached mipmaps/nearest tiles at 165 FPS and defer
      // transient density fetches until zoom settles (80ms). If zoom stops and the user immediately pans,
      // the very next non-zoom frame cancels the timer and syncs the panned viewport at 0ms.
      if (zoomDemandTimerRef.current !== undefined) clearTimeout(zoomDemandTimerRef.current);
      zoomDemandTimerRef.current = window.setTimeout(() => {
        zoomDemandTimerRef.current = undefined;
        scheduleDraw();
      }, zoomDemandSettleMs);
    }

    if (result.animating || trackMotionActive) {
      scheduleDraw();
    }
  };

  // Mount demand session + imperative subscriptions (camera, playheadClock, vertical scroll, resize)
  useEffect(() => {
    const session = createPreviewDemandSession(scheduleDraw);
    demandSessionRef.current = session;
    propsRef.current.invalidateRef.current = scheduleDraw;

    const unsubCamera = camera.subscribe(scheduleDraw);
    const unsubPlayhead = playheadClock.subscribe(scheduleDraw);
    const host = scroller.current;
    const onScroll = () => scheduleDraw();
    host?.addEventListener("scroll", onScroll, { passive: true });
    const resizeObserver = host === null ? undefined : new ResizeObserver(() => {
      sizeRef.current = {
        w: Math.max(0, host.clientWidth - labelWidth),
        h: Math.max(0, host.clientHeight),
      };
      scheduleDraw();
    });
    if (host !== null) {
      sizeRef.current = {
        w: Math.max(0, host.clientWidth - labelWidth),
        h: Math.max(0, host.clientHeight),
      };
      resizeObserver?.observe(host);
    }

    scheduleDraw();

    return () => {
      propsRef.current.invalidateRef.current = () => {};
      unsubCamera();
      unsubPlayhead();
      host?.removeEventListener("scroll", onScroll);
      resizeObserver?.disconnect();
      if (rafRef.current !== 0) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      if (zoomDemandTimerRef.current !== undefined) {
        clearTimeout(zoomDemandTimerRef.current);
        zoomDemandTimerRef.current = undefined;
      }
      session.dispose();
      demandSessionRef.current = null;
    };
  }, [camera, playheadClock, scroller]);

  // Reset animation caches on composition switch so old-tab tracks never fade into the new tab.
  useLayoutEffect(() => {
    lastTrackSnapshotsRef.current.clear();
    prevTrackSigRef.current = "";
    trackMotionUntilRef.current = 0;
    rendererRef.current?.resetTweens();
  }, [props.composition]);

  // Detect track list / order / vertical band changes to sync with Framer Motion's 220ms layout + 150ms fade animations.
  useLayoutEffect(() => {
    if (prevTrackSigRef.current !== "" && prevTrackSigRef.current !== props.trackSignature && !propsRef.current.reducedMotion) {
      trackMotionUntilRef.current = performance.now() + trackMotionWindowMs;
    }
    prevTrackSigRef.current = props.trackSignature;
  }, [props.trackSignature]);

  // Repaint synchronously on React prop/theme updates so selection and edits never lag by 1 frame.
  useLayoutEffect(() => {
    if (rafRef.current !== 0) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    dirtyRef.current = false;
    drawRef.current();
    // Snapshot active tracks AFTER drawing so exiting tracks retain their pre-removal content for fade-out.
    const liveLayout = propsRef.current.getLiveLayout();
    for (const track of liveLayout.tracks) {
      lastTrackSnapshotsRef.current.set(track.track.id, track);
    }
    if (lastTrackSnapshotsRef.current.size > 128) {
      const liveIds = liveLayout.trackById;
      for (const id of lastTrackSnapshotsRef.current.keys()) {
        if (!liveIds.has(id)) lastTrackSnapshotsRef.current.delete(id);
      }
    }
  });

  return <div className="nle-timeline-canvas-layer" aria-hidden="true">
    <canvas ref={canvasRef} className="nle-timeline-canvas"/>
  </div>;
});
