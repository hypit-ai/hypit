import { mediaPreviewSampleRate, waveformPeaksPerBlock, waveformPreviewResolution } from "@hypit/media";
import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { prefersReducedMotion, readWaveformColor, usePreviewThemeRevision } from "./preview-theme.js";
import { useSourcePreview, type PreviewSource } from "./source-preview.js";
import { rasterizeWaveform, selectWaveformTier } from "./waveform.js";

type WaveformTier = NonNullable<ReturnType<typeof selectWaveformTier>>;
type WaveformLayout = { readonly width: number; readonly height: number };
const refinementDuration = 100;
const maxCanvasWidth = 8192;
const backingStep = 512;
const backingShrinkThreshold = 1024;

function bucketCanvasWidth(current: number, needed: number, interacting: boolean): number {
  if (needed <= 0) return 0;
  if (needed >= maxCanvasWidth) return maxCanvasWidth;
  if (current >= needed && current <= maxCanvasWidth) {
    if (interacting || current - needed < backingShrinkThreshold) return current;
  }
  if (needed <= 128) return 128;
  if (needed <= 256) return 256;
  return Math.min(maxCanvasWidth, Math.ceil(needed / backingStep) * backingStep);
}

type WaveformPaint = {
  readonly identity: string;
  readonly tier: WaveformTier;
  readonly transition?: { readonly tier: WaveformTier; readonly startedAt: number };
};

function useWaveformSelection(duration: number, from: number, to: number, samplesPerPeak: number, active: boolean) {
  const blockSamples = samplesPerPeak * waveformPeaksPerBlock;
  const first = Math.max(0, Math.floor(Math.min(from, to) * mediaPreviewSampleRate / blockSamples) - 1);
  const last = Math.min(Math.ceil(Math.round(duration * mediaPreviewSampleRate) / blockSamples),
    Math.ceil(Math.max(from, to) * mediaPreviewSampleRate / blockSamples) + 1);
  return useMemo(() => active && last > first
    ? { preset: "waveform" as const, samplesPerPeak, blocks: Array.from({ length: last - first }, (_, i) => first + i) }
    : undefined, [active, first, last, samplesPerPeak]);
}

export const SourceWaveform = memo(function SourceWaveform({ source, duration, layout, active = true, interacting = false, bucketWidth = false, prioritize = false, centered = false,
  fromSeconds = 0, toSeconds = duration, sourceAt, placeholder }: {
  readonly source: PreviewSource;
  readonly duration: number;
  readonly layout?: WaveformLayout;
  readonly active?: boolean;
  readonly interacting?: boolean;
  readonly bucketWidth?: boolean;
  readonly prioritize?: boolean;
  readonly centered?: boolean;
  readonly fromSeconds?: number;
  readonly toSeconds?: number;
  readonly sourceAt?: (fraction: number) => number;
  readonly placeholder?: ReactNode;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const paint = useRef<WaveformPaint>(undefined);
  const paintedInterval = useRef<readonly [number, number]>(undefined);
  const [measured, setMeasured] = useState({ columns: 0, rows: 0 });
  const themeRev = usePreviewThemeRevision();
  const [painted, setPainted] = useState<string>();
  const identity = source.target === undefined ? JSON.stringify([source.media, source.version ?? source.generation])
    : JSON.stringify(source.target);
  const observeSize = layout === undefined;
  useLayoutEffect(() => {
    const element = canvas.current;
    if (element === null || !observeSize) return;
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      const ratio = window.devicePixelRatio || 1;
      const columns = Math.min(maxCanvasWidth, Math.ceil(width * ratio));
      const rows = Math.ceil(height * ratio);
      setMeasured(old => old.columns === columns && old.rows === rows ? old : { columns, rows });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [observeSize]);

  const ratio = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
  const columns = layout === undefined ? measured.columns : Math.min(maxCanvasWidth, Math.ceil(layout.width * ratio));
  const rows = layout === undefined ? measured.rows : Math.ceil(layout.height * ratio);
  const secondsPerPixel = Math.abs(toSeconds - fromSeconds) / Math.max(1, columns);
  // Sample past display resolution so a refined peak can move by less than a pixel in normal zoom steps.
  const samplesPerPeak = waveformPreviewResolution(secondsPerPixel / 2);
  const selection = useWaveformSelection(duration, fromSeconds, toSeconds, samplesPerPeak, columns > 0 && secondsPerPixel > 0);
  const coarse = waveformPreviewResolution(secondsPerPixel * 2);
  const overview = useWaveformSelection(duration, fromSeconds, toSeconds, coarse,
    prioritize && (selection?.blocks.length ?? 0) > 1 && coarse > samplesPerPeak);
  const allowFetch = !interacting;
  useSourcePreview(source, overview, active, "waveform", allowFetch);
  const blocks = useSourcePreview(source, selection, active, prioritize && overview === undefined ? "waveform" : "detail", allowFetch);
  const tier = useMemo(() => selectWaveformTier(blocks, fromSeconds, toSeconds), [blocks, fromSeconds, toSeconds]);
  const layoutWidth = layout?.width ?? 0;
  const useBucket = !observeSize && (bucketWidth || layoutWidth > 64);

  useLayoutEffect(() => {
    const element = canvas.current;
    const context = element?.getContext("2d");
    if ((!active && tier === undefined) || !element || !context || columns === 0 || rows === 0) return;
    if (tier === undefined) {
      if (paintedInterval.current?.[0] !== fromSeconds || paintedInterval.current?.[1] !== toSeconds) {
        paint.current = undefined;
        setPainted(undefined);
      }
      return;
    }
    const current = paint.current?.identity === identity ? paint.current : undefined;
    const now = performance.now();
    const transition = interacting || current === undefined || prefersReducedMotion()
      ? undefined : current.tier.resolution === tier.resolution ? current.transition : { tier: current.tier, startedAt: now };
    paint.current = { identity, tier, ...(transition === undefined ? {} : { transition }) };
    const amplitudes = rasterizeWaveform(tier, fromSeconds, toSeconds, columns, sourceAt);
    const previous = transition === undefined ? undefined
      : rasterizeWaveform(transition.tier, fromSeconds, toSeconds, columns, sourceAt);
    const allocWidth = useBucket ? bucketCanvasWidth(element.width, columns, interacting) : columns;
    if (element.width !== allocWidth) element.width = allocWidth;
    if (element.height !== rows) element.height = rows;
    if (useBucket && allocWidth !== columns && layoutWidth > 0) {
      const columnScale = columns / layoutWidth;
      const cssWidth = `${allocWidth / columnScale}px`;
      if (element.style.width !== cssWidth) element.style.width = cssWidth;
      if (element.style.right !== "auto") element.style.right = "auto";
      if (element.style.maxWidth !== "none") element.style.maxWidth = "none";
    } else {
      if (element.style.width) element.style.width = "";
      if (element.style.right) element.style.right = "";
      if (element.style.maxWidth) element.style.maxWidth = "";
    }
    context.fillStyle = readWaveformColor(element);
    const baseline = centered ? rows / 2 : rows;
    let pending = 0;
    const draw = (at: number) => {
      const mix = transition === undefined ? 1 : Math.min(1, Math.max(0, (at - transition.startedAt) / refinementDuration));
      context.clearRect(0, 0, allocWidth, rows);
      context.beginPath();
      if (previous === undefined || mix === 1) {
        const firstY = amplitudes[0]! * baseline;
        const lastY = amplitudes[columns - 1]! * baseline;
        context.moveTo(0, baseline - firstY);
        for (let x = 0; x < columns; x += 1) context.lineTo(x + 0.5, baseline - amplitudes[x]! * baseline);
        context.lineTo(columns, baseline - lastY);
        if (centered) {
          context.lineTo(columns, baseline + lastY);
          for (let x = columns - 1; x >= 0; x -= 1) context.lineTo(x + 0.5, baseline + amplitudes[x]! * baseline);
          context.lineTo(0, baseline + firstY);
        } else {
          context.lineTo(columns, baseline);
          context.lineTo(0, baseline);
        }
      } else {
        const invMix = 1 - mix;
        const firstY = (previous[0]! * invMix + amplitudes[0]! * mix) * baseline;
        const lastY = (previous[columns - 1]! * invMix + amplitudes[columns - 1]! * mix) * baseline;
        context.moveTo(0, baseline - firstY);
        for (let x = 0; x < columns; x += 1) {
          context.lineTo(x + 0.5, baseline - (previous[x]! * invMix + amplitudes[x]! * mix) * baseline);
        }
        context.lineTo(columns, baseline - lastY);
        if (centered) {
          context.lineTo(columns, baseline + lastY);
          for (let x = columns - 1; x >= 0; x -= 1) {
            context.lineTo(x + 0.5, baseline + (previous[x]! * invMix + amplitudes[x]! * mix) * baseline);
          }
          context.lineTo(0, baseline + firstY);
        } else {
          context.lineTo(columns, baseline);
          context.lineTo(0, baseline);
        }
      }
      context.closePath();
      context.fill();
      if (mix < 1) pending = requestAnimationFrame(draw);
      else paint.current = { identity, tier };
    };
    draw(now);
    paintedInterval.current = [fromSeconds, toSeconds];
    setPainted(identity);
    return () => cancelAnimationFrame(pending);
  }, [active, centered, columns, fromSeconds, identity, interacting, layoutWidth, rows, sourceAt, themeRev, tier, toSeconds, useBucket]);
  const ready = painted === identity;
  return <><canvas ref={canvas} className="media-waveform" style={{ visibility: ready ? "visible" : "hidden" }} aria-hidden="true"/>
    {!ready && placeholder}</>;
});
