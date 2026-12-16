/**
 * Thin React mount bridge + minimal active DOM overlay layer for the Single-Canvas surface.
 * Symmetric with `nle/TimelineCanvas.tsx`: all rAF scheduling, pointer/wheel FSM driving,
 * animation stepping, image caching, and overlay anchor positioning live in `CanvasSurfaceController`.
 */
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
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
import type {
  CanvasEffect,
  CanvasSceneCard,
  CanvasSceneSnapshot,
  ConnectorSide,
  ReceivingFeedbackKind,
  XYPosition,
} from "@hypit/canvas/board";
import { useGpuContextRecoveryRevision } from "../shared/gpu-context-recovery.js";
import { usePreviewThemeRevision } from "../shared/preview-theme.js";
import type { CanvasCameraStore } from "./canvas-camera.js";
import type { CanvasRenderLabels } from "./canvas-renderer.js";
import {
  CanvasSurfaceController,
  type CanvasSurfaceCallbacks,
  type CanvasSurfaceModel,
} from "./canvas-surface-controller.js";
import { useCanvasT } from "./i18n.js";
import logoMarkSvg from "./logo-mark.svg?raw";
import { CardAudio, CardVideo } from "./MediaPlayer.js";
import { toolbarMotion } from "./motion.js";
import { fieldLabel } from "./presentation.js";
import { useCanvasSessionClient } from "./session.js";
import { IconButton } from "./ui.js";

export type CanvasStageHandle = {
  triggerArrival(originWorld: XYPosition, scale?: number): void;
  triggerPerspectiveFeedback(nodeId: string, kind: ReceivingFeedbackKind): void;
  holdPerspective(nodeId: string): void;
  cancelGesture(): boolean;
  clearImageErrors(): void;
};

export type CanvasStageProps = {
  readonly active: boolean;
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
  readonly onDurationUrl: (url: string, durationSeconds: number) => void;
  readonly onErrorUrl: (url: string) => void;
  readonly onRecoveredUrl: (url: string) => void;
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

const generatingAudioBars = [
  0.35, 0.62, 0.45, 0.82, 0.55, 0.90, 0.48, 0.72, 0.40, 0.85, 0.58, 0.42,
] as const;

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
  const session = useCanvasSessionClient();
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
      void session.operate({ kind: "node.rename", node: card.id, name: trimmed, expectedRevision: revision }).catch(() => {});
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
    active,
    camera,
    scene,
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
    onDurationUrl,
    onErrorUrl,
    onRecoveredUrl,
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
  const gpuRecoveryRev = useGpuContextRecoveryRevision();

  const stageElRef = useRef<HTMLDivElement>(null);
  const canvasElRef = useRef<HTMLCanvasElement>(null);
  const toolbarAnchorRef = useRef<HTMLDivElement>(null);
  const toolbarElRef = useRef<HTMLDivElement>(null);
  const renameAnchorRef = useRef<HTMLDivElement>(null);
  const edgeAnchorRef = useRef<HTMLDivElement>(null);
  const cardOverlayElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const controllerRef = useRef<CanvasSurfaceController | undefined>(undefined);

  const [hoveredInteractiveId, setHoveredInteractiveId] = useState<string>();
  const [playingAudioId, setPlayingAudioId] = useState<string>();
  const [toolbarReservedWidth, setToolbarReservedWidth] = useState<number>();

  const labels = useMemo<CanvasRenderLabels>(() => ({
    mediaMissing: t("node.mediaMissing"),
    previewUnavailable: t("node.previewUnavailable"),
    savingResult: t("node.savingResult"),
    generating: t("node.generating"),
    phaseLabel: fieldLabel,
  }), [t]);

  const toolbarCard = useMemo(() => {
    if (adjusting || connecting || pick) return undefined;
    return scene.cards.find(c => c.selected && c.singleSelected && !c.renaming);
  }, [scene.cards, adjusting, connecting, pick]);

  const renamingCard = useMemo(() => {
    if (!renamingNode) return undefined;
    return scene.cardById.get(renamingNode);
  }, [scene.cardById, renamingNode]);

  const selectedEdge = useMemo(() => {
    if (adjusting || connecting || pick) return undefined;
    return scene.edges.find(e => e.selected && e.canDisconnect);
  }, [scene.edges, adjusting, connecting, pick]);

  // Reset hover/audio overlay state when switching away from the keep-alive Canvas pane.
  useEffect(() => {
    if (!active) {
      setHoveredInteractiveId(undefined);
      setPlayingAudioId(undefined);
    }
  }, [active]);

  const activeMediaCards = useMemo(() => {
    if (!active || adjusting || connecting || pick) return [] as CanvasSceneCard[];
    const list: CanvasSceneCard[] = [];
    for (const card of scene.cards) {
      if (card.dragging || card.visualState !== "media" || !card.preview) continue;
      if (!card.isVideo && !card.isAudio) continue;
      if (card.id === hoveredInteractiveId || card.selected || card.id === playingAudioId) {
        list.push(card);
      }
    }
    return list;
  }, [active, scene.cards, hoveredInteractiveId, playingAudioId, adjusting, connecting, pick]);

  const activeStatusCards = useMemo(() => {
    if (!active || adjusting || connecting || pick) return [] as CanvasSceneCard[];
    const list: CanvasSceneCard[] = [];
    for (const card of scene.cards) {
      if (card.dragging) continue;
      const hasInteractiveStatus = (card.active && card.canCancelRun && !card.awaiting) || card.problem;
      if (!hasInteractiveStatus) continue;
      if (card.id === hoveredInteractiveId || card.selected) {
        list.push(card);
      }
    }
    return list;
  }, [active, scene.cards, hoveredInteractiveId, adjusting, connecting, pick]);

  const activeMediaIds = useMemo(() => new Set(activeMediaCards.map(c => c.id)), [activeMediaCards]);
  const activeStatusIds = useMemo(() => new Set(activeStatusCards.map(c => c.id)), [activeStatusCards]);

  const model = useMemo<CanvasSurfaceModel>(() => ({
    active,
    scene,
    picked,
    busy,
    hand,
    pick,
    snap,
    adjusting,
    connecting,
    freshIds,
    labels,
    pendingConnection,
    toolbarCard,
    renamingCard,
    selectedEdge,
    activeMediaCards,
    activeStatusCards,
    activeMediaIds,
    activeStatusIds,
    toolbarReservedWidth,
  }), [
    active,
    scene,
    picked,
    busy,
    hand,
    pick,
    snap,
    adjusting,
    connecting,
    freshIds,
    labels,
    pendingConnection,
    toolbarCard,
    renamingCard,
    selectedEdge,
    activeMediaCards,
    activeStatusCards,
    activeMediaIds,
    activeStatusIds,
    toolbarReservedWidth,
  ]);

  const latestModelRef = useRef(model);
  latestModelRef.current = model;

  const callbacksRef = useRef({
    canConnectNodes,
    onEffect,
    onAspectUrl,
    onDurationUrl,
    onErrorUrl,
    onRecoveredUrl,
  });
  callbacksRef.current = {
    canConnectNodes,
    onEffect,
    onAspectUrl,
    onDurationUrl,
    onErrorUrl,
    onRecoveredUrl,
  };

  useImperativeHandle(ref, () => ({
    triggerArrival: (originWorld, scale) => controllerRef.current?.triggerArrival(originWorld, scale),
    triggerPerspectiveFeedback: (nodeId, kind) => controllerRef.current?.triggerPerspectiveFeedback(nodeId, kind),
    holdPerspective: nodeId => controllerRef.current?.holdPerspective(nodeId),
    cancelGesture: () => controllerRef.current?.cancelGesture() ?? false,
    clearImageErrors: () => controllerRef.current?.clearImageErrors(),
  }), []);

  useLayoutEffect(() => {
    const stageEl = stageElRef.current;
    const canvasEl = canvasElRef.current;
    if (!stageEl || !canvasEl) return;

    const stableCallbacks: CanvasSurfaceCallbacks = {
      canConnectNodes: (anchor, targetId) => callbacksRef.current.canConnectNodes(anchor, targetId),
      onEffect: effect => callbacksRef.current.onEffect(effect),
      onAspectUrl: (url, aspect) => callbacksRef.current.onAspectUrl(url, aspect),
      onDurationUrl: (url, seconds) => callbacksRef.current.onDurationUrl(url, seconds),
      onErrorUrl: url => callbacksRef.current.onErrorUrl(url),
      onRecoveredUrl: url => callbacksRef.current.onRecoveredUrl(url),
      onInteractiveHoverChange: nodeId => setHoveredInteractiveId(prev => (prev === nodeId ? prev : nodeId)),
    };

    const controller = new CanvasSurfaceController(
      stageEl,
      canvasEl,
      camera,
      {
        toolbarAnchor: () => toolbarAnchorRef.current,
        renameAnchor: () => renameAnchorRef.current,
        edgeAnchor: () => edgeAnchorRef.current,
        cardOverlayEl: nodeId => cardOverlayElsRef.current.get(nodeId),
      },
      latestModelRef.current,
      stableCallbacks,
      logoMarkSvg,
    );
    controllerRef.current = controller;
    return () => {
      controllerRef.current = undefined;
      controller.dispose();
    };
  }, [camera, gpuRecoveryRev]);

  useLayoutEffect(() => {
    controllerRef.current?.sync(model);
  }, [model]);

  useLayoutEffect(() => {
    if (themeRevision > 0) controllerRef.current?.updateTheme();
  }, [themeRevision]);

  useLayoutEffect(() => {
    const tb = toolbarElRef.current;
    if (!tb || !toolbarCard) {
      setToolbarReservedWidth(undefined);
      return;
    }
    const sync = () => {
      const next = tb.offsetWidth;
      setToolbarReservedWidth(prev => (prev === next ? prev : next));
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(tb);
    return () => observer.disconnect();
  }, [toolbarCard]);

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
      onPointerDown={event => controllerRef.current?.handlePointerDown(event.nativeEvent)}
      onPointerMove={event => controllerRef.current?.handlePointerMove(event.nativeEvent)}
      onPointerUp={event => controllerRef.current?.handlePointerUp(event.nativeEvent, false)}
      onPointerCancel={event => controllerRef.current?.handlePointerUp(event.nativeEvent, true)}
      onPointerLeave={() => controllerRef.current?.handlePointerLeave()}
      onDoubleClick={event => controllerRef.current?.handleDoubleClick(event.nativeEvent)}
      onContextMenu={event => controllerRef.current?.handleContextMenu(event.nativeEvent)}
    >
      <canvas key={gpuRecoveryRev} ref={canvasElRef} className="canvas-stage-canvas" aria-hidden="true" />

      <div className="canvas-stage-overlay-layer">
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
                      initialDuration={card.preview.durationSeconds}
                      waveformSource={card.preview.waveformSource}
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
