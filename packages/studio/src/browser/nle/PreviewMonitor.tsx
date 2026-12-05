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

export function PreviewMonitor({ projectName, source, mediaGeneration, programme, muted, onMute, expanded, onExpand, preference, effective, onPreference, transport, onTransport, progress, review, children }: {
  readonly projectName: string;
  readonly source: NleStudioMediaEntry | undefined;
  readonly mediaGeneration: number | undefined;
  readonly programme: {
    readonly frame: number;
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
    auto: localize("自动", "Auto"), full: localize("全分辨率", "Full"), half: "1/2", quarter: "1/4",
  };
  const tiers = nleStudioPreviewPreferences.map(value => ({ value, label: tierLabels[value] }));
  const qualityLabel = preference === "auto" ? `${tierLabels.auto} · ${tierLabels[effective]}` : tierLabels[preference];
  const tierLabel = localize("预览画质", "Preview quality");
  const transportLabels: Readonly<Record<ProgrammePlaybackMode, string>> = {
    realtime: localize("实时", "Realtime"), "render-locked": localize("逐帧", "Frame-locked"),
  };
  const transportLabel = localize("播放方式", "Playback mode");
  const dropped = progress === undefined ? 0 : Math.max(0, progress.sent - progress.shown);
  const playing = source === undefined ? programme.playing : playback.playing;
  const canPlay = source === undefined ? programme.canPlay : playback.timed && source.resource !== undefined && !playback.failed;
  const staticSource = source !== undefined && !playback.timed;
  const sourceEnd = mediaDuration ?? playback.duration;
  const seekEnd = source === undefined ? programme.end : sourceEnd;
  const seekPosition = Math.min(source === undefined ? programme.frame : playback.time, seekEnd);
  const canSeek = canPlay && seekEnd > 0 && (source === undefined || playback.duration > 0);
  const seek = source === undefined ? programme.seek : playback.seek;
  const fraction = seekEnd > 0 ? seekPosition / seekEnd : 0;
  const { fps } = programme;
  const currentLabel = timecode(source === undefined ? Math.floor(programme.frame) : playback.time * fps, fps);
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
      {source === undefined && <Menu.Root modal={false}>
        <Menu.Trigger className="icon-button nle-monitor-tier" aria-label={tierLabel}
          title={`${tierLabel} · ${qualityLabel}`}>
          <Gauge size={15} aria-hidden="true"/>
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner className="dropdown-positioner" align="end" sideOffset={6} collisionPadding={10}>
            <Menu.Popup className="dropdown-content dropdown-menu" aria-label={tierLabel}>
              <Menu.RadioGroup value={preference} onValueChange={value => onPreference(value as NleStudioPreviewPreference)}>
                {tiers.map(option => <Menu.RadioItem className="dropdown-item" key={option.value} value={option.value} closeOnClick>
                  <span>{option.label}{option.value === "auto" ? ` · ${tierLabels[effective]}` : ""}</span>
                  <Menu.RadioItemIndicator className="dropdown-item-check"><Check size={14}/></Menu.RadioItemIndicator>
                </Menu.RadioItem>)}
              </Menu.RadioGroup>
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>}
      {source === undefined && <Menu.Root modal={false}>
        <Menu.Trigger className="icon-button nle-monitor-tier" aria-label={transportLabel}
          title={`${transportLabel} · ${transportLabels[transport]}`}>
          <Timer size={15} aria-hidden="true"/>
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner className="dropdown-positioner" align="end" sideOffset={6} collisionPadding={10}>
            <Menu.Popup className="dropdown-content dropdown-menu" aria-label={transportLabel}>
              <Menu.RadioGroup value={transport} onValueChange={value => onTransport(value as ProgrammePlaybackMode)}>
                {(Object.keys(transportLabels) as ProgrammePlaybackMode[]).map(mode =>
                  <Menu.RadioItem className="dropdown-item" key={mode} value={mode} closeOnClick>
                    <span>{transportLabels[mode]}</span>
                    <Menu.RadioItemIndicator className="dropdown-item-check"><Check size={14}/></Menu.RadioItemIndicator>
                  </Menu.RadioItem>)}
              </Menu.RadioGroup>
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>}
      {source === undefined && playing && transport === "realtime" && dropped > 0
        && <span className="nle-monitor-stat" title={localize("播放期间被丢弃的帧", "Frames dropped during playback")}>{localize(`丢帧 ${dropped}`, `${dropped} dropped`)}</span>}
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
      {scrubber()}
      <span className="nle-transport-time">
        <span className="current" title={source === undefined ? `${(programme.frame / fps).toFixed(6)} s` : undefined}>{staticSource ? "--:--:--:--" : currentLabel}</span>
        <span className="separator">/</span><span className="total">{staticSource ? "--:--:--:--" : endLabel}</span></span>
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
