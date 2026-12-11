import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { PlayheadClock } from "./playhead-clock.js";
import { defaultMaxZoom, emptyTimelineMinZoom, timelineEndPadding, timelineStartPadding } from "./timelineGeometry.js";

const zoomSteps = 31;
const wheelDeltaForFullZoom = 691;
const storageDebounceMs = 300;
const zoomSettleMs = 140;

type ZoomRequest = { readonly zoom: number; readonly left: number; readonly top?: number };
type ZoomAnchor = { readonly frame: number } | { readonly clientX: number } | "start";
export type TimelineViewport = { readonly left: number; readonly top: number; readonly width: number; readonly height: number };

function read(key: string): ZoomRequest {
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? "null") as Partial<ZoomRequest> | null;
    if (stored?.zoom !== undefined && Number.isFinite(stored.zoom) && stored.zoom > 0) {
      return { zoom: stored.zoom, left: Number.isFinite(stored.left) ? Math.max(0, stored.left!) : 0,
        ...(Number.isFinite(stored.top) ? { top: Math.max(0, stored.top!) } : {}) };
    }
  } catch { /* Browser storage may be unavailable. */ }
  return { zoom: 60, left: 0 };
}

function limits(width: number, lastClipEnd: number, fps: number) {
  const min = lastClipEnd > 0
    ? Math.max(1, width - timelineStartPadding - timelineEndPadding) * fps / (4 * lastClipEnd) : emptyTimelineMinZoom;
  return { min, max: Math.max(defaultMaxZoom, 4 * min) };
}

function positionOfZoom(zoom: number, min: number, max: number): number {
  return Math.max(0, Math.min(1, Math.log(zoom / min) / Math.log(max / min)));
}

function zoomAtPosition(position: number, min: number, max: number): number {
  if (position <= 0) return min;
  if (position >= 1) return max;
  return min * (max / min) ** position;
}

function contentWidth(width: number, frames: number, pixelsPerFrame: number): number {
  return Math.max(width - timelineStartPadding, frames * pixelsPerFrame + timelineEndPadding);
}

export function useTimelineViewport(scroller: RefObject<HTMLDivElement | null>, labelWidth: number, identity: string,
  lastClipEnd: number, fps: number, { playheadClock, playing, reveal }: {
    readonly playheadClock: PlayheadClock;
    readonly playing: boolean;
    readonly reveal: { readonly frame: number } | undefined;
  }) {
  const contentFrames = lastClipEnd + Math.ceil(fps * 15);
  const storageKey = `hypit:nle:timeline:${identity}`;
  const [state, setState] = useState<{ readonly request: ZoomRequest; readonly viewport: TimelineViewport }>(() => {
    const initial = read(storageKey);
    return { request: initial, viewport: { left: initial.left, top: initial.top ?? 0, width: 900, height: 0 } };
  });
  const { request, viewport: measuredViewport } = state;
  const requested = useRef(request);
  const applied = useRef<ZoomRequest>(undefined);
  const drawnLeft = useRef(request.left);
  const drawnTop = useRef(request.top ?? 0);
  const knownLeft = useRef(request.left);
  const knownTop = useRef(request.top ?? 0);
  const lastContentLeft = useRef<number>(undefined);
  const guidesEl = useRef<HTMLElement | null>(null);
  const knownWidth = useRef(900);
  const knownHeight = useRef(0);
  const knownClientLeft = useRef<number | undefined>(undefined);
  const follow = useRef<"paused" | "following" | "detached">("paused");
  const lastReveal = useRef(reveal);
  const [interacting, setInteracting] = useState(false);
  const interactingRef = useRef(false);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingSave = useRef<{ readonly zoom: number; readonly left: number; readonly top: number } | undefined>(undefined);
  const pendingWheel = useRef<{ delta: number; clientX: number; raf: number } | undefined>(undefined);

  const syncGuidesClip = useCallback((element: HTMLDivElement, left: number) => {
    const contentLeft = left + labelWidth;
    if (lastContentLeft.current === contentLeft) return;
    let guides = guidesEl.current;
    if (guides === null || !guides.isConnected) {
      guides = element.querySelector<HTMLElement>(".nle-timeline-guides");
      guidesEl.current = guides;
    }
    if (guides !== null) {
      lastContentLeft.current = contentLeft;
      guides.style.setProperty("--nle-timeline-content-left", `${contentLeft}px`);
    }
  }, [labelWidth]);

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
      localStorage.setItem(storageKey, JSON.stringify(payload));
    } catch { /* Browser storage may be unavailable. */ }
  }, [storageKey]);

  const scheduleSave = useCallback((zoom: number, left: number, top: number) => {
    pendingSave.current = { zoom, left, top };
    if (saveTimer.current !== undefined) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(flushSave, storageDebounceMs);
  }, [flushSave]);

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

  const observe = useCallback((element: HTMLDivElement, zoom: ZoomRequest, measureClientLeft = false) => {
    const viewport = { left: element.scrollLeft, top: element.scrollTop,
      width: Math.max(0, element.clientWidth - labelWidth), height: element.clientHeight };
    knownWidth.current = viewport.width;
    knownHeight.current = viewport.height;
    knownLeft.current = viewport.left;
    knownTop.current = viewport.top;
    if (measureClientLeft || knownClientLeft.current === undefined) {
      knownClientLeft.current = element.getBoundingClientRect().left;
    }
    syncGuidesClip(element, viewport.left);
    setState(previous => previous.request === zoom && previous.viewport.left === viewport.left
      && previous.viewport.top === viewport.top && previous.viewport.width === viewport.width
      && previous.viewport.height === viewport.height ? previous : { request: zoom, viewport });
    return viewport;
  }, [labelWidth, syncGuidesClip]);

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
    const element = scroller.current;
    if (element === null) return;
    const initialMount = applied.current === undefined;
    const width = initialMount || knownWidth.current <= 0 ? Math.max(0, element.clientWidth - labelWidth) : knownWidth.current;
    const { min, max } = limits(width, lastClipEnd, fps);
    const zoom = Math.max(min, Math.min(max, request.zoom));
    if (requested.current === request && zoom !== request.zoom) {
      const left = request === applied.current ? knownLeft.current : request.left;
      const nextLeft = Math.round(left + Math.max(0, left - timelineStartPadding) * (zoom / request.zoom - 1));
      const next = { ...request, zoom, left: nextLeft };
      requested.current = next;
      setState(previous => ({
        request: next,
        viewport: { ...previous.viewport, left: nextLeft, width, height: knownHeight.current || element.clientHeight },
      }));
      return;
    }
    if (initialMount) {
      element.scrollLeft = request.left;
      if (request.top !== undefined) element.scrollTop = request.top;
      applied.current = request;
      const measured = observe(element, request);
      scheduleSave(request.zoom, measured.left, measured.top);
      return;
    }
    // Avoid forced synchronous layout readbacks after React mutates clip/track widths during zoom.
    if (applied.current !== request) {
      applied.current = request;
      if (knownLeft.current !== request.left) {
        element.scrollLeft = request.left;
        knownLeft.current = request.left;
      }
      syncGuidesClip(element, request.left);
      scheduleSave(request.zoom, request.left, knownTop.current);
      return;
    }
    syncGuidesClip(element, knownLeft.current);
  }, [scroller, request, observe, scheduleSave, syncGuidesClip, labelWidth, lastClipEnd, fps, measuredViewport.width]);

  const changeZoom = useCallback((
    value: (zoom: number, min: number, max: number, width: number) => number,
    anchor: ZoomAnchor,
    interactive = true,
  ) => {
    const element = scroller.current;
    if (element === null) return;
    const previous = requested.current;
    // Several wheel events can arrive before React commits their scale. Compose them on the pending position.
    const left = previous === applied.current ? knownLeft.current : previous.left;
    const width = knownWidth.current > 0 ? knownWidth.current : Math.max(0, element.clientWidth - labelWidth);
    const height = knownHeight.current > 0 ? knownHeight.current : element.clientHeight;
    knownWidth.current = width;
    knownHeight.current = height;
    const { min, max } = limits(width, lastClipEnd, fps);
    const zoom = Math.max(min, Math.min(max, value(previous.zoom, min, max, width)));
    let nextLeft = 0;
    if (anchor !== "start") {
      const playhead = "frame" in anchor ? timelineStartPadding + anchor.frame * previous.zoom / fps - left : undefined;
      const clientLeft = "clientX" in anchor
        ? (knownClientLeft.current ?? (knownClientLeft.current = element.getBoundingClientRect().left))
        : 0;
      const x = "clientX" in anchor ? Math.max(0, Math.min(width, anchor.clientX - clientLeft - labelWidth))
        : playhead !== undefined && playhead >= 0 && playhead <= width ? playhead : width / 2;
      const rightmost = Math.max(0, timelineStartPadding + contentWidth(width, contentFrames, zoom / fps) - width);
      const anchorPosition = Math.max(0, left + x - timelineStartPadding);
      nextLeft = Math.max(0, Math.min(Math.floor(rightmost), left + anchorPosition * (zoom / previous.zoom - 1)));
    }
    if (zoom === previous.zoom && Math.abs(nextLeft - left) < 0.01) {
      if (interactive && interactingRef.current) markInteracting();
      return;
    }
    if (follow.current === "following") follow.current = "detached";
    if (interactive) markInteracting();
    // Predict exact rounded scrollLeft so useLayoutEffect avoids readback and extra React commits.
    const predictedLeft = Math.round(nextLeft);
    const next = { zoom, left: predictedLeft };
    requested.current = next;
    setState({
      request: next,
      viewport: { left: predictedLeft, top: knownTop.current, width, height },
    });
  }, [scroller, labelWidth, lastClipEnd, contentFrames, fps, markInteracting]);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (element === null) return;
    const measure = (measureClientLeft = false) => {
      const zoom = applied.current;
      if (zoom !== undefined && zoom === requested.current) observe(element, zoom, measureClientLeft);
    };
    const scroll = () => {
      const scrollLeft = element.scrollLeft;
      const scrollTop = element.scrollTop;
      if (scrollLeft === knownLeft.current && scrollTop === knownTop.current) return;
      noticeHorizontalScroll(element);
      // A scrollbar jump can pass all ruler marks or mounted tracks beyond the last viewport.
      if (Math.abs(scrollLeft - drawnLeft.current) > (knownWidth.current || element.clientWidth - labelWidth)
        || Math.abs(scrollTop - drawnTop.current) > (knownHeight.current || element.clientHeight)) flushSync(() => measure(false));
      else measure(false);
      if (applied.current !== undefined) scheduleSave(applied.current.zoom, knownLeft.current, knownTop.current);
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
    const observer = new ResizeObserver(() => measure(true));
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
  }, [scroller, labelWidth, changeZoom, observe, scheduleSave, noticeHorizontalScroll]);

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
    const x = timelineStartPadding + (seek?.frame ?? playheadClock.read()) * request.zoom / fps;
    const visible = x >= left && x < left + width;
    if (playing) {
      if (follow.current === "paused") {
        follow.current = visible ? "following" : "detached";
        return;
      }
      if (follow.current !== "following" || x < left + width - 1) return;
    } else if (visible) return;
    positionViewport(element, Math.max(0, x - width * .2));
    observe(element, request);
  }, [scroller, playheadClock, playing, reveal, request, fps, labelWidth, noticeHorizontalScroll, positionViewport, observe]);

  // Follow the live playback clock directly without React re-renders or per-frame synchronous layout reads.
  useEffect(() => {
    if (!playing) return;
    return playheadClock.subscribe(() => {
      if (follow.current !== "following") return;
      const element = scroller.current;
      if (element === null || requested.current !== request) return;
      const cachedWidth = knownWidth.current;
      const x = timelineStartPadding + playheadClock.read() * request.zoom / fps;
      if (cachedWidth > 0 && x < knownLeft.current + cachedWidth - 1) return;
      const width = element.clientWidth - labelWidth;
      if (width <= 0) return;
      knownWidth.current = width;
      noticeHorizontalScroll(element);
      if (follow.current !== "following") return;
      if (x < element.scrollLeft + width - 1) return;
      positionViewport(element, Math.max(0, x - width * .2));
      observe(element, request);
    });
  }, [playing, playheadClock, scroller, request, fps, labelWidth, noticeHorizontalScroll, positionViewport, observe]);

  const viewport = measuredViewport;
  useLayoutEffect(() => {
    drawnLeft.current = viewport.left;
    drawnTop.current = viewport.top;
  }, [viewport.left, viewport.top]);
  const { min, max } = limits(viewport.width, lastClipEnd, fps);
  return {
    viewport, zoom: request.zoom, minZoom: min, maxZoom: max, zoomPosition: positionOfZoom(request.zoom, min, max),
    interacting,
    contentWidth: contentWidth(viewport.width, contentFrames, request.zoom / fps),
    fit: () => changeZoom((_, _min, _max, width) => (width - timelineStartPadding - 40) / (lastClipEnd > 0 ? lastClipEnd / fps : 1), "start", false),
    changeZoomPosition: (position: number, frame: number) =>
      changeZoom((_, min, max) => zoomAtPosition(position, min, max), { frame }, true),
    stepZoom: (direction: -1 | 1, frame: number) =>
      changeZoom((zoom, min, max) => zoomAtPosition(positionOfZoom(zoom, min, max) + direction / zoomSteps, min, max), { frame }, false),
  };
}
