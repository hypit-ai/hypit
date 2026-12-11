import type { NleTimelineSceneItem, NleTimelineSceneTrack } from "@hypit/nle/surface";
import { rowSize, rulerHeight, timelineOrigin } from "./timelineGeometry.js";

const MIN_CLIP_VISUAL_PX = 8;
const CLIP_VERTICAL_INSET_PX = 3;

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
 * viewport queries and marquee hit-testing run in O(log N + K) time regardless of timeline length.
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
 * Pure O(log N + K) interval range query returning items intersecting [viewLeftPx, viewRightPx).
 */
export function queryTrackItemsInRange(
  indexed: IndexedTrackItems,
  viewLeftPx: number,
  viewRightPx: number,
  pixels: number,
): readonly NleTimelineSceneItem[] {
  const { items, maxEndFrames } = indexed;
  if (items.length === 0 || viewRightPx <= viewLeftPx) return EMPTY_ITEMS;
  const safePixels = Math.max(1e-6, pixels);
  const hi = lowerBoundStartPx(items, safePixels, Math.max(0, viewRightPx));
  const lo = Math.min(hi, lowerBoundMaxEndPx(maxEndFrames, safePixels, MIN_CLIP_VISUAL_PX, Math.max(0, viewLeftPx)));
  if (lo >= hi) return EMPTY_ITEMS;
  const result: NleTimelineSceneItem[] = [];
  for (let i = lo; i < hi; i += 1) {
    const item = items[i]!;
    const leftPx = item.startFrame * safePixels;
    const rightPx = leftPx + Math.max(MIN_CLIP_VISUAL_PX, item.durationFrames * safePixels);
    if (rightPx > viewLeftPx && leftPx < viewRightPx) result.push(item);
  }
  return result.length === 0 ? EMPTY_ITEMS : result;
}

/**
 * Pure geometric marquee hit-testing across all tracks and clips.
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
