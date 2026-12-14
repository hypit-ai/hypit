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

/** Maximum `majorScreen` tile period (< 48px since `minorScreen < 24px`). */
export const CANVAS_DOT_GRID_OVERSCAN_PX = 48;

/** Debounce window after the last zoom frame before syncing root `--canvas-counter-scale` for idle connector hitboxes. */
export const CANVAS_COUNTER_SCALE_SETTLE_MS = 140;

/** Active card elements that visibly read `--canvas-counter-scale` during live zoom gestures. */
export const ACTIVE_COUNTER_SCALE_SELECTOR =
  ".graph-object.selected, .graph-object[data-connection-receiving], .react-flow__node:hover > .graph-object";

/**
 * Compute GPU `translate3d` offset in `[-majorScreen, 0)` so a fixed `(0, 0)` pattern tile
 * of period `majorScreen` aligns to the exact world-origin lattice `(panX, panY) mod majorScreen`.
 */
export function dotGridPanOffset(panX: number, panY: number, majorScreen: number): {
  readonly tx: number;
  readonly ty: number;
} {
  const mod = (value: number, period: number) => ((value % period) + period) % period;
  const q = majorScreen / 4;
  return {
    tx: mod(panX - q, majorScreen) - majorScreen,
    ty: mod(panY - q, majorScreen) - majorScreen,
  };
}

const PANEL_GAP = 16;
const PANEL_TOP_GAP = 44;
const VIEWPORT_INSET = 12;
const RAIL_INSET = 72;
const SIDE_GAP = 20;
const SIDE_WIDTH = 280;
const SIDE_COMPOSER_GAP = 12;
const MIN_BESIDE_COMPOSER = 360;

export type NodeRect = readonly [
  x: number, y: number, width: number, height: number,
  viewportWidth: number, viewportHeight: number, dragging: boolean,
];

function solveSideGeometry(x: number, y: number, width: number, height: number, viewportWidth: number, viewportHeight: number) {
  const leftRail = Math.min(RAIL_INSET, viewportWidth * 0.18);
  const rightSpace = viewportWidth - (x + width) - SIDE_GAP - VIEWPORT_INSET;
  const leftSpace = x - SIDE_GAP - leftRail;
  const rightLeft = x + width + SIDE_GAP;
  const leftRight = x - SIDE_GAP;
  const composerWidthIfRight = rightLeft - SIDE_COMPOSER_GAP - leftRail;
  const composerWidthIfLeft = viewportWidth - VIEWPORT_INSET - (leftRight + SIDE_COMPOSER_GAP);

  let side: "right" | "left";
  if (rightSpace >= SIDE_WIDTH && composerWidthIfRight >= MIN_BESIDE_COMPOSER) side = "right";
  else if (leftSpace >= SIDE_WIDTH && composerWidthIfLeft >= MIN_BESIDE_COMPOSER) side = "left";
  else side = rightSpace >= leftSpace ? "right" : "left";

  const clampedWidth = Math.min(SIDE_WIDTH, Math.max(200, viewportWidth - leftRail - VIEWPORT_INSET));
  const rawLeft = side === "right" ? x + width + SIDE_GAP : x - SIDE_GAP - clampedWidth;
  const left = Math.min(Math.max(rawLeft, leftRail), viewportWidth - clampedWidth - VIEWPORT_INSET);
  const minHeight = Math.min(220, Math.max(120, viewportHeight - 2 * VIEWPORT_INSET));
  const top = Math.max(VIEWPORT_INSET, Math.min(y, viewportHeight - VIEWPORT_INSET - minHeight));
  const maxHeight = Math.max(minHeight, Math.min(560, viewportHeight - top - VIEWPORT_INSET));
  const composerSpace = side === "right"
    ? left - SIDE_COMPOSER_GAP - leftRail
    : viewportWidth - VIEWPORT_INSET - (left + clampedWidth + SIDE_COMPOSER_GAP);

  return { side, left, top, width: clampedWidth, maxHeight, composerFitsBeside: composerSpace >= MIN_BESIDE_COMPOSER };
}

export type SolvedNodePanelLayout = {
  readonly hidden: boolean;
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly maxHeight: number;
  readonly translate: string;
  readonly origin: string;
};

/** Pure placement solver for the anchored bottom Composer (`NodePanel`). */
export function solveNodePanelLayout(
  rect: NodeRect,
  options: { readonly suspended: boolean; readonly expanded: boolean; readonly maxWidth: number; readonly sidePanelOpen: boolean },
): SolvedNodePanelLayout {
  const [x, y, width, height, viewportWidth, viewportHeight, dragging] = rect;
  const { suspended, expanded, maxWidth, sidePanelOpen } = options;
  const leftRail = Math.min(RAIL_INSET, viewportWidth * 0.18);
  let minLeft = leftRail;
  let maxRight = viewportWidth - VIEWPORT_INSET;
  if (sidePanelOpen && !expanded) {
    const sideGeom = solveSideGeometry(x, y, width, height, viewportWidth, viewportHeight);
    if (sideGeom.composerFitsBeside) {
      if (sideGeom.side === "right") maxRight = Math.min(maxRight, sideGeom.left - SIDE_COMPOSER_GAP);
      else minLeft = Math.max(minLeft, sideGeom.left + sideGeom.width + SIDE_COMPOSER_GAP);
    }
  }

  const panelWidth = Math.max(0, Math.min(maxWidth, maxRight - minLeft));
  const below = viewportHeight - y - height - PANEL_GAP - VIEWPORT_INSET;
  const above = y - PANEL_TOP_GAP - VIEWPORT_INSET;
  const placeBelow = below >= 280 || below >= above;
  const preferredHeight = Math.min(280, Math.max(0, viewportHeight - 2 * VIEWPORT_INSET));
  const anchor = placeBelow
    ? Math.max(VIEWPORT_INSET, Math.min(y + height + PANEL_GAP, viewportHeight - VIEWPORT_INSET - preferredHeight))
    : Math.min(viewportHeight - VIEWPORT_INSET, Math.max(y - PANEL_TOP_GAP, VIEWPORT_INSET + preferredHeight));
  const center = x + width / 2;
  const left = Math.min(Math.max(center - panelWidth / 2, minLeft), Math.max(minLeft, maxRight - panelWidth));
  const inView = width > 0 && height > 0 && x + width > 0 && x < viewportWidth && y + height > 0 && y < viewportHeight;
  const hidden = suspended || dragging || (!expanded && !inView);
  const expandedWidth = Math.max(0, Math.min(920, viewportWidth - 2 * leftRail));

  if (expanded) {
    return {
      hidden,
      left: (viewportWidth - expandedWidth) / 2,
      top: viewportHeight / 2,
      width: expandedWidth,
      maxHeight: Math.max(0, viewportHeight - 4 * VIEWPORT_INSET),
      translate: "0 -50%",
      origin: "50% 50%",
    };
  }
  return {
    hidden,
    left,
    top: anchor,
    width: panelWidth,
    maxHeight: Math.max(0, Math.min(440, placeBelow ? viewportHeight - anchor - VIEWPORT_INSET : anchor - VIEWPORT_INSET)),
    translate: placeBelow ? "0 0%" : "0 -100%",
    origin: `${Math.max(0, Math.min(panelWidth, center - left))}px ${placeBelow ? "0%" : "100%"}`,
  };
}

export type SolvedSidePanelLayout = {
  readonly hidden: boolean;
  readonly side: "left" | "right";
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly maxHeight: number;
  readonly origin: string;
};

/** Pure placement solver for the side-anchored Node History Strip (`NodeSidePanel`). */
export function solveSidePanelLayout(
  rect: NodeRect,
  options: { readonly suspended: boolean },
): SolvedSidePanelLayout {
  const [x, y, width, height, viewportWidth, viewportHeight, dragging] = rect;
  const geom = solveSideGeometry(x, y, width, height, viewportWidth, viewportHeight);
  const inView = width > 0 && height > 0 && x + width > 0 && x < viewportWidth && y + height > 0 && y < viewportHeight;
  const hidden = options.suspended || dragging || !inView;
  return {
    hidden,
    side: geom.side,
    left: geom.left,
    top: geom.top,
    width: geom.width,
    maxHeight: geom.maxHeight,
    origin: geom.side === "right" ? "0% 0%" : "100% 0%",
  };
}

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
