import { waveformPreviewResolution } from "@hypit/media";
import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { attachCanvas2dContextRecovery, useGpuContextRecoveryRevision } from "../shared/gpu-context-recovery.js";
import { prefersReducedMotion, readWaveformColor, usePreviewThemeRevision } from "../shared/preview-theme.js";
import { useSourcePreview, type PreviewSource } from "../shared/source-preview.js";
import { rasterizeWaveform, selectWaveformTier } from "../shared/waveform.js";
import { buildWaveformSelection, paintRefinement, refineWaveform, type WaveformPaint } from "./waveform-sampling.js";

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
