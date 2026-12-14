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
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly contentWidth: number;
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
 * Single-owner horizontal virtual camera for the NLE Timeline (zoom + horizontal scrollLeft).
 * Decouples horizontal zoom and panning completely from DOM scrollWidth / element.scrollLeft
 * so continuous wheel zoom and trackpad horizontal panning run with ZERO React re-renders
 * and ZERO Blink synchronous reflows, while preserving native vertical scrolling for track rows.
 */
export class TimelineCamera {
  #zoom: number;
  #scrollLeft: number;
  #viewportWidth: number;
  #viewportHeight: number;
  #lastClipEnd: number;
  #fps: number;
  #snapshot: TimelineCameraSnapshot | undefined;
  readonly #listeners = new Set<() => void>();
  readonly #zoomListeners = new Set<() => void>();
  readonly #userScrollListeners = new Set<() => void>();

  constructor(initial: {
    readonly zoom: number;
    readonly scrollLeft: number;
    readonly viewportWidth?: number;
    readonly viewportHeight?: number;
    readonly lastClipEnd?: number;
    readonly fps?: number;
  }) {
    this.#zoom = Number.isFinite(initial.zoom) && initial.zoom > 0 ? initial.zoom : 60;
    this.#scrollLeft = Number.isFinite(initial.scrollLeft) ? Math.max(0, initial.scrollLeft) : 0;
    this.#viewportWidth = Math.max(0, initial.viewportWidth ?? 900);
    this.#viewportHeight = Math.max(0, initial.viewportHeight ?? 0);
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

  getViewportWidth(): number {
    return this.#viewportWidth;
  }

  getViewportHeight(): number {
    return this.#viewportHeight;
  }

  getSnapshot(): TimelineCameraSnapshot {
    if (this.#snapshot !== undefined) return this.#snapshot;
    const width = this.#viewportWidth;
    const { min, max } = computeTimelineZoomLimits(width, this.#lastClipEnd, this.#fps);
    const contentFrames = this.#lastClipEnd + Math.ceil(this.#fps * 15);
    const pixels = this.#zoom / this.#fps;
    const naturalW = naturalTimelineContentWidth(contentFrames, pixels);
    const contentW = Math.max(width - timelineStartPadding, naturalW);
    const maxScrollLeft = Math.max(0, timelineStartPadding + contentW - width);
    const scrollLeft = Math.max(0, Math.min(maxScrollLeft, this.#scrollLeft));
    const endFrame = pixels > 0 ? Math.floor((contentW - timelineEndPadding) / pixels) : 0;
    this.#snapshot = {
      zoom: this.#zoom,
      minZoom: min,
      maxZoom: max,
      zoomPosition: positionOfTimelineZoom(this.#zoom, min, max),
      pixels,
      scrollLeft,
      maxScrollLeft,
      viewportWidth: width,
      viewportHeight: this.#viewportHeight,
      contentWidth: contentW,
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
  }): boolean {
    const nextLastClipEnd = next.lastClipEnd !== undefined ? Math.max(0, next.lastClipEnd) : this.#lastClipEnd;
    const nextFps = next.fps !== undefined && next.fps > 0 ? next.fps : this.#fps;
    const nextWidth = next.viewportWidth !== undefined ? Math.max(0, next.viewportWidth) : this.#viewportWidth;
    const nextHeight = next.viewportHeight !== undefined ? Math.max(0, next.viewportHeight) : this.#viewportHeight;
    if (
      nextLastClipEnd === this.#lastClipEnd
      && nextFps === this.#fps
      && nextWidth === this.#viewportWidth
      && nextHeight === this.#viewportHeight
    ) {
      return false;
    }

    this.#lastClipEnd = nextLastClipEnd;
    this.#fps = nextFps;
    this.#viewportWidth = nextWidth;
    this.#viewportHeight = nextHeight;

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
    this.#invalidateAndNotify(this.#zoom !== prevZoom, false);
    return true;
  }

  reset(next: { readonly zoom: number; readonly scrollLeft: number }): void {
    const { min, max } = computeTimelineZoomLimits(this.#viewportWidth, this.#lastClipEnd, this.#fps);
    const prevZoom = this.#zoom;
    const rawZoom = Number.isFinite(next.zoom) && next.zoom > 0 ? next.zoom : 60;
    this.#zoom = Math.max(min, Math.min(max, rawZoom));
    this.#scrollLeft = Number.isFinite(next.scrollLeft) ? Math.max(0, next.scrollLeft) : 0;
    this.#clampScrollLeft();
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

  setScrollLeft(nextLeft: number, userInitiated = false): number {
    const maxScrollLeft = this.getMaxScrollLeft();
    const clamped = Number.isFinite(nextLeft) ? Math.max(0, Math.min(maxScrollLeft, nextLeft)) : 0;
    const actualDx = clamped - this.#scrollLeft;
    if (Math.abs(actualDx) < 1e-4) return 0;
    this.#scrollLeft = clamped;
    this.#invalidateAndNotify(false, userInitiated);
    return actualDx;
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
    this.#userScrollListeners.add(listener);
    return () => {
      this.#userScrollListeners.delete(listener);
    };
  }

  #clampScrollLeft(): void {
    const contentFrames = this.#lastClipEnd + Math.ceil(this.#fps * 15);
    const contentW = timelineContentWidth(this.#viewportWidth, contentFrames, this.#zoom / this.#fps);
    const maxScrollLeft = Math.max(0, timelineStartPadding + contentW - this.#viewportWidth);
    if (this.#scrollLeft > maxScrollLeft) this.#scrollLeft = maxScrollLeft;
    if (this.#scrollLeft < 0) this.#scrollLeft = 0;
  }

  #invalidateAndNotify(zoomChanged: boolean, userInitiated: boolean): void {
    this.#snapshot = undefined;
    if (userInitiated) {
      for (const listener of this.#userScrollListeners) listener();
    }
    if (zoomChanged) {
      for (const listener of this.#zoomListeners) listener();
    }
    for (const listener of this.#listeners) listener();
  }
}

const scrollerCameras = new WeakMap<HTMLElement, TimelineCamera>();

export function registerTimelineCamera(scroller: HTMLElement, camera: TimelineCamera): () => void {
  scrollerCameras.set(scroller, camera);
  return () => {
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

const minHorizontalScrollbarThumbWidthPx = 28;
export const horizontalScrollbarTrackPaddingPx = 2;

export interface HorizontalScrollbarGeometry {
  readonly visible: boolean;
  readonly thumbW: number;
  readonly thumbX: number;
  readonly maxTrackTravel: number;
  readonly maxScroll: number;
}

/**
 * Computes thumb width and horizontal translation for the virtual timeline scrollbar.
 * Falls back to `snap.viewportWidth` if `measuredTrackWidth` is 0 (e.g. initial mount before paint)
 * so the scrollbar can never deadlock in a hidden state.
 */
export function computeHorizontalScrollbarGeometry(
  snap: Pick<TimelineCameraSnapshot, "viewportWidth" | "contentWidth" | "scrollLeft" | "maxScrollLeft">,
  measuredTrackWidth: number,
): HorizontalScrollbarGeometry {
  const trackW = measuredTrackWidth > 0 ? measuredTrackWidth : snap.viewportWidth;
  const totalScrollable = timelineStartPadding + snap.contentWidth;
  const maxScroll = snap.maxScrollLeft;
  if (trackW <= 0 || maxScroll <= 0.5 || totalScrollable <= snap.viewportWidth) {
    return { visible: false, thumbW: 0, thumbX: 0, maxTrackTravel: 0, maxScroll: 0 };
  }
  const usableW = Math.max(1, trackW - horizontalScrollbarTrackPaddingPx * 2);
  const thumbW = Math.min(usableW, Math.max(minHorizontalScrollbarThumbWidthPx, (snap.viewportWidth / totalScrollable) * usableW));
  const maxTrackTravel = Math.max(1, usableW - thumbW);
  const thumbX = horizontalScrollbarTrackPaddingPx + Math.max(0, Math.min(1, snap.scrollLeft / maxScroll)) * maxTrackTravel;
  return { visible: true, thumbW, thumbX, maxTrackTravel, maxScroll };
}
