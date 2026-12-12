import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { Maximize2, Minimize2, Pause, Play, Repeat, RotateCcw, StepBack, StepForward, Volume2, VolumeX } from "lucide-react";
import { useCanvasT } from "./i18n.js";

export type MediaMeta = {
  width?: number;
  height?: number;
  duration?: number;
};

export function formatDuration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

export function formatTimecode(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return "0:00";
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

export function fitAspectBox(stageWidth: number, stageHeight: number, aspect: number): { width: number; height: number } | undefined {
  if (stageWidth <= 0 || stageHeight <= 0 || !Number.isFinite(aspect) || aspect <= 0) return undefined;
  const width = Math.min(stageWidth, stageHeight * aspect);
  const height = width / aspect;
  return { width: Math.round(width), height: Math.round(height) };
}

/* Global single-channel audio focus across Canvas cards, History rows, and Lightbox. */
let activeAudioStop: (() => void) | undefined;
export function claimAudioFocus(stop: () => void) {
  if (activeAudioStop && activeAudioStop !== stop) {
    const previous = activeAudioStop;
    activeAudioStop = undefined;
    previous();
  }
  activeAudioStop = stop;
}
export function releaseAudioFocus(stop: () => void) {
  if (activeAudioStop === stop) activeAudioStop = undefined;
}

const waveformCache = new Map<string, number[]>();
const barCount = 36;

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

function useScrub(
  duration: number | undefined,
  onSeek: (seconds: number) => void,
) {
  const scrubbing = useRef(false);
  const [hoverRatio, setHoverRatio] = useState<number>();
  const [isScrubbing, setIsScrubbing] = useState(false);

  const ratioOf = (event: ReactPointerEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    event.stopPropagation();
    if (!duration || duration <= 0) return;
    scrubbing.current = true;
    setIsScrubbing(true);
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
    const ratio = ratioOf(event);
    setHoverRatio(ratio);
    onSeek(ratio * duration);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    if (!duration || duration <= 0) return;
    const ratio = ratioOf(event);
    setHoverRatio(ratio);
    if (scrubbing.current) onSeek(ratio * duration);
  };

  const endScrub = (event: ReactPointerEvent<HTMLElement>) => {
    if (!scrubbing.current) return;
    scrubbing.current = false;
    setIsScrubbing(false);
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch {}
  };

  const onPointerLeave = () => {
    if (!scrubbing.current) setHoverRatio(undefined);
  };

  return {
    hoverRatio,
    isScrubbing,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: endScrub,
      onPointerCancel: endScrub,
      onPointerLeave,
    },
  };
}

type CachedPosterEntry = {
  readonly objectUrl: string;
  readonly duration?: number;
  readonly aspect?: number;
};
const videoPosterCache = new Map<string, CachedPosterEntry>();
const videoPosterPending = new Map<string, Promise<CachedPosterEntry>>();
const videoDurationCache = new Map<string, number>();

function fetchVideoPoster(posterUrl: string): Promise<CachedPosterEntry> {
  const hit = videoPosterCache.get(posterUrl);
  if (hit !== undefined) return Promise.resolve(hit);
  let pending = videoPosterPending.get(posterUrl);
  if (pending === undefined) {
    pending = (async () => {
      const response = await fetch(posterUrl);
      if (!response.ok) throw new Error(`Poster request failed (${response.status}).`);
      const durationHeader = Number(response.headers.get("x-hypit-media-duration"));
      const widthHeader = Number(response.headers.get("x-hypit-media-width"));
      const heightHeader = Number(response.headers.get("x-hypit-media-height"));
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      const entry: CachedPosterEntry = {
        objectUrl,
        ...(Number.isFinite(durationHeader) && durationHeader > 0 ? { duration: durationHeader } : {}),
        ...(Number.isFinite(widthHeader) && widthHeader > 0 && Number.isFinite(heightHeader) && heightHeader > 0
          ? { aspect: widthHeader / heightHeader } : {}),
      };
      videoPosterCache.set(posterUrl, entry);
      if (entry.duration !== undefined) videoDurationCache.set(posterUrl, entry.duration);
      return entry;
    })().finally(() => {
      videoPosterPending.delete(posterUrl);
    });
    videoPosterPending.set(posterUrl, pending);
  }
  return pending;
}

function useVideoPoster(
  posterSrc: string | undefined,
  initialDuration: number | undefined,
  onAspect?: (aspect: number) => void,
  onDuration?: (seconds: number) => void,
  onError?: () => void,
) {
  const cached = posterSrc === undefined ? undefined : videoPosterCache.get(posterSrc);
  const [entry, setEntry] = useState<CachedPosterEntry | undefined>(cached);
  const needMetadataFetch = posterSrc !== undefined && initialDuration === undefined && cached === undefined;

  useEffect(() => {
    if (posterSrc === undefined) { setEntry(undefined); return; }
    const existing = videoPosterCache.get(posterSrc);
    if (existing !== undefined) {
      setEntry(existing);
      if (existing.aspect !== undefined) onAspect?.(existing.aspect);
      if (existing.duration !== undefined) onDuration?.(existing.duration);
      return;
    }
    if (!needMetadataFetch) { setEntry(undefined); return; }
    let live = true;
    void fetchVideoPoster(posterSrc).then(resolved => {
      if (!live) return;
      setEntry(resolved);
      if (resolved.aspect !== undefined) onAspect?.(resolved.aspect);
      if (resolved.duration !== undefined) onDuration?.(resolved.duration);
    }).catch(() => {
      if (live) onError?.();
    });
    return () => { live = false; };
  }, [posterSrc, needMetadataFetch]);

  return {
    displayPoster: entry?.objectUrl ?? (needMetadataFetch ? undefined : posterSrc),
    posterDuration: entry?.duration ?? (posterSrc === undefined ? undefined : videoDurationCache.get(posterSrc)),
  };
}

export function CardVideo({ src, posterSrc, initialDuration, title, hovered, selected, onAspect, onError }: {
  src: string; posterSrc?: string | undefined; initialDuration?: number | undefined;
  title: string; hovered: boolean; selected: boolean;
  onAspect?: (aspect: number) => void;
  onError?: () => void;
}) {
  const t = useCanvasT();
  const videoRef = useRef<HTMLVideoElement>(null);
  const { displayPoster, posterDuration } = useVideoPoster(posterSrc, initialDuration, onAspect, undefined, onError);
  const [duration, setDuration] = useState<number | undefined>(() => initialDuration ?? posterDuration ?? videoDurationCache.get(src));
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(true);
  const [userPlaying, setUserPlaying] = useState(false);
  const [videoReady, setVideoReady] = useState(false);

  const effectiveDuration = duration ?? initialDuration ?? posterDuration;
  const mountVideo = hovered || selected || userPlaying || posterSrc === undefined;

  const stopPlayback = useCallback(() => {
    const video = videoRef.current;
    if (video) video.pause();
    setPlaying(false);
    setUserPlaying(false);
  }, []);

  useEffect(() => {
    setDuration(initialDuration ?? posterDuration ?? videoDurationCache.get(src));
    setTime(0);
    setPlaying(false);
    setUserPlaying(false);
    setVideoReady(false);
    releaseAudioFocus(stopPlayback);
    return () => {
      releaseAudioFocus(stopPlayback);
      videoRef.current?.pause();
    };
  }, [src, stopPlayback]);

  useEffect(() => {
    if (initialDuration !== undefined && Number.isFinite(initialDuration) && initialDuration > 0) {
      setDuration(prev => prev ?? initialDuration);
    } else if (posterDuration !== undefined && Number.isFinite(posterDuration) && posterDuration > 0) {
      setDuration(prev => prev ?? posterDuration);
    }
  }, [initialDuration, posterDuration]);

  useEffect(() => {
    if (!mountVideo) {
      setVideoReady(false);
      return;
    }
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
  }, [hovered, userPlaying, src, mountVideo]);

  useEffect(() => {
    if (!selected && userPlaying) {
      const video = videoRef.current;
      if (video) {
        video.pause();
        if (video.readyState >= 1) video.currentTime = 0;
      }
      releaseAudioFocus(stopPlayback);
      setUserPlaying(false);
      setPlaying(false);
      setTime(0);
    }
  }, [selected, userPlaying, stopPlayback]);

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (playing && userPlaying) {
      video.pause();
      releaseAudioFocus(stopPlayback);
      setPlaying(false);
      setUserPlaying(false);
    } else {
      claimAudioFocus(stopPlayback);
      video.muted = false;
      setMuted(false);
      setUserPlaying(true);
      void video.play().then(() => setPlaying(true)).catch(() => {
        // Fallback to muted play if browser blocks unmuted playback.
        video.muted = true;
        setMuted(true);
        void video.play().then(() => setPlaying(true)).catch(() => {});
      });
    }
  };

  const toggleMute = () => {
    const video = videoRef.current;
    if (!video) return;
    const next = !muted;
    video.muted = next;
    setMuted(next);
    if (!next && playing) claimAudioFocus(stopPlayback);
  };

  const scrub = useScrub(effectiveDuration, seconds => {
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = seconds;
    setTime(seconds);
  });

  const progress = effectiveDuration && effectiveDuration > 0 ? Math.min(100, (time / effectiveDuration) * 100) : 0;

  return <div className="canvas-video-surface">
    {displayPoster !== undefined && (
      <img className="fit-cover" src={displayPoster} alt={title} draggable={false} decoding="async"
        style={mountVideo && videoReady ? { visibility: "hidden" } : undefined}
        onLoad={event => {
          const img = event.currentTarget;
          if (img.naturalWidth > 0 && img.naturalHeight > 0) onAspect?.(img.naturalWidth / img.naturalHeight);
        }}
        onError={onError}/>
    )}
    {mountVideo && (
      <video ref={videoRef} className="fit-cover canvas-video-layer" src={src} poster={displayPoster} title={title}
        muted={muted} loop={!userPlaying} preload={hovered ? "auto" : "metadata"} playsInline
        onLoadedData={() => setVideoReady(true)}
        onLoadedMetadata={event => {
          const video = event.currentTarget;
          if (Number.isFinite(video.duration) && video.duration > 0) {
            videoDurationCache.set(src, video.duration);
            setDuration(video.duration);
          }
          if (video.videoWidth > 0 && video.videoHeight > 0) onAspect?.(video.videoWidth / video.videoHeight);
        }}
        onTimeUpdate={event => setTime(event.currentTarget.currentTime)}
        onEnded={() => {
          if (userPlaying) {
            releaseAudioFocus(stopPlayback);
            setPlaying(false);
            setUserPlaying(false);
          }
        }}/>
    )}
    {!selected && <span className="canvas-media-duration" aria-hidden="true">
      <Play size={9} fill="currentColor" strokeWidth={0}/>
      {effectiveDuration !== undefined && <span>{formatDuration(effectiveDuration)}</span>}
    </span>}
    {hovered && !selected && effectiveDuration !== undefined && <div className="canvas-video-hover-progress" aria-hidden="true">
      <span style={{ width: `${progress}%` }}/>
    </div>}
    {selected && <div className={`canvas-video-controls nodrag nopan nowheel${scrub.isScrubbing ? " is-scrubbing" : ""}`}
      onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
      <button type="button" className="canvas-media-pill-btn" aria-label={playing && userPlaying ? t("player.pause") : t("player.play")}
        onClick={togglePlay}>
        {playing && userPlaying ? <Pause size={12}/> : <Play size={12}/>}
      </button>
      <div className="canvas-media-scrubber" role="slider" aria-label={t("player.playbackPosition")}
        aria-valuemin={0} aria-valuemax={Math.round(effectiveDuration ?? 0)} aria-valuenow={Math.round(time)}
        {...scrub.handlers}>
        <div className="canvas-media-scrubber-track">
          <div className="canvas-media-scrubber-fill" style={{ width: `${progress}%` }}/>
        </div>
        {scrub.hoverRatio !== undefined && effectiveDuration !== undefined && (
          <span className="canvas-scrubber-tip" style={{ left: `${(scrub.hoverRatio * 100).toFixed(2)}%` }}>
            {formatTimecode(scrub.hoverRatio * effectiveDuration)}
          </span>
        )}
      </div>
      <span className="canvas-media-time">
        <span>{formatTimecode(time)}</span>
        {effectiveDuration !== undefined && <span className="canvas-media-time-total"> / {formatDuration(effectiveDuration)}</span>}
      </span>
      <button type="button" className="canvas-media-pill-btn" aria-label={muted ? t("player.unmute") : t("player.mute")}
        onClick={toggleMute}>
        {muted ? <VolumeX size={12}/> : <Volume2 size={12}/>}
      </button>
    </div>}
  </div>;
}

export function CardAudio({ src, title, caption, keyboardSpace = false, onMeta }: {
  src: string; title: string; caption?: string | undefined; keyboardSpace?: boolean;
  onMeta?: ((meta: MediaMeta) => void) | undefined;
}) {
  const t = useCanvasT();
  const audioRef = useRef<HTMLAudioElement>(null);
  const cached = waveformCache.get(src);
  const [bars, setBars] = useState<number[]>(() => cached ?? fallbackBars());
  const [decoding, setDecoding] = useState(!cached);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState<number>();
  const [failed, setFailed] = useState(false);

  const stopPlayback = useCallback(() => {
    audioRef.current?.pause();
    setPlaying(false);
  }, []);

  useEffect(() => {
    const existing = waveformCache.get(src);
    setPlaying(false);
    setTime(0);
    setDuration(undefined);
    setFailed(false);
    releaseAudioFocus(stopPlayback);
    if (existing) {
      setBars(existing);
      setDecoding(false);
      return () => {
        releaseAudioFocus(stopPlayback);
        audioRef.current?.pause();
      };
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
      releaseAudioFocus(stopPlayback);
      audioRef.current?.pause();
    };
  }, [src, stopPlayback]);

  const toggle = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || failed) return;
    if (playing) {
      audio.pause();
      releaseAudioFocus(stopPlayback);
      setPlaying(false);
    } else {
      claimAudioFocus(stopPlayback);
      void audio.play().then(() => setPlaying(true)).catch(() => {
        releaseAudioFocus(stopPlayback);
        setFailed(true);
      });
    }
  }, [failed, playing, stopPlayback]);

  useEffect(() => {
    if (!keyboardSpace) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== "Space" || event.metaKey || event.ctrlKey || event.altKey) return;
      if ((event.target as Element | null)?.closest("input, textarea, [contenteditable]")) return;
      event.preventDefault();
      toggle();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [keyboardSpace, toggle]);

  const scrub = useScrub(duration, seconds => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.currentTime = seconds;
    setTime(seconds);
  });

  const progress = duration && duration > 0 ? Math.min(1, time / duration) : 0;

  return <div className={`canvas-audio-surface${playing ? " playing" : ""}${caption ? " has-caption" : ""}`} aria-label={title}>
    <audio ref={audioRef} src={src} preload="metadata"
      onLoadedMetadata={event => {
        const value = event.currentTarget.duration;
        if (Number.isFinite(value) && value > 0) {
          setDuration(value);
          onMeta?.({ duration: value });
        }
      }}
      onTimeUpdate={event => setTime(event.currentTarget.currentTime)}
      onEnded={() => { releaseAudioFocus(stopPlayback); setPlaying(false); setTime(0); }}
      onError={() => { releaseAudioFocus(stopPlayback); setFailed(true); }}/>
    {caption && <p className="canvas-audio-caption" title={caption}>{caption}</p>}
    <div className="canvas-audio-row">
      <button type="button" className="canvas-audio-play nodrag nopan" disabled={failed}
        aria-label={playing ? t("player.pause") : t("player.play")}
        onPointerDown={event => event.stopPropagation()}
        onClick={event => { event.stopPropagation(); toggle(); }}>
        {playing ? <Pause size={14}/> : <Play size={14}/>}
      </button>
      <div className={`canvas-audio-wave nodrag nopan${decoding ? " is-decoding" : ""}${scrub.isScrubbing ? " is-scrubbing" : ""}`}
        {...scrub.handlers}>
        {bars.map((height, index) => {
          const played = (index + 0.5) / bars.length <= progress;
          return <i key={index} className={played ? "played" : undefined}
            style={{ height: decoding ? "22%" : `${Math.round(height * 100)}%` }}/>;
        })}
        {scrub.hoverRatio !== undefined && <>
          <span className="canvas-audio-hover-cursor" style={{ left: `${(scrub.hoverRatio * 100).toFixed(2)}%` }} aria-hidden="true"/>
          {duration !== undefined && (
            <span className="canvas-scrubber-tip" style={{ left: `${(scrub.hoverRatio * 100).toFixed(2)}%` }}>
              {formatTimecode(scrub.hoverRatio * duration)}
            </span>
          )}
        </>}
      </div>
      <span className="canvas-audio-time">
        {failed ? t("phase.unavailable") : `${formatTimecode(time)} / ${formatDuration(duration)}`}
      </span>
    </div>
  </div>;
}

/** Compact inline play button for audio rows in History Strip; shares global audio focus. */
export function HistoryAudioPlay({ src, title, active = false, onDuration }: {
  src?: string | undefined; title: string; active?: boolean;
  onDuration?: (seconds: number) => void;
}) {
  const t = useCanvasT();
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);

  const stopPlayback = useCallback(() => {
    audioRef.current?.pause();
    setPlaying(false);
  }, []);

  useEffect(() => () => {
    releaseAudioFocus(stopPlayback);
    audioRef.current?.pause();
  }, [stopPlayback, src]);

  const toggle = () => {
    const audio = audioRef.current;
    if (!audio || !src) return;
    if (playing) {
      audio.pause();
      releaseAudioFocus(stopPlayback);
      setPlaying(false);
    } else {
      claimAudioFocus(stopPlayback);
      void audio.play().then(() => setPlaying(true)).catch(() => releaseAudioFocus(stopPlayback));
    }
  };

  return <>
    {src && <audio ref={audioRef} src={src} preload="metadata"
      onLoadedMetadata={event => {
        const value = event.currentTarget.duration;
        if (Number.isFinite(value) && value > 0) onDuration?.(value);
      }}
      onEnded={() => { releaseAudioFocus(stopPlayback); setPlaying(false); }}/>}
    <button type="button" className={`history-audio-play${playing ? " is-playing" : ""}${active ? " is-picked" : ""}`}
      disabled={!src} aria-label={playing ? t("player.pauseTarget", { title }) : t("player.playTarget", { title })}
      onClick={event => { event.stopPropagation(); toggle(); }}>
      {playing ? <Pause size={11}/> : <Play size={11}/>}
    </button>
  </>;
}

/** Hover-to-preview muted video thumbnail for History Strip cards (poster-first until hovered). */
export function HistoryVideoThumb({ src, posterSrc, title, hovered, onAspect, onDuration }: {
  src: string; posterSrc?: string | undefined; title: string; hovered: boolean;
  onAspect?: (aspect: number) => void;
  onDuration?: (seconds: number) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const { displayPoster, posterDuration } = useVideoPoster(posterSrc, undefined, onAspect, onDuration);
  const [duration, setDuration] = useState<number | undefined>(() => posterDuration ?? videoDurationCache.get(src));
  const [time, setTime] = useState(0);
  const effectiveDuration = duration ?? posterDuration;
  const mountVideo = hovered || posterSrc === undefined;

  useEffect(() => {
    if (!mountVideo) return;
    const video = videoRef.current;
    if (!video) return;
    if (hovered) {
      video.muted = true;
      void video.play().catch(() => {});
    } else {
      video.pause();
      if (video.readyState >= 1) video.currentTime = 0;
      setTime(0);
    }
  }, [hovered, src, mountVideo]);

  useEffect(() => () => { videoRef.current?.pause(); }, [src]);

  const progress = effectiveDuration && effectiveDuration > 0 ? Math.min(100, (time / effectiveDuration) * 100) : 0;

  return <>
    {mountVideo ? (
      <video ref={videoRef} className="graph-candidate-preview" src={src} poster={displayPoster} title={title}
        muted loop preload="auto" playsInline
        onLoadedMetadata={event => {
          const video = event.currentTarget;
          if (Number.isFinite(video.duration) && video.duration > 0) {
            videoDurationCache.set(src, video.duration);
            setDuration(video.duration);
            onDuration?.(video.duration);
          }
          if (video.videoWidth > 0 && video.videoHeight > 0) onAspect?.(video.videoWidth / video.videoHeight);
        }}
        onTimeUpdate={event => setTime(event.currentTarget.currentTime)}/>
    ) : displayPoster !== undefined ? (
      <img className="graph-candidate-preview" src={displayPoster} alt={title} draggable={false} decoding="async"
        onLoad={event => {
          const img = event.currentTarget;
          if (img.naturalWidth > 0 && img.naturalHeight > 0) onAspect?.(img.naturalWidth / img.naturalHeight);
        }}/>
    ) : null}
    {hovered && effectiveDuration !== undefined && <span className="canvas-video-hover-progress" aria-hidden="true">
      <span style={{ width: `${progress}%` }}/>
    </span>}
  </>;
}

const RATES = [0.5, 1, 1.5, 2] as const;
const FRAME_STEP = 1 / 30;

/**
 * Full custom Lightbox video player whose frame fits the video's true aspect ratio
 * (so portrait 9:16 videos get a tall snug portrait player instead of a landscape box).
 */
export function LightboxVideo({ src, title, fallbackAspect = 16 / 9, onMeta }: {
  src: string; title: string; fallbackAspect?: number;
  onMeta?: ((meta: MediaMeta) => void) | undefined;
}) {
  const t = useCanvasT();
  const stageRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const idleTimer = useRef(0);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>();
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number }>();
  const [duration, setDuration] = useState<number>();
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [loop, setLoop] = useState(true);
  const [rateIndex, setRateIndex] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [chromeVisible, setChromeVisible] = useState(true);

  const stopPlayback = useCallback(() => {
    videoRef.current?.pause();
    setPlaying(false);
  }, []);

  useEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    const measure = () => {
      const rect = element.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize(previous => previous && Math.abs(previous.width - rect.width) < 1 && Math.abs(previous.height - rect.height) < 1
          ? previous : { width: rect.width, height: rect.height });
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const onFsChange = () => setFullscreen(document.fullscreenElement === frameRef.current);
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  useEffect(() => {
    setNaturalSize(undefined);
    setDuration(undefined);
    setTime(0);
    setPlaying(false);
    setChromeVisible(true);
    releaseAudioFocus(stopPlayback);
    return () => {
      window.clearTimeout(idleTimer.current);
      releaseAudioFocus(stopPlayback);
      videoRef.current?.pause();
    };
  }, [src, stopPlayback]);

  const scheduleHide = useCallback((currentlyPlaying: boolean) => {
    window.clearTimeout(idleTimer.current);
    setChromeVisible(true);
    if (!currentlyPlaying) return;
    idleTimer.current = window.setTimeout(() => setChromeVisible(false), 2200);
  }, []);

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (playing) {
      video.pause();
      releaseAudioFocus(stopPlayback);
      setPlaying(false);
      scheduleHide(false);
    } else {
      claimAudioFocus(stopPlayback);
      video.playbackRate = RATES[rateIndex]!;
      video.muted = muted;
      video.volume = volume;
      void video.play().then(() => {
        setPlaying(true);
        scheduleHide(true);
      }).catch(() => {
        video.muted = true;
        setMuted(true);
        void video.play().then(() => {
          setPlaying(true);
          scheduleHide(true);
        }).catch(() => {});
      });
    }
  }, [playing, rateIndex, muted, volume, stopPlayback, scheduleHide]);

  const stepFrame = useCallback((delta: -1 | 1) => {
    const video = videoRef.current;
    if (!video || !duration) return;
    if (playing) {
      video.pause();
      releaseAudioFocus(stopPlayback);
      setPlaying(false);
    }
    const next = Math.max(0, Math.min(duration, video.currentTime + delta * FRAME_STEP));
    video.currentTime = next;
    setTime(next);
    scheduleHide(false);
  }, [duration, playing, stopPlayback, scheduleHide]);

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const next = !muted;
    video.muted = next;
    if (!next && volume === 0) {
      video.volume = 0.8;
      setVolume(0.8);
    }
    setMuted(next);
  }, [muted, volume]);

  const cycleRate = useCallback(() => {
    const nextIndex = (rateIndex + 1) % RATES.length;
    setRateIndex(nextIndex);
    if (videoRef.current) videoRef.current.playbackRate = RATES[nextIndex]!;
  }, [rateIndex]);

  const toggleFullscreen = useCallback(() => {
    const frame = frameRef.current;
    if (!frame) return;
    if (document.fullscreenElement === frame) void document.exitFullscreen().catch(() => {});
    else void frame.requestFullscreen?.().catch(() => {});
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if ((event.target as Element | null)?.closest("input, textarea, [contenteditable]")) return;
      if (event.code === "Space") { event.preventDefault(); togglePlay(); }
      else if (event.key === "m" || event.key === "M") { event.preventDefault(); toggleMute(); }
      else if (event.key === ",") { event.preventDefault(); stepFrame(-1); }
      else if (event.key === ".") { event.preventDefault(); stepFrame(1); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [togglePlay, toggleMute, stepFrame]);

  const scrub = useScrub(duration, seconds => {
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = seconds;
    setTime(seconds);
    scheduleHide(false);
  });

  const aspect = naturalSize ? naturalSize.width / naturalSize.height : fallbackAspect;
  const fitted = fullscreen ? undefined : (stageSize ? fitAspectBox(stageSize.width, stageSize.height, aspect) : undefined);
  const compact = fitted !== undefined && fitted.width < 430;
  const ultraCompact = fitted !== undefined && fitted.width < 320;
  const progress = duration && duration > 0 ? Math.min(100, (time / duration) * 100) : 0;
  const showControls = !playing || chromeVisible || scrub.isScrubbing;
  const frameStyle: CSSProperties | undefined = fitted ? { width: fitted.width, height: fitted.height } : undefined;

  return <div ref={stageRef} className="lightbox-media-stage-box">
    <div ref={frameRef}
      className={`lightbox-video-frame${showControls ? " show-controls" : ""}${compact ? " is-compact" : ""}${ultraCompact ? " is-ultra-compact" : ""}${fullscreen ? " is-fullscreen" : ""}`}
      style={frameStyle}
      onPointerMove={() => scheduleHide(playing)}
      onPointerLeave={() => { if (playing && !scrub.isScrubbing) setChromeVisible(false); }}>
      <video ref={videoRef} src={src} title={title} muted={muted} loop={loop} preload="metadata" playsInline
        onClick={togglePlay}
        onLoadedMetadata={event => {
          const video = event.currentTarget;
          const width = video.videoWidth > 0 ? video.videoWidth : undefined;
          const height = video.videoHeight > 0 ? video.videoHeight : undefined;
          const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined;
          if (width && height) setNaturalSize({ width, height });
          if (dur !== undefined) setDuration(dur);
          onMeta?.({ ...(width ? { width } : {}), ...(height ? { height } : {}), ...(dur !== undefined ? { duration: dur } : {}) });
        }}
        onTimeUpdate={event => setTime(event.currentTarget.currentTime)}
        onEnded={() => {
          if (!loop) {
            releaseAudioFocus(stopPlayback);
            setPlaying(false);
            setChromeVisible(true);
          }
        }}/>
      {!playing && <button type="button" className="lightbox-video-center-play" aria-label={t("player.play")} onClick={togglePlay}>
        <Play size={24} fill="currentColor" strokeWidth={0}/>
      </button>}
      <div className={`lightbox-video-controls${scrub.isScrubbing ? " is-scrubbing" : ""}`}
        onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
        <div className="lightbox-scrubber" role="slider" aria-label={t("player.playbackPosition")}
          aria-valuemin={0} aria-valuemax={Math.round(duration ?? 0)} aria-valuenow={Math.round(time)}
          {...scrub.handlers}>
          <div className="lightbox-scrubber-track">
            <div className="lightbox-scrubber-fill" style={{ width: `${progress}%` }}/>
            <span className="lightbox-scrubber-thumb" style={{ left: `${progress}%` }} aria-hidden="true"/>
          </div>
          {scrub.hoverRatio !== undefined && duration !== undefined && (
            <span className="canvas-scrubber-tip" style={{ left: `${(scrub.hoverRatio * 100).toFixed(2)}%` }}>
              {formatTimecode(scrub.hoverRatio * duration)}
            </span>
          )}
        </div>
        <div className="lightbox-controls-row">
          <div className="lightbox-controls-group">
            <button type="button" className="lightbox-ctrl-btn" aria-label={playing ? t("player.pause") : t("player.play")}
              title={playing ? `${t("player.pause")} (Space)` : `${t("player.play")} (Space)`} onClick={togglePlay}>
              {playing ? <Pause size={14}/> : <Play size={14}/>}
            </button>
            {!ultraCompact && <>
              <button type="button" className="lightbox-ctrl-btn" aria-label={t("player.previousFrame")}
                title={`${t("player.previousFrame")} (,)`} onClick={() => stepFrame(-1)}>
                <StepBack size={13}/>
              </button>
              <button type="button" className="lightbox-ctrl-btn" aria-label={t("player.nextFrame")}
                title={`${t("player.nextFrame")} (.)`} onClick={() => stepFrame(1)}>
                <StepForward size={13}/>
              </button>
            </>}
            <span className="lightbox-ctrl-time">
              <span>{formatTimecode(time)}</span>
              {duration !== undefined && <span className="lightbox-ctrl-time-total"> / {formatDuration(duration)}</span>}
            </span>
          </div>
          <div className="lightbox-controls-group">
            <button type="button" className={`lightbox-ctrl-pill${rateIndex !== 1 ? " is-active" : ""}`}
              aria-label={t("player.playbackSpeed")} title={t("player.playbackSpeed")} onClick={cycleRate}>
              {RATES[rateIndex]}×
            </button>
            {!ultraCompact && <button type="button" className={`lightbox-ctrl-btn${loop ? " is-active" : ""}`}
              aria-label={t("player.loop")} aria-pressed={loop} title={t("player.loop")}
              onClick={() => setLoop(value => !value)}>
              <Repeat size={13}/>
            </button>}
            <button type="button" className="lightbox-ctrl-btn" aria-label={muted ? t("player.unmute") : t("player.mute")}
              title={`${muted ? t("player.unmute") : t("player.mute")} (M)`} onClick={toggleMute}>
              {muted || volume === 0 ? <VolumeX size={14}/> : <Volume2 size={14}/>}
            </button>
            {!compact && <input type="range" className="lightbox-volume-slider" min={0} max={1} step={0.05}
              aria-label={t("player.volume")} value={muted ? 0 : volume}
              onChange={event => {
                const next = Number(event.currentTarget.value);
                setVolume(next);
                setMuted(next === 0);
                if (videoRef.current) { videoRef.current.volume = next; videoRef.current.muted = next === 0; }
              }}/>}
            <button type="button" className="lightbox-ctrl-btn" aria-label={fullscreen ? t("player.exitFullscreen") : t("player.fullscreen")}
              title={fullscreen ? t("player.exitFullscreen") : t("player.fullscreen")} onClick={toggleFullscreen}>
              {fullscreen ? <Minimize2 size={13}/> : <Maximize2 size={13}/>}
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>;
}

/** Interactive zoom/pan Lightbox image inspector. */
export function LightboxImage({ src, title, onMeta }: {
  src: string; title: string;
  onMeta?: ((meta: MediaMeta) => void) | undefined;
}) {
  const t = useCanvasT();
  const boxRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragOrigin = useRef<{ x: number; y: number; ox: number; oy: number } | undefined>(undefined);

  useEffect(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, [src]);

  const reset = () => { setScale(1); setOffset({ x: 0, y: 0 }); };

  const onWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const factor = Math.exp(-Math.max(-60, Math.min(60, event.deltaY)) * 0.005);
    setScale(current => {
      const next = Math.max(1, Math.min(4, current * factor));
      if (next <= 1.02) { setOffset({ x: 0, y: 0 }); return 1; }
      return next;
    });
  };

  const toggleZoom = () => {
    if (scale > 1.05) reset();
    else setScale(2);
  };

  return <div ref={boxRef} className={`lightbox-image-stage${scale > 1.01 ? " is-zoomed" : ""}${dragging ? " is-dragging" : ""}`}
    onWheel={onWheel}
    onDoubleClick={toggleZoom}
    onPointerDown={event => {
      if (scale <= 1.01 || event.button !== 0) return;
      dragOrigin.current = { x: event.clientX, y: event.clientY, ox: offset.x, oy: offset.y };
      setDragging(true);
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
    }}
    onPointerMove={event => {
      const origin = dragOrigin.current;
      if (!origin) return;
      setOffset({ x: origin.ox + (event.clientX - origin.x), y: origin.oy + (event.clientY - origin.y) });
    }}
    onPointerUp={event => {
      if (!dragOrigin.current) return;
      dragOrigin.current = undefined;
      setDragging(false);
      try { event.currentTarget.releasePointerCapture(event.pointerId); } catch {}
    }}
    onPointerCancel={() => { dragOrigin.current = undefined; setDragging(false); }}>
    <img src={src} alt={title} draggable={false}
      style={{ transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})` }}
      onLoad={event => {
        const img = event.currentTarget;
        if (img.naturalWidth > 0 && img.naturalHeight > 0) onMeta?.({ width: img.naturalWidth, height: img.naturalHeight });
      }}/>
    {scale > 1.01 && <div className="lightbox-zoom-pill" onPointerDown={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}>
      <span>{Math.round(scale * 100)}%</span>
      <button type="button" aria-label={t("player.resetZoom")} title={t("player.resetZoom")} onClick={reset}>
        <RotateCcw size={12}/>
      </button>
    </div>}
  </div>;
}
