import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  ArrowLeftRight,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Clock3,
  Expand,
  History,
  LoaderCircle,
  MoreHorizontal,
  RotateCw,
  Square,
  Unlink,
} from "lucide-react";
import { usePreviewThemeRevision } from "../shared/preview-theme.js";
import {
  worldRectToScreen,
  worldToScreen,
  type CanvasCardBox,
  type CanvasCameraStore,
  type CanvasViewport,
  type XYPosition,
} from "./canvas-camera.js";
import {
  connectorAnchorWorld,
  cursorForCanvasHit,
  hitTestCanvas,
  normalizeWorldRect,
  type CanvasHitTarget,
} from "./canvas-hit-test.js";
import { CanvasImageCache } from "./canvas-image-cache.js";
import {
  finishCanvasPointerUp,
  resolveCanvasContextMenu,
  resolveCanvasDoubleClick,
  resolveCanvasPointerDown,
  resolveCanvasWheel,
  stepCanvasPointerMove,
  type CanvasEffect,
  type CanvasGesture,
  type CanvasInteractionContext,
  type CanvasPointerInput,
} from "./canvas-machine.js";
import {
  evaluateTerminalFeedback,
  isNearRestMotion,
  pointerMotion,
  restMotion,
  stepSurfaceMotion,
  type ActiveCardPerspective,
  type ReceivingFeedbackKind,
  type SurfaceMotion,
} from "./canvas-perspective.js";
import {
  CanvasRenderer,
  readCanvasTheme,
  type ArrivalPulse,
  type CanvasRenderLabels,
  type CanvasTheme,
  type ConnectorGlyphState,
  type LiveConnectionOverlay,
} from "./canvas-renderer.js";
import {
  computeBezierGeometry,
  type CanvasSceneCard,
  type CanvasSceneEdge,
  type CanvasSceneSnapshot,
  type ConnectorSide,
  type WorldRect,
} from "./canvas-scene.js";
import { useCanvasT } from "./i18n.js";
import logoMarkSvg from "./logo-mark.svg?raw";
import { CardAudio, CardVideo } from "./MediaPlayer.js";
import { toolbarMotion } from "./motion.js";
import { fieldLabel } from "./presentation.js";
import { commit } from "./session.js";
import { IconButton } from "./ui.js";

export type CanvasStageHandle = {
  triggerArrival(originWorld: XYPosition, scale?: number): void;
  triggerPerspectiveFeedback(nodeId: string, kind: ReceivingFeedbackKind): void;
  holdPerspective(nodeId: string): void;
  cancelGesture(): void;
};

export type CanvasStageProps = {
  readonly camera: CanvasCameraStore;
  readonly scene: CanvasSceneSnapshot;
  readonly picked: readonly string[];
  readonly revision: string;
  readonly busy: boolean;
  readonly hand: boolean;
  readonly pick: boolean;
  readonly snap: boolean;
  readonly adjusting: boolean;
  readonly connecting: boolean;
  readonly freshIds: ReadonlySet<string>;
  readonly renamingNode?: string | undefined;
  readonly pendingConnection?: {
    readonly from: XYPosition;
    readonly to: XYPosition;
    readonly side: ConnectorSide;
  } | undefined;
  readonly canConnectNodes: (anchor: { readonly id: string; readonly side: ConnectorSide }, targetId: string) => boolean;
  readonly onEffect: (effect: CanvasEffect) => void;
  readonly onAspectUrl: (url: string, aspect: number) => void;
  readonly onErrorUrl: (url: string) => void;
  readonly onAspectNode: (nodeId: string, aspect: number) => void;
  readonly onErrorNode: (nodeId: string, previewKey: string) => void;
  readonly onStopRename: (nodeId: string) => void;
  readonly onToggleHistory: (nodeId: string) => void;
  readonly onOpenLightbox: (nodeId: string) => void;
  readonly onOpenContextMenu: (nodeId: string, x: number, y: number) => void;
  readonly onReplaceMedia: (nodeId: string) => void;
  readonly onRetry: (nodeId: string) => void;
  readonly onCancelRun: (nodeId: string) => void;
  readonly onDisconnectEdge: (edgeId: string) => void;
  readonly onStepHistory: (nodeId: string, delta: number) => void;
};

type PerspectiveControllerState =
  | { readonly mode: "idle" }
  | {
      readonly mode: "tracking";
      readonly nodeId: string;
      readonly motion: SurfaceMotion;
      readonly target: SurfaceMotion;
      readonly receiving: boolean;
    }
  | {
      readonly mode: "settling";
      readonly nodeId: string;
      readonly motion: SurfaceMotion;
      readonly receiving: boolean;
    }
  | {
      readonly mode: "holding";
      readonly nodeId: string;
      readonly motion: SurfaceMotion;
      readonly receiving: boolean;
    }
  | {
      readonly mode: "feedback";
      readonly nodeId: string;
      readonly kind: ReceivingFeedbackKind;
      readonly from: SurfaceMotion;
      readonly startedAt: number;
    };

type ConnectorAnimState = {
  nodeId: string;
  side: ConnectorSide;
  dx: number;
  dy: number;
  targetDx: number;
  targetDy: number;
  hovered: boolean;
  lastTime: number;
};

const generatingAudioBars = [
  0.35, 0.62, 0.45, 0.82, 0.55, 0.90, 0.48, 0.72, 0.40, 0.85, 0.58, 0.42,
] as const;

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);

function applyGestureToScene(base: CanvasSceneSnapshot, gesture: CanvasGesture): CanvasSceneSnapshot {
  if (gesture.kind === "node-drag" && gesture.started) {
    const movedIds = gesture.currentPositions;
    const cards: CanvasSceneCard[] = base.cards.map(card => {
      const pos = movedIds.get(card.id);
      if (pos === undefined) return card;
      return { ...card, x: pos.x, y: pos.y, dragging: true };
    });
    const cardById = new Map<string, CanvasSceneCard>(cards.map(c => [c.id, c]));
    const edges: CanvasSceneEdge[] = base.edges.map(edge => {
      if (!movedIds.has(edge.sourceId) && !movedIds.has(edge.targetId)) return edge;
      const src = cardById.get(edge.sourceId);
      const dst = cardById.get(edge.targetId);
      if (!src || !dst) return edge;
      const sourceX = src.x + src.width;
      const sourceY = src.y + src.height / 2;
      const targetX = dst.x;
      const targetY = dst.y + dst.height / 2;
      const geom = computeBezierGeometry(sourceX, sourceY, targetX, targetY, edge.lane, edge.lanes);
      return { ...edge, sourceX, sourceY, targetX, targetY, ...geom };
    });
    return {
      cards,
      cardById,
      edges,
      edgeById: new Map(edges.map(e => [e.id, e])),
    };
  }

  if (gesture.kind === "node-resize" && gesture.started) {
    const targetId = gesture.nodeId;
    const cards: CanvasSceneCard[] = base.cards.map(card =>
      card.id === targetId
        ? { ...card, width: gesture.currentWidth, height: gesture.currentHeight, dragging: true }
        : card,
    );
    const cardById = new Map<string, CanvasSceneCard>(cards.map(c => [c.id, c]));
    const edges: CanvasSceneEdge[] = base.edges.map(edge => {
      if (edge.sourceId !== targetId && edge.targetId !== targetId) return edge;
      const src = cardById.get(edge.sourceId);
      const dst = cardById.get(edge.targetId);
      if (!src || !dst) return edge;
      const sourceX = src.x + src.width;
      const sourceY = src.y + src.height / 2;
      const targetX = dst.x;
      const targetY = dst.y + dst.height / 2;
      const geom = computeBezierGeometry(sourceX, sourceY, targetX, targetY, edge.lane, edge.lanes);
      return { ...edge, sourceX, sourceY, targetX, targetY, ...geom };
    });
    return {
      cards,
      cardById,
      edges,
      edgeById: new Map(edges.map(e => [e.id, e])),
    };
  }

  return base;
}

function toCardBoxes(scene: CanvasSceneSnapshot): CanvasCardBox[] {
  return scene.cards.map(card => ({
    id: card.id,
    x: card.x,
    y: card.y,
    width: card.width,
    height: card.height,
    dragging: card.dragging,
  }));
}

function needsInteractiveCardOverlay(card: CanvasSceneCard | undefined): boolean {
  if (!card) return false;
  if (card.visualState === "media" && card.preview && (card.isVideo || card.isAudio)) return true;
  if (card.active && card.canCancelRun && !card.awaiting) return true;
  if (card.problem) return true;
  return false;
}

function InlineRenameInput({
  card,
  revision,
  busy,
  onStopRename,
}: {
  readonly card: CanvasSceneCard;
  readonly revision: string;
  readonly busy: boolean;
  readonly onStopRename: (id: string) => void;
}) {
  const t = useCanvasT();
  const [draft, setDraft] = useState(card.title);
  const inputRef = useRef<HTMLInputElement>(null);
  const submitted = useRef(false);

  useEffect(() => {
    submitted.current = false;
    setDraft(card.title);
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [card.id, card.title]);

  const finish = (save: boolean) => {
    if (submitted.current) return;
    submitted.current = true;
    const trimmed = draft.trim();
    onStopRename(card.id);
    if (save && trimmed && trimmed !== card.title && !busy) {
      void commit([{ kind: "node.rename", node: card.id, name: trimmed }], revision).catch(() => {});
    }
  };

  return (
    <input
      ref={inputRef}
      className="graph-object-title-input nowheel"
      value={draft}
      aria-label={t("node.renameInputAria")}
      onPointerDown={event => event.stopPropagation()}
      onMouseDown={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}
      onDoubleClick={event => event.stopPropagation()}
      onChange={event => setDraft(event.currentTarget.value)}
      onBlur={() => finish(true)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        event.stopPropagation();
        if (event.key === "Enter") {
          event.preventDefault();
          finish(true);
        }
        if (event.key === "Escape") {
          event.preventDefault();
          finish(false);
        }
      }}
    />
  );
}

export const CanvasStage = forwardRef<CanvasStageHandle, CanvasStageProps>(function CanvasStage(props, ref) {
  const {
    camera,
    scene: baseScene,
    picked,
    revision,
    busy,
    hand,
    pick,
    snap,
    adjusting,
    connecting,
    freshIds,
    renamingNode,
    pendingConnection,
    canConnectNodes,
    onEffect,
    onAspectUrl,
    onErrorUrl,
    onAspectNode,
    onErrorNode,
    onStopRename,
    onToggleHistory,
    onOpenLightbox,
    onOpenContextMenu,
    onReplaceMedia,
    onRetry,
    onCancelRun,
    onDisconnectEdge,
    onStepHistory,
  } = props;

  const t = useCanvasT();
  const reduced = useReducedMotion();
  const themeRevision = usePreviewThemeRevision();

  const stageElRef = useRef<HTMLDivElement>(null);
  const canvasElRef = useRef<HTMLCanvasElement>(null);
  const toolbarAnchorRef = useRef<HTMLDivElement>(null);
  const toolbarElRef = useRef<HTMLDivElement>(null);
  const renameAnchorRef = useRef<HTMLDivElement>(null);
  const edgeAnchorRef = useRef<HTMLDivElement>(null);
  const cardOverlayElsRef = useRef<Map<string, HTMLDivElement>>(new Map());

  const rendererRef = useRef<CanvasRenderer | null>(null);
  if (rendererRef.current === null) rendererRef.current = new CanvasRenderer(logoMarkSvg);

  const themeRef = useRef<CanvasTheme | null>(null);
  const toolbarReservedWidthRef = useRef<number | undefined>(undefined);
  const dprRef = useRef<number>(typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 3) : 1);
  const sizeRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 });
  const rafRef = useRef<number>(0);
  const dirtyRef = useRef<boolean>(true);
  const wheelFrameRef = useRef<number>(0);
  const pendingWheelViewportRef = useRef<CanvasViewport | undefined>(undefined);
  const wheelCommitTimerRef = useRef<number>(0);

  const gestureRef = useRef<CanvasGesture>({ kind: "idle" });
  const activePointerIdRef = useRef<number | null>(null);
  const hoveredHitRef = useRef<CanvasHitTarget>({ kind: "pane" });
  const connectorAnimRef = useRef<ConnectorAnimState | undefined>(undefined);
  const perspectiveRef = useRef<PerspectiveControllerState>({ mode: "idle" });
  const arrivalRef = useRef<ArrivalPulse | undefined>(undefined);
  const freshStartedAtRef = useRef<Map<string, number>>(new Map());
  const liveSceneRef = useRef<CanvasSceneSnapshot>(baseScene);

  // React state ONLY for the tiny set of interactive cards (video/audio/problem/generating-cancel)
  // NEVER updated when hovering normal image cards (0 re-renders on image-heavy boards!)
  const [hoveredInteractiveId, setHoveredInteractiveId] = useState<string>();
  const [playingAudioId, setPlayingAudioId] = useState<string>();

  const labels = useMemo<CanvasRenderLabels>(() => ({
    mediaMissing: t("node.mediaMissing"),
    previewUnavailable: t("node.previewUnavailable"),
    savingResult: t("node.savingResult"),
    generating: t("node.generating"),
    phaseLabel: fieldLabel,
  }), [t]);

  const propsRef = useRef({
    baseScene,
    picked,
    busy,
    hand,
    pick,
    snap,
    adjusting,
    connecting,
    pendingConnection,
    canConnectNodes,
    onEffect,
    onAspectUrl,
    onErrorUrl,
    labels,
  });
  propsRef.current = {
    baseScene,
    picked,
    busy,
    hand,
    pick,
    snap,
    adjusting,
    connecting,
    pendingConnection,
    canConnectNodes,
    onEffect,
    onAspectUrl,
    onErrorUrl,
    labels,
  };

  // Compute which active DOM overlays are currently mounted (at most 1–3 elements total!)
  const toolbarCard = useMemo(() => {
    if (adjusting || connecting || pick) return undefined;
    return baseScene.cards.find(c => c.selected && c.singleSelected && !c.renaming);
  }, [baseScene.cards, adjusting, connecting, pick]);

  const renamingCard = useMemo(() => {
    if (!renamingNode) return undefined;
    return baseScene.cardById.get(renamingNode);
  }, [baseScene.cardById, renamingNode]);

  const selectedEdge = useMemo(() => {
    if (adjusting || connecting || pick) return undefined;
    return baseScene.edges.find(e => e.selected && e.canDisconnect);
  }, [baseScene.edges, adjusting, connecting, pick]);

  const activeMediaCards = useMemo(() => {
    if (adjusting || connecting || pick) return [] as CanvasSceneCard[];
    const list: CanvasSceneCard[] = [];
    for (const card of baseScene.cards) {
      if (card.dragging || card.visualState !== "media" || !card.preview) continue;
      if (!card.isVideo && !card.isAudio) continue;
      if (card.id === hoveredInteractiveId || card.selected || card.id === playingAudioId) {
        list.push(card);
      }
    }
    return list;
  }, [baseScene.cards, hoveredInteractiveId, playingAudioId, adjusting, connecting, pick]);

  const activeStatusCards = useMemo(() => {
    if (adjusting || connecting || pick) return [] as CanvasSceneCard[];
    const list: CanvasSceneCard[] = [];
    for (const card of baseScene.cards) {
      if (card.dragging) continue;
      const hasInteractiveStatus = (card.active && card.canCancelRun && !card.awaiting) || card.problem;
      if (!hasInteractiveStatus) continue;
      if (card.id === hoveredInteractiveId || card.selected) {
        list.push(card);
      }
    }
    return list;
  }, [baseScene.cards, hoveredInteractiveId, adjusting, connecting, pick]);

  const activeMediaIds = useMemo(() => new Set(activeMediaCards.map(c => c.id)), [activeMediaCards]);
  const activeStatusIds = useMemo(() => new Set(activeStatusCards.map(c => c.id)), [activeStatusCards]);
  const activeOverlayRef = useRef({
    toolbarCard,
    renamingCard,
    selectedEdge,
    activeMediaCards,
    activeStatusCards,
    activeMediaIds,
    activeStatusIds,
  });
  activeOverlayRef.current = {
    toolbarCard,
    renamingCard,
    selectedEdge,
    activeMediaCards,
    activeStatusCards,
    activeMediaIds,
    activeStatusIds,
  };

  // Sync imperative DOM overlay anchors with zero React re-renders (runs on every viewport/scene change!)
  const syncDomOverlayPositions = useCallback(() => {
    const viewport = camera.getViewport();
    const zoom = viewport.zoom;
    const {
      toolbarCard: tbCard,
      renamingCard: rnCard,
      selectedEdge: selEdge,
      activeMediaCards: mediaCards,
      activeStatusCards: statusCards,
    } = activeOverlayRef.current;

    const tbAnchor = toolbarAnchorRef.current;
    if (tbAnchor && tbCard) {
      const live = liveSceneRef.current.cardById.get(tbCard.id) ?? tbCard;
      const sr = worldRectToScreen(viewport, live);
      tbAnchor.style.transform = `translate3d(${(sr.x + sr.width).toFixed(2)}px, ${(sr.y - 6 * zoom).toFixed(2)}px, 0)`;
    }

    const rnAnchor = renameAnchorRef.current;
    if (rnAnchor && rnCard) {
      const live = liveSceneRef.current.cardById.get(rnCard.id) ?? rnCard;
      const sr = worldRectToScreen(viewport, live);
      const x = sr.x + 21 * zoom;
      const y = sr.y - (6 + 24) * zoom;
      const w = Math.max(120, sr.width - 21 * zoom);
      rnAnchor.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)`;
      rnAnchor.style.width = `${w.toFixed(2)}px`;
    }

    const edgeAnchor = edgeAnchorRef.current;
    if (edgeAnchor && selEdge) {
      const live = liveSceneRef.current.edgeById.get(selEdge.id) ?? selEdge;
      const pt = worldToScreen(viewport, live.labelX, live.labelY);
      edgeAnchor.style.transform = `translate3d(${pt.x.toFixed(2)}px, ${pt.y.toFixed(2)}px, 0)`;
    }

    const overlaidIds = new Set<string>();
    for (const card of mediaCards) overlaidIds.add(card.id);
    for (const card of statusCards) overlaidIds.add(card.id);

    for (const id of overlaidIds) {
      const el = cardOverlayElsRef.current.get(id);
      const card = liveSceneRef.current.cardById.get(id);
      if (!el || !card) continue;
      const sr = worldRectToScreen(viewport, card);
      el.style.transform = `translate3d(${sr.x.toFixed(2)}px, ${sr.y.toFixed(2)}px, 0) scale(${zoom})`;
      el.style.width = `${card.width}px`;
      el.style.height = `${card.height}px`;
    }
  }, [camera]);

  const scheduleDrawRef = useRef<() => void>(() => {});

  const imageCacheRef = useRef<CanvasImageCache | null>(null);
  if (imageCacheRef.current === null) {
    imageCacheRef.current = new CanvasImageCache({
      onChange: () => scheduleDrawRef.current(),
      onAspect: (url, aspect) => propsRef.current.onAspectUrl(url, aspect),
      onError: url => propsRef.current.onErrorUrl(url),
    });
  }

  useEffect(() => {
    const cache = imageCacheRef.current;
    return () => {
      cache?.dispose();
      imageCacheRef.current = null;
    };
  }, []);

  // Track fresh node arrival timestamps
  useEffect(() => {
    const now = performance.now();
    const map = freshStartedAtRef.current;
    let changed = false;
    for (const id of freshIds) {
      if (!map.has(id)) {
        map.set(id, now);
        changed = true;
      }
    }
    for (const id of [...map.keys()]) {
      if (!freshIds.has(id)) {
        map.delete(id);
        changed = true;
      }
    }
    if (changed) scheduleDrawRef.current();
  }, [freshIds]);

  const updateCursor = useCallback(() => {
    const el = canvasElRef.current;
    if (!el) return;
    const g = gestureRef.current;
    const { hand: isHand, pick: isPick } = propsRef.current;
    const hit = hoveredHitRef.current;
    const pickEligible = isPick && hit.kind === "card-body"
      ? liveSceneRef.current.cardById.get(hit.nodeId)?.pickRole === "eligible"
      : false;
    el.style.cursor = cursorForCanvasHit(hit, {
      hand: isHand,
      pick: isPick,
      pickEligible,
      panning: g.kind === "pan",
      draggingNodes: g.kind === "node-drag" && g.started,
      resizing: g.kind === "node-resize",
      connecting: g.kind === "connect",
    });
  }, []);

  // Core rAF render tick
  const renderNow = useCallback((now: number) => {
    rafRef.current = 0;
    dirtyRef.current = false;

    const canvasEl = canvasElRef.current;
    const renderer = rendererRef.current;
    const images = imageCacheRef.current;
    if (!canvasEl || !renderer || !images) return;
    const { width, height } = sizeRef.current;
    if (width <= 0 || height <= 0) return;

    const ctx = canvasEl.getContext("2d");
    if (!ctx) return;

    if (themeRef.current === null) {
      themeRef.current = readCanvasTheme(stageElRef.current ?? document.documentElement);
    }

    const viewport = camera.getViewport();
    const g = gestureRef.current;
    const p = propsRef.current;
    const scene = liveSceneRef.current;

    let needsNextFrame = false;

    // Step magnetic connector glyph animation (exponential 80ms ease matching connectorGlyph.ts)
    let connectorGlyph: ConnectorGlyphState | undefined;
    const cAnim = connectorAnimRef.current;
    if (cAnim !== undefined) {
      const dt = Math.min(64, Math.max(0, now - cAnim.lastTime));
      cAnim.lastTime = now;
      const factor = 1 - Math.exp(-dt / 80);
      cAnim.dx += (cAnim.targetDx - cAnim.dx) * factor;
      cAnim.dy += (cAnim.targetDy - cAnim.dy) * factor;
      const settled = Math.abs(cAnim.targetDx - cAnim.dx) < 0.08 && Math.abs(cAnim.targetDy - cAnim.dy) < 0.08;
      if (settled) {
        cAnim.dx = cAnim.targetDx;
        cAnim.dy = cAnim.targetDy;
        if (!cAnim.hovered) connectorAnimRef.current = undefined;
      } else {
        needsNextFrame = true;
      }
      if (connectorAnimRef.current !== undefined) {
        connectorGlyph = {
          nodeId: cAnim.nodeId,
          side: cAnim.side,
          dx: cAnim.dx,
          dy: cAnim.dy,
          hovered: cAnim.hovered,
        };
      }
    }

    // Step 3D perspective target card controller (exact CSS 3D matrix + confirm/reject/settle)
    let activePerspective: ActiveCardPerspective | undefined;
    const pState = perspectiveRef.current;
    if (pState.mode === "tracking") {
      const nextMotion = stepSurfaceMotion(pState.motion, pState.target, false);
      const settled =
        Math.abs(nextMotion.x - pState.target.x) < 0.05
        && Math.abs(nextMotion.y - pState.target.y) < 0.05
        && Math.abs(nextMotion.z - pState.target.z) < 0.05
        && Math.abs(nextMotion.rotateX - pState.target.rotateX) < 0.05
        && Math.abs(nextMotion.rotateY - pState.target.rotateY) < 0.05
        && Math.abs(nextMotion.rotateZ - pState.target.rotateZ) < 0.05
        && Math.abs(nextMotion.scale - pState.target.scale) < 0.001;
      perspectiveRef.current = { ...pState, motion: settled ? pState.target : nextMotion };
      activePerspective = {
        nodeId: pState.nodeId,
        motion: settled ? pState.target : nextMotion,
        receiving: true,
        rejected: !pState.receiving,
      };
      if (!settled) needsNextFrame = true;
    } else if (pState.mode === "settling") {
      const nextMotion = stepSurfaceMotion(pState.motion, restMotion, true);
      if (isNearRestMotion(nextMotion)) {
        perspectiveRef.current = { mode: "idle" };
      } else {
        perspectiveRef.current = { ...pState, motion: nextMotion };
        activePerspective = {
          nodeId: pState.nodeId,
          motion: nextMotion,
          receiving: false,
          rejected: false,
        };
        needsNextFrame = true;
      }
    } else if (pState.mode === "holding") {
      activePerspective = {
        nodeId: pState.nodeId,
        motion: pState.motion,
        receiving: true,
        rejected: !pState.receiving,
      };
    } else if (pState.mode === "feedback") {
      const res = evaluateTerminalFeedback(pState.kind, pState.from, now - pState.startedAt);
      if (res.done) {
        perspectiveRef.current = { mode: "idle" };
      } else {
        activePerspective = {
          nodeId: pState.nodeId,
          motion: res.motion,
          receiving: pState.kind !== "settle",
          rejected: pState.kind === "reject",
        };
        needsNextFrame = true;
      }
    }

    // Expire completed ArrivalPulse
    let arrival = arrivalRef.current;
    if (arrival !== undefined && now - arrival.startedAt > 2400) {
      arrivalRef.current = undefined;
      arrival = undefined;
    }

    // Compute live / pending connection overlay in world coordinates
    let liveConnection: LiveConnectionOverlay | undefined;
    if (g.kind === "connect" && g.dragged) {
      const source = g.anchor.side === "source" ? g.startWorld : g.pulledWorld;
      const target = g.anchor.side === "source" ? g.pulledWorld : g.startWorld;
      liveConnection = { sourceX: source.x, sourceY: source.y, targetX: target.x, targetY: target.y };
    }
    let pendingOverlay: LiveConnectionOverlay | undefined;
    if (!liveConnection && p.pendingConnection) {
      const pc = p.pendingConnection;
      const source = pc.side === "source" ? pc.from : pc.to;
      const target = pc.side === "source" ? pc.to : pc.from;
      pendingOverlay = { sourceX: source.x, sourceY: source.y, targetX: target.x, targetY: target.y };
    }

    // Marquee rectangle in screen coordinates
    let marqueeScreen: WorldRect | undefined;
    if (g.kind === "marquee" && g.moved) {
      marqueeScreen = normalizeWorldRect(g.startScreen, g.currentScreen);
    }

    const snapGuides = g.kind === "node-drag" && g.started ? g.guides : [];

    const rendererNeedsMore = renderer.draw(ctx, canvasEl, {
      scene,
      viewport,
      viewWidth: width,
      viewHeight: height,
      dpr: dprRef.current,
      now,
      theme: themeRef.current,
      images,
      labels: p.labels,
      hoveredHit: hoveredHitRef.current,
      activeMediaNodeIds: activeOverlayRef.current.activeMediaIds,
      activeStatusNodeIds: activeOverlayRef.current.activeStatusIds,
      toolbarReservedWidth: toolbarReservedWidthRef.current,
      connectorGlyph,
      liveConnection,
      pendingConnection: pendingOverlay,
      marqueeScreen,
      snapGuides,
      perspective: activePerspective,
      arrival,
      freshStartedAt: freshStartedAtRef.current,
      hand: p.hand,
      connecting: p.connecting || g.kind === "connect",
      adjusting: p.adjusting || g.kind === "node-drag" || g.kind === "node-resize",
    });

    if (needsNextFrame || rendererNeedsMore) {
      rafRef.current = requestAnimationFrame(renderNow);
    }
  }, [camera]);

  const scheduleDraw = useCallback(() => {
    dirtyRef.current = true;
    if (rafRef.current === 0) {
      rafRef.current = requestAnimationFrame(renderNow);
    }
  }, [renderNow]);
  scheduleDrawRef.current = scheduleDraw;

  // Refresh theme on data-theme changes
  useLayoutEffect(() => {
    if (stageElRef.current) {
      themeRef.current = readCanvasTheme(stageElRef.current);
    }
    scheduleDraw();
  }, [themeRevision, scheduleDraw]);

  // Keep liveScene + camera cardBoxes synced with baseScene whenever baseScene updates
  useLayoutEffect(() => {
    liveSceneRef.current = applyGestureToScene(baseScene, gestureRef.current);
    camera.setCardBoxes(toCardBoxes(liveSceneRef.current));
    syncDomOverlayPositions();
    scheduleDraw();
  }, [baseScene, camera, syncDomOverlayPositions, scheduleDraw]);

  // Redraw when props affecting visuals change
  useLayoutEffect(() => {
    syncDomOverlayPositions();
    updateCursor();
    scheduleDraw();
  }, [
    hand,
    pick,
    adjusting,
    connecting,
    pendingConnection,
    activeMediaIds,
    activeStatusIds,
    toolbarCard,
    renamingCard,
    selectedEdge,
    syncDomOverlayPositions,
    updateCursor,
    scheduleDraw,
  ]);

  // Subscribe to camera changes -> sync overlays + redraw Canvas
  useLayoutEffect(() => {
    return camera.subscribe(() => {
      syncDomOverlayPositions();
      scheduleDraw();
    });
  }, [camera, syncDomOverlayPositions, scheduleDraw]);

  // ResizeObserver for DPR-exact canvas backing store + camera surface size
  useLayoutEffect(() => {
    const stageEl = stageElRef.current;
    const canvasEl = canvasElRef.current;
    if (!stageEl || !canvasEl) return;
    const syncSize = () => {
      const rect = stageEl.getBoundingClientRect();
      const width = Math.max(0, Math.round(rect.width));
      const height = Math.max(0, Math.round(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      dprRef.current = dpr;
      sizeRef.current = { width, height };
      const physW = Math.max(1, Math.round(width * dpr));
      const physH = Math.max(1, Math.round(height * dpr));
      if (canvasEl.width !== physW || canvasEl.height !== physH) {
        canvasEl.width = physW;
        canvasEl.height = physH;
      }
      camera.setSurfaceSize(width, height);
      syncDomOverlayPositions();
      scheduleDraw();
    };
    syncSize();
    const observer = new ResizeObserver(syncSize);
    observer.observe(stageEl);
    window.addEventListener("resize", syncSize, { passive: true });
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", syncSize);
    };
  }, [camera, syncDomOverlayPositions, scheduleDraw]);

  // Measure floating single-selected toolbar width so Canvas header truncates cleanly around it
  useLayoutEffect(() => {
    const tb = toolbarElRef.current;
    if (!tb || !toolbarCard) {
      if (toolbarReservedWidthRef.current !== undefined) {
        toolbarReservedWidthRef.current = undefined;
        scheduleDraw();
      }
      return;
    }
    const sync = () => {
      const next = tb.offsetWidth;
      if (toolbarReservedWidthRef.current !== next) {
        toolbarReservedWidthRef.current = next;
        scheduleDraw();
      }
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(tb);
    return () => observer.disconnect();
  }, [toolbarCard, scheduleDraw]);

  // Imperative handle for board.tsx (arrival ripple & terminal 3D perspective feedback)
  useImperativeHandle(ref, () => ({
    triggerArrival(originWorld: XYPosition, scale = 1) {
      arrivalRef.current = { originWorld, startedAt: performance.now(), scale };
      scheduleDraw();
    },
    triggerPerspectiveFeedback(nodeId: string, kind: ReceivingFeedbackKind) {
      const curr = perspectiveRef.current;
      const from = (curr.mode === "tracking" || curr.mode === "holding" || curr.mode === "settling") && curr.nodeId === nodeId
        ? curr.motion
        : restMotion;
      perspectiveRef.current = {
        mode: "feedback",
        nodeId,
        kind,
        from,
        startedAt: performance.now(),
      };
      scheduleDraw();
    },
    holdPerspective(nodeId: string) {
      const curr = perspectiveRef.current;
      if (curr.mode === "tracking" && curr.nodeId === nodeId) {
        perspectiveRef.current = {
          mode: "holding",
          nodeId,
          motion: curr.motion,
          receiving: curr.receiving,
        };
        scheduleDraw();
      }
    },
    cancelGesture() {
      gestureRef.current = { kind: "idle" };
      activePointerIdRef.current = null;
      liveSceneRef.current = propsRef.current.baseScene;
      camera.setCardBoxes(toCardBoxes(liveSceneRef.current));
      scheduleDraw();
    },
  }), [camera, scheduleDraw]);

  // Cleanup rAF / wheel timers on unmount
  useEffect(() => () => {
    if (rafRef.current !== 0) cancelAnimationFrame(rafRef.current);
    if (wheelFrameRef.current !== 0) cancelAnimationFrame(wheelFrameRef.current);
    window.clearTimeout(wheelCommitTimerRef.current);
  }, []);

  // Native non-passive wheel listener (cursor-centered pinch zoom + 2D pan + Shift horizontal pan)
  useEffect(() => {
    const stageEl = stageElRef.current;
    if (!stageEl) return;
    const onWheel = (event: WheelEvent) => {
      const target = event.target as Element | null;
      const zooming = event.metaKey || event.ctrlKey;
      if (target?.closest(".nowheel")) {
        if (zooming) event.preventDefault();
        return;
      }
      event.preventDefault();
      const g = gestureRef.current;
      if (g.kind === "connect" || g.kind === "node-drag" || g.kind === "node-resize") return;
      const rect = stageEl.getBoundingClientRect();
      const current = pendingWheelViewportRef.current ?? camera.getViewport();
      pendingWheelViewportRef.current = resolveCanvasWheel(
        current,
        rect.width,
        rect.height,
        {
          localX: event.clientX - rect.left,
          localY: event.clientY - rect.top,
          deltaX: event.deltaX,
          deltaY: event.deltaY,
          deltaMode: event.deltaMode,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          shiftKey: event.shiftKey,
        },
      );
      if (wheelFrameRef.current === 0) {
        wheelFrameRef.current = requestAnimationFrame(() => {
          wheelFrameRef.current = 0;
          const next = pendingWheelViewportRef.current;
          pendingWheelViewportRef.current = undefined;
          if (next) {
            camera.setViewportImmediate(next, false);
            window.clearTimeout(wheelCommitTimerRef.current);
            wheelCommitTimerRef.current = window.setTimeout(() => {
              propsRef.current.onEffect({ kind: "viewport.set", viewport: camera.getViewport(), commit: true });
            }, 150);
          }
        });
      }
    };
    stageEl.addEventListener("wheel", onWheel, { passive: false });
    return () => stageEl.removeEventListener("wheel", onWheel);
  }, [camera]);

  const buildInteractionContext = useCallback((): CanvasInteractionContext => {
    const p = propsRef.current;
    const size = sizeRef.current;
    return {
      scene: liveSceneRef.current,
      viewport: camera.getViewport(),
      surfaceWidth: size.width,
      surfaceHeight: size.height,
      picked: p.picked,
      busy: p.busy,
      hand: p.hand,
      pick: p.pick,
      snap: p.snap,
      canConnectNodes: p.canConnectNodes,
    };
  }, [camera]);

  const toPointerInput = (event: ReactPointerEvent<HTMLDivElement>): CanvasPointerInput => {
    const rect = stageElRef.current!.getBoundingClientRect();
    return {
      localX: event.clientX - rect.left,
      localY: event.clientY - rect.top,
      clientX: event.clientX,
      clientY: event.clientY,
      button: event.button,
      shiftKey: event.shiftKey,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
    };
  };

  const dispatchEffects = (effects: readonly CanvasEffect[]) => {
    for (const effect of effects) {
      if (effect.kind === "viewport.set") {
        camera.setViewportImmediate(effect.viewport, effect.commit);
      }
      propsRef.current.onEffect(effect);
    }
  };

  const updateInteractiveHover = (hit: CanvasHitTarget) => {
    const candidateId =
      hit.kind === "card-body" || hit.kind === "card-title" || hit.kind === "connector" || hit.kind === "resize-grip"
        ? hit.nodeId
        : undefined;
    const card = candidateId !== undefined ? liveSceneRef.current.cardById.get(candidateId) : undefined;
    const nextInteractive = needsInteractiveCardOverlay(card) ? candidateId : undefined;
    setHoveredInteractiveId(prev => (prev === nextInteractive ? prev : nextInteractive));
  };

  const updateConnectorGlyphHover = (hit: CanvasHitTarget, localX: number, localY: number) => {
    const now = performance.now();
    if (hit.kind === "connector") {
      const card = liveSceneRef.current.cardById.get(hit.nodeId);
      if (card) {
        const anchor = worldToScreen(camera.getViewport(), ...(() => {
          const w = connectorAnchorWorld(card, hit.side);
          return [w.x, w.y] as const;
        })());
        const restDx = hit.side === "source" ? 22 : -22;
        const targetDx = hit.side === "source"
          ? clamp(localX - anchor.x, 10, 32)
          : clamp(localX - anchor.x, -32, -10);
        const targetDy = clamp(localY - anchor.y, -28, 28);
        const curr = connectorAnimRef.current;
        if (curr && curr.nodeId === hit.nodeId && curr.side === hit.side) {
          curr.targetDx = targetDx;
          curr.targetDy = targetDy;
          curr.hovered = true;
        } else {
          connectorAnimRef.current = {
            nodeId: hit.nodeId,
            side: hit.side,
            dx: restDx,
            dy: 0,
            targetDx,
            targetDy,
            hovered: true,
            lastTime: now,
          };
        }
        scheduleDraw();
        return;
      }
    }
    const curr = connectorAnimRef.current;
    if (curr && curr.hovered) {
      curr.targetDx = curr.side === "source" ? 22 : -22;
      curr.targetDy = 0;
      curr.hovered = false;
      curr.lastTime = now;
      scheduleDraw();
    }
  };

  const updateConnectPerspective = (gesture: Extract<CanvasGesture, { kind: "connect" }>, localX: number, localY: number) => {
    const targetCard = gesture.targetId !== undefined ? liveSceneRef.current.cardById.get(gesture.targetId) : undefined;
    const curr = perspectiveRef.current;
    if (targetCard) {
      const sBounds = worldRectToScreen(camera.getViewport(), targetCard);
      const targetPose = pointerMotion(sBounds, localX, localY);
      const prevMotion = (curr.mode === "tracking" || curr.mode === "settling") && curr.nodeId === targetCard.id
        ? curr.motion
        : restMotion;
      perspectiveRef.current = {
        mode: "tracking",
        nodeId: targetCard.id,
        motion: prevMotion,
        target: targetPose,
        receiving: gesture.targetValid,
      };
      return;
    }
    if (curr.mode === "tracking") {
      perspectiveRef.current = {
        mode: "settling",
        nodeId: curr.nodeId,
        motion: curr.motion,
        receiving: false,
      };
    }
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const input = toPointerInput(event);
    const ctx = buildInteractionContext();
    const result = resolveCanvasPointerDown(ctx, input);
    gestureRef.current = result.gesture;
    hoveredHitRef.current = result.hit;
    if (result.gesture.kind !== "idle") {
      activePointerIdRef.current = event.pointerId;
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
    }
    if (result.gesture.kind === "connect") {
      // Clear hovered connector glyph once wire drag begins
      connectorAnimRef.current = undefined;
    }
    dispatchEffects(result.effects);
    updateCursor();
    scheduleDraw();
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const input = toPointerInput(event);
    const gesture = gestureRef.current;

    if (gesture.kind !== "idle") {
      const ctx = buildInteractionContext();
      const stepped = stepCanvasPointerMove(ctx, gesture, input);
      gestureRef.current = stepped.gesture;

      if (stepped.gesture.kind === "node-drag" || stepped.gesture.kind === "node-resize") {
        liveSceneRef.current = applyGestureToScene(propsRef.current.baseScene, stepped.gesture);
        camera.setCardBoxes(toCardBoxes(liveSceneRef.current));
        syncDomOverlayPositions();
      } else if (stepped.gesture.kind === "connect") {
        updateConnectPerspective(stepped.gesture, input.localX, input.localY);
      }

      dispatchEffects(stepped.effects);
      updateCursor();
      scheduleDraw();
      return;
    }

    // Idle hover hit-test (zero React re-renders for normal image cards!)
    const p = propsRef.current;
    const prevHit = hoveredHitRef.current;
    const hit = hitTestCanvas(liveSceneRef.current, camera.getViewport(), input.localX, input.localY, {
      hand: p.hand,
      pick: p.pick,
      connecting: p.connecting,
      adjusting: p.adjusting,
    });
    hoveredHitRef.current = hit;
    updateConnectorGlyphHover(hit, input.localX, input.localY);
    updateInteractiveHover(hit);
    updateCursor();

    const hitChanged =
      prevHit.kind !== hit.kind
      || ("nodeId" in prevHit && "nodeId" in hit && prevHit.nodeId !== hit.nodeId)
      || ("edgeId" in prevHit && "edgeId" in hit && prevHit.edgeId !== hit.edgeId)
      || ("side" in prevHit && "side" in hit && prevHit.side !== hit.side);
    if (hitChanged) scheduleDraw();
  };

  const finishPointer = (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const gesture = gestureRef.current;
    if (gesture.kind === "idle") return;
    if (activePointerIdRef.current === event.pointerId) {
      activePointerIdRef.current = null;
      try { event.currentTarget.releasePointerCapture(event.pointerId); } catch {}
    }

    if (cancelled) {
      const prevKind = gesture.kind;
      gestureRef.current = { kind: "idle" };
      liveSceneRef.current = propsRef.current.baseScene;
      camera.setCardBoxes(toCardBoxes(liveSceneRef.current));
      if (prevKind === "node-drag") propsRef.current.onEffect({ kind: "node.dragCancel" });
      if (prevKind === "node-resize") propsRef.current.onEffect({ kind: "node.resizeCancel" });
      if (prevKind === "connect") {
        const pState = perspectiveRef.current;
        if (pState.mode === "tracking") {
          perspectiveRef.current = { mode: "settling", nodeId: pState.nodeId, motion: pState.motion, receiving: false };
        }
        propsRef.current.onEffect({ kind: "connect.cancel" });
      }
      updateCursor();
      scheduleDraw();
      return;
    }

    const input = toPointerInput(event);
    const ctx = buildInteractionContext();
    const finished = finishCanvasPointerUp(ctx, gesture, input);
    gestureRef.current = finished.gesture;
    liveSceneRef.current = propsRef.current.baseScene;
    camera.setCardBoxes(toCardBoxes(liveSceneRef.current));
    syncDomOverlayPositions();

    // If connect dropped on pane or clicked (not on card), smoothly settle any active perspective target
    if (gesture.kind === "connect") {
      const hasCardDrop = finished.effects.some(e => e.kind === "connect.dropOnCard");
      if (!hasCardDrop && perspectiveRef.current.mode === "tracking") {
        const curr = perspectiveRef.current;
        perspectiveRef.current = { mode: "settling", nodeId: curr.nodeId, motion: curr.motion, receiving: false };
      }
    }

    dispatchEffects(finished.effects);
    updateCursor();
    scheduleDraw();
  };

  const handlePointerLeave = () => {
    if (gestureRef.current.kind !== "idle") return;
    const prev = hoveredHitRef.current;
    hoveredHitRef.current = { kind: "pane" };
    if (connectorAnimRef.current?.hovered) {
      connectorAnimRef.current.hovered = false;
      connectorAnimRef.current.targetDx = connectorAnimRef.current.side === "source" ? 22 : -22;
      connectorAnimRef.current.targetDy = 0;
      connectorAnimRef.current.lastTime = performance.now();
    }
    setHoveredInteractiveId(undefined);
    updateCursor();
    if (prev.kind !== "pane") scheduleDraw();
  };

  const handleDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const rect = stageElRef.current?.getBoundingClientRect();
    if (!rect) return;
    const effects = resolveCanvasDoubleClick(buildInteractionContext(), {
      localX: event.clientX - rect.left,
      localY: event.clientY - rect.top,
      clientX: event.clientX,
      clientY: event.clientY,
    });
    if (effects.length > 0) {
      event.preventDefault();
      dispatchEffects(effects);
    }
  };

  const handleContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    const rect = stageElRef.current?.getBoundingClientRect();
    if (!rect) return;
    const effects = resolveCanvasContextMenu(buildInteractionContext(), {
      localX: event.clientX - rect.left,
      localY: event.clientY - rect.top,
      clientX: event.clientX,
      clientY: event.clientY,
    });
    if (effects.length > 0) {
      event.preventDefault();
      dispatchEffects(effects);
    }
  };

  // Combine cards that have either an active media player or an active status overlay
  const overlaidCards = useMemo(() => {
    const byId = new Map<string, CanvasSceneCard>();
    for (const c of activeMediaCards) byId.set(c.id, c);
    for (const c of activeStatusCards) byId.set(c.id, c);
    return [...byId.values()];
  }, [activeMediaCards, activeStatusCards]);

  return (
    <div
      ref={stageElRef}
      className={`canvas-stage${hand ? " graph-hand-tool" : ""}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={event => finishPointer(event, false)}
      onPointerCancel={event => finishPointer(event, true)}
      onPointerLeave={handlePointerLeave}
      onDoubleClick={handleDoubleClick}
      onContextMenu={handleContextMenu}
    >
      <canvas ref={canvasElRef} className="canvas-stage-canvas" aria-hidden="true" />

      {/* Minimal active DOM overlay layer: at most 1–3 active elements, zero idle node DOM */}
      <div className="canvas-stage-overlay-layer">
        {/* Active interactive media (CardVideo/CardAudio) & interactive generating/problem buttons */}
        {overlaidCards.map(card => {
          const showMedia = activeMediaIds.has(card.id) && card.preview !== undefined;
          const showStatus = activeStatusIds.has(card.id);
          const PhaseIcon = card.isQueued ? Clock3 : card.active ? LoaderCircle : card.problem ? CircleAlert : undefined;
          return (
            <div
              key={card.id}
              ref={el => {
                if (el) cardOverlayElsRef.current.set(card.id, el);
                else cardOverlayElsRef.current.delete(card.id);
              }}
              className="canvas-stage-card-overlay"
              onPlayCapture={() => {
                if (card.isAudio) setPlayingAudioId(card.id);
              }}
              onPauseCapture={() => {
                if (card.isAudio) setPlayingAudioId(prev => (prev === card.id ? undefined : prev));
              }}
              onEndedCapture={() => {
                if (card.isAudio) setPlayingAudioId(prev => (prev === card.id ? undefined : prev));
              }}
            >
              {showMedia && card.preview && (
                <div className="graph-object-media">
                  {card.isVideo ? (
                    <CardVideo
                      src={card.preview.originalUrl}
                      posterSrc={card.preview.posterUrl}
                      initialDuration={card.preview.durationSeconds}
                      title={card.title}
                      hovered={hoveredInteractiveId === card.id && !card.active}
                      selected={card.selected && card.singleSelected && !card.active}
                      onAspect={ratio => onAspectNode(card.id, ratio)}
                      onError={() => onErrorNode(card.id, card.previewKey)}
                    />
                  ) : (
                    <CardAudio
                      src={card.preview.originalUrl}
                      title={card.title}
                      caption={card.audioCaption}
                    />
                  )}
                </div>
              )}

              {showStatus && card.active && (
                <div className={`canvas-card-generating${card.isQueued ? " is-queued" : " is-running"}${card.isAudio ? " is-audio" : ""}`}>
                  {!card.isAudio && <div className="canvas-card-sheen" aria-hidden="true" />}
                  {card.isAudio && (
                    <div className="canvas-generating-eq" aria-hidden="true">
                      {generatingAudioBars.map((height, index) => (
                        <i
                          key={index}
                          style={{ "--eq-peak": `${Math.round(height * 100)}%`, animationDelay: `${(index * 90) % 720}ms` } as CSSProperties}
                        />
                      ))}
                    </div>
                  )}
                  <div className="canvas-card-status-pill">
                    {PhaseIcon && <PhaseIcon size={13} className={!card.isQueued ? "spinning" : undefined} aria-hidden="true" />}
                    <span>{card.awaiting ? t("node.savingResult") : card.run ? fieldLabel(card.run.phase) : t("node.generating")}</span>
                    {card.progress && <span className="canvas-card-progress">{card.progress}</span>}
                    {card.run !== undefined && !card.awaiting && card.canCancelRun && (
                      <button
                        type="button"
                        className="canvas-card-inline-action nowheel"
                        aria-label={card.isQueued ? t("run.cancelQueued") : t("run.stopGenerating")}
                        title={card.isQueued ? t("run.cancelQueued") : t("run.stopGenerating")}
                        onPointerDown={event => event.stopPropagation()}
                        onClick={event => {
                          event.stopPropagation();
                          onCancelRun(card.id);
                        }}
                      >
                        <Square size={10} />
                      </button>
                    )}
                  </div>
                </div>
              )}

              {showStatus && card.problem && !card.active && card.run && (
                <div
                  className={`canvas-card-problem nowheel${card.isNeutralProblem ? " is-neutral" : ""}${card.isAudio ? " is-audio" : ""}`}
                  onPointerDown={event => event.stopPropagation()}
                  onMouseDown={event => event.stopPropagation()}
                >
                  <div className="canvas-card-problem-copy">
                    <div className="canvas-card-problem-head">
                      <CircleAlert size={14} aria-hidden="true" />
                      <strong>{fieldLabel(card.run.phase)}</strong>
                    </div>
                    {card.issue && <p className="canvas-card-problem-reason" title={card.issue}>{card.issue}</p>}
                  </div>
                  <div className="canvas-card-problem-actions">
                    {card.canRetry && (
                      <IconButton
                        label={card.isNeutralProblem ? t("node.generateAgain") : t("common.retry")}
                        disabled={busy}
                        onClick={event => {
                          event.stopPropagation();
                          onRetry(card.id);
                        }}
                      >
                        <RotateCw size={14} />
                      </IconButton>
                    )}
                    {card.hasHistory && (
                      <IconButton
                        label={t("node.viewHistory")}
                        aria-pressed={card.historyOpen}
                        onClick={event => {
                          event.stopPropagation();
                          onToggleHistory(card.id);
                        }}
                      >
                        <History size={14} />
                      </IconButton>
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })}

        {/* Floating top toolbar for the single selected card */}
        <AnimatePresence>
          {toolbarCard && (
            <div key={`toolbar-${toolbarCard.id}`} ref={toolbarAnchorRef} className="canvas-stage-toolbar-anchor">
              <motion.div
                ref={toolbarElRef}
                className="graph-node-toolbar nowheel"
                role="toolbar"
                aria-label={t("node.actionsAria")}
                {...toolbarMotion(reduced)}
                onPointerDown={event => event.stopPropagation()}
                onMouseDown={event => event.stopPropagation()}
                onClick={event => event.stopPropagation()}
                onDoubleClick={event => event.stopPropagation()}
              >
                {toolbarCard.hasHistory && (
                  <div className="graph-node-history-pill">
                    {toolbarCard.files.length > 1 && (
                      <button
                        type="button"
                        className="graph-node-tb-btn"
                        aria-label={t("history.previousResult")}
                        disabled={busy}
                        onClick={() => onStepHistory(toolbarCard.id, -1)}
                      >
                        <ChevronLeft size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      className={`graph-node-tb-counter${toolbarCard.historyOpen ? " active" : ""}`}
                      aria-pressed={toolbarCard.historyOpen}
                      aria-label={t("history.generationHistory")}
                      onClick={() => onToggleHistory(toolbarCard.id)}
                    >
                      {toolbarCard.backgroundRunning ? <span className="history-live-dot" aria-hidden="true" /> : <History size={12} />}
                      <span>
                        {toolbarCard.files.length > 0
                          ? (toolbarCard.activeFileIndex >= 0
                            ? `${toolbarCard.activeFileIndex + 1} / ${toolbarCard.files.length}`
                            : `${toolbarCard.files.length}`)
                          : t("history.short")}
                      </span>
                    </button>
                    {toolbarCard.files.length > 1 && (
                      <button
                        type="button"
                        className="graph-node-tb-btn"
                        aria-label={t("history.nextResult")}
                        disabled={busy}
                        onClick={() => onStepHistory(toolbarCard.id, 1)}
                      >
                        <ChevronRight size={13} />
                      </button>
                    )}
                  </div>
                )}
                {!toolbarCard.isRecipe && toolbarCard.canReplaceMedia && (
                  <button
                    type="button"
                    className="graph-node-tb-btn"
                    title={t("node.replaceMedia")}
                    aria-label={t("node.replaceMedia")}
                    disabled={busy}
                    onClick={() => onReplaceMedia(toolbarCard.id)}
                  >
                    <ArrowLeftRight size={13} />
                  </button>
                )}
                {toolbarCard.visualState === "media" && toolbarCard.preview && (
                  <button
                    type="button"
                    className="graph-node-tb-btn"
                    title={t("node.preview")}
                    aria-label={t("node.preview")}
                    onClick={() => onOpenLightbox(toolbarCard.id)}
                  >
                    <Expand size={13} />
                  </button>
                )}
                <button
                  type="button"
                  className="graph-node-tb-btn"
                  title={t("node.moreActions")}
                  aria-label={t("node.moreActions")}
                  onClick={event => {
                    const rect = event.currentTarget.getBoundingClientRect();
                    onOpenContextMenu(toolbarCard.id, rect.left, rect.bottom + 6);
                  }}
                >
                  <MoreHorizontal size={14} />
                </button>
              </motion.div>
            </div>
          )}
        </AnimatePresence>

        {/* Inline rename input when actively renaming a card title */}
        {renamingCard && (
          <div ref={renameAnchorRef} className="canvas-stage-rename-anchor">
            <InlineRenameInput
              card={renamingCard}
              revision={revision}
              busy={busy}
              onStopRename={onStopRename}
            />
          </div>
        )}

        {/* Selected edge midpoint disconnect pill */}
        {selectedEdge && (
          <div ref={edgeAnchorRef} className="graph-edge-disconnect-anchor">
            <button
              type="button"
              className="graph-edge-disconnect nowheel"
              title={t("common.disconnect")}
              aria-label={t("common.disconnect")}
              onPointerDown={event => event.stopPropagation()}
              onMouseDown={event => event.stopPropagation()}
              onClick={event => {
                event.stopPropagation();
                onDisconnectEdge(selectedEdge.id);
              }}
            >
              <Unlink size={12} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
});
