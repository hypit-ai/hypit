import { waveformPreviewResolution } from "@hypit/media";
import type { NleStudioTimelinePreview } from "@hypit/nle/session/protocol";
import type { ExactTemporalValue, TemporalMap, TemporalRate } from "@hypit/temporal/algebra";
import { createTransparencyPattern } from "../shared/preview-theme.js";
import { rasterizeWaveform, selectWaveformTier } from "../shared/waveform.js";
import { drawFilmstrip, planFilmstrip } from "./filmstrip-sampling.js";
import { mediaSeconds, readCachedPreviewBlocks, type PreviewDemandSpec } from "../shared/source-preview.js";
import type { TimelinePreviewTrim } from "@hypit/nle/timeline";
import type { TimelineCanvasTheme } from "./timeline-theme.js";
import { buildWaveformSelection, paintRefinement, refineWaveform, type WaveformPaint } from "./waveform-sampling.js";
import { computeWaveformSpans, createClipPictureSampler, previewSourceForAudio,
  previewSourceForPicture } from "./timeline-preview-sampling.js";

const stampSize = 24;
const waveformTileWidthPx = 512;
const maxCachedWaveformTiles = 96;
const waveformClockKeys = new WeakMap<TemporalMap, string>();

function exactTimeKey(value: ExactTemporalValue): string {
  return `${value.ticks}@${value.timeBase.numerator}/${value.timeBase.denominator}`;
}

function waveformClockSignature(clock: TemporalMap): string {
  const cached = waveformClockKeys.get(clock);
  if (cached !== undefined) return cached;
  const parts: string[] = [];
  for (const stage of clock.stages) {
    parts.push(`s:${exactTimeKey(stage.target.duration)}`);
    if (stage.posterize !== undefined) {
      parts.push(`p:${stage.posterize.numerator}/${stage.posterize.denominator}`);
    }
    for (const piece of stage.pieces) {
      parts.push(
        `${exactTimeKey(piece.target.start)}-${exactTimeKey(piece.target.end)}:${exactTimeKey(piece.sourceAtStart)}`,
      );
      if ("rate" in piece) {
        parts.push(`a:${piece.rate.numerator}/${piece.rate.denominator}`);
        if (piece.wrap !== undefined) {
          parts.push(`w:${exactTimeKey(piece.wrap.start)}-${exactTimeKey(piece.wrap.end)}`);
        }
      } else {
        parts.push(
          `c:${exactTimeKey(piece.sourceControl1)},${exactTimeKey(piece.sourceControl2)},${exactTimeKey(piece.sourceAtEnd)}`,
        );
      }
    }
  }
  const key = parts.join(";");
  waveformClockKeys.set(clock, key);
  return key;
}

/** Bounded LRU cache of pre-rasterized 512px clip-local waveform canvases for steady-zoom scroll/scrubbing. */
export class WaveformTileCache {
  readonly #tiles = new Map<string, HTMLCanvasElement>();
  #themeKey = "";

  syncTheme(audioWaveColor: string, dpr: number): void {
    const key = `${audioWaveColor}|${dpr}`;
    if (this.#themeKey !== key) {
      this.#themeKey = key;
      this.#tiles.clear();
    }
  }

  get(key: string): HTMLCanvasElement | undefined {
    const cached = this.#tiles.get(key);
    if (cached !== undefined) {
      this.#tiles.delete(key);
      this.#tiles.set(key, cached);
    }
    return cached;
  }

  set(key: string, canvas: HTMLCanvasElement): void {
    if (this.#tiles.size >= maxCachedWaveformTiles) {
      const oldest = this.#tiles.keys().next().value;
      if (oldest !== undefined) this.#tiles.delete(oldest);
    }
    this.#tiles.set(key, canvas);
  }

  clear(): void {
    this.#tiles.clear();
    this.#themeKey = "";
  }
}

export function drawStampPreview(
  ctx: CanvasRenderingContext2D,
  theme: TimelineCanvasTheme,
  cx: number,
  cy: number,
  ch: number,
  projectId: string,
  previewSource: NleStudioTimelinePreview,
  generation: number,
  demands: PreviewDemandSpec[],
): void {
  const picture = previewSource.picture;
  if (picture === undefined) return;
  const sx = cx + 3;
  const sy = cy + (ch - stampSize) / 2;

  ctx.save();
  ctx.beginPath();
  ctx.roundRect(sx, sy, stampSize, stampSize, 2);
  ctx.fillStyle = theme.stampBg;
  ctx.fill();
  ctx.clip();

  const source = previewSourceForPicture(projectId, picture, generation);
  const range = "range" in picture ? picture.range : undefined;
  const plan = planFilmstrip(false, stampSize - 4, stampSize - 4, () => range ? mediaSeconds(range.start) : 0);
  demands.push({ source, selection: plan.coarse, priority: "picture" });
  ctx.translate(sx + 2, sy + 2);
  drawFilmstrip(ctx, plan, readCachedPreviewBlocks(source, plan.coarse), [], stampSize - 4, 1, null, true);
  ctx.restore();
}

export type WaveformFrame = {
  samples: Map<string, WaveformPaint>;
  now: number;
  requestFrame: () => void;
};

export function drawCardPreview(
  ctx: CanvasRenderingContext2D,
  theme: TimelineCanvasTheme,
  spanPx: number,
  cx: number,
  cy: number,
  ch: number,
  env: {
    readonly projectId: string;
    readonly canvasWidthCss: number;
    readonly dpr: number;
    readonly canvas: HTMLCanvasElement;
    readonly pixelsPerSecond: number;
    readonly editRate: TemporalRate;
    readonly generation: number;
    readonly previewSource: NleStudioTimelinePreview;
    readonly waveform?: { frame: WaveformFrame; item: string } | undefined;
    readonly waveformTiles?: WaveformTileCache | undefined;
    readonly steadyZoom?: boolean | undefined;
    readonly edits: readonly TimelinePreviewTrim[] | undefined;
    readonly demands: PreviewDemandSpec[];
  },
): void {
  const preview = env.previewSource;
  const { picture, audio } = preview;
  const steadyZoom = env.steadyZoom !== false;

  // Visible horizontal range in clip-local coordinates (aligned to tile grid for stable sampling)
  const aspect = picture?.displayAspectRatio ?? (picture && "target" in picture
    ? readCachedPreviewBlocks(previewSourceForPicture(env.projectId, picture, env.generation), { preset: "filmstrip", positions: [] })
      .find(block => block.displayAspectRatio !== undefined)?.displayAspectRatio
    : undefined);
  const tileRatio = Math.min(2, Math.max(1 / 2, aspect ?? 1));
  const cellWidth = picture === undefined ? 64 : ch * tileRatio;
  if (cellWidth <= 0) return;

  // Compute visible sub-span inside [0, spanPx]
  const visibleLeftLocal = Math.max(0, -cx);
  const visibleRightLocal = Math.min(spanPx, env.canvasWidthCss - cx);
  const fromPx = Math.max(0, Math.floor(visibleLeftLocal / cellWidth) * cellWidth);
  const untilPx = Math.min(spanPx, Math.ceil(visibleRightLocal / cellWidth) * cellWidth);
  if (untilPx <= fromPx) return;

  const sampler = createClipPictureSampler(preview, env.edits, env.editRate, env.pixelsPerSecond, fromPx);
  const spanWidth = untilPx - fromPx;

  if (picture !== undefined) {
    const source = previewSourceForPicture(env.projectId, picture, env.generation);
    const plan = planFilmstrip(sampler.timed, spanWidth, cellWidth, sampler.sourceSecondsAt);
    env.demands.push({ source, selection: plan.coarse, priority: "picture" });
    if (plan.fine) env.demands.push({ source, selection: plan.fine, priority: "detail" });
    const coarse = readCachedPreviewBlocks(source, plan.coarse);
    const fine = readCachedPreviewBlocks(source, plan.fine);
    ctx.save();
    ctx.translate(cx + fromPx, cy);
    drawFilmstrip(ctx, plan, coarse, fine, ch, env.dpr, createTransparencyPattern(ctx, env.canvas, 1, 1), false, steadyZoom ? "high" : "low");
    ctx.restore();
    return;
  }

  // Audio waveform
  if (audio !== undefined && sampler.clock !== undefined) {
    const duration = mediaSeconds(audio.duration);
    const audioSource = previewSourceForAudio(env.projectId, audio, env.generation);
    const waveHeight = ch * 0.82;
    const baseline = cy + ch;
    const tileCache = env.waveformTiles;
    const useTileCache = steadyZoom && tileCache !== undefined && typeof document !== "undefined";
    const clockKey = useTileCache ? waveformClockSignature(sampler.clock) : "";
    if (tileCache !== undefined) tileCache.syncTheme(theme.audioWave, env.dpr);

    const renderSpan = (span: ReturnType<typeof computeWaveformSpans>[number]) => {
      const drawLeft = Math.max(cx + span.leftPx, 0);
      const drawRight = Math.min(cx + span.leftPx + span.widthPx, env.canvasWidthCss);
      if (drawRight <= drawLeft) return;
      const columns = steadyZoom
        ? Math.max(1, Math.min(1024, Math.ceil(span.widthPx * env.dpr)))
        : Math.max(1, Math.min(512, Math.ceil(span.widthPx / 2)));
      const secondsPerPixel = Math.abs(span.toSeconds - span.fromSeconds) / Math.max(1, columns);
      if (!(secondsPerPixel > 0)) return;

      const samplesPerPeak = waveformPreviewResolution(secondsPerPixel / 2);
      const fineSel = buildWaveformSelection(duration, span.fromSeconds, span.toSeconds, samplesPerPeak);
      const coarseRes = waveformPreviewResolution(secondsPerPixel * 2);
      const coarseSel = fineSel !== undefined && fineSel.blocks.length > 1 && coarseRes > samplesPerPeak
        ? buildWaveformSelection(duration, span.fromSeconds, span.toSeconds, coarseRes)
        : undefined;

      if (coarseSel !== undefined) env.demands.push({ source: audioSource, selection: coarseSel, priority: "waveform" });
      if (fineSel !== undefined) env.demands.push({ source: audioSource, selection: fineSel, priority: coarseSel === undefined ? "waveform" : "detail" });

      const blocks = readCachedPreviewBlocks(audioSource, fineSel);
      const tier = selectWaveformTier(blocks, span.fromSeconds, span.toSeconds);
      if (tier === undefined) return;

      const tileKey = useTileCache
        ? `${env.waveform?.item ?? ""}|${env.generation}|${clockKey}|${span.leftPx}|${span.widthPx.toFixed(1)}|${ch}|${env.pixelsPerSecond.toFixed(4)}|${span.fromSeconds.toFixed(4)}|${span.toSeconds.toFixed(4)}|${tier.resolution}|${blocks.length}`
        : "";
      if (useTileCache) {
        const cached = tileCache.get(tileKey);
        if (cached !== undefined) {
          ctx.drawImage(cached, cx + span.leftPx, cy, span.widthPx, ch);
          return;
        }
      }

      const amplitudes = rasterizeWaveform(tier, span.fromSeconds, span.toSeconds, columns, span.sourceAt);
      const frame = env.waveform?.frame;
      const sampleKey = env.waveform ? `${env.waveform.item}/${clockKey}/${span.leftPx}` : "";
      const wave = refineWaveform(frame?.samples.get(sampleKey), tier.resolution, amplitudes, frame?.now ?? 0);
      frame?.samples.set(sampleKey, wave);
      const isRefining = frame !== undefined && wave.transition !== undefined;

      if (useTileCache && !isRefining) {
        const tileW = Math.max(1, Math.ceil(span.widthPx * env.dpr));
        const tileH = Math.max(1, Math.ceil(ch * env.dpr));
        const tileCanvas = document.createElement("canvas");
        tileCanvas.width = tileW;
        tileCanvas.height = tileH;
        const tctx = tileCanvas.getContext("2d");
        if (tctx !== null) {
          tctx.setTransform(env.dpr, 0, 0, env.dpr, 0, 0);
          tctx.translate(0, ch);
          tctx.scale(span.widthPx / columns, waveHeight);
          tctx.fillStyle = theme.audioWave;
          paintRefinement(tctx, wave, false, frame?.now ?? 0);
          tileCache.set(tileKey, tileCanvas);
          ctx.drawImage(tileCanvas, cx + span.leftPx, cy, span.widthPx, ch);
          return;
        }
      }

      ctx.save();
      ctx.translate(cx + span.leftPx, baseline);
      ctx.scale(span.widthPx / columns, waveHeight);
      ctx.fillStyle = theme.audioWave;
      if (paintRefinement(ctx, wave, false, frame?.now ?? 0)) frame?.requestFrame();
      ctx.restore();
    };

    if (useTileCache) {
      // Partition visible audio range into fixed 512px clip-local tiles so horizontal/vertical scroll,
      // scrubbing, and playback reuse cached offscreen waveform tiles with 0 lineTo & 0 re-sampling.
      const firstTile = Math.floor(visibleLeftLocal / waveformTileWidthPx);
      const lastTile = Math.ceil(visibleRightLocal / waveformTileWidthPx) - 1;
      for (let t = firstTile; t <= lastTile; t += 1) {
        const tFrom = Math.max(0, t * waveformTileWidthPx);
        const tUntil = Math.min(spanPx, (t + 1) * waveformTileWidthPx);
        if (tUntil <= tFrom) continue;
        const spans = computeWaveformSpans(sampler.clock, duration, env.pixelsPerSecond, tFrom, tUntil);
        for (const span of spans) renderSpan(span);
      }
    } else {
      const spans = computeWaveformSpans(sampler.clock, duration, env.pixelsPerSecond, fromPx, untilPx);
      for (const span of spans) renderSpan(span);
    }
  }
}
