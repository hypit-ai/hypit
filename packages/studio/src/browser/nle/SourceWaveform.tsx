import { waveformPreviewResolution } from "@hypit/media";
import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { prefersReducedMotion, readWaveformColor, usePreviewThemeRevision } from "../shared/preview-theme.js";
import { useSourcePreview, type PreviewSource } from "../shared/source-preview.js";
import { rasterizeWaveform, selectWaveformTier } from "../shared/waveform.js";
import { buildWaveformSelection, paintRefinement, refineWaveform, type WaveformPaint } from "./waveform-sampling.js";

export const SourceWaveform = memo(function SourceWaveform({ source, duration, active = true, centered = false, placeholder }: {
  readonly source: PreviewSource;
  readonly duration: number;
  readonly active?: boolean;
  readonly centered?: boolean;
  readonly placeholder?: ReactNode;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const paint = useRef<{ identity: string; wave: WaveformPaint }>(undefined);
  const [measured, setMeasured] = useState({ columns: 0, rows: 0 });
  const themeRev = usePreviewThemeRevision();
  const [painted, setPainted] = useState<string>();
  const identity = source.target === undefined ? JSON.stringify([source.media, source.version ?? source.generation, source.audioStream ?? null])
    : JSON.stringify(source.target);
  useLayoutEffect(() => {
    const element = canvas.current;
    if (element === null) return;
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      const ratio = window.devicePixelRatio || 1;
      const columns = Math.ceil(width * ratio);
      const rows = Math.ceil(height * ratio);
      setMeasured(old => old.columns === columns && old.rows === rows ? old : { columns, rows });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const { columns, rows } = measured;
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
    if (element.width !== columns) element.width = columns;
    if (element.height !== rows) element.height = rows;
    context.fillStyle = readWaveformColor(element);
    const baseline = centered ? rows / 2 : rows;
    let pending = 0;
    const draw = (at: number) => {
      context.clearRect(0, 0, columns, rows);
      context.save();
      context.translate(0, baseline);
      context.scale(1, baseline);
      const refining = paintRefinement(context, wave, centered, at);
      context.restore();
      if (refining) pending = requestAnimationFrame(draw);
      else delete wave.transition;
    };
    draw(now);
    setPainted(identity);
    return () => cancelAnimationFrame(pending);
  }, [active, centered, columns, duration, identity, rows, themeRev, tier]);
  const ready = painted === identity;
  return <><canvas ref={canvas} className="media-waveform" style={{ visibility: ready ? "visible" : "hidden" }} aria-hidden="true"/>
    {!ready && placeholder}</>;
});
