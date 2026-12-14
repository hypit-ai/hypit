import { TIMELINE_START_PADDING } from "@hypit/nle/timeline";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { PlayheadClock } from "./playhead-clock.js";
import { registerTimelineCamera, TimelineCamera } from "./timeline-camera.js";

const storageDebounceMs = 300;
const zoomSettleMs = 140;

type StoredViewport = { readonly zoom: number; readonly left: number; readonly top?: number };

function read(key: string): StoredViewport {
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? "null") as Partial<StoredViewport> | null;
    if (stored?.zoom !== undefined && Number.isFinite(stored.zoom) && stored.zoom > 0) {
      return {
        zoom: stored.zoom,
        left: Number.isFinite(stored.left) ? Math.max(0, stored.left!) : 0,
        ...(Number.isFinite(stored.top) ? { top: Math.max(0, stored.top!) } : {}),
      };
    }
  } catch { /* Browser storage may be unavailable. */ }
  return { zoom: 60, left: 0 };
}

/**
 * Single-owner 2D virtual viewport hook over `TimelineCamera`.
 * React state tracks ONLY container dimensions (`width`, `height`); wheel zoom, 2D panning,
 * scrollbar drags, and playback following run imperatively with ZERO `<Timeline>` React
 * re-renders and ZERO Blink DOM scroll/width reflows.
 */
export function useTimelineViewport(
  scroller: RefObject<HTMLDivElement | null>,
  labelWidth: number,
  identity: string,
  lastClipEnd: number,
  fps: number,
  contentHeightForViewport: (viewportHeight: number) => number,
  { playheadClock, playing, reveal }: {
    readonly playheadClock: PlayheadClock;
    readonly playing: boolean;
    readonly reveal: { readonly frame: number } | undefined;
  },
) {
  const storageKey = `hypit:nle:timeline:${identity}`;
  const activeStorageKey = useRef(storageKey);
  const initialStored = useRef<StoredViewport | undefined>(undefined);
  if (initialStored.current === undefined) {
    initialStored.current = read(storageKey);
  }

  const contentHeightForViewportRef = useRef(contentHeightForViewport);
  contentHeightForViewportRef.current = contentHeightForViewport;

  const cameraRef = useRef<TimelineCamera | null>(null);
  if (cameraRef.current === null) {
    cameraRef.current = new TimelineCamera({
      zoom: initialStored.current.zoom,
      scrollLeft: initialStored.current.left,
      scrollTop: initialStored.current.top ?? 0,
      viewportWidth: 900,
      viewportHeight: 0,
      contentHeight: 0,
      lastClipEnd,
      fps,
    });
  }
  const camera = cameraRef.current;

  // React state ONLY tracks container dimensions (width, height) so zoom & 2D scroll cause ZERO <Timeline> re-renders!
  const [size, setSize] = useState<{ readonly width: number; readonly height: number }>({ width: 900, height: 0 });
  const knownClientLeft = useRef<number | undefined>(undefined);
  const follow = useRef<"paused" | "following" | "detached">("paused");
  const lastReveal = useRef(reveal);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingSave = useRef<{ readonly key: string; readonly zoom: number; readonly left: number; readonly top: number } | undefined>(undefined);

  const markInteracting = useCallback(() => {
    const editor = scroller.current?.closest(".nle-editor");
    editor?.setAttribute("data-timeline-interacting", "");
    if (settleTimer.current !== undefined) clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => {
      settleTimer.current = undefined;
      scroller.current?.closest(".nle-editor")?.removeAttribute("data-timeline-interacting");
    }, zoomSettleMs);
  }, [scroller]);

  const flushSave = useCallback(() => {
    if (saveTimer.current !== undefined) {
      clearTimeout(saveTimer.current);
      saveTimer.current = undefined;
    }
    const payload = pendingSave.current;
    if (payload === undefined) return;
    pendingSave.current = undefined;
    try {
      localStorage.setItem(payload.key, JSON.stringify({ zoom: payload.zoom, left: payload.left, top: payload.top }));
    } catch { /* Browser storage may be unavailable. */ }
  }, []);

  const scheduleSave = useCallback(() => {
    pendingSave.current = {
      key: activeStorageKey.current,
      zoom: camera.getZoom(),
      left: camera.getScrollLeft(),
      top: camera.getScrollTop(),
    };
    if (saveTimer.current !== undefined) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(flushSave, storageDebounceMs);
  }, [camera, flushSave]);

  useEffect(() => {
    window.addEventListener("pagehide", flushSave);
    return () => {
      window.removeEventListener("pagehide", flushSave);
      flushSave();
      scroller.current?.closest(".nle-editor")?.removeAttribute("data-timeline-interacting");
      if (settleTimer.current !== undefined) {
        clearTimeout(settleTimer.current);
        settleTimer.current = undefined;
      }
    };
  }, [flushSave, scroller]);

  const liveContentHeight = contentHeightForViewport(size.height);

  // Keep camera configured with latest scene duration, edit rate, and vertical content height.
  useLayoutEffect(() => {
    camera.configure({ lastClipEnd, fps, contentHeight: liveContentHeight });
  }, [camera, lastClipEnd, fps, liveContentHeight]);

  // Composition / document switch: restore saved 2D camera state atomically.
  useLayoutEffect(() => {
    if (activeStorageKey.current === storageKey) return;
    flushSave();
    activeStorageKey.current = storageKey;
    const next = read(storageKey);
    follow.current = "paused";
    camera.reset({ zoom: next.zoom, scrollLeft: next.left, scrollTop: next.top ?? 0 });
  }, [camera, storageKey, flushSave]);

  // Mount scroller bindings: register camera (with native scroll-zero guard), ResizeObserver, unified wheel zoom/2D pan.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element === null) return;
    const unregisterCamera = registerTimelineCamera(element, camera);

    const measure = () => {
      const width = Math.max(0, element.clientWidth - labelWidth);
      const height = element.clientHeight;
      knownClientLeft.current = element.getBoundingClientRect().left;
      camera.configure({
        viewportWidth: width,
        viewportHeight: height,
        contentHeight: contentHeightForViewportRef.current(height),
      });
      setSize(prev => prev.width === width && prev.height === height ? prev : { width, height });
    };

    measure();

    const unsubCameraSave = camera.subscribe(scheduleSave);
    const unsubZoomInteract = camera.subscribeZoom(markInteracting);
    const unsubUserHoriz = camera.subscribeUserHorizontalChange(() => {
      if (follow.current === "following") follow.current = "detached";
    });

    const onWheel = (event: WheelEvent) => {
      const unitX = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? Math.max(1, element.clientWidth - labelWidth) : 1;
      const unitY = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? Math.max(1, element.clientHeight) : 1;

      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        const scrollerLeft = knownClientLeft.current ?? (knownClientLeft.current = element.getBoundingClientRect().left);
        camera.zoomByWheelDelta(event.deltaY * unitY, event.clientX, scrollerLeft);
        return;
      }

      const dx = event.shiftKey && event.deltaX === 0 ? event.deltaY * unitY : event.deltaX * unitX;
      const dy = event.shiftKey && event.deltaX === 0 ? 0 : event.deltaY * unitY;
      if (dx !== 0 || dy !== 0) {
        event.preventDefault();
        camera.panByXY(dx, dy, true);
      }
    };

    const observer = new ResizeObserver(measure);
    observer.observe(element);
    element.addEventListener("wheel", onWheel, { passive: false });

    return () => {
      unregisterCamera();
      unsubCameraSave();
      unsubZoomInteract();
      unsubUserHoriz();
      observer.disconnect();
      element.removeEventListener("wheel", onWheel);
    };
  }, [camera, scroller, labelWidth, scheduleSave, markInteracting]);

  // Reveal playhead or initialize playback follow.
  useLayoutEffect(() => {
    const seek = reveal !== lastReveal.current ? reveal : undefined;
    if (!playing) {
      follow.current = "paused";
      if (seek === undefined) return;
    } else if (follow.current === "detached") return;
    const width = camera.getViewportWidth();
    if (width <= 0) return;
    lastReveal.current = reveal;
    const left = camera.getScrollLeft();
    const x = TIMELINE_START_PADDING + (seek?.frame ?? playheadClock.read()) * camera.getPixels();
    const visible = x >= left && x < left + width;
    if (playing) {
      if (follow.current === "paused") {
        follow.current = visible ? "following" : "detached";
        return;
      }
      if (follow.current !== "following" || x < left + width - 1) return;
    } else if (visible) return;
    camera.setScrollLeft(Math.max(0, x - width * 0.2), false);
  }, [camera, playheadClock, playing, reveal]);

  // Follow live playback clock directly via TimelineCamera (0 DOM layout writes, 0 React re-renders).
  useEffect(() => {
    if (!playing) return;
    return playheadClock.subscribe(() => {
      if (follow.current !== "following") return;
      const width = camera.getViewportWidth();
      if (width <= 0) return;
      const x = TIMELINE_START_PADDING + playheadClock.read() * camera.getPixels();
      if (x < camera.getScrollLeft() + width - 1) return;
      camera.setScrollLeft(Math.max(0, x - width * 0.2), false);
    });
  }, [camera, playing, playheadClock]);

  return {
    camera,
    viewportSize: size,
  };
}
