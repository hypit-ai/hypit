import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { motion, useIsPresent, useReducedMotion } from "motion/react";
import { useCanvasCamera, type CanvasCameraStore } from "./canvas-camera.js";
import { outEase } from "./motion.js";
import { solveNodePanelLayout, solveSidePanelLayout, type NodeRect } from "./perf.js";

export { solveNodePanelLayout, solveSidePanelLayout, type NodeRect };

const panelVisibility = { visible: { opacity: 1 }, hidden: { opacity: 0 } };

function readNodeRect(camera: CanvasCameraStore, nodeId: string): NodeRect {
  const box = camera.getCardBox(nodeId);
  const { x: panX, y: panY, zoom } = camera.getViewport();
  const { width: viewW, height: viewH } = camera.getSurfaceSize();
  return [
    (box?.x ?? 0) * zoom + panX,
    (box?.y ?? 0) * zoom + panY,
    (box?.width ?? 0) * zoom,
    (box?.height ?? 0) * zoom,
    viewW,
    viewH,
    box?.dragging ?? false,
  ] as const;
}

function sameNodeRect(before: NodeRect | undefined, after: NodeRect): boolean {
  if (before === undefined) return false;
  for (let i = 0; i < after.length; i += 1) {
    if (before[i] !== after[i]) return false;
  }
  return true;
}

type AppliedPanelStyle = {
  transform: string;
  width: string;
  maxHeight: string;
  translate: string;
  origin: string;
};

function applyPanelStyle(
  element: HTMLElement,
  prev: AppliedPanelStyle,
  next: { readonly left: number; readonly top: number; readonly width: number; readonly maxHeight: number; readonly translate?: string; readonly origin: string },
) {
  const transform = `translate3d(${next.left}px, ${next.top}px, 0)`;
  const width = `${next.width}px`;
  const maxHeight = `${next.maxHeight}px`;
  const translate = next.translate ?? "";
  if (prev.transform !== transform) { prev.transform = transform; element.style.transform = transform; }
  if (prev.width !== width) { prev.width = width; element.style.width = width; }
  if (prev.maxHeight !== maxHeight) { prev.maxHeight = maxHeight; element.style.maxHeight = maxHeight; }
  if (prev.translate !== translate) {
    prev.translate = translate;
    if (translate) element.style.translate = translate;
    else element.style.removeProperty("translate");
  }
  if (prev.origin !== next.origin) {
    prev.origin = next.origin;
    const child = element.firstElementChild as HTMLElement | null;
    if (child) child.style.transformOrigin = next.origin;
  }
}

function useSurfaceHost(camera: CanvasCameraStore): HTMLElement | null {
  return useSyncExternalStore(
    listener => camera.subscribe(listener),
    () => camera.getSurfaceHost(),
    () => null,
  );
}

export function NodePanel({ nodeId, suspended, expanded, maxWidth = 680, sidePanelOpen = false, children }: {
  nodeId: string; suspended: boolean; expanded: boolean; maxWidth?: number; sidePanelOpen?: boolean; children: ReactNode;
}) {
  const present = useIsPresent();
  const reduced = useReducedMotion();
  const camera = useCanvasCamera();
  const container = useSurfaceHost(camera);
  const panelRef = useRef<HTMLDivElement>(null);
  const [concealing, setConcealing] = useState(false);
  const [morphing, setMorphing] = useState(false);
  const [hidden, setHidden] = useState(() =>
    solveNodePanelLayout(readNodeRect(camera, nodeId), { suspended, expanded, maxWidth, sidePanelOpen }).hidden,
  );
  const positionedRef = useRef(false);
  const lastPanelElRef = useRef<HTMLDivElement | null>(null);
  const appliedRef = useRef<AppliedPanelStyle>({ transform: "", width: "", maxHeight: "", translate: "", origin: "" });

  const prevExpanded = useRef(expanded);
  useEffect(() => {
    if (prevExpanded.current === expanded) return;
    prevExpanded.current = expanded;
    setMorphing(true);
    const timer = window.setTimeout(() => setMorphing(false), 220);
    return () => window.clearTimeout(timer);
  }, [expanded]);

  const parked = hidden || concealing;
  const interactive = present && !parked;
  const stateRef = useRef({ present, concealing, suspended, expanded, maxWidth, sidePanelOpen });
  stateRef.current = { present, concealing, suspended, expanded, maxWidth, sidePanelOpen };

  useLayoutEffect(() => {
    if (hidden && positionedRef.current) setConcealing(true);
  }, [hidden]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    if (lastPanelElRef.current !== panel) {
      lastPanelElRef.current = panel;
      positionedRef.current = false;
      appliedRef.current = { transform: "", width: "", maxHeight: "", translate: "", origin: "" };
    }
    let lastRect: NodeRect | undefined;
    const sync = (force: boolean) => {
      const rect = readNodeRect(camera, nodeId);
      if (!force && sameNodeRect(lastRect, rect)) return;
      lastRect = rect;
      const opts = stateRef.current;
      const layout = solveNodePanelLayout(rect, opts);
      setHidden(prev => prev === layout.hidden ? prev : layout.hidden);
      const canMove = opts.present && !layout.hidden && !opts.concealing;
      if (canMove || !positionedRef.current) {
        applyPanelStyle(panel, appliedRef.current, layout);
        positionedRef.current = true;
      }
    };
    sync(true);
    return camera.subscribe(() => sync(false));
  }, [camera, nodeId, container, suspended, expanded, maxWidth, sidePanelOpen, present, concealing]);

  if (!container) return null;
  return createPortal(<motion.div ref={panelRef} className={`graph-node-panel nowheel${morphing ? " is-morphing" : ""}`} initial={false}
    animate={parked ? "hidden" : "visible"} variants={panelVisibility}
    transition={{ duration: reduced ? 0 : 0.14, ease: outEase }}
    onAnimationComplete={state => { if (state === "hidden") setConcealing(false); }}
    onPointerDown={event => event.stopPropagation()}
    aria-hidden={!interactive} inert={!interactive}>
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
  const camera = useCanvasCamera();
  const container = useSurfaceHost(camera);
  const panelRef = useRef<HTMLDivElement>(null);
  const [concealing, setConcealing] = useState(false);
  const [view, setView] = useState<{ readonly hidden: boolean; readonly side: "left" | "right" }>(() => {
    const initial = solveSidePanelLayout(readNodeRect(camera, nodeId), { suspended });
    return { hidden: initial.hidden, side: initial.side };
  });
  const positionedRef = useRef(false);
  const lastPanelElRef = useRef<HTMLDivElement | null>(null);
  const appliedRef = useRef<AppliedPanelStyle>({ transform: "", width: "", maxHeight: "", translate: "", origin: "" });

  const parked = view.hidden || concealing;
  const interactive = present && !parked;
  const stateRef = useRef({ present, concealing, suspended });
  stateRef.current = { present, concealing, suspended };

  useLayoutEffect(() => {
    if (view.hidden && positionedRef.current) setConcealing(true);
  }, [view.hidden]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    if (lastPanelElRef.current !== panel) {
      lastPanelElRef.current = panel;
      positionedRef.current = false;
      appliedRef.current = { transform: "", width: "", maxHeight: "", translate: "", origin: "" };
    }
    let lastRect: NodeRect | undefined;
    const sync = (force: boolean) => {
      const rect = readNodeRect(camera, nodeId);
      if (!force && sameNodeRect(lastRect, rect)) return;
      lastRect = rect;
      const opts = stateRef.current;
      const layout = solveSidePanelLayout(rect, opts);
      setView(prev => prev.hidden === layout.hidden && prev.side === layout.side
        ? prev
        : { hidden: layout.hidden, side: layout.side });
      const canMove = opts.present && !layout.hidden && !opts.concealing;
      if (canMove || !positionedRef.current) {
        applyPanelStyle(panel, appliedRef.current, layout);
        positionedRef.current = true;
      }
    };
    sync(true);
    return camera.subscribe(() => sync(false));
  }, [camera, nodeId, container, suspended, present, concealing]);

  if (!container) return null;
  return createPortal(<motion.div ref={panelRef} className="graph-node-side-panel nowheel" initial={false}
    animate={parked ? "hidden" : "visible"} variants={panelVisibility}
    transition={{ duration: reduced ? 0 : 0.14, ease: outEase }}
    onAnimationComplete={state => { if (state === "hidden") setConcealing(false); }}
    onPointerDown={event => event.stopPropagation()}
    aria-hidden={!interactive} inert={!interactive}>
    <SidePanelSideContext.Provider value={view.side}>{children}</SidePanelSideContext.Provider>
  </motion.div>, container);
}
