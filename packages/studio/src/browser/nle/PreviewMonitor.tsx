import { studioText as localize } from "./studio-locale.js";
import { mediaFileLabel } from "@hypit/nle/session/shared";
import { Menu } from "@base-ui/react/menu";
import { AudioLines, Check, Gauge, Maximize2, Minimize2, Pause, Play, StepBack, StepForward, Timer, Volume2, VolumeX } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { NleStudioMediaEntry } from "@hypit/nle/session/protocol";
import { nleStudioPreviewPreferences, type NleStudioPreviewPreference, type NleStudioPreviewTier } from "@hypit/nle/session/shared";
import type { ProgrammePlaybackMode } from "./programme-playback.js";
import { SourceWaveform } from "./SourceWaveform.js";
import { IconButton } from "./common.js";
import { libraryMediaType } from "./library-media.js";
import { resolveStudioUrl } from "./api.js";
import { usePlayheadFrame, type PlayheadClock } from "./playhead-clock.js";
import { timecode } from "./timecode.js";

type SourcePlayback = {
  readonly key: string | undefined;
  readonly attempt: number;
  readonly failed: boolean;
  readonly playing: boolean;
  readonly time: number;
  readonly duration: number;
};

function initialPlayback(key: string | undefined): SourcePlayback {
  return { key, attempt: 0, failed: false, playing: false, time: 0, duration: 0 };
}

function useSourcePlayback(source: NleStudioMediaEntry | undefined, mediaDuration: number | undefined) {
  const key = source === undefined ? undefined : JSON.stringify([source.id, source.resource]);
  const [state, setState] = useState(() => initialPlayback(key));
  if (state.key !== key) setState(initialPlayback(key));

  const media = useRef<HTMLMediaElement | null>(null);
  const attach = useCallback((element: HTMLMediaElement | null) => {
    media.current = element;
    if (element === null) return;
    return () => { media.current = null; element.pause(); };
  }, []);

  const playableEnd = useCallback((element: HTMLMediaElement) => Math.min(element.duration, mediaDuration ?? Infinity), [mediaDuration]);
  const read = useCallback((element: HTMLMediaElement) => {
    if (media.current !== element) return;
    const time = Math.min(element.currentTime, mediaDuration ?? Infinity);
    if (mediaDuration !== undefined && time >= mediaDuration && !element.paused) element.pause();
    const duration = Number.isFinite(element.duration) ? element.duration : 0;
    const playing = !element.paused && !element.ended;
    setState(previous => previous.time === time && previous.duration === duration && previous.playing === playing
      ? previous : { ...previous, playing, time, duration });
  }, [mediaDuration]);
  const readEvent = (event: { readonly currentTarget: HTMLMediaElement }) => read(event.currentTarget);
  const fail = useCallback(() => setState(previous => ({ ...previous, failed: true, playing: false })), []);
  const seek = useCallback((position: number) => {
    const element = media.current;
    if (element === null || element.readyState < 1) return;
    const end = playableEnd(element);
    if (!Number.isFinite(end) || end <= 0) return;
    element.currentTime = Math.max(0, Math.min(end, position));
    read(element);
  }, [playableEnd, read]);
  const step = useCallback((seconds: number) => seek((media.current?.currentTime ?? 0) + seconds), [seek]);
  const toggle = useCallback(() => {
    const element = media.current;
    if (element === null) return;
    if (!element.paused) { element.pause(); return; }
    if (element.ended || element.currentTime >= playableEnd(element)) seek(0);
    void element.play().catch((error: unknown) => {
      if (media.current === element && !(error instanceof DOMException && error.name === "AbortError")) fail();
    });
  }, [fail, playableEnd, seek]);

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

  const timed = source !== undefined && (source.kind === "audio" || source.pictureKind === "signal");
  useEffect(() => {
    if (!timed) return;
    const pause = () => { if (document.hidden) media.current?.pause(); };
    const keydown = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : undefined;
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || state.failed
        || target?.closest("input,textarea,select,[role=combobox],[contenteditable=true]")
        || document.querySelector("[role=dialog],[role=menu],[role=listbox]")) return;
      if (event.code === "Space" && (!target?.closest("button") || target.closest(".library-card-main"))) {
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
    ...state, timed, seek, step, toggle, fail, attach,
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
  readonly onSeek: (frame: number) => void;
}) {
  const frame = usePlayheadFrame(playheadClock);
  const seekPosition = Math.min(frame, end);
  const fraction = end > 0 ? seekPosition / end : 0;
  const currentLabel = timecode(Math.floor(frame), fps);
  const endLabel = timecode(end, fps);
  return <>
    <input className="nle-monitor-seek"
      type="range" min={0} max={end || 1} step={frameGrid ? 1 : "any"} value={seekPosition} disabled={!canSeek}
      style={{ "--monitor-progress": `${fraction * 100}%` } as CSSProperties}
      aria-label={localize("时间线播放位置", "Timeline playhead")}
      aria-valuetext={currentLabel}
      onChange={event => onSeek(event.currentTarget.valueAsNumber)}/>
    <span className="nle-transport-time">
      <span className="current" title={`${(frame / fps).toFixed(6)} s`}>{currentLabel}</span>
      <span className="separator">/</span><span className="total">{endLabel}</span></span>
  </>;
}

export function PreviewMonitor({ projectName, source, mediaGeneration, programme, muted, onMute, expanded, onExpand, preference, effective, onPreference, transport, onTransport, onPrerenderSegments, onClearSegmentCache, progress, review, children }: {
  readonly projectName: string;
  readonly source: NleStudioMediaEntry | undefined;
  readonly mediaGeneration: number | undefined;
  readonly programme: {
    readonly playheadClock: PlayheadClock;
    readonly frameGrid: boolean;
    readonly end: number;
    readonly fps: number;
    readonly playing: boolean;
    readonly canPlay: boolean;
    readonly toggle: () => void;
    readonly seek: (frame: number) => void;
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
  readonly onPrerenderSegments?: () => void;
  readonly onClearSegmentCache?: () => void;
  readonly progress?: { readonly sent: number; readonly shown: number } | undefined;
  readonly review?: { readonly previous: (() => void) | undefined; readonly next: (() => void) | undefined };
  readonly children: ReactNode;
}) {
  const duration = source?.duration;
  const mediaDuration = duration === undefined ? undefined : Number(duration.ticks) * duration.timeBase.numerator / duration.timeBase.denominator;
  const playback = useSourcePlayback(source, mediaDuration);
  const sourceType = source === undefined ? undefined : libraryMediaType(source);
  const title = source === undefined ? projectName : mediaFileLabel(source);
  const tierLabels: Readonly<Record<NleStudioPreviewPreference, string>> = {
    auto: localize("自动", "Auto"), full: localize("原画", "Full"), half: "1/2", quarter: "1/4",
  };
  const tiers = nleStudioPreviewPreferences.map(value => ({ value, label: tierLabels[value] }));
  const tierLabel = localize("预览画质", "Preview quality");
  const tierSummary = preference === "auto"
    ? `${tierLabels.auto} (${tierLabels[effective]})`
    : tierLabels[preference];
  const transportLabels: Readonly<Record<ProgrammePlaybackMode, string>> = {
    realtime: localize("实时优先", "Realtime"), "render-locked": localize("逐帧渲染", "Frame-locked"),
  };
  const transportLabel = localize("播放方式", "Playback mode");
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
  const canPlay = source === undefined ? programme.canPlay : playback.timed && source.resource !== undefined && !playback.failed;
  const staticSource = source !== undefined && !playback.timed;
  const sourceEnd = mediaDuration ?? playback.duration;
  const seekEnd = source === undefined ? programme.end : sourceEnd;
  const seekPosition = source === undefined ? 0 : Math.min(playback.time, seekEnd);
  const canSeek = canPlay && seekEnd > 0 && (source === undefined || playback.duration > 0);
  const seek = source === undefined ? programme.seek : playback.seek;
  const fraction = seekEnd > 0 ? seekPosition / seekEnd : 0;
  const { fps } = programme;
  const currentLabel = timecode(playback.time * fps, fps);
  const endLabel = timecode(source === undefined ? programme.end : sourceEnd * fps, fps);
  const elementKey = `${playback.key}:${playback.attempt}`;
  const scrubber = (waveformSeek = false) => <input className={waveformSeek ? "nle-waveform-seek" : "nle-monitor-seek"}
    type="range" min={0} max={seekEnd || 1} step={source === undefined && programme.frameGrid ? 1 : "any"} value={seekPosition} disabled={!canSeek}
    style={{ "--monitor-progress": `${fraction * 100}%` } as CSSProperties}
    tabIndex={waveformSeek ? -1 : undefined}
    aria-label={waveformSeek ? localize("波形播放位置", "Waveform position") : source === undefined ? localize("时间线播放位置", "Timeline playhead") : localize("素材播放位置", "Source playhead")}
    aria-valuetext={staticSource ? undefined : currentLabel}
    onChange={event => seek(event.currentTarget.valueAsNumber)}/>;

  return <section className="nle-monitor">
    <div className="nle-panel-header nle-monitor-title"><span title={title}>{title}</span>
      {source === undefined && (
        <span
          className="nle-monitor-drop-dot"
          data-active={sustainedDrop.active || undefined}
          role={sustainedDrop.active ? "status" : undefined}
          title={sustainedDrop.active ? localize(`实时播放存在丢帧（${sustainedDrop.count} 帧），可降低预览画质`, `Playback dropping frames (${sustainedDrop.count}); lower preview quality if needed`) : undefined}
          aria-label={sustainedDrop.active ? localize("实时播放存在丢帧", "Playback dropping frames") : undefined}
        />
      )}
      {source === undefined && <Menu.Root modal={false}>
        <Menu.Trigger
          className="icon-button nle-monitor-icon-trigger"
          data-pinned={preference !== "auto" || undefined}
          aria-label={`${tierLabel}：${tierSummary}`}
          title={`${tierLabel} · ${tierSummary}`}>
          <Gauge size={15} strokeWidth={1.75} aria-hidden="true"/>
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner className="dropdown-positioner" align="end" sideOffset={6} collisionPadding={10}>
            <Menu.Popup className="dropdown-content dropdown-menu nle-monitor-menu" aria-label={tierLabel}>
              <Menu.Group>
                <Menu.GroupLabel className="dropdown-group-label">{tierLabel}</Menu.GroupLabel>
                <Menu.RadioGroup value={preference} onValueChange={value => onPreference(value as NleStudioPreviewPreference)}>
                  {tiers.map(option => <Menu.RadioItem className="dropdown-item" key={option.value} value={option.value} closeOnClick>
                    <span className="dropdown-item-label">{option.label}</span>
                    {option.value === "auto" && <span className="dropdown-item-hint">{tierLabels[effective]}</span>}
                    <Menu.RadioItemIndicator className="dropdown-item-check"><Check size={14}/></Menu.RadioItemIndicator>
                  </Menu.RadioItem>)}
                </Menu.RadioGroup>
              </Menu.Group>
              {(onPrerenderSegments !== undefined || onClearSegmentCache !== undefined) && <>
                <Menu.Separator className="dropdown-separator"/>
                <Menu.Group>
                  <Menu.GroupLabel className="dropdown-group-label">{localize("渲染缓存", "Render cache")}</Menu.GroupLabel>
                  {onPrerenderSegments !== undefined && <Menu.Item className="dropdown-item" onClick={onPrerenderSegments} closeOnClick>
                    <span className="dropdown-item-label">{localize("预渲染重负载区", "Prerender heavy segments")}</span>
                  </Menu.Item>}
                  {onClearSegmentCache !== undefined && <Menu.Item className="dropdown-item" onClick={onClearSegmentCache} closeOnClick>
                    <span className="dropdown-item-label">{localize("清除预览缓存", "Clear render cache")}</span>
                  </Menu.Item>}
                </Menu.Group>
              </>}
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>}
      {source === undefined && <Menu.Root modal={false}>
        <Menu.Trigger
          className="icon-button nle-monitor-icon-trigger"
          data-pinned={transport !== "realtime" || undefined}
          aria-label={`${transportLabel}：${transportLabels[transport]}`}
          title={`${transportLabel} · ${transportLabels[transport]}`}>
          <Timer size={15} strokeWidth={1.75} aria-hidden="true"/>
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner className="dropdown-positioner" align="end" sideOffset={6} collisionPadding={10}>
            <Menu.Popup className="dropdown-content dropdown-menu nle-monitor-menu" aria-label={transportLabel}>
              <Menu.Group>
                <Menu.GroupLabel className="dropdown-group-label">{transportLabel}</Menu.GroupLabel>
                <Menu.RadioGroup value={transport} onValueChange={value => onTransport(value as ProgrammePlaybackMode)}>
                  {(Object.keys(transportLabels) as ProgrammePlaybackMode[]).map(mode =>
                    <Menu.RadioItem className="dropdown-item" key={mode} value={mode} closeOnClick>
                      <span className="dropdown-item-label">{transportLabels[mode]}</span>
                      <Menu.RadioItemIndicator className="dropdown-item-check"><Check size={14}/></Menu.RadioItemIndicator>
                    </Menu.RadioItem>)}
                </Menu.RadioGroup>
              </Menu.Group>
              {(onPrerenderSegments !== undefined || onClearSegmentCache !== undefined) && <>
                <Menu.Separator className="dropdown-separator"/>
                <Menu.Group>
                  <Menu.GroupLabel className="dropdown-group-label">{localize("渲染缓存", "Render cache")}</Menu.GroupLabel>
                  {onPrerenderSegments !== undefined && <Menu.Item className="dropdown-item" onClick={onPrerenderSegments} closeOnClick>
                    <span className="dropdown-item-label">{localize("预渲染重负载区", "Prerender heavy segments")}</span>
                  </Menu.Item>}
                  {onClearSegmentCache !== undefined && <Menu.Item className="dropdown-item" onClick={onClearSegmentCache} closeOnClick>
                    <span className="dropdown-item-label">{localize("清除预览缓存", "Clear render cache")}</span>
                  </Menu.Item>}
                </Menu.Group>
              </>}
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>}
      {review === undefined && <IconButton label={expanded ? localize("恢复预览", "Restore preview") : localize("放大预览", "Expand preview")} onClick={onExpand}>{expanded ? <Minimize2 size={15}/> : <Maximize2 size={15}/>}</IconButton>}
    </div>
    <div className="nle-stage">
      <div className="nle-programme-stage" data-visible={source === undefined}>{children}</div>
      {source !== undefined && <div className="nle-source-stage">
        {playback.failed || source.resource === undefined || sourceType === undefined
          ? <div className="nle-source-error" role="alert"><p>{source.diagnostic ?? `无法预览素材：${title}`}</p>
            {playback.failed && <button type="button" className="button" onClick={playback.retry}>{localize("重试", "Retry")}</button>}</div>
          : sourceType === "image" ? <img src={resolveStudioUrl(source.resource)} alt={title} key={elementKey} onError={playback.fail}/>
          : sourceType === "video" ? <video key={elementKey} src={resolveStudioUrl(source.resource)} ref={playback.attach} muted={muted} preload="auto" playsInline
            onClick={playback.toggle} {...playback.events}/>
          : <div className="nle-monitor-waveform">
            <audio key={elementKey} src={resolveStudioUrl(source.resource)} ref={playback.attach} muted={muted} preload="metadata" {...playback.events}/>
            <SourceWaveform source={{ media: source.id, generation: mediaGeneration, version: source.audioVersion }}
              duration={sourceEnd} centered placeholder={<AudioLines size={30} aria-hidden="true"/>}/>
            {canSeek && <span className="nle-waveform-playhead" style={{ left: `${fraction * 100}%` }} aria-hidden="true"/>}
            {scrubber(true)}
          </div>}
      </div>}
    </div>
    <div className="nle-transport" data-static={staticSource}>
      {source === undefined
        ? <ProgrammeTransportReadout playheadClock={programme.playheadClock} end={programme.end} fps={fps}
            frameGrid={programme.frameGrid} canSeek={canSeek} onSeek={programme.seek}/>
        : <>{scrubber()}
          <span className="nle-transport-time">
            <span className="current">{staticSource ? "--:--:--:--" : currentLabel}</span>
            <span className="separator">/</span><span className="total">{staticSource ? "--:--:--:--" : endLabel}</span></span></>}
      <button type="button" className="nle-play" aria-label={playing ? localize("暂停", "Pause") : localize("播放", "Play")} disabled={!canPlay && !playing}
        onClick={source === undefined ? programme.toggle : playback.toggle}>{playing ? <Pause size={18}/> : <Play size={18}/>}</button>
      <span className="nle-transport-actions">
        <IconButton label={review !== undefined ? localize("上一条评论", "Previous comment") : source === undefined ? localize("上一帧", "Previous frame") : localize("后退五秒", "Back five seconds")}
          disabled={review !== undefined ? review.previous === undefined : source !== undefined && !canSeek}
          onClick={() => review !== undefined ? review.previous?.() : source === undefined ? programme.step(-1) : playback.step(-5)}><StepBack size={15}/></IconButton>
        <IconButton label={review !== undefined ? localize("下一条评论", "Next comment") : source === undefined ? localize("下一帧", "Next frame") : localize("前进五秒", "Forward five seconds")}
          disabled={review !== undefined ? review.next === undefined : source !== undefined && !canSeek}
          onClick={() => review !== undefined ? review.next?.() : source === undefined ? programme.step(1) : playback.step(5)}><StepForward size={15}/></IconButton>
        <IconButton label={muted ? localize("取消静音", "Unmute") : localize("静音", "Mute")} disabled={staticSource} onClick={onMute}>{muted ? <VolumeX size={15}/> : <Volume2 size={15}/>}</IconButton>
      </span>
    </div>
  </section>;
}
