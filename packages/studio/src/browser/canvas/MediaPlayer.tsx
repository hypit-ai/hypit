import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { Maximize2, Minimize2, Pause, Play, Repeat, RotateCcw, StepBack, StepForward, Volume2, VolumeX } from "lucide-react";
import { useSourcePreview, type PreviewSource } from "../shared/source-preview.js";
import { fullClipWaveformSelection, rasterizeWaveform, selectWaveformTier } from "../shared/waveform.js";
import { useCanvasT } from "./i18n.js";
import type { CanvasAudioWaveformSource } from "./presentation.js";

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

/**
 * Bounded LRU client-decode fallback used only when a Project Media audio entry has no
 * server-derived chunked waveform source. Normal Project Media audio cards consume `@hypit/media`
 * chunked waveform blocks through `useSourcePreview` without fetching full audio files.
 */
const MAX_WAVEFORM_CACHE_ENTRIES = 64;
const MAX_CLIENT_AUDIO_DECODE_BYTES = 24 * 1024 * 1024;
const waveformCache = new Map<string, number[]>();
const barCount = 36;

function readCachedWaveform(url: string): number[] | undefined {
  const cached = waveformCache.get(url);
  if (cached === undefined) return undefined;
  waveformCache.delete(url);
  waveformCache.set(url, cached);
  return cached;
}

function writeCachedWaveform(url: string, peaks: number[]): void {
  waveformCache.delete(url);
  waveformCache.set(url, peaks);
  while (waveformCache.size > MAX_WAVEFORM_CACHE_ENTRIES) {
    const oldest = waveformCache.keys().next().value;
    if (oldest === undefined) break;
    waveformCache.delete(oldest);
  }
}

function fallbackBars(): number[] {
  return Array.from({ length: barCount }, (_, i) => {
    const wave = Math.sin(i * 0.42) * 0.35 + Math.cos(i * 0.91) * 0.22 + 0.45;
    return Math.max(0.14, Math.min(0.92, wave));
  });
}

async function decodeWaveform(url: string, signal: AbortSignal): Promise<number[]> {
  const cached = readCachedWaveform(url);
  if (cached) return cached;
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error("Audio load failed");
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_CLIENT_AUDIO_DECODE_BYTES) {
    void response.body?.cancel().catch(() => {});
    const bars = fallbackBars();
    writeCachedWaveform(url, bars);
    return bars;
  }
  const buffer = await response.arrayBuffer();
  if (signal.aborted) throw new Error("aborted");
  if (buffer.byteLength > MAX_CLIENT_AUDIO_DECODE_BYTES) {
    const bars = fallbackBars();
    writeCachedWaveform(url, bars);
    return bars;
  }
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
    writeCachedWaveform(url, normalized);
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

const MAX_DURATION_CACHE_ENTRIES = 500;
const videoDurationCache = new Map<string, number | null>();
const videoDurationPending = new Map<string, Promise<number | undefined>>();

function readCachedDuration(key: string | undefined): number | undefined {
  if (key === undefined) return undefined;
  const cached = videoDurationCache.get(key);
  return typeof cached === "number" ? cached : undefined;
}

function writeCachedDuration(key: string | undefined, value: number | null): void {
  if (key === undefined) return;
  if (videoDurationCache.has(key)) videoDurationCache.delete(key);
  videoDurationCache.set(key, value);
  while (videoDurationCache.size > MAX_DURATION_CACHE_ENTRIES) {
    const oldest = videoDurationCache.keys().next().value;
    if (oldest === undefined) break;
    videoDurationCache.delete(oldest);
  }
}

/**
 * Lightweight HEAD-only probe for video poster duration when the catalog does not already include
 * duration metadata. Posters themselves render via native `<img>` so the browser HTTP disk cache
 * handles bytes directly with zero Blob/objectUrl memory.
 */
function probePosterDuration(posterUrl: string): Promise<number | undefined> {
  if (videoDurationCache.has(posterUrl)) {
    const cached = videoDurationCache.get(posterUrl);
    return Promise.resolve(typeof cached === "number" ? cached : undefined);
  }
  let pending = videoDurationPending.get(posterUrl);
  if (pending === undefined) {
    pending = fetch(posterUrl, { method: "HEAD" })
      .then(response => {
        if (!response.ok) return undefined;
        const header = Number(response.headers.get("x-hypit-media-duration"));
        const duration = Number.isFinite(header) && header > 0 ? header : undefined;
        writeCachedDuration(posterUrl, duration ?? null);
        return duration;
      })
      .catch(() => undefined)
      .finally(() => {
        videoDurationPending.delete(posterUrl);
      });
    videoDurationPending.set(posterUrl, pending);
  }
  return pending;
}

function usePosterDuration(
  posterSrc: string | undefined,
  initialDuration: number | undefined,
  onDuration?: (seconds: number) => void,
): number | undefined {
  const [probed, setProbed] = useState<number | undefined>(() => readCachedDuration(posterSrc));

  useEffect(() => {
    if (initialDuration !== undefined && Number.isFinite(initialDuration) && initialDuration > 0) {
      setProbed(initialDuration);
      return;
    }
    if (posterSrc === undefined) {
      setProbed(undefined);
      return;
    }
    if (videoDurationCache.has(posterSrc)) {
      const cached = readCachedDuration(posterSrc);
      setProbed(cached);
      if (cached !== undefined) onDuration?.(cached);
      return;
    }
    let live = true;
    setProbed(undefined);
    void probePosterDuration(posterSrc).then(seconds => {
      if (!live || seconds === undefined) return;
      setProbed(seconds);
      onDuration?.(seconds);
    });
    return () => { live = false; };
  }, [posterSrc, initialDuration, onDuration]);

  return initialDuration ?? probed;
}

export function CardVideo({ src, posterSrc, initialDuration, title, hovered, selected, onAspect, onError }: {
  src: string; posterSrc?: string | undefined; initialDuration?: number | undefined;
  title: string; hovered: boolean; selected: boolean;
  onAspect?: (aspect: number) => void;
  onError?: () => void;
}) {
  const t = useCanvasT();
  const videoRef = useRef<HTMLVideoElement>(null);
  const posterDuration = usePosterDuration(posterSrc, initialDuration);
  const [duration, setDuration] = useState<number | undefined>(() => initialDuration ?? posterDuration ?? readCachedDuration(src));
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(true);
  const [userPlaying, setUserPlaying] = useState(false);
  const [videoReady, setVideoReady] = useState(false);

  const effectiveDuration = duration ?? posterDuration;
  const mountVideo = hovered || selected || userPlaying || posterSrc === undefined;

  const stopPlayback = useCallback(() => {
    const video = videoRef.current;
    if (video) video.pause();
    setPlaying(false);
    setUserPlaying(false);
  }, []);

  useEffect(() => {
    setDuration(initialDuration ?? posterDuration ?? readCachedDuration(src));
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
    if (posterDuration !== undefined && Number.isFinite(posterDuration) && posterDuration > 0) {
      setDuration(previous => previous ?? posterDuration);
    }
  }, [posterDuration]);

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
    {posterSrc !== undefined && (
      <img className="fit-cover" src={posterSrc} alt={title} draggable={false} decoding="async"
        style={mountVideo && videoReady ? { visibility: "hidden" } : undefined}
        onLoad={event => {
          const img = event.currentTarget;
          if (img.naturalWidth > 0 && img.naturalHeight > 0) onAspect?.(img.naturalWidth / img.naturalHeight);
        }}
        onError={onError}/>
    )}
    {mountVideo && (
      <video ref={videoRef} className="fit-cover canvas-video-layer" src={src} poster={posterSrc} title={title}
        muted={muted} loop={!userPlaying} preload={hovered ? "auto" : "metadata"} playsInline
        onLoadedData={() => setVideoReady(true)}
        onLoadedMetadata={event => {
          const video = event.currentTarget;
          if (Number.isFinite(video.duration) && video.duration > 0) {
            writeCachedDuration(src, video.duration);
            writeCachedDuration(posterSrc, video.duration);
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
    {selected && <div className={`canvas-video-controls nowheel${scrub.isScrubbing ? " is-scrubbing" : ""}`}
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

export function CardAudio({ src, initialDuration, waveformSource, title, caption, keyboardSpace = false, onMeta }: {
  src: string;
  initialDuration?: number | undefined;
  waveformSource?: CanvasAudioWaveformSource | undefined;
  title: string;
  caption?: string | undefined;
  keyboardSpace?: boolean;
  onMeta?: ((meta: MediaMeta) => void) | undefined;
}) {
  const t = useCanvasT();
  const audioRef = useRef<HTMLAudioElement>(null);
  const useMediaWaveform = waveformSource !== undefined;
  const mediaPreviewSource = useMemo<PreviewSource>(() => ({
    projectId: waveformSource?.projectId ?? "",
    media: waveformSource?.media,
    generation: waveformSource?.generation,
    version: waveformSource?.version,
  }), [waveformSource?.projectId, waveformSource?.media, waveformSource?.generation, waveformSource?.version]);
  const mediaWaveformSelection = useMemo(
    () => (waveformSource !== undefined ? fullClipWaveformSelection(waveformSource.durationSeconds, barCount) : undefined),
    [waveformSource?.durationSeconds],
  );
  const mediaBlocks = useSourcePreview(mediaPreviewSource, mediaWaveformSelection, useMediaWaveform, "waveform");
  const mediaBars = useMemo(() => {
    if (waveformSource === undefined) return undefined;
    const tier = selectWaveformTier(mediaBlocks, 0, waveformSource.durationSeconds);
    if (tier === undefined) return undefined;
    const amplitudes = rasterizeWaveform(tier, 0, waveformSource.durationSeconds, barCount);
    return Array.from(amplitudes, value => Math.max(0.12, Math.min(1, value)));
  }, [mediaBlocks, waveformSource?.durationSeconds]);

  const cached = !useMediaWaveform ? readCachedWaveform(src) : undefined;
  const [fallbackDecodedBars, setFallbackDecodedBars] = useState<number[]>(() => cached ?? fallbackBars());
  const [fallbackDecoding, setFallbackDecoding] = useState(!useMediaWaveform && !cached);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState<number | undefined>(() => initialDuration);
  const [failed, setFailed] = useState(false);

  const stopPlayback = useCallback(() => {
    audioRef.current?.pause();
    setPlaying(false);
  }, []);

  useEffect(() => {
    if (initialDuration !== undefined && Number.isFinite(initialDuration) && initialDuration > 0) {
      setDuration(previous => previous ?? initialDuration);
    }
  }, [initialDuration]);

  useEffect(() => {
    setPlaying(false);
    setTime(0);
    setDuration(initialDuration);
    setFailed(false);
    releaseAudioFocus(stopPlayback);
    if (useMediaWaveform) {
      setFallbackDecoding(false);
      return () => {
        releaseAudioFocus(stopPlayback);
        audioRef.current?.pause();
      };
    }
    const existing = readCachedWaveform(src);
    if (existing) {
      setFallbackDecodedBars(existing);
      setFallbackDecoding(false);
      return () => {
        releaseAudioFocus(stopPlayback);
        audioRef.current?.pause();
      };
    }
    setFallbackDecoding(true);
    const controller = new AbortController();
    void decodeWaveform(src, controller.signal).then(peaks => {
      if (!controller.signal.aborted) { setFallbackDecodedBars(peaks); setFallbackDecoding(false); }
    }).catch(() => {
      if (!controller.signal.aborted) { setFallbackDecodedBars(fallbackBars()); setFallbackDecoding(false); }
    });
    return () => {
      controller.abort();
      releaseAudioFocus(stopPlayback);
      audioRef.current?.pause();
    };
  }, [src, useMediaWaveform, stopPlayback]);

  const bars = useMediaWaveform ? (mediaBars ?? fallbackBars()) : fallbackDecodedBars;
  const decoding = useMediaWaveform ? (mediaBars === undefined && mediaBlocks.length === 0 && !failed) : fallbackDecoding;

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
      <button type="button" className="canvas-audio-play" disabled={failed}
        aria-label={playing ? t("player.pause") : t("player.play")}
        onPointerDown={event => event.stopPropagation()}
        onClick={event => { event.stopPropagation(); toggle(); }}>
        {playing ? <Pause size={14}/> : <Play size={14}/>}
      </button>
      <div className={`canvas-audio-wave${decoding ? " is-decoding" : ""}${scrub.isScrubbing ? " is-scrubbing" : ""}`}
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
  const posterDuration = usePosterDuration(posterSrc, undefined, onDuration);
  const [duration, setDuration] = useState<number | undefined>(() => posterDuration ?? readCachedDuration(src));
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
      <video ref={videoRef} className="graph-candidate-preview" src={src} poster={posterSrc} title={title}
        muted loop preload="auto" playsInline
        onLoadedMetadata={event => {
          const video = event.currentTarget;
          if (Number.isFinite(video.duration) && video.duration > 0) {
            writeCachedDuration(src, video.duration);
            writeCachedDuration(posterSrc, video.duration);
            setDuration(video.duration);
            onDuration?.(video.duration);
          }
          if (video.videoWidth > 0 && video.videoHeight > 0) onAspect?.(video.videoWidth / video.videoHeight);
        }}
        onTimeUpdate={event => setTime(event.currentTarget.currentTime)}/>
    ) : (
      <img className="graph-candidate-preview" src={posterSrc} alt={title} draggable={false} decoding="async"
        onLoad={event => {
          const img = event.currentTarget;
          if (img.naturalWidth > 0 && img.naturalHeight > 0) onAspect?.(img.naturalWidth / img.naturalHeight);
        }}/>
    )}
    {hovered && effectiveDuration !== undefined && <span className="canvas-video-hover-progress" aria-hidden="true">
      <span style={{ width: `${progress}%` }}/>
    </span>}
  </>;
}

const RATES = [0.5, 1, 1.5, 2] as const;
const DEFAULT_FRAME_STEP = 1 / 30;

type VideoFrameCallbackMetadataLike = {
  readonly mediaTime: number;
  readonly presentedFrames: number;
};

type VideoWithFrameCallback = HTMLVideoElement & {
  requestVideoFrameCallback?: (callback: (now: number, metadata: VideoFrameCallbackMetadataLike) => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

/**
 * Full custom Lightbox video player whose frame fits the video's true aspect ratio
 * (so portrait 9:16 videos get a tall snug portrait player instead of a landscape box).
 */
export function LightboxVideo({ src, title, fallbackAspect = 16 / 9, fps, onMeta }: {
  src: string; title: string; fallbackAspect?: number; fps?: number | undefined;
  onMeta?: ((meta: MediaMeta) => void) | undefined;
}) {
  const t = useCanvasT();
  const stageRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const idleTimer = useRef(0);
  const measuredFrameStepRef = useRef<number | undefined>(undefined);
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
    measuredFrameStepRef.current = undefined;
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

  // Estimate native inter-frame duration via requestVideoFrameCallback when fps is not explicitly provided.
  useEffect(() => {
    if (fps !== undefined && Number.isFinite(fps) && fps > 0) {
      measuredFrameStepRef.current = 1 / fps;
      return;
    }
    const video = videoRef.current as VideoWithFrameCallback | null;
    if (!video || typeof video.requestVideoFrameCallback !== "function") return;
    let cancelled = false;
    let handle = 0;
    let lastMediaTime: number | undefined;
    let lastPresentedFrames: number | undefined;
    const onFrame = (_now: number, meta: VideoFrameCallbackMetadataLike) => {
      if (cancelled) return;
      if (lastMediaTime !== undefined && lastPresentedFrames !== undefined) {
        const dFrames = meta.presentedFrames - lastPresentedFrames;
        const dTime = meta.mediaTime - lastMediaTime;
        if (dFrames > 0 && dTime > 0) {
          const step = dTime / dFrames;
          if (step >= 1 / 240 && step <= 1 / 5) {
            const prev = measuredFrameStepRef.current;
            measuredFrameStepRef.current = prev === undefined ? step : Math.min(prev, step);
          }
        }
      }
      lastMediaTime = meta.mediaTime;
      lastPresentedFrames = meta.presentedFrames;
      if (typeof video.requestVideoFrameCallback === "function") {
        handle = video.requestVideoFrameCallback(onFrame);
      }
    };
    handle = video.requestVideoFrameCallback(onFrame);
    return () => {
      cancelled = true;
      if (handle && typeof video.cancelVideoFrameCallback === "function") {
        video.cancelVideoFrameCallback(handle);
      }
    };
  }, [src, fps]);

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
    const frameStep = measuredFrameStepRef.current ?? (fps && fps > 0 ? 1 / fps : DEFAULT_FRAME_STEP);
    const next = Math.max(0, Math.min(duration, video.currentTime + delta * frameStep));
    video.currentTime = next;
    setTime(next);
    scheduleHide(false);
  }, [duration, fps, playing, stopPlayback, scheduleHide]);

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
