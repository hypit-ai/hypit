/**
 * Pure imperative controller for the Single-Canvas workspace surface.
 * Symmetric with `nle/timeline-controller.ts`: owns the rAF draw loop (paused when keep-alive
 * `active === false`), DPR ResizeObserver, non-passive wheel coalescer, pointer FSM,
 * connector/perspective/arrival animations, `CanvasImageCache`, shared `@hypit/media` waveform
 * demand session, zero-flicker post-drop handoff, and imperative DOM overlay anchor syncing.
 */
import {
  applyCanvasOverridesToScene,
  applyGestureToScene,
  connectorAnchorWorld,
  cursorForCanvasHit,
  evaluateTerminalFeedback,
  finishCanvasPointerUp,
  hitTestCanvas,
  isNearRestMotion,
  normalizeWorldRect,
  pointerMotion,
  resolveCanvasContextMenu,
  resolveCanvasDoubleClick,
  resolveCanvasPointerDown,
  resolveCanvasWheel,
  restMotion,
  stepCanvasPointerMove,
  stepSurfaceMotion,
  worldRectToScreen,
  worldToScreen,
  type ActiveCardPerspective,
  type CanvasCardBox,
  type CanvasCardGeometryOverride,
  type CanvasEffect,
  type CanvasGesture,
  type CanvasHitTarget,
  type CanvasInteractionContext,
  type CanvasPointerInput,
  type CanvasSceneCard,
  type CanvasSceneEdge,
  type CanvasSceneSnapshot,
  type CanvasViewport,
  type ConnectorSide,
  type ReceivingFeedbackKind,
  type SurfaceMotion,
  type WorldRect,
  type XYPosition,
} from "@hypit/canvas/board";
import { createPreviewDemandSession, type PreviewDemandSpec } from "../shared/source-preview.js";
import { fullClipWaveformSelection } from "../shared/waveform.js";
import type { CanvasCameraStore } from "./canvas-camera.js";
import { CanvasImageCache } from "./canvas-image-cache.js";
import {
  CanvasRenderer,
  type ArrivalPulse,
  type CanvasRenderLabels,
  type ConnectorGlyphState,
  type LiveConnectionOverlay,
} from "./canvas-renderer.js";
import { readCanvasTheme, type CanvasTheme } from "./canvas-theme.js";

const AUDIO_WAVE_BAR_COUNT = 36;
const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);

export type CanvasOverlayDomBindings = {
  readonly toolbarAnchor: () => HTMLDivElement | null;
  readonly renameAnchor: () => HTMLDivElement | null;
  readonly edgeAnchor: () => HTMLDivElement | null;
  readonly cardOverlayEl: (nodeId: string) => HTMLDivElement | undefined;
};

export type CanvasSurfaceModel = {
  readonly active: boolean;
  readonly scene: CanvasSceneSnapshot;
  readonly picked: readonly string[];
  readonly busy: boolean;
  readonly hand: boolean;
  readonly pick: boolean;
  readonly snap: boolean;
  readonly adjusting: boolean;
  readonly connecting: boolean;
  readonly freshIds: ReadonlySet<string>;
  readonly labels: CanvasRenderLabels;
  readonly pendingConnection?: {
    readonly from: XYPosition;
    readonly to: XYPosition;
    readonly side: ConnectorSide;
  } | undefined;
  readonly toolbarCard?: CanvasSceneCard | undefined;
  readonly renamingCard?: CanvasSceneCard | undefined;
  readonly selectedEdge?: CanvasSceneEdge | undefined;
  readonly activeMediaCards: readonly CanvasSceneCard[];
  readonly activeStatusCards: readonly CanvasSceneCard[];
  readonly activeMediaIds: ReadonlySet<string>;
  readonly activeStatusIds: ReadonlySet<string>;
  readonly toolbarReservedWidth?: number | undefined;
};

export type CanvasSurfaceCallbacks = {
  readonly canConnectNodes: (anchor: { readonly id: string; readonly side: ConnectorSide }, targetId: string) => boolean;
  readonly onEffect: (effect: CanvasEffect) => void;
  readonly onAspectUrl: (url: string, aspect: number) => void;
  readonly onDurationUrl: (url: string, durationSeconds: number) => void;
  readonly onErrorUrl: (url: string) => void;
  readonly onRecoveredUrl: (url: string) => void;
  readonly onInteractiveHoverChange: (nodeId: string | undefined) => void;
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

export class CanvasSurfaceController {
  readonly #stageEl: HTMLDivElement;
  readonly #canvasEl: HTMLCanvasElement;
  readonly #camera: CanvasCameraStore;
  readonly #dom: CanvasOverlayDomBindings;
  readonly #callbacks: CanvasSurfaceCallbacks;
  readonly #renderer: CanvasRenderer;
  readonly #images: CanvasImageCache;
  readonly #waveformDemand: ReturnType<typeof createPreviewDemandSession>;
  readonly #resizeObserver: ResizeObserver;
  readonly #unsubscribeCamera: () => void;

  #model: CanvasSurfaceModel;
  #liveScene: CanvasSceneSnapshot;
  #theme: CanvasTheme;
  #dpr = 1;
  #width = 0;
  #height = 0;
  #rafId = 0;
  #wheelFrameId = 0;
  #pendingWheelViewport: CanvasViewport | undefined;
  #wheelCommitTimer = 0;
  #settledOverrideTimer = 0;
  #settledOverrides = new Map<string, CanvasCardGeometryOverride>();

  #gesture: CanvasGesture = { kind: "idle" };
  #activePointerId: number | null = null;
  #hoveredHit: CanvasHitTarget = { kind: "pane" };
  #hoveredInteractiveId: string | undefined;
  #connectorAnim: ConnectorAnimState | undefined;
  #perspective: PerspectiveControllerState = { mode: "idle" };
  #arrival: ArrivalPulse | undefined;
  #freshStartedAt = new Map<string, number>();
  #lastWaveformSignature = "";
  #disposed = false;

  readonly #onWindowResize = () => this.#syncSize();
  readonly #onWindowBlur = () => {
    if (this.#gesture.kind !== "idle") this.cancelGesture();
  };
  readonly #onWheel = (event: WheelEvent) => this.#handleWheel(event);
  readonly #renderTick = (now: number) => this.#renderNow(now);

  constructor(
    stageEl: HTMLDivElement,
    canvasEl: HTMLCanvasElement,
    camera: CanvasCameraStore,
    dom: CanvasOverlayDomBindings,
    initialModel: CanvasSurfaceModel,
    callbacks: CanvasSurfaceCallbacks,
    logoMarkSvg = "",
  ) {
    this.#stageEl = stageEl;
    this.#canvasEl = canvasEl;
    this.#camera = camera;
    this.#dom = dom;
    this.#model = initialModel;
    this.#callbacks = callbacks;
    this.#liveScene = initialModel.scene;
    this.#theme = readCanvasTheme(stageEl);

    this.#renderer = new CanvasRenderer(logoMarkSvg);
    this.#images = new CanvasImageCache({
      onChange: () => this.scheduleDraw(),
      onAspect: (url, aspect) => this.#callbacks.onAspectUrl(url, aspect),
      onDuration: (url, seconds) => this.#callbacks.onDurationUrl(url, seconds),
      onError: url => this.#callbacks.onErrorUrl(url),
      onRecovered: url => this.#callbacks.onRecoveredUrl(url),
    });
    this.#waveformDemand = createPreviewDemandSession(() => this.scheduleDraw());

    this.#syncFreshIds(initialModel.freshIds);
    this.#syncSize();

    this.#resizeObserver = new ResizeObserver(() => this.#syncSize());
    this.#resizeObserver.observe(stageEl);
    window.addEventListener("resize", this.#onWindowResize, { passive: true });
    window.addEventListener("blur", this.#onWindowBlur);
    stageEl.addEventListener("wheel", this.#onWheel, { passive: false });

    this.#unsubscribeCamera = camera.subscribe(() => {
      this.#syncDomOverlayPositions();
      this.scheduleDraw();
    });

    this.#camera.setCardBoxes(toCardBoxes(this.#liveScene));
    this.#syncDomOverlayPositions();
    this.#updateCursor();
    this.scheduleDraw();
  }

  sync(next: CanvasSurfaceModel): void {
    if (this.#disposed) return;
    const wasActive = this.#model.active;
    const baseSceneChanged = next.scene !== this.#model.scene;
    this.#model = next;

    if (baseSceneChanged && this.#settledOverrides.size > 0) {
      this.#clearSettledOverrides();
    }

    if (!next.active) {
      if (wasActive) {
        if (this.#gesture.kind !== "idle") this.cancelGesture();
        this.#stopAnimationLoop();
        this.#clearWaveformDemand();
      }
      this.#rebuildLiveScene();
      return;
    }

    this.#syncFreshIds(next.freshIds);
    this.#rebuildLiveScene();
    this.#syncDomOverlayPositions();
    this.#updateCursor();
    if (!wasActive) {
      this.#theme = readCanvasTheme(this.#stageEl);
      this.#syncSize();
    }
    this.scheduleDraw();
  }

  updateTheme(): void {
    if (this.#disposed) return;
    this.#theme = readCanvasTheme(this.#stageEl);
    this.scheduleDraw();
  }

  clearImageErrors(): void {
    this.#images.clearErrors();
  }

  triggerArrival(originWorld: XYPosition, scale = 1): void {
    this.#arrival = { originWorld, startedAt: performance.now(), scale };
    this.scheduleDraw();
  }

  triggerPerspectiveFeedback(nodeId: string, kind: ReceivingFeedbackKind): void {
    const curr = this.#perspective;
    const from = (curr.mode === "tracking" || curr.mode === "holding" || curr.mode === "settling") && curr.nodeId === nodeId
      ? curr.motion
      : restMotion;
    this.#perspective = {
      mode: "feedback",
      nodeId,
      kind,
      from,
      startedAt: performance.now(),
    };
    this.scheduleDraw();
  }

  holdPerspective(nodeId: string): void {
    const curr = this.#perspective;
    if (curr.mode === "tracking" && curr.nodeId === nodeId) {
      this.#perspective = {
        mode: "holding",
        nodeId,
        motion: curr.motion,
        receiving: curr.receiving,
      };
      this.scheduleDraw();
    }
  }

  cancelGesture(): boolean {
    const prev = this.#gesture;
    if (prev.kind === "idle") return false;
    if (this.#activePointerId !== null) {
      try { this.#stageEl.releasePointerCapture(this.#activePointerId); } catch {}
      this.#activePointerId = null;
    }
    this.#gesture = { kind: "idle" };
    this.#clearSettledOverrides();
    this.#rebuildLiveScene();
    this.#syncDomOverlayPositions();
    if (prev.kind === "node-drag" && prev.started) this.#callbacks.onEffect({ kind: "node.dragCancel" });
    if (prev.kind === "node-resize" && prev.started) this.#callbacks.onEffect({ kind: "node.resizeCancel" });
    if (prev.kind === "connect") {
      const pState = this.#perspective;
      if (pState.mode === "tracking") {
        this.#perspective = { mode: "settling", nodeId: pState.nodeId, motion: pState.motion, receiving: false };
      }
      this.#callbacks.onEffect({ kind: "connect.cancel" });
    }
    this.#updateCursor();
    this.scheduleDraw();
    return true;
  }

  handlePointerDown(event: PointerEvent): void {
    if (this.#disposed || !this.#model.active) return;
    const input = this.#toPointerInput(event);
    const result = resolveCanvasPointerDown(this.#buildInteractionContext(), input);
    this.#gesture = result.gesture;
    this.#hoveredHit = result.hit;
    if (result.gesture.kind !== "idle") {
      this.#activePointerId = event.pointerId;
      try { this.#stageEl.setPointerCapture(event.pointerId); } catch {}
    }
    if (result.gesture.kind === "connect") {
      this.#connectorAnim = undefined;
    }
    this.#dispatchEffects(result.effects);
    this.#updateCursor();
    this.scheduleDraw();
  }

  handlePointerMove(event: PointerEvent): void {
    if (this.#disposed || !this.#model.active) return;
    const input = this.#toPointerInput(event);
    const gesture = this.#gesture;

    if (gesture.kind !== "idle") {
      const stepped = stepCanvasPointerMove(this.#buildInteractionContext(), gesture, input);
      this.#gesture = stepped.gesture;

      if (stepped.gesture.kind === "node-drag" || stepped.gesture.kind === "node-resize") {
        this.#rebuildLiveScene();
        this.#syncDomOverlayPositions();
      } else if (stepped.gesture.kind === "connect") {
        this.#updateConnectPerspective(stepped.gesture, input.localX, input.localY);
      }

      this.#dispatchEffects(stepped.effects);
      this.#updateCursor();
      this.scheduleDraw();
      return;
    }

    const prevHit = this.#hoveredHit;
    const hit = hitTestCanvas(this.#liveScene, this.#camera.getViewport(), input.localX, input.localY, {
      hand: this.#model.hand,
      pick: this.#model.pick,
      connecting: this.#model.connecting,
      adjusting: this.#model.adjusting,
    });
    this.#hoveredHit = hit;
    this.#updateConnectorGlyphHover(hit, input.localX, input.localY);
    this.#updateInteractiveHover(hit);
    this.#updateCursor();

    const hitChanged =
      prevHit.kind !== hit.kind
      || ("nodeId" in prevHit && "nodeId" in hit && prevHit.nodeId !== hit.nodeId)
      || ("edgeId" in prevHit && "edgeId" in hit && prevHit.edgeId !== hit.edgeId)
      || ("side" in prevHit && "side" in hit && prevHit.side !== hit.side);
    if (hitChanged) this.scheduleDraw();
  }

  handlePointerUp(event: PointerEvent, cancelled: boolean): void {
    if (this.#disposed) return;
    const gesture = this.#gesture;
    if (gesture.kind === "idle") return;
    if (this.#activePointerId === event.pointerId) {
      this.#activePointerId = null;
      try { this.#stageEl.releasePointerCapture(event.pointerId); } catch {}
    }

    if (cancelled) {
      this.cancelGesture();
      return;
    }

    const input = this.#toPointerInput(event);
    const finished = finishCanvasPointerUp(this.#buildInteractionContext(), gesture, input);
    this.#gesture = finished.gesture;

    // Hold committed drag/resize positions locally until React delivers the updated baseScene
    // (eliminates 1-frame snap-back flicker on pointerup).
    this.#clearSettledOverrides();
    for (const effect of finished.effects) {
      if (effect.kind === "node.dragCommit") {
        for (const move of effect.moves) {
          this.#settledOverrides.set(move.id, { x: move.x, y: move.y, dragging: false });
        }
      } else if (effect.kind === "node.resizeCommit") {
        this.#settledOverrides.set(effect.nodeId, { width: effect.width, height: effect.height, dragging: false });
      }
    }
    if (this.#settledOverrides.size > 0) {
      this.#settledOverrideTimer = window.setTimeout(() => {
        if (this.#settledOverrides.size > 0) {
          this.#clearSettledOverrides();
          this.#rebuildLiveScene();
          this.#syncDomOverlayPositions();
          this.scheduleDraw();
        }
      }, 400);
    }

    this.#rebuildLiveScene();
    this.#syncDomOverlayPositions();

    if (gesture.kind === "connect") {
      const hasCardDrop = finished.effects.some(e => e.kind === "connect.dropOnCard");
      if (!hasCardDrop && this.#perspective.mode === "tracking") {
        const curr = this.#perspective;
        this.#perspective = { mode: "settling", nodeId: curr.nodeId, motion: curr.motion, receiving: false };
      }
    }

    this.#dispatchEffects(finished.effects);
    this.#updateCursor();
    this.scheduleDraw();
  }

  handlePointerLeave(): void {
    if (this.#disposed || this.#gesture.kind !== "idle") return;
    const prev = this.#hoveredHit;
    this.#hoveredHit = { kind: "pane" };
    if (this.#connectorAnim?.hovered) {
      this.#connectorAnim.hovered = false;
      this.#connectorAnim.targetDx = this.#connectorAnim.side === "source" ? 22 : -22;
      this.#connectorAnim.targetDy = 0;
      this.#connectorAnim.lastTime = performance.now();
    }
    if (this.#hoveredInteractiveId !== undefined) {
      this.#hoveredInteractiveId = undefined;
      this.#callbacks.onInteractiveHoverChange(undefined);
    }
    this.#updateCursor();
    if (prev.kind !== "pane") this.scheduleDraw();
  }

  handleDoubleClick(event: MouseEvent): void {
    if (this.#disposed || !this.#model.active) return;
    const rect = this.#stageEl.getBoundingClientRect();
    const effects = resolveCanvasDoubleClick(this.#buildInteractionContext(), {
      localX: event.clientX - rect.left,
      localY: event.clientY - rect.top,
      clientX: event.clientX,
      clientY: event.clientY,
    });
    if (effects.length > 0) {
      event.preventDefault();
      this.#dispatchEffects(effects);
    }
  }

  handleContextMenu(event: MouseEvent): void {
    if (this.#disposed || !this.#model.active) return;
    const rect = this.#stageEl.getBoundingClientRect();
    const effects = resolveCanvasContextMenu(this.#buildInteractionContext(), {
      localX: event.clientX - rect.left,
      localY: event.clientY - rect.top,
      clientX: event.clientX,
      clientY: event.clientY,
    });
    if (effects.length > 0) {
      event.preventDefault();
      this.#dispatchEffects(effects);
    }
  }

  scheduleDraw(): void {
    if (this.#disposed || !this.#model.active) return;
    if (this.#rafId === 0) {
      this.#rafId = requestAnimationFrame(this.#renderTick);
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#stopAnimationLoop();
    this.#clearSettledOverrides();
    window.clearTimeout(this.#wheelCommitTimer);
    this.#resizeObserver.disconnect();
    window.removeEventListener("resize", this.#onWindowResize);
    window.removeEventListener("blur", this.#onWindowBlur);
    this.#stageEl.removeEventListener("wheel", this.#onWheel);
    this.#unsubscribeCamera();
    this.#waveformDemand.dispose();
    this.#images.dispose();
    this.#renderer.dispose();
  }

  #stopAnimationLoop(): void {
    if (this.#rafId !== 0) {
      cancelAnimationFrame(this.#rafId);
      this.#rafId = 0;
    }
    if (this.#wheelFrameId !== 0) {
      cancelAnimationFrame(this.#wheelFrameId);
      this.#wheelFrameId = 0;
    }
    this.#pendingWheelViewport = undefined;
  }

  #clearSettledOverrides(): void {
    window.clearTimeout(this.#settledOverrideTimer);
    this.#settledOverrideTimer = 0;
    this.#settledOverrides.clear();
  }

  #clearWaveformDemand(): void {
    if (this.#lastWaveformSignature !== "") {
      this.#lastWaveformSignature = "";
      this.#waveformDemand.sync([]);
    }
  }

  #rebuildLiveScene(): void {
    if (this.#gesture.kind === "node-drag" || this.#gesture.kind === "node-resize") {
      this.#liveScene = applyGestureToScene(this.#model.scene, this.#gesture);
    } else if (this.#settledOverrides.size > 0) {
      this.#liveScene = applyCanvasOverridesToScene(this.#model.scene, this.#settledOverrides);
    } else {
      this.#liveScene = this.#model.scene;
    }
    this.#camera.setCardBoxes(toCardBoxes(this.#liveScene));
  }

  #syncSize(): void {
    if (this.#disposed) return;
    const rect = this.#stageEl.getBoundingClientRect();
    const width = Math.max(0, Math.round(rect.width));
    const height = Math.max(0, Math.round(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.#dpr = dpr;
    this.#width = width;
    this.#height = height;
    const physW = Math.max(1, Math.round(width * dpr));
    const physH = Math.max(1, Math.round(height * dpr));
    if (this.#canvasEl.width !== physW || this.#canvasEl.height !== physH) {
      this.#canvasEl.width = physW;
      this.#canvasEl.height = physH;
    }
    this.#camera.setSurfaceSize(width, height);
    this.#syncDomOverlayPositions();
    this.scheduleDraw();
  }

  #syncFreshIds(freshIds: ReadonlySet<string>): void {
    const now = performance.now();
    for (const id of freshIds) {
      if (!this.#freshStartedAt.has(id)) {
        this.#freshStartedAt.set(id, now);
      }
    }
    for (const id of [...this.#freshStartedAt.keys()]) {
      if (!freshIds.has(id)) {
        this.#freshStartedAt.delete(id);
      }
    }
  }

  #syncDomOverlayPositions(): void {
    const viewport = this.#camera.getViewport();
    const zoom = viewport.zoom;
    const { toolbarCard, renamingCard, selectedEdge, activeMediaCards, activeStatusCards } = this.#model;

    const tbAnchor = this.#dom.toolbarAnchor();
    if (tbAnchor && toolbarCard) {
      const live = this.#liveScene.cardById.get(toolbarCard.id) ?? toolbarCard;
      const sr = worldRectToScreen(viewport, live);
      tbAnchor.style.transform = `translate3d(${(sr.x + sr.width).toFixed(2)}px, ${(sr.y - 6 * zoom).toFixed(2)}px, 0)`;
    }

    const rnAnchor = this.#dom.renameAnchor();
    if (rnAnchor && renamingCard) {
      const live = this.#liveScene.cardById.get(renamingCard.id) ?? renamingCard;
      const sr = worldRectToScreen(viewport, live);
      const x = sr.x + 21 * zoom;
      const y = sr.y - (6 + 24) * zoom;
      const w = Math.max(120, sr.width - 21 * zoom);
      rnAnchor.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)`;
      rnAnchor.style.width = `${w.toFixed(2)}px`;
    }

    const edgeAnchor = this.#dom.edgeAnchor();
    if (edgeAnchor && selectedEdge) {
      const live = this.#liveScene.edgeById.get(selectedEdge.id) ?? selectedEdge;
      const pt = worldToScreen(viewport, live.labelX, live.labelY);
      edgeAnchor.style.transform = `translate3d(${pt.x.toFixed(2)}px, ${pt.y.toFixed(2)}px, 0)`;
    }

    const overlaidIds = new Set<string>();
    for (const card of activeMediaCards) overlaidIds.add(card.id);
    for (const card of activeStatusCards) overlaidIds.add(card.id);

    for (const id of overlaidIds) {
      const el = this.#dom.cardOverlayEl(id);
      const card = this.#liveScene.cardById.get(id);
      if (!el || !card) continue;
      const sr = worldRectToScreen(viewport, card);
      el.style.transform = `translate3d(${sr.x.toFixed(2)}px, ${sr.y.toFixed(2)}px, 0) scale(${zoom})`;
      el.style.width = `${card.width}px`;
      el.style.height = `${card.height}px`;
    }
  }

  #syncVisibleAudioWaveforms(viewport: CanvasViewport): void {
    if (!this.#model.active || this.#width <= 0 || this.#height <= 0) {
      this.#clearWaveformDemand();
      return;
    }
    const overscan = 240;
    const specs: PreviewDemandSpec[] = [];
    const sigParts: string[] = [];
    for (const card of this.#liveScene.cards) {
      if (!card.isAudio || card.visualState !== "media") continue;
      const wf = card.preview?.waveformSource;
      if (!wf) continue;
      const sr = worldRectToScreen(viewport, card);
      if (
        sr.x + sr.width < -overscan
        || sr.x > this.#width + overscan
        || sr.y + sr.height < -overscan
        || sr.y > this.#height + overscan
      ) {
        continue;
      }
      const selection = fullClipWaveformSelection(wf.durationSeconds, AUDIO_WAVE_BAR_COUNT);
      if (selection === undefined) continue;
      specs.push({
        source: {
          projectId: wf.projectId,
          media: wf.media,
          generation: wf.generation,
          ...(wf.version === undefined ? {} : { version: wf.version }),
        },
        selection,
        priority: "waveform",
      });
      sigParts.push(`${wf.projectId}:${wf.media}:${wf.version ?? wf.generation}:${wf.durationSeconds}`);
    }
    const sig = sigParts.join("|");
    if (sig !== this.#lastWaveformSignature) {
      this.#lastWaveformSignature = sig;
      this.#waveformDemand.sync(specs);
    }
  }

  #handleWheel(event: WheelEvent): void {
    if (this.#disposed || !this.#model.active) return;
    const target = event.target as Element | null;
    const zooming = event.metaKey || event.ctrlKey;
    if (target?.closest(".nowheel")) {
      if (zooming) event.preventDefault();
      return;
    }
    event.preventDefault();
    const g = this.#gesture;
    if (g.kind === "connect" || g.kind === "node-drag" || g.kind === "node-resize") return;
    const rect = this.#stageEl.getBoundingClientRect();
    const current = this.#pendingWheelViewport ?? this.#camera.getViewport();
    this.#pendingWheelViewport = resolveCanvasWheel(current, rect.width, rect.height, {
      localX: event.clientX - rect.left,
      localY: event.clientY - rect.top,
      deltaX: event.deltaX,
      deltaY: event.deltaY,
      deltaMode: event.deltaMode,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      shiftKey: event.shiftKey,
    });
    if (this.#wheelFrameId === 0) {
      this.#wheelFrameId = requestAnimationFrame(() => {
        this.#wheelFrameId = 0;
        const next = this.#pendingWheelViewport;
        this.#pendingWheelViewport = undefined;
        if (next && !this.#disposed) {
          this.#camera.setViewportImmediate(next, false);
          window.clearTimeout(this.#wheelCommitTimer);
          this.#wheelCommitTimer = window.setTimeout(() => {
            if (!this.#disposed) {
              this.#callbacks.onEffect({ kind: "viewport.set", viewport: this.#camera.getViewport(), commit: true });
            }
          }, 150);
        }
      });
    }
  }

  #buildInteractionContext(): CanvasInteractionContext {
    return {
      scene: this.#liveScene,
      viewport: this.#camera.getViewport(),
      surfaceWidth: this.#width,
      surfaceHeight: this.#height,
      picked: this.#model.picked,
      busy: this.#model.busy,
      hand: this.#model.hand,
      pick: this.#model.pick,
      snap: this.#model.snap,
      canConnectNodes: this.#callbacks.canConnectNodes,
    };
  }

  #toPointerInput(event: PointerEvent): CanvasPointerInput {
    const rect = this.#stageEl.getBoundingClientRect();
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
  }

  #dispatchEffects(effects: readonly CanvasEffect[]): void {
    for (const effect of effects) {
      if (effect.kind === "viewport.set") {
        this.#camera.setViewportImmediate(effect.viewport, effect.commit);
      }
      this.#callbacks.onEffect(effect);
    }
  }

  #updateInteractiveHover(hit: CanvasHitTarget): void {
    const candidateId =
      hit.kind === "card-body" || hit.kind === "card-title" || hit.kind === "connector" || hit.kind === "resize-grip"
        ? hit.nodeId
        : undefined;
    const card = candidateId !== undefined ? this.#liveScene.cardById.get(candidateId) : undefined;
    const nextInteractive = needsInteractiveCardOverlay(card) ? candidateId : undefined;
    if (nextInteractive !== this.#hoveredInteractiveId) {
      this.#hoveredInteractiveId = nextInteractive;
      this.#callbacks.onInteractiveHoverChange(nextInteractive);
    }
  }

  #updateConnectorGlyphHover(hit: CanvasHitTarget, localX: number, localY: number): void {
    const now = performance.now();
    if (hit.kind === "connector") {
      const card = this.#liveScene.cardById.get(hit.nodeId);
      if (card) {
        const w = connectorAnchorWorld(card, hit.side);
        const anchor = worldToScreen(this.#camera.getViewport(), w.x, w.y);
        const restDx = hit.side === "source" ? 22 : -22;
        const targetDx = hit.side === "source"
          ? clamp(localX - anchor.x, 10, 32)
          : clamp(localX - anchor.x, -32, -10);
        const targetDy = clamp(localY - anchor.y, -28, 28);
        const curr = this.#connectorAnim;
        if (curr && curr.nodeId === hit.nodeId && curr.side === hit.side) {
          curr.targetDx = targetDx;
          curr.targetDy = targetDy;
          curr.hovered = true;
        } else {
          this.#connectorAnim = {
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
        this.scheduleDraw();
        return;
      }
    }
    const curr = this.#connectorAnim;
    if (curr && curr.hovered) {
      curr.targetDx = curr.side === "source" ? 22 : -22;
      curr.targetDy = 0;
      curr.hovered = false;
      curr.lastTime = now;
      this.scheduleDraw();
    }
  }

  #updateConnectPerspective(gesture: Extract<CanvasGesture, { kind: "connect" }>, localX: number, localY: number): void {
    const targetCard = gesture.targetId !== undefined ? this.#liveScene.cardById.get(gesture.targetId) : undefined;
    const curr = this.#perspective;
    if (targetCard) {
      const sBounds = worldRectToScreen(this.#camera.getViewport(), targetCard);
      const targetPose = pointerMotion(sBounds, localX, localY);
      const prevMotion = (curr.mode === "tracking" || curr.mode === "settling") && curr.nodeId === targetCard.id
        ? curr.motion
        : restMotion;
      this.#perspective = {
        mode: "tracking",
        nodeId: targetCard.id,
        motion: prevMotion,
        target: targetPose,
        receiving: gesture.targetValid,
      };
      return;
    }
    if (curr.mode === "tracking") {
      this.#perspective = {
        mode: "settling",
        nodeId: curr.nodeId,
        motion: curr.motion,
        receiving: false,
      };
    }
  }

  #updateCursor(): void {
    const g = this.#gesture;
    const hit = this.#hoveredHit;
    const pickEligible = this.#model.pick && hit.kind === "card-body"
      ? this.#liveScene.cardById.get(hit.nodeId)?.pickRole === "eligible"
      : false;
    this.#stageEl.style.cursor = cursorForCanvasHit(hit, {
      hand: this.#model.hand,
      pick: this.#model.pick,
      pickEligible,
      panning: g.kind === "pan",
      draggingNodes: g.kind === "node-drag" && g.started,
      resizing: g.kind === "node-resize",
      connecting: g.kind === "connect",
    });
  }

  #renderNow(now: number): void {
    this.#rafId = 0;
    if (this.#disposed || !this.#model.active) return;
    if (this.#width <= 0 || this.#height <= 0) return;

    const ctx = this.#canvasEl.getContext("2d");
    if (!ctx) return;

    const viewport = this.#camera.getViewport();
    const g = this.#gesture;
    const m = this.#model;

    this.#syncVisibleAudioWaveforms(viewport);

    let needsNextFrame = false;

    let connectorGlyph: ConnectorGlyphState | undefined;
    const cAnim = this.#connectorAnim;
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
        if (!cAnim.hovered) this.#connectorAnim = undefined;
      } else {
        needsNextFrame = true;
      }
      if (this.#connectorAnim !== undefined) {
        connectorGlyph = {
          nodeId: cAnim.nodeId,
          side: cAnim.side,
          dx: cAnim.dx,
          dy: cAnim.dy,
          hovered: cAnim.hovered,
        };
      }
    }

    let activePerspective: ActiveCardPerspective | undefined;
    const pState = this.#perspective;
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
      this.#perspective = { ...pState, motion: settled ? pState.target : nextMotion };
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
        this.#perspective = { mode: "idle" };
      } else {
        this.#perspective = { ...pState, motion: nextMotion };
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
        this.#perspective = { mode: "idle" };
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

    let arrival = this.#arrival;
    if (arrival !== undefined && now - arrival.startedAt > 2400) {
      this.#arrival = undefined;
      arrival = undefined;
    }

    let liveConnection: LiveConnectionOverlay | undefined;
    if (g.kind === "connect" && g.dragged) {
      const source = g.anchor.side === "source" ? g.startWorld : g.pulledWorld;
      const target = g.anchor.side === "source" ? g.pulledWorld : g.startWorld;
      liveConnection = { sourceX: source.x, sourceY: source.y, targetX: target.x, targetY: target.y };
    }
    let pendingOverlay: LiveConnectionOverlay | undefined;
    if (!liveConnection && m.pendingConnection) {
      const pc = m.pendingConnection;
      const source = pc.side === "source" ? pc.from : pc.to;
      const target = pc.side === "source" ? pc.to : pc.from;
      pendingOverlay = { sourceX: source.x, sourceY: source.y, targetX: target.x, targetY: target.y };
    }

    let marqueeScreen: WorldRect | undefined;
    if (g.kind === "marquee" && g.moved) {
      marqueeScreen = normalizeWorldRect(g.startScreen, g.currentScreen);
    }

    const snapGuides = g.kind === "node-drag" && g.started ? g.guides : [];

    const rendererNeedsMore = this.#renderer.draw(ctx, this.#canvasEl, {
      scene: this.#liveScene,
      viewport,
      viewWidth: this.#width,
      viewHeight: this.#height,
      dpr: this.#dpr,
      now,
      theme: this.#theme,
      images: this.#images,
      labels: m.labels,
      hoveredHit: this.#hoveredHit,
      activeMediaNodeIds: m.activeMediaIds,
      activeStatusNodeIds: m.activeStatusIds,
      toolbarReservedWidth: m.toolbarReservedWidth,
      connectorGlyph,
      liveConnection,
      pendingConnection: pendingOverlay,
      marqueeScreen,
      snapGuides,
      perspective: activePerspective,
      arrival,
      freshStartedAt: this.#freshStartedAt,
      hand: m.hand,
      connecting: m.connecting || g.kind === "connect",
      adjusting: m.adjusting || g.kind === "node-drag" || g.kind === "node-resize",
    });

    if ((needsNextFrame || rendererNeedsMore) && this.#model.active && !this.#disposed) {
      this.#rafId = requestAnimationFrame(this.#renderTick);
    }
  }
}
