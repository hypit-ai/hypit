import { waveformPreviewResolution } from "@hypit/media";
import type { NleStudioTimelinePreview } from "@hypit/nle/session/protocol";
import type { TemporalRate } from "@hypit/temporal/algebra";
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
    readonly edits: readonly TimelinePreviewTrim[] | undefined;
    readonly demands: PreviewDemandSpec[];
  },
): void {
  const preview = env.previewSource;
  const { picture, audio } = preview;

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
    drawFilmstrip(ctx, plan, coarse, fine, ch, env.dpr, createTransparencyPattern(ctx, env.canvas, 1, 1));
    ctx.restore();
    return;
  }

  // Audio waveform
  if (audio !== undefined && sampler.clock !== undefined) {
    const duration = mediaSeconds(audio.duration);
    const audioSource = previewSourceForAudio(env.projectId, audio, env.generation);
    const spans = computeWaveformSpans(sampler.clock, duration, env.pixelsPerSecond, fromPx, untilPx);
    const waveHeight = ch * 0.82;
    const baseline = cy + ch;

    for (const span of spans) {
      const drawLeft = Math.max(cx + span.leftPx, 0);
      const drawRight = Math.min(cx + span.leftPx + span.widthPx, env.canvasWidthCss);
      if (drawRight <= drawLeft) continue;
      const columns = Math.max(1, Math.ceil(span.widthPx * env.dpr));
      const secondsPerPixel = Math.abs(span.toSeconds - span.fromSeconds) / Math.max(1, columns);
      if (!(secondsPerPixel > 0)) continue;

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
      if (tier === undefined) continue;

      const amplitudes = rasterizeWaveform(tier, span.fromSeconds, span.toSeconds, columns, span.sourceAt);
      ctx.save();
      ctx.translate(cx + span.leftPx, baseline);
      ctx.scale(span.widthPx / columns, waveHeight);
      ctx.fillStyle = theme.audioWave;
      const frame = env.waveform?.frame;
      const key = env.waveform ? env.waveform.item + "/" + span.leftPx : "";
      const wave = refineWaveform(frame?.samples.get(key), tier.resolution, amplitudes, frame?.now ?? 0);
      frame?.samples.set(key, wave);
      if (paintRefinement(ctx, wave, false, frame?.now ?? 0)) frame?.requestFrame();
      ctx.restore();
    }
  }
}
