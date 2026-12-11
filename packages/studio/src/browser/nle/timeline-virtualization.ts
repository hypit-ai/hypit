import type { NleTimelineSceneItem, NleTimelineSceneTrack } from "@hypit/nle/surface";
import { rowSize, rulerHeight, timelineOrigin } from "./timelineGeometry.js";

const MIN_CLIP_VISUAL_PX = 8;
const CLIP_VERTICAL_INSET_PX = 3;
const MIN_HORIZONTAL_OVERSCAN_PX = 480;
const MIN_VERTICAL_OVERSCAN_PX = 900;
const INTERACTIVE_HORIZONTAL_OVERSCAN_PX = 160;
const INTERACTIVE_VERTICAL_OVERSCAN_PX = 64;
const DEFAULT_FALLBACK_VIEWPORT_WIDTH = 900;
const DEFAULT_FALLBACK_VIEWPORT_HEIGHT = 600;

export type TimelineVirtualWindow = {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
};

export type TrackVerticalBand = {
  readonly trackId: string;
  readonly top: number;
  readonly bottom: number;
};

export type IndexedTrackItems = {
  readonly trackId: string;
  readonly items: readonly NleTimelineSceneItem[];
  readonly maxEndFrames: Float64Array;
};

export type TimelineRect = {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
};

/**
 * Compute the horizontal and vertical virtualization window (visible viewport + overscan buffer)
 * in timeline content coordinates.
 */
export function computeTimelineVirtualWindow(viewport: {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}, interacting = false): TimelineVirtualWindow {
  const effectiveWidth = viewport.width > 0 ? viewport.width : DEFAULT_FALLBACK_VIEWPORT_WIDTH;
  const effectiveHeight = viewport.height > 0 ? viewport.height : DEFAULT_FALLBACK_VIEWPORT_HEIGHT;
  const horizOverscan = interacting
    ? INTERACTIVE_HORIZONTAL_OVERSCAN_PX
    : Math.max(MIN_HORIZONTAL_OVERSCAN_PX, Math.round(effectiveWidth * 0.75));
  const vertOverscan = interacting
    ? INTERACTIVE_VERTICAL_OVERSCAN_PX
    : Math.max(MIN_VERTICAL_OVERSCAN_PX, Math.round(effectiveHeight * 0.5));
  return {
    left: Math.max(0, viewport.left - horizOverscan),
    right: viewport.left + effectiveWidth + horizOverscan,
    top: viewport.top + rulerHeight - vertOverscan,
    bottom: viewport.top + effectiveHeight + vertOverscan,
  };
}

/**
 * Compute exact vertical layout bands [top, bottom) for every track row in scroller coordinates.
 */
export function computeTimelineTrackBands(
  tracks: readonly NleTimelineSceneTrack[],
  trackPadding: number,
): {
  readonly list: readonly TrackVerticalBand[];
  readonly byId: ReadonlyMap<string, TrackVerticalBand>;
} {
  const list: TrackVerticalBand[] = [];
  const byId = new Map<string, TrackVerticalBand>();
  let y = rulerHeight + trackPadding;
  for (const track of tracks) {
    const bottom = y + rowSize(track);
    const band: TrackVerticalBand = { trackId: track.id, top: y, bottom };
    list.push(band);
    byId.set(track.id, band);
    y = bottom;
  }
  return { list, byId };
}

/**
 * Build a per-track sorted interval index with monotonic prefix-max end frames so horizontal
 * viewport queries run in O(log N + K) time regardless of timeline length.
 */
export function buildTrackItemIndices(
  tracks: readonly NleTimelineSceneTrack[],
): ReadonlyMap<string, IndexedTrackItems> {
  const result = new Map<string, IndexedTrackItems>();
  for (const track of tracks) {
    let sorted = true;
    for (let i = 1; i < track.items.length; i += 1) {
      if (track.items[i]!.startFrame < track.items[i - 1]!.startFrame) {
        sorted = false;
        break;
      }
    }
    const items = sorted
      ? track.items
      : [...track.items].sort((left, right) => left.startFrame - right.startFrame);
    const maxEndFrames = new Float64Array(items.length);
    let runningMax = 0;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const end = item.startFrame + item.durationFrames;
      if (end > runningMax) runningMax = end;
      maxEndFrames[i] = runningMax;
    }
    result.set(track.id, { trackId: track.id, items, maxEndFrames });
  }
  return result;
}

/** First index i where items[i].startFrame * pixels >= boundPx. */
function lowerBoundStartPx(items: readonly NleTimelineSceneItem[], pixels: number, boundPx: number): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (items[mid]!.startFrame * pixels < boundPx) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** First index i where maxEndFrames[i] * pixels + extraPx > boundPx. */
function lowerBoundMaxEndPx(maxEndFrames: Float64Array, pixels: number, extraPx: number, boundPx: number): number {
  let lo = 0;
  let hi = maxEndFrames.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (maxEndFrames[mid]! * pixels + extraPx <= boundPx) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const EMPTY_ITEMS: readonly NleTimelineSceneItem[] = [];

/**
 * Select the subset of items on a track that should be mounted in the DOM:
 *   - All items intersecting the horizontal + vertical virtualization window;
 *   - Plus every pinned item (selected, moving, pending-move, trimming, drop-targeted, or
 *     endpoint of an active transition) regardless of viewport scroll position.
 */
export function selectVirtualizedTrackItems(
  indexed: IndexedTrackItems,
  options: {
    readonly trackVerticallyVisible: boolean;
    readonly viewLeftPx: number;
    readonly viewRightPx: number;
    readonly pixels: number;
    readonly pinnedClipIds: ReadonlySet<string>;
    readonly shiftFrames?: number;
    readonly shiftedByMedia?: ReadonlySet<string>;
  },
): readonly NleTimelineSceneItem[] {
  const { items, maxEndFrames } = indexed;
  if (items.length === 0) return EMPTY_ITEMS;
  const {
    trackVerticallyVisible,
    viewLeftPx,
    viewRightPx,
    pixels,
    pinnedClipIds,
    shiftFrames = 0,
    shiftedByMedia,
  } = options;

  if (!trackVerticallyVisible) {
    if (pinnedClipIds.size === 0) return EMPTY_ITEMS;
    const pinned: NleTimelineSceneItem[] = [];
    for (const item of items) {
      if (pinnedClipIds.has(item.id)) pinned.push(item);
    }
    return pinned.length === 0 ? EMPTY_ITEMS : pinned;
  }

  const safePixels = Math.max(1e-6, pixels);
  const extraRightPx = MIN_CLIP_VISUAL_PX + Math.max(0, shiftFrames) * safePixels;
  const minLeftBoundPx = viewLeftPx;
  const maxStartBoundPx = viewRightPx + Math.max(0, -shiftFrames) * safePixels;
  const hi = lowerBoundStartPx(items, safePixels, maxStartBoundPx);
  const lo = Math.min(hi, lowerBoundMaxEndPx(maxEndFrames, safePixels, extraRightPx, minLeftBoundPx));

  const mounted: NleTimelineSceneItem[] = [];
  let mountedIds: Set<string> | undefined;

  for (let i = lo; i < hi; i += 1) {
    const item = items[i]!;
    const offset = shiftFrames !== 0 && shiftedByMedia?.has(item.id) ? shiftFrames : 0;
    const leftPx = (item.startFrame + offset) * safePixels;
    const rightPx = leftPx + Math.max(MIN_CLIP_VISUAL_PX, item.durationFrames * safePixels);
    if (rightPx > viewLeftPx && leftPx < viewRightPx) {
      mounted.push(item);
      if (pinnedClipIds.size > 0 && pinnedClipIds.has(item.id)) {
        mountedIds ??= new Set();
        mountedIds.add(item.id);
      }
    }
  }

  if (pinnedClipIds.size > 0) {
    for (const item of items) {
      if (pinnedClipIds.has(item.id) && !mountedIds?.has(item.id)) {
        mounted.push(item);
      }
    }
  }

  return mounted.length === 0 ? EMPTY_ITEMS : mounted;
}

/**
 * Filter transition overlay blocks on a track against the bidirectional viewport window,
 * keeping pinned (selected, drop-targeted, resizing, or endpoint-selected) transitions mounted.
 */
export function selectVirtualizedTransitions<T extends { readonly id: string; readonly start: number; readonly end: number }>(
  transitions: readonly T[],
  options: {
    readonly trackVerticallyVisible: boolean;
    readonly viewLeftPx: number;
    readonly viewRightPx: number;
    readonly pixels: number;
    readonly pinnedTransitionIds: ReadonlySet<string>;
  },
): readonly T[] {
  if (transitions.length === 0) return transitions;
  const { trackVerticallyVisible, viewLeftPx, viewRightPx, pixels, pinnedTransitionIds } = options;
  if (!trackVerticallyVisible) {
    if (pinnedTransitionIds.size === 0) return [];
    return transitions.filter(t => pinnedTransitionIds.has(t.id));
  }
  const safePixels = Math.max(1e-6, pixels);
  return transitions.filter(t => {
    if (pinnedTransitionIds.has(t.id)) return true;
    const leftPx = t.start * safePixels;
    const rightPx = Math.max(leftPx + 12, t.end * safePixels);
    return rightPx > viewLeftPx && leftPx < viewRightPx;
  });
}

/**
 * Pure geometric marquee hit-testing across all tracks and clips (including virtualized-out
 * off-screen clips during auto-scrolling marquee drags).
 */
export function findClipsInTimelineRect(
  tracks: readonly NleTimelineSceneTrack[],
  indexedTracks: ReadonlyMap<string, IndexedTrackItems>,
  trackBands: readonly TrackVerticalBand[],
  rect: TimelineRect,
  options: {
    readonly pixels: number;
    readonly resolveWindow?: (item: NleTimelineSceneItem) => { readonly start: number; readonly duration: number };
  },
): readonly string[] {
  const safePixels = Math.max(1e-6, options.pixels);
  const contentLeft = rect.left - timelineOrigin;
  const contentRight = rect.right - timelineOrigin;
  if (contentRight <= 0) return [];

  const hits: string[] = [];
  for (let t = 0; t < tracks.length; t += 1) {
    const band = trackBands[t];
    if (band === undefined) continue;
    const clipTop = band.top + CLIP_VERTICAL_INSET_PX;
    const clipBottom = band.bottom - CLIP_VERTICAL_INSET_PX;
    if (clipBottom <= rect.top || clipTop >= rect.bottom) continue;

    const track = tracks[t]!;
    const indexed = indexedTracks.get(track.id);
    if (indexed === undefined || indexed.items.length === 0) continue;

    const hi = lowerBoundStartPx(indexed.items, safePixels, Math.max(0, contentRight));
    const lo = Math.min(hi, lowerBoundMaxEndPx(indexed.maxEndFrames, safePixels, MIN_CLIP_VISUAL_PX, Math.max(0, contentLeft)));
    for (let i = lo; i < hi; i += 1) {
      const item = indexed.items[i]!;
      const win = options.resolveWindow === undefined
        ? { start: item.startFrame, duration: item.durationFrames }
        : options.resolveWindow(item);
      const itemLeft = win.start * safePixels;
      const itemRight = itemLeft + Math.max(MIN_CLIP_VISUAL_PX, win.duration * safePixels);
      if (itemLeft < contentRight && itemRight > contentLeft) {
        hits.push(item.id);
      }
    }
  }
  return hits;
}
