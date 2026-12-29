import type { PictureFrameRate, PictureFrameSpan } from "@hypit/picture-program";
import type { PictureVideoExecutionTimings } from "@hypit/picture-program/video";
import type { DeliveryExecutionPlan } from "./execution-plan.js";

/**
 * Pure execution timing aggregation, FFmpeg rawvideo stdin argument builder,
 * and full-GPU fallback plan helper extracted from `render.ts`.
 */

export function mergeDecoderMode(
  a: PictureVideoExecutionTimings["decoderMode"],
  b: PictureVideoExecutionTimings["decoderMode"],
): PictureVideoExecutionTimings["decoderMode"] {
  if (a === undefined || a === "none") return b;
  if (b === undefined || b === "none") return a;
  return a === b ? a : "mixed";
}

export function mergeExecutionTimings(
  chunks: readonly { readonly frames: number; readonly timings?: PictureVideoExecutionTimings }[],
  extras: {
    readonly cachedSegmentFrames?: number;
    readonly passthroughFrames?: number;
  },
): PictureVideoExecutionTimings {
  let totalFrames = 0;
  let decodeWeighted = 0;
  let renderWeighted = 0;
  let encodeWeighted = 0;
  let staticReuseFrames = 0;
  let decoderResets = 0;
  let hasResets = false;
  let decoderMode: PictureVideoExecutionTimings["decoderMode"];
  let peakSurfaces = 0;
  let hasPeak = false;
  let leafRasterizations = 0;
  let hasLeafRast = false;
  let float16Surfaces = 0;
  let hasFloat16 = false;
  let canvasInputCpuReadbacks = 0;
  let hasCanvasInputReadbacks = false;
  let peakWebGlCanvasContexts = 0;
  let hasPeakWebGl = false;
  let activeFramebuffers = 0;
  let hasActiveFramebuffers = false;
  let gpuLedgerPeakBytes = 0;
  let hasGpuLedgerPeakBytes = false;
  let temporalShutterFastDraws = 0;
  let hasTemporalFastDraws = false;
  let temporalShutterBypassed = 0;
  let hasTemporalBypassed = false;
  let temporalInvariantHits = 0;
  let hasTemporalInvariantHits = false;
  let space3dFastDraws = 0;
  let hasSpace3dFastDraws = false;
  let space3dBspDraws = 0;
  let hasSpace3dBspDraws = false;
  let fusedColorTransferPasses = 0;
  let hasFusedColorTransferPasses = false;
  let fusedClearPasses = 0;
  let hasFusedClearPasses = false;
  let directSurfaceHandoffs = 0;
  let hasDirectSurfaceHandoffs = false;
  let builtinEvaluatorCalls = 0;
  let hasBuiltinEvaluatorCalls = false;

  for (const { frames, timings } of chunks) {
    if (timings === undefined || frames <= 0) continue;
    totalFrames += frames;
    decodeWeighted += timings.decodeMs * frames;
    renderWeighted += timings.renderMs * frames;
    encodeWeighted += timings.encodeMs * frames;
    staticReuseFrames += timings.staticReuseFrames;
    if (timings.decoderResets !== undefined) {
      decoderResets += timings.decoderResets;
      hasResets = true;
    }
    decoderMode = mergeDecoderMode(decoderMode, timings.decoderMode);
    if (timings.peakSurfaces !== undefined) {
      peakSurfaces = Math.max(peakSurfaces, timings.peakSurfaces);
      hasPeak = true;
    }
    if (timings.leafRasterizations !== undefined) {
      leafRasterizations += timings.leafRasterizations;
      hasLeafRast = true;
    }
    if (timings.float16Surfaces !== undefined) {
      float16Surfaces += timings.float16Surfaces;
      hasFloat16 = true;
    }
    if (timings.canvasInputCpuReadbacks !== undefined) {
      canvasInputCpuReadbacks += timings.canvasInputCpuReadbacks;
      hasCanvasInputReadbacks = true;
    }
    if (timings.peakWebGlCanvasContexts !== undefined) {
      peakWebGlCanvasContexts = Math.max(peakWebGlCanvasContexts, timings.peakWebGlCanvasContexts);
      hasPeakWebGl = true;
    }
    if (timings.activeFramebuffers !== undefined) {
      activeFramebuffers = Math.max(activeFramebuffers, timings.activeFramebuffers);
      hasActiveFramebuffers = true;
    }
    if (timings.gpuLedgerPeakBytes !== undefined) {
      gpuLedgerPeakBytes = Math.max(gpuLedgerPeakBytes, timings.gpuLedgerPeakBytes);
      hasGpuLedgerPeakBytes = true;
    }
    if (timings.temporalShutterFastDraws !== undefined) {
      temporalShutterFastDraws += timings.temporalShutterFastDraws;
      hasTemporalFastDraws = true;
    }
    if (timings.temporalShutterBypassed !== undefined) {
      temporalShutterBypassed += timings.temporalShutterBypassed;
      hasTemporalBypassed = true;
    }
    if (timings.temporalInvariantHits !== undefined) {
      temporalInvariantHits += timings.temporalInvariantHits;
      hasTemporalInvariantHits = true;
    }
    if (timings.space3dFastDraws !== undefined) {
      space3dFastDraws += timings.space3dFastDraws;
      hasSpace3dFastDraws = true;
    }
    if (timings.space3dBspDraws !== undefined) {
      space3dBspDraws += timings.space3dBspDraws;
      hasSpace3dBspDraws = true;
    }
    if (timings.fusedColorTransferPasses !== undefined) {
      fusedColorTransferPasses += timings.fusedColorTransferPasses;
      hasFusedColorTransferPasses = true;
    }
    if (timings.fusedClearPasses !== undefined) {
      fusedClearPasses += timings.fusedClearPasses;
      hasFusedClearPasses = true;
    }
    if (timings.directSurfaceHandoffs !== undefined) {
      directSurfaceHandoffs += timings.directSurfaceHandoffs;
      hasDirectSurfaceHandoffs = true;
    }
    if (timings.builtinEvaluatorCalls !== undefined) {
      builtinEvaluatorCalls += timings.builtinEvaluatorCalls;
      hasBuiltinEvaluatorCalls = true;
    }
  }
  const denom = Math.max(1, totalFrames);
  return {
    decodeMs: Number((decodeWeighted / denom).toFixed(2)),
    renderMs: Number((renderWeighted / denom).toFixed(2)),
    encodeMs: Number((encodeWeighted / denom).toFixed(2)),
    staticReuseFrames,
    ...(hasResets ? { decoderResets } : {}),
    ...(decoderMode === undefined ? {} : { decoderMode }),
    ...(hasPeak ? { peakSurfaces } : {}),
    ...(hasLeafRast ? { leafRasterizations } : {}),
    ...(hasFloat16 ? { float16Surfaces } : {}),
    ...(hasCanvasInputReadbacks ? { canvasInputCpuReadbacks } : {}),
    ...(hasPeakWebGl ? { peakWebGlCanvasContexts } : {}),
    ...(hasActiveFramebuffers ? { activeFramebuffers } : {}),
    ...(hasGpuLedgerPeakBytes ? { gpuLedgerPeakBytes } : {}),
    ...(hasTemporalFastDraws ? { temporalShutterFastDraws } : {}),
    ...(hasTemporalBypassed ? { temporalShutterBypassed } : {}),
    ...(hasTemporalInvariantHits ? { temporalInvariantHits } : {}),
    ...(hasSpace3dFastDraws ? { space3dFastDraws } : {}),
    ...(hasSpace3dBspDraws ? { space3dBspDraws } : {}),
    ...(hasFusedColorTransferPasses ? { fusedColorTransferPasses } : {}),
    ...(hasFusedClearPasses ? { fusedClearPasses } : {}),
    ...(hasDirectSurfaceHandoffs ? { directSurfaceHandoffs } : {}),
    ...(hasBuiltinEvaluatorCalls ? { builtinEvaluatorCalls } : {}),
    ...(extras.cachedSegmentFrames !== undefined && extras.cachedSegmentFrames > 0
      ? { cachedSegmentFrames: extras.cachedSegmentFrames } : {}),
    ...(extras.passthroughFrames !== undefined && extras.passthroughFrames > 0
      ? { passthroughFrames: extras.passthroughFrames } : {}),
  };
}

export function buildRawRgbaFfmpegArgs(input: {
  readonly inputArgs: readonly string[];
  readonly outputArgs: readonly string[];
  readonly packBitDepth: 8 | 16;
  readonly width: number;
  readonly height: number;
  readonly frameRate: PictureFrameRate;
  readonly frameCount: number;
  readonly destination: string;
}): readonly string[] {
  return [
    "-hide_banner", "-loglevel", "error", "-y",
    ...input.inputArgs,
    "-f", "rawvideo",
    "-pixel_format", input.packBitDepth === 16 ? "rgba64le" : "rgba",
    "-video_size", `${input.width}x${input.height}`,
    "-framerate", `${input.frameRate.numerator}/${input.frameRate.denominator}`,
    "-i", "pipe:0",
    "-frames:v", String(input.frameCount),
    "-an",
    ...input.outputArgs,
    input.destination,
  ];
}

export function buildFullGpuPlan(range: PictureFrameSpan): DeliveryExecutionPlan {
  const frames = Math.max(0, range.endFrameExclusive - range.startFrame);
  if (frames === 0) return { range, segments: [], cachedFrames: 0, passthroughFrames: 0, gpuFrames: 0 };
  return {
    range,
    segments: [{
      kind: "gpu-render",
      startFrame: range.startFrame,
      endFrameExclusive: range.endFrameExclusive,
    }],
    cachedFrames: 0,
    passthroughFrames: 0,
    gpuFrames: frames,
  };
}
