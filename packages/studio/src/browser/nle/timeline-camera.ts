import {
  defaultMaxZoom,
  emptyTimelineMinZoom,
  labelWidth,
  timelineEndPadding,
  timelineStartPadding,
} from "./timelineGeometry.js";

export const TIMELINE_ZOOM_STEPS = 31;
export const TIMELINE_WHEEL_DELTA_FOR_FULL_ZOOM = 691;

export type TimelineZoomAnchor =
  | { readonly frame: number }
  | { readonly clientX: number; readonly scrollerLeft: number }
  | "start";

export type TimelineCameraSnapshot = {
  readonly zoom: number;
  readonly minZoom: number;
  readonly maxZoom: number;
  readonly zoomPosition: number;
  readonly pixels: number;
  readonly scrollLeft: number;
  readonly maxScrollLeft: number;
  readonly scrollTop: number;
  readonly maxScrollTop: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly contentWidth: number;
  readonly contentHeight: number;
  readonly naturalContentWidth: number;
  readonly scrollWidth: number;
  readonly endFrame: number;
};

export function computeTimelineZoomLimits(width: number, lastClipEnd: number, fps: number): { readonly min: number; readonly max: number } {
  const min = lastClipEnd > 0
    ? Math.max(1, width - timelineStartPadding - timelineEndPadding) * fps / (4 * lastClipEnd)
    : emptyTimelineMinZoom;
  return { min, max: Math.max(defaultMaxZoom, 4 * min) };
}

export function positionOfTimelineZoom(zoom: number, min: number, max: number): number {
  if (max <= min) return 0;
  return Math.max(0, Math.min(1, Math.log(zoom / min) / Math.log(max / min)));
}

export function timelineZoomAtPosition(position: number, min: number, max: number): number {
  if (position <= 0) return min;
  if (position >= 1) return max;
  return min * (max / min) ** position;
}

export function naturalTimelineContentWidth(frames: number, pixelsPerFrame: number): number {
  return Math.ceil(frames * pixelsPerFrame + timelineEndPadding);
}

export function timelineContentWidth(width: number, frames: number, pixelsPerFrame: number): number {
  return Math.max(width - timelineStartPadding, naturalTimelineContentWidth(frames, pixelsPerFrame));
}

/**
 * Single-owner 2D virtual camera for the NLE Timeline (zoom + horizontal scrollLeft + vertical scrollTop).
 * Decouples both horizontal and vertical scrolling completely from native DOM scroll offsets
 * so wheel zoom, horizontal/vertical/diagonal trackpad panning, and scrollbar drags run with
 * ZERO React re-renders and ZERO Blink native-scroll reflows.
 */
export class TimelineCamera {
  #zoom: number;
  #scrollLeft: number;
  #scrollTop: number;
  #viewportWidth: number;
  #viewportHeight: number;
  #contentHeight: number;
  #lastClipEnd: number;
  #fps: number;
  #snapshot: TimelineCameraSnapshot | undefined;
  readonly #listeners = new Set<() => void>();
  readonly #zoomListeners = new Set<() => void>();
  readonly #userHorizontalListeners = new Set<() => void>();

  constructor(initial: {
    readonly zoom: number;
    readonly scrollLeft: number;
    readonly scrollTop?: number;
    readonly viewportWidth?: number;
    readonly viewportHeight?: number;
    readonly contentHeight?: number;
    readonly lastClipEnd?: number;
    readonly fps?: number;
  }) {
    this.#zoom = Number.isFinite(initial.zoom) && initial.zoom > 0 ? initial.zoom : 60;
    this.#scrollLeft = Number.isFinite(initial.scrollLeft) ? Math.max(0, initial.scrollLeft) : 0;
    this.#scrollTop = initial.scrollTop !== undefined && Number.isFinite(initial.scrollTop)
      ? Math.max(0, initial.scrollTop) : 0;
    this.#viewportWidth = Math.max(0, initial.viewportWidth ?? 900);
    this.#viewportHeight = Math.max(0, initial.viewportHeight ?? 0);
    this.#contentHeight = Math.max(0, initial.contentHeight ?? 0);
    this.#lastClipEnd = Math.max(0, initial.lastClipEnd ?? 0);
    this.#fps = initial.fps !== undefined && initial.fps > 0 ? initial.fps : 30;
  }

  getZoom(): number {
    return this.#zoom;
  }

  getPixels(): number {
    return this.#zoom / this.#fps;
  }

  getScrollLeft(): number {
    return this.#scrollLeft;
  }

  getMaxScrollLeft(): number {
    return this.getSnapshot().maxScrollLeft;
  }

  getScrollTop(): number {
    return this.#scrollTop;
  }

  getMaxScrollTop(): number {
    return this.getSnapshot().maxScrollTop;
  }

  getViewportWidth(): number {
    return this.#viewportWidth;
  }

  getViewportHeight(): number {
    return this.#viewportHeight;
  }

  getContentHeight(): number {
    return this.#contentHeight;
  }

  getSnapshot(): TimelineCameraSnapshot {
    if (this.#snapshot !== undefined) return this.#snapshot;
    const width = this.#viewportWidth;
    const height = this.#viewportHeight;
    const { min, max } = computeTimelineZoomLimits(width, this.#lastClipEnd, this.#fps);
    const contentFrames = this.#lastClipEnd + Math.ceil(this.#fps * 15);
    const pixels = this.#zoom / this.#fps;
    const naturalW = naturalTimelineContentWidth(contentFrames, pixels);
    const contentW = Math.max(width - timelineStartPadding, naturalW);
    const maxScrollLeft = Math.max(0, timelineStartPadding + contentW - width);
    const scrollLeft = Math.max(0, Math.min(maxScrollLeft, this.#scrollLeft));
    const contentH = Math.max(height, this.#contentHeight);
    const maxScrollTop = Math.max(0, contentH - height);
    const scrollTop = Math.max(0, Math.min(maxScrollTop, this.#scrollTop));
    const endFrame = pixels > 0 ? Math.floor((contentW - timelineEndPadding) / pixels) : 0;
    this.#snapshot = {
      zoom: this.#zoom,
      minZoom: min,
      maxZoom: max,
      zoomPosition: positionOfTimelineZoom(this.#zoom, min, max),
      pixels,
      scrollLeft,
      maxScrollLeft,
      scrollTop,
      maxScrollTop,
      viewportWidth: width,
      viewportHeight: height,
      contentWidth: contentW,
      contentHeight: contentH,
      naturalContentWidth: naturalW,
      scrollWidth: labelWidth + timelineStartPadding + contentW,
      endFrame,
    };
    return this.#snapshot;
  }

  configure(next: {
    readonly lastClipEnd?: number;
    readonly fps?: number;
    readonly viewportWidth?: number;
    readonly viewportHeight?: number;
    readonly contentHeight?: number;
  }): boolean {
    const nextLastClipEnd = next.lastClipEnd !== undefined ? Math.max(0, next.lastClipEnd) : this.#lastClipEnd;
    const nextFps = next.fps !== undefined && next.fps > 0 ? next.fps : this.#fps;
    const nextWidth = next.viewportWidth !== undefined ? Math.max(0, next.viewportWidth) : this.#viewportWidth;
    const nextHeight = next.viewportHeight !== undefined ? Math.max(0, next.viewportHeight) : this.#viewportHeight;
    const nextContentHeight = next.contentHeight !== undefined ? Math.max(0, next.contentHeight) : this.#contentHeight;
    if (
      nextLastClipEnd === this.#lastClipEnd
      && nextFps === this.#fps
      && nextWidth === this.#viewportWidth
      && nextHeight === this.#viewportHeight
      && nextContentHeight === this.#contentHeight
    ) {
      return false;
    }

    this.#lastClipEnd = nextLastClipEnd;
    this.#fps = nextFps;
    this.#viewportWidth = nextWidth;
    this.#viewportHeight = nextHeight;
    this.#contentHeight = nextContentHeight;

    const prevZoom = this.#zoom;
    const { min, max } = computeTimelineZoomLimits(nextWidth, nextLastClipEnd, nextFps);
    const clampedZoom = Math.max(min, Math.min(max, this.#zoom));
    if (clampedZoom !== this.#zoom) {
      this.#scrollLeft = Math.max(
        0,
        this.#scrollLeft + Math.max(0, this.#scrollLeft - timelineStartPadding) * (clampedZoom / this.#zoom - 1),
      );
      this.#zoom = clampedZoom;
    }
    this.#clampScrollLeft();
    this.#clampScrollTop();
    this.#invalidateAndNotify(this.#zoom !== prevZoom, false);
    return true;
  }

  reset(next: { readonly zoom: number; readonly scrollLeft: number; readonly scrollTop?: number }): void {
    const { min, max } = computeTimelineZoomLimits(this.#viewportWidth, this.#lastClipEnd, this.#fps);
    const prevZoom = this.#zoom;
    const rawZoom = Number.isFinite(next.zoom) && next.zoom > 0 ? next.zoom : 60;
    this.#zoom = Math.max(min, Math.min(max, rawZoom));
    this.#scrollLeft = Number.isFinite(next.scrollLeft) ? Math.max(0, next.scrollLeft) : 0;
    if (next.scrollTop !== undefined) {
      this.#scrollTop = Number.isFinite(next.scrollTop) ? Math.max(0, next.scrollTop) : 0;
    }
    this.#clampScrollLeft();
    this.#clampScrollTop();
    this.#invalidateAndNotify(this.#zoom !== prevZoom, false);
  }

  zoomAt(
    computeNextZoom: (zoom: number, min: number, max: number, width: number) => number,
    anchor: TimelineZoomAnchor,
  ): boolean {
    const width = this.#viewportWidth;
    if (width <= 0) return false;
    const { min, max } = computeTimelineZoomLimits(width, this.#lastClipEnd, this.#fps);
    const prevZoom = this.#zoom;
    const prevLeft = this.#scrollLeft;
    const nextZoom = Math.max(min, Math.min(max, computeNextZoom(prevZoom, min, max, width)));

    const contentFrames = this.#lastClipEnd + Math.ceil(this.#fps * 15);
    const rightmost = Math.max(
      0,
      timelineStartPadding + timelineContentWidth(width, contentFrames, nextZoom / this.#fps) - width,
    );

    let nextLeft = 0;
    if (anchor !== "start") {
      const playhead = "frame" in anchor
        ? timelineStartPadding + anchor.frame * prevZoom / this.#fps - prevLeft
        : undefined;
      const x = "clientX" in anchor
        ? Math.max(0, Math.min(width, anchor.clientX - anchor.scrollerLeft - labelWidth))
        : playhead !== undefined && playhead >= 0 && playhead <= width
          ? playhead
          : width / 2;
      const anchorPosition = Math.max(0, prevLeft + x - timelineStartPadding);
      nextLeft = Math.max(0, Math.min(rightmost, prevLeft + anchorPosition * (nextZoom / prevZoom - 1)));
    }

    if (nextZoom === prevZoom && Math.abs(nextLeft - prevLeft) < 0.01) {
      return false;
    }

    this.#zoom = nextZoom;
    this.#scrollLeft = nextLeft;
    this.#invalidateAndNotify(nextZoom !== prevZoom, true);
    return true;
  }

  zoomByWheelDelta(delta: number, clientX: number, scrollerLeft: number): boolean {
    return this.zoomAt(
      (zoom, min, max) => timelineZoomAtPosition(
        positionOfTimelineZoom(zoom, min, max) - delta / TIMELINE_WHEEL_DELTA_FOR_FULL_ZOOM,
        min,
        max,
      ),
      { clientX, scrollerLeft },
    );
  }

  stepZoom(direction: -1 | 1, playheadFrame: number): boolean {
    return this.zoomAt(
      (zoom, min, max) => timelineZoomAtPosition(
        positionOfTimelineZoom(zoom, min, max) + direction / TIMELINE_ZOOM_STEPS,
        min,
        max,
      ),
      { frame: playheadFrame },
    );
  }

  setZoomPosition(position: number, playheadFrame: number): boolean {
    return this.zoomAt(
      (_, min, max) => timelineZoomAtPosition(position, min, max),
      { frame: playheadFrame },
    );
  }

  fit(): boolean {
    return this.zoomAt(
      (_, _min, _max, width) => (width - timelineStartPadding - 40) / (this.#lastClipEnd > 0 ? this.#lastClipEnd / this.#fps : 1),
      "start",
    );
  }

  panBy(dx: number, userInitiated = true): number {
    if (!Number.isFinite(dx) || dx === 0) return 0;
    return this.setScrollLeft(this.#scrollLeft + dx, userInitiated);
  }

  panByY(dy: number, userInitiated = true): number {
    if (!Number.isFinite(dy) || dy === 0) return 0;
    return this.setScrollTop(this.#scrollTop + dy, userInitiated);
  }

  /**
   * Atomically pans both X and Y axes with a single listener notification, avoiding double
   * canvas repaints during diagonal trackpad gestures.
   */
  panByXY(dx: number, dy: number, userInitiated = true): { readonly dx: number; readonly dy: number } {
    const snap = this.getSnapshot();
    let actualDx = 0;
    let actualDy = 0;
    if (Number.isFinite(dx) && dx !== 0) {
      const clampedX = Math.max(0, Math.min(snap.maxScrollLeft, this.#scrollLeft + dx));
      const diffX = clampedX - this.#scrollLeft;
      if (Math.abs(diffX) >= 1e-4) {
        this.#scrollLeft = clampedX;
        actualDx = diffX;
      }
    }
    if (Number.isFinite(dy) && dy !== 0) {
      const clampedY = Math.max(0, Math.min(snap.maxScrollTop, this.#scrollTop + dy));
      const diffY = clampedY - this.#scrollTop;
      if (Math.abs(diffY) >= 1e-4) {
        this.#scrollTop = clampedY;
        actualDy = diffY;
      }
    }
    if (actualDx !== 0 || actualDy !== 0) {
      this.#invalidateAndNotify(false, userInitiated && actualDx !== 0);
    }
    return { dx: actualDx, dy: actualDy };
  }

  setScrollLeft(nextLeft: number, userInitiated = false): number {
    const maxScrollLeft = this.getMaxScrollLeft();
    const clamped = Number.isFinite(nextLeft) ? Math.max(0, Math.min(maxScrollLeft, nextLeft)) : 0;
    const actualDx = clamped - this.#scrollLeft;
    if (Math.abs(actualDx) < 1e-4) return 0;
    this.#scrollLeft = clamped;
    this.#invalidateAndNotify(false, userInitiated);
    return actualDx;
  }

  setScrollTop(nextTop: number, _userInitiated = false): number {
    const maxScrollTop = this.getMaxScrollTop();
    const clamped = Number.isFinite(nextTop) ? Math.max(0, Math.min(maxScrollTop, nextTop)) : 0;
    const actualDy = clamped - this.#scrollTop;
    if (Math.abs(actualDy) < 1e-4) return 0;
    this.#scrollTop = clamped;
    this.#invalidateAndNotify(false, false);
    return actualDy;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  subscribeZoom(listener: () => void): () => void {
    this.#zoomListeners.add(listener);
    return () => {
      this.#zoomListeners.delete(listener);
    };
  }

  subscribeUserHorizontalChange(listener: () => void): () => void {
    this.#userHorizontalListeners.add(listener);
    return () => {
      this.#userHorizontalListeners.delete(listener);
    };
  }

  #clampScrollLeft(): void {
    const contentFrames = this.#lastClipEnd + Math.ceil(this.#fps * 15);
    const contentW = timelineContentWidth(this.#viewportWidth, contentFrames, this.#zoom / this.#fps);
    const maxScrollLeft = Math.max(0, timelineStartPadding + contentW - this.#viewportWidth);
    if (this.#scrollLeft > maxScrollLeft) this.#scrollLeft = maxScrollLeft;
    if (this.#scrollLeft < 0) this.#scrollLeft = 0;
  }

  #clampScrollTop(): void {
    if (this.#contentHeight <= 0) return;
    const maxScrollTop = Math.max(0, Math.max(this.#viewportHeight, this.#contentHeight) - this.#viewportHeight);
    if (this.#scrollTop > maxScrollTop) this.#scrollTop = maxScrollTop;
    if (this.#scrollTop < 0) this.#scrollTop = 0;
  }

  #invalidateAndNotify(zoomChanged: boolean, userHorizontalChanged: boolean): void {
    this.#snapshot = undefined;
    if (userHorizontalChanged) {
      for (const listener of this.#userHorizontalListeners) listener();
    }
    if (zoomChanged) {
      for (const listener of this.#zoomListeners) listener();
    }
    for (const listener of this.#listeners) listener();
  }
}

const scrollerCameras = new WeakMap<HTMLElement, TimelineCamera>();

/**
 * Registers a timeline scroller element with its single-owner `TimelineCamera` and installs a
 * passive native scroll-zero guard so browser focus-scrolling (e.g. Tab onto a track button)
 * can never drift native DOM `scrollTop` / `scrollLeft` away from `0`.
 */
export function registerTimelineCamera(scroller: HTMLElement, camera: TimelineCamera): () => void {
  scrollerCameras.set(scroller, camera);
  if (scroller.scrollTop !== 0) scroller.scrollTop = 0;
  if (scroller.scrollLeft !== 0) scroller.scrollLeft = 0;
  const zeroNativeScroll = () => {
    if (scroller.scrollTop !== 0) scroller.scrollTop = 0;
    if (scroller.scrollLeft !== 0) scroller.scrollLeft = 0;
  };
  const hasEvents = typeof scroller.addEventListener === "function";
  if (hasEvents) scroller.addEventListener("scroll", zeroNativeScroll, { passive: true });
  return () => {
    if (hasEvents) scroller.removeEventListener("scroll", zeroNativeScroll);
    if (scrollerCameras.get(scroller) === camera) scrollerCameras.delete(scroller);
  };
}

export function readTimelineCamera(scroller: HTMLElement | null | undefined): TimelineCamera | undefined {
  return scroller ? scrollerCameras.get(scroller) : undefined;
}

export function readHorizontalScrollLeft(element: HTMLElement): number {
  const camera = scrollerCameras.get(element);
  return camera !== undefined ? camera.getScrollLeft() : element.scrollLeft;
}

export function readHorizontalMaxScrollLeft(element: HTMLElement): number {
  const camera = scrollerCameras.get(element);
  return camera !== undefined ? camera.getMaxScrollLeft() : Math.max(0, element.scrollWidth - element.clientWidth);
}

export function writeHorizontalScrollLeft(element: HTMLElement, nextLeft: number, userInitiated = false): number {
  const camera = scrollerCameras.get(element);
  if (camera !== undefined) {
    return camera.setScrollLeft(nextLeft, userInitiated);
  }
  const before = element.scrollLeft;
  element.scrollLeft = nextLeft;
  return element.scrollLeft - before;
}

export function readVerticalScrollTop(element: HTMLElement): number {
  const camera = scrollerCameras.get(element);
  return camera !== undefined ? camera.getScrollTop() : element.scrollTop;
}

export function readVerticalMaxScrollTop(element: HTMLElement): number {
  const camera = scrollerCameras.get(element);
  return camera !== undefined ? camera.getMaxScrollTop() : Math.max(0, element.scrollHeight - element.clientHeight);
}

export function writeVerticalScrollTop(element: HTMLElement, nextTop: number, userInitiated = false): number {
  const camera = scrollerCameras.get(element);
  if (camera !== undefined) {
    return camera.setScrollTop(nextTop, userInitiated);
  }
  const before = element.scrollTop;
  element.scrollTop = nextTop;
  return element.scrollTop - before;
}

/**
 * Subscribes to viewport scroll updates on either a `TimelineCamera`-managed element or a
 * native-scrolling container (such as the Media Bin).
 */
export function subscribeScrollContainer(element: HTMLElement, listener: () => void): () => void {
  const camera = scrollerCameras.get(element);
  if (camera !== undefined) {
    return camera.subscribe(listener);
  }
  element.addEventListener("scroll", listener, { passive: true });
  return () => element.removeEventListener("scroll", listener);
}

const minScrollbarThumbExtentPx = 28;
export const scrollbarTrackPaddingPx = 2;
export const horizontalScrollbarTrackPaddingPx = scrollbarTrackPaddingPx;

export interface ScrollbarGeometry {
  readonly visible: boolean;
  readonly thumbSize: number;
  readonly thumbOffset: number;
  readonly maxTrackTravel: number;
  readonly maxScroll: number;
}

export interface HorizontalScrollbarGeometry {
  readonly visible: boolean;
  readonly thumbW: number;
  readonly thumbX: number;
  readonly maxTrackTravel: number;
  readonly maxScroll: number;
}

/**
 * Unified 1D scrollbar geometry shared by both horizontal and vertical virtual scrollbars.
 * Falls back to `viewportExtent` if `trackExtent` is 0 (e.g. initial mount before paint)
 * so scrollbars can never deadlock in a hidden state.
 */
export function computeScrollbarGeometry(
  scrollOffset: number,
  contentExtent: number,
  viewportExtent: number,
  trackExtent: number,
): ScrollbarGeometry {
  const track = trackExtent > 0 ? trackExtent : viewportExtent;
  const maxScroll = Math.max(0, contentExtent - viewportExtent);
  if (track <= 0 || maxScroll <= 0.5 || contentExtent <= viewportExtent) {
    return { visible: false, thumbSize: 0, thumbOffset: 0, maxTrackTravel: 0, maxScroll: 0 };
  }
  const usable = Math.max(1, track - scrollbarTrackPaddingPx * 2);
  const thumbSize = Math.min(usable, Math.max(minScrollbarThumbExtentPx, (viewportExtent / contentExtent) * usable));
  const maxTrackTravel = Math.max(1, usable - thumbSize);
  const thumbOffset = scrollbarTrackPaddingPx + Math.max(0, Math.min(1, scrollOffset / maxScroll)) * maxTrackTravel;
  return { visible: true, thumbSize, thumbOffset, maxTrackTravel, maxScroll };
}

/** Backwards-compatible horizontal adapter over `computeScrollbarGeometry`. */
export function computeHorizontalScrollbarGeometry(
  snap: Pick<TimelineCameraSnapshot, "viewportWidth" | "contentWidth" | "scrollLeft" | "maxScrollLeft">,
  measuredTrackWidth: number,
): HorizontalScrollbarGeometry {
  const g = computeScrollbarGeometry(
    snap.scrollLeft,
    timelineStartPadding + snap.contentWidth,
    snap.viewportWidth,
    measuredTrackWidth,
  );
  return {
    visible: g.visible,
    thumbW: g.thumbSize,
    thumbX: g.thumbOffset,
    maxTrackTravel: g.maxTrackTravel,
    maxScroll: g.maxScroll,
  };
}
