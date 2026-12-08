import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useStore } from "@xyflow/react";
import { motion, useIsPresent, useReducedMotion, type MotionStyle } from "motion/react";
import { outEase } from "./motion.js";

const panelVisibility = { visible: { opacity: 1 }, hidden: { opacity: 0 } };
type PanelPlacement = MotionStyle & { "--node-panel-origin": string };

const PANEL_GAP = 16;
const PANEL_TOP_GAP = 44;
const VIEWPORT_INSET = 12;
const RAIL_INSET = 72;
const SIDE_GAP = 20;
const SIDE_WIDTH = 280;
const SIDE_COMPOSER_GAP = 12;
const MIN_BESIDE_COMPOSER = 360;

type NodeRect = readonly [
  x: number, y: number, width: number, height: number,
  viewportWidth: number, viewportHeight: number, dragging: boolean,
];

function useNodeRect(nodeId: string): NodeRect {
  return useStore(state => {
    const node = state.nodeLookup.get(nodeId), [panX, panY, zoom] = state.transform;
    return [
      (node?.internals.positionAbsolute.x ?? 0) * zoom + panX,
      (node?.internals.positionAbsolute.y ?? 0) * zoom + panY,
      (node?.measured.width ?? node?.width ?? 0) * zoom,
      (node?.measured.height ?? node?.height ?? 0) * zoom,
      state.width, state.height, node?.dragging ?? false,
    ] as const;
  }, (before, after) => before.every((value, index) => value === after[index]));
}

/**
 * Shared placement solver so the bottom Composer (NodePanel) and the side History Strip (NodeSidePanel)
 * can remain open simultaneously beside the same node without overlapping.
 */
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

export function NodePanel({ nodeId, suspended, expanded, maxWidth = 680, sidePanelOpen = false, children }: {
  nodeId: string; suspended: boolean; expanded: boolean; maxWidth?: number; sidePanelOpen?: boolean; children: ReactNode;
}) {
  const present = useIsPresent();
  const reduced = useReducedMotion();
  const [concealing, setConcealing] = useState(false);
  const [morphing, setMorphing] = useState(false);
  const prevExpanded = useRef(expanded);
  useEffect(() => {
    if (prevExpanded.current === expanded) return;
    prevExpanded.current = expanded;
    setMorphing(true);
    const timer = window.setTimeout(() => setMorphing(false), 220);
    return () => window.clearTimeout(timer);
  }, [expanded]);
  const container = useStore(state => state.domNode?.querySelector(".react-flow__renderer"));
  const [x, y, width, height, viewportWidth, viewportHeight, dragging] = useNodeRect(nodeId);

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
  const parked = hidden || concealing;
  const interactive = present && !parked;
  const expandedWidth = Math.max(0, Math.min(920, viewportWidth - 2 * leftRail));
  const placement: PanelPlacement = expanded ? {
    left: (viewportWidth - expandedWidth) / 2, top: viewportHeight / 2, width: expandedWidth,
    maxHeight: Math.max(0, viewportHeight - 4 * VIEWPORT_INSET), translate: "0 -50%", "--node-panel-origin": "50% 50%",
  } : {
    left, top: anchor, width: panelWidth,
    maxHeight: Math.max(0, Math.min(440, placeBelow ? viewportHeight - anchor - VIEWPORT_INSET : anchor - VIEWPORT_INSET)),
    translate: placeBelow ? "0 0%" : "0 -100%",
    "--node-panel-origin": `${Math.max(0, Math.min(panelWidth, center - left))}px ${placeBelow ? "0%" : "100%"}`,
  };

  const lastPlacement = useRef<PanelPlacement>(undefined);
  useLayoutEffect(() => {
    if (hidden && lastPlacement.current) setConcealing(true);
  }, [hidden]);
  useLayoutEffect(() => {
    if (interactive) lastPlacement.current = placement;
  });
  if (!container) return null;
  return createPortal(<motion.div className={`graph-node-panel nodrag nopan nowheel${morphing ? " is-morphing" : ""}`} initial={false}
    animate={parked ? "hidden" : "visible"} variants={panelVisibility}
    transition={{ duration: reduced ? 0 : 0.14, ease: outEase }}
    onAnimationComplete={state => { if (state === "hidden") setConcealing(false); }}
    aria-hidden={!interactive} inert={!interactive}
    style={interactive ? placement : lastPlacement.current ?? placement}>
    {children}
  </motion.div>, container);
}

const SidePanelSideContext = createContext<"left" | "right">("right");
export function useSidePanelSide() { return useContext(SidePanelSideContext); }

/**
 * Independent side-anchored floating panel docked cleanly beside the node card (right by default,
 * auto-flipped left near viewport edge). Never shares or replaces the bottom Composer slot.
 */
export function NodeSidePanel({ nodeId, suspended, children }: {
  nodeId: string; suspended: boolean; children: ReactNode;
}) {
  const present = useIsPresent();
  const reduced = useReducedMotion();
  const [concealing, setConcealing] = useState(false);
  const container = useStore(state => state.domNode?.querySelector(".react-flow__renderer"));
  const [x, y, width, height, viewportWidth, viewportHeight, dragging] = useNodeRect(nodeId);

  const geom = solveSideGeometry(x, y, width, height, viewportWidth, viewportHeight);
  const inView = width > 0 && height > 0 && x + width > 0 && x < viewportWidth && y + height > 0 && y < viewportHeight;
  const hidden = suspended || dragging || !inView;
  const parked = hidden || concealing;
  const interactive = present && !parked;

  const placement: PanelPlacement = {
    left: geom.left,
    top: geom.top,
    width: geom.width,
    maxHeight: geom.maxHeight,
    "--node-panel-origin": geom.side === "right" ? "0% 0%" : "100% 0%",
  };

  const lastPlacement = useRef<PanelPlacement>(undefined);
  useLayoutEffect(() => {
    if (hidden && lastPlacement.current) setConcealing(true);
  }, [hidden]);
  useLayoutEffect(() => {
    if (interactive) lastPlacement.current = placement;
  });
  if (!container) return null;
  return createPortal(<motion.div className="graph-node-side-panel nodrag nopan nowheel" initial={false}
    animate={parked ? "hidden" : "visible"} variants={panelVisibility}
    transition={{ duration: reduced ? 0 : 0.14, ease: outEase }}
    onAnimationComplete={state => { if (state === "hidden") setConcealing(false); }}
    aria-hidden={!interactive} inert={!interactive}
    style={interactive ? placement : lastPlacement.current ?? placement}>
    <SidePanelSideContext.Provider value={geom.side}>{children}</SidePanelSideContext.Provider>
  </motion.div>, container);
}
