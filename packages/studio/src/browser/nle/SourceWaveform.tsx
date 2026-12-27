import { waveformPreviewResolution } from "@hypit/media";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { attachCanvas2dContextRecovery, useGpuContextRecoveryRevision } from "../shared/gpu-context-recovery.js";
import { prefersReducedMotion, readWaveformColor, usePreviewThemeRevision } from "../shared/preview-theme.js";
import { useSourcePreview, type PreviewSource } from "../shared/source-preview.js";
import { rasterizeWaveform, selectWaveformTier } from "../shared/waveform.js";
import { buildWaveformSelection, drawWaveform, paintRefinement, refineWaveform, type WaveformPaint } from "./waveform-sampling.js";

function useWaveformCanvasSize(
  canvas: RefObject<HTMLCanvasElement | null>,
  gpuRecoveryRev: number,
): { readonly columns: number; readonly rows: number } {
  const [measured, setMeasured] = useState({ columns: 0, rows: 0 });
  useLayoutEffect(() => {
    const element = canvas.current;
    if (element === null) return;
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      const ratio = window.devicePixelRatio || 1;
      const columns = Math.ceil(width * ratio);
      const rows = Math.ceil(height * ratio);
      setMeasured(old => (old.columns === columns && old.rows === rows ? old : { columns, rows }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    const detachRecovery = attachCanvas2dContextRecovery(element);
    return () => {
      detachRecovery();
      observer.disconnect();
    };
  }, [canvas, gpuRecoveryRev]);
  return measured;
}

function paintWaveformSurface(
  element: HTMLCanvasElement,
  context: CanvasRenderingContext2D,
  columns: number,
  rows: number,
  centered: boolean,
  render: (ctx: CanvasRenderingContext2D) => void,
): void {
  if (element.width !== columns) element.width = columns;
  if (element.height !== rows) element.height = rows;
  const baseline = centered ? rows / 2 : rows;
  context.clearRect(0, 0, columns, rows);
  context.fillStyle = readWaveformColor(element);
  context.save();
  context.translate(0, baseline);
  context.scale(1, baseline);
  render(context);
  context.restore();
}

export const SourceWaveform = memo(function SourceWaveform({ source, duration, active = true, centered = false, placeholder }: {
  readonly source: PreviewSource;
  readonly duration: number;
  readonly active?: boolean;
  readonly centered?: boolean;
  readonly placeholder?: ReactNode;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const paint = useRef<{ identity: string; wave: WaveformPaint }>(undefined);
  const themeRev = usePreviewThemeRevision();
  const gpuRecoveryRev = useGpuContextRecoveryRevision();
  const { columns, rows } = useWaveformCanvasSize(canvas, gpuRecoveryRev);
  const [painted, setPainted] = useState<string>();
  const identity = source.target === undefined ? JSON.stringify([source.media, source.version ?? source.generation, source.audioStream ?? null])
    : JSON.stringify(source.target);

  const selection = useMemo(() => columns && duration > 0
    ? buildWaveformSelection(duration, 0, duration, waveformPreviewResolution(duration / columns / 2)) : undefined,
    [columns, duration]);
  const blocks = useSourcePreview(source, selection, active);
  const tier = useMemo(() => selectWaveformTier(blocks, 0, duration), [blocks, duration]);

  useLayoutEffect(() => {
    const element = canvas.current;
    const context = element?.getContext("2d");
    if ((!active && tier === undefined) || !element || !context || columns === 0 || rows === 0) return;
    if (tier === undefined) {
      paint.current = undefined;
      setPainted(undefined);
      return;
    }
    const current = paint.current?.identity === identity && !prefersReducedMotion() ? paint.current.wave : undefined;
    const now = performance.now();
    const wave = refineWaveform(current, tier.resolution, rasterizeWaveform(tier, 0, duration, columns), now);
    paint.current = { identity, wave };
    let pending = 0;
    const draw = (at: number) => {
      let refining = false;
      paintWaveformSurface(element, context, columns, rows, centered, ctx => {
        refining = paintRefinement(ctx, wave, centered, at);
      });
      if (refining) pending = requestAnimationFrame(draw);
      else delete wave.transition;
    };
    draw(now);
    setPainted(identity);
    return () => cancelAnimationFrame(pending);
  }, [active, centered, columns, duration, gpuRecoveryRev, identity, rows, themeRev, tier]);
  const ready = painted === identity;
  return <><canvas key={gpuRecoveryRev} ref={canvas} className="media-waveform" style={{ visibility: ready ? "visible" : "hidden" }} aria-hidden="true"/>
    {!ready && placeholder}</>;
});

const packWaveformBuckets = 1024;
const packWaveformCacheLimit = 32;
const packWaveformCache = new Map<string, Float32Array>();

function cachePackPeaks(url: string, peaks: Float32Array): void {
  if (packWaveformCache.has(url)) packWaveformCache.delete(url);
  packWaveformCache.set(url, peaks);
  while (packWaveformCache.size > packWaveformCacheLimit) {
    const oldest = packWaveformCache.keys().next().value;
    if (oldest === undefined) break;
    packWaveformCache.delete(oldest);
  }
}

function extractLinearPeaks(buffer: AudioBuffer, bucketCount: number): Float32Array {
  const totalSamples = buffer.length;
  const peaks = new Float32Array(bucketCount);
  if (totalSamples <= 0 || buffer.numberOfChannels <= 0) return peaks;
  const channels: Float32Array[] = [];
  for (let ch = 0; ch < buffer.numberOfChannels; ch += 1) channels.push(buffer.getChannelData(ch));
  for (let b = 0; b < bucketCount; b += 1) {
    const start = Math.floor((b * totalSamples) / bucketCount);
    const end = Math.max(start + 1, Math.floor(((b + 1) * totalSamples) / bucketCount));
    let peak = 0;
    for (let ch = 0; ch < channels.length; ch += 1) {
      const data = channels[ch]!;
      for (let i = start; i < end && i < totalSamples; i += 1) {
        const value = Math.abs(data[i]!);
        if (value > peak) peak = value;
      }
    }
    peaks[b] = Math.min(1, peak);
  }
  return peaks;
}

function resamplePeaks(source: Float32Array, columns: number): Float32Array {
  const out = new Float32Array(columns);
  const n = source.length;
  if (n === 0 || columns === 0) return out;
  for (let x = 0; x < columns; x += 1) {
    const start = Math.floor((x * n) / columns);
    const end = Math.max(start + 1, Math.floor(((x + 1) * n) / columns));
    let peak = 0;
    for (let i = start; i < end && i < n; i += 1) {
      const v = source[i]!;
      if (v > peak) peak = v;
    }
    out[x] = peak;
  }
  return out;
}

/** Client-side linear peak waveform for locally installed Pack audio preview (outside ProjectAssetService). */
export const PackAudioWaveform = memo(function PackAudioWaveform({ url, active = true, centered = false, placeholder }: {
  readonly url: string;
  readonly active?: boolean;
  readonly centered?: boolean;
  readonly placeholder?: ReactNode;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const themeRev = usePreviewThemeRevision();
  const gpuRecoveryRev = useGpuContextRecoveryRevision();
  const { columns, rows } = useWaveformCanvasSize(canvas, gpuRecoveryRev);
  const [loaded, setLoaded] = useState<{ readonly url: string; readonly peaks: Float32Array } | undefined>(() => {
    const cached = packWaveformCache.get(url);
    return cached === undefined ? undefined : { url, peaks: cached };
  });

  useEffect(() => {
    const cached = packWaveformCache.get(url);
    if (cached !== undefined) {
      setLoaded({ url, peaks: cached });
      return;
    }
    if (!active) return;
    const controller = new AbortController();
    let stale = false;
    void (async () => {
      try {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) return;
        const bytes = await response.arrayBuffer();
        if (stale) return;
        const decoder = new OfflineAudioContext(1, 1, 44100);
        const audioBuffer = await decoder.decodeAudioData(bytes);
        if (stale) return;
        const peaks = extractLinearPeaks(audioBuffer, packWaveformBuckets);
        cachePackPeaks(url, peaks);
        setLoaded({ url, peaks });
      } catch {
        // Ignore abort / unsupported decode; placeholder stays visible.
      }
    })();
    return () => {
      stale = true;
      controller.abort();
    };
  }, [active, url]);

  const activePeaks = loaded?.url === url ? loaded.peaks : undefined;

  useLayoutEffect(() => {
    const element = canvas.current;
    const context = element?.getContext("2d");
    if (!element || !context || columns === 0 || rows === 0) return;
    if (activePeaks === undefined) {
      context.clearRect(0, 0, element.width, element.height);
      return;
    }
    const sampled = resamplePeaks(activePeaks, columns);
    paintWaveformSurface(element, context, columns, rows, centered, ctx => {
      drawWaveform(ctx, sampled, centered);
    });
  }, [activePeaks, centered, columns, gpuRecoveryRev, rows, themeRev]);

  const ready = activePeaks !== undefined && columns > 0 && rows > 0;
  return <><canvas key={gpuRecoveryRev} ref={canvas} className="media-waveform" style={{ visibility: ready ? "visible" : "hidden" }} aria-hidden="true"/>
    {!ready && placeholder}</>;
});

/** Static precomputed peak waveform for Shelf audio cards (pixel-identical to SourceWaveform, zero audio decode). */
export const StaticWaveform = memo(function StaticWaveform({ peaks, centered = false, placeholder }: {
  readonly peaks: readonly number[];
  readonly centered?: boolean;
  readonly placeholder?: ReactNode;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const themeRev = usePreviewThemeRevision();
  const gpuRecoveryRev = useGpuContextRecoveryRevision();
  const { columns, rows } = useWaveformCanvasSize(canvas, gpuRecoveryRev);
  const peakBuffer = useMemo(
    () => Float32Array.from(peaks, value => Math.max(0, Math.min(1, value))),
    [peaks],
  );

  useLayoutEffect(() => {
    const element = canvas.current;
    const context = element?.getContext("2d");
    if (!element || !context || columns === 0 || rows === 0) return;
    if (peakBuffer.length === 0) {
      context.clearRect(0, 0, element.width, element.height);
      return;
    }
    const sampled = resamplePeaks(peakBuffer, columns);
    paintWaveformSurface(element, context, columns, rows, centered, ctx => {
      drawWaveform(ctx, sampled, centered);
    });
  }, [centered, columns, gpuRecoveryRev, peakBuffer, rows, themeRev]);

  const ready = peakBuffer.length > 0 && columns > 0 && rows > 0;
  return <><canvas key={gpuRecoveryRev} ref={canvas} className="media-waveform" style={{ visibility: ready ? "visible" : "hidden" }} aria-hidden="true"/>
    {!ready && placeholder}</>;
});
