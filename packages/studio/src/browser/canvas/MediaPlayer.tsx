import { useEffect, useRef, useState } from "react";
import { Pause, Play, Volume2, VolumeX } from "lucide-react";
import { t } from "./locale.js";

export function formatDuration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

const waveformCache = new Map<string, number[]>();
const barCount = 44;

function fallbackBars(): number[] {
  return Array.from({ length: barCount }, (_, i) => {
    const wave = Math.sin(i * 0.42) * 0.35 + Math.cos(i * 0.91) * 0.22 + 0.45;
    return Math.max(0.14, Math.min(0.92, wave));
  });
}

async function decodeWaveform(url: string, signal: AbortSignal): Promise<number[]> {
  const cached = waveformCache.get(url);
  if (cached) return cached;
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error("Audio load failed");
  const buffer = await response.arrayBuffer();
  if (signal.aborted) throw new Error("aborted");
  const context = new AudioContext();
  try {
    const decoded = await context.decodeAudioData(buffer);
    const channel = decoded.getChannelData(0);
    const block = Math.max(1, Math.floor(channel.length / barCount));
    const peaks: number[] = [];
    let max = 0.001;
    for (let i = 0; i < barCount; i++) {
      let sum = 0;
      const start = i * block;
      const end = Math.min(channel.length, start + block);
      for (let j = start; j < end; j++) {
        const value = Math.abs(channel[j]!);
        if (value > sum) sum = value;
      }
      if (sum > max) max = sum;
      peaks.push(sum);
    }
    const normalized = peaks.map(value => Math.max(0.12, value / max));
    waveformCache.set(url, normalized);
    return normalized;
  } finally {
    void context.close().catch(() => {});
  }
}

export function CardVideo({ src, title, hovered, selected, manualSize, onAspect }: {
  src: string; title: string; hovered: boolean; selected: boolean; manualSize: boolean;
  onAspect?: (aspect: number) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [duration, setDuration] = useState<number>();
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(true);
  const [userPlaying, setUserPlaying] = useState(false);

  useEffect(() => {
    setDuration(undefined);
    setTime(0);
    setPlaying(false);
    setUserPlaying(false);
  }, [src]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || userPlaying) return;
    if (hovered) {
      video.muted = true;
      setMuted(true);
      void video.play().then(() => setPlaying(true)).catch(() => {});
    } else {
      video.pause();
      if (video.readyState >= 1) video.currentTime = 0;
      setTime(0);
      setPlaying(false);
    }
  }, [hovered, userPlaying, src]);

  useEffect(() => {
    if (!selected && userPlaying) {
      const video = videoRef.current;
      if (video) {
        video.pause();
        if (video.readyState >= 1) video.currentTime = 0;
      }
      setUserPlaying(false);
      setPlaying(false);
      setTime(0);
    }
  }, [selected, userPlaying]);

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (playing && userPlaying) {
      video.pause();
      setPlaying(false);
      setUserPlaying(false);
    } else {
      setUserPlaying(true);
      void video.play().then(() => setPlaying(true)).catch(() => {});
    }
  };

  const toggleMute = () => {
    const video = videoRef.current;
    if (!video) return;
    const next = !muted;
    video.muted = next;
    setMuted(next);
  };

  const progress = duration && duration > 0 ? Math.min(100, (time / duration) * 100) : 0;

  return <div className="canvas-video-surface">
    <video ref={videoRef} className={manualSize ? "fit-contain" : "fit-cover"} src={src} title={title}
      muted={muted} loop={!userPlaying} preload="metadata" playsInline
      onLoadedMetadata={event => {
        const video = event.currentTarget;
        if (Number.isFinite(video.duration) && video.duration > 0) setDuration(video.duration);
        if (video.videoWidth > 0 && video.videoHeight > 0) onAspect?.(video.videoWidth / video.videoHeight);
      }}
      onTimeUpdate={event => setTime(event.currentTarget.currentTime)}
      onEnded={() => { if (userPlaying) { setPlaying(false); setUserPlaying(false); } }}/>
    {!selected && <span className="canvas-media-duration" aria-hidden="true">
      <Play size={9} fill="currentColor" strokeWidth={0}/>
      {duration !== undefined && <span>{formatDuration(duration)}</span>}
    </span>}
    {hovered && !selected && duration !== undefined && <div className="canvas-video-hover-progress" aria-hidden="true">
      <span style={{ width: `${progress}%` }}/>
    </div>}
    {selected && <div className="canvas-video-controls nodrag nopan nowheel"
      onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
      <button type="button" className="canvas-media-pill-btn" aria-label={playing && userPlaying ? t("Pause", "暂停") : t("Play", "播放")}
        onClick={togglePlay}>
        {playing && userPlaying ? <Pause size={12}/> : <Play size={12}/>}
      </button>
      <div className="canvas-media-scrubber" role="slider" aria-label={t("Playback position", "播放进度")}
        aria-valuemin={0} aria-valuemax={Math.round(duration ?? 0)} aria-valuenow={Math.round(time)}
        onPointerDown={event => {
          const video = videoRef.current;
          if (!video || !duration) return;
          const rect = event.currentTarget.getBoundingClientRect();
          const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
          video.currentTime = ratio * duration;
          setTime(video.currentTime);
        }}>
        <div className="canvas-media-scrubber-fill" style={{ width: `${progress}%` }}/>
      </div>
      <span className="canvas-media-time">{formatDuration(time)}{duration !== undefined ? ` / ${formatDuration(duration)}` : ""}</span>
      <button type="button" className="canvas-media-pill-btn" aria-label={muted ? t("Unmute", "取消静音") : t("Mute", "静音")}
        onClick={toggleMute}>
        {muted ? <VolumeX size={12}/> : <Volume2 size={12}/>}
      </button>
    </div>}
  </div>;
}

export function CardAudio({ src, title, caption }: { src: string; title: string; caption?: string | undefined }) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const cached = waveformCache.get(src);
  const [bars, setBars] = useState<number[]>(() => cached ?? fallbackBars());
  const [decoding, setDecoding] = useState(!cached);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState<number>();
  const [failed, setFailed] = useState(false);
  const [hoverRatio, setHoverRatio] = useState<number>();

  useEffect(() => {
    const existing = waveformCache.get(src);
    setPlaying(false);
    setTime(0);
    setDuration(undefined);
    setFailed(false);
    setHoverRatio(undefined);
    if (existing) {
      setBars(existing);
      setDecoding(false);
      return;
    }
    setDecoding(true);
    const controller = new AbortController();
    void decodeWaveform(src, controller.signal).then(peaks => {
      if (!controller.signal.aborted) { setBars(peaks); setDecoding(false); }
    }).catch(() => {
      if (!controller.signal.aborted) { setBars(fallbackBars()); setDecoding(false); }
    });
    return () => {
      controller.abort();
      audioRef.current?.pause();
    };
  }, [src]);

  const toggle = () => {
    const audio = audioRef.current;
    if (!audio || failed) return;
    if (playing) {
      audio.pause();
      setPlaying(false);
    } else {
      void audio.play().then(() => setPlaying(true)).catch(() => setFailed(true));
    }
  };

  const progress = duration && duration > 0 ? Math.min(1, time / duration) : 0;

  return <div className={`canvas-audio-surface${playing ? " playing" : ""}${caption ? " has-caption" : ""}`} aria-label={title}>
    <audio ref={audioRef} src={src} preload="metadata"
      onLoadedMetadata={event => {
        const value = event.currentTarget.duration;
        if (Number.isFinite(value) && value > 0) setDuration(value);
      }}
      onTimeUpdate={event => setTime(event.currentTarget.currentTime)}
      onEnded={() => { setPlaying(false); setTime(0); }}
      onError={() => setFailed(true)}/>
    {caption && <p className="canvas-audio-caption" title={caption}>{caption}</p>}
    <div className="canvas-audio-row">
      <button type="button" className="canvas-audio-play nodrag nopan" disabled={failed}
        aria-label={playing ? t("Pause", "暂停") : t("Play", "播放")}
        onPointerDown={event => event.stopPropagation()}
        onClick={event => { event.stopPropagation(); toggle(); }}>
        {playing ? <Pause size={14}/> : <Play size={14}/>}
      </button>
      <div className={`canvas-audio-wave nodrag nopan${decoding ? " is-decoding" : ""}`}
        onPointerMove={event => {
          if (!duration) return;
          const rect = event.currentTarget.getBoundingClientRect();
          if (rect.width > 0) setHoverRatio(Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)));
        }}
        onPointerLeave={() => setHoverRatio(undefined)}
        onPointerDown={event => {
          event.stopPropagation();
          const audio = audioRef.current;
          if (!audio || !duration) return;
          const rect = event.currentTarget.getBoundingClientRect();
          const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
          audio.currentTime = ratio * duration;
          setTime(audio.currentTime);
        }}>
        {bars.map((height, index) => {
          const played = (index + 0.5) / bars.length <= progress;
          return <i key={index} className={played ? "played" : undefined}
            style={{ height: decoding ? "22%" : `${Math.round(height * 100)}%` }}/>;
        })}
        {hoverRatio !== undefined && <span className="canvas-audio-hover-cursor" style={{ left: `${(hoverRatio * 100).toFixed(2)}%` }} aria-hidden="true"/>}
      </div>
      <span className="canvas-audio-time">
        {failed ? t("Unavailable", "不可用") : `${formatDuration(time)} / ${formatDuration(duration)}`}
      </span>
    </div>
  </div>;
}
