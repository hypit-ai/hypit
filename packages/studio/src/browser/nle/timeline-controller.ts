import { waveformPreviewResolution } from "@hypit/media";
import { nleLinkedItems } from "@hypit/nle";
import { clearCanvasTextMetricsCache } from "../shared/canvas-text.js";
import { attachCanvas2dContextRecovery } from "../shared/gpu-context-recovery.js";
import type {
  NleStudioDropDestination,
  NleStudioRenderSegmentsProjection,
  NleStudioTimelineProjection,
} from "@hypit/nle/session/protocol";
import { studioGridPosition } from "@hypit/nle/session/shared";
import {
  canSplitAt,
  createBoundaryDragSession,
  createItemMoveSession,
  createTrackReorderSession,
  directionalSelection,
  findClipsInTimelineRect,
  focusAnchorRect,
  focusedTimelineHit,
  hitTimeline,
  layoutTimeline,
  layoutTracks,
  previewTrims,
  resolveTimelineSiblingBlocks,
  rowAt,
  snapTimelineEdges,
  solveBoundaryStep,
  solveSeekPosition,
  stepTimelineFocus,
  TIMELINE_LABEL_WIDTH,
  TIMELINE_ORIGIN,
  TIMELINE_RULER_HEIGHT,
  TIMELINE_START_PADDING,
  timelineEdits,
  timelineFrameAtX,
  timelineHitCursor,
  timelineHitHandleKey,
  timelinePins,
  timelineWindow,
  type BoundaryChange,
  type BoundaryDraft,
  type ItemDropContinuation,
  type ItemDropIntent,
  type TimelineCursor,
  type TimelineEdits,
  type TimelineFloatingClip,
  type TimelineFocus,
  type TimelineHit,
  type TimelineHitInput,
  type TimelineIndex,
  type TimelineLayout,
  type TimelinePendingSlot,
  type TimelineSnap,
  type TimelineToolMode,
  type TimelineViewport,
  type TrackLayout,
  type TrackReorderState,
  type TransitionRoom,
  type TrimEdge,
} from "@hypit/nle/timeline";
import { isTimelineBracketRowKind, type NleTimelineSceneTrack } from "@hypit/nle/surface";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import { isStudioThemeSwitching } from "../shared/preview-theme.js";
import {
  createPreviewDemandSession,
  createPreviewPrefetchOwner,
  mediaSeconds,
  sampleTime,
  type BackgroundPreviewPrefetch,
  type PreviewDemandSpec,
} from "../shared/source-preview.js";
import type { NleSessionClient } from "./api.js";
import type { MediaDrop } from "./mediaDrag.js";
import type { PlayheadClock } from "./playhead-clock.js";
import { isNleEditingBlocked } from "./shortcuts.js";
import type { TimelineCamera } from "./timeline-camera.js";
import {
  clearTimelineLabelCache,
  collectControls,
  hasVisibleRenderingSegments,
  paintControls,
  paintFloatingClips,
  paintGuides,
  paintPendingSlots,
  paintRenderingSegments,
  paintRow,
  paintRuler,
  type MarqueeBox,
  type PaintViewport,
  type TimelineOverlay,
  type TimelinePaint,
  type VisibleRow,
} from "./timeline-canvas-renderer.js";
import type { TimelineInteraction } from "./timeline-interaction.js";
import { WaveformTileCache } from "./timeline-media-paint.js";
import {
  computeWaveformSpans,
  createClipPictureSampler,
  previewSourceForAudio,
  previewSourceForPicture,
} from "./timeline-preview-sampling.js";
import { readTimelineCanvasTheme, type TimelineCanvasTheme } from "./timeline-theme.js";
import { buildWaveformSelection, type WaveformPaint } from "./waveform-sampling.js";

export type SeekPhase = "scrub" | "commit" | "cancel";

export type TimelineContextMenuRequest = {
  readonly track: string;
  readonly item?: string;
  readonly at: number;
  readonly clientX: number;
  readonly clientY: number;
};

export type TimelineControllerModel = {
  readonly active: boolean;
  readonly reduced: boolean;
  readonly playing: boolean;
  readonly index: TimelineIndex;
  readonly projection: NleStudioTimelineProjection;
  readonly revision: string;
  readonly editVersion: number;
  readonly tracks: readonly NleTimelineSceneTrack[];
  readonly selection: ReadonlySet<string>;
  readonly selectionList: readonly string[];
  readonly selectedTransition: string | undefined;
  readonly selectedCrossfade: string | undefined;
  readonly tool: TimelineToolMode;
  readonly snap: boolean;
  readonly frameGrid: boolean;
  readonly fps: number;
  readonly seekEnd: number;
  readonly frame: number;
  readonly playheadTime: ExactTemporalValue;
  readonly generation: number;
  readonly pictureRoom: ReadonlyMap<string, TransitionRoom> | undefined;
  readonly drop: MediaDrop | undefined;
  readonly pendingSlots: readonly TimelinePendingSlot[];
  readonly renderSegments?: NleStudioRenderSegmentsProjection | undefined;
  readonly transitionLabel: string;
  readonly crossfadeLabel: string;
  readonly highlightedRows: ReadonlySet<string>;
};

export type TimelineControllerCallbacks = {
  readonly onSeek: (frame: number, phase: SeekPhase) => void;
  readonly onSeekActiveChange: (active: boolean) => void;
  readonly onStopPlayback: () => void;
  readonly onSelect: (ids: readonly string[]) => void;
  readonly onSelectTransition: (id: string) => void;
  readonly onSelectCrossfade: (id: string) => void;
  readonly onMove: (intent: ItemDropIntent, continuation?: ItemDropContinuation) => Promise<void>;
  readonly onTrimGesture: (item: string, edge: TrimEdge, at: ExactTemporalValue) => Promise<void>;
  readonly onRoll: (outgoing: string, incoming: string, at: ExactTemporalValue) => Promise<void>;
  readonly onTransitionResize: (id: string, duration: ExactTemporalValue) => Promise<void>;
  readonly onCrossfadeResize: (id: string, duration: ExactTemporalValue) => Promise<void>;
  readonly onSplit: (items: readonly string[], at: number) => void;
  readonly onTrackReorder: (track: string, before: string | undefined) => void;
  readonly onTrackReorderDom: (trackIds: readonly string[], offset: number) => void;
  readonly onEnterComposition: (item: string) => void;
  readonly onOpenContextMenu: (menu: TimelineContextMenuRequest) => void;
  readonly onFocusChange: (focus: TimelineFocus | undefined) => void;
};

const BACKGROUND_PREFETCH_DELAY_MS = 180;
const MAX_BACKGROUND_FILMSTRIP_SAMPLES_PER_CLIP = 240;

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function sameIds(a: readonly string[] | undefined, b: readonly string[]): boolean {
  return a !== undefined && a.length === b.length && a.every((id, i) => id === b[i]);
}

function emptyPaintViewport(): PaintViewport {
  return { width: 0, height: 0, dpr: 1, top: 0, origin: TIMELINE_START_PADDING };
}

/**
 * Pure imperative single Canvas 2D timeline engine host.
 * Owns scroll tracking, hit testing, hover cursors, trim/roll/resize drafts, clip move ghosts,
 * marquee selection, razor cursor, track reordering, logical focus, and debounced background
 * preview prefetching with ZERO React state updates during high-frequency interactions.
 */
export class TimelineSurfaceController {
  readonly #client: NleSessionClient;
  readonly #canvas: HTMLCanvasElement;
  readonly #host: HTMLDivElement;
  readonly #camera: TimelineCamera;
  readonly #headersViewport: HTMLElement | undefined;
  readonly #headersList: HTMLElement | undefined;
  readonly #clock: PlayheadClock;
  readonly #interaction: TimelineInteraction;
  readonly #callbacks: TimelineControllerCallbacks;

  readonly #backing: HTMLCanvasElement;
  readonly #base: CanvasRenderingContext2D;
  readonly #front: CanvasRenderingContext2D;
  readonly #detachFrontRecovery: () => void;
  readonly #detachBackingRecovery: () => void;
  readonly #rowSessions = new Map<string, ReturnType<typeof createPreviewDemandSession>>();
  readonly #overlaySession: ReturnType<typeof createPreviewDemandSession>;
  readonly #prefetch = createPreviewPrefetchOwner();
  readonly #dirtyRows = new Set<string>();
  readonly #samples = new Map<string, WaveformPaint>();
  readonly #waveformTiles = new WaveformTileCache();
  readonly #pendingRowDemands = new Map<string, readonly PreviewDemandSpec[]>();
  #lastRenderPps = Number.NaN;
  #zoomDemandTimer: ReturnType<typeof setTimeout> | undefined;
  #zoomInteracting = false;
  #zoomInteractingTimer: ReturnType<typeof setTimeout> | undefined;

  #model: TimelineControllerModel;
  #theme: TimelineCanvasTheme;
  #view: PaintViewport = emptyPaintViewport();
  #trackLayout: TrackLayout;
  #edits: TimelineEdits;
  #layout: TimelineLayout = [];
  #visibleRows: VisibleRow[] = [];
  #controls: ReturnType<typeof collectControls> = [];

  #modelDirty = true;
  #full = true;
  #overlayDirty = true;
  #raf = 0;
  #previousPlayheadX: number | undefined;

  // Imperative high-frequency interaction state (zero React setState)
  #hoverHandle: string | undefined;
  #cursor: TimelineCursor = "default";
  #boundaryDraft: BoundaryDraft | undefined;
  #pendingBoundaries: BoundaryChange[] = [];
  #activeMove: {
    readonly ids: ReadonlySet<string>;
    readonly floating: readonly TimelineFloatingClip[];
    readonly snapFrame: number | undefined;
    readonly intent: ItemDropIntent | undefined;
  } | undefined;
  #resolvedDropKey: string | undefined;
  #resolvedDropValue: NleStudioDropDestination | undefined;
  #dropResolveRaf = 0;
  #submittedMoves: { readonly floating: readonly TimelineFloatingClip[] }[] = [];
  #marquee: MarqueeBox | undefined;
  #cutCursor: { readonly track: string; readonly frame: number } | undefined;
  #seekSnapped = false;
  #reorder: (TrackReorderState & { readonly trackIds: ReadonlySet<string> }) | undefined;
  #focus: TimelineFocus | undefined;

  #prefetchTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #resizeObserver: ResizeObserver;
  readonly #unsubscribeClock: () => void;
  readonly #unsubscribeCamera: () => void;
  readonly #unsubscribeCameraZoom: () => void;
  #disposed = false;

  constructor(
    client: NleSessionClient,
    canvas: HTMLCanvasElement,
    host: HTMLDivElement,
    camera: TimelineCamera,
    clock: PlayheadClock,
    interaction: TimelineInteraction,
    initialModel: TimelineControllerModel,
    callbacks: TimelineControllerCallbacks,
    headersViewport?: HTMLElement,
    headersList?: HTMLElement,
  ) {
    this.#client = client;
    this.#canvas = canvas;
    this.#host = host;
    this.#camera = camera;
    this.#headersViewport = headersViewport;
    this.#headersList = headersList;
    this.#clock = clock;
    this.#interaction = interaction;
    this.#model = initialModel;
    this.#callbacks = callbacks;

    this.#backing = document.createElement("canvas");
    this.#base = this.#backing.getContext("2d")!;
    this.#front = canvas.getContext("2d")!;
    this.#detachFrontRecovery = attachCanvas2dContextRecovery(canvas);
    this.#detachBackingRecovery = attachCanvas2dContextRecovery(this.#backing);
    this.#theme = readTimelineCanvasTheme(canvas);
    this.#overlaySession = createPreviewDemandSession(() => {
      this.#overlayDirty = true;
      this.#schedule();
    });

    this.#trackLayout = layoutTracks(initialModel.tracks, host.clientHeight);
    this.#edits = this.#buildEdits();

    this.#resizeObserver = new ResizeObserver(this.#onViewportResize);
    this.#resizeObserver.observe(host);
    host.addEventListener("pointermove", this.#onHostPointerMove);
    host.addEventListener("pointerleave", this.#onHostPointerLeave);
    host.addEventListener("pointerdown", this.#onHostPointerDown);
    host.addEventListener("dblclick", this.#onHostDoubleClick);
    host.addEventListener("keydown", this.#onHostKeyDown);
    host.addEventListener("blur", this.#onHostBlur);
    window.addEventListener("resize", this.#onViewportResize);
    document.fonts.addEventListener("loadingdone", this.#onFontsDone);
    this.#unsubscribeClock = clock.subscribe(this.#onClockTick);
    this.#unsubscribeCameraZoom = camera.subscribeZoom(this.#onCameraZoom);
    this.#unsubscribeCamera = camera.subscribe(this.#onCameraChange);

    this.#syncHeaderScroll(this.#camera.getScrollTop(), this.#host.clientHeight);
    this.#syncInteractiveSurface();
    this.#schedule();
  }

  /** Sync low-frequency React model updates into the imperative surface. */
  sync(next: TimelineControllerModel): void {
    const prev = this.#model;
    const compositionChanged = prev.index.scene.composition !== next.index.scene.composition;
    const editChanged = compositionChanged || prev.editVersion !== next.editVersion;

    if (editChanged) {
      this.#pendingBoundaries = [];
      this.#submittedMoves = [];
      this.#cutCursor = undefined;
      this.#cancelDropResolve();
    }
    if (compositionChanged || !next.active) {
      this.#setFocus(undefined);
    }
    if (next.tool !== "cut" && this.#cutCursor !== undefined) {
      this.#cutCursor = undefined;
      this.#overlayDirty = true;
    }

    this.#model = next;
    this.#modelDirty = true;
    this.#full = true;
    this.#overlayDirty = true;
    this.#syncHeaderScroll(this.#camera.getScrollTop(), this.#host.clientHeight);
    this.#syncInteractiveSurface();
    this.#schedule();
    this.#schedulePrefetch();
  }

  updateTheme(): void {
    this.#theme = readTimelineCanvasTheme(this.#canvas);
    this.#full = true;
    this.#overlayDirty = true;
    this.#schedule();
  }

  /** Resolve a context menu open triggered by Base UI ContextMenu (pointer right-click or keyboard). */
  resolveContextMenu(event: Event): TimelineContextMenuRequest | undefined {
    const point = event instanceof MouseEvent ? event : "touches" in event ? (event as TouchEvent).touches[0] : undefined;
    const keyboard = !point || (event instanceof MouseEvent && event.button === 0 && !event.ctrlKey);
    if (keyboard && this.#focus !== undefined) {
      this.#ensureLayout();
      const hit = focusedTimelineHit(this.#layout, this.#focus);
      const rect = focusAnchorRect(this.#layout, this.#focus, this.#camera.getPixels(), this.#clock.read());
      if (!hit || !("row" in hit) || hit.row.track.locked || rect === undefined) return undefined;
      this.#interaction.cancel();
      const bounds = this.#host.getBoundingClientRect();
      const item = "clip" in hit ? hit.clip.item.id : undefined;
      return {
        track: hit.row.track.id,
        at: 0,
        ...(item === undefined ? {} : { item }),
        clientX: bounds.left + rect.left - this.#camera.getScrollLeft() + (rect.right - rect.left) / 2,
        clientY: bounds.top + rect.bottom - this.#camera.getScrollTop(),
      };
    }
    if (!point) return undefined;
    const hit = this.#hitAtClient(point.clientX, point.clientY);
    if (!hit || !("row" in hit) || hit.row.track.locked || isTimelineBracketRowKind(hit.row.track.kind)) return undefined;
    this.#interaction.cancel();
    const bounds = this.#host.getBoundingClientRect();
    const localX = point.clientX - bounds.left;
    const at = hit.kind !== "track"
      ? Math.max(0, Math.floor(timelineFrameAtX(localX, this.#camera.getScrollLeft(), this.#camera.getPixels())))
      : 0;
    const item = "clip" in hit ? hit.clip.item.id : undefined;
    return {
      track: hit.row.track.id,
      at,
      ...(item === undefined ? {} : { item }),
      clientX: point.clientX,
      clientY: point.clientY,
    };
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#unsubscribeClock();
    this.#unsubscribeCamera();
    this.#unsubscribeCameraZoom();
    this.#detachFrontRecovery();
    this.#detachBackingRecovery();
    this.#resizeObserver.disconnect();
    this.#host.removeEventListener("pointermove", this.#onHostPointerMove);
    this.#host.removeEventListener("pointerleave", this.#onHostPointerLeave);
    this.#host.removeEventListener("pointerdown", this.#onHostPointerDown);
    this.#host.removeEventListener("dblclick", this.#onHostDoubleClick);
    this.#host.removeEventListener("keydown", this.#onHostKeyDown);
    this.#host.removeEventListener("blur", this.#onHostBlur);
    window.removeEventListener("resize", this.#onViewportResize);
    document.fonts.removeEventListener("loadingdone", this.#onFontsDone);
    if (this.#raf) cancelAnimationFrame(this.#raf);
    this.#cancelDropResolve();
    this.#clearPrefetch();
    if (this.#zoomDemandTimer !== undefined) {
      clearTimeout(this.#zoomDemandTimer);
      this.#zoomDemandTimer = undefined;
    }
    if (this.#zoomInteractingTimer !== undefined) {
      clearTimeout(this.#zoomInteractingTimer);
      this.#zoomInteractingTimer = undefined;
    }
    this.#pendingRowDemands.clear();
    this.#waveformTiles.clear();
    this.#prefetch.dispose();
    if (this.#interaction.surface?.viewport === this.#host) {
      this.#interaction.surface = undefined;
    }
    this.#host.style.cursor = "";
    this.#callbacks.onTrackReorderDom([], 0);
    for (const session of this.#rowSessions.values()) session.dispose();
    this.#rowSessions.clear();
    this.#overlaySession.dispose();
    this.#backing.width = this.#backing.height = 0;
  }

  // --- Internal geometry & state derivation ---

  #syncInteractiveSurface(): void {
    if (!this.#model.active) {
      if (this.#interaction.surface?.viewport === this.#host) this.#interaction.surface = undefined;
      return;
    }
    const self = this;
    this.#interaction.surface = {
      viewport: this.#host,
      getHitInput: () => self.#buildHitInput(),
      getTracks: () => {
        self.#ensureLayout();
        return self.#trackLayout;
      },
      getEdits: () => {
        self.#ensureLayout();
        return self.#edits;
      },
      get pixels() { return self.#camera.getPixels(); },
      get frameGrid() { return self.#model.frameGrid; },
      get snap() { return self.#model.snap; },
    };
  }

  #pendingFloatingMap(): Map<string, TimelineFloatingClip> {
    const map = new Map<string, TimelineFloatingClip>();
    for (const move of this.#submittedMoves) {
      for (const item of move.floating) {
        if (!this.#model.index.items.has(item.id)) continue;
        map.set(item.id, { ...item, pending: true });
      }
    }
    return map;
  }

  #allFloatingClips(): TimelineFloatingClip[] {
    if (this.#submittedMoves.length === 0 && this.#activeMove === undefined) return [];
    const map = this.#pendingFloatingMap();
    for (const item of this.#activeMove?.floating ?? []) map.set(item.id, item);
    return [...map.values()];
  }

  #movingSet(): Set<string> {
    if (this.#submittedMoves.length === 0 && this.#activeMove === undefined) return new Set();
    const set = new Set<string>();
    for (const move of this.#submittedMoves) {
      for (const item of move.floating) {
        if (this.#model.index.items.has(item.id)) set.add(item.id);
      }
    }
    for (const id of this.#activeMove?.ids ?? []) set.add(id);
    return set;
  }

  #buildEdits(): TimelineEdits {
    const shifted = new Set<string>();
    let shift = 0;
    for (const slot of this.#model.pendingSlots) {
      if (slot.shifted && slot.shifted.length > 0) {
        for (const id of slot.shifted) shifted.add(id);
        shift = slot.durationFrames;
      }
    }
    return timelineEdits(this.#model.index, this.#pendingBoundaries, this.#boundaryDraft?.change, shifted, shift);
  }

  #editTime(position: number): ExactTemporalValue {
    const pendingTrims = this.#pendingBoundaries.flatMap(previewTrims);
    return pendingTrims.findLast(trim => trim.position === position)?.at
      ?? this.#model.index.time.at(position, this.#model.frame, this.#model.playheadTime);
  }

  #quantize(value: number): number {
    return studioGridPosition(value, this.#model.index.scene.editRate, this.#model.frameGrid);
  }

  #liveViewport(): TimelineViewport {
    const width = Math.max(0, this.#host.clientWidth - TIMELINE_LABEL_WIDTH);
    const height = this.#host.clientHeight;
    return {
      left: this.#camera.getScrollLeft() - TIMELINE_START_PADDING,
      top: this.#camera.getScrollTop(),
      width,
      height,
    };
  }

  #ensureLayout(): void {
    const viewport = this.#liveViewport();
    const scrollLeft = this.#camera.getScrollLeft();
    const scrollTop = this.#camera.getScrollTop();
    if (!this.#modelDirty && this.#layout.length === this.#model.tracks.length) {
      // If viewport scrolled significantly since last layout build, rebuild layout cleanly.
      const prevLeft = -this.#view.origin;
      if (Math.abs(scrollLeft - TIMELINE_START_PADDING - prevLeft) < 1
        && Math.abs(scrollTop - this.#view.top) < 1
        && Math.abs(viewport.width - this.#view.width) < 1
        && Math.abs(viewport.height - this.#view.height) < 1) {
        return;
      }
    }
    this.#trackLayout = layoutTracks(this.#model.tracks, viewport.height);
    this.#edits = this.#buildEdits();
    const moving = this.#movingSet();
    const submitted = this.#pendingFloatingMap().keys();
    const transitionDrop = this.#model.drop?.transitionCut;
    const pins = timelinePins(
      this.#edits,
      this.#model.selection,
      moving,
      submitted,
      this.#model.drop?.item,
      this.#model.selectedTransition,
      this.#model.selectedCrossfade,
      transitionDrop?.transition,
      this.#focus,
    );
    const handles = this.#model.tool === "select"
      && this.#model.pendingSlots.length === 0
      && this.#activeMove === undefined;
    this.#layout = layoutTimeline(
      this.#trackLayout,
      this.#edits,
      pins,
      viewport,
      this.#camera.getPixels(),
      this.#zoomInteracting,
      {
        projection: this.#model.projection,
        selection: this.#model.selection,
        moving,
        pending: this.#pendingBoundaries,
        handles,
        transition: this.#model.selectedTransition,
        crossfade: this.#model.selectedCrossfade,
      },
    );
    this.#modelDirty = false;
  }

  #buildHitInput(): TimelineHitInput {
    this.#ensureLayout();
    const pending = this.#pendingFloatingMap();
    return {
      layout: this.#layout,
      pixels: this.#camera.getPixels(),
      clientWidth: this.#host.clientWidth,
      clientHeight: this.#host.clientHeight,
      scrollLeft: this.#camera.getScrollLeft(),
      scrollTop: this.#camera.getScrollTop(),
      ...(pending.size > 0 ? { pending } : {}),
    };
  }

  #hitAtClient(clientX: number, clientY: number): TimelineHit {
    const bounds = this.#host.getBoundingClientRect();
    return hitTimeline(this.#buildHitInput(), clientX - bounds.left, clientY - bounds.top, this.#clock.read());
  }

  #frameAtClient(clientX: number, altKey: boolean): number {
    const bounds = this.#host.getBoundingClientRect();
    const pixels = this.#camera.getPixels();
    const raw = timelineFrameAtX(clientX - bounds.left, this.#camera.getScrollLeft(), pixels);
    return (this.#model.snap && !altKey
      ? snapTimelineEdges([raw], this.#model.frame, this.#model.index.boundaries, pixels)
      : undefined)?.frame ?? this.#quantize(raw);
  }

  #setCursor(cursor: TimelineCursor): void {
    if (cursor === this.#cursor) return;
    this.#cursor = cursor;
    this.#host.style.cursor = cursor === "default" ? "" : cursor;
  }

  #setFocus(next: TimelineFocus | undefined): void {
    if (this.#focus === next) return;
    this.#focus = next;
    this.#overlayDirty = true;
    this.#schedule();
    this.#callbacks.onFocusChange(next);
  }

  #scrollFocusIntoView(focus: TimelineFocus): void {
    this.#ensureLayout();
    const rect = focusAnchorRect(this.#layout, focus, this.#camera.getPixels(), this.#clock.read());
    if (rect === undefined) return;
    const scrollLeft = this.#camera.getScrollLeft();
    const viewLeft = scrollLeft + TIMELINE_LABEL_WIDTH;
    const viewRight = scrollLeft + this.#host.clientWidth;
    if (rect.left < viewLeft) {
      this.#camera.setScrollLeft(Math.max(0, rect.left - TIMELINE_LABEL_WIDTH - 16), false);
    } else if (rect.right > viewRight) {
      this.#camera.setScrollLeft(Math.max(0, rect.right - this.#host.clientWidth + 16), false);
    }
    const scrollTop = this.#camera.getScrollTop();
    const viewTop = scrollTop + TIMELINE_RULER_HEIGHT;
    const viewBottom = scrollTop + this.#host.clientHeight;
    if (rect.top < viewTop) {
      this.#camera.setScrollTop(Math.max(0, rect.top - TIMELINE_RULER_HEIGHT - 8), false);
    } else if (rect.bottom > viewBottom) {
      this.#camera.setScrollTop(Math.max(0, rect.bottom - this.#host.clientHeight + 8), false);
    }
  }

  // --- Drop destination async resolution during clip drags (zero React state) ---

  #cancelDropResolve(): void {
    if (this.#dropResolveRaf) {
      cancelAnimationFrame(this.#dropResolveRaf);
      this.#dropResolveRaf = 0;
    }
    this.#resolvedDropKey = undefined;
    this.#resolvedDropValue = undefined;
  }

  #scheduleDropResolve(intent: ItemDropIntent | undefined): void {
    if (intent === undefined) {
      this.#cancelDropResolve();
      return;
    }
    const key = JSON.stringify({
      ...intent,
      kind: "timeline.drop",
      composition: this.#model.index.scene.composition,
      expectedRevision: this.#model.revision,
    });
    if (key === this.#resolvedDropKey) return;
    if (this.#dropResolveRaf) cancelAnimationFrame(this.#dropResolveRaf);
    this.#resolvedDropKey = key;
    this.#resolvedDropValue = undefined;
    this.#dropResolveRaf = requestAnimationFrame(() => {
      this.#dropResolveRaf = 0;
      void this.#client.readDropDestination(JSON.parse(key)).then(value => {
        if (this.#disposed || this.#resolvedDropKey !== key) return;
        this.#resolvedDropValue = value;
        this.#full = true;
        this.#overlayDirty = true;
        this.#schedule();
      }).catch(() => {
        if (this.#disposed || this.#resolvedDropKey !== key) return;
        this.#resolvedDropValue = undefined;
      });
    });
  }

  // --- Imperative gestures (zero React setState) ---

  #activateHit(hit: TimelineHit): void {
    if (hit.kind === "transition") this.#callbacks.onSelectTransition(hit.cut.window.id);
    else if (hit.kind === "crossfade") this.#callbacks.onSelectCrossfade(hit.cut.window.id);
    else if (hit.kind === "clip") this.#callbacks.onSelect(this.#model.index.editable([hit.clip.item.id]));
  }

  #submitBoundary(change: BoundaryChange): void {
    this.#pendingBoundaries = [...this.#pendingBoundaries, change];
    this.#modelDirty = true;
    this.#full = true;
    this.#overlayDirty = true;
    this.#schedule();
    const promise = change.kind === "trim"
      ? this.#callbacks.onTrimGesture(change.item, change.edge, change.at)
      : change.kind === "roll"
        ? this.#callbacks.onRoll(change.outgoing, change.incoming, change.at)
        : change.cutKind === "transition"
          ? this.#callbacks.onTransitionResize(change.id, change.duration)
          : this.#callbacks.onCrossfadeResize(change.id, change.duration);
    void promise.finally(() => {
      if (this.#disposed) return;
      this.#pendingBoundaries = this.#pendingBoundaries.filter(entry => entry !== change);
      this.#modelDirty = true;
      this.#full = true;
      this.#overlayDirty = true;
      this.#schedule();
    });
  }

  #startSeek(event: PointerEvent, anchorFrame?: number): void {
    event.preventDefault();
    event.stopPropagation();
    this.#callbacks.onSeekActiveChange(true);
    document.documentElement.classList.add("nle-seeking");
    const host = this.#host;
    const startClientX = event.clientX;
    let clientX = event.clientX;
    let last = -1;
    const grabOffsetPx = anchorFrame === undefined
      ? 0
      : anchorFrame * this.#camera.getPixels() - (clientX - host.getBoundingClientRect().left - TIMELINE_ORIGIN + this.#camera.getScrollLeft());
    let dragged = false;
    let altKey = event.altKey;
    let heldSnap: TimelineSnap | undefined;

    const locate = (phase: SeekPhase = "scrub") => {
      const bounds = host.getBoundingClientRect();
      const snap = this.#camera.getSnapshot();
      const proposal = solveSeekPosition({
        localX: clientX - bounds.left,
        scrollLeft: snap.scrollLeft,
        scrollWidth: snap.scrollWidth,
        clientWidth: host.clientWidth,
        pixels: snap.pixels,
        grabOffsetPx,
        endFrame: this.#model.seekEnd,
        rate: this.#model.index.scene.editRate,
        frameGrid: this.#model.frameGrid,
        altKey,
        snapBoundaries: this.#model.snap ? this.#model.index.boundaries : undefined,
        heldSnap,
      });
      heldSnap = proposal.heldSnap;
      if (this.#seekSnapped !== proposal.snapped) {
        this.#seekSnapped = proposal.snapped;
        this.#overlayDirty = true;
        this.#schedule();
      }
      if (phase === "commit" || proposal.frame !== last) {
        last = proposal.frame;
        this.#callbacks.onSeek(proposal.frame, phase);
      }
    };

    const cleanup = () => {
      document.documentElement.classList.remove("nle-seeking");
      this.#callbacks.onSeekActiveChange(false);
      if (this.#seekSnapped) {
        this.#seekSnapped = false;
        this.#overlayDirty = true;
        this.#schedule();
      }
    };

    this.#interaction.start("seeking", host, event.pointerId, {
      move(next) {
        if (!dragged && Math.abs(next.clientX - startClientX) < 3) return;
        dragged = true;
        clientX = next.clientX;
        altKey = next.altKey;
        locate("scrub");
      },
      release(next) {
        dragged ||= clientX !== next.clientX;
        clientX = next.clientX;
        altKey = next.altKey;
        locate("commit");
        cleanup();
      },
      cancel: () => {
        cleanup();
        this.#callbacks.onSeek(last, "cancel");
      },
    }, {
      viewport: () => host,
      active: () => dragged,
      horizontal: { insetStart: TIMELINE_ORIGIN, maxSpeedPxPerSec: 1_800 },
      vertical: false,
      onScroll: () => locate("scrub"),
    });
    locate("scrub");
  }

  #startBoundaryDrag(event: PointerEvent, hit: Extract<TimelineHit, { kind: "trim" | "roll" | "resize" }>): void {
    this.#ensureLayout();
    const session = createBoundaryDragSession({
      hit,
      edits: this.#edits,
      frame: this.#model.frame,
      editTime: pos => this.#editTime(pos),
      quantize: val => this.#quantize(val),
    });
    if (session === undefined) return;
    event.preventDefault();
    const host = this.#host;
    const startClientX = event.clientX;
    const startScrollLeft = this.#camera.getScrollLeft();
    let pointer = event;
    let moved = false;

    const propose = (next: PointerEvent) => {
      const pixels = this.#camera.getPixels();
      const deltaFrames = (next.clientX - startClientX + this.#camera.getScrollLeft() - startScrollLeft) / pixels;
      return session.propose(deltaFrames, this.#model.snap, next.altKey, pixels);
    };

    const applyDraft = () => {
      this.#boundaryDraft = propose(pointer);
      this.#modelDirty = true;
      this.#full = true;
      this.#overlayDirty = true;
      this.#schedule();
    };

    const cleanup = () => {
      this.#boundaryDraft = undefined;
      this.#modelDirty = true;
      this.#full = true;
      this.#overlayDirty = true;
      this.#schedule();
    };

    this.#interaction.start(session.mode, host, event.pointerId, {
      move: next => {
        pointer = next;
        if (!moved && next.clientX !== startClientX) {
          moved = true;
          this.#callbacks.onStopPlayback();
        }
        applyDraft();
      },
      release: next => {
        const final = propose(next);
        cleanup();
        if (final) this.#submitBoundary(final.change);
      },
      cancel: cleanup,
    }, {
      viewport: () => host,
      active: () => pointer.clientX !== startClientX,
      horizontal: { insetStart: TIMELINE_ORIGIN },
      vertical: false,
      onScroll: applyDraft,
    });
  }

  #startItemMove(event: PointerEvent, itemId: string, track: NleTimelineSceneTrack): void {
    const item = this.#model.index.items.get(itemId);
    if (!item || track.locked || !this.#model.active) return;
    event.preventDefault();
    event.stopPropagation();

    if (event.metaKey || event.ctrlKey) {
      const list = this.#model.selectionList;
      this.#callbacks.onSelect(list.includes(item.id) ? list.filter(id => id !== item.id) : [...list, item.id]);
      return;
    }

    const seeds = this.#model.selection.has(item.id) ? this.#model.selectionList : [item.id];
    const ids = nleLinkedItems(this.#model.index.scene, seeds);
    const members = this.#model.index.itemsInOrder(ids).map(entry => ({
      item: entry,
      track: this.#model.index.tracks.get(entry.track)!,
    }));
    if (members.length === 0 || members.some(member => member.track.locked || !member.item.affordances.move)) {
      this.#callbacks.onSelect([item.id]);
      return;
    }

    this.#callbacks.onSelect(seeds);
    this.#ensureLayout();
    const host = this.#host;
    const initialTracks = this.#trackLayout;
    const pendingItems = this.#pendingFloatingMap();
    const startX = event.clientX;
    const startY = event.clientY;
    const startBounds = host.getBoundingClientRect();
    const pointerStartFrame = timelineFrameAtX(startX - startBounds.left, this.#camera.getScrollLeft(), this.#camera.getPixels());

    const session = createItemMoveSession({
      index: this.#model.index,
      projection: this.#model.projection,
      anchorItem: item,
      anchorTrack: track,
      seeds,
      ids,
      members,
      pendingItems,
      initialTracks,
      frame: this.#model.frame,
      playheadTime: this.#model.playheadTime,
    });

    let active = false;
    let pointer = { x: startX, y: startY, alt: event.altKey };
    let lastProposal: ReturnType<typeof session.propose> | undefined;

    const locate = () => {
      if (!active) return;
      const bounds = host.getBoundingClientRect();
      const localX = pointer.x - bounds.left;
      const localY = pointer.y - bounds.top;
      const pixels = this.#camera.getPixels();
      const pointerDeltaFrames = timelineFrameAtX(localX, this.#camera.getScrollLeft(), pixels) - pointerStartFrame;
      this.#ensureLayout();
      lastProposal = session.propose({
        localX,
        localY,
        deltaClientY: pointer.y - startY,
        pointerDeltaFrames,
        altKey: pointer.alt,
        clientWidth: host.clientWidth,
        clientHeight: host.clientHeight,
        scrollTop: this.#camera.getScrollTop(),
        tracks: this.#trackLayout,
        pixels,
        snap: this.#model.snap,
        frameGrid: this.#model.frameGrid,
      });
      this.#activeMove = {
        ids,
        floating: lastProposal.floating,
        snapFrame: lastProposal.snapFrame,
        intent: lastProposal.intent,
      };
      this.#scheduleDropResolve(lastProposal.intent);
      this.#modelDirty = true;
      this.#full = true;
      this.#overlayDirty = true;
      this.#schedule();
    };

    const cleanup = () => {
      this.#activeMove = undefined;
      this.#cancelDropResolve();
      this.#modelDirty = true;
      this.#full = true;
      this.#overlayDirty = true;
      this.#schedule();
    };

    this.#interaction.start("moving", host, event.pointerId, {
      move: next => {
        pointer = { x: next.clientX, y: next.clientY, alt: next.altKey };
        if (!active && (Math.abs(pointer.x - startX) > 3 || Math.abs(pointer.y - startY) > 3)) {
          active = true;
          this.#callbacks.onStopPlayback();
        }
        locate();
      },
      release: next => {
        pointer = { x: next.clientX, y: next.clientY, alt: next.altKey };
        active ||= Math.abs(pointer.x - startX) > 3 || Math.abs(pointer.y - startY) > 3;
        locate();
        const proposal = lastProposal;
        const wasActive = active;
        cleanup();
        if (!wasActive) {
          this.#callbacks.onSelect([item.id]);
          return;
        }
        if (proposal?.intent === undefined) return;
        if (proposal.displacement === 0
          && proposal.intent.target.kind === "track"
          && proposal.intent.target.track === track.id) return;

        const submittedEntry = { floating: proposal.floating };
        this.#submittedMoves = [...this.#submittedMoves, submittedEntry];
        this.#modelDirty = true;
        this.#full = true;
        this.#overlayDirty = true;
        this.#schedule();

        const done = () => {
          if (this.#disposed) return;
          this.#submittedMoves = this.#submittedMoves.filter(entry => entry !== submittedEntry);
          this.#modelDirty = true;
          this.#full = true;
          this.#overlayDirty = true;
          this.#schedule();
        };
        void this.#callbacks.onMove(proposal.intent, proposal.continuation).then(done, done);
      },
      cancel: cleanup,
    }, {
      viewport: () => host,
      active: () => active && pointer.y >= host.getBoundingClientRect().top,
      horizontal: { insetStart: TIMELINE_LABEL_WIDTH },
      vertical: { insetStart: TIMELINE_RULER_HEIGHT },
      onScroll: locate,
    });
  }

  #startMarquee(event: PointerEvent): void {
    const host = this.#host;
    const viewportMetrics = () => {
      const bounds = host.getBoundingClientRect();
      const x = bounds.left + host.clientLeft;
      const y = bounds.top + host.clientTop;
      return {
        x,
        y,
        left: x + TIMELINE_LABEL_WIDTH,
        top: y + TIMELINE_RULER_HEIGHT,
        right: x + host.clientWidth,
        bottom: y + host.clientHeight,
      };
    };
    const initial = viewportMetrics();
    if (event.clientX < initial.left || event.clientX >= initial.right
      || event.clientY < initial.top || event.clientY >= initial.bottom) return;

    event.preventDefault();
    const additive = event.metaKey || event.ctrlKey;
    const initialSelection = this.#model.selectionList;
    const origin = { x: event.clientX - initial.x + this.#camera.getScrollLeft(), y: event.clientY - initial.y + this.#camera.getScrollTop() };
    const startPointer = { x: event.clientX, y: event.clientY };
    let pointer = startPointer;
    let active = false;
    let hitIds: string[] | undefined;

    const locate = () => {
      active ||= Math.abs(pointer.x - startPointer.x) > 3 || Math.abs(pointer.y - startPointer.y) > 3;
      if (!active) return;
      const view = viewportMetrics();
      const originX = view.x - this.#camera.getScrollLeft();
      const originY = view.y - this.#camera.getScrollTop();
      const viewLeft = view.left - originX;
      const viewRight = view.right - originX;
      const viewTop = view.top - originY;
      const viewBottom = view.bottom - originY;
      const pointerX = pointer.x - originX;
      const pointerY = pointer.y - originY;
      const x = clamp(pointerX, viewLeft, viewRight);
      const y = clamp(pointerY, viewTop, viewBottom);

      const left = Math.min(origin.x, x);
      const right = Math.max(origin.x, x);
      const top = Math.min(origin.y, y);
      const bottom = Math.max(origin.y, y);
      const visibleLeft = Math.max(left, viewLeft);
      const visibleTop = Math.max(top, viewTop);
      const width = Math.min(right, viewRight) - visibleLeft;
      const height = Math.min(bottom, viewBottom) - visibleTop;

      this.#marquee = width > 0 && height > 0 ? {
        left: visibleLeft,
        top: visibleTop,
        width,
        height,
        hideTop: Math.min(origin.y, pointerY) < viewTop,
        hideRight: Math.max(origin.x, pointerX) > viewRight,
        hideBottom: Math.max(origin.y, pointerY) > viewBottom,
        hideLeft: Math.min(origin.x, pointerX) < viewLeft,
      } : undefined;
      this.#overlayDirty = true;
      this.#schedule();

      this.#ensureLayout();
      const hits = findClipsInTimelineRect(this.#trackLayout, this.#edits, { left, top, right, bottom }, this.#camera.getPixels());
      if (sameIds(hitIds, hits)) return;
      hitIds = hits;
      const next = additive ? [...new Set([...initialSelection, ...hits])] : hits;
      this.#callbacks.onSelect(this.#model.index.editable(next));
    };

    let unsubscribeCamera: (() => void) | undefined;
    const cleanup = () => {
      unsubscribeCamera?.();
      unsubscribeCamera = undefined;
      if (this.#marquee !== undefined) {
        this.#marquee = undefined;
        this.#overlayDirty = true;
        this.#schedule();
      }
    };

    this.#interaction.start("selecting", host, event.pointerId, {
      move(next) {
        pointer = { x: next.clientX, y: next.clientY };
        locate();
      },
      release: next => {
        pointer = { x: next.clientX, y: next.clientY };
        locate();
        cleanup();
        if (!active && !additive) {
          const pixels = this.#camera.getPixels();
          const raw = Math.max(0, (origin.x - TIMELINE_ORIGIN) / pixels);
          const at = (this.#model.snap
            ? snapTimelineEdges([raw], undefined, this.#model.index.boundaries, pixels)
            : undefined)?.frame ?? this.#quantize(raw);
          this.#callbacks.onSeek(Math.max(0, Math.min(this.#model.seekEnd, at)), "commit");
        }
      },
      cancel: reason => {
        cleanup();
        if (reason !== "scope") this.#callbacks.onSelect(initialSelection);
      },
    }, {
      viewport: () => host,
      active: () => active,
      horizontal: { insetStart: TIMELINE_LABEL_WIDTH },
      vertical: { insetStart: TIMELINE_RULER_HEIGHT },
    });
    if (!additive) this.#callbacks.onSelect([]);
    unsubscribeCamera = this.#camera.subscribe(locate);
  }

  #startTrackReorder(event: PointerEvent, track: NleTimelineSceneTrack): void {
    this.#ensureLayout();
    const host = this.#host;
    const source = this.#trackLayout.byId.get(track.id);
    if (source === undefined) return;
    const localY = (clientY: number) => clientY - host.getBoundingClientRect().top + this.#camera.getScrollTop();
    const grabOffsetY = localY(event.clientY) - source.top;
    const session = createTrackReorderSession(this.#trackLayout, track, grabOffsetY);
    if (session === undefined) return;
    const block = resolveTimelineSiblingBlocks(this.#trackLayout, track).find(candidate => candidate.id === track.id);
    const blockTrackIds = block === undefined
      ? [track.id]
      : this.#trackLayout.rows.slice(block.firstRow, block.lastRow + 1).map(row => row.track.id);
    const blockTrackIdSet = new Set(blockTrackIds);

    event.preventDefault();
    const startY = event.clientY;
    let pointerY = startY;
    let moved = false;
    let lastState: TrackReorderState | undefined;

    const inside = () => {
      const y = pointerY - host.getBoundingClientRect().top;
      return y >= TIMELINE_RULER_HEIGHT && y < host.clientHeight;
    };

    const locate = () => {
      if (!moved) return;
      lastState = session.propose(localY(pointerY), inside());
      this.#reorder = { ...lastState, trackIds: blockTrackIdSet };
      this.#callbacks.onTrackReorderDom(blockTrackIds, lastState.offset);
      this.#full = true;
      this.#overlayDirty = true;
      this.#schedule();
    };

    let unsubscribeCamera: (() => void) | undefined;
    const cleanup = () => {
      unsubscribeCamera?.();
      unsubscribeCamera = undefined;
      this.#reorder = undefined;
      this.#callbacks.onTrackReorderDom([], 0);
      this.#full = true;
      this.#overlayDirty = true;
      this.#schedule();
    };

    this.#interaction.start("reorderingTrack", host, event.pointerId, {
      move: next => {
        pointerY = next.clientY;
        if (!moved && Math.abs(pointerY - startY) > 4) {
          moved = true;
          this.#callbacks.onStopPlayback();
        }
        locate();
      },
      release: next => {
        pointerY = next.clientY;
        moved ||= Math.abs(pointerY - startY) > 4;
        locate();
        const final = lastState;
        const wasMoved = moved;
        const wasInside = inside();
        cleanup();
        if (wasMoved && final !== undefined && final.destinationIndex !== session.original && wasInside) {
          this.#callbacks.onTrackReorder(track.id, final.beforeTrackId);
        }
      },
      cancel: cleanup,
    }, {
      viewport: () => host,
      active: () => moved && pointerY >= host.getBoundingClientRect().top,
      horizontal: false,
      vertical: { insetStart: TIMELINE_RULER_HEIGHT },
    });
    unsubscribeCamera = this.#camera.subscribe(locate);
  }

  // --- Camera & DOM Event Handlers (directly bound to camera/host, zero React re-renders) ---

  readonly #onCameraZoom = (): void => {
    this.#interaction.cancel();
    this.#zoomInteracting = true;
    if (this.#zoomInteractingTimer !== undefined) clearTimeout(this.#zoomInteractingTimer);
    this.#zoomInteractingTimer = setTimeout(() => {
      this.#zoomInteractingTimer = undefined;
      if (this.#disposed) return;
      this.#zoomInteracting = false;
      this.#modelDirty = true;
      this.#full = true;
      this.#schedule();
      this.#schedulePrefetch();
    }, 140);
  };

  readonly #onCameraChange = (): void => {
    this.#syncHeaderScroll(this.#camera.getScrollTop(), this.#host.clientHeight);
    this.#modelDirty = true;
    this.#full = true;
    this.#overlayDirty = true;
    this.#schedule();
    this.#schedulePrefetch();
  };

  readonly #onViewportResize = (): void => {
    this.#modelDirty = true;
    this.#full = true;
    this.#overlayDirty = true;
    this.#schedule();
    this.#schedulePrefetch();
  };

  readonly #onFontsDone = (): void => {
    clearTimelineLabelCache();
    clearCanvasTextMetricsCache();
    this.#full = true;
    this.#schedule();
  };

  readonly #onClockTick = (): void => {
    this.#schedule();
  };

  readonly #onHostPointerMove = (event: PointerEvent): void => {
    if (!this.#model.active || this.#interaction.mode !== "idle") return;
    const hit = this.#hitAtClient(event.clientX, event.clientY);

    // Imperative hover handle + cursor (zero React state, zero DOM target mirrors)
    const nextHandle = timelineHitHandleKey(hit);
    if (nextHandle !== this.#hoverHandle) {
      this.#hoverHandle = nextHandle;
      this.#overlayDirty = true;
      this.#schedule();
    }
    this.#setCursor(timelineHitCursor(hit, this.#model.tool));

    // Imperative razor preview line in cut mode
    if (this.#model.tool === "cut") {
      if (hit.kind === "clip" && !hit.row.track.locked) {
        const at = this.#frameAtClient(event.clientX, event.altKey);
        if (canSplitAt(hit.clip.item, at, hit.clip.transitions)) {
          if (this.#cutCursor?.track !== hit.row.track.id || this.#cutCursor.frame !== at) {
            this.#cutCursor = { track: hit.row.track.id, frame: at };
            this.#overlayDirty = true;
            this.#schedule();
          }
          return;
        }
      }
      if (this.#cutCursor !== undefined) {
        this.#cutCursor = undefined;
        this.#overlayDirty = true;
        this.#schedule();
      }
    }
  };

  readonly #onHostPointerLeave = (): void => {
    let changed = false;
    if (this.#hoverHandle !== undefined) {
      this.#hoverHandle = undefined;
      changed = true;
    }
    if (this.#cutCursor !== undefined) {
      this.#cutCursor = undefined;
      changed = true;
    }
    this.#setCursor("default");
    if (changed) {
      this.#overlayDirty = true;
      this.#schedule();
    }
  };

  readonly #onHostPointerDown = (event: PointerEvent): void => {
    if (!this.#model.active || !event.isPrimary || event.button !== 0 || event.defaultPrevented) return;
    const target = event.target;
    const hit = this.#hitAtClient(event.clientX, event.clientY);
    if (hit.kind === "track" && target instanceof Element && target.closest("button")) return;
    this.#host.focus({ preventScroll: true });
    this.#setFocus(undefined);

    switch (hit.kind) {
      case "ruler":
        this.#startSeek(event);
        return;
      case "playhead":
        this.#startSeek(event, this.#clock.read());
        return;
      case "track":
        this.#startTrackReorder(event, hit.row.track);
        return;
      case "pending": {
        const item = this.#model.index.items.get(hit.id);
        const track = item ? this.#model.index.tracks.get(item.track) : undefined;
        if (item && track && this.#model.tool === "select") this.#startItemMove(event, item.id, track);
        return;
      }
      case "clip": {
        const { item, transitions } = hit.clip;
        if (this.#model.tool === "select") {
          this.#startItemMove(event, item.id, hit.row.track);
          return;
        }
        const at = this.#frameAtClient(event.clientX, event.altKey);
        if (this.#model.tool === "cut") {
          if (!hit.row.track.locked && canSplitAt(item, at, transitions)) this.#callbacks.onSplit([item.id], at);
        } else {
          this.#callbacks.onSelect(directionalSelection(this.#model.index.scene, at, this.#model.tool));
        }
        return;
      }
      case "trim": {
        const { id } = hit.clip.item;
        const list = this.#model.selectionList;
        this.#callbacks.onSelect(event.metaKey || event.ctrlKey ? [...new Set([...list, id])] : [id]);
        this.#startBoundaryDrag(event, hit);
        return;
      }
      case "transition":
      case "crossfade":
        event.preventDefault();
        this.#activateHit(hit);
        return;
      case "resize":
      case "roll":
        this.#startBoundaryDrag(event, hit);
        return;
      case "gap":
      case "empty": {
        if (this.#model.tool === "select") {
          this.#startMarquee(event);
        } else if (this.#model.tool === "left" || this.#model.tool === "right") {
          const bounds = this.#host.getBoundingClientRect();
          if (event.clientX >= bounds.left + TIMELINE_LABEL_WIDTH && event.clientY >= bounds.top + TIMELINE_RULER_HEIGHT) {
            const at = Math.max(0, this.#quantize(timelineFrameAtX(event.clientX - bounds.left, this.#camera.getScrollLeft(), this.#camera.getPixels())));
            this.#callbacks.onSelect(directionalSelection(this.#model.index.scene, at, this.#model.tool));
          }
        }
      }
    }
  };

  readonly #onHostDoubleClick = (event: MouseEvent): void => {
    if (!this.#model.active) return;
    const hit = this.#hitAtClient(event.clientX, event.clientY);
    if (hit.kind === "clip" && hit.clip.item.nestedComposition !== undefined) {
      this.#callbacks.onEnterComposition(hit.clip.item.id);
    }
  };

  readonly #onHostKeyDown = (event: KeyboardEvent): void => {
    if (!this.#model.active || event.altKey || event.ctrlKey || event.metaKey || isNleEditingBlocked(event)) return;
    if (this.#interaction.mode !== "idle") return;
    // Let track header buttons keep their own keyboard interaction.
    if (event.target instanceof Element && event.target !== this.#host && event.target.closest(".nle-track-label")) return;

    if (event.key === "Tab") {
      this.#ensureLayout();
      const next = stepTimelineFocus(this.#layout, this.#focus, event.shiftKey ? -1 : 1);
      if (next !== undefined) {
        event.preventDefault();
        this.#setFocus(next);
        this.#scrollFocusIntoView(next);
      } else {
        this.#setFocus(undefined);
      }
      return;
    }

    if (this.#focus === undefined) return;
    this.#ensureLayout();
    const hit = focusedTimelineHit(this.#layout, this.#focus);
    if (hit === undefined) return;

    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      const menu = this.resolveContextMenu(event);
      if (menu !== undefined) {
        event.preventDefault();
        this.#callbacks.onOpenContextMenu(menu);
      }
      return;
    }

    if (event.key === "Enter" || event.key === " ") {
      if (hit.kind === "clip" || hit.kind === "transition" || hit.kind === "crossfade") {
        event.preventDefault();
        this.#activateHit(hit);
      }
      return;
    }

    const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (!step) return;
    if (hit.kind === "playhead") {
      event.preventDefault();
      event.stopPropagation();
      const cur = this.#clock.read();
      const next = step > 0 ? Math.floor(cur) + step : Math.ceil(cur) + step;
      this.#callbacks.onSeek(Math.max(0, Math.min(this.#model.seekEnd, next)), "commit");
    } else if (hit.kind === "roll" || hit.kind === "resize") {
      event.preventDefault();
      event.stopPropagation();
      const change = solveBoundaryStep(hit, step, this.#model.index.scene.editRate, pos => this.#editTime(pos));
      if (change !== undefined) this.#submitBoundary(change);
    }
  };

  readonly #onHostBlur = (event: FocusEvent): void => {
    if (event.relatedTarget instanceof Node && this.#host.contains(event.relatedTarget)) return;
    this.#setFocus(undefined);
  };

  // --- Background preview prefetch (detached from React viewport state) ---

  #clearPrefetch(): void {
    if (this.#prefetchTimer !== undefined) {
      clearTimeout(this.#prefetchTimer);
      this.#prefetchTimer = undefined;
    }
  }

  #schedulePrefetch(): void {
    this.#clearPrefetch();
    const model = this.#model;
    const viewport = this.#liveViewport();
    const pixels = this.#camera.getPixels();
    const ready = model.active && !this.#zoomInteracting && !model.playing
      && viewport.height > 0 && viewport.width > 0 && pixels > 0;
    if (!ready) {
      this.#prefetch.set([]);
      return;
    }
    this.#prefetchTimer = setTimeout(() => {
      this.#prefetchTimer = undefined;
      if (this.#disposed) return;
      this.#runBackgroundPrefetch();
    }, BACKGROUND_PREFETCH_DELAY_MS);
  }

  #runBackgroundPrefetch(): void {
    const model = this.#model;
    if (!model.active || this.#zoomInteracting || model.playing) return;
    this.#ensureLayout();
    const viewport = this.#liveViewport();
    const frameWidth = this.#camera.getPixels();
    if (viewport.height <= 0 || viewport.width <= 0 || frameWidth <= 0) return;

    const { previewSources } = model.projection;
    const { index, generation } = model;
    const editRate = index.scene.editRate;
    const area = timelineWindow(viewport, false, "prefetch");
    const ratio = window.devicePixelRatio || 1;
    const pixelsPerSecond = frameWidth * editRate.numerator / editRate.denominator;
    if (pixelsPerSecond <= 0) return;
    const viewCenterX = viewport.left + viewport.width / 2;
    const viewCenterY = viewport.top + viewport.height / 2;
    const candidates: { distance: number; entries: BackgroundPreviewPrefetch[] }[] = [];

    for (let i = rowAt(this.#trackLayout.rows, area.top); i < this.#trackLayout.rows.length; i++) {
      const { track, top, bottom } = this.#trackLayout.rows[i]!;
      if (top >= area.bottom) break;
      const dy = Math.abs((top + bottom) / 2 - viewCenterY);
      const row = index.rows.get(track.id)!;
      for (const item of row.clips(area.left / frameWidth, area.right / frameWidth)) {
        const preview = previewSources[item.id];
        if (preview === undefined) continue;
        const startX = item.startFrame * frameWidth;
        const endX = (item.startFrame + item.durationFrames) * frameWidth;
        const dx = viewCenterX < startX ? startX - viewCenterX : viewCenterX > endX ? viewCenterX - endX : 0;
        const distance = dx + dy * 2;
        const from = Math.max(0, (area.left - startX) / pixelsPerSecond);
        const until = (Math.min(endX, area.right) - startX) / pixelsPerSecond;
        const entries: BackgroundPreviewPrefetch[] = [];

        if (preview.picture !== undefined) {
          const pictureSource = previewSourceForPicture(this.#client.projectId, preview.picture, generation);
          const sampler = createClipPictureSampler(preview, undefined, editRate, pixelsPerSecond, 0);
          const positions: ExactTemporalValue[] = [];
          const seen = new Set<number>();
          const step = Math.max(0.5, (until - from) / MAX_BACKGROUND_FILMSTRIP_SAMPLES_PER_CLIP);
          for (let t = Math.floor(from / step) * step; t < until; t += step) {
            const sec = sampler.sourceSecondsAt(t * pixelsPerSecond);
            if (sec === undefined || seen.has(Math.floor(sec * 2))) continue;
            seen.add(Math.floor(sec * 2));
            positions.push(sampleTime(sec));
            if (!sampler.timed) break;
          }
          if (positions.length > 0) {
            entries.push({ source: pictureSource, selection: { preset: "filmstrip", positions } });
          }
        }

        if (preview.audio !== undefined) {
          const audio = preview.audio;
          const source = previewSourceForAudio(this.#client.projectId, audio, generation);
          const duration = mediaSeconds(audio.duration);
          const spans = computeWaveformSpans(audio.sourceTime, duration, pixelsPerSecond, from * pixelsPerSecond, until * pixelsPerSecond);
          for (const span of spans) {
            const step = Math.abs(span.toSeconds - span.fromSeconds) / Math.max(1, span.widthPx * ratio);
            if (!(step > 0)) continue;
            for (const res of new Set([waveformPreviewResolution(step * 2), waveformPreviewResolution(step / 2)])) {
              const selection = buildWaveformSelection(duration, span.fromSeconds, span.toSeconds, res);
              if (selection !== undefined) entries.push({ source, selection });
            }
          }
        }

        if (entries.length > 0) candidates.push({ distance, entries });
      }
    }

    candidates.sort((a, b) => a.distance - b.distance);
    this.#prefetch.set(candidates.flatMap(candidate => candidate.entries));
  }

  // --- Pure Canvas 2D Render Pipeline (zero DOM layout reads, zero 260ms polling) ---

  #schedule(): void {
    if (!this.#raf && !this.#disposed) {
      this.#raf = requestAnimationFrame(this.#draw);
    }
  }

  #buildPaint(): { paint: TimelinePaint; overlay: TimelineOverlay } {
    this.#ensureLayout();
    const model = this.#model;
    const moving = this.#movingSet();
    const transitionDrop = model.drop?.transitionCut;
    const newCut = transitionDrop?.transition === undefined ? transitionDrop : undefined;

    const firstSlot = model.pendingSlots[0];
    const slotTarget = firstSlot?.target;
    const slotGap = slotTarget !== undefined && "gap" in slotTarget ? slotTarget : undefined;

    const moveIntent = this.#activeMove?.intent;
    const resolvedItemTarget = this.#resolvedDropValue ?? (
      moveIntent?.target.kind === "track"
        ? { track: moveIntent.target.track }
        : moveIntent?.target.kind === "gap"
          ? { gap: true as const, ...(moveIntent.target.before === undefined ? {} : { before: moveIntent.target.before }) }
          : undefined
    );

    const highlightedTrack = (slotTarget !== undefined && "track" in slotTarget ? slotTarget.track : undefined)
      ?? newCut?.track
      ?? (resolvedItemTarget !== undefined && "track" in resolvedItemTarget ? resolvedItemTarget.track : undefined);

    const resolvedGap = slotGap ?? (resolvedItemTarget && "gap" in resolvedItemTarget ? resolvedItemTarget : undefined);
    const insertionTop = this.#reorder?.top ?? (resolvedGap ? this.#trackLayout.insertionTop(resolvedGap.before) : undefined);

    const guide = this.#activeMove?.snapFrame
      ?? this.#boundaryDraft?.snapFrame
      ?? firstSlot?.snapFrame
      ?? newCut?.frame;

    const cameraSnap = this.#camera.getSnapshot();
    const pps = cameraSnap.pixels * model.fps;
    const steadyZoom = Number.isNaN(this.#lastRenderPps) || Math.abs(pps - this.#lastRenderPps) < 1e-6;
    const switching = !model.reduced && isStudioThemeSwitching();

    const paint: TimelinePaint = {
      projectId: this.#client.projectId,
      layout: this.#layout,
      edits: this.#edits,
      projection: model.projection,
      pictureRoom: model.pictureRoom,
      generation: model.generation,
      moving,
      pixels: cameraSnap.pixels,
      fps: model.fps,
      endFrame: cameraSnap.endFrame,
      transitionLabel: model.transitionLabel,
      crossfadeLabel: model.crossfadeLabel,
      highlightedTrack,
      highlightedRows: model.highlightedRows,
      dropItem: model.drop?.item,
      dropTransition: transitionDrop?.transition,
      reorder: this.#reorder ? { trackIds: this.#reorder.trackIds, offset: this.#reorder.offset } : undefined,
      steadyZoom,
      waveformTiles: switching ? undefined : this.#waveformTiles,
    };

    const overlay: TimelineOverlay = {
      focus: this.#focus,
      hoverHandle: this.#hoverHandle,
      guide,
      snapped: this.#seekSnapped,
      cutCursor: this.#cutCursor,
      marquee: this.#marquee,
      insertionTop,
      floatingClips: this.#allFloatingClips(),
      pendingSlots: model.pendingSlots,
    };

    return { paint, overlay };
  }

  #collectVisibleRows(paint: TimelinePaint): VisibleRow[] {
    const visible: VisibleRow[] = [];
    const dragged: VisibleRow[] = [];
    const reordering = paint.reorder;
    const first = reordering ? 0 : rowAt(paint.layout, this.#view.top + TIMELINE_RULER_HEIGHT);
    for (let i = first; i < paint.layout.length; i++) {
      const row = paint.layout[i]!;
      const moving = reordering?.trackIds.has(row.track.id) === true;
      const top = row.top - this.#view.top + (moving ? reordering!.offset : 0);
      if (!reordering && top >= this.#view.height) break;
      if (top >= this.#view.height || top + row.bottom - row.top <= TIMELINE_RULER_HEIGHT) continue;
      const entry: VisibleRow = { row, top, opacity: moving ? 0.92 : 1 };
      if (moving) dragged.push(entry);
      else visible.push(entry);
    }
    if (dragged.length > 0) visible.push(...dragged);
    return visible;
  }

  #syncHeaderScroll(scrollTop: number, viewportHeight: number): void {
    if (this.#headersViewport !== undefined && viewportHeight > 0) {
      this.#headersViewport.style.height = `${viewportHeight}px`;
    }
    if (this.#headersList !== undefined) {
      this.#headersList.style.transform = `translate3d(0, ${-scrollTop}px, 0)`;
    }
  }

  #drawContent(paint: TimelinePaint, overlay: TimelineOverlay, now: number): void {
    const pps = paint.pixels * paint.fps;
    const steadyZoom = paint.steadyZoom !== false;
    this.#lastRenderPps = pps;
    if (this.#full) {
      if (!steadyZoom) this.#samples.clear();
      const width = Math.max(0, this.#host.clientWidth - TIMELINE_LABEL_WIDTH);
      const height = this.#host.clientHeight;
      const scrollTop = this.#camera.getScrollTop();
      const scrollLeft = this.#camera.getScrollLeft();
      const dpr = window.devicePixelRatio || 1;
      this.#syncHeaderScroll(scrollTop, height);
      this.#view = {
        width,
        height,
        dpr,
        top: scrollTop,
        origin: TIMELINE_START_PADDING - scrollLeft,
      };
      const w = Math.ceil(width * dpr);
      const h = Math.ceil(height * dpr);
      if (this.#canvas.width !== w || this.#canvas.height !== h || this.#backing.width !== w || this.#backing.height !== h) {
        this.#canvas.width = this.#backing.width = w;
        this.#canvas.height = this.#backing.height = h;
      }
      this.#canvas.style.width = `${width}px`;
      this.#canvas.style.height = `${height}px`;
      this.#base.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.#base.fillStyle = this.#theme.band;
      this.#base.fillRect(0, 0, w / dpr, h / dpr);
      this.#visibleRows = this.#collectVisibleRows(paint);
      const mounted = new Set(this.#visibleRows.map(entry => entry.row.track.id));
      for (const [id, session] of this.#rowSessions) {
        if (!mounted.has(id)) {
          session.dispose();
          this.#rowSessions.delete(id);
          this.#pendingRowDemands.delete(id);
        }
      }
      this.#controls = collectControls(this.#visibleRows, overlay.focus, this.#view);
    }

    const refining = new Set<string>();
    for (const { row, top, opacity } of this.#visibleRows) {
      const id = row.track.id;
      if (!this.#full && !this.#dirtyRows.has(id)) continue;
      if (!this.#full) {
        this.#base.fillStyle = this.#theme.band;
        this.#base.fillRect(0, top, this.#view.width, row.bottom - row.top);
      }
      let session = this.#rowSessions.get(id);
      if (!session) {
        session = createPreviewDemandSession(() => {
          this.#dirtyRows.add(id);
          this.#schedule();
        });
        this.#rowSessions.set(id, session);
      }
      const waveform = this.#model.reduced ? undefined : { samples: this.#samples, now, requestFrame: () => refining.add(id) };
      const rowDemands = paintRow(this.#base, this.#canvas, this.#theme, this.#view, paint, row, top, opacity, waveform);
      if (steadyZoom) {
        this.#pendingRowDemands.delete(id);
        session.sync(rowDemands);
      } else {
        this.#pendingRowDemands.set(id, rowDemands);
      }
    }

    if (steadyZoom) {
      if (this.#zoomDemandTimer !== undefined) {
        clearTimeout(this.#zoomDemandTimer);
        this.#zoomDemandTimer = undefined;
      }
      if (this.#pendingRowDemands.size > 0) {
        for (const [id, demands] of this.#pendingRowDemands) {
          this.#rowSessions.get(id)?.sync(demands);
        }
        this.#pendingRowDemands.clear();
      }
    } else {
      if (this.#zoomDemandTimer !== undefined) clearTimeout(this.#zoomDemandTimer);
      this.#zoomDemandTimer = setTimeout(() => {
        this.#zoomDemandTimer = undefined;
        if (this.#disposed) return;
        for (const [id, demands] of this.#pendingRowDemands) {
          this.#rowSessions.get(id)?.sync(demands);
        }
        this.#pendingRowDemands.clear();
        this.#full = true;
        this.#schedule();
      }, 80);
    }

    paintRuler(this.#base, this.#theme, this.#view, paint, this.#model.renderSegments, this.#model.reduced);
    this.#dirtyRows.clear();
    for (const id of refining) this.#dirtyRows.add(id);
    this.#full = false;
  }

  readonly #draw = (now: number): void => {
    this.#raf = 0;
    if (this.#disposed) return;

    const switching = !this.#model.reduced && isStudioThemeSwitching();
    if (switching) {
      this.#theme = readTimelineCanvasTheme(this.#canvas);
      this.#full = true;
    }

    const { paint, overlay } = this.#buildPaint();
    if (this.#dirtyRows.size > 0 && paint.reorder) this.#full = true;

    const hasFloating = overlay.floatingClips.length > 0 || overlay.pendingSlots.length > 0;
    const restoreAll = this.#full || this.#dirtyRows.size > 0 || this.#overlayDirty || hasFloating;
    if (this.#full || this.#dirtyRows.size > 0) {
      this.#drawContent(paint, overlay, now);
    }
    if (!this.#view.width || !this.#view.height) return;

    if (this.#overlayDirty) {
      this.#controls = collectControls(this.#visibleRows, overlay.focus, this.#view);
    }

    const { dpr } = this.#view;
    const frame = this.#clock.read();
    const x = this.#view.origin + frame * paint.pixels;
    const pulsingSegments = !this.#model.reduced
      && hasVisibleRenderingSegments(this.#model.renderSegments, this.#view, paint.pixels);

    this.#front.save();
    if (!restoreAll && this.#previousPlayheadX !== undefined) {
      this.#front.beginPath();
      for (const at of [this.#previousPlayheadX, x]) {
        const left = Math.max(0, Math.floor((at - 8) * dpr));
        const right = Math.min(this.#canvas.width, Math.ceil((at + Math.max(8, paint.pixels + 1)) * dpr));
        if (right <= left) continue;
        const w = right - left;
        this.#front.drawImage(this.#backing, left, 0, w, this.#canvas.height, left, 0, w, this.#canvas.height);
        this.#front.rect(left, 0, w, this.#canvas.height);
      }
      if (pulsingSegments) {
        const stripH = Math.min(this.#canvas.height, Math.ceil(4 * dpr));
        this.#front.drawImage(this.#backing, 0, 0, this.#canvas.width, stripH, 0, 0, this.#canvas.width, stripH);
        this.#front.rect(0, 0, this.#canvas.width, stripH);
      }
      this.#front.clip();
    } else {
      this.#front.drawImage(this.#backing, 0, 0);
    }

    this.#front.scale(dpr, dpr);
    this.#previousPlayheadX = x;
    this.#overlayDirty = false;

    paintControls(this.#front, this.#theme, this.#view, this.#controls, overlay.focus, overlay.hoverHandle);
    const overlayDemands = [
      ...paintFloatingClips(this.#front, this.#canvas, this.#theme, this.#view, paint, overlay.floatingClips),
      ...paintPendingSlots(this.#front, this.#canvas, this.#theme, this.#view, paint, overlay.pendingSlots),
    ];
    this.#overlaySession.sync(overlayDemands);
    if (pulsingSegments) {
      paintRenderingSegments(this.#front, this.#theme, this.#view, paint.pixels, this.#model.renderSegments, now);
    }
    paintGuides(this.#front, this.#theme, this.#view, paint, overlay, frame);
    this.#front.restore();

    if (this.#dirtyRows.size > 0 || switching || pulsingSegments) this.#schedule();
  };
}
