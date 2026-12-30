import type { NleCanvas } from "@hypit/nle";
import { mediaFileLabel } from "@hypit/nle/session/shared";
import { Menu } from "@base-ui/react/menu";
import {
  ArrowLeft, ArrowLeftRight, ArrowUpRight, AudioLines, Brush, Check, ChevronDown, ChevronLeft, ChevronRight,
  Gauge, Maximize2, Minimize2, MousePointer2, PanelLeft, PanelRight, Pause, Play, Proportions, SquareDashed, StepBack,
  StepForward, Type, Undo2, Volume2, VolumeX, X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { NleStudioMediaEntry, NleStudioPlayableMediaProjection } from "@hypit/nle/session/protocol";
import { nleStudioPreviewPreferences, type NleStudioPreviewPreference, type NleStudioPreviewTier } from "@hypit/nle/session/shared";
import type { ProgrammePlaybackMode } from "./programme-playback.js";
import { PackAudioWaveform, SourceWaveform, StaticWaveform } from "./SourceWaveform.js";
import { IconButton } from "./common.js";
import { useNleT } from "./i18n.js";
import { libraryMediaType } from "./library-media.js";
import { isNleShortcutBlocked } from "./shortcuts.js";
import { useNleClient } from "./api.js";
import { usePlayheadFrame, type PlayheadClock } from "./playhead-clock.js";
import { ReviewColorButton } from "./ReviewColorButton.js";
import { ReviewScrubber } from "./ReviewScrubber.js";
import { reviewTimecode, type IndexedReviewComment, type ReviewAnnotationTool } from "./review-model.js";
import { timecode } from "./timecode.js";
import {
  CANVAS_ASPECT_PRESETS,
  CANVAS_RESOLUTION_TIERS,
  canvasForAspectPreset,
  canvasForResolutionTier,
  formatCanvasPixels,
  formatCanvasRatioLabel,
  matchCanvasAspectPreset,
  matchCanvasResolutionTier,
  swapCanvasOrientation,
} from "./canvas-presets.js";

export type MonitorSource =
  | {
      readonly kind: "project-media";
      readonly entry: NleStudioMediaEntry;
      readonly autoplay?: boolean | undefined;
      readonly requestToken?: number | undefined;
    }
  | {
      readonly kind: "pack-asset";
      readonly packId: string;
      readonly cardId: string;
      readonly assetRelPath: string;
      readonly mediaKind: "audio" | "video" | "image";
      readonly title: string;
      readonly resource: string;
      readonly waveform?: readonly number[] | undefined;
      readonly durationSeconds?: number | undefined;
      readonly mediaType?: string | undefined;
      readonly autoplay?: boolean | undefined;
      readonly requestToken?: number | undefined;
    };

function monitorSourceType(source: MonitorSource | undefined): "image" | "video" | "audio" | undefined {
  if (source === undefined) return undefined;
  if (source.kind === "pack-asset") return source.mediaKind;
  const kind = libraryMediaType(source.entry);
  return kind === "image" || kind === "video" || kind === "audio" ? kind : undefined;
}

function monitorSourceResource(source: MonitorSource | undefined): string | undefined {
  if (source === undefined) return undefined;
  return source.kind === "project-media" ? source.entry.resource : source.resource;
}

function monitorSourceKeyBase(source: MonitorSource | undefined): string | undefined {
  if (source === undefined) return undefined;
  return source.kind === "project-media" ? `project:${source.entry.id}` : `pack:${source.packId}:${source.assetRelPath}`;
}

type SourcePlayback = {
  readonly key: string | undefined;
  readonly attempt: number;
  readonly failed: boolean;
  readonly playing: boolean;
  readonly time: number;
  readonly duration: number;
};

function AspectFrameGlyph({ width, height }: { readonly width: number; readonly height: number }) {
  const maxSpan = 11;
  const ratio = width / height;
  const rectW = ratio >= 1 ? maxSpan : Math.max(4.5, maxSpan * ratio);
  const rectH = ratio >= 1 ? Math.max(4.5, maxSpan / ratio) : maxSpan;
  const x = (14 - rectW) / 2;
  const y = (14 - rectH) / 2;
  return (
    <svg className="nle-aspect-glyph" width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <rect x={x} y={y} width={rectW} height={rectH} rx="1.4" stroke="currentColor" strokeWidth="1.35"/>
    </svg>
  );
}

function initialPlayback(key: string | undefined): SourcePlayback {
  return { key, attempt: 0, failed: false, playing: false, time: 0, duration: 0 };
}

function usePlayableVideo(
  source: MonitorSource | undefined,
  isVideo: boolean,
): { readonly playable: NleStudioPlayableMediaProjection | undefined; readonly retryProxy: () => void } {
  const client = useNleClient();
  const [reads, setReads] = useState(0);
  const [resolved, setResolved] = useState<{
    readonly source: NleStudioMediaEntry;
    readonly value: NleStudioPlayableMediaProjection;
  }>();
  const projectEntry = source?.kind === "project-media" ? source.entry : undefined;
  const active = projectEntry !== undefined && isVideo && projectEntry.state === "available" && projectEntry.resource !== undefined;
  useEffect(() => {
    if (!active || projectEntry === undefined || projectEntry.resource === undefined) return;
    let stale = false;
    void client.readPlayableMedia(projectEntry.id).then(value => {
      if (!stale) setResolved({ source: projectEntry, value });
    }, () => {
      if (!stale && projectEntry.resource !== undefined) {
        setResolved({ source: projectEntry, value: { resource: projectEntry.resource, origin: "source" } });
      }
    });
    return () => { stale = true; };
  }, [active, client, projectEntry, reads]);
  const retryProxy = useCallback(() => {
    if (projectEntry !== undefined) void client.retryMediaProxy(projectEntry.id).then(() => setReads(count => count + 1));
  }, [client, projectEntry]);
  const playable: NleStudioPlayableMediaProjection | undefined = source?.kind === "pack-asset" && isVideo
    ? { resource: source.resource, origin: "source" }
    : active && resolved?.source === projectEntry ? resolved?.value : undefined;
  return { playable, retryProxy };
}

function useSourcePlayback(
  source: MonitorSource | undefined,
  sourceType: "image" | "video" | "audio" | undefined,
  mediaDuration: number | undefined,
  playable: NleStudioPlayableMediaProjection | undefined,
) {
  const resource = monitorSourceResource(source);
  const videoSrc = playable?.resource ?? resource;
  const companionAudioSrc = playable !== undefined && playable.origin !== "source" ? playable.audioResource : undefined;
  const keyBase = monitorSourceKeyBase(source);
  const key = keyBase === undefined ? undefined : JSON.stringify([keyBase, videoSrc, companionAudioSrc ?? null]);
  const [state, setState] = useState(() => initialPlayback(key));
  if (state.key !== key) setState(initialPlayback(key));

  const media = useRef<HTMLMediaElement | null>(null);
  const companionAudio = useRef<HTMLAudioElement | null>(null);
  const attach = useCallback((element: HTMLMediaElement | null) => {
    media.current = element;
    if (element === null) return;
    return () => { media.current = null; element.pause(); };
  }, []);
  const attachAudio = useCallback((element: HTMLAudioElement | null) => {
    companionAudio.current = element;
    if (element === null) return;
    return () => { companionAudio.current = null; element.pause(); };
  }, []);

  const syncCompanionAudio = useCallback((element: HTMLMediaElement, forceSeek = false) => {
    const audio = companionAudio.current;
    if (audio === null) return;
    if (element.paused || element.ended) {
      if (!audio.paused) audio.pause();
      if (forceSeek && audio.readyState >= 1) {
        audio.currentTime = Math.min(element.currentTime, Number.isFinite(audio.duration) ? audio.duration : element.currentTime);
      }
      return;
    }
    if (audio.readyState >= 1 && (forceSeek || Math.abs(audio.currentTime - element.currentTime) > 0.12)) {
      audio.currentTime = Math.min(element.currentTime, Number.isFinite(audio.duration) ? audio.duration : element.currentTime);
    }
    if (audio.paused) {
      void audio.play().catch(() => { /* Companion audio codec may be unsupported; keep video playing. */ });
    }
  }, []);

  const playableEnd = useCallback((element: HTMLMediaElement) => Math.min(element.duration, mediaDuration ?? Infinity), [mediaDuration]);
  const read = useCallback((element: HTMLMediaElement) => {
    if (media.current !== element) return;
    const time = Math.min(element.currentTime, mediaDuration ?? Infinity);
    if (mediaDuration !== undefined && time >= mediaDuration && !element.paused) element.pause();
    syncCompanionAudio(element);
    const duration = Number.isFinite(element.duration) ? element.duration : 0;
    const playing = !element.paused && !element.ended;
    setState(previous => previous.time === time && previous.duration === duration && previous.playing === playing
      ? previous : { ...previous, playing, time, duration });
  }, [mediaDuration, syncCompanionAudio]);
  const readEvent = (event: { readonly currentTarget: HTMLMediaElement }) => read(event.currentTarget);
  const fail = useCallback(() => {
    companionAudio.current?.pause();
    setState(previous => ({ ...previous, failed: true, playing: false }));
  }, []);
  const seek = useCallback((position: number) => {
    const element = media.current;
    if (element === null || element.readyState < 1) return;
    const end = playableEnd(element);
    if (!Number.isFinite(end) || end <= 0) return;
    element.currentTime = Math.max(0, Math.min(end, position));
    syncCompanionAudio(element, true);
    read(element);
  }, [playableEnd, read, syncCompanionAudio]);
  const step = useCallback((seconds: number) => seek((media.current?.currentTime ?? 0) + seconds), [seek]);
  const toggle = useCallback(() => {
    const element = media.current;
    if (element === null) return;
    if (!element.paused) {
      element.pause();
      companionAudio.current?.pause();
      return;
    }
    if (element.ended || element.currentTime >= playableEnd(element)) seek(0);
    syncCompanionAudio(element, true);
    void element.play().catch((error: unknown) => {
      if (media.current === element && !(error instanceof DOMException && error.name === "AbortError")) fail();
    });
  }, [fail, playableEnd, seek, syncCompanionAudio]);

  useEffect(() => {
    if (!state.playing) return;
    let animation = 0;
    const tick = () => {
      if (media.current !== null) read(media.current);
      animation = requestAnimationFrame(tick);
    };
    animation = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(animation);
  }, [read, state.playing]);

  const timed = sourceType === "audio" || sourceType === "video";
  const autoplay = source?.autoplay === true && timed;
  const requestToken = source?.requestToken;
  useEffect(() => {
    if (!autoplay || key === undefined) return;
    const element = media.current;
    if (element === null) return;
    if (element.readyState >= 1) {
      element.currentTime = 0;
    }
    syncCompanionAudio(element, true);
    void element.play().catch((error: unknown) => {
      if (media.current !== element) return;
      if (error instanceof DOMException && (error.name === "AbortError" || error.name === "NotAllowedError")) return;
      fail();
    });
  }, [autoplay, fail, key, requestToken, syncCompanionAudio]);
  useEffect(() => {
    if (!timed) return;
    const pause = () => {
      if (document.hidden) {
        media.current?.pause();
        companionAudio.current?.pause();
      }
    };
    const keydown = (event: KeyboardEvent) => {
      if (isNleShortcutBlocked(event) || event.metaKey || event.ctrlKey || event.altKey || state.failed) return;
      if (event.code === "Space") {
        event.preventDefault();
        if (!event.repeat) toggle();
      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault(); step(event.key === "ArrowRight" ? 5 : -5);
      } else if (event.key === "Home" || event.key === "End") {
        event.preventDefault(); seek(event.key === "Home" ? 0 : Infinity);
      }
    };
    window.addEventListener("keydown", keydown);
    document.addEventListener("visibilitychange", pause);
    return () => {
      window.removeEventListener("keydown", keydown);
      document.removeEventListener("visibilitychange", pause);
    };
  }, [seek, state.failed, step, timed, toggle]);

  return {
    ...state, timed, videoSrc, companionAudioSrc, seek, step, toggle, fail, attach, attachAudio,
    retry: () => setState(previous => ({ ...initialPlayback(previous.key), attempt: previous.attempt + 1 })),
    events: { onLoadedMetadata: readEvent, onDurationChange: readEvent, onTimeUpdate: readEvent,
      onPlay: readEvent, onPause: readEvent, onEnded: readEvent, onError: fail },
  };
}

function ProgrammeTransportReadout({ playheadClock, end, fps, frameGrid, canSeek, onSeek }: {
  readonly playheadClock: PlayheadClock;
  readonly end: number;
  readonly fps: number;
  readonly frameGrid: boolean;
  readonly canSeek: boolean;
  readonly onSeek: (frame: number, phase?: "scrub" | "commit") => void;
}) {
  const t = useNleT();
  const frame = usePlayheadFrame(playheadClock);
  const dragging = useRef(false);
  const finishDrag = () => {
    if (!dragging.current) return;
    dragging.current = false;
    onSeek(playheadClock.read(), "commit");
  };
  const seekPosition = Math.min(frame, end);
  const fraction = end > 0 ? seekPosition / end : 0;
  const displayedFrame = Math.floor(seekPosition);
  const currentLabel = timecode(displayedFrame, fps);
  const endLabel = timecode(end, fps);
  return <>
    <input className="nle-monitor-seek"
      type="range" min={0} max={end || 1} step={frameGrid ? 1 : "any"} value={seekPosition} disabled={!canSeek}
      style={{ "--monitor-progress": `${fraction * 100}%` } as CSSProperties}
      aria-label={t("monitor.timelinePlayhead")}
      aria-valuetext={currentLabel}
      onPointerDown={() => { dragging.current = true; }}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onBlur={finishDrag}
      onChange={event => onSeek(event.currentTarget.valueAsNumber, dragging.current ? "scrub" : "commit")}/>
    <span className="nle-transport-time">
      <span className="current" title={`${(displayedFrame / fps).toFixed(6)} s`}>{currentLabel}</span>
      <span className="separator">/</span><span className="total">{endLabel}</span></span>
  </>;
}

export type PreviewMonitorReviewProps = {
  readonly compositions: readonly { readonly id: string; readonly name: string; readonly isRoot: boolean }[];
  readonly activeComposition: string;
  readonly onSelectComposition: (id: string) => void;
  readonly comments: readonly IndexedReviewComment[];
  readonly selectedCommentId: string | undefined;
  readonly hoveredCommentId: string | undefined;
  readonly onSelectComment: (entry: IndexedReviewComment) => void;
  readonly onHoverComment: (id: string | undefined) => void;
  readonly activeTool: ReviewAnnotationTool;
  readonly onSelectTool: (tool: ReviewAnnotationTool) => void;
  readonly activeColor: string;
  readonly onSelectColor: (color: string) => void;
  readonly activeMarksCount: number;
  readonly onUndoMark: () => void;
  readonly onClearMarks: () => void;
  readonly draftAnchorFrame: number | undefined;
  readonly stepper: {
    readonly currentIndex: number;
    readonly total: number;
    readonly canPrevious: boolean;
    readonly canNext: boolean;
    readonly previous: () => void;
    readonly next: () => void;
  };
  readonly disabled: boolean;
};

function ReviewTransportTimecode({ playheadClock, end, fps }: {
  readonly playheadClock: PlayheadClock;
  readonly end: number;
  readonly fps: number;
}) {
  const frame = usePlayheadFrame(playheadClock);
  const displayedFrame = Math.floor(Math.min(frame, end));
  const currentLabel = reviewTimecode(displayedFrame, fps, end);
  const endLabel = reviewTimecode(end, fps, end);
  return (
    <span className="nle-transport-time">
      <span className="current" title={`${(displayedFrame / fps).toFixed(6)} s`}>{currentLabel}</span>
      <span className="separator">/</span>
      <span className="total">{endLabel}</span>
    </span>
  );
}

const reviewDrawTools = [
  { id: "path", labelKey: "review.tool.path", shortcut: "B", Icon: Brush },
  { id: "box", labelKey: "review.tool.box", shortcut: "R", Icon: SquareDashed },
  { id: "arrow", labelKey: "review.tool.arrow", shortcut: "A", Icon: ArrowUpRight },
  { id: "text", labelKey: "review.tool.text", shortcut: "T", Icon: Type },
] as const;

const reviewAllTools = [
  { id: "select", labelKey: "review.tool.select", shortcut: "V", Icon: MousePointer2 },
  ...reviewDrawTools,
] as const;

export function PreviewMonitor({ projectName, source, onCloseSource, mediaGeneration, canvas, canvasDisabled, onCanvas, programme, muted, onMute, expanded, onExpand, preference, effective, onPreference, transport, onTransport, prerenderEnabled, onPrerenderEnabled, onClearSegmentCache, segmentFailure, progress, review, panelToggles, children }: {
  readonly projectName: string;
  readonly source: MonitorSource | undefined;
  readonly onCloseSource?: () => void;
  readonly mediaGeneration: number | undefined;
  readonly canvas?: NleCanvas;
  readonly canvasDisabled?: boolean;
  readonly onCanvas?: (canvas: NleCanvas) => void;
  readonly programme: {
    readonly playheadClock: PlayheadClock;
    readonly frameGrid: boolean;
    readonly end: number;
    readonly fps: number;
    readonly playing: boolean;
    readonly canPlay: boolean;
    readonly toggle: () => void;
    readonly seek: (frame: number, phase?: "scrub" | "commit") => void;
    readonly step: (delta: number) => void;
  };
  readonly muted: boolean;
  readonly onMute: () => void;
  readonly expanded: boolean;
  readonly onExpand: () => void;
  readonly preference: NleStudioPreviewPreference;
  readonly effective: NleStudioPreviewTier;
  readonly onPreference: (preference: NleStudioPreviewPreference) => void;
  readonly transport: ProgrammePlaybackMode;
  readonly onTransport: (mode: ProgrammePlaybackMode) => void;
  readonly prerenderEnabled?: boolean;
  readonly onPrerenderEnabled?: (enabled: boolean) => void;
  readonly onClearSegmentCache?: () => void;
  /** Why a section of the timeline could not be cached. */
  readonly segmentFailure?: string | undefined;
  readonly progress?: { readonly sent: number; readonly shown: number } | undefined;
  readonly review?: PreviewMonitorReviewProps;
  readonly panelToggles?: {
    readonly binOpen: boolean;
    readonly propertiesOpen: boolean;
    readonly onToggleBin: () => void;
    readonly onToggleProperties: () => void;
  };
  readonly children: ReactNode;
}) {
  const t = useNleT();
  const client = useNleClient();
  const mediaDuration = source === undefined
    ? undefined
    : source.kind === "project-media"
      ? (source.entry.duration === undefined
        ? undefined
        : Number(source.entry.duration.ticks) * source.entry.duration.timeBase.numerator / source.entry.duration.timeBase.denominator)
      : source.durationSeconds;
  const sourceType = monitorSourceType(source);
  const sourceResource = monitorSourceResource(source);
  const sourceDiagnostic = source?.kind === "project-media" ? source.entry.diagnostic : undefined;
  const { playable, retryProxy } = usePlayableVideo(source, sourceType === "video");
  const playback = useSourcePlayback(source, sourceType, mediaDuration, playable);
  const title = source === undefined
    ? projectName
    : source.kind === "project-media"
      ? mediaFileLabel(source.entry)
      : source.title;
  const tierLabels: Readonly<Record<NleStudioPreviewPreference, string>> = {
    auto: t("monitor.quality.auto"), full: t("monitor.quality.full"), half: "1/2", quarter: "1/4",
  };
  const tiers = nleStudioPreviewPreferences.map(value => ({ value, label: tierLabels[value] }));
  const tierLabel = t("monitor.quality");
  const tierSummary = preference === "auto"
    ? `${tierLabels.auto} (${tierLabels[effective]})`
    : tierLabels[preference];
  const transportLabels: Readonly<Record<ProgrammePlaybackMode, string>> = {
    realtime: t("monitor.transport.realtime"), "render-locked": t("monitor.transport.renderLocked"),
  };
  const transportLabel = t("monitor.transport");
  const settingsLabel = t("monitor.settings");
  const settingsPinned = preference !== "auto" || transport !== "realtime" || prerenderEnabled === false;
  const settingsSummary = `${tierSummary}, ${transportLabels[transport]}`;
  const dropped = progress === undefined ? 0 : Math.max(0, progress.sent - progress.shown);
  const playing = source === undefined ? programme.playing : playback.playing;
  // Stabilize drop indicator over a 600ms sliding window so transient 1-frame jitters never flash or shift layout.
  const dropWindowRef = useRef<{ readonly at: number; readonly dropped: number; readonly sent: number } | undefined>(undefined);
  const [sustainedDrop, setSustainedDrop] = useState<{ readonly active: boolean; readonly count: number }>({ active: false, count: 0 });
  useEffect(() => {
    if (!playing || transport !== "realtime" || source !== undefined) {
      dropWindowRef.current = undefined;
      setSustainedDrop(current => (current.active || current.count !== 0 ? { active: false, count: 0 } : current));
      return;
    }
    const now = performance.now();
    const prev = dropWindowRef.current;
    if (prev === undefined || (progress?.sent ?? 0) < prev.sent) {
      dropWindowRef.current = { at: now, dropped, sent: progress?.sent ?? 0 };
      return;
    }
    if (now - prev.at >= 600) {
      const deltaSent = Math.max(1, (progress?.sent ?? 0) - prev.sent);
      const deltaDropped = Math.max(0, dropped - prev.dropped);
      const active = deltaDropped >= 3 && deltaDropped / deltaSent >= 0.15;
      dropWindowRef.current = { at: now, dropped, sent: progress?.sent ?? 0 };
      setSustainedDrop(current => (current.active === active && current.count === dropped ? current : { active, count: dropped }));
    }
  }, [playing, transport, source, dropped, progress?.sent]);
  const canPlay = source === undefined ? programme.canPlay : playback.timed && sourceResource !== undefined && !playback.failed;
  const staticSource = source !== undefined && !playback.timed;
  const sourceEnd = mediaDuration ?? playback.duration;
  const seekEnd = source === undefined ? programme.end : sourceEnd;
  const seekPosition = source === undefined ? 0 : Math.min(playback.time, seekEnd);
  const canSeek = canPlay && seekEnd > 0 && (source === undefined || playback.duration > 0);
  const seek = source === undefined ? programme.seek : playback.seek;
  const fraction = seekEnd > 0 ? seekPosition / seekEnd : 0;
  const { fps } = programme;
  const sourceRate = source?.kind === "project-media" ? source.entry.averageFrameRate : undefined;
  const sourceFps = sourceRate !== undefined && sourceRate.denominator > 0 && sourceRate.numerator > 0
    ? sourceRate.numerator / sourceRate.denominator
    : fps;
  const currentLabel = timecode(playback.time * sourceFps, sourceFps);
  const endLabel = timecode(source === undefined ? programme.end : sourceEnd * sourceFps, sourceFps);
  const elementKey = `${playback.key}:${playback.attempt}`;
  const scrubber = (waveformSeek = false) => <input className={waveformSeek ? "nle-waveform-seek" : "nle-monitor-seek"}
    type="range" min={0} max={seekEnd || 1} step={source === undefined && programme.frameGrid ? 1 : "any"} value={seekPosition} disabled={!canSeek}
    style={{ "--monitor-progress": `${fraction * 100}%` } as CSSProperties}
    tabIndex={waveformSeek ? -1 : undefined}
    aria-label={waveformSeek ? t("monitor.waveformPosition") : source === undefined ? t("monitor.timelinePlayhead") : t("monitor.sourcePlayhead")}
    aria-valuetext={staticSource ? undefined : currentLabel}
    onChange={event => seek(event.currentTarget.valueAsNumber)}/>;

  const activeComp = review?.compositions.find(comp => comp.id === review.activeComposition);
  const showReviewHeaderCompSwitcher = review !== undefined && source === undefined && review.compositions.length > 1 && activeComp !== undefined;
  const headerTitle = review !== undefined && source === undefined && activeComp !== undefined
    ? activeComp.name
    : title;

  return <section className="nle-monitor" data-review={(review !== undefined && source === undefined) || undefined}>
    <div className="nle-panel-header nle-monitor-title">
      {panelToggles !== undefined && review === undefined && (
        <IconButton
          className="nle-monitor-panel-toggle nle-monitor-panel-toggle-bin"
          label={t("monitor.toggleBin")}
          aria-pressed={panelToggles.binOpen}
          onClick={panelToggles.onToggleBin}
        >
          <PanelLeft size={15} strokeWidth={1.75} aria-hidden="true"/>
        </IconButton>
      )}
      {showReviewHeaderCompSwitcher ? (
        <Menu.Root modal={false}>
          <Menu.Trigger className="nle-monitor-comp-trigger" aria-label={t("comp.projectTimelines")}>
            <span>{activeComp.name}</span>
            <ChevronDown size={13} aria-hidden="true"/>
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Positioner className="dropdown-positioner" align="start" sideOffset={6} collisionPadding={10}>
              <Menu.Popup className="dropdown-content dropdown-menu nle-monitor-menu" aria-label={t("comp.projectTimelines")}>
                <Menu.Group>
                  <Menu.GroupLabel className="dropdown-group-label">{t("comp.projectTimelines")}</Menu.GroupLabel>
                  <Menu.RadioGroup value={review.activeComposition} onValueChange={value => review.onSelectComposition(String(value))}>
                    {review.compositions.map(comp => (
                      <Menu.RadioItem className="dropdown-item" key={comp.id} value={comp.id} closeOnClick>
                        <span className="dropdown-item-label">{comp.name}</span>
                        {comp.isRoot && <span className="dropdown-item-hint">{t("comp.rootTimeline")}</span>}
                        <span className="dropdown-item-check-slot" aria-hidden="true">
                          <Menu.RadioItemIndicator className="dropdown-item-check"><Check size={14}/></Menu.RadioItemIndicator>
                        </span>
                      </Menu.RadioItem>
                    ))}
                  </Menu.RadioGroup>
                </Menu.Group>
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      ) : (
        <>
          {source !== undefined && onCloseSource !== undefined && (
            <IconButton className="nle-monitor-back" label={t("monitor.backToTimeline")} onClick={onCloseSource}>
              <ArrowLeft size={15} strokeWidth={1.75} aria-hidden="true"/>
            </IconButton>
          )}
          <span title={headerTitle}>{headerTitle}</span>
        </>
      )}
      {source === undefined && (
        <span
          className="nle-monitor-drop-dot"
          data-active={sustainedDrop.active || undefined}
          role={sustainedDrop.active ? "status" : undefined}
          title={sustainedDrop.active ? t("monitor.droppingFramesTitle", { count: sustainedDrop.count }) : undefined}
          aria-label={sustainedDrop.active ? t("monitor.droppingFramesAria") : undefined}
        />
      )}
      {source === undefined && review === undefined && canvas !== undefined && onCanvas !== undefined && (() => {
        const ratioLabel = formatCanvasRatioLabel(canvas);
        const matchedAspect = matchCanvasAspectPreset(canvas);
        const matchedTier = matchCanvasResolutionTier(canvas);
        const shortEdge = Math.min(canvas.width, canvas.height);
        const summary = `${t("settings.canvasSize")}: ${formatCanvasPixels(canvas)} (${ratioLabel})`;
        return <Menu.Root modal={false}>
          <Menu.Trigger
            className="icon-button nle-monitor-icon-trigger"
            disabled={canvasDisabled}
            aria-label={summary}
            title={summary}>
            <Proportions size={15} strokeWidth={1.75} aria-hidden="true"/>
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Positioner className="dropdown-positioner" align="end" sideOffset={6} collisionPadding={10}>
              <Menu.Popup className="dropdown-content dropdown-menu nle-monitor-menu" aria-label={t("settings.canvasSize")}>
                <Menu.Group>
                  <Menu.GroupLabel className="dropdown-group-label">{t("settings.aspectRatio")}</Menu.GroupLabel>
                  <Menu.RadioGroup
                    value={matchedAspect?.id ?? ""}
                    onValueChange={value => {
                      const preset = CANVAS_ASPECT_PRESETS.find(item => item.id === value);
                      if (preset !== undefined) onCanvas(canvasForAspectPreset(preset, shortEdge));
                    }}>
                    {CANVAS_ASPECT_PRESETS.map(preset => {
                      const target = canvasForAspectPreset(preset, shortEdge);
                      return <Menu.RadioItem className="dropdown-item" key={preset.id} value={preset.id} closeOnClick>
                        <AspectFrameGlyph width={preset.numerator} height={preset.denominator}/>
                        <span className="dropdown-item-label">{preset.label}</span>
                        <span className="dropdown-item-hint">{formatCanvasPixels(target)}</span>
                        <span className="dropdown-item-check-slot" aria-hidden="true">
                          <Menu.RadioItemIndicator className="dropdown-item-check"><Check size={14}/></Menu.RadioItemIndicator>
                        </span>
                      </Menu.RadioItem>;
                    })}
                  </Menu.RadioGroup>
                </Menu.Group>
                <Menu.Separator className="dropdown-separator"/>
                <Menu.Group>
                  <Menu.GroupLabel className="dropdown-group-label">{t("settings.resolution")}</Menu.GroupLabel>
                  <Menu.RadioGroup
                    value={matchedTier?.id ?? ""}
                    onValueChange={value => {
                      const tier = CANVAS_RESOLUTION_TIERS.find(item => item.id === value);
                      if (tier !== undefined) onCanvas(canvasForResolutionTier(canvas, tier.shortEdge));
                    }}>
                    {CANVAS_RESOLUTION_TIERS.map(tier => {
                      const target = canvasForResolutionTier(canvas, tier.shortEdge);
                      return <Menu.RadioItem className="dropdown-item" key={tier.id} value={tier.id} closeOnClick>
                        <span className="dropdown-item-label">{tier.label}</span>
                        <span className="dropdown-item-hint">{formatCanvasPixels(target)}</span>
                        <span className="dropdown-item-check-slot" aria-hidden="true">
                          <Menu.RadioItemIndicator className="dropdown-item-check"><Check size={14}/></Menu.RadioItemIndicator>
                        </span>
                      </Menu.RadioItem>;
                    })}
                  </Menu.RadioGroup>
                </Menu.Group>
                <Menu.Separator className="dropdown-separator"/>
                <Menu.Item
                  className="dropdown-item"
                  disabled={canvas.width === canvas.height}
                  onClick={() => onCanvas(swapCanvasOrientation(canvas))}
                  closeOnClick>
                  <ArrowLeftRight size={13} aria-hidden="true"/>
                  <span className="dropdown-item-label">{t("settings.swapOrientation")}</span>
                  <span className="dropdown-item-hint">{formatCanvasPixels(swapCanvasOrientation(canvas))}</span>
                </Menu.Item>
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>;
      })()}
      {source === undefined && <Menu.Root modal={false}>
        <Menu.Trigger
          className="icon-button nle-monitor-icon-trigger"
          data-pinned={settingsPinned || undefined}
          aria-label={`${settingsLabel}: ${settingsSummary}`}
          title={`${settingsLabel}: ${settingsSummary}`}>
          <Gauge size={15} strokeWidth={1.75} aria-hidden="true"/>
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner className="dropdown-positioner" align="end" sideOffset={6} collisionPadding={10}>
            <Menu.Popup className="dropdown-content dropdown-menu nle-monitor-menu" aria-label={settingsLabel}>
              <Menu.Group>
                <Menu.GroupLabel className="dropdown-group-label">{tierLabel}</Menu.GroupLabel>
                <Menu.RadioGroup value={preference} onValueChange={value => onPreference(value as NleStudioPreviewPreference)}>
                  {tiers.map(option => <Menu.RadioItem className="dropdown-item" key={option.value} value={option.value} closeOnClick>
                    <span className="dropdown-item-label">{option.label}</span>
                    {option.value === "auto" && <span className="dropdown-item-hint">{tierLabels[effective]}</span>}
                    <span className="dropdown-item-check-slot" aria-hidden="true">
                      <Menu.RadioItemIndicator className="dropdown-item-check"><Check size={14}/></Menu.RadioItemIndicator>
                    </span>
                  </Menu.RadioItem>)}
                </Menu.RadioGroup>
              </Menu.Group>
              <Menu.Separator className="dropdown-separator"/>
              <Menu.Group>
                <Menu.GroupLabel className="dropdown-group-label">{transportLabel}</Menu.GroupLabel>
                <Menu.RadioGroup value={transport} onValueChange={value => onTransport(value as ProgrammePlaybackMode)}>
                  {(Object.keys(transportLabels) as ProgrammePlaybackMode[]).map(mode =>
                    <Menu.RadioItem className="dropdown-item" key={mode} value={mode} closeOnClick>
                      <span className="dropdown-item-label">{transportLabels[mode]}</span>
                      <span className="dropdown-item-check-slot" aria-hidden="true">
                        <Menu.RadioItemIndicator className="dropdown-item-check"><Check size={14}/></Menu.RadioItemIndicator>
                      </span>
                    </Menu.RadioItem>)}
                </Menu.RadioGroup>
              </Menu.Group>
              {(onPrerenderEnabled !== undefined || onClearSegmentCache !== undefined) && <>
                <Menu.Separator className="dropdown-separator"/>
                <Menu.Group>
                  <Menu.GroupLabel className="dropdown-group-label">{t("monitor.cache")}</Menu.GroupLabel>
                  {onPrerenderEnabled !== undefined && <Menu.CheckboxItem
                    className="dropdown-item"
                    checked={prerenderEnabled !== false}
                    onCheckedChange={checked => onPrerenderEnabled(checked === true)}
                    closeOnClick>
                    <span className="dropdown-item-label">{t("monitor.prerender")}</span>
                    <span className="dropdown-item-check-slot" aria-hidden="true">
                      <Menu.CheckboxItemIndicator className="dropdown-item-check"><Check size={14}/></Menu.CheckboxItemIndicator>
                    </span>
                  </Menu.CheckboxItem>}
                  {onClearSegmentCache !== undefined && <Menu.Item className="dropdown-item" onClick={onClearSegmentCache} closeOnClick>
                    <span className="dropdown-item-label">{t("monitor.clearCache")}</span>
                  </Menu.Item>}
                  {segmentFailure !== undefined && <p className="nle-monitor-menu-notice" role="status">
                    {t("monitor.cacheFailed", { reason: segmentFailure })}
                  </p>}
                </Menu.Group>
              </>}
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>}
      {review === undefined && <IconButton label={expanded ? t("monitor.restorePreview") : t("monitor.expandPreview")} onClick={onExpand}>{expanded ? <Minimize2 size={15}/> : <Maximize2 size={15}/>}</IconButton>}
      {panelToggles !== undefined && review === undefined && (
        <IconButton
          className="nle-monitor-panel-toggle nle-monitor-panel-toggle-properties"
          label={t("monitor.toggleProperties")}
          aria-pressed={panelToggles.propertiesOpen}
          onClick={panelToggles.onToggleProperties}
        >
          <PanelRight size={15} strokeWidth={1.75} aria-hidden="true"/>
        </IconButton>
      )}
    </div>
    <div className="nle-stage">
      <div className="nle-programme-stage" data-visible={source === undefined}>{children}</div>
      {source !== undefined && <div className="nle-source-stage">
        {playback.failed || sourceResource === undefined || sourceType === undefined
          ? <div className="nle-source-error" role="alert"><p>{sourceDiagnostic ?? t("monitor.cannotPreview", { title })}</p>
            {playback.failed && <button type="button" className="button" onClick={playback.retry}>{t("common.retry")}</button>}</div>
          : sourceType === "image" ? <img src={client.resolveUrl(sourceResource)} alt={title} key={elementKey} onError={playback.fail}/>
          : sourceType === "video" ? (playable !== undefined && playback.videoSrc !== undefined && <>
            <video key={elementKey} src={client.resolveUrl(playback.videoSrc)} ref={playback.attach}
              muted={playback.companionAudioSrc !== undefined ? true : muted} preload="auto" playsInline
              onClick={playback.toggle} {...playback.events}/>
            {playable.proxyFailure !== undefined && <div className="nle-source-notice" role="status">
              <p title={playable.proxyFailure}>{t("monitor.proxyFailed", { reason: playable.proxyFailure })}</p>
              <button type="button" className="button" onClick={retryProxy}>{t("common.retry")}</button>
            </div>}
            {playback.companionAudioSrc !== undefined && (
              <audio key={`${elementKey}:audio`} src={client.resolveUrl(playback.companionAudioSrc)}
                ref={playback.attachAudio} muted={muted} preload="auto"/>
            )}
          </>)
          : <div className="nle-monitor-waveform">
            <audio key={elementKey} src={client.resolveUrl(sourceResource)} ref={playback.attach} muted={muted}
              preload={source.autoplay ? "auto" : "metadata"} {...playback.events}/>
            {source.kind === "project-media" ? (
              <SourceWaveform source={{ projectId: client.projectId, media: source.entry.id, generation: mediaGeneration, version: source.entry.audioVersion }}
                duration={sourceEnd} centered placeholder={<AudioLines size={30} aria-hidden="true"/>}/>
            ) : source.waveform !== undefined && source.waveform.length > 0 ? (
              <StaticWaveform peaks={source.waveform}
                centered placeholder={<AudioLines size={30} aria-hidden="true"/>}/>
            ) : (
              <PackAudioWaveform url={client.resolveUrl(sourceResource)}
                centered placeholder={<AudioLines size={30} aria-hidden="true"/>}/>
            )}
            {canSeek && <span className="nle-waveform-playhead" style={{ left: `${fraction * 100}%` }} aria-hidden="true"/>}
            {scrubber(true)}
          </div>}
      </div>}
    </div>
    {review !== undefined && source === undefined ? (
      <div className="nle-review-transport">
        <ReviewScrubber
          playheadClock={programme.playheadClock}
          end={programme.end}
          fps={fps}
          frameGrid={programme.frameGrid}
          canSeek={canSeek}
          comments={review.comments}
          selectedCommentId={review.selectedCommentId}
          hoveredCommentId={review.hoveredCommentId}
          draftAnchorFrame={review.draftAnchorFrame}
          onSeek={programme.seek}
          onSelectComment={review.onSelectComment}
          onHoverComment={review.onHoverComment}
        />
        <div className="nle-review-transport-bar">
          <div className="nle-review-transport-left">
            <button
              type="button"
              className="nle-play"
              aria-label={playing ? t("monitor.pause") : t("monitor.play")}
              title={playing ? t("monitor.pause") : t("monitor.play")}
              disabled={!canPlay && !playing}
              onClick={programme.toggle}
            >
              {playing ? <Pause size={16}/> : <Play size={16}/>}
            </button>
            <IconButton className="nle-review-frame-step" label={t("monitor.prevFrame")} disabled={!canSeek} onClick={() => programme.step(-1)}>
              <StepBack size={14}/>
            </IconButton>
            <IconButton className="nle-review-frame-step" label={t("monitor.nextFrame")} disabled={!canSeek} onClick={() => programme.step(1)}>
              <StepForward size={14}/>
            </IconButton>
            <ReviewTransportTimecode playheadClock={programme.playheadClock} end={programme.end} fps={fps}/>
          </div>

          <div className="nle-review-stage-toolbar" role="group" aria-label={t("review.toolsAria")}>
            {(() => {
              const activeMeta = reviewAllTools.find(tool => tool.id === review.activeTool) ?? reviewAllTools[0];
              const ActiveIcon = activeMeta.Icon;
              const activeLabel = `${t(activeMeta.labelKey)} (${activeMeta.shortcut})`;
              return (
                <Menu.Root modal={false}>
                  <Menu.Trigger
                    className="nle-review-tool-compact"
                    data-drawing={review.activeTool !== "select" || undefined}
                    disabled={review.disabled}
                    aria-label={activeLabel}
                    title={activeLabel}
                  >
                    <ActiveIcon size={14} aria-hidden="true"/>
                    <ChevronDown size={11} aria-hidden="true"/>
                  </Menu.Trigger>
                  <Menu.Portal>
                    <Menu.Positioner className="dropdown-positioner" side="top" sideOffset={6} align="center" collisionPadding={12}>
                      <Menu.Popup className="dropdown-content dropdown-menu nle-tool-menu" aria-label={t("review.toolsAria")}>
                        <Menu.RadioGroup
                          value={review.activeTool}
                          onValueChange={value => review.onSelectTool(value as ReviewAnnotationTool)}
                        >
                          {reviewAllTools.map(tool => (
                            <Menu.RadioItem key={tool.id} value={tool.id} className="dropdown-item" closeOnClick>
                              <tool.Icon size={14} aria-hidden="true"/>
                              <span className="dropdown-item-label">{t(tool.labelKey)}</span>
                              <kbd className="dropdown-item-hint">{tool.shortcut}</kbd>
                              <span className="dropdown-item-check-slot" aria-hidden="true">
                                <Menu.RadioItemIndicator className="dropdown-item-check"><Check size={14}/></Menu.RadioItemIndicator>
                              </span>
                            </Menu.RadioItem>
                          ))}
                        </Menu.RadioGroup>
                      </Menu.Popup>
                    </Menu.Positioner>
                  </Menu.Portal>
                </Menu.Root>
              );
            })()}
            <div className="nle-review-stage-tools-expanded">
              <IconButton
                className="nle-review-stage-tool nle-review-stage-select"
                label={`${t("review.tool.select")} (V)`}
                aria-pressed={review.activeTool === "select"}
                disabled={review.disabled}
                onClick={() => review.onSelectTool("select")}
              >
                <MousePointer2 size={14}/>
              </IconButton>
              <span className="nle-review-stage-divider" aria-hidden="true"/>
              {reviewDrawTools.map(({ id, labelKey, shortcut, Icon }) => {
                const active = review.activeTool === id;
                return (
                  <IconButton
                    key={id}
                    className="nle-review-stage-tool"
                    label={`${t(labelKey)} (${shortcut})`}
                    aria-pressed={active}
                    disabled={review.disabled}
                    onClick={() => review.onSelectTool(active ? "select" : id)}
                  >
                    <Icon size={14}/>
                  </IconButton>
                );
              })}
            </div>
            <span className="nle-review-stage-divider" aria-hidden="true"/>
            <ReviewColorButton
              value={review.activeColor}
              disabled={review.disabled}
              onChange={review.onSelectColor}
            />
            {review.activeMarksCount > 0 && (
              <>
                <span className="nle-review-stage-divider" aria-hidden="true"/>
                <IconButton
                  className="nle-review-stage-tool"
                  label={t("review.undoMark")}
                  disabled={review.disabled}
                  onClick={review.onUndoMark}
                >
                  <Undo2 size={13}/>
                </IconButton>
                <button
                  type="button"
                  className="nle-review-stage-clear"
                  aria-label={t("review.clearMarks")}
                  title={t("review.clearMarks")}
                  disabled={review.disabled}
                  onClick={review.onClearMarks}
                >
                  <X size={12} aria-hidden="true"/>
                  <span>{review.activeMarksCount}</span>
                </button>
              </>
            )}
          </div>

          <div className="nle-review-transport-right">
            <div className="nle-review-stepper" role="group" aria-label={t("review.stepperAria")}>
              <IconButton
                label={`${t("monitor.prevComment")} (↑)`}
                disabled={!review.stepper.canPrevious}
                onClick={review.stepper.previous}
              >
                <ChevronLeft size={14}/>
              </IconButton>
              <span
                className="nle-review-stepper-count"
                data-empty={(review.stepper.total === 0 || review.stepper.currentIndex < 0) || undefined}
                aria-live="polite"
              >
                {review.stepper.total === 0
                  ? "0 / 0"
                  : review.stepper.currentIndex >= 0
                    ? `${review.stepper.currentIndex + 1} / ${review.stepper.total}`
                    : `– / ${review.stepper.total}`}
              </span>
              <IconButton
                label={`${t("monitor.nextComment")} (↓)`}
                disabled={!review.stepper.canNext}
                onClick={review.stepper.next}
              >
                <ChevronRight size={14}/>
              </IconButton>
            </div>
            <IconButton label={muted ? t("monitor.unmute") : t("monitor.mute")} onClick={onMute}>
              {muted ? <VolumeX size={15}/> : <Volume2 size={15}/>}
            </IconButton>
          </div>
        </div>
      </div>
    ) : (
      <div className="nle-transport" data-static={staticSource}>
        {source === undefined
          ? <ProgrammeTransportReadout playheadClock={programme.playheadClock} end={programme.end} fps={fps}
              frameGrid={programme.frameGrid} canSeek={canSeek} onSeek={programme.seek}/>
          : <>{scrubber()}
            <span className="nle-transport-time">
              <span className="current">{staticSource ? "--:--:--:--" : currentLabel}</span>
              <span className="separator">/</span><span className="total">{staticSource ? "--:--:--:--" : endLabel}</span></span></>}
        <button type="button" className="nle-play" aria-label={playing ? t("monitor.pause") : t("monitor.play")} disabled={!canPlay && !playing}
          onClick={source === undefined ? programme.toggle : playback.toggle}>{playing ? <Pause size={18}/> : <Play size={18}/>}</button>
        <span className="nle-transport-actions">
          <IconButton label={source === undefined ? t("monitor.prevFrame") : t("monitor.backFiveSeconds")}
            disabled={source !== undefined && !canSeek}
            onClick={() => source === undefined ? programme.step(-1) : playback.step(-5)}><StepBack size={15}/></IconButton>
          <IconButton label={source === undefined ? t("monitor.nextFrame") : t("monitor.forwardFiveSeconds")}
            disabled={source !== undefined && !canSeek}
            onClick={() => source === undefined ? programme.step(1) : playback.step(5)}><StepForward size={15}/></IconButton>
          <IconButton label={muted ? t("monitor.unmute") : t("monitor.mute")} disabled={staticSource} onClick={onMute}>{muted ? <VolumeX size={15}/> : <Volume2 size={15}/>}</IconButton>
        </span>
      </div>
    )}
  </section>;
}
