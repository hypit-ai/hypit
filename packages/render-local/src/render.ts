import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeCanonicalVideoTiming,
  computeContactSheetGeometry,
  isFatalGpuRenderError,
  programTemporalMode,
  type PictureFrameSpan,
  type PictureFrameRequest,
  type PictureRasterRequest,
  type PictureOutputColorimetry,
  type RenderedVisual,
} from "@hypit/picture-program";
import {
  videoDeliveryFormatSpec,
  type PictureStillFrameMetadata,
  type PictureVideoContactSheetSpec,
  type PictureVideoEncoder,
  type PictureVideoExecutionTimings,
  type PictureVideoFormat,
} from "@hypit/picture-program/video";
import { CaptureConcurrency, captureBatches, pictureWorkerPlan } from "./concurrency.js";
import {
  concatMediaSegmentsLosslessly,
  extractPassthroughMp4Segment,
  planDeliveryExecution,
  type DeliveryExecutionPlan,
} from "./execution-plan.js";
import {
  buildLocalH264EncoderArgs,
  buildLocalVideoFormatEncoderArgs,
  probeLocalFfmpegEncoderAvailable,
  probeLocalHevcEncoder,
  probeLocalVideoEncoder,
  type GpuRendererInfo,
} from "./hardware.js";
import { terminateLocalChildGracefully } from "./process-tree.js";
import { servePictureProgram } from "./server.js";
import { stagePictureProgram } from "./stage.js";
import {
  NoRenderClientError,
  RemoteRawRgbaDisallowedError,
  resolveRawRgbaPictureBackend,
  type PictureFrameCaptureWorker,
  type PictureVisualExecutionTelemetry,
  type LocalPictureRenderOptions,
  type PictureWorkerBackend,
  type StagedPictureProgram,
} from "./types.js";
import { encodeWebCodecsH264Chunk, remuxAnnexBToMp4 } from "./webcodecs-chunk.js";

export { remuxAnnexBToMp4 } from "./webcodecs-chunk.js";

export async function openStaged(
  program: PictureRasterRequest["program"],
  selection: readonly { startFrame: number; endFrameExclusive: number }[],
  options: LocalPictureRenderOptions,
) {
  const directory = await mkdtemp(join(tmpdir(), "hypit-picture-render-"));
  const controller = new AbortController();
  const signal = options.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, options.signal]);
  let server: Awaited<ReturnType<typeof servePictureProgram>> | undefined;
  const close = async () => {
    controller.abort();
    try {
      await server?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  try {
    const files = await stagePictureProgram(
      program,
      directory,
      selection,
      "reference",
      undefined,
      {
        ffmpegPath: options.ffmpegPath ?? "ffmpeg",
        ...(options.ffprobePath === undefined ? {} : { ffprobePath: options.ffprobePath }),
        ...(options.remuxCacheRoot === undefined ? {} : { cacheDir: options.remuxCacheRoot }),
        signal,
      },
    );
    signal.throwIfAborted();

    server = await servePictureProgram(directory, {
      getState: () => files.state,
      ...(files.referencedArtifacts === undefined ? {} : { referencedArtifacts: files.referencedArtifacts }),
      ...(options.stageRegistry === undefined ? {} : { stageRegistry: options.stageRegistry }),
    });
    signal.throwIfAborted();
    return {
      ...files,
      url: server.url,
      registerExportStream: server.registerExportStream,
      registerStillStream: server.registerStillStream,
      close,
      diagnostic: (error: unknown) => error,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function staged<T>(
  program: PictureRasterRequest["program"],
  selection: readonly { startFrame: number; endFrameExclusive: number }[],
  options: LocalPictureRenderOptions,
  run: (staged: StagedPictureProgram) => Promise<T>,
): Promise<T> {
  const files = await openStaged(program, selection, options);
  try {
    return await run(files);
  } catch (error) {
    throw files.diagnostic(error);
  } finally {
    await files.close();
  }
}

export type VisualExportChunkResult = {
  readonly rendered: RenderedVisual;
  readonly detail: PictureVisualExecutionTelemetry;
  readonly colorimetry?: PictureOutputColorimetry;
};

function mediaTypeForFormat(format: PictureVideoFormat): string {
  return videoDeliveryFormatSpec(format).mediaType;
}

function extensionForFormat(format: PictureVideoFormat): string {
  return videoDeliveryFormatSpec(format).extension;
}

function colorimetrySignature(value: PictureOutputColorimetry | undefined): string {
  if (value === undefined) return "default";
  return `${value.primaries}:${value.transfer}:${value.matrix}:${value.range}`;
}

function isWebCodecsOnlyError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "WebCodecsUnavailableError") return true;
  return /^(?:WebCodecs|All WebCodecs)\b/u.test(error.message);
}

function mergeDecoderMode(
  a: PictureVideoExecutionTimings["decoderMode"],
  b: PictureVideoExecutionTimings["decoderMode"],
): PictureVideoExecutionTimings["decoderMode"] {
  if (a === undefined || a === "none") return b;
  if (b === undefined || b === "none") return a;
  return a === b ? a : "mixed";
}

function mergeExecutionTimings(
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

/**
 * Stage 4 Sink A (`encoded-h264`): zero-copy WebCodecs H.264 Annex-B export chunk runner.
 */
async function runEncodedH264ExportChunk(input: {
  readonly worker: PictureFrameCaptureWorker;
  readonly request: PictureRasterRequest;
  readonly staged: StagedPictureProgram;
  readonly destination: string;
  readonly rawH264Destination?: string;
  readonly options: LocalPictureRenderOptions;
  readonly faststart?: boolean;
  readonly muxAudio?: boolean;
  readonly signal: AbortSignal;
}): Promise<VisualExportChunkResult> {
  const range = input.request.range ?? { startFrame: 0, endFrameExclusive: input.request.program.frameCount };
  const frameCount = range.endFrameExclusive - range.startFrame;
  const { width, height } = input.request.program.canvas;
  const fps = input.request.program.frameRate.numerator / input.request.program.frameRate.denominator;
  const gopFrames = Math.max(1, Math.round(fps * 2));
  const keepRawH264 = input.rawH264Destination !== undefined;

  try {
    const encoded = await encodeWebCodecsH264Chunk({
      worker: input.worker,
      staged: input.staged,
      startFrame: range.startFrame,
      endFrameExclusive: range.endFrameExclusive,
      width,
      height,
      frameRate: input.request.program.frameRate,
      quality: input.request.quality,
      gopFrames,
      destination: input.destination,
      ...(input.rawH264Destination === undefined ? {} : { h264Path: input.rawH264Destination, keepRawH264: true }),
      ...(input.options.ffmpegPath === undefined ? {} : { ffmpegPath: input.options.ffmpegPath }),
      ...(input.faststart === undefined ? {} : { faststart: input.faststart }),
      ...(input.muxAudio && input.options.audioPathPromise !== undefined
        ? { audioPathPromise: input.options.audioPathPromise }
        : {}),
      ...(input.options.onAudioMuxed === undefined ? {} : { onAudioMuxed: input.options.onAudioMuxed }),
      ...(input.options.onProgress === undefined ? {} : { onProgress: input.options.onProgress }),
      signal: input.signal,
    });
    const { summary } = encoded;

    const gpuInfo = input.worker.gpuInfo;
    const timings = summary.timings;
    const detail: PictureVisualExecutionTelemetry = {
      capture: "webcodecs",
      encoder: "webcodecs",
      ...(summary.codec === undefined ? {} : { codec: summary.codec }),
      hardwareEncoder: summary.hardwareEncoder,
      ...(summary.latencyMode === undefined ? {} : { latencyMode: summary.latencyMode }),
      ...(summary.colorimetry === undefined ? {} : { colorimetry: summary.colorimetry }),
      ...(timings === undefined ? {} : { timings }),
      ...(summary.encoderFallback === undefined ? {} : { fallbackReason: summary.encoderFallback }),
      ...(gpuInfo === undefined ? {} : {
        gpuRenderer: gpuInfo.renderer,
        hardwareGpu: gpuInfo.hardwareAccelerated,
      }),
    };
    const outPath = encoded.outputPath;
    const information = await stat(outPath);
    return {
      rendered: {
        resource: { address: outPath, mediaType: keepRawH264 ? "video/h264" : "video/mp4", size: information.size },
        frameRate: structuredClone(input.request.program.frameRate),
        frameCount,
        width,
        height,
      },
      detail,
      ...(summary.colorimetry === undefined ? {} : { colorimetry: summary.colorimetry }),
    };
  } catch (error) {
    if (input.signal.aborted && !(error instanceof Error && error.message.includes("DevTools connection closed"))) {
      input.signal.throwIfAborted();
    }
    throw error;
  }
}

/**
 * Stage 4 Sink B (`raw-rgba`): GPU straight-alpha pack pass -> double-buffered WebGPU staging readback ->
 * streaming raw RGBA frames (with zero-body static repeats) piped directly into FFmpeg `rawvideo`.
 * Shared identically by ProRes 4444, VP9 Alpha, HEVC, GIF/WebP, and FFmpeg H.264 fallback.
 */
export async function runRawRgbaExportChunk(input: {
  readonly worker: PictureFrameCaptureWorker;
  readonly request: PictureRasterRequest;
  readonly staged: StagedPictureProgram;
  readonly destination: string;
  readonly format: PictureVideoFormat;
  readonly encoder: PictureVideoEncoder;
  readonly hardwareEncoder: boolean;
  readonly options: LocalPictureRenderOptions;
  readonly faststart?: boolean;
  readonly gopFrames?: number;
  readonly threads?: number;
  readonly videoTrackTimescale?: number;
  readonly fallbackReason?: string;
  readonly signal: AbortSignal;
}): Promise<VisualExportChunkResult> {
  const range = input.request.range ?? { startFrame: 0, endFrameExclusive: input.request.program.frameCount };
  const frameCount = range.endFrameExclusive - range.startFrame;
  if (frameCount <= 0) throw new Error("Raw RGBA export frame range is empty.");
  const { width, height, background } = input.request.program.canvas;
  const fps = input.request.program.frameRate.numerator / input.request.program.frameRate.denominator;
  const packBitDepth: 8 | 16 = videoDeliveryFormatSpec(input.format).rawPackBitDepth;
  const frameBytes = width * height * (packBitDepth === 16 ? 8 : 4);

  const nonMp4Args = input.format === "mp4"
    ? undefined
    : buildLocalVideoFormatEncoderArgs({
        format: input.format,
        alpha: input.request.picture.alpha,
        quality: input.request.quality,
        width,
        height,
        fps,
        encoder: input.encoder,
        ...(input.options.loop === undefined ? {} : { loop: input.options.loop }),
        ...(input.faststart === undefined ? {} : { faststart: input.faststart }),
        ...(input.threads === undefined ? {} : { threads: input.threads }),
        ...(input.videoTrackTimescale === undefined ? {} : { videoTrackTimescale: input.videoTrackTimescale }),
      });
  const encoderArgs = nonMp4Args ?? buildLocalH264EncoderArgs({
    encoder: input.encoder,
    quality: input.request.quality,
    width,
    height,
    fps,
    frameRate: input.request.program.frameRate,
    ...(input.gopFrames === undefined ? {} : { gopFrames: input.gopFrames }),
    ...(input.faststart === undefined ? {} : { faststart: input.faststart }),
    ...(input.threads === undefined ? {} : { threads: input.threads }),
    ...(input.videoTrackTimescale === undefined ? {} : { videoTrackTimescale: input.videoTrackTimescale }),
  });
  const mediaType = nonMp4Args?.mediaType ?? "video/mp4";
  const resolvedEncoder = nonMp4Args?.encoder ?? input.encoder;

  const ffmpeg = spawn(input.options.ffmpegPath ?? "ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    ...encoderArgs.inputArgs,
    "-f", "rawvideo",
    "-pixel_format", packBitDepth === 16 ? "rgba64le" : "rgba",
    "-video_size", `${width}x${height}`,
    "-framerate", `${input.request.program.frameRate.numerator}/${input.request.program.frameRate.denominator}`,
    "-i", "pipe:0",
    "-frames:v", String(frameCount),
    "-an",
    ...encoderArgs.outputArgs,
    ...(frameCount === 1 && (input.format === "png" || input.format === "jpg") ? ["-update", "1"] : []),
    input.destination,
  ], { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });

  let diagnostic = "";
  ffmpeg.stderr.on("data", (chunk: Buffer) => { diagnostic += chunk.toString("utf8"); });
  const encoderExit = once(ffmpeg, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  const abortFfmpeg = () => {
    void terminateLocalChildGracefully(ffmpeg);
  };
  input.signal.addEventListener("abort", abortFfmpeg, { once: true });

  const token = randomUUID();
  const stream = input.staged.registerExportStream(
    token,
    { kind: "pipe", writable: ffmpeg.stdin, frameBytes },
    input.options.onProgress,
  );

  try {
    const summary = await input.worker.exportVisualRange({
      sink: "raw-rgba",
      startFrame: range.startFrame,
      endFrameExclusive: range.endFrameExclusive,
      width,
      height,
      frameRate: input.request.program.frameRate,
      alpha: input.request.picture.alpha,
      bitDepth: packBitDepth,
      background,
      uploadChunkUrl: stream.uploadChunkUrl,
      progressUrl: stream.progressUrl,
    }, input.signal);
    await stream.close();
    const [code] = await encoderExit;
    input.signal.throwIfAborted();
    if (code !== 0) {
      throw new Error(`Picture visual encoding (${resolvedEncoder}) failed (${code ?? "signal"}): ${diagnostic.trim()}`);
    }

    const gpuInfo: GpuRendererInfo | undefined = input.worker.gpuInfo;
    const timings = summary.timings;
    const detail: PictureVisualExecutionTelemetry = {
      capture: "frame-buffer",
      encoder: resolvedEncoder,
      ...(nonMp4Args === undefined ? {} : { codec: nonMp4Args.codec }),
      hardwareEncoder: input.hardwareEncoder,
      ...(timings === undefined ? {} : { timings }),
      ...(gpuInfo === undefined ? {} : {
        gpuRenderer: gpuInfo.renderer,
        hardwareGpu: gpuInfo.hardwareAccelerated,
      }),
      ...(input.fallbackReason === undefined ? {} : { fallbackReason: input.fallbackReason }),
    };
    const information = await stat(input.destination);
    return {
      rendered: {
        resource: { address: input.destination, mediaType, size: information.size },
        frameRate: structuredClone(input.request.program.frameRate),
        frameCount,
        width,
        height,
      },
      detail,
    };
  } catch (error) {
    stream.abort();
    abortFfmpeg();
    const exited = await encoderExit.catch(() => [null, null] as const);
    await rm(input.destination, { force: true }).catch(() => undefined);
    if (input.signal.aborted) {
      if (!(error instanceof Error && error.message.includes("DevTools connection closed"))) {
        input.signal.throwIfAborted();
      }
      throw error;
    }
    const ffmpegMsg = diagnostic.trim();
    if (ffmpegMsg.length > 0 && exited[0] !== 0) {
      throw new Error(`Picture visual encoding (${resolvedEncoder}) failed (${exited[0] ?? "signal"}): ${ffmpegMsg}`, {
        cause: error,
      });
    }
    throw error;
  } finally {
    input.signal.removeEventListener("abort", abortFfmpeg);
    await terminateLocalChildGracefully(ffmpeg);
  }
}

type DeliverySinkSpec =
  | { readonly kind: "encoded-h264" }
  | {
      readonly kind: "raw-rgba";
      readonly format: PictureVideoFormat;
      readonly encoder: PictureVideoEncoder;
      readonly hardwareEncoder: boolean;
      readonly fallbackReason?: string;
    };

type DeliveryPlanOutcome =
  | { readonly status: "ok"; readonly rendered: RenderedVisual }
  | { readonly status: "homogeneity-mismatch" }
  | { readonly status: "webcodecs-unavailable"; readonly reason: string };

/**
 * Stage 3 Unified Delivery Plan Executor: executes any `DeliveryExecutionPlan`
 * (`passthrough-copy` / `cached-segment` / `gpu-render`) over one persistent warm worker
 * and one orthogonal Stage 4 output sink (`encoded-h264` or `raw-rgba`).
 */
async function executeDeliveryPlan(input: {
  readonly backend?: PictureWorkerBackend;
  readonly request: PictureRasterRequest;
  readonly plan: DeliveryExecutionPlan;
  readonly format: PictureVideoFormat;
  readonly sink: DeliverySinkSpec;
  readonly destination: string;
  readonly options: LocalPictureRenderOptions;
  readonly signal: AbortSignal;
}): Promise<DeliveryPlanOutcome> {
  const { backend, request, plan, format, sink, destination, options, signal } = input;
  const totalFrames = plan.range.endFrameExclusive - plan.range.startFrame;
  const ffmpegPath = options.ffmpegPath ?? "ffmpeg";

  // Zero-GPU path A: 100% Smart Render stream-copy passthrough (never launches Chromium).
  if (plan.gpuFrames === 0 && plan.passthroughFrames > 0 && plan.cachedFrames === 0) {
    const passthroughSegs = plan.segments.filter(
      (seg): seg is Extract<typeof seg, { readonly kind: "passthrough-copy" }> => seg.kind === "passthrough-copy",
    );
    if (passthroughSegs.length !== plan.segments.length) return { status: "homogeneity-mismatch" };
    const tmpDir = await mkdtemp(join(tmpdir(), "hypit-passthrough-"));
    try {
      if (passthroughSegs.length === 1) {
        const audioPath = options.audioPathPromise === undefined ? undefined : await options.audioPathPromise;
        signal.throwIfAborted();
        await extractPassthroughMp4Segment({
          segment: passthroughSegs[0]!,
          frameRate: request.program.frameRate,
          destination,
          ffmpegPath,
          ...(audioPath === undefined ? {} : { audioPath }),
          faststart: true,
          signal,
        });
        if (audioPath !== undefined) options.onAudioMuxed?.();
      } else {
        const firstTimeBase = passthroughSegs[0]!.timeBaseKey;
        const canDirectConcatAll = firstTimeBase !== undefined
          && passthroughSegs.every(seg =>
            seg.coversFullSource
            && seg.startAtOrigin
            && seg.streamIndex === 0
            && seg.timeBaseKey === firstTimeBase,
          );
        const partPaths = canDirectConcatAll
          ? passthroughSegs.map(seg => seg.sourceAddress)
          : await Promise.all(passthroughSegs.map(async (segment, index) => {
              signal.throwIfAborted();
              const partPath = join(tmpDir, `copy-${index}.mp4`);
              await extractPassthroughMp4Segment({
                segment,
                frameRate: request.program.frameRate,
                destination: partPath,
                ffmpegPath,
                faststart: false,
                signal,
              });
              return partPath;
            }));
        const audioPath = options.audioPathPromise === undefined ? undefined : await options.audioPathPromise;
        signal.throwIfAborted();
        await concatMediaSegmentsLosslessly({
          format: "mp4",
          segmentPaths: partPaths,
          destination,
          ffmpegPath,
          frameRate: request.program.frameRate,
          ...(audioPath === undefined ? {} : { audioPath }),
          signal,
        });
        if (audioPath !== undefined) options.onAudioMuxed?.();
      }
      options.onProgress?.({ completedFrames: totalFrames, totalFrames });
      options.onExecutionDetail?.({
        capture: "stream-copy",
        encoder: "stream-copy",
        codec: "h264",
        hardwareEncoder: false,
        timings: mergeExecutionTimings([], { passthroughFrames: plan.passthroughFrames }),
      });
      const info = await stat(destination);
      return {
        status: "ok",
        rendered: {
          resource: { address: destination, mediaType: "video/mp4", size: info.size },
          frameRate: structuredClone(request.program.frameRate),
          frameCount: totalFrames,
          width: request.program.canvas.width,
          height: request.program.canvas.height,
        },
      };
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // Zero-GPU path B: 100% cached-segment splice (never launches Chromium).
  if (plan.gpuFrames === 0 && plan.cachedFrames > 0) {
    const firstCached = plan.segments.find(
      (seg): seg is Extract<typeof seg, { readonly kind: "cached-segment" }> => seg.kind === "cached-segment",
    );
    if (firstCached === undefined) return { status: "homogeneity-mismatch" };
    const segmentPaths = plan.segments.map(seg => {
      if (seg.kind !== "cached-segment") throw new Error("Unexpected non-cached segment in fully cached plan.");
      return seg.artifact.resource.address;
    });
    const audioPath = options.audioPathPromise === undefined ? undefined : await options.audioPathPromise;
    signal.throwIfAborted();
    await concatMediaSegmentsLosslessly({
      format: "mp4",
      segmentPaths,
      destination,
      ffmpegPath,
      frameRate: request.program.frameRate,
      ...(audioPath === undefined ? {} : { audioPath }),
      signal,
    });
    if (audioPath !== undefined) options.onAudioMuxed?.();
    options.onProgress?.({ completedFrames: totalFrames, totalFrames });
    options.onExecutionDetail?.({
      capture: "webcodecs",
      encoder: "webcodecs",
      ...(plan.expectedCodec === undefined ? {} : { codec: plan.expectedCodec }),
      hardwareEncoder: firstCached.artifact.hardwareEncoder ?? true,
      timings: mergeExecutionTimings([], {
        cachedSegmentFrames: plan.cachedFrames,
      }),
    });
    const info = await stat(destination);
    return {
      status: "ok",
      rendered: {
        resource: { address: destination, mediaType: "video/mp4", size: info.size },
        frameRate: structuredClone(request.program.frameRate),
        frameCount: totalFrames,
        width: request.program.canvas.width,
        height: request.program.canvas.height,
      },
    };
  }

  // Unified single-worker GPU execution: render all uncached `gpu-render` spans sequentially
  // on the persistent warm worker (one GPUDevice + one hardware encoder session, zero VRAM multiplication).
  if (backend === undefined) {
    throw new NoRenderClientError();
  }
  type GpuTask = {
    readonly taskId: number;
    readonly segIdx: number;
    readonly span: PictureFrameSpan;
    readonly path: string;
  };
  type GpuTaskOutput = {
    readonly task: GpuTask;
    readonly res: VisualExportChunkResult;
  };

  const gpuSegs: { readonly segIdx: number; readonly span: PictureFrameSpan }[] = [];
  for (let segIdx = 0; segIdx < plan.segments.length; segIdx += 1) {
    const seg = plan.segments[segIdx]!;
    if (seg.kind === "gpu-render") {
      gpuSegs.push({ segIdx, span: { startFrame: seg.startFrame, endFrameExclusive: seg.endFrameExclusive } });
    } else if (seg.kind !== "cached-segment") {
      return { status: "homogeneity-mismatch" };
    }
  }
  if (gpuSegs.length === 0) return { status: "homogeneity-mismatch" };

  const tmpDir = await mkdtemp(join(tmpdir(), "hypit-delivery-"));
  try {
    const chunkExt = sink.kind === "encoded-h264" ? ".h264" : extensionForFormat(format);
    const gpuTasks: GpuTask[] = gpuSegs.map(({ segIdx, span }, taskId) => ({
      taskId,
      segIdx,
      span,
      path: join(tmpDir, `task-${taskId}${chunkExt}`),
    }));
    const directSingleOutput = plan.cachedFrames === 0 && gpuTasks.length === 1;
    const perTaskCompleted = new Array<number>(gpuTasks.length).fill(0);
    const reportProgress = () => {
      const gpuCompleted = perTaskCompleted.reduce((sum, count) => sum + count, 0);
      options.onProgress?.({ completedFrames: Math.min(totalFrames, plan.cachedFrames + gpuCompleted), totalFrames });
    };
    if (plan.cachedFrames > 0) reportProgress();

    const outputs: GpuTaskOutput[] = [];
    const runTasksOnWorker = async (
      worker: PictureFrameCaptureWorker,
      stage: StagedPictureProgram,
    ): Promise<void> => {
      if (worker.gpuInfo !== undefined) options.onGpuObserved?.(worker.gpuInfo);
      for (const task of gpuTasks) {
        signal.throwIfAborted();
        const taskRequest: PictureRasterRequest = { ...request, range: task.span };
        const taskOptions: LocalPictureRenderOptions = {
          ...options,
          onProgress: (p) => {
            perTaskCompleted[task.taskId] = p.completedFrames;
            reportProgress();
          },
        };
        const res = sink.kind === "encoded-h264"
          ? await runEncodedH264ExportChunk({
              worker,
              request: taskRequest,
              staged: stage,
              destination: directSingleOutput ? destination : task.path,
              ...(directSingleOutput ? { muxAudio: true, faststart: true } : { rawH264Destination: task.path }),
              options: taskOptions,
              signal,
            })
          : await runRawRgbaExportChunk({
              worker,
              request: taskRequest,
              staged: stage,
              destination: directSingleOutput ? destination : task.path,
              format: sink.format,
              encoder: sink.encoder,
              hardwareEncoder: sink.hardwareEncoder,
              faststart: directSingleOutput,
              ...(sink.format === "mov-prores4444" || sink.format === "mov-prores422hq" || sink.format === "mp4-hevc"
                ? { videoTrackTimescale: computeCanonicalVideoTiming(request.program.frameRate).timescale }
                : {}),
              ...(sink.fallbackReason === undefined ? {} : { fallbackReason: sink.fallbackReason }),
              options: taskOptions,
              signal,
            });
        perTaskCompleted[task.taskId] = task.span.endFrameExclusive - task.span.startFrame;
        reportProgress();
        outputs.push({ task, res });
      }
    };

    const gpuSelections: readonly PictureFrameSpan[] = gpuSegs.map(item => item.span);
    const canUseWarmWorker = options.warmWorker !== undefined
      && (backend === options.warmWorker.backend || backend.id === options.warmWorker.backend.id);
    let webcodecsUnavailableReason: string | undefined;
    if (canUseWarmWorker) {
      await options.warmWorker!.run(request.program, signal, async ({ worker, stage }) => {
        try {
          await runTasksOnWorker(worker, stage);
        } catch (error) {
          if (sink.kind === "encoded-h264" && !signal.aborted && isWebCodecsOnlyError(error)) {
            // Preserve the healthy warm Chromium/WebGPU tab for immediate raw-rgba fallback.
            webcodecsUnavailableReason = error instanceof Error ? error.message : String(error);
            return;
          }
          throw error;
        }
      });
    } else {
      await staged(request.program, gpuSelections, options, async (files) => {
        const primaryWorker = await backend.createWorker({ ...request, range: plan.range }, files, { ...options, signal });
        try {
          await runTasksOnWorker(primaryWorker, files);
        } catch (error) {
          if (sink.kind === "encoded-h264" && !signal.aborted && isWebCodecsOnlyError(error)) {
            webcodecsUnavailableReason = error instanceof Error ? error.message : String(error);
            return;
          }
          throw error;
        } finally {
          await primaryWorker.close().catch(() => undefined);
        }
      });
    }
    if (webcodecsUnavailableReason !== undefined) {
      return { status: "webcodecs-unavailable", reason: webcodecsUnavailableReason };
    }
    if (outputs.length !== gpuTasks.length) {
      return { status: "homogeneity-mismatch" };
    }

    // Fast path: single contiguous GPU export wrote straight to destination (zero concat pass).
    if (directSingleOutput) {
      const only = outputs[0]!.res;
      options.onExecutionDetail?.(only.detail);
      return { status: "ok", rendered: only.rendered };
    }

    // Partial cache hit or multi-gap packaging.
    const outputBySeg = new Map<number, GpuTaskOutput>();
    for (const out of outputs) outputBySeg.set(out.task.segIdx, out);
    const firstOut = outputs[0]!.res;

    if (sink.kind === "encoded-h264") {
      // Enforce strict codec, hardware tier, latency mode, and colorimetry homogeneity before lossless MP4 splice.
      const requiredCodec = plan.expectedCodec ?? firstOut.detail.codec;
      const requiredHardware = firstOut.detail.hardwareEncoder;
      const requiredLatencyMode = firstOut.detail.latencyMode;
      const requiredColor = plan.expectedColorimetry !== undefined
        ? colorimetrySignature(plan.expectedColorimetry)
        : colorimetrySignature(firstOut.colorimetry);
      for (const out of outputs) {
        if (
          (requiredCodec !== undefined && out.res.detail.codec !== requiredCodec)
          || out.res.detail.hardwareEncoder !== requiredHardware
          || (requiredLatencyMode !== undefined && out.res.detail.latencyMode !== requiredLatencyMode)
          || colorimetrySignature(out.res.colorimetry) !== requiredColor
        ) {
          return { status: "homogeneity-mismatch" };
        }
      }

      const gapMp4BySeg = new Map<number, string>();
      await Promise.all(outputs.map(async (out) => {
        signal.throwIfAborted();
        const gapMp4Path = join(tmpDir, `gap-${out.task.segIdx}.mp4`);
        await remuxAnnexBToMp4({
          h264Path: out.task.path,
          destination: gapMp4Path,
          frameRate: request.program.frameRate,
          ...(firstOut.colorimetry === undefined ? {} : { colorimetry: firstOut.colorimetry }),
          ffmpegPath,
          faststart: false,
          signal,
        });
        gapMp4BySeg.set(out.task.segIdx, gapMp4Path);
      }));
      const segmentPaths: string[] = [];
      for (let segIdx = 0; segIdx < plan.segments.length; segIdx += 1) {
        const seg = plan.segments[segIdx]!;
        if (seg.kind === "cached-segment") {
          segmentPaths.push(seg.artifact.resource.address);
        } else {
          const gapPath = gapMp4BySeg.get(segIdx);
          if (gapPath === undefined) return { status: "homogeneity-mismatch" };
          segmentPaths.push(gapPath);
        }
      }
      const audioPath = options.audioPathPromise === undefined ? undefined : await options.audioPathPromise;
      signal.throwIfAborted();
      await concatMediaSegmentsLosslessly({
        format: "mp4",
        segmentPaths,
        destination,
        ffmpegPath,
        frameRate: request.program.frameRate,
        ...(audioPath === undefined ? {} : { audioPath }),
        signal,
      });
      if (audioPath !== undefined) options.onAudioMuxed?.();

      options.onExecutionDetail?.({
        capture: "webcodecs",
        encoder: "webcodecs",
        ...(requiredCodec === undefined ? {} : { codec: requiredCodec }),
        hardwareEncoder: firstOut.detail.hardwareEncoder,
        ...(firstOut.detail.latencyMode === undefined ? {} : { latencyMode: firstOut.detail.latencyMode }),
        ...(firstOut.detail.gpuRenderer === undefined ? {} : { gpuRenderer: firstOut.detail.gpuRenderer }),
        ...(firstOut.detail.hardwareGpu === undefined ? {} : { hardwareGpu: firstOut.detail.hardwareGpu }),
        ...(firstOut.detail.fallbackReason === undefined ? {} : { fallbackReason: firstOut.detail.fallbackReason }),
        timings: mergeExecutionTimings(
          outputs.map(out => ({
            frames: out.task.span.endFrameExclusive - out.task.span.startFrame,
            ...(out.res.detail.timings === undefined ? {} : { timings: out.res.detail.timings }),
          })),
          {
            cachedSegmentFrames: plan.cachedFrames,
          },
        ),
      });
    } else {
      const orderedChunkPaths: string[] = [];
      for (let segIdx = 0; segIdx < plan.segments.length; segIdx += 1) {
        const out = outputBySeg.get(segIdx);
        if (out !== undefined) orderedChunkPaths.push(out.task.path);
      }
      const audioPath = options.audioPathPromise === undefined ? undefined : await options.audioPathPromise;
      signal.throwIfAborted();
      await concatMediaSegmentsLosslessly({
        format,
        segmentPaths: orderedChunkPaths,
        destination,
        ffmpegPath,
        frameRate: request.program.frameRate,
        ...(audioPath === undefined ? {} : { audioPath }),
        signal,
      });
      if (audioPath !== undefined) options.onAudioMuxed?.();
      options.onExecutionDetail?.({
        ...firstOut.detail,
        timings: mergeExecutionTimings(
          outputs.map(out => ({
            frames: out.task.span.endFrameExclusive - out.task.span.startFrame,
            ...(out.res.detail.timings === undefined ? {} : { timings: out.res.detail.timings }),
          })),
          {},
        ),
      });
    }

    const info = await stat(destination);
    return {
      status: "ok",
      rendered: {
        resource: { address: destination, mediaType: mediaTypeForFormat(format), size: info.size },
        frameRate: structuredClone(request.program.frameRate),
        frameCount: totalFrames,
        width: request.program.canvas.width,
        height: request.program.canvas.height,
      },
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function buildFullGpuPlan(_program: PictureRasterRequest["program"], range: PictureFrameSpan): DeliveryExecutionPlan {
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

export type RenderedStillOutput = {
  readonly path: string;
  readonly mediaType: string;
  readonly size: number;
  readonly width: number;
  readonly height: number;
  readonly frame?: number;
  readonly seconds?: number;
  readonly page?: number;
  readonly pages?: number;
  readonly frames?: readonly PictureStillFrameMetadata[];
};

/**
 * In-Worker PNG/JPEG still-image delivery: renders single/multi-frame discrete stills
 * or paginated labeled contact sheets directly inside the Dedicated Web Worker via
 * `OffscreenCanvas.convertToBlob` and writes finished image files over the staged sink.
 */
export async function renderPictureStillDeliveryLocally(input: {
  readonly backend: PictureWorkerBackend;
  readonly request: PictureRasterRequest;
  readonly format: "png" | "jpg";
  readonly tempDir: string;
  readonly stillFrames?: readonly PictureStillFrameMetadata[];
  readonly sheet?: PictureVideoContactSheetSpec;
  readonly options?: LocalPictureRenderOptions;
}): Promise<readonly RenderedStillOutput[]> {
  const exportFrames = input.request.frames;
  const range = input.request.range ?? { startFrame: 0, endFrameExclusive: input.request.program.frameCount };
  const totalFrames = exportFrames !== undefined ? exportFrames.length : range.endFrameExclusive - range.startFrame;
  if (totalFrames <= 0) throw new Error("Still-image delivery frame range is empty.");
  const baseOptions: LocalPictureRenderOptions = { ...input.options };
  const controller = new AbortController();
  const signal = baseOptions.signal === undefined
    ? controller.signal
    : AbortSignal.any([controller.signal, baseOptions.signal]);
  signal.throwIfAborted();

  const effectiveRequest = input.request;
  const { width, height, background } = effectiveRequest.program.canvas;
  const ext = extensionForFormat(input.format);
  const mediaType = mediaTypeForFormat(input.format);
  const formatEncoder: PictureVideoEncoder = input.format === "png" ? "png" : "mjpeg";
  const quality = effectiveRequest.quality === "draft" ? 0.78 : effectiveRequest.quality === "high" ? 0.95 : 0.90;
  const sheet = input.sheet;
  const geometry = sheet === undefined
    ? undefined
    : computeContactSheetGeometry({
        columns: sheet.columns,
        rows: sheet.rows,
        cellWidth: width,
        cellHeight: height,
        labels: sheet.labels !== false,
      });
  const perPage = sheet === undefined ? 1 : sheet.columns * sheet.rows;
  const outputCount = sheet === undefined ? totalFrames : Math.ceil(totalFrames / perPage);
  const outputWidth = geometry?.sheetWidth ?? width;
  const outputHeight = geometry?.sheetHeight ?? height;

  const runOnWorker = async (worker: PictureFrameCaptureWorker, stage: StagedPictureProgram) => {
    if (worker.gpuInfo !== undefined) baseOptions.onGpuObserved?.(worker.gpuInfo);
    const token = randomUUID();
    const stream = stage.registerStillStream(
      token,
      { dir: input.tempDir, ext, singleFile: outputCount === 1 },
      baseOptions.onProgress,
    );
    try {
      const summary = await worker.exportStills({
        format: input.format,
        quality,
        startFrame: range.startFrame,
        endFrameExclusive: range.endFrameExclusive,
        ...(exportFrames === undefined ? {} : { frames: exportFrames }),
        width,
        height,
        alpha: effectiveRequest.picture.alpha,
        ...(background === undefined ? {} : { background }),
        uploadStillUrl: stream.uploadStillUrl,
        progressUrl: stream.progressUrl,
        ...(input.stillFrames === undefined ? {} : { stillFrames: input.stillFrames }),
        ...(sheet === undefined ? {} : { sheet }),
      }, signal);
      await stream.close();
      signal.throwIfAborted();
      if (summary.encodedOutputs !== outputCount) {
        throw new Error(`Still-image Worker produced ${summary.encodedOutputs} of ${outputCount} expected output(s).`);
      }
      const gpuInfo = worker.gpuInfo;
      const timings = summary.timings;
      baseOptions.onExecutionDetail?.({
        capture: "frame-buffer",
        encoder: formatEncoder,
        codec: input.format === "png" ? "png" : "mjpeg",
        hardwareEncoder: false,
        ...(timings === undefined ? {} : { timings }),
        ...(gpuInfo === undefined ? {} : {
          gpuRenderer: gpuInfo.renderer,
          hardwareGpu: gpuInfo.hardwareAccelerated,
        }),
      });
    } catch (error) {
      stream.abort();
      if (signal.aborted) {
        if (!(error instanceof Error && error.message.includes("DevTools connection closed"))) {
          signal.throwIfAborted();
        }
        throw error;
      }
      throw error;
    }
  };

  if (input.backend.clientProfile() === undefined) {
    throw new NoRenderClientError();
  }
  const canUseWarmWorker = baseOptions.warmWorker !== undefined
    && (input.backend === baseOptions.warmWorker.backend || input.backend.id === baseOptions.warmWorker.backend.id);
  if (canUseWarmWorker) {
    await baseOptions.warmWorker!.run(effectiveRequest.program, signal, async ({ worker, stage }) => {
      await runOnWorker(worker, stage);
    });
  } else {
    const stillSelection = exportFrames !== undefined
      ? exportFrames.map(frame => ({ startFrame: frame, endFrameExclusive: frame + 1 }))
      : [range];
    await staged(effectiveRequest.program, stillSelection, baseOptions, async (files) => {
      const worker = await input.backend.createWorker({ ...effectiveRequest, range }, files, { ...baseOptions, signal });
      try {
        await runOnWorker(worker, files);
      } finally {
        await worker.close().catch(() => undefined);
      }
    });
  }

  const outputs: RenderedStillOutput[] = [];
  for (let i = 0; i < outputCount; i += 1) {
    const tempPath = outputCount === 1
      ? join(input.tempDir, `out${ext}`)
      : join(input.tempDir, `out-${String(i + 1).padStart(6, "0")}${ext}`);
    const info = await stat(tempPath);
    if (sheet !== undefined) {
      const startIdx = i * perPage;
      const pageFrames = input.stillFrames?.slice(startIdx, Math.min(totalFrames, startIdx + perPage));
      outputs.push({
        path: tempPath,
        mediaType,
        size: info.size,
        width: outputWidth,
        height: outputHeight,
        page: i + 1,
        pages: outputCount,
        ...(pageFrames === undefined ? {} : { frames: pageFrames }),
      });
    } else {
      const meta = input.stillFrames?.[i];
      outputs.push({
        path: tempPath,
        mediaType,
        size: info.size,
        width: outputWidth,
        height: outputHeight,
        ...(meta === undefined ? {} : { frame: meta.frame, seconds: meta.seconds }),
      });
    }
  }
  return outputs;
}

export async function renderPictureVisualLocally(input: {
  readonly backend?: PictureWorkerBackend;
  readonly request: PictureRasterRequest;
  readonly destination: string;
  readonly options?: LocalPictureRenderOptions;
}): Promise<RenderedVisual> {
  const range = input.request.range ?? { startFrame: 0, endFrameExclusive: input.request.program.frameCount };
  const baseOptions: LocalPictureRenderOptions = { ...input.options };
  const format = baseOptions.format ?? "mp4";
  const alpha = input.request.picture.alpha;
  const controller = new AbortController();
  const signal = baseOptions.signal === undefined
    ? controller.signal
    : AbortSignal.any([controller.signal, baseOptions.signal]);
  const preferWebCodecs = format === "mp4"
    && alpha !== "straight"
    && (baseOptions.videoEncoder === undefined || baseOptions.videoEncoder === "webcodecs");

  // Stage 3a: Single delivery planner across all formats (Smart Render + RenderCache + GPU spans).
  let plan = await planDeliveryExecution({
    program: input.request.program,
    range,
    quality: input.request.quality,
    format,
    alpha,
    allowEncodedReuse: preferWebCodecs,
    ...(baseOptions.smartRender === undefined ? {} : { smartRender: baseOptions.smartRender }),
    ...(baseOptions.segmentStore === undefined ? {} : { segmentStore: baseOptions.segmentStore }),
    ...(baseOptions.cache === undefined ? {} : { cache: baseOptions.cache }),
    ...(baseOptions.indexVideoFrames === undefined ? {} : { indexVideoFrames: baseOptions.indexVideoFrames }),
    ...(baseOptions.ffprobePath === undefined ? {} : { ffprobePath: baseOptions.ffprobePath }),
    signal,
  });

  // Zero-GPU shortcut (100% passthrough or 100% cached-segment): skip Chromium entirely.
  if (plan.gpuFrames === 0 && (plan.passthroughFrames > 0 || plan.cachedFrames > 0)) {
    try {
      const outcome = await executeDeliveryPlan({
        ...(input.backend === undefined ? {} : { backend: input.backend }),
        request: input.request,
        plan,
        format,
        sink: { kind: "encoded-h264" },
        destination: input.destination,
        options: baseOptions,
        signal,
      });
      if (outcome.status === "ok") return outcome.rendered;
    } catch (error) {
      if (signal.aborted) throw error;
      await rm(input.destination, { force: true }).catch(() => undefined);
    }
    plan = buildFullGpuPlan(input.request.program, range);
  }

  if (input.backend === undefined || input.backend.clientProfile() === undefined) {
    throw new NoRenderClientError();
  }
  const backend = input.backend;

  // Stage 3b + 3c: Unified execution over `encoded-h264` (opaque MP4) with clean `raw-rgba` fallback.
  let webcodecsFallbackReason: string | undefined;
  if (preferWebCodecs) {
    try {
      const outcome = await executeDeliveryPlan({
        backend,
        request: input.request,
        plan,
        format,
        sink: { kind: "encoded-h264" },
        destination: input.destination,
        options: baseOptions,
        signal,
      });
      if (outcome.status === "ok") return outcome.rendered;
      if (outcome.status === "homogeneity-mismatch" && plan.cachedFrames > 0) {
        await rm(input.destination, { force: true }).catch(() => undefined);
        const fullGpu = buildFullGpuPlan(input.request.program, range);
        const retry = await executeDeliveryPlan({
          backend,
          request: input.request,
          plan: fullGpu,
          format,
          sink: { kind: "encoded-h264" },
          destination: input.destination,
          options: baseOptions,
          signal,
        });
        if (retry.status === "ok") return retry.rendered;
        if (retry.status === "webcodecs-unavailable") webcodecsFallbackReason = retry.reason;
      } else if (outcome.status === "webcodecs-unavailable") {
        webcodecsFallbackReason = outcome.reason;
      }
    } catch (error) {
      if (signal.aborted || isFatalGpuRenderError(error)) throw error;
      await rm(input.destination, { force: true }).catch(() => undefined);
      webcodecsFallbackReason = error instanceof Error ? error.message : String(error);
    }
  }

  // Stage 4 Sink B (`raw-rgba`): all non-H.264 formats (HEVC, ProRes 422 HQ / 4444, VP9, GIF, WebP, PNG, JPG) + H.264 fallback.
  // Route strictly through the capability-resolved loopback backend so local Studio hosts with a connected
  // browser render worker still support local HEVC/ProRes/VP9/alpha exports, while remote-only hosts cleanly reject raw-rgba.
  const rawRgbaBackend = resolveRawRgbaPictureBackend(backend);
  if (
    rawRgbaBackend === undefined
    || (rawRgbaBackend !== backend && !(await rawRgbaBackend.observeAvailability()).available)
  ) {
    const detail = format === "mp4" && webcodecsFallbackReason !== undefined
      ? `REMOTE_RAW_RGBA_DISALLOWED: Remote browser WebCodecs H.264 encoding failed (${webcodecsFallbackReason}); raw-rgba fallback over network is disabled.`
      : `REMOTE_RAW_RGBA_DISALLOWED: Delivery format "${format}"${alpha === "straight" ? " (straight alpha)" : ""} requires uncompressed raw-rgba streaming, which is disabled on remote render clients. Use opaque "mp4", "png", "jpg", contact sheets, pure audio, or Smart Render passthrough.`;
    throw new RemoteRawRgbaDisallowedError(detail);
  }
  const rawRequest = input.request;
  const rawPlan = plan.cachedFrames > 0
    ? buildFullGpuPlan(rawRequest.program, range)
    : plan;
  const ffmpegPath = baseOptions.ffmpegPath ?? "ffmpeg";
  if (format !== "mp4") {
    if (format === "mp4-hevc") {
      const probedHevc = await probeLocalHevcEncoder(ffmpegPath);
      if (probedHevc === undefined) {
        throw new Error('HEVC ("mp4-hevc") delivery requires a host FFmpeg with hardware HEVC or libx265 encoder support.');
      }
      try {
        const outcome = await executeDeliveryPlan({
          backend: rawRgbaBackend,
          request: rawRequest,
          plan: rawPlan,
          format,
          sink: {
            kind: "raw-rgba",
            format,
            encoder: probedHevc.encoder,
            hardwareEncoder: probedHevc.hardware,
          },
          destination: input.destination,
          options: baseOptions,
          signal,
        });
        if (outcome.status === "ok") return outcome.rendered;
        throw new Error(`Delivery plan failed for ${format}.`);
      } catch (error) {
        if (!probedHevc.hardware || signal.aborted || isFatalGpuRenderError(error)) throw error;
        const hasSoftwareHevc = await probeLocalFfmpegEncoderAvailable(ffmpegPath, "libx265");
        if (!hasSoftwareHevc) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        await rm(input.destination, { force: true }).catch(() => undefined);
        const retry = await executeDeliveryPlan({
          backend: rawRgbaBackend,
          request: rawRequest,
          plan: rawPlan,
          format,
          sink: {
            kind: "raw-rgba",
            format,
            encoder: "libx265",
            hardwareEncoder: false,
            fallbackReason: `${probedHevc.encoder} failed, fell back to libx265: ${reason}`,
          },
          destination: input.destination,
          options: baseOptions,
          signal,
        });
        if (retry.status === "ok") return retry.rendered;
        throw new Error(`Delivery plan failed for ${format} (libx265 fallback).`);
      }
    }
    if (format === "webp" && !(await probeLocalFfmpegEncoderAvailable(ffmpegPath, "libwebp_anim"))) {
      throw new Error('Animated WebP ("webp") delivery requires a host FFmpeg compiled with the "libwebp_anim" encoder.');
    }
    const formatEncoder: PictureVideoEncoder = format === "mov-prores4444" || format === "mov-prores422hq"
      ? "prores_ks"
      : format === "webm-vp9"
        ? "libvpx-vp9"
        : format === "gif"
          ? "gif"
          : format === "webp"
            ? "libwebp_anim"
            : format === "png"
              ? "png"
              : "mjpeg";
    const outcome = await executeDeliveryPlan({
      backend: rawRgbaBackend,
      request: rawRequest,
      plan: rawPlan,
      format,
      sink: {
        kind: "raw-rgba",
        format,
        encoder: formatEncoder,
        hardwareEncoder: false,
      },
      destination: input.destination,
      options: baseOptions,
      signal,
    });
    if (outcome.status === "ok") return outcome.rendered;
    throw new Error(`Delivery plan failed for ${format}.`);
  }

  const probed = baseOptions.videoEncoder !== undefined && baseOptions.videoEncoder !== "webcodecs"
    ? { encoder: baseOptions.videoEncoder, hardware: baseOptions.videoEncoder !== "libx264" }
    : await probeLocalVideoEncoder(ffmpegPath);
  try {
    const outcome = await executeDeliveryPlan({
      backend: rawRgbaBackend,
      request: rawRequest,
      plan: rawPlan,
      format: "mp4",
      sink: {
        kind: "raw-rgba",
        format: "mp4",
        encoder: probed.encoder,
        hardwareEncoder: probed.hardware,
        ...(webcodecsFallbackReason === undefined ? {} : { fallbackReason: webcodecsFallbackReason }),
      },
      destination: input.destination,
      options: baseOptions,
      signal,
    });
    if (outcome.status === "ok") return outcome.rendered;
    throw new Error(`FFmpeg raw-rgba delivery failed for ${probed.encoder}.`);
  } catch (error) {
    if (!probed.hardware || signal.aborted || isFatalGpuRenderError(error)) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    await rm(input.destination, { force: true }).catch(() => undefined);
    const combinedReason = [webcodecsFallbackReason, `${probed.encoder} failed, fell back to libx264: ${reason}`]
      .filter(Boolean).join(" | ");
    const retry = await executeDeliveryPlan({
      backend: rawRgbaBackend,
      request: rawRequest,
      plan: rawPlan,
      format: "mp4",
      sink: {
        kind: "raw-rgba",
        format: "mp4",
        encoder: "libx264",
        hardwareEncoder: false,
        fallbackReason: combinedReason,
      },
      destination: input.destination,
      options: baseOptions,
      signal,
    });
    if (retry.status === "ok") return retry.rendered;
    throw error;
  }
}

export async function capturePictureFrameLocally(input: {
  readonly backend: PictureWorkerBackend;
  readonly request: PictureFrameRequest;
  readonly options?: LocalPictureRenderOptions;
}): Promise<Uint8Array> {
  if (input.request.frames.length !== 1) throw new Error("Picture capture requires one frame.");
  const [frame] = await capturePictureFramesLocally(input);
  return frame!;
}

export async function capturePictureFramesLocally(input: {
  readonly backend: PictureWorkerBackend;
  readonly request: PictureFrameRequest;
  readonly options?: LocalPictureRenderOptions;
}): Promise<readonly Uint8Array[]> {
  const { backend, request, options = {} } = input;
  if (request.frames.length === 0 || request.frames.some(frame => !Number.isSafeInteger(frame)
    || frame < 0 || frame >= request.program.frameCount)) {
    throw new Error("Picture capture requires frames inside the Programme.");
  }
  options.signal?.throwIfAborted();
  if (backend.clientProfile() === undefined) throw new NoRenderClientError();
  const selection = request.frames.map(frame => ({ startFrame: frame, endFrameExclusive: frame + 1 }));
  return await staged(request.program, selection, options, async (files) => {
    options.signal?.throwIfAborted();
    const worker = await backend.createWorker(request, files, options);
    try {
      const bytes: Uint8Array[] = [];
      for (const frame of request.frames) {
        options.signal?.throwIfAborted();
        bytes.push(await worker.capture(frame, request.picture.alpha === "straight"));
      }
      options.signal?.throwIfAborted();
      return bytes;
    } finally {
      await worker.close();
    }
  });
}

/** Keep a prepared Picture render worker open for repeated, serialized frame reads. */
export async function openPictureFrameCaptureLocally(input: {
  readonly backend: PictureWorkerBackend;
  readonly request: Pick<PictureRasterRequest, "program" | "picture">;
  readonly options?: LocalPictureRenderOptions;
}) {
  const { backend, request, options = {} } = input;
  if (backend.clientProfile() === undefined) throw new NoRenderClientError();
  const lifetime = new AbortController();
  const signal = options.signal === undefined ? lifetime.signal : AbortSignal.any([options.signal, lifetime.signal]);
  const files = await openStaged(request.program, [{ startFrame: 0, endFrameExclusive: request.program.frameCount }],
    { ...options, signal });
  let worker: Awaited<ReturnType<typeof backend.createWorker>>;
  try {
    worker = await backend.createWorker({ ...request, frames: [] }, files, { ...options, signal });
  } catch (error) {
    await files.close();
    throw files.diagnostic(error);
  }
  let cleanup: Promise<void> | undefined;
  const close = () => cleanup ??= (async () => {
    options.signal?.removeEventListener("abort", abort);
    lifetime.abort();
    try { await worker.close(); }
    finally { await files.close(); }
  })();
  const abort = () => { void close().catch(() => undefined); };
  options.signal?.addEventListener("abort", abort, { once: true });
  if (signal.aborted) { await close(); signal.throwIfAborted(); }

  let queue = Promise.resolve();
  return {
    captureFrames(frames: readonly number[], batchSignal?: AbortSignal): Promise<readonly Uint8Array[]> {
      const requested = [...frames];
      const task = queue.then(async () => {
        signal.throwIfAborted();
        batchSignal?.throwIfAborted();
        if (requested.length === 0 || requested.some(frame => !Number.isSafeInteger(frame)
          || frame < 0 || frame >= request.program.frameCount)) throw new Error("Picture capture requires frames inside the Programme.");
        const callSignal = batchSignal === undefined ? signal : AbortSignal.any([signal, batchSignal]);
        try {
          const images: Uint8Array[] = [];
          for (const frame of requested) {
            callSignal.throwIfAborted();
            images.push(await worker.capture(frame, request.picture.alpha === "straight", callSignal));
          }
          callSignal.throwIfAborted();
          return images;
        } catch (error) {
          throw files.diagnostic(error);
        }
      });
      queue = task.then(() => undefined, () => undefined);
      return task;
    },
    close,
  };
}

export async function renderPictureFramesLocally(input: {
  readonly backend: PictureWorkerBackend;
  readonly request: PictureFrameRequest;
  readonly destination: string;
  readonly options?: LocalPictureRenderOptions;
}): Promise<readonly string[]> {
  if (input.request.frames.length === 0) return [];
  const backend = input.backend;
  const selection = input.request.frames.map((frame) => ({ startFrame: frame, endFrameExclusive: frame + 1 }));
  return await staged(input.request.program, selection, input.options ?? {}, async (files) => {
    await mkdir(input.destination, { recursive: true });
    const paths = new Array<string>(input.request.frames.length);
    const options = input.options ?? {};
    const controller = new AbortController();
    const signal = options.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, options.signal]);
    const fps = input.request.program.frameRate.numerator / input.request.program.frameRate.denominator;
    const requiresSequential = programTemporalMode(input.request.program) === "sequential";
    const plan = pictureWorkerPlan(options, input.request.frames.length, fps);
    const effectiveLimit = requiresSequential ? 1 : plan.limit;
    const effectiveAutomatic = requiresSequential ? false : plan.automatic;
    const concurrency = new CaptureConcurrency(effectiveLimit, effectiveAutomatic);
    const batches = requiresSequential
      ? [{ startFrame: 0, endFrameExclusive: input.request.frames.length }]
      : captureBatches(input.request.frames.length, fps, effectiveLimit);
    let nextBatch = 0;
    let complete = 0;
    let active = 0;
    let initializing = 0;
    let startupMs = 0;
    let failure: { readonly error: unknown } | undefined;
    const tasks: Promise<void>[] = [];
    const launch = (): void => {
      active += 1;
      initializing += 1;
      let stillInitializing = true;
      const task = (async () => {
        const launched = performance.now();
        let worker: Awaited<ReturnType<typeof backend.createWorker>> | undefined;
        try {
          worker = await backend.createWorker(input.request, files, { ...options, signal });
          startupMs = Math.max(startupMs, performance.now() - launched);
          initializing -= 1;
          stillInitializing = false;
          if (initializing === 0) concurrency.settled(performance.now());
          while (true) {
            signal.throwIfAborted();
            if (active > concurrency.target) return;
            const batch = batches[nextBatch++];
            if (batch === undefined) return;
            for (let ordinal = batch.startFrame; ordinal < batch.endFrameExclusive; ordinal += 1) {
              signal.throwIfAborted();
              const frame = input.request.frames[ordinal]!;
              if (!Number.isSafeInteger(frame) || frame < 0 || frame >= input.request.program.frameCount) {
                throw new Error(`Picture frame ${frame} is outside Programme.`);
              }
              const path = join(input.destination, `${String(frame).padStart(8, "0")}.png`);
              await writeFile(path, await worker.capture(frame, input.request.picture.alpha === "straight"));
              paths[ordinal] = path;
              complete += 1;
              options.onProgress?.({ completedFrames: complete, totalFrames: input.request.frames.length });
            }
            concurrency.complete({
              now: performance.now(),
              frames: batch.endFrameExclusive - batch.startFrame,
              remainingFrames: input.request.frames.length - complete,
              startupMs,
              active: initializing === 0 ? active : 0,
            });
            while (!signal.aborted && active < concurrency.target && nextBatch < batches.length) launch();
          }
        } finally {
          if (stillInitializing) {
            initializing -= 1;
            if (initializing === 0) concurrency.settled(performance.now());
          }
          await worker?.close();
        }
      })().catch((error: unknown) => {
        if (failure !== undefined) return;
        failure = { error };
        controller.abort(error);
      }).finally(() => {
        active -= 1;
        if (!signal.aborted && nextBatch < batches.length && active < concurrency.target) launch();
      });
      tasks.push(task);
    };
    while (active < concurrency.target) launch();
    let waited = 0;
    while (waited < tasks.length) {
      const current = tasks.slice(waited);
      waited = tasks.length;
      await Promise.all(current);
    }
    if (failure !== undefined) throw failure.error;
    return paths;
  });
}
