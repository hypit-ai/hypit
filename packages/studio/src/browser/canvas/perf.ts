const BASE_DOT_GAP = 22;
const MIN_SCREEN_DOT_GAP = 12;
const DOT_RADIUS_DEFAULT = 0.65;
const DOT_RADIUS_FAR = 0.55;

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
