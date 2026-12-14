import {
  DEFAULT_MAX_TIMELINE_ZOOM,
  EMPTY_TIMELINE_MIN_ZOOM,
  TIMELINE_END_PADDING,
  TIMELINE_START_PADDING,
} from "@hypit/nle/timeline";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { PlayheadClock } from "./playhead-clock.js";

const zoomSteps = 31;
const wheelDeltaForFullZoom = 691;
const storageDebounceMs = 300;
const zoomSettleMs = 140;

type ZoomRequest = { readonly zoom: number; readonly left: number; readonly top?: number };
type ZoomAnchor = { readonly frame: number } | { readonly clientX: number } | "start";

function read(key: string): ZoomRequest {
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? "null") as Partial<ZoomRequest> | null;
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

function limits(width: number, lastClipEnd: number, fps: number) {
  const min = lastClipEnd > 0
    ? Math.max(1, width - TIMELINE_START_PADDING - TIMELINE_END_PADDING) * fps / (4 * lastClipEnd)
    : EMPTY_TIMELINE_MIN_ZOOM;
  return { min, max: Math.max(DEFAULT_MAX_TIMELINE_ZOOM, 4 * min) };
}

function positionOfZoom(zoom: number, min: number, max: number): number {
  return Math.max(0, Math.min(1, Math.log(zoom / min) / Math.log(max / min)));
}

function zoomAtPosition(position: number, min: number, max: number): number {
  if (position <= 0) return min;
  if (position >= 1) return max;
  return min * (max / min) ** position;
}

function computeNaturalContentWidth(frames: number, pixelsPerFrame: number): number {
  return Math.ceil(frames * pixelsPerFrame + TIMELINE_END_PADDING);
}

function computeContentWidth(width: number, frames: number, pixelsPerFrame: number): number {
  return Math.max(width - TIMELINE_START_PADDING, computeNaturalContentWidth(frames, pixelsPerFrame));
}

/**
 * Manages timeline zoom, persistent scroll restoration, and playhead following.
 * Plain horizontal/vertical scrolling NEVER triggers React state updates — the imperative
 * Canvas controller owns live scroll rendering directly on native scroll events.
 */
export function useTimelineViewport(
  scroller: RefObject<HTMLDivElement | null>,
  labelWidth: number,
  identity: string,
  lastClipEnd: number,
  fps: number,
  { playheadClock, playing, reveal }: {
    readonly playheadClock: PlayheadClock;
    readonly playing: boolean;
    readonly reveal: { readonly frame: number } | undefined;
  },
) {
  const contentFrames = lastClipEnd + Math.ceil(fps * 15);
  const storageKey = `hypit:nle:timeline:${identity}`;
  const activeStorageKey = useRef(storageKey);

  // React state holds ONLY zoom + container dimensions (never scrollLeft / scrollTop!).
  const [state, setState] = useState<{ readonly request: ZoomRequest; readonly width: number; readonly height: number }>(() => {
    const initial = read(storageKey);
    return { request: initial, width: 900, height: 0 };
  });
  const { request, width: measuredWidth, height: measuredHeight } = state;
  const requested = useRef(request);
  const applied = useRef<ZoomRequest>(undefined);
  const knownLeft = useRef(request.left);
  const knownTop = useRef(request.top ?? 0);
  const knownWidth = useRef(900);
  const knownHeight = useRef(0);
  const knownClientLeft = useRef<number | undefined>(undefined);
  const follow = useRef<"paused" | "following" | "detached">("paused");
  const lastReveal = useRef(reveal);
  const [interacting, setInteracting] = useState(false);
  const interactingRef = useRef(false);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingSave = useRef<{ readonly key: string; readonly zoom: number; readonly left: number; readonly top: number } | undefined>(undefined);
  const pendingWheel = useRef<{ delta: number; clientX: number; raf: number } | undefined>(undefined);

  const markInteracting = useCallback(() => {
    if (!interactingRef.current) {
      interactingRef.current = true;
      scroller.current?.closest(".nle-editor")?.setAttribute("data-timeline-interacting", "");
      setInteracting(true);
    }
    if (settleTimer.current !== undefined) clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => {
      settleTimer.current = undefined;
      interactingRef.current = false;
      scroller.current?.closest(".nle-editor")?.removeAttribute("data-timeline-interacting");
      setInteracting(false);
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

  const scheduleSave = useCallback((zoom: number, left: number, top: number) => {
    pendingSave.current = { key: storageKey, zoom, left, top };
    if (saveTimer.current !== undefined) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(flushSave, storageDebounceMs);
  }, [storageKey, flushSave]);

  useEffect(() => {
    window.addEventListener("pagehide", flushSave);
    return () => {
      window.removeEventListener("pagehide", flushSave);
      flushSave();
      scroller.current?.closest(".nle-editor")?.removeAttribute("data-timeline-interacting");
      if (settleTimer.current !== undefined) clearTimeout(settleTimer.current);
      if (pendingWheel.current !== undefined) {
        cancelAnimationFrame(pendingWheel.current.raf);
        pendingWheel.current = undefined;
      }
    };
  }, [flushSave, scroller]);

  const measureSize = useCallback((element: HTMLDivElement, zoom: ZoomRequest, measureClientLeft = false) => {
    const width = Math.max(0, element.clientWidth - labelWidth);
    const height = element.clientHeight;
    knownWidth.current = width;
    knownHeight.current = height;
    knownLeft.current = element.scrollLeft;
    knownTop.current = element.scrollTop;
    if (measureClientLeft || knownClientLeft.current === undefined) {
      knownClientLeft.current = element.getBoundingClientRect().left;
    }
    setState(previous => previous.request === zoom && previous.width === width && previous.height === height
      ? previous : { request: zoom, width, height });
    return { left: element.scrollLeft, top: element.scrollTop, width, height };
  }, [labelWidth]);

  const positionViewport = useCallback((element: HTMLDivElement, left: number) => {
    element.scrollLeft = left;
    knownLeft.current = left;
  }, []);

  const noticeHorizontalScroll = useCallback((element: HTMLDivElement) => {
    if (element.scrollLeft === knownLeft.current) return;
    knownLeft.current = element.scrollLeft;
    if (follow.current === "following") follow.current = "detached";
  }, []);

  useLayoutEffect(() => {
    if (activeStorageKey.current === storageKey) return;
    flushSave();
    if (pendingWheel.current !== undefined) {
      cancelAnimationFrame(pendingWheel.current.raf);
      pendingWheel.current = undefined;
    }
    activeStorageKey.current = storageKey;
    const next = read(storageKey);
    requested.current = next;
    applied.current = undefined;
    follow.current = "paused";
    knownLeft.current = next.left;
    knownTop.current = next.top ?? 0;
    setState(previous => ({ request: next, width: previous.width, height: previous.height }));
  }, [storageKey, flushSave]);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (element === null || requested.current !== request) return;
    const initialMount = applied.current === undefined;
    const width = initialMount || knownWidth.current <= 0 ? Math.max(0, element.clientWidth - labelWidth) : knownWidth.current;
    const { min, max } = limits(width, lastClipEnd, fps);
    const zoom = Math.max(min, Math.min(max, request.zoom));
    if (requested.current === request && zoom !== request.zoom) {
      const left = request === applied.current ? knownLeft.current : request.left;
      const nextLeft = Math.round(left + Math.max(0, left - TIMELINE_START_PADDING) * (zoom / request.zoom - 1));
      const next = { ...request, zoom, left: nextLeft };
      requested.current = next;
      setState(previous => ({
        request: next,
        width,
        height: knownHeight.current || element.clientHeight || previous.height,
      }));
      return;
    }
    if (initialMount) {
      element.scrollLeft = request.left;
      element.scrollTop = request.top ?? 0;
      applied.current = request;
      const measured = measureSize(element, request);
      scheduleSave(request.zoom, measured.left, measured.top);
      return;
    }
    if (applied.current !== request) {
      applied.current = request;
      if (knownLeft.current !== request.left) {
        element.scrollLeft = request.left;
        knownLeft.current = request.left;
      }
      scheduleSave(request.zoom, request.left, knownTop.current);
    }
  }, [scroller, request, measureSize, scheduleSave, labelWidth, lastClipEnd, fps, measuredWidth]);

  const changeZoom = useCallback((
    value: (zoom: number, min: number, max: number, width: number) => number,
    anchor: ZoomAnchor,
    interactive = true,
  ) => {
    const element = scroller.current;
    if (element === null) return;
    const previous = requested.current;
    const left = previous === applied.current ? knownLeft.current : previous.left;
    const width = knownWidth.current > 0 ? knownWidth.current : Math.max(0, element.clientWidth - labelWidth);
    const height = knownHeight.current > 0 ? knownHeight.current : element.clientHeight;
    knownWidth.current = width;
    knownHeight.current = height;
    const { min, max } = limits(width, lastClipEnd, fps);
    const zoom = Math.max(min, Math.min(max, value(previous.zoom, min, max, width)));
    let nextLeft = 0;
    if (anchor !== "start") {
      const playhead = "frame" in anchor ? TIMELINE_START_PADDING + anchor.frame * previous.zoom / fps - left : undefined;
      const clientLeft = "clientX" in anchor
        ? (knownClientLeft.current ?? (knownClientLeft.current = element.getBoundingClientRect().left))
        : 0;
      const x = "clientX" in anchor
        ? Math.max(0, Math.min(width, anchor.clientX - clientLeft - labelWidth))
        : playhead !== undefined && playhead >= 0 && playhead <= width ? playhead : width / 2;
      const rightmost = Math.max(0, TIMELINE_START_PADDING + computeContentWidth(width, contentFrames, zoom / fps) - width);
      const anchorPosition = Math.max(0, left + x - TIMELINE_START_PADDING);
      nextLeft = Math.max(0, Math.min(Math.floor(rightmost), left + anchorPosition * (zoom / previous.zoom - 1)));
    }
    if (zoom === previous.zoom && Math.abs(nextLeft - left) < 0.01) {
      if (interactive && interactingRef.current) markInteracting();
      return;
    }
    if (follow.current === "following") follow.current = "detached";
    if (interactive) markInteracting();
    const predictedLeft = Math.round(nextLeft);
    const next = { zoom, left: predictedLeft };
    requested.current = next;
    setState({ request: next, width, height });
  }, [scroller, labelWidth, lastClipEnd, contentFrames, fps, markInteracting]);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (element === null) return;
    const onResize = () => {
      const zoom = applied.current;
      if (zoom !== undefined && zoom === requested.current) measureSize(element, zoom, true);
    };
    const scroll = () => {
      const scrollLeft = element.scrollLeft;
      const scrollTop = element.scrollTop;
      if (scrollLeft === knownLeft.current && scrollTop === knownTop.current) return;
      noticeHorizontalScroll(element);
      knownLeft.current = scrollLeft;
      knownTop.current = scrollTop;
      // Zero React setState on scroll — only persist debounced scroll coordinates.
      if (applied.current !== undefined) scheduleSave(applied.current.zoom, scrollLeft, scrollTop);
    };
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? element.clientHeight : 1;
      const delta = event.deltaY * unit;
      const pending = pendingWheel.current;
      if (pending !== undefined) {
        pending.delta += delta;
        pending.clientX = event.clientX;
        return;
      }
      const batch = { delta, clientX: event.clientX, raf: 0 };
      batch.raf = requestAnimationFrame(() => {
        pendingWheel.current = undefined;
        changeZoom(
          (zoom, min, max) => zoomAtPosition(positionOfZoom(zoom, min, max) - batch.delta / wheelDeltaForFullZoom, min, max),
          { clientX: batch.clientX },
          true,
        );
      });
      pendingWheel.current = batch;
    };
    const observer = new ResizeObserver(onResize);
    observer.observe(element);
    element.addEventListener("scroll", scroll, { passive: true });
    element.addEventListener("wheel", wheel, { passive: false });
    return () => {
      observer.disconnect();
      element.removeEventListener("scroll", scroll);
      element.removeEventListener("wheel", wheel);
      if (pendingWheel.current !== undefined) {
        cancelAnimationFrame(pendingWheel.current.raf);
        pendingWheel.current = undefined;
      }
    };
  }, [scroller, labelWidth, changeZoom, measureSize, scheduleSave, noticeHorizontalScroll]);

  useLayoutEffect(() => {
    const seek = reveal !== lastReveal.current ? reveal : undefined;
    if (!playing) {
      follow.current = "paused";
      if (seek === undefined) return;
    } else if (follow.current === "detached") return;
    const element = scroller.current;
    if (element === null || requested.current !== request) return;
    const width = element.clientWidth - labelWidth;
    if (width <= 0) return;
    knownWidth.current = width;
    lastReveal.current = reveal;
    noticeHorizontalScroll(element);
    const left = element.scrollLeft;
    const x = TIMELINE_START_PADDING + (seek?.frame ?? playheadClock.read()) * request.zoom / fps;
    const visible = x >= left && x < left + width;
    if (playing) {
      if (follow.current === "paused") {
        follow.current = visible ? "following" : "detached";
        return;
      }
      if (follow.current !== "following" || x < left + width - 1) return;
    } else if (visible) return;
    positionViewport(element, Math.max(0, x - width * 0.2));
  }, [scroller, playheadClock, playing, reveal, request, fps, labelWidth, noticeHorizontalScroll, positionViewport]);

  // Follow the live playback clock directly without React re-renders.
  useEffect(() => {
    if (!playing) return;
    return playheadClock.subscribe(() => {
      if (follow.current !== "following") return;
      const element = scroller.current;
      if (element === null || requested.current !== request) return;
      const cachedWidth = knownWidth.current;
      const x = TIMELINE_START_PADDING + playheadClock.read() * request.zoom / fps;
      if (cachedWidth > 0 && x < knownLeft.current + cachedWidth - 1) return;
      const width = element.clientWidth - labelWidth;
      if (width <= 0) return;
      knownWidth.current = width;
      noticeHorizontalScroll(element);
      if (follow.current !== "following") return;
      if (x < element.scrollLeft + width - 1) return;
      positionViewport(element, Math.max(0, x - width * 0.2));
    });
  }, [playing, playheadClock, scroller, request, fps, labelWidth, noticeHorizontalScroll, positionViewport]);

  const { min, max } = limits(measuredWidth, lastClipEnd, fps);
  const pixelsPerFrame = request.zoom / fps;
  return {
    viewportWidth: measuredWidth,
    viewportHeight: measuredHeight,
    zoom: request.zoom,
    minZoom: min,
    maxZoom: max,
    zoomPosition: positionOfZoom(request.zoom, min, max),
    interacting,
    contentWidth: computeContentWidth(measuredWidth, contentFrames, pixelsPerFrame),
    naturalContentWidth: computeNaturalContentWidth(contentFrames, pixelsPerFrame),
    fit: () => changeZoom((_, _min, _max, width) => (width - TIMELINE_START_PADDING - 40) / (lastClipEnd > 0 ? lastClipEnd / fps : 1), "start", false),
    changeZoomPosition: (position: number, frame: number) =>
      changeZoom((_, min, max) => zoomAtPosition(position, min, max), { frame }, true),
    stepZoom: (direction: -1 | 1, frame: number) =>
      changeZoom((zoom, min, max) => zoomAtPosition(positionOfZoom(zoom, min, max) + direction / zoomSteps, min, max), { frame }, false),
  };
}
