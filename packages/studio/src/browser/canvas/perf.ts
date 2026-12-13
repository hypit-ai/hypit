import type { CanvasNode, CanvasSelection } from "@hypit/canvas";
import type { History } from "./session.js";
import type { SnapGuide } from "./snapping.js";
import type { Catalog } from "./wiring.js";

export type CardData = {
  node: CanvasNode;
  catalog: Catalog;
  accepts: boolean;
  supplies: boolean;
  run?: History["runs"][number] | undefined;
  runsCount: number;
  backgroundRunning: boolean;
  files: readonly History["files"][number][];
  selection?: CanvasSelection | undefined;
  specHint?: string | undefined;
  mediaSpec?: string | undefined;
  audioCaption?: string | undefined;
  mediaMissing?: { readonly name: string; readonly reason?: string } | undefined;
  awaiting: boolean;
  singleSelected: boolean;
  historyOpen: boolean;
  fresh?: boolean;
  renaming: boolean;
  revision: string;
  busy: boolean;
  canReplaceMedia: boolean;
  canRetry: boolean;
  canCancelRun: boolean;
  lazyPreview: boolean;
  idealAspect: number;
};

/**
 * Viewport virtualization threshold.
 * ReactFlow's `onlyRenderVisibleElements` unmounts off-screen nodes with 0px overscan,
 * so enabling it on typical boards (<=250 nodes) causes batch remount + image decode flashes
 * during zoom-out. Only engage virtualization on very large boards where DOM count dominates.
 */
export const CANVAS_VIRTUALIZATION_THRESHOLD = 250;

export function createRevealedPreviewSet(maxEntries = 2000): {
  has(key: string): boolean;
  mark(key: string): void;
  clear(): void;
  readonly size: number;
} {
  const seen = new Set<string>();
  return {
    has(key) {
      return key.length > 0 && seen.has(key);
    },
    mark(key) {
      if (!key.length || seen.has(key)) return;
      if (seen.size >= maxEntries) {
        const oldest = seen.values().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
      seen.add(key);
    },
    clear() {
      seen.clear();
    },
    get size() {
      return seen.size;
    },
  };
}

export function sameCardData(a: CardData | undefined, b: CardData): boolean {
  if (a === undefined) return false;
  return a.node === b.node
    && a.catalog === b.catalog
    && a.accepts === b.accepts
    && a.supplies === b.supplies
    && a.run === b.run
    && a.runsCount === b.runsCount
    && a.backgroundRunning === b.backgroundRunning
    && a.files === b.files
    && a.selection === b.selection
    && a.specHint === b.specHint
    && a.mediaSpec === b.mediaSpec
    && a.audioCaption === b.audioCaption
    && a.mediaMissing?.name === b.mediaMissing?.name
    && a.mediaMissing?.reason === b.mediaMissing?.reason
    && a.awaiting === b.awaiting
    && a.singleSelected === b.singleSelected
    && a.historyOpen === b.historyOpen
    && a.fresh === b.fresh
    && a.renaming === b.renaming
    && a.revision === b.revision
    && a.busy === b.busy
    && a.canReplaceMedia === b.canReplaceMedia
    && a.canRetry === b.canRetry
    && a.canCancelRun === b.canCancelRun
    && a.lazyPreview === b.lazyPreview
    && a.idealAspect === b.idealAspect;
}

export type SnapGuidesStore = {
  get(): readonly SnapGuide[];
  set(next: readonly SnapGuide[]): void;
  subscribe(listener: () => void): () => void;
};

function sameGuides(a: readonly SnapGuide[], b: readonly SnapGuide[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!, right = b[i]!;
    if (left.axis !== right.axis || left.coordinate !== right.coordinate || left.start !== right.start || left.end !== right.end) {
      return false;
    }
  }
  return true;
}

/** External store so drag snap-guide updates re-render only SnapGuides, never the parent Canvas board. */
export function createSnapGuidesStore(): SnapGuidesStore {
  let guides: readonly SnapGuide[] = [];
  const listeners = new Set<() => void>();
  return {
    get: () => guides,
    set(next) {
      if (sameGuides(guides, next)) return;
      guides = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

const BASE_DOT_GAP = 22;
const MIN_SCREEN_DOT_GAP = 12;
const DOT_RADIUS_DEFAULT = 0.65;
const DOT_RADIUS_FAR = 0.55;

/**
 * Perceptually calibrated dyadic 2-octave LOD step for the infinite dot grid.
 * Converges visible screen spacing into [12px, 24px) across all zoom levels (8%–800%),
 * holds uniform 100% opacity around default zoom (22px), uses a gamma-compensated smoothstep
 * to fade minor dots before each power-of-two handoff, and gently softens radius & opacity
 * in far bird's-eye views (< 35%).
 */
export function dotGridStep(zoom: number): {
  readonly minorScreen: number;
  readonly majorScreen: number;
  readonly minorOpacity: number;
  readonly overallOpacity: number;
  readonly radius: number;
} {
  const safeZoom = Math.max(1e-4, zoom);
  const logOctave = Math.log2(MIN_SCREEN_DOT_GAP / (BASE_DOT_GAP * safeZoom));
  const octave = Math.ceil(logOctave);
  const minorWorld = BASE_DOT_GAP * (2 ** octave);
  const minorScreen = minorWorld * safeZoom;
  const majorScreen = minorScreen * 2;
  const u = octave - logOctave;
  const ramp = Math.max(0, Math.min(1, u / 0.75));
  const smooth = ramp * ramp * (3 - 2 * ramp);
  const minorOpacity = smooth ** 1.3;
  const far = Math.max(0, Math.min(1, (safeZoom - 0.08) / (0.35 - 0.08)));
  const overallOpacity = 0.55 + 0.45 * far;
  const radius = DOT_RADIUS_FAR + (DOT_RADIUS_DEFAULT - DOT_RADIUS_FAR) * far;
  return { minorScreen, majorScreen, minorOpacity, overallOpacity, radius };
}
