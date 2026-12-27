import type { SurfaceFocusTarget } from "@hypit/application/bridge";
import { defaultNleAudioBusId } from "@hypit/nle";
import type {
  NleStudioMediaEntry,
  NleStudioOpenProjection,
  NleStudioProgrammeProjection,
  ProgrammeToParentMessage,
} from "@hypit/nle/session/protocol";
import { mediaFileLabel, studioFramePosition, studioGridPosition } from "@hypit/nle/session/shared";
import type { PictureNodeOverride } from "@hypit/picture-program";
import { exactTemporalZero, subtractExactTemporalValues, type ExactTemporalValue } from "@hypit/temporal/algebra";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { publishSurfaceState } from "../api.js";
import { getActiveLocale, subscribeActiveLocale } from "../shared/i18n.js";
import { Notice } from "../shared/Notice.js";
import { copyRenderDiagnosticsSnapshot } from "../shared/render-diagnostics.js";
import {
  packAssetMediaUrl,
  packCardKey,
  resolvePackText,
  useNleClient,
  type StudioShelfAssetCard,
  type StudioShelfCard,
} from "./api.js";
import { CanvasControls } from "./CanvasControls.js";
import { findAdoptedPackAsset, type StudioCatalogActivation } from "./catalogDrag.js";
import { InspectorDraftContext } from "./draft-context.js";
import { ExportVideo } from "./ExportVideo.js";
import { nleT, useNleT } from "./i18n.js";
import { ProjectAssetsContext } from "./Inspector.js";
import { MediaThumbnail } from "./MediaThumbnail.js";
import { enterMotion } from "./motion.js";
import { minimumPanelWidths, PanelResizeHandle, TimelineResizeHandle } from "./PanelResizeHandle.js";
import { createPlayheadClock, usePlayheadFrame, type PlayheadClock } from "./playhead-clock.js";
import { usePreviewQuality } from "./preview-quality.js";
import { PreviewMonitor, type MonitorSource } from "./PreviewMonitor.js";
import { ReviewOverlay } from "./ReviewOverlay.js";
import { ReviewPanel } from "./ReviewPanel.js";
import { studioIcons } from "./studio-icons.js";
import { StudioBin } from "./StudioBin.js";
import { StudioBinTabs, type BinTab } from "./StudioBinTabs.js";
import { StudioInspectorPane } from "./StudioInspectorPane.js";
import type { SeekPhase } from "./timeline-controller.js";
import { useTimelineInteraction } from "./timeline-interaction.js";
import { timecode } from "./timecode.js";
import { Timeline } from "./Timeline.js";
import { useCanvasOverlayController } from "./useCanvasOverlayController.js";
import { useCatalogAndMediaActions } from "./useCatalogAndMediaActions.js";
import { useEditorPosition } from "./useEditorPosition.js";
import { useInspectorController } from "./useInspectorController.js";
import { useNleSessionSync } from "./useNleSessionSync.js";
import { useProgrammePreview } from "./useProgrammePreview.js";
import { createProgrammeWorkerHost, type ProgrammeWorkerHost } from "./programme-worker-host.js";
import { useReviewController } from "./useReviewController.js";
import { useStudioShortcuts, type StudioShortcutsInput } from "./useStudioShortcuts.js";
import { useWorkspaceLayout } from "./useWorkspaceLayout.js";

function catalogDragIcon(entry: StudioCatalogActivation) {
  switch (entry.kind) {
    case "component":
      switch (entry.timeline) {
        case "text": return studioIcons.text;
        case "stamp": return studioIcons.sticker;
        default: return studioIcons.component;
      }
    case "process":
      return entry.medium === "audio" ? studioIcons.audioEffect : entry.temporal ? studioIcons.animation : studioIcons.effect;
    case "transition":
      return studioIcons.transition;
  }
}

export type StudioProps = {
  readonly mode?: "timeline" | "comments";
  readonly onModeChange?: (mode: "timeline" | "comments") => void;
  readonly connection?: number;
  readonly onSessionExpired?: () => void;
  readonly projectId?: string;
  readonly localFilesystem?: boolean;
  readonly prerenderEnabled?: boolean;
  readonly onSetPrerender?: (enabled: boolean) => void;
  readonly previewQuality?: import("../api.js").ApplicationPreviewQuality;
  readonly onSetPreviewQuality?: (quality: import("../api.js").ApplicationPreviewQuality) => void;
  readonly previewTransport?: import("../api.js").ApplicationPreviewTransport;
  readonly onSetPreviewTransport?: (transport: import("../api.js").ApplicationPreviewTransport) => void;
  readonly active?: boolean;
  readonly windowFocused?: boolean;
  readonly pendingFocus?: { readonly token: number; readonly focus: SurfaceFocusTarget };
};

function isInActiveProgramme(at: number, playbackEnd: number, editEnd: number): boolean {
  return playbackEnd > 0 && (at < playbackEnd || (at === playbackEnd && editEnd === playbackEnd));
}

function ProgrammePreviewCanvas({
  entry,
  workerUrl,
  title,
  visible,
  playheadClock,
  playbackEnd,
  editEnd,
  onReady,
  onMessage,
}: {
  readonly entry: NleStudioProgrammeProjection;
  readonly workerUrl: string;
  readonly title: string;
  readonly visible: boolean;
  readonly playheadClock: PlayheadClock;
  readonly playbackEnd: number;
  readonly editEnd: number;
  readonly onReady: (entry: NleStudioProgrammeProjection, host: ProgrammeWorkerHost) => void;
  readonly onMessage: (host: ProgrammeWorkerHost, message: ProgrammeToParentMessage) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const callbacksRef = useRef({ onReady, onMessage, title });
  callbacksRef.current = { onReady, onMessage, title };
  const active = useSyncExternalStore(
    playheadClock.subscribe,
    () => isInActiveProgramme(playheadClock.read(), playbackEnd, editEnd),
  );
  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    let host!: ProgrammeWorkerHost;
    host = createProgrammeWorkerHost({
      container,
      title: callbacksRef.current.title,
      stateUrl: entry.document,
      workerUrl,
      initialGeneration: entry.generation,
      onMessage: (message) => callbacksRef.current.onMessage(host, message),
      onReady: (readyHost) => callbacksRef.current.onReady(entry, readyHost),
    });
    return () => {
      host.dispose();
    };
  }, [entry, workerUrl]);
  return (
    <div
      ref={containerRef}
      className="studio-programme-preview"
      data-active={visible && active}
    />
  );
}

function LiveReviewPanel({ playheadClock, ...rest }: Omit<Parameters<typeof ReviewPanel>[0], "currentFrame"> & {
  readonly playheadClock: PlayheadClock;
}) {
  const liveFrame = usePlayheadFrame(playheadClock);
  return <ReviewPanel {...rest} currentFrame={Math.floor(liveFrame)}/>;
}

export function Studio({
  mode = "timeline",
  onModeChange,
  onSessionExpired,
  connection = 0,
  projectId,
  localFilesystem = false,
  prerenderEnabled = true,
  onSetPrerender,
  previewQuality: previewQualitySetting = "auto",
  onSetPreviewQuality,
  previewTransport = "realtime",
  onSetPreviewTransport,
  active = true,
  windowFocused = true,
  pendingFocus,
}: StudioProps = {}) {
  const client = useNleClient();
  const t = useNleT();
  const locale = useSyncExternalStore(subscribeActiveLocale, getActiveLocale);
  const reduced = useReducedMotion();
  const activeRef = useRef(active);
  activeRef.current = active;

  // Shared session ref, failure banner, playhead clock, and transport state
  const sessionRef = useRef<NleStudioOpenProjection | undefined>(undefined);
  const [failure, setFailure] = useState<string>();
  const [softwareGpuDismissed, setSoftwareGpuDismissed] = useState(false);
  const [diagnosticsCopyState, setDiagnosticsCopyState] = useState<"idle" | "copying" | "copied" | "failed">("idle");
  const diagnosticsCopyTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => {
    if (diagnosticsCopyTimerRef.current !== undefined) window.clearTimeout(diagnosticsCopyTimerRef.current);
  }, []);
  const handleCopyRenderDiagnostics = useCallback(async () => {
    if (diagnosticsCopyState === "copying") return;
    setDiagnosticsCopyState("copying");
    const result = await copyRenderDiagnosticsSnapshot();
    setDiagnosticsCopyState(result.ok ? "copied" : "failed");
    if (diagnosticsCopyTimerRef.current !== undefined) window.clearTimeout(diagnosticsCopyTimerRef.current);
    diagnosticsCopyTimerRef.current = window.setTimeout(() => {
      diagnosticsCopyTimerRef.current = undefined;
      setDiagnosticsCopyState("idle");
    }, 2_200);
  }, [diagnosticsCopyState]);
  const [frame, updateFrame] = useState(0);
  const [frameGrid, setFrameGrid] = useState(() => {
    try { return localStorage.getItem("hypit:nle:frame-grid") !== "false"; } catch { return true; }
  });
  const changeFrameGrid = (value: boolean) => {
    setFrameGrid(value);
    try { localStorage.setItem("hypit:nle:frame-grid", String(value)); } catch { /* Preference can remain session-local. */ }
  };
  const [timelineReveal, setTimelineReveal] = useState<{ frame: number }>();
  const [scrubbing, setScrubbing] = useState(false);
  const scrubbingRef = useRef(false);
  const scrubOrigin = useRef<{ composition: string; frame: number; at: ExactTemporalValue; target: number } | undefined>(undefined);
  const frameRef = useRef(0);
  const playheadClock = useMemo(() => createPlayheadClock(0), []);
  const playheadTime = useRef<ExactTemporalValue>(exactTemporalZero());
  const resolveEditTime = useRef<(position: number) => ExactTemporalValue>(() => exactTemporalZero());
  const publishPlayhead = useCallback((next: number, exact?: ExactTemporalValue) => {
    playheadTime.current = exact ?? resolveEditTime.current(next);
    frameRef.current = next;
    playheadClock.publish(next);
  }, [playheadClock]);
  const setFrame = useCallback((value: number | ((previous: number) => number), exact?: ExactTemporalValue) => {
    const next = typeof value === "function" ? value(frameRef.current) : value;
    publishPlayhead(next, exact);
    updateFrame(next);
  }, [publishPlayhead]);
  const navigationFrame = useRef<number | undefined>(undefined);
  const monitorIntentRef = useRef(0);
  const sourceTokenRef = useRef(0);
  type SourcePreviewRequest =
    | { readonly kind: "project-media"; readonly id: string; readonly autoplay?: boolean | undefined; readonly token: number }
    | {
        readonly kind: "pack-asset";
        readonly packId: string;
        readonly cardId: string;
        readonly assetRelPath: string;
        readonly mediaKind: "audio" | "video" | "image";
        readonly title: string;
        readonly resource: string;
        readonly durationSeconds?: number | undefined;
        readonly mediaType?: string | undefined;
        readonly autoplay?: boolean | undefined;
        readonly token: number;
      };
  const [sourcePreview, setSourcePreview] = useState<SourcePreviewRequest>();
  const showProgramme = useCallback(() => {
    monitorIntentRef.current += 1;
    setSourcePreview(undefined);
  }, []);
  const [playing, setPlaying] = useState(false);
  const [playFrom, setPlayFrom] = useState<{ generation: string; frame: number; composition: string; revision: string }>();
  const [muted, setMuted] = useState(false);
  const [playbackProgress, setPlaybackProgress] = useState<{ readonly sent: number; readonly shown: number }>();
  const [binTab, setBinTab] = useState<BinTab>("assets");
  const editorRef = useRef<HTMLDivElement>(null);
  const [singleColumn, setSingleColumn] = useState(false);
  const [splitSide, setSplitSide] = useState<"bin" | "properties" | "none">("bin");
  const [drawerSide, setDrawerSide] = useState<"bin" | "properties" | "none">("none");
  const timelineRoot = useRef<HTMLDivElement>(null);
  const timelineRegionId = useId();
  const stopPlayback = useCallback(() => {
    setPlaying(false);
    setPlaybackProgress(undefined);
    updateFrame(frameRef.current);
  }, []);

  // 1. Inspector & selection controller
  const inspectorCtrl = useInspectorController({ client, sessionRef, onFailure: setFailure });

  // 2. NLE Product Session sync, SSE coalescing, command queue, Undo/Redo, and clipboard
  const previewNodeOverridesRef = useRef<(generation: string, overrides: readonly PictureNodeOverride[]) => boolean>(() => false);
  const cancelTimelineInteractionRef = useRef<() => void>(() => {});
  const refreshShelfRef = useRef<() => void>(() => {});
  const sync = useNleSessionSync({
    client,
    locale,
    connection,
    onSessionExpired,
    sessionRef,
    selection: inspectorCtrl.selection,
    selectionRef: inspectorCtrl.selectionRef,
    transition: inspectorCtrl.transition,
    transitionRef: inspectorCtrl.transitionRef,
    crossfade: inspectorCtrl.crossfade,
    crossfadeRef: inspectorCtrl.crossfadeRef,
    selectedTrackRef: inspectorCtrl.selectedTrackRef,
    selectItems: inspectorCtrl.selectItems,
    setTransitionSelection: inspectorCtrl.setTransitionSelection,
    setCrossfadeSelection: inspectorCtrl.setCrossfadeSelection,
    setTrackSelection: inspectorCtrl.setTrackSelection,
    refreshInspector: inspectorCtrl.refreshInspector,
    planInspectorBatch: inspectorCtrl.planInspectorBatch,
    applyInspectorBatch: inspectorCtrl.applyInspectorBatch,
    frameRef,
    playheadTimeRef: playheadTime,
    setFrame,
    editTimeRef: resolveEditTime,
    navigationFrameRef: navigationFrame,
    sourceVisible: sourcePreview === undefined,
    showProgramme,
    stopPlayback,
    previewNodeOverridesRef,
    onCancelTimelineInteraction: () => cancelTimelineInteractionRef.current(),
    onShelfChanged: () => refreshShelfRef.current(),
    onFailure: setFailure,
  });

  const { session, timelineIndex } = sync;
  const source: MonitorSource | undefined = useMemo(() => {
    if (sourcePreview === undefined) return undefined;
    if (sourcePreview.kind === "project-media") {
      const entry = session?.media.entries.find(candidate => candidate.id === sourcePreview.id && candidate.state === "available");
      if (entry === undefined) return undefined;
      return {
        kind: "project-media",
        entry,
        ...(sourcePreview.autoplay === undefined ? {} : { autoplay: sourcePreview.autoplay }),
        requestToken: sourcePreview.token,
      };
    }
    const adopted = session === undefined
      ? undefined
      : findAdoptedPackAsset(session.media.entries, sourcePreview.packId, sourcePreview.assetRelPath);
    if (adopted !== undefined && adopted.state === "available") {
      return {
        kind: "project-media",
        entry: adopted,
        ...(sourcePreview.autoplay === undefined ? {} : { autoplay: sourcePreview.autoplay }),
        requestToken: sourcePreview.token,
      };
    }
    return {
      kind: "pack-asset",
      packId: sourcePreview.packId,
      cardId: sourcePreview.cardId,
      assetRelPath: sourcePreview.assetRelPath,
      mediaKind: sourcePreview.mediaKind,
      title: sourcePreview.title,
      resource: sourcePreview.resource,
      ...(sourcePreview.durationSeconds === undefined ? {} : { durationSeconds: sourcePreview.durationSeconds }),
      ...(sourcePreview.mediaType === undefined ? {} : { mediaType: sourcePreview.mediaType }),
      ...(sourcePreview.autoplay === undefined ? {} : { autoplay: sourcePreview.autoplay }),
      requestToken: sourcePreview.token,
    };
  }, [session, sourcePreview]);
  const timelineInteraction = useTimelineInteraction(timelineIndex?.scene.composition, sync.editVersion, sync.busy);
  cancelTimelineInteractionRef.current = timelineInteraction.cancel;
  const editTime = (position: number): ExactTemporalValue => {
    if (timelineIndex === undefined) throw new Error("Timeline is not open.");
    return timelineIndex.time.at(position, frameRef.current, playheadTime.current);
  };
  resolveEditTime.current = editTime;

  // 3. Panel layout, preview resolution tier, and playback transport preferences
  const reviewing = mode === "comments";
  const picture = session?.preview.state === "available" ? session.preview.programme : undefined;
  const composition = session?.canvas.composition;
  const playbackEnd = session?.timeline.scene.programmeEndFrame ?? 0;
  const editEnd = Math.max(playbackEnd, session?.timeline.scene.editEndFrame ?? 0);
  const inActiveProgramme = isInActiveProgramme(frame, playbackEnd, editEnd);
  const previewFrame = Math.min(Math.floor(frame), Math.max(0, playbackEnd - 1));
  const editRate = session?.timeline.scene.editRate;
  const canvasPixels = session === undefined ? 0 : session.canvas.canvas.width * session.canvas.canvas.height;
  const layout = useWorkspaceLayout({
    canvasPixels,
    sessionTier: picture?.tier,
    previewQuality: previewQualitySetting,
    ...(onSetPreviewQuality === undefined ? {} : { onSetPreviewQuality }),
    previewTransport,
    ...(onSetPreviewTransport === undefined ? {} : { onSetPreviewTransport }),
    onReportPreview: sync.reportPreview,
  });

  useEditorPosition(session, { at: playheadTime.current, selection: inspectorCtrl.selection, previewExpanded: layout.previewExpanded }, navigationFrame, value => {
    setFrame(studioFramePosition(value.at, sessionRef.current!.timeline.scene.editRate), value.at);
    sync.select(value.selection);
    layout.setPreviewExpanded(value.previewExpanded);
  });

  // 4. Programme WebGPU preview & playback engine
  const canPreview = source === undefined && session !== undefined;
  const canPlayProgramme = canPreview && playbackEnd > 0 && picture !== undefined;
  const requested = playing && canPreview && picture?.generation === playFrom?.generation ? playFrom : undefined;
  const previewQuality = usePreviewQuality({
    auto: layout.previewPreference === "auto" && layout.previewTransport === "realtime",
    playing,
    tier: layout.previewTier,
    maxTier: layout.softwareGpu ? "half" : "full",
    fps: editRate === undefined ? 0 : editRate.numerator / editRate.denominator,
    onTier: layout.adoptPreviewTier,
  });
  const programme = useProgrammePreview(
    picture,
    session?.canvas.canvas,
    playheadClock,
    playbackEnd,
    canPreview,
    scrubbing,
    sync.renderSegments !== undefined && sync.renderSegments.composition === composition && sync.renderSegments.projectRevision === session?.status.revision ? sync.renderSegments : undefined,
    {
      from: requested?.frame,
      fps: editRate === undefined ? 0 : editRate.numerator / editRate.denominator,
      muted,
      mode: layout.previewTransport,
      onFrame: publishPlayhead,
      onPresented: previewQuality,
      onHardwareGpu: layout.handleHardwareGpu,
      onProgress: setPlaybackProgress,
      onEnd: () => { setFrame(playbackEnd); setPlaying(false); setPlaybackProgress(undefined); },
      onError: message => { setFrame(frameRef.current); setFailure(message); setPlaying(false); setPlaybackProgress(undefined); },
    },
  );
  previewNodeOverridesRef.current = programme.previewNodeOverrides;

  useEffect(() => {
    if (!playing) {
      setPlaybackProgress(undefined);
      return;
    }
    if (programme.failure !== undefined || programme.deviceStatus !== undefined || !canPreview || picture === undefined || playFrom === undefined || playbackEnd <= 0) {
      stopPlayback();
      return;
    }
    if (picture.generation !== playFrom.generation) {
      if (picture.composition === playFrom.composition) {
        const resumeFrame = Math.max(0, Math.min(Math.floor(frameRef.current), playbackEnd - 1));
        setPlayFrom({
          generation: picture.generation,
          frame: resumeFrame,
          composition: picture.composition,
          revision: picture.revision,
        });
      } else {
        stopPlayback();
      }
    }
  }, [playing, canPreview, picture, playFrom, playbackEnd, programme.failure, programme.deviceStatus, stopPlayback]);

  useEffect(() => {
    if (!active && playing) stopPlayback();
  }, [active, playing, stopPlayback]);

  const togglePlayback = useCallback(() => {
    monitorIntentRef.current += 1;
    if (playing) { stopPlayback(); return; }
    if (sync.editsInFlight.current > 0 || !canPreview || playbackEnd <= 0 || picture === undefined) return;
    const start = frameRef.current >= playbackEnd ? 0 : Math.floor(frameRef.current);
    if (layout.previewTransport === "realtime") programme.unlockAudio();
    setPlaybackProgress(undefined);
    setFrame(start);
    setPlayFrom({
      generation: picture.generation,
      frame: start,
      composition: picture.composition,
      revision: picture.revision,
    });
    setPlaying(true);
  }, [canPreview, layout.previewTransport, picture, playbackEnd, playing, programme.unlockAudio, setFrame, stopPlayback, sync.editsInFlight]);

  const revealProgrammeFrame = useCallback((value: number) => {
    const target = Math.max(0, Math.min(editEnd, value));
    setFrame(target);
    setTimelineReveal({ frame: target });
  }, [editEnd, setFrame]);

  const seekProgramme = useCallback((value: number, reveal = true, phase: SeekPhase = "commit") => {
    const activeScene = sessionRef.current?.timeline.scene;
    if (phase === "cancel") {
      const origin = scrubOrigin.current;
      scrubOrigin.current = undefined;
      if (scrubbingRef.current) {
        scrubbingRef.current = false;
        setScrubbing(false);
      }
      if (origin && activeScene !== undefined && origin.composition === activeScene.composition) {
        const position = Math.min(editEnd, studioFramePosition(origin.at, activeScene.editRate));
        setFrame(position, position === origin.frame ? origin.at : undefined);
      }
      return;
    }
    const target = Math.max(0, Math.min(editEnd, value));
    if (playing) {
      setPlaying(false);
      setPlaybackProgress(undefined);
    }
    if (sourcePreview !== undefined) showProgramme();
    if (phase === "scrub") {
      if (!scrubOrigin.current && activeScene !== undefined) {
        scrubOrigin.current = {
          composition: activeScene.composition,
          frame: frameRef.current,
          at: playheadTime.current,
          target,
        };
      } else if (scrubOrigin.current !== undefined && !scrubbingRef.current && target !== scrubOrigin.current.target) {
        scrubbingRef.current = true;
        setScrubbing(true);
      }
      publishPlayhead(target);
      return;
    }
    if (scrubOrigin.current) {
      scrubOrigin.current = undefined;
      if (scrubbingRef.current) {
        scrubbingRef.current = false;
        setScrubbing(false);
      }
    }
    if (reveal) revealProgrammeFrame(target);
    else setFrame(target);
  }, [editEnd, playing, publishPlayhead, revealProgrammeFrame, setFrame, showProgramme, sourcePreview]);

  const changeReviewMode = useCallback((next: boolean) => {
    if (next === reviewing) return;
    if (next) { showProgramme(); sync.select([]); }
    onModeChange?.(next ? "comments" : "timeline");
  }, [onModeChange, reviewing, showProgramme, sync.select]);

  // 5. Leaf domain controllers: Review, Canvas Overlay, Catalog/Media Actions, and Keyboard Shortcuts
  const review = useReviewController({
    reviewing,
    projectId: projectId ?? client.projectId,
    document: session?.project.document,
    composition: session?.timeline.scene.composition,
    editRate,
    playbackEnd,
    frame,
    frameRef,
    playheadClock,
    seekProgramme,
    setPlaying,
    stopPlayback,
    onExitReview: () => changeReviewMode(false),
  });

  const visibleGeneration = programme.visible?.generation;
  const visibleContentRevision = programme.visible?.contentRevision ?? -1;
  const canvasCtrl = useCanvasOverlayController({
    session,
    sessionRef,
    timelineIndex,
    selection: inspectorCtrl.selection,
    transition: inspectorCtrl.transition,
    crossfade: inspectorCtrl.crossfade,
    selectedTrack: inspectorCtrl.selectedTrack,
    editVersion: sync.editVersion,
    externalEditRef: sync.externalEdit,
    inActiveProgramme,
    previewFrame,
    visibleContentRevision,
    busyRef: sync.busyRef,
    drafts: sync.drafts,
    previewPlacements: programme.previewPlacements,
    previewOpacity: programme.previewOpacity,
    sendCommand: sync.sendCommand,
    perform: sync.perform,
    acceptReceipt: sync.acceptReceipt,
    onFailure: setFailure,
  });

  const catalogCtrl = useCatalogAndMediaActions({
    client,
    locale,
    session,
    sessionRef,
    timelineIndex,
    timelineInteraction,
    frame,
    frameRef,
    playheadTimeRef: playheadTime,
    editTime,
    busy: sync.busy,
    busyRef: sync.busyRef,
    selection: inspectorCtrl.selection,
    activeTransition: sync.activeTransition,
    activeCrossfade: sync.activeCrossfade,
    selectedTrack: inspectorCtrl.selectedTrack,
    activeInspectorTab: inspectorCtrl.activeInspectorTab,
    focusedBus: inspectorCtrl.focusedBus,
    audioMixInspector: inspectorCtrl.audioMixInspector,
    perform: sync.perform,
    enqueue: sync.enqueue,
    storeSession: sync.storeSession,
    acceptReceipt: sync.acceptReceipt,
    currentGestureTimeline: sync.currentGestureTimeline,
    place: sync.place,
    showProgramme,
    stopPlayback,
    clearRemovedSource: path => setSourcePreview(previous => (previous?.kind === "project-media" && previous.id === path ? undefined : previous)),
    selectItems: inspectorCtrl.selectItems,
    setTrackSelection: inspectorCtrl.setTrackSelection,
    focusBus: inspectorCtrl.focusBus,
    requestInspectorTab: inspectorCtrl.requestInspectorTab,
    onFailure: setFailure,
  });
  refreshShelfRef.current = () => { void catalogCtrl.refreshShelf(); };

  const shortcutsRef = useRef<StudioShortcutsInput | undefined>(undefined);
  useStudioShortcuts(activeRef, sync.busyRef, shortcutsRef);

  const editorReady = session !== undefined && timelineIndex !== undefined;
  useEffect(() => {
    const element = editorRef.current;
    if (!editorReady || element === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(entries => {
      const width = entries.at(-1)?.contentRect.width;
      if (width === undefined) return;
      const next = width <= 580;
      setSingleColumn(prev => {
        if (prev === next) return prev;
        if (!next) setDrawerSide("none");
        return next;
      });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [editorReady]);

  useEffect(() => {
    if (!singleColumn || drawerSide === "none") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      setDrawerSide("none");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [singleColumn, drawerSide]);

  // Publish live SurfaceRegistry viewport context (composition, throttled playhead, selection/comment).
  const surfaceProjectId = projectId ?? client.projectId;
  const surfaceFps = editRate !== undefined && editRate.denominator > 0 ? editRate.numerator / editRate.denominator : 0;
  const surfaceSelectedIds = useMemo<readonly string[]>(() => {
    if (reviewing) return review.activeSelectedId === undefined ? [] : [review.activeSelectedId];
    if (inspectorCtrl.selection.length > 0) return inspectorCtrl.selection;
    if (inspectorCtrl.selectedTrack !== undefined) return [inspectorCtrl.selectedTrack];
    return [];
  }, [reviewing, review.activeSelectedId, inspectorCtrl.selection, inspectorCtrl.selectedTrack]);

  const publishNleSurfaceRef = useRef<() => void>(() => {});
  publishNleSurfaceRef.current = () => {
    if (!active) return;
    const currentComp = sessionRef.current?.timeline.scene.composition;
    const atSeconds = surfaceFps > 0 ? Math.round((playheadClock.read() / surfaceFps) * 1000) / 1000 : undefined;
    const focus: SurfaceFocusTarget = {
      ...(currentComp === undefined ? {} : { scope: currentComp }),
      ...(atSeconds === undefined ? {} : { at: Math.max(0, atSeconds) }),
      ...(surfaceSelectedIds.length > 0 ? { ids: surfaceSelectedIds } : {}),
    };
    publishSurfaceState({
      route: `/projects/${encodeURIComponent(surfaceProjectId)}/${mode}`,
      projectId: surfaceProjectId,
      mode,
      focused: windowFocused,
      ...(Object.keys(focus).length > 0 ? { focus } : {}),
    });
  };

  useEffect(() => {
    publishNleSurfaceRef.current();
  }, [active, windowFocused, surfaceProjectId, mode, composition, surfaceFps, surfaceSelectedIds]);

  useEffect(() => {
    if (!active) return;
    let timer: number | undefined;
    const unsubscribe = playheadClock.subscribe(() => {
      if (timer !== undefined) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        publishNleSurfaceRef.current();
      }, 200);
    });
    return () => {
      unsubscribe();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [active, playheadClock]);

  // Apply incoming `shell.navigate` focus anchors (composition switch -> seek -> select item/comment).
  const handledFocusTokenRef = useRef(0);
  const switchingFocusCompRef = useRef<number>(0);
  useEffect(() => {
    if (!active || pendingFocus === undefined || session === undefined || timelineIndex === undefined) return;
    if (pendingFocus.token === handledFocusTokenRef.current) return;
    const { focus } = pendingFocus;
    const currentScene = session.timeline.scene;
    if (focus.scope !== undefined && focus.scope !== currentScene.composition) {
      const targetComp = session.timeline.compositions.find(comp => comp.id === focus.scope);
      if (targetComp !== undefined) {
        if (switchingFocusCompRef.current !== pendingFocus.token) {
          switchingFocusCompRef.current = pendingFocus.token;
          void sync.navigate({
            composition: currentScene.composition,
            expectedRevision: session.status.revision,
            kind: "composition.select",
            target: targetComp.id,
          });
        }
        return;
      }
    }
    handledFocusTokenRef.current = pendingFocus.token;
    const fpsNow = currentScene.editRate.denominator > 0
      ? currentScene.editRate.numerator / currentScene.editRate.denominator
      : 0;
    if (focus.at !== undefined && fpsNow > 0) {
      seekProgramme(focus.at * fpsNow, true, "commit");
    }
    if (focus.ids !== undefined && focus.ids.length > 0) {
      if (reviewing) {
        const matchedComment = review.indexedComments.find(entry => focus.ids!.includes(entry.comment.id));
        if (matchedComment !== undefined) review.selectComment(matchedComment);
      } else {
        const validItems = focus.ids.filter(id => timelineIndex.items.has(id));
        if (validItems.length > 0) sync.select(validItems);
      }
    }
  }, [active, pendingFocus, session, timelineIndex, reviewing, review.indexedComments, review.selectComment, seekProgramme, sync]);

  if (session === undefined || timelineIndex === undefined) {
    shortcutsRef.current = undefined;
    return <div className="nle-editor nle-loading">{failure ?? t("studio.opening")}</div>;
  }

  const scene = session.timeline.scene;
  const fps = scene.editRate.numerator / scene.editRate.denominator;
  const expanded = layout.previewExpanded || reviewing;
  const classes = `nle-editor${expanded ? " nle-preview-expanded" : ""}${reviewing ? " nle-review-mode" : ""}`;
  const projectName = session.project.name;
  const operationContext = {
    composition: scene.composition,
    expectedRevision: session.status.revision,
  };
  const currentComposition = session.timeline.compositions.find(entry => entry.id === scene.composition)!;
  const activeTrack = inspectorCtrl.selectedTrack === undefined
    ? undefined
    : scene.tracks.find(track => track.id === inspectorCtrl.selectedTrack && track.kind !== "stack-close" && track.kind !== "space-close");
  const activeAudioTrack = activeTrack?.kind === "audio" ? activeTrack : undefined;
  const activeIsolatedStack = activeTrack?.kind === "stack-open" && activeTrack.isolate === true && !activeTrack.locked ? activeTrack : undefined;
  const masterBusDecl = scene.audioBuses.find(bus => bus.id === defaultNleAudioBusId);
  const compositionBusOptions = [
    { id: defaultNleAudioBusId, name: masterBusDecl?.name ?? t("audio.masterBus") },
    ...scene.audioBuses.filter(bus => bus.id !== defaultNleAudioBusId).map(bus => ({ id: bus.id, name: bus.name })),
  ];
  const mixTabActive = inspectorCtrl.selection.length === 0
    && sync.activeTransition === undefined
    && sync.activeCrossfade === undefined
    && activeTrack === undefined
    && inspectorCtrl.activeInspectorTab === "mix";
  const activeBusOption = inspectorCtrl.focusedBus !== undefined
    ? compositionBusOptions.find(bus => bus.id === inspectorCtrl.focusedBus!.id) ?? compositionBusOptions[0]
    : compositionBusOptions[0];
  const FloatingIcon = catalogCtrl.floatingDrag?.kind === "catalog" ? catalogDragIcon(catalogCtrl.floatingDrag.entry) : undefined;
  const previewAsset = (entry: NleStudioMediaEntry) => {
    stopPlayback();
    monitorIntentRef.current += 1;
    sourceTokenRef.current += 1;
    setDrawerSide("none");
    setSourcePreview({
      kind: "project-media",
      id: entry.id,
      autoplay: entry.kind === "audio",
      token: sourceTokenRef.current,
    });
  };
  const previewPackAsset = (card: StudioShelfAssetCard) => {
    stopPlayback();
    monitorIntentRef.current += 1;
    sourceTokenRef.current += 1;
    setDrawerSide("none");
    const adopted = findAdoptedPackAsset(sessionRef.current?.media.entries ?? [], card.packId, card.asset);
    if (adopted !== undefined && adopted.state === "available") {
      setSourcePreview({
        kind: "project-media",
        id: adopted.id,
        autoplay: card.assetKind === "audio",
        token: sourceTokenRef.current,
      });
      return;
    }
    const title = resolvePackText(card.title, locale) || card.asset.split("/").at(-1) || card.asset;
    setSourcePreview({
      kind: "pack-asset",
      packId: card.packId,
      cardId: card.id,
      assetRelPath: card.asset,
      mediaKind: card.assetKind,
      title,
      resource: packAssetMediaUrl(card.packId, card.asset),
      ...(card.durationSeconds === undefined ? {} : { durationSeconds: card.durationSeconds }),
      autoplay: card.assetKind === "audio",
      token: sourceTokenRef.current,
    });
  };
  const downloadShelfCardWithGuard = (card: StudioShelfCard, onDownloaded?: () => void) => {
    if (onDownloaded === undefined) {
      catalogCtrl.downloadShelfCard(card);
      return;
    }
    const capturedIntent = monitorIntentRef.current;
    catalogCtrl.downloadShelfCard(card, () => {
      if (monitorIntentRef.current === capturedIntent) onDownloaded();
    });
  };
  const activePreviewMediaId = source?.kind === "project-media" ? source.entry.id : undefined;
  const activePreviewCardKey = source?.kind === "pack-asset" ? packCardKey(source.packId, source.cardId) : undefined;
  const selectTimeline = (ids: readonly string[]) => { showProgramme(); sync.select(ids); };
  const isTimelineFileTarget = (target: EventTarget | null) =>
    target instanceof Element && timelineRoot.current?.contains(target) === true && target.closest(".nle-timeline-scroll") !== null;
  const blockWhileBusy = (event: React.SyntheticEvent) => {
    if (!sync.busyRef.current) return;
    event.preventDefault();
    event.stopPropagation();
  };

  shortcutsRef.current = {
    reviewing,
    review,
    hasSourcePreview: source !== undefined,
    previewExpanded: layout.previewExpanded,
    timelineIndex,
    selection: inspectorCtrl.selection,
    activeTransition: sync.activeTransition,
    activeCrossfade: sync.activeCrossfade,
    selectedTrack: inspectorCtrl.selectedTrack,
    frameRef,
    playbackEnd,
    editEnd,
    onExitReview: () => changeReviewMode(false),
    onShowProgramme: showProgramme,
    onCollapsePreview: () => layout.setPreviewExpanded(false),
    onSelect: sync.select,
    canReplay: sync.canReplay,
    onReplay: sync.replay,
    onSplit: sync.split,
    onEditGroup: sync.editGroup,
    onTogglePlayback: togglePlayback,
    onStopPlayback: () => setPlaying(false),
    onRevealFrame: revealProgrammeFrame,
    onRemoveSelection: sync.removeSelection,
  };

  return (
    <ProjectAssetsContext.Provider value={session.media.entries}>
      <InspectorDraftContext.Provider value={canvasCtrl.previewInspector}>
        <div
          className={active ? "nle-workspace nle-active" : "nle-workspace"}
          data-embedded="true"
          data-media-drop-blocked={catalogCtrl.mediaDropBlocked || undefined}
          onPointerDownCapture={blockWhileBusy}
          onMouseDownCapture={blockWhileBusy}
          onClickCapture={blockWhileBusy}
          onDoubleClickCapture={blockWhileBusy}
          onKeyDownCapture={blockWhileBusy}
          onBeforeInputCapture={blockWhileBusy}
          onSubmitCapture={blockWhileBusy}
          onDragOver={event => {
            if (!event.dataTransfer.types.includes("Files")) return;
            const intoTimeline = !sync.busyRef.current && isTimelineFileTarget(event.target);
            const intoLibrary = !sync.busyRef.current && event.defaultPrevented;
            event.preventDefault();
            event.dataTransfer.dropEffect = intoTimeline || intoLibrary ? "copy" : "none";
            catalogCtrl.setFileDragOverTimeline(intoTimeline);
          }}
          onDragLeave={event => {
            if (!event.dataTransfer.types.includes("Files")) return;
            if (!isTimelineFileTarget(event.relatedTarget ?? document.elementFromPoint(event.clientX, event.clientY))) {
              catalogCtrl.setFileDragOverTimeline(false);
            }
          }}
          onDrop={event => {
            catalogCtrl.setFileDragOverTimeline(false);
            if (event.defaultPrevented || event.dataTransfer.files.length === 0) return;
            event.preventDefault();
            if (!sync.busyRef.current && isTimelineFileTarget(event.target)) {
              stopPlayback();
              catalogCtrl.importProjectMedia(Array.from(event.dataTransfer.files), null, catalogCtrl.mediaPlacementAtPlayhead());
            }
          }}
        >
          <div
            ref={editorRef}
            className={classes}
            data-edit-busy={sync.busy || undefined}
            data-split-side={splitSide}
            data-drawer-side={singleColumn ? drawerSide : "none"}
            aria-busy={sync.busy || undefined}
            style={{
              "--nle-bin-minimum": `${minimumPanelWidths.bin}px`,
              "--nle-bin-preferred": `${layout.panelWidths.bin}px`,
              "--nle-properties-preferred": `${layout.panelWidths.properties}px`,
            } as React.CSSProperties}
          >
            <Notice
              closeLabel={t("common.dismissError")}
              message={!active ? undefined : failure}
              onClose={() => setFailure(undefined)}
            />
            <div className="nle-split-layout" style={{ "--nle-timeline-share": layout.timelineShare } as React.CSSProperties}>
              <div className="nle-upper">
                <aside className="nle-bin">
                  <StudioBinTabs selected={binTab} onSelect={setBinTab}/>
                  <AnimatePresence mode="popLayout" initial={false}>
                    <motion.div key={binTab} className="nle-bin-body" {...enterMotion(reduced)}>
                      <StudioBin
                        tab={binTab}
                        catalog={session.catalog}
                        editRate={scene.editRate}
                        media={session.media}
                        shelf={catalogCtrl.shelf}
                        ensuringKey={catalogCtrl.ensuringKey}
                        usedMedia={session.project.usedMedia}
                        disabled={false}
                        folderDrop={catalogCtrl.assetDrag.drag?.folder}
                        activePreviewMediaId={activePreviewMediaId}
                        activePreviewCardKey={activePreviewCardKey}
                        processSignals={{
                          audio: inspectorCtrl.selection.length > 0 && catalogCtrl.processTargets("audio", inspectorCtrl.selection, ["item"]).length === inspectorCtrl.selection.length,
                          picture: inspectorCtrl.selection.length > 0 && catalogCtrl.processTargets("picture", inspectorCtrl.selection, ["item"]).length === inspectorCtrl.selection.length,
                          pictureAdjust: inspectorCtrl.selection.length > 0 && catalogCtrl.processTargets("picture", inspectorCtrl.selection, ["adjust"]).length === inspectorCtrl.selection.length,
                          pictureAny: inspectorCtrl.selection.length > 0 && catalogCtrl.processTargets("picture", inspectorCtrl.selection, ["item", "adjust"]).length === inspectorCtrl.selection.length,
                          pictureStack: activeIsolatedStack !== undefined,
                          audioTrack: activeAudioTrack !== undefined && !activeAudioTrack.locked,
                          audioBus: mixTabActive,
                          ...(activeBusOption === undefined ? {} : { audioBusName: activeBusOption.name }),
                        }}
                        onImportMedia={catalogCtrl.importProjectMedia}
                        onEditMedia={catalogCtrl.changeMediaAsset}
                        onPlaceMedia={catalogCtrl.addProjectMedia}
                        onActivate={catalogCtrl.activateCatalogEntry}
                        onAdoptShelfComponent={catalogCtrl.adoptAndActivateShelfCard}
                        onAdoptShelfAsset={catalogCtrl.adoptAndPlaceShelfAsset}
                        onDownloadShelfCard={downloadShelfCardWithGuard}
                        onPreviewMedia={previewAsset}
                        onPreviewPackAsset={previewPackAsset}
                        onOpenMediaFolder={showProgramme}
                        onBeginMediaDrag={(event, entry, onClick) => catalogCtrl.assetDrag.start(event, { kind: "media", entry }, onClick)}
                        onBeginPresetDrag={(event, entry, onClick) => catalogCtrl.assetDrag.start(event, { kind: "catalog", entry }, onClick ?? (() => catalogCtrl.activateCatalogEntry(entry)))}
                      />
                    </motion.div>
                  </AnimatePresence>
                </aside>
                <PanelResizeHandle side="bin" label={t("resize.binPanel")} width={layout.panelWidths.bin} onResize={width => layout.resizePanel("bin", width)}/>
                <PreviewMonitor
                  projectName={projectName}
                  source={source}
                  onCloseSource={showProgramme}
                  mediaGeneration={session.media.derivedViews ? session.media.generation : undefined}
                  canvas={currentComposition.canvas}
                  canvasDisabled={false}
                  onCanvas={canvas => { void sync.place({ ...operationContext, kind: "composition.update", width: canvas.width, height: canvas.height }); }}
                  muted={muted}
                  onMute={() => setMuted(value => !value)}
                  expanded={expanded}
                  onExpand={() => layout.setPreviewExpanded(value => !value)}
                  preference={layout.previewPreference}
                  effective={layout.previewTier}
                  onPreference={layout.changePreviewPreference}
                  transport={layout.previewTransport}
                  onTransport={layout.changePreviewTransport}
                  prerenderEnabled={prerenderEnabled}
                  {...(onSetPrerender === undefined ? {} : { onPrerenderEnabled: onSetPrerender })}
                  onClearSegmentCache={programme.clearSegmentCache}
                  progress={playbackProgress}
                  {...(!expanded && !reviewing ? {
                    panelToggles: {
                      binOpen: singleColumn ? drawerSide === "bin" : splitSide === "bin",
                      propertiesOpen: singleColumn ? drawerSide === "properties" : splitSide === "properties",
                      onToggleBin: () => (singleColumn
                        ? setDrawerSide(current => (current === "bin" ? "none" : "bin"))
                        : setSplitSide(current => (current === "bin" ? "none" : "bin"))),
                      onToggleProperties: () => (singleColumn
                        ? setDrawerSide(current => (current === "properties" ? "none" : "properties"))
                        : setSplitSide(current => (current === "properties" ? "none" : "properties"))),
                    },
                  } : {})}
                  {...(reviewing ? {
                    review: {
                      compositions: session.timeline.compositions.map(comp => ({
                        id: comp.id,
                        name: comp.name,
                        isRoot: comp.id === session.project.rootComposition,
                      })),
                      activeComposition: scene.composition,
                      onSelectComposition: target => sync.navigate({ ...operationContext, kind: "composition.select", target }),
                      comments: review.visibleComments,
                      selectedCommentId: review.activeSelectedId,
                      hoveredCommentId: review.activeHoveredId,
                      onSelectComment: review.selectComment,
                      onHoverComment: review.hoverComment,
                      activeTool: review.activeTool,
                      onSelectTool: review.selectTool,
                      activeColor: review.activeColor,
                      onSelectColor: review.selectColor,
                      activeMarksCount: review.activeMarksCount,
                      onUndoMark: review.undoMark,
                      onClearMarks: review.clearMarks,
                      draftAnchorFrame: review.activeDraftAnchorFrame,
                      stepper: {
                        currentIndex: review.effectiveIndex,
                        total: review.visibleComments.length,
                        canPrevious: review.previousEntry !== undefined,
                        canNext: review.nextEntry !== undefined,
                        previous: () => { if (review.previousEntry !== undefined) review.selectComment(review.previousEntry); },
                        next: () => { if (review.nextEntry !== undefined) review.selectComment(review.nextEntry); },
                      },
                      disabled: playbackEnd <= 0 || (review.state.kind === "edit" && review.comments.busy),
                    },
                  } : {})}
                  programme={{
                    playheadClock,
                    frameGrid,
                    end: playbackEnd,
                    fps,
                    playing,
                    canPlay: canPlayProgramme,
                    toggle: togglePlayback,
                    seek: (value, phase = "commit") => {
                      const target = studioGridPosition(value, scene.editRate, frameGrid);
                      if (reviewing) review.seekPlayhead(target, phase);
                      else seekProgramme(target, phase === "commit", phase);
                    },
                    step: delta => {
                      const target = delta > 0 ? Math.floor(frameRef.current) + delta : Math.ceil(frameRef.current) + delta;
                      if (reviewing) review.seekPlayhead(target);
                      else seekProgramme(target);
                    },
                  }}
                >
                  <div className="nle-editable-preview" style={{ "--canvas-ratio": session.canvas.canvas.width / session.canvas.canvas.height } as React.CSSProperties}>
                    <div className="studio-canvas">
                      {programme.documents.map(entry => (
                        <ProgrammePreviewCanvas
                          key={`${entry.generation}:${programme.mountRevision}`}
                          entry={entry}
                          workerUrl={programme.workerUrl}
                          title={t("studio.programmePreview")}
                          visible={visibleGeneration !== undefined}
                          playheadClock={playheadClock}
                          playbackEnd={playbackEnd}
                          editEnd={editEnd}
                          onReady={programme.loaded}
                          onMessage={programme.receiveMessage}
                        />
                      ))}
                    </div>
                    {programme.hibernated && programme.deviceStatus === undefined && programme.failure === undefined && (
                      <div className="studio-hibernated-banner" role="status">
                        <span className="studio-software-gpu-text">{t("studio.previewHibernated")}</span>
                      </div>
                    )}
                    {layout.softwareGpu && !softwareGpuDismissed && !programme.hibernated && programme.deviceStatus === undefined && programme.failure === undefined && (
                      <div
                        className="studio-software-gpu-banner"
                        role="status"
                        title={t("studio.softwareGpuGuidance")}
                      >
                        <span className="studio-software-gpu-text">{t("studio.softwareGpuNotice")}</span>
                        <button
                          type="button"
                          className="studio-software-gpu-action"
                          disabled={diagnosticsCopyState === "copying"}
                          onClick={() => void handleCopyRenderDiagnostics()}
                        >
                          {diagnosticsCopyState === "copied"
                            ? t("studio.diagnosticsCopied")
                            : diagnosticsCopyState === "failed"
                              ? t("studio.diagnosticsCopyFailed")
                              : t("studio.copyRenderDiagnostics")}
                        </button>
                        <button
                          type="button"
                          className="studio-software-gpu-dismiss"
                          aria-label={t("studio.dismissNotice")}
                          onClick={() => setSoftwareGpuDismissed(true)}
                        >
                          ×
                        </button>
                      </div>
                    )}
                    {(programme.deviceStatus !== undefined || programme.failure !== undefined) && (
                      <div
                        className="studio-preview-device-overlay"
                        data-state={programme.deviceStatus?.state ?? "failed"}
                        role={(programme.deviceStatus?.state ?? "failed") === "failed" ? "alert" : "status"}
                      >
                        {programme.deviceStatus === undefined && programme.failureFrame !== undefined && (
                          <span className="studio-preview-error-frame">
                            {timecode(programme.failureFrame, fps)}
                          </span>
                        )}
                        <p>{programme.deviceStatus?.message ?? programme.failure}</p>
                        {programme.deviceStatus?.guidance !== undefined && (
                          <p className="studio-preview-device-guidance">{programme.deviceStatus.guidance}</p>
                        )}
                        {(programme.deviceStatus?.state ?? "failed") === "failed" && (
                          <div className="studio-preview-overlay-actions">
                            <button type="button" className="button" onClick={programme.recoverPreview}>
                              {t("studio.reloadPreview")}
                            </button>
                            <button
                              type="button"
                              className="button studio-preview-diag-btn"
                              disabled={diagnosticsCopyState === "copying"}
                              onClick={() => void handleCopyRenderDiagnostics()}
                            >
                              {diagnosticsCopyState === "copied"
                                ? t("studio.diagnosticsCopied")
                                : diagnosticsCopyState === "failed"
                                  ? t("studio.diagnosticsCopyFailed")
                                  : t("studio.copyRenderDiagnostics")}
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                    {reviewing && (
                      <ReviewOverlay
                        playheadClock={playheadClock}
                        fps={fps}
                        end={playbackEnd}
                        playing={playing}
                        canPlay={canPlayProgramme}
                        disabled={playbackEnd <= 0 || (review.state.kind === "edit" && review.comments.busy)}
                        state={review.state}
                        activeColor={review.activeColor}
                        comments={review.visibleComments}
                        editingNumber={review.editingNumber}
                        onSelectComment={review.selectComment}
                        onHoverComment={review.hoverComment}
                        onSelectMark={review.selectMark}
                        onHoverMark={review.hoverMark}
                        onCreateMark={review.createMark}
                        onUpdateMark={review.updateMark}
                        onDeleteMark={review.deleteMark}
                        onTogglePlayback={togglePlayback}
                        onBeginDraw={() => setPlaying(false)}
                        onJumpToAnchor={review.jumpToAnchor}
                        onMoveAnchorToCurrentFrame={review.moveAnchorToCurrentFrame}
                        onSaveEdit={review.saveEdit}
                        onCancelEdit={review.cancelEdit}
                      />
                    )}
                    {!reviewing && !playing && !scrubbing && source === undefined && (
                      <CanvasControls
                        scene={session.canvas}
                        active={canvasCtrl.activeItems}
                        selection={inspectorCtrl.selection}
                        disabled={!inActiveProgramme || visibleGeneration === undefined}
                        timeSeconds={fps > 0 ? previewFrame / fps : 0}
                        onSelect={sync.select}
                        pendingFrames={canvasCtrl.pendingCanvas.byItem}
                        scope={`${scene.composition}:${sync.editVersion}:${previewFrame}`}
                        sourceExtent={programme.sourceExtent}
                        onGesture={canvasCtrl.setCanvasDragging}
                        onDraft={canvasCtrl.drawCanvasDraft}
                        onCommit={canvasCtrl.commitCanvasDraft}
                      />
                    )}
                  </div>
                </PreviewMonitor>
                <PanelResizeHandle side="properties" label={reviewing ? t("resize.commentsPanel") : t("resize.propertiesPanel")} width={layout.panelWidths.properties} onResize={width => layout.resizePanel("properties", width)}/>
                <aside className="nle-properties" aria-label={reviewing ? t("studio.commentsPanel") : t("studio.propertiesPanel")}>
                  {reviewing ? (
                    <LiveReviewPanel
                      key={scene.composition}
                      playheadClock={playheadClock}
                      review={review.comments}
                      projectId={surfaceProjectId}
                      projectName={projectName}
                      document={session.project.document}
                      composition={scene.composition}
                      indexedComments={review.indexedComments}
                      visibleComments={review.visibleComments}
                      fps={fps}
                      endFrame={playbackEnd}
                      hasProgramme={playbackEnd > 0}
                      filter={review.filter}
                      onFilterChange={review.setFilter}
                      state={review.state}
                      revealComment={review.revealComment}
                      composerRef={review.composerRef}
                      onSelectComment={review.selectComment}
                      onHoverComment={review.hoverComment}
                      onLocateInTimeline={review.locateInTimeline}
                      onToggleResolved={review.toggleResolved}
                      onDeleteComment={review.deleteComment}
                      onStartEdit={review.startEdit}
                      onChangeDraftText={review.changeDraftText}
                      onSubmitCompose={review.submitCompose}
                      onCancelCompose={review.cancelCompose}
                      onJumpToAnchor={review.jumpToAnchor}
                      onMoveAnchorToCurrentFrame={review.moveAnchorToCurrentFrame}
                      onToggleAnnotateFromComposer={() => review.selectTool(review.activeTool === "select" ? "path" : "select")}
                      onHoverMark={review.hoverMark}
                      onDeleteMark={review.deleteMark}
                      onClearMarks={review.clearMarks}
                      onChangeEditText={review.changeEditText}
                      onSaveEdit={review.saveEdit}
                      onCancelEdit={review.cancelEdit}
                    />
                  ) : (
                    <StudioInspectorPane
                      session={session}
                      timelineIndex={timelineIndex}
                      selection={inspectorCtrl.selection}
                      selectedTransition={sync.selectedTransition}
                      selectedCrossfade={sync.selectedCrossfade}
                      activeTrack={activeTrack}
                      compositionBusOptions={compositionBusOptions}
                      transitionInspector={inspectorCtrl.transitionInspector}
                      trackInspector={inspectorCtrl.trackInspector}
                      audioMixInspector={inspectorCtrl.audioMixInspector}
                      inspector={inspectorCtrl.inspector}
                      focusedBus={inspectorCtrl.focusedBus}
                      inspectorTabRequest={inspectorCtrl.inspectorTabRequest}
                      highlightedBus={catalogCtrl.catalogDrag?.drop?.busProcess}
                      editVersion={sync.editVersion}
                      revisionOrder={sync.revisionOrder}
                      playheadClock={playheadClock}
                      frame={frame}
                      playbackEnd={playbackEnd}
                      canvasDragging={canvasCtrl.canvasDragging}
                      pendingCanvasByItem={canvasCtrl.pendingCanvas.byItem}
                      pictureExtentForItem={itemId => (programme.visible?.generation === picture?.generation ? programme.sourceExtent(itemId) : undefined)}
                      drafts={sync.drafts}
                      operationContext={operationContext}
                      onTabChange={inspectorCtrl.setActiveInspectorTab}
                      onFocusBus={inspectorCtrl.focusBus}
                      onCommand={sync.command}
                      onSendCommand={sync.sendCommand}
                      onOperateAndAccept={(operation, options) => sync.perform(async () => {
                        const receipt = await client.operate(operation);
                        options?.onReceipt?.(receipt);
                        await sync.acceptReceipt(receipt, undefined, options?.waitForInspector ? { waitForInspector: true } : undefined);
                      })}
                      onInspectorEdit={canvasCtrl.inspectorEdit}
                      onCommitInspectorGesture={submit => sync.commitGestureEdit("inspector", submit)}
                      onEditProcess={sync.editProcess}
                      onEditTrackProcess={sync.editTrackProcess}
                      onEditBusProcess={sync.editBusProcess}
                      onUpdateCrossfade={sync.updateCrossfade}
                      onCommitCanvasDraft={canvasCtrl.commitCanvasDraft}
                      onSeekFrame={targetFrame => seekProgramme(targetFrame, false, "commit")}
                      onRemoveAnimation={(target, property) => sync.perform(async () => {
                        const receipt = await client.operate({ ...operationContext, kind: "animate.remove", target, property });
                        await sync.acceptReceipt(receipt, undefined, { waitForInspector: true });
                      })}
                    />
                  )}
                </aside>
                {singleColumn && drawerSide !== "none" && !expanded && !reviewing && (
                  <button
                    type="button"
                    className="nle-drawer-backdrop"
                    aria-label={t("common.close")}
                    onClick={() => setDrawerSide("none")}
                  />
                )}
              </div>
              {!expanded && <TimelineResizeHandle controls={timelineRegionId} onResize={layout.resizeTimeline}/>}
              <div className="nle-timeline-mount" id={timelineRegionId} ref={timelineRoot}>
                <Timeline
                  index={timelineIndex}
                  interaction={timelineInteraction}
                  active={active && !expanded}
                  playheadClock={playheadClock}
                  playheadTime={playheadTime.current}
                  frameGrid={frameGrid}
                  onFrameGridChange={changeFrameGrid}
                  session={session}
                  editVersion={sync.editVersion}
                  frame={frame}
                  playing={playing}
                  reveal={timelineReveal}
                  renderSegments={sync.renderSegments !== undefined && sync.renderSegments.composition === composition && sync.renderSegments.projectRevision === session.status.revision ? sync.renderSegments : undefined}
                  selection={inspectorCtrl.selection}
                  canUndo={sync.canReplay("undo")}
                  canRedo={sync.canReplay("redo")}
                  onSeek={(value, phase) => seekProgramme(value, false, phase)}
                  onStopPlayback={stopPlayback}
                  onSelect={selectTimeline}
                  selectedTrack={activeTrack?.id}
                  onSelectTrack={sync.selectTrack}
                  selectedTransition={sync.activeTransition}
                  onSelectTransition={sync.selectTransition}
                  onTransitionResize={sync.resizeTransition}
                  selectedCrossfade={sync.activeCrossfade}
                  onSelectCrossfade={sync.selectCrossfade}
                  onAddCrossfade={sync.addCrossfade}
                  onCrossfadeResize={sync.resizeCrossfade}
                  drop={catalogCtrl.assetDrag.drag?.drop}
                  placement={catalogCtrl.placementDraft}
                  fileDrop={catalogCtrl.filePlacement?.composition === scene.composition
                    ? { frame: studioFramePosition(catalogCtrl.filePlacement.at, scene.editRate), pending: true }
                    : catalogCtrl.fileDragOverTimeline && !sync.busy ? { frame, pending: false } : undefined}
                  onFreeze={(item, position) => {
                    stopPlayback();
                    return sync.place({ ...operationContext, kind: "media.freeze", item, at: editTime(position) });
                  }}
                  onMove={(intent, continuation) => sync.commitTimelineEdit(current => {
                    const operation = {
                      ...operationContext,
                      kind: "timeline.drop" as const,
                      ...intent,
                      expectedRevision: current.status.revision,
                    };
                    if (continuation === undefined) return client.operate(operation);
                    const track = current.timeline.scene.tracks.find(row => row.items.some(item => item.id === intent.anchor));
                    const anchor = track?.items.find(item => item.id === intent.anchor);
                    if (track === undefined || anchor === undefined) throw new Error(nleT("studio.movingClipMissing"));
                    return client.operate({
                      ...operation,
                      delta: subtractExactTemporalValues(continuation.start, anchor.start),
                      target: continuation.followAnchorTrack ? { kind: "track", track: track.id } : intent.target,
                    });
                  })}
                  onTrimGesture={(item, edge, at) => sync.commitTimelineGesture({ ...operationContext, kind: "timeline.trim", items: [item], edge, at })}
                  onRoll={(left, right, at) => sync.commitTimelineGesture({ ...operationContext, kind: "timeline.roll", left, right, at })}
                  onTrim={(items, edge, position) => sync.place({ ...operationContext, kind: "timeline.trim", items, edge, at: editTime(position) })}
                  onSplit={sync.split}
                  onRemove={sync.removeSelection}
                  onItemEnabled={(id, enabled) => {
                    const itemKind = timelineIndex.items.get(id)?.kind;
                    const kind = itemKind === "camera" ? "camera-shot.update" : itemKind === "rig" ? "rig-item.update" : "item.patch";
                    void sync.place({ ...operationContext, kind, item: id, enabled });
                  }}
                  onTrackEnabled={(track, enabled) => {
                    const row = scene.tracks.find(candidate => candidate.id === track);
                    if (row === undefined) return;
                    if (row.kind === "stack-open" || row.kind === "space-open") {
                      void sync.place({ ...operationContext, kind: "picture-container.update", container: track, enabled });
                    } else if (row.kind !== "stack-close" && row.kind !== "space-close") {
                      void sync.place({ ...operationContext, kind: "track.update", track, enabled });
                    }
                  }}
                  onTrackLocked={(track, locked) => sync.place({ ...operationContext, kind: "track-lock.set", track, locked })}
                  onCompositionCreate={(name, canvas) => void sync.perform(async () => {
                    const result = await client.operate({ ...operationContext, kind: "composition.create", name, width: canvas.width, height: canvas.height });
                    const id = result.result?.composition;
                    if (typeof id !== "string") throw new Error(nleT("studio.copyMissing"));
                    await sync.openCreatedComposition(id, result);
                  })}
                  onCompositionMove={(id, before) => sync.commitTimelineGesture({
                    ...operationContext,
                    kind: "composition.move",
                    target: id,
                    ...(before === undefined ? {} : { before }),
                  })}
                  onCompositionInsert={compSource => sync.place({ ...operationContext, kind: "composition.materialize", source: compSource, at: editTime(frameRef.current) })}
                  onCompositionCopy={compSource => void sync.perform(async () => {
                    const result = await client.operate({ ...operationContext, kind: "composition.duplicate", source: compSource });
                    const copy = result.result?.composition;
                    if (typeof copy !== "string") throw new Error(nleT("studio.copyMissing"));
                    await sync.openCreatedComposition(copy, result);
                  })}
                  onCompositionRoot={id => void sync.place({ ...operationContext, kind: "project.update", rootComposition: id })}
                  onCompositionRemove={id => {
                    if (id !== scene.composition) {
                      void sync.place({ ...operationContext, kind: "composition.remove", target: id });
                      return;
                    }
                    void sync.perform(async () => {
                      const result = await client.operate({ ...operationContext, kind: "composition.select", target: session.project.rootComposition });
                      await sync.acceptReceipt(result);
                      const removed = await client.operate({
                        composition: session.project.rootComposition,
                        expectedRevision: result.status.revision,
                        kind: "composition.remove",
                        target: id,
                      });
                      await sync.acceptReceipt(removed);
                      inspectorCtrl.selectItems([]);
                      setFrame(0);
                    });
                  }}
                  onRippleRemove={items => void sync.perform(async () => {
                    if (items.length === 0) return;
                    await sync.acceptReceipt(await client.operate({
                      ...operationContext,
                      kind: "timeline.ripple-remove",
                      items: items.map(item => item.id),
                      tracks: [...new Set(items.map(item => item.track))],
                    }));
                    inspectorCtrl.selectItems([]);
                  }, { pausePlayback: true })}
                  onCloseGap={(track, positions) => void sync.perform(async () => {
                    if (positions.length === 0) return;
                    const current = sessionRef.current!;
                    if (positions.length === 1) {
                      await sync.acceptReceipt(await client.operate({
                        composition: current.timeline.scene.composition,
                        expectedRevision: current.status.revision,
                        kind: "timeline.close-gap",
                        tracks: [track],
                        at: positions[0]!,
                      }));
                      return;
                    }
                    const applied = await client.applyBatch({
                      composition: current.timeline.scene.composition,
                      expectedRevision: current.status.revision,
                      operations: positions.map(at => ({
                        kind: "timeline.close-gap" as const,
                        tracks: [track],
                        at,
                      })),
                    });
                    const status = await client.refreshSession();
                    await sync.acceptReceipt({
                      operation: "timeline.close-gap",
                      status,
                      projectChanged: applied.commandCount > 0,
                      invalidated: applied.commandCount > 0
                        ? ["project", "timeline", "canvas", "inspector", "preview", "delivery"]
                        : [],
                    });
                  }, { pausePlayback: true })}
                  onCompoundUnique={item => sync.place({ ...operationContext, kind: "composition.make-unique", item })}
                  onCompoundExplode={item => sync.place({ ...operationContext, kind: "composition.explode", item })}
                  onTrackMove={(track, before) => sync.commitTimelineGesture({ ...operationContext, kind: "timeline.track-reorder", track, ...(before === undefined ? {} : { before }) })}
                  onComposition={target => sync.navigate({ ...operationContext, kind: "composition.select", target })}
                  onEnterComposition={item => sync.navigate({ ...operationContext, kind: "composition.enter", item, at: editTime(frame) })}
                  onReturnComposition={() => sync.navigate({ ...operationContext, kind: "composition.return" })}
                  onCompound={items => sync.place({ ...operationContext, kind: "composition.compound", items, name: t("comp.compoundName") })}
                  onEditGroup={sync.editGroup}
                  exportControl={<ExportVideo session={session} disabled={false} localFilesystem={localFilesystem} {...(projectId === undefined ? {} : { projectId })}/>}
                  onUndo={() => sync.replay("undo")}
                  onRedo={() => sync.replay("redo")}
                />
              </div>
            </div>
            {catalogCtrl.floatingDrag !== undefined && (
              <div
                className="nle-floating-preview nle-drag-card"
                aria-hidden="true"
                style={{
                  left: Math.max(4, Math.min(catalogCtrl.floatingDrag.x + 12, window.innerWidth - 164)),
                  top: Math.max(4, Math.min(catalogCtrl.floatingDrag.y + 12, window.innerHeight - 46)),
                }}
              >
                {catalogCtrl.floatingDrag.kind === "media"
                  ? <MediaThumbnail entry={catalogCtrl.floatingDrag.entry} mediaGeneration={session.media.generation}/>
                  : FloatingIcon && <span className="nle-drag-card-icon"><FloatingIcon size={16}/></span>}
                <span className="nle-drag-card-name">
                  {catalogCtrl.floatingDrag.kind === "media" ? mediaFileLabel(catalogCtrl.floatingDrag.entry) : catalogCtrl.floatingDrag.entry.title}
                </span>
              </div>
            )}
          </div>
        </div>
      </InspectorDraftContext.Provider>
    </ProjectAssetsContext.Provider>
  );
}
