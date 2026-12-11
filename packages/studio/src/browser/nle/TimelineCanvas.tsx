import type { NleStudioTimelinePreview } from "@hypit/nle/session/protocol";
import type { TemporalRate } from "@hypit/temporal/algebra";
import { memo, useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import type { PlayheadClock } from "./playhead-clock.js";
import { usePreviewThemeRevision } from "./preview-theme.js";
import { createPreviewDemandSession } from "./source-preview.js";
import {
  readTimelineCanvasTheme,
  TimelineCanvasRenderer,
  type TimelineCanvasTheme,
} from "./timeline-canvas-renderer.js";
import type { TimelineHitTarget } from "./timeline-hit-test.js";
import {
  computeRulerTicks,
  withLayoutPlayhead,
  type PendingTrim,
  type TimelineLayout,
} from "./timeline-layout.js";
import { labelWidth, timelineStartPadding } from "./timelineGeometry.js";

export type TimelineCanvasProps = {
  readonly scroller: RefObject<HTMLDivElement | null>;
  readonly playheadClock: PlayheadClock;
  readonly layout: TimelineLayout;
  readonly endFrame: number;
  readonly previewSources: Readonly<Record<string, NleStudioTimelinePreview | undefined>>;
  readonly previewTrims: ReadonlyMap<string, readonly PendingTrim[]>;
  readonly generation: number;
  readonly editRate: TemporalRate;
  readonly hoveredHitRef: RefObject<TimelineHitTarget | undefined>;
  readonly invalidateRef: RefObject<() => void>;
  readonly marqueeBox: { readonly left: number; readonly top: number; readonly width: number; readonly height: number } | undefined;
  readonly insertionTop: number | undefined;
  readonly guideFrame: number | undefined;
  readonly seekSnapped: boolean;
  readonly emptyHint: string;
  readonly fileDropHint: { readonly frame: number; readonly text: string } | undefined;
};

/**
 * Sticky single-Canvas 2D timeline renderer.
 * Subscribes directly to `playheadClock`, native scroller scroll events, and `source-preview.ts`
 * via a single `requestAnimationFrame` dirty-flag loop (0 React re-renders on scrub/play/scroll/preview arrival).
 */
export const TimelineCanvas = memo(function TimelineCanvas(props: TimelineCanvasProps) {
  const { scroller, playheadClock } = props;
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
    const viewW = Math.max(0, host.clientWidth - labelWidth);
    const viewH = Math.max(0, host.clientHeight);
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

    const scrollLeft = host.scrollLeft;
    const scrollTop = host.scrollTop;
    let liveLayout = current.layout;
    if (
      liveLayout.viewport.left !== scrollLeft
      || liveLayout.viewport.top !== scrollTop
      || liveLayout.viewport.width !== viewW
      || liveLayout.viewport.height !== viewH
    ) {
      const { frameStep, ticks } = computeRulerTicks(
        scrollLeft - timelineStartPadding,
        viewW,
        current.endFrame,
        liveLayout.pixels,
        liveLayout.fps,
      );
      liveLayout = {
        ...liveLayout,
        viewport: { left: scrollLeft, top: scrollTop, width: viewW, height: viewH },
        ruler: { ...liveLayout.ruler, frameStep, ticks },
      };
    }
    liveLayout = withLayoutPlayhead(liveLayout, playheadClock.read(), current.guideFrame, current.seekSnapped);

    const demands = rendererRef.current.render(ctx, viewW, viewH, dpr, themeRef.current.theme, {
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
    });
    demandSessionRef.current?.sync(demands);
  };

  // Mount demand session + imperative subscriptions (playheadClock, scroll, resize)
  useEffect(() => {
    const session = createPreviewDemandSession(scheduleDraw);
    demandSessionRef.current = session;
    propsRef.current.invalidateRef.current = scheduleDraw;

    const unsubPlayhead = playheadClock.subscribe(scheduleDraw);
    const host = scroller.current;
    const onScroll = () => scheduleDraw();
    host?.addEventListener("scroll", onScroll, { passive: true });
    const resizeObserver = host === null ? undefined : new ResizeObserver(() => scheduleDraw());
    if (host !== null) resizeObserver?.observe(host);

    scheduleDraw();

    return () => {
      propsRef.current.invalidateRef.current = () => {};
      unsubPlayhead();
      host?.removeEventListener("scroll", onScroll);
      resizeObserver?.disconnect();
      if (rafRef.current !== 0) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      session.dispose();
      demandSessionRef.current = null;
    };
  }, [playheadClock, scroller]);

  // Repaint synchronously on React prop/theme updates so zoom, selection, and edits never lag by 1 frame.
  useLayoutEffect(() => {
    dirtyRef.current = false;
    drawRef.current();
  });

  return <div className="nle-timeline-canvas-layer" aria-hidden="true">
    <canvas ref={canvasRef} className="nle-timeline-canvas"/>
  </div>;
});
