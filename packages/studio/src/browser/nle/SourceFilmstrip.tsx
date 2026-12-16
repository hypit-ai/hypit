import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { attachCanvas2dContextRecovery, useGpuContextRecoveryRevision } from "../shared/gpu-context-recovery.js";
import { createTransparencyPattern, usePreviewThemeRevision } from "../shared/preview-theme.js";
import { drawFilmstrip, planFilmstrip } from "./filmstrip-sampling.js";
import { useSourcePreview, type PreviewSource } from "../shared/source-preview.js";

export const SourceFilmstrip = memo(function SourceFilmstrip({ source, duration, strip, active, placeholder }: {
  readonly source: PreviewSource;
  readonly duration: number;
  readonly strip: boolean;
  readonly active: boolean;
  readonly placeholder: ReactNode;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [presented, setPresented] = useState(false);
  const themeRev = usePreviewThemeRevision();
  const gpuRecoveryRev = useGpuContextRecoveryRevision();
  const [{ width, height }, setMeasured] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = canvas.current!;
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      setMeasured(previous => previous.width === width && previous.height === height ? previous : { width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    const detachRecovery = attachCanvas2dContextRecovery(element);
    return () => {
      detachRecovery();
      observer.disconnect();
    };
  }, [gpuRecoveryRev]);

  const plan = useMemo(() => planFilmstrip(strip && duration > 0, width, strip ? height * .75 : width,
    px => strip && width ? duration * px / width : 0), [duration, height, strip, width]);
  const coarse = useSourcePreview(source, plan.coarse, active, "picture");
  const fine = useSourcePreview(source, plan.fine, active);
  useLayoutEffect(() => {
    const element = canvas.current!;
    if (!width || !height || (!active && !coarse.length && !fine.length)) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.ceil(width * dpr), h = Math.ceil(height * dpr);
    if (element.width !== w) element.width = w;
    if (element.height !== h) element.height = h;
    const ctx = element.getContext("2d")!;
    ctx.setTransform(w / width, 0, 0, h / height, 0, 0);
    ctx.clearRect(0, 0, width, height);
    setPresented(drawFilmstrip(ctx, plan, coarse, fine, height, w / width, createTransparencyPattern(ctx, element, 1, 1), !strip));
  }, [active, coarse, fine, gpuRecoveryRev, height, plan, strip, themeRev, width]);

  return <><canvas key={gpuRecoveryRev} ref={canvas} className="library-filmstrip" aria-hidden="true"/>{!presented && placeholder}</>;
});
