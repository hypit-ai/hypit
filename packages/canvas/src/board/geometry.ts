/**
 * Pure DOM-free spatial geometry, viewport projection, Bézier edge math, dyadic dot-grid LOD,
 * and floating panel layout solvers for the Hypit Canvas board engine.
 */

export type XYPosition = { readonly x: number; readonly y: number };
export type CanvasViewport = { readonly x: number; readonly y: number; readonly zoom: number };

export type WorldRect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

export type CanvasCardBox = {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly dragging?: boolean;
};

export type CanvasViewportMoveOptions = {
  readonly duration?: number;
  readonly ease?: (t: number) => number;
  readonly interpolate?: "smooth" | "linear";
};

export const minZoom = 0.08;
export const maxZoom = 8;
export const zoomStep = 1.2;

export const clampZoom = (zoom: number): number => Math.min(maxZoom, Math.max(minZoom, zoom));

/** The soft curve: x = 1.6t³ - 1.8t² + 1.2t solved for t, then y = smoothstep(t). Equals cubic-bezier(.4,0,.2,1). */
export function softEase(progress: number): number {
  if (progress <= 0) return 0;
  if (progress >= 1) return 1;
  let t = progress;
  for (let index = 0; index < 4; index += 1) {
    t -= (((1.6 * t - 1.8) * t + 1.2) * t - progress) / ((4.8 * t - 3.6) * t + 1.2);
  }
  return t * t * (3 - 2 * t);
}

export function outCubic(progress: number): number {
  if (progress <= 0) return 0;
  if (progress >= 1) return 1;
  return 1 - (1 - progress) ** 3;
}

export function screenToWorld(viewport: CanvasViewport, localX: number, localY: number): XYPosition {
  return {
    x: (localX - viewport.x) / viewport.zoom,
    y: (localY - viewport.y) / viewport.zoom,
  };
}

export function worldToScreen(viewport: CanvasViewport, worldX: number, worldY: number): XYPosition {
  return {
    x: worldX * viewport.zoom + viewport.x,
    y: worldY * viewport.zoom + viewport.y,
  };
}

export function worldRectToScreen(viewport: CanvasViewport, rect: WorldRect): WorldRect {
  return {
    x: rect.x * viewport.zoom + viewport.x,
    y: rect.y * viewport.zoom + viewport.y,
    width: rect.width * viewport.zoom,
    height: rect.height * viewport.zoom,
  };
}

export function rectsOverlap(a: WorldRect, b: WorldRect): boolean {
  return a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y;
}

export function normalizeWorldRect(a: XYPosition, b: XYPosition): WorldRect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) };
}

export function unionRect(a: WorldRect, b: WorldRect): WorldRect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  };
}

/** The content insets narrow together when the canvas is too slim to keep 100px on both sides and 100px of content. */
export function safeArea(width: number, height: number, bottomReserve = 0): WorldRect {
  const available = width;
  const content = Math.min(100, available);
  const spare = Math.max(0, available - content);
  const scale = Math.min(1, spare / 200);
  const left = 100 * scale;
  const right = 100 * scale;
  const top = 80;
  const maxExtra = Math.max(0, height - top - 80 - 180);
  const bottom = 80 + Math.min(Math.max(0, bottomReserve), maxExtra);
  return { x: left, y: top, width: Math.max(1, width - left - right), height: Math.max(1, height - top - bottom) };
}

function screenBox(rect: WorldRect, viewport: CanvasViewport) {
  return {
    left: rect.x * viewport.zoom + viewport.x,
    right: (rect.x + rect.width) * viewport.zoom + viewport.x,
    top: rect.y * viewport.zoom + viewport.y,
    bottom: (rect.y + rect.height) * viewport.zoom + viewport.y,
  };
}

const fitZoom = (area: WorldRect, target: WorldRect, limit = Infinity) =>
  clampZoom(Math.min(area.width / target.width, area.height / target.height, limit));

const sameViewport = (a: CanvasViewport, b: CanvasViewport) =>
  Math.abs(a.x - b.x) <= 0.5 && Math.abs(a.y - b.y) <= 0.5 && Math.abs(a.zoom - b.zoom) <= 1e-6;

function insideArea(target: WorldRect, area: WorldRect, viewport: CanvasViewport): boolean {
  const box = screenBox(target, viewport);
  return box.left >= area.x - 0.5
    && box.right <= area.x + area.width + 0.5
    && box.top >= area.y - 0.5
    && box.bottom <= area.y + area.height + 0.5;
}

function centreTarget(target: WorldRect, area: WorldRect, zoom: number): CanvasViewport {
  return {
    x: area.x + area.width / 2 - (target.x + target.width / 2) * zoom,
    y: area.y + area.height / 2 - (target.y + target.height / 2) * zoom,
    zoom,
  };
}

function nudgeIntoArea(target: WorldRect, area: WorldRect, viewport: CanvasViewport, zoom: number): CanvasViewport {
  const box = screenBox(target, { ...viewport, zoom });
  let { x, y } = viewport;
  if (box.left < area.x) x += area.x - box.left;
  if (box.right > area.x + area.width) x -= box.right - (area.x + area.width);
  if (box.top < area.y) y += area.y - box.top;
  if (box.bottom > area.y + area.height) y -= box.bottom - (area.y + area.height);
  return { x, y, zoom };
}

function nudgeOrCentre(target: WorldRect, area: WorldRect, viewport: CanvasViewport): CanvasViewport {
  const box = screenBox(target, viewport);
  const axis = (start: number, end: number, from: number, to: number) => {
    if (end - start > to - from) return from + (to - from) / 2 - (start + (end - start) / 2);
    return start < from ? from - start : end > to ? to - end : 0;
  };
  return {
    x: viewport.x + axis(box.left, box.right, area.x, area.x + area.width),
    y: viewport.y + axis(box.top, box.bottom, area.y, area.y + area.height),
    zoom: viewport.zoom,
  };
}

const viewportResult = (next: CanvasViewport, current: CanvasViewport): CanvasViewport | undefined =>
  sameViewport(next, current) ? undefined : next;

/** The canvas world rectangle currently visible inside `area`. */
export function visibleCanvas(viewport: CanvasViewport, area: WorldRect): WorldRect {
  return {
    x: (area.x - viewport.x) / viewport.zoom,
    y: (area.y - viewport.y) / viewport.zoom,
    width: area.width / viewport.zoom,
    height: area.height / viewport.zoom,
  };
}

/** New content: preserve user's zoom whenever possible; only gently pan if outside the safe area. */
export function incrementalFit(target: WorldRect, _origin: WorldRect, area: WorldRect, viewport: CanvasViewport): CanvasViewport | undefined {
  if (insideArea(target, area, viewport)) return undefined;
  const maxFitZoom = fitZoom(area, target, viewport.zoom);
  const zoom = Math.min(viewport.zoom, maxFitZoom);
  const next = zoom < viewport.zoom
    ? centreTarget(target, area, zoom)
    : nudgeOrCentre(target, area, viewport);
  return viewportResult(next, viewport);
}

/** Place the first node 100px above the centre when the safe area has room. */
export function firstContent(target: WorldRect, area: WorldRect, viewport: CanvasViewport): CanvasViewport | undefined {
  const inner: WorldRect = {
    x: area.x + area.width * 0.05,
    y: area.y + area.height * 0.05,
    width: area.width * 0.9,
    height: area.height * 0.9,
  };
  const zoom = Math.min(viewport.zoom, fitZoom(area, target));
  const placed = centreTarget(target, inner, zoom);
  return viewportResult(nudgeIntoArea(target, area, { ...placed, y: placed.y - 100 }, zoom), viewport);
}

/** Locating content: centre it at the current zoom, raised to at least 50% unless it needs less to fit. */
export function locateContent(target: WorldRect, area: WorldRect, viewport: CanvasViewport): CanvasViewport | undefined {
  const zoom = Math.min(clampZoom(Math.max(viewport.zoom, 0.5)), fitZoom(area, target));
  return viewportResult(centreTarget(target, area, zoom), viewport);
}

/** Zooms so that the world point under `point` (surface-local screen coordinates) stays stationary. */
export function zoomAround(viewport: CanvasViewport, point: XYPosition, zoom: number): CanvasViewport {
  const next = clampZoom(zoom);
  if (next === viewport.zoom) return viewport;
  const ratio = next / viewport.zoom;
  return {
    x: point.x - (point.x - viewport.x) * ratio,
    y: point.y - (point.y - viewport.y) * ratio,
    zoom: next,
  };
}

// ============================================================================
// Cubic Bézier Edge Geometry
// ============================================================================

export type BezierGeometry = {
  readonly cp1x: number;
  readonly cp1y: number;
  readonly cp2x: number;
  readonly cp2y: number;
  readonly labelX: number;
  readonly labelY: number;
  readonly bounds: WorldRect;
};

/**
 * Horizontal cubic Bézier control points for Right -> Left card wiring, with multi-lane fan-out
 * when multiple wires connect the same source and target cards.
 */
export function computeBezierGeometry(
  sourceX: number,
  sourceY: number,
  targetX: number,
  targetY: number,
  lane = 0,
  lanes = 1,
): BezierGeometry {
  const curvature = 0.25 + (lanes > 1 ? (lane - (lanes - 1) / 2) * 0.3 : 0);
  const dx = targetX - sourceX;
  const offset = dx >= 0 ? dx * curvature : curvature * 25 * Math.sqrt(-dx);
  const cp1x = sourceX + offset;
  const cp1y = sourceY;
  const cp2x = targetX - offset;
  const cp2y = targetY;

  const labelX = 0.125 * sourceX + 0.375 * cp1x + 0.375 * cp2x + 0.125 * targetX;
  const labelY = 0.125 * sourceY + 0.375 * cp1y + 0.375 * cp2y + 0.125 * targetY;

  const minX = Math.min(sourceX, cp1x, cp2x, targetX);
  const maxX = Math.max(sourceX, cp1x, cp2x, targetX);
  const minY = Math.min(sourceY, cp1y, cp2y, targetY);
  const maxY = Math.max(sourceY, cp1y, cp2y, targetY);

  return {
    cp1x,
    cp1y,
    cp2x,
    cp2y,
    labelX,
    labelY,
    bounds: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
  };
}

export function evalCubicBezier(
  sourceX: number,
  sourceY: number,
  cp1x: number,
  cp1y: number,
  cp2x: number,
  cp2y: number,
  targetX: number,
  targetY: number,
  t: number,
): XYPosition {
  const u = 1 - t;
  const u2 = u * u;
  const u3 = u2 * u;
  const t2 = t * t;
  const t3 = t2 * t;
  return {
    x: u3 * sourceX + 3 * u2 * t * cp1x + 3 * u * t2 * cp2x + t3 * targetX,
    y: u3 * sourceY + 3 * u2 * t * cp1y + 3 * u * t2 * cp2y + t3 * targetY,
  };
}

function pointToSegmentDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) {
    const ox = px - ax;
    const oy = py - ay;
    return ox * ox + oy * oy;
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const ox = px - (ax + t * dx);
  const oy = py - (ay + t * dy);
  return ox * ox + oy * oy;
}

export type BezierCurveEndpoints = {
  readonly sourceX: number;
  readonly sourceY: number;
  readonly cp1x: number;
  readonly cp1y: number;
  readonly cp2x: number;
  readonly cp2y: number;
  readonly targetX: number;
  readonly targetY: number;
};

/** Minimum Euclidean distance in world units from `(wx, wy)` to the cubic Bézier edge curve. */
export function distancePointToEdge(edge: BezierCurveEndpoints, wx: number, wy: number, samples = 24): number {
  let prevX = edge.sourceX;
  let prevY = edge.sourceY;
  let minDistSq = Infinity;
  for (let i = 1; i <= samples; i += 1) {
    const pt = evalCubicBezier(
      edge.sourceX, edge.sourceY,
      edge.cp1x, edge.cp1y,
      edge.cp2x, edge.cp2y,
      edge.targetX, edge.targetY,
      i / samples,
    );
    const dSq = pointToSegmentDistSq(wx, wy, prevX, prevY, pt.x, pt.y);
    if (dSq < minDistSq) minDistSq = dSq;
    prevX = pt.x;
    prevY = pt.y;
  }
  return Math.sqrt(minDistSq);
}

// ============================================================================
// Dyadic 2-Octave Infinite Dot Grid LOD
// ============================================================================

const BASE_DOT_GAP = 22;
const MIN_SCREEN_DOT_GAP = 12;
const DOT_RADIUS_DEFAULT = 0.65;
const DOT_RADIUS_FAR = 0.55;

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

// ============================================================================
// Anchored Floating Panel Placement Solvers (Composer & Side History Strip)
// ============================================================================

const PANEL_GAP = 16;
const PANEL_TOP_GAP = 44;
const VIEWPORT_INSET = 12;
const RAIL_INSET = 72;
const SIDE_GAP = 20;
const SIDE_WIDTH = 280;
const SIDE_COMPOSER_GAP = 12;
const MIN_BESIDE_COMPOSER = 360;

export type NodeRect = readonly [
  x: number,
  y: number,
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number,
  dragging: boolean,
];

function solveSideGeometry(x: number, y: number, width: number, _height: number, viewportWidth: number, viewportHeight: number) {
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

/** Pure placement solver for the anchored bottom Composer panel. */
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

/** Pure placement solver for the side-anchored Node History Strip. */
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
