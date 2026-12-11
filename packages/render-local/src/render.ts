import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_PICTURE_OUTPUT_COLORIMETRY,
  diffHtmlProgramState,
  compileHtmlPictureProgram,
  programTemporalMode,
  substituteCachedSubtrees,
  type CachedSubtreeReplacement,
  type HtmlPictureElement,
  type HtmlVisual,
  type HtmlFrameRequest,
  type HtmlRasterRequest,
  type PictureOutputColorimetry,
  type RenderedVisual,
} from "@hypit/picture-program";
import type { HtmlVideoEncoder, HtmlVideoExecutionTimings, HtmlVideoFormat } from "@hypit/picture-program/video";
import { CaptureConcurrency, captureBatches, htmlWorkerPlan, parallelWebCodecsBudget } from "./concurrency.js";
import {
  concatBinaryFiles,
  concatMp4SegmentsLosslessly,
  extractPassthroughMp4Segment,
  planDeliveryExecution,
  planWorkStealingGopLanes,
  type DeliveryExecutionPlan,
} from "./execution-plan.js";
import {
  buildLocalH264EncoderArgs,
  buildLocalVideoFormatEncoderArgs,
  computeH264TargetBitrate,
  probeLocalVideoEncoder,
  type GpuRendererInfo,
} from "./hardware.js";
import { openLiveStage } from "./live-stage.js";
import { OrderedFrameSink } from "./ordered-frame-sink.js";
import { PreviewSourceCache } from "./preview-sources.js";
import { serveHtmlProgram } from "./server.js";
import { createPreparedSourceFrames } from "./source-frames.js";
import { stageHtmlProgram } from "./stage.js";
import type {
  HtmlCaptureBackend,
  HtmlFrameCaptureWorker,
  HtmlVisualExecutionTelemetry,
  LocalHtmlRenderOptions,
  StagedHtmlProgram,
} from "./types.js";

const execFileAsync = promisify(execFile);

/**
 * Losslessly mux a raw Annex-B H.264 stream from WebCodecs into a faststart MP4 container
 * with exact rational CFR timestamps and VUI tags matching the encoder's observed colorimetry
 * (~20-50ms, zero re-encoding).
 */
export async function remuxAnnexBToMp4(input: {
  readonly h264Path: string;
  readonly audioPath?: string;
  readonly destination: string;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly colorimetry?: PictureOutputColorimetry;
  readonly ffmpegPath: string;
  readonly faststart?: boolean;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const { numerator, denominator } = input.frameRate;
  const colorimetry = input.colorimetry ?? DEFAULT_PICTURE_OUTPUT_COLORIMETRY;
  const primariesTag = "bt709";
  const primariesCode = 1;
  const transferTag = colorimetry.transfer === "srgb" ? "iec61966-2-1" : "bt709";
  const transferCode = colorimetry.transfer === "srgb" ? 13 : 1;
  const matrixTag = colorimetry.matrix === "bt601" ? "smpte170m" : "bt709";
  const matrixCode = colorimetry.matrix === "bt601" ? 6 : 1;
  const rangeTag = colorimetry.range === "full" ? "pc" : "tv";
  const fullRangeFlag = colorimetry.range === "full" ? 1 : 0;
  const faststart = input.faststart ?? true;
  const audioArgs = input.audioPath === undefined
    ? ["-an"]
    : ["-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac"];
  const baseArgs = [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
    "-fflags", "+genpts",
    "-r", `${numerator}/${denominator}`,
    "-i", input.h264Path,
    ...(input.audioPath === undefined ? [] : ["-i", input.audioPath]),
    ...audioArgs,
    "-c:v", "copy",
    "-video_track_timescale", String(numerator),
    "-colorspace", matrixTag,
    "-color_primaries", primariesTag,
    "-color_trc", transferTag,
    "-color_range", rangeTag,
    ...(faststart ? ["-movflags", "+faststart"] : []),
  ];
  const withVui = [
    ...baseArgs,
    "-bsf:v",
    `h264_metadata=colour_primaries=${primariesCode}:transfer_characteristics=${transferCode}:matrix_coefficients=${matrixCode}:video_full_range_flag=${fullRangeFlag},setts=pts=N:dts=N:duration=1:time_base=${denominator}/${numerator}`,
    input.destination,
  ];
  const withoutVui = [
    ...baseArgs,
    "-bsf:v",
    `setts=pts=N:dts=N:duration=1:time_base=${denominator}/${numerator}`,
    input.destination,
  ];
  try {
    await execFileAsync(input.ffmpegPath, withVui, {
      timeout: 120_000,
      windowsHide: true,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  } catch (error) {
    if (input.signal?.aborted) throw error;
    await rm(input.destination, { force: true }).catch(() => undefined);
    await execFileAsync(input.ffmpegPath, withoutVui, {
      timeout: 120_000,
      windowsHide: true,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  }
}

export async function openStaged(
  program: HtmlRasterRequest["program"],
  selection: readonly { startFrame: number; endFrameExclusive: number }[],
  options: LocalHtmlRenderOptions,
  sourceCache?: PreviewSourceCache,
) {
  const directory = await mkdtemp(join(tmpdir(), "hypit-html-render-"));
  const controller = new AbortController();
  const signal = options.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, options.signal]);
  let server: Awaited<ReturnType<typeof serveHtmlProgram>> | undefined;
  let sourceFramesPromise: Promise<Awaited<ReturnType<typeof createPreparedSourceFrames>>> | undefined;
  let preparedSources: Awaited<ReturnType<typeof createPreparedSourceFrames>> | undefined;
  let boundRead: Awaited<ReturnType<PreviewSourceCache["bind"]>> | undefined;
  let sourceFailure: { readonly error: unknown } | undefined;
  const diagnostic = (error: unknown) => sourceFailure === undefined ? error : sourceFailure.error;
  const closeSources = async () => {
    if (sourceFramesPromise !== undefined) {
      const prepared = await sourceFramesPromise.catch(() => undefined);
      await prepared?.close();
    }
  };
  const close = async () => {
    controller.abort();
    try {
      if (server === undefined) await closeSources();
      else await server.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  try {
    const files = await stageHtmlProgram(
      program,
      directory,
      selection,
      "reference",
      true,
      undefined,
      {
        ffmpegPath: options.ffmpegPath ?? "ffmpeg",
        ...(options.remuxCacheRoot === undefined ? {} : { cacheDir: options.remuxCacheRoot }),
        signal,
      },
    );
    signal.throwIfAborted();

    // Tier C source decoding is initialized strictly lazily — Tier A/B MP4/MOV sources decode directly
    // via browser WebCodecs from HTTP Range endpoints with ZERO ffprobe/ffmpeg spawn overhead.
    const readTierC = async (source: string, frame: number, requestSignal?: AbortSignal) => {
      if (boundRead !== undefined) return await boundRead(source, frame, requestSignal);
      if (sourceFramesPromise === undefined) {
        sourceFramesPromise = createPreparedSourceFrames({
          program,
          selection,
          lazy: true,
          format: "rgba",
          artifactPaths: files.artifactPaths,
          directory: join(directory, "decoded"),
          ffmpegPath: options.ffmpegPath ?? "ffmpeg",
          ffprobePath: options.ffprobePath ?? "ffprobe",
          maxBytes: options.maxDecodedSourceBytes ?? 256 * 1024 * 1024,
          ...(files.videoVersions === undefined ? {} : { videoVersions: files.videoVersions }),
          ...(options.indexVideoFrames === undefined ? {} : { indexVideoFrames: options.indexVideoFrames }),
          signal,
        });
        void sourceFramesPromise.catch(error => { sourceFailure = { error }; });
      }
      const prepared = await sourceFramesPromise;
      preparedSources = prepared;
      boundRead = sourceCache === undefined
        ? prepared.read.bind(prepared)
        : await sourceCache.bind(program, prepared.read.bind(prepared));
      return await boundRead(source, frame, requestSignal);
    };

    server = await serveHtmlProgram(
      directory,
      program.videoSources.length === 0 ? undefined : { read: readTierC, close: closeSources },
      files.referencedArtifacts,
    );
    signal.throwIfAborted();
    return {
      ...files,
      url: server.url,
      registerExportStream: server.registerExportStream,
      tierCSpawns: () => preparedSources?.stats().spawns ?? 0,
      close,
      diagnostic,
    };
  } catch (error) {
    await close();
    throw diagnostic(error);
  }
}

async function staged<T>(
  program: HtmlRasterRequest["program"],
  selection: readonly { startFrame: number; endFrameExclusive: number }[],
  options: LocalHtmlRenderOptions,
  run: (staged: StagedHtmlProgram) => Promise<T>,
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

type WebCodecsChunkResult = {
  readonly rendered: RenderedVisual;
  readonly detail: HtmlVisualExecutionTelemetry;
  readonly colorimetry?: PictureOutputColorimetry;
};

function colorimetrySignature(value: PictureOutputColorimetry | undefined): string {
  if (value === undefined) return "default";
  return `${value.primaries}:${value.transfer}:${value.matrix}:${value.range}`;
}

function mergeDecoderMode(
  a: HtmlVideoExecutionTimings["decoderMode"],
  b: HtmlVideoExecutionTimings["decoderMode"],
): HtmlVideoExecutionTimings["decoderMode"] {
  if (a === undefined || a === "none") return b;
  if (b === undefined || b === "none") return a;
  return a === b ? a : "mixed";
}

function mergeExecutionTimings(
  chunks: readonly { readonly frames: number; readonly timings?: HtmlVideoExecutionTimings }[],
  extras: {
    readonly cachedSegmentFrames?: number;
    readonly subtreeCacheHits?: number;
    readonly passthroughFrames?: number;
    readonly parallelWorkers?: number;
  },
): HtmlVideoExecutionTimings {
  let totalFrames = 0;
  let decodeWeighted = 0;
  let renderWeighted = 0;
  let encodeWeighted = 0;
  let tierCFrames = 0;
  let staticReuseFrames = 0;
  let decoderResets = 0;
  let hasResets = false;
  let decoderMode: HtmlVideoExecutionTimings["decoderMode"];
  let peakSurfaces = 0;
  let hasPeak = false;
  let tierCSpawns = 0;
  let htmlLeafRasterizations = 0;
  let hasHtmlRast = false;

  for (const { frames, timings } of chunks) {
    if (timings === undefined || frames <= 0) continue;
    totalFrames += frames;
    decodeWeighted += timings.decodeMs * frames;
    renderWeighted += timings.renderMs * frames;
    encodeWeighted += timings.encodeMs * frames;
    tierCFrames += timings.tierCFrames;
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
    if (timings.tierCSpawns !== undefined) tierCSpawns += timings.tierCSpawns;
    if (timings.htmlLeafRasterizations !== undefined) {
      htmlLeafRasterizations += timings.htmlLeafRasterizations;
      hasHtmlRast = true;
    }
  }
  const denom = Math.max(1, totalFrames);
  return {
    decodeMs: Number((decodeWeighted / denom).toFixed(2)),
    renderMs: Number((renderWeighted / denom).toFixed(2)),
    encodeMs: Number((encodeWeighted / denom).toFixed(2)),
    tierCFrames,
    staticReuseFrames,
    ...(hasResets ? { decoderResets } : {}),
    ...(decoderMode === undefined ? {} : { decoderMode }),
    ...(hasPeak ? { peakSurfaces } : {}),
    ...(tierCSpawns > 0 ? { tierCSpawns } : {}),
    ...(hasHtmlRast ? { htmlLeafRasterizations } : {}),
    ...(extras.cachedSegmentFrames !== undefined && extras.cachedSegmentFrames > 0
      ? { cachedSegmentFrames: extras.cachedSegmentFrames } : {}),
    ...(extras.subtreeCacheHits !== undefined && extras.subtreeCacheHits > 0
      ? { subtreeCacheHits: extras.subtreeCacheHits } : {}),
    ...(extras.passthroughFrames !== undefined && extras.passthroughFrames > 0
      ? { passthroughFrames: extras.passthroughFrames } : {}),
    ...(extras.parallelWorkers !== undefined && extras.parallelWorkers > 1
      ? { parallelWorkers: extras.parallelWorkers } : {}),
  };
}

async function runWebCodecsExportChunk(input: {
  readonly worker: HtmlFrameCaptureWorker;
  readonly request: HtmlRasterRequest;
  readonly staged: StagedHtmlProgram;
  readonly destination: string;
  readonly rawH264Destination?: string;
  readonly options: LocalHtmlRenderOptions;
  readonly faststart?: boolean;
  readonly muxAudio?: boolean;
  readonly signal: AbortSignal;
}): Promise<WebCodecsChunkResult> {
  const range = input.request.range ?? { startFrame: 0, endFrameExclusive: input.request.program.frameCount };
  const frameCount = range.endFrameExclusive - range.startFrame;
  const { width, height } = input.request.program.canvas;
  const fps = input.request.program.frameRate.numerator / input.request.program.frameRate.denominator;
  const bitrate = computeH264TargetBitrate(input.request.quality, width, height, fps);
  const gopFrames = Math.max(1, Math.round(fps * 2));
  const token = randomUUID();
  const keepRawH264 = input.rawH264Destination !== undefined;
  const h264Path = input.rawH264Destination ?? join(input.staged.directory, `export-${token}.h264`);
  const stream = input.staged.registerExportStream(token, h264Path, input.options.onProgress);
  const tierCSpawnsBefore = input.staged.tierCSpawns?.() ?? 0;

  try {
    const summary = await input.worker.exportWebCodecs({
      startFrame: range.startFrame,
      endFrameExclusive: range.endFrameExclusive,
      width,
      height,
      fps,
      bitrate,
      gopFrames,
      uploadChunkUrl: stream.uploadChunkUrl,
      progressUrl: stream.progressUrl,
    }, input.signal);
    await stream.close();
    input.signal.throwIfAborted();

    if (!keepRawH264) {
      const audioPath = input.muxAudio && input.options.audioPathPromise !== undefined
        ? await input.options.audioPathPromise
        : undefined;
      input.signal.throwIfAborted();

      await remuxAnnexBToMp4({
        h264Path,
        destination: input.destination,
        frameRate: input.request.program.frameRate,
        ...(summary.colorimetry === undefined ? {} : { colorimetry: summary.colorimetry }),
        ffmpegPath: input.options.ffmpegPath ?? "ffmpeg",
        ...(audioPath === undefined ? {} : { audioPath }),
        ...(input.faststart === undefined ? {} : { faststart: input.faststart }),
        signal: input.signal,
      });
      if (audioPath !== undefined) input.options.onAudioMuxed?.();
    }

    const gpuInfo = input.worker.gpuInfo;
    const tierCSpawns = Math.max(0, (input.staged.tierCSpawns?.() ?? 0) - tierCSpawnsBefore);
    const timings = summary.timings === undefined
      ? undefined
      : {
          ...summary.timings,
          ...(tierCSpawns > 0 || summary.timings.tierCFrames > 0 ? { tierCSpawns } : {}),
        };
    const detail: HtmlVisualExecutionTelemetry = {
      capture: "webcodecs",
      encoder: "webcodecs",
      codec: summary.codec,
      hardwareEncoder: summary.hardwareEncoder,
      ...(summary.colorimetry === undefined ? {} : { colorimetry: summary.colorimetry }),
      ...(timings === undefined ? {} : { timings }),
      ...(summary.encoderFallback === undefined ? {} : { fallbackReason: summary.encoderFallback }),
      ...(gpuInfo === undefined ? {} : {
        gpuRenderer: gpuInfo.renderer,
        hardwareGpu: gpuInfo.hardwareAccelerated,
      }),
    };
    const outPath = keepRawH264 ? h264Path : input.destination;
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
    stream.abort();
    await rm(h264Path, { force: true }).catch(() => undefined);
    if (!keepRawH264) await rm(input.destination, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    if (!keepRawH264) await rm(h264Path, { force: true }).catch(() => undefined);
  }
}

async function tryZeroCopyWebCodecsExport(input: {
  readonly worker: HtmlFrameCaptureWorker;
  readonly request: HtmlRasterRequest;
  readonly staged: StagedHtmlProgram;
  readonly destination: string;
  readonly options: LocalHtmlRenderOptions;
  readonly signal: AbortSignal;
}): Promise<RenderedVisual> {
  const { rendered, detail } = await runWebCodecsExportChunk({ ...input, muxAudio: true });
  input.options.onExecutionDetail?.(detail);
  return rendered;
}

async function runFrameBufferFallbackAttempt(input: {
  readonly backend: HtmlCaptureBackend;
  readonly firstWorker?: HtmlFrameCaptureWorker;
  readonly request: HtmlRasterRequest;
  readonly staged: StagedHtmlProgram;
  readonly destination: string;
  readonly options: LocalHtmlRenderOptions;
  readonly encoder: HtmlVideoEncoder;
  readonly hardwareEncoder: boolean;
  readonly format?: HtmlVideoFormat;
  readonly fallbackReason?: string;
}): Promise<RenderedVisual> {
  const range = input.request.range ?? { startFrame: 0, endFrameExclusive: input.request.program.frameCount };
  const frameCount = range.endFrameExclusive - range.startFrame;
  if (frameCount <= 0) throw new Error("HTML capture frame range is empty.");

  const controller = new AbortController();
  const signal = input.options.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, input.options.signal]);

  const firstLaunched = performance.now();
  const firstWorker = input.firstWorker ?? await input.backend.createWorker(input.request, input.staged, { ...input.options, signal });
  let startupMs = performance.now() - firstLaunched;
  const gpuInfo: GpuRendererInfo | undefined = firstWorker.gpuInfo;
  if (gpuInfo !== undefined) input.options.onGpuObserved?.(gpuInfo);

  const { width, height } = input.request.program.canvas;
  const fps = input.request.program.frameRate.numerator / input.request.program.frameRate.denominator;
  const format = input.format ?? "mp4";
  const nonMp4Args = format === "mp4"
    ? undefined
    : buildLocalVideoFormatEncoderArgs({ format, alpha: input.request.picture.alpha, quality: input.request.quality });
  const encoderArgs = nonMp4Args ?? buildLocalH264EncoderArgs({
    encoder: input.encoder,
    quality: input.request.quality,
    width,
    height,
    fps,
  });
  const mediaType = nonMp4Args?.mediaType ?? "video/mp4";
  const resolvedEncoder = nonMp4Args?.encoder ?? input.encoder;

  const ffmpeg = spawn(input.options.ffmpegPath ?? "ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    ...encoderArgs.inputArgs,
    "-f", "image2pipe",
    "-framerate", `${input.request.program.frameRate.numerator}/${input.request.program.frameRate.denominator}`,
    "-i", "pipe:0",
    "-frames:v", String(frameCount), "-an",
    ...encoderArgs.outputArgs,
    input.destination,
  ], { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });

  let diagnostic = "";
  ffmpeg.stderr.on("data", (chunk: Buffer) => { diagnostic += chunk.toString("utf8"); });
  const encoderExit = once(ffmpeg, "exit") as Promise<[number | null]>;
  const sink = new OrderedFrameSink({
    frameCount,
    maxPendingBytes: input.options.maxPendingFrameBytes ?? 256 * 1024 * 1024,
    writer: {
      write: async (bytes) => { if (!ffmpeg.stdin.write(bytes)) await once(ffmpeg.stdin, "drain"); },
      close: async () => { ffmpeg.stdin.end(); },
    },
  });
  const abort = () => ffmpeg.kill("SIGTERM");
  signal.addEventListener("abort", abort, { once: true });

  const requiresSequential = programTemporalMode(input.request.program, range) === "sequential";
  const basePlan = htmlWorkerPlan(input.options, frameCount, fps);
  const hardwareGpu = gpuInfo?.hardwareAccelerated === true;
  const gpuWorkerCap = frameCount >= 60 ? 3 : 2;
  const effectiveLimit = requiresSequential
    ? 1
    : (hardwareGpu && input.options.workers === undefined
      ? Math.min(basePlan.limit, gpuWorkerCap)
      : basePlan.limit);
  const effectiveAutomatic = requiresSequential
    ? false
    : (hardwareGpu && input.options.workers === undefined ? false : basePlan.automatic);
  const concurrency = new CaptureConcurrency(effectiveLimit, effectiveAutomatic);
  const batches = requiresSequential
    ? [{ startFrame: 0, endFrameExclusive: frameCount }]
    : captureBatches(frameCount, fps, effectiveLimit);
  let nextBatch = 0;
  let complete = 0;
  let active = 0;
  let initializing = 0;
  let failure: { readonly error: unknown } | undefined;
  const tasks: Promise<void>[] = [];
  let prewarmedWorker: HtmlFrameCaptureWorker | undefined = firstWorker;

  const launch = (): void => {
    active += 1;
    const reused = prewarmedWorker;
    prewarmedWorker = undefined;
    if (reused === undefined) initializing += 1;
    let stillInitializing = reused === undefined;
    const task = (async () => {
      const launched = performance.now();
      let worker: HtmlFrameCaptureWorker | undefined = reused;
      try {
        if (worker === undefined) {
          worker = await input.backend.createWorker(input.request, input.staged, { ...input.options, signal });
          startupMs = Math.max(startupMs, performance.now() - launched);
          initializing -= 1;
          stillInitializing = false;
        }
        if (initializing === 0) concurrency.settled(performance.now());
        while (true) {
          signal.throwIfAborted();
          if (active > concurrency.target) return;
          const batch = batches[nextBatch++];
          if (batch === undefined) return;
          for (let ordinal = batch.startFrame; ordinal < batch.endFrameExclusive; ordinal += 1) {
            signal.throwIfAborted();
            const frame = range.startFrame + ordinal;
            const bytes = await worker.capture(frame, input.request.picture.alpha === "straight", signal);
            await sink.submit(ordinal, bytes);
            complete += 1;
            input.options.onProgress?.({ completedFrames: complete, totalFrames: frameCount });
          }
          concurrency.complete({
            now: performance.now(),
            frames: batch.endFrameExclusive - batch.startFrame,
            remainingFrames: frameCount - complete,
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
      sink.fail(error);
      controller.abort(error);
    }).finally(() => {
      active -= 1;
      if (!signal.aborted && nextBatch < batches.length && active < concurrency.target) launch();
    });
    tasks.push(task);
  };
  try {
    while (active < concurrency.target) launch();
    let waited = 0;
    while (waited < tasks.length) {
      const current = tasks.slice(waited);
      waited = tasks.length;
      await Promise.all(current);
    }
    if (failure !== undefined) throw failure.error;
    await sink.close();
    const [code] = await encoderExit;
    if (code !== 0) throw new Error(`HTML visual encoding failed (${code ?? "signal"}): ${diagnostic.trim()}`);
    input.options.onExecutionDetail?.({
      capture: "frame-buffer",
      encoder: resolvedEncoder,
      ...(nonMp4Args === undefined ? {} : { codec: nonMp4Args.codec }),
      hardwareEncoder: nonMp4Args === undefined ? input.hardwareEncoder : false,
      ...(gpuInfo === undefined ? {} : {
        gpuRenderer: gpuInfo.renderer,
        hardwareGpu: gpuInfo.hardwareAccelerated,
      }),
      ...(input.fallbackReason === undefined ? {} : { fallbackReason: input.fallbackReason }),
    });
    const information = await stat(input.destination);
    return {
      resource: { address: input.destination, mediaType, size: information.size },
      frameRate: structuredClone(input.request.program.frameRate), frameCount,
      width: input.request.program.canvas.width, height: input.request.program.canvas.height,
    };
  } finally {
    if (prewarmedWorker !== undefined) await prewarmedWorker.close().catch(() => undefined);
    signal.removeEventListener("abort", abort);
    if (ffmpeg.exitCode === null && ffmpeg.signalCode === null) ffmpeg.kill("SIGTERM");
  }
}

async function renderVisualUnified(input: {
  readonly backend: HtmlCaptureBackend;
  readonly request: HtmlRasterRequest;
  readonly staged: StagedHtmlProgram;
  readonly destination: string;
  readonly options: LocalHtmlRenderOptions;
  readonly skipWebCodecsReason?: string;
}): Promise<RenderedVisual> {
  const controller = new AbortController();
  const signal = input.options.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, input.options.signal]);

  const worker = await input.backend.createWorker(input.request, input.staged, { ...input.options, signal });
  if (worker.gpuInfo !== undefined) input.options.onGpuObserved?.(worker.gpuInfo);

  const format = input.options.format ?? "mp4";
  const canUseWebCodecs = format === "mp4"
    && input.skipWebCodecsReason === undefined
    && input.request.picture.alpha !== "straight"
    && (input.options.videoEncoder === undefined || input.options.videoEncoder === "webcodecs");

  let webcodecsFallbackReason: string | undefined = input.skipWebCodecsReason;
  if (canUseWebCodecs) {
    try {
      const result = await tryZeroCopyWebCodecsExport({
        worker,
        request: input.request,
        staged: input.staged,
        destination: input.destination,
        options: input.options,
        signal,
      });
      await worker.close();
      return result;
    } catch (error) {
      if (signal.aborted) {
        await worker.close().catch(() => undefined);
        throw error;
      }
      webcodecsFallbackReason = error instanceof Error ? error.message : String(error);
    }
  }

  if (format !== "mp4") {
    return await runFrameBufferFallbackAttempt({
      ...input,
      firstWorker: worker,
      encoder: format === "mov-prores4444" ? "prores_ks" : "libvpx-vp9",
      hardwareEncoder: false,
      format,
    });
  }

  // Clean fallback: FFmpeg frame-buffer encode (for straight alpha, odd dimensions, or missing WebCodecs).
  const ffmpegPath = input.options.ffmpegPath ?? "ffmpeg";
  const probed = input.options.videoEncoder !== undefined && input.options.videoEncoder !== "webcodecs"
    ? { encoder: input.options.videoEncoder, hardware: input.options.videoEncoder !== "libx264" }
    : await probeLocalVideoEncoder(ffmpegPath);
  try {
    return await runFrameBufferFallbackAttempt({
      ...input,
      firstWorker: worker,
      encoder: probed.encoder,
      hardwareEncoder: probed.hardware,
      ...(webcodecsFallbackReason === undefined ? {} : { fallbackReason: webcodecsFallbackReason }),
    });
  } catch (error) {
    if (!probed.hardware || signal.aborted) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    await rm(input.destination, { force: true }).catch(() => undefined);
    const combinedReason = [webcodecsFallbackReason, `${probed.encoder} failed, fell back to libx264: ${reason}`]
      .filter(Boolean).join(" | ");
    return await runFrameBufferFallbackAttempt({
      ...input,
      encoder: "libx264",
      hardwareEncoder: false,
      fallbackReason: combinedReason,
    });
  }
}

async function applyCachedSubtreeSubstitutions(
  request: HtmlRasterRequest,
  options: LocalHtmlRenderOptions,
): Promise<{ readonly request: HtmlRasterRequest; readonly hits: number }> {
  const store = options.segmentStore;
  const scope = options.cache?.scope;
  if (store?.lookupSubtree === undefined || scope === undefined) return { request, hits: 0 };
  const sigs = request.program.document.compositor.subtreeSignatures;
  if (sigs === undefined) return { request, hits: 0 };
  const nodes = request.program.document.compositor.nodes;
  const candidateSigs = new Set<string>();
  for (const [id, sig] of Object.entries(sigs)) {
    const node = nodes[id];
    if (node !== undefined && node.kind !== "video" && node.kind !== "image") {
      candidateSigs.add(sig);
    }
  }
  if (candidateSigs.size === 0) return { request, hits: 0 };

  const replacements = new Map<string, CachedSubtreeReplacement>();
  await Promise.all([...candidateSigs].map(async (sig) => {
    options.signal?.throwIfAborted();
    const hit = await store.lookupSubtree!(scope, sig);
    if (hit !== undefined) replacements.set(sig, hit);
  }));
  if (replacements.size === 0) return { request, hits: 0 };

  const { program, substitutedNodeIds } = substituteCachedSubtrees(request.program, replacements);
  if (substitutedNodeIds.length === 0) return { request, hits: 0 };
  return {
    request: { ...request, program },
    hits: substitutedNodeIds.length,
  };
}

async function executeCachedDeliveryPlan(input: {
  readonly backend: HtmlCaptureBackend;
  readonly request: HtmlRasterRequest;
  readonly plan: DeliveryExecutionPlan;
  readonly destination: string;
  readonly options: LocalHtmlRenderOptions;
  readonly subtreeCacheHits: number;
  readonly signal: AbortSignal;
}): Promise<RenderedVisual | undefined> {
  const { plan, request, destination, options, subtreeCacheHits, signal } = input;
  const totalFrames = plan.range.endFrameExclusive - plan.range.startFrame;
  const ffmpegPath = options.ffmpegPath ?? "ffmpeg";
  const firstCached = plan.segments.find(seg => seg.kind === "cached-segment");
  if (firstCached === undefined) return undefined;

  if (plan.gpuFrames === 0) {
    const segmentPaths = plan.segments.map(seg => {
      if (seg.kind !== "cached-segment") throw new Error("Unexpected non-cached segment in fully cached plan.");
      return seg.artifact.resource.address;
    });
    const audioPath = options.audioPathPromise === undefined ? undefined : await options.audioPathPromise;
    signal.throwIfAborted();
    await concatMp4SegmentsLosslessly({
      segmentPaths,
      destination,
      ffmpegPath,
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
        subtreeCacheHits,
      }),
    });
    const info = await stat(destination);
    return {
      resource: { address: destination, mediaType: "video/mp4", size: info.size },
      frameRate: structuredClone(request.program.frameRate),
      frameCount: totalFrames,
      width: request.program.canvas.width,
      height: request.program.canvas.height,
    };
  }

  // Partial cache hit: render only uncached GPU gaps via WebCodecs and splice losslessly with cached segments.
  const tmpDir = await mkdtemp(join(tmpdir(), "hypit-exec-plan-"));
  try {
    const segmentPaths: string[] = [];
    const timingChunks: { readonly frames: number; readonly timings?: HtmlVideoExecutionTimings }[] = [];
    let completedBase = plan.cachedFrames;
    let observedDetail: HtmlVisualExecutionTelemetry | undefined;
    options.onProgress?.({ completedFrames: completedBase, totalFrames });

    const renderGaps = async (
      worker: HtmlFrameCaptureWorker,
      stagedProgram: StagedHtmlProgram,
    ): Promise<boolean> => {
      if (worker.gpuInfo !== undefined) options.onGpuObserved?.(worker.gpuInfo);
      let chunkIdx = 0;
      for (const seg of plan.segments) {
        signal.throwIfAborted();
        if (seg.kind === "cached-segment") {
          segmentPaths.push(seg.artifact.resource.address);
          continue;
        }
        if (seg.kind !== "gpu-parallel-chunk" && seg.kind !== "gpu-sequential-run") {
          return false;
        }
        const chunkFrames = seg.endFrameExclusive - seg.startFrame;
        const chunkPath = join(tmpDir, `chunk-${chunkIdx++}.mp4`);
        const chunkResult = await runWebCodecsExportChunk({
          worker,
          request: {
            ...request,
            range: { startFrame: seg.startFrame, endFrameExclusive: seg.endFrameExclusive },
          },
          staged: stagedProgram,
          destination: chunkPath,
          faststart: false,
          options: {
            ...options,
            onProgress: (p) => {
              options.onProgress?.({
                completedFrames: Math.min(totalFrames, completedBase + p.completedFrames),
                totalFrames,
              });
            },
          },
          signal,
        });
        // Guarantee codec & colorimetry homogeneity before lossless concat.
        if (
          (plan.expectedCodec !== undefined && chunkResult.detail.codec !== plan.expectedCodec)
          || (plan.expectedColorimetry !== undefined
            && colorimetrySignature(chunkResult.colorimetry) !== colorimetrySignature(plan.expectedColorimetry))
        ) {
          return false;
        }
        observedDetail ??= chunkResult.detail;
        timingChunks.push({ frames: chunkFrames, ...(chunkResult.detail.timings === undefined ? {} : { timings: chunkResult.detail.timings }) });
        segmentPaths.push(chunkPath);
        completedBase += chunkFrames;
        options.onProgress?.({ completedFrames: completedBase, totalFrames });
      }
      return true;
    };

    let homogeneous = false;
    if (options.warmWorker !== undefined && input.backend.id === options.warmWorker.backend.id) {
      homogeneous = await options.warmWorker.run(request.program, signal, async ({ worker, stage }) =>
        await renderGaps(worker, stage),
      );
    } else {
      const gpuSelections = plan.segments
        .filter(seg => seg.kind === "gpu-parallel-chunk" || seg.kind === "gpu-sequential-run")
        .map(seg => ({ startFrame: seg.startFrame, endFrameExclusive: seg.endFrameExclusive }));
      homogeneous = await staged(request.program, gpuSelections, options, async (files) => {
        const worker = await input.backend.createWorker(request, files, { ...options, signal });
        try {
          return await renderGaps(worker, files);
        } finally {
          await worker.close().catch(() => undefined);
        }
      });
    }
    if (!homogeneous) return undefined;

    const audioPath = options.audioPathPromise === undefined ? undefined : await options.audioPathPromise;
    signal.throwIfAborted();
    await concatMp4SegmentsLosslessly({
      segmentPaths,
      destination,
      ffmpegPath,
      ...(audioPath === undefined ? {} : { audioPath }),
      signal,
    });
    if (audioPath !== undefined) options.onAudioMuxed?.();
    options.onExecutionDetail?.({
      capture: "webcodecs",
      encoder: "webcodecs",
      ...(observedDetail?.codec !== undefined
        ? { codec: observedDetail.codec }
        : plan.expectedCodec !== undefined ? { codec: plan.expectedCodec } : {}),
      hardwareEncoder: observedDetail?.hardwareEncoder ?? firstCached.artifact.hardwareEncoder ?? true,
      ...(observedDetail?.gpuRenderer === undefined ? {} : { gpuRenderer: observedDetail.gpuRenderer }),
      ...(observedDetail?.hardwareGpu === undefined ? {} : { hardwareGpu: observedDetail.hardwareGpu }),
      timings: mergeExecutionTimings(timingChunks, {
        cachedSegmentFrames: plan.cachedFrames,
        subtreeCacheHits,
      }),
    });
    const info = await stat(destination);
    return {
      resource: { address: destination, mediaType: "video/mp4", size: info.size },
      frameRate: structuredClone(request.program.frameRate),
      frameCount: totalFrames,
      width: request.program.canvas.width,
      height: request.program.canvas.height,
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function executePassthroughDeliveryPlan(input: {
  readonly request: HtmlRasterRequest;
  readonly plan: DeliveryExecutionPlan;
  readonly destination: string;
  readonly options: LocalHtmlRenderOptions;
  readonly signal: AbortSignal;
}): Promise<RenderedVisual | undefined> {
  const { request, plan, destination, options, signal } = input;
  const passthroughSegs = plan.segments.filter(
    (seg): seg is Extract<typeof seg, { readonly kind: "passthrough-copy" }> => seg.kind === "passthrough-copy",
  );
  if (passthroughSegs.length === 0 || passthroughSegs.length !== plan.segments.length) return undefined;
  const totalFrames = plan.range.endFrameExclusive - plan.range.startFrame;
  const ffmpegPath = options.ffmpegPath ?? "ffmpeg";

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
      await concatMp4SegmentsLosslessly({
        segmentPaths: partPaths,
        destination,
        ffmpegPath,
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
      resource: { address: destination, mediaType: "video/mp4", size: info.size },
      frameRate: structuredClone(request.program.frameRate),
      frameCount: totalFrames,
      width: request.program.canvas.width,
      height: request.program.canvas.height,
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function executeParallelWebCodecsExport(input: {
  readonly backend: HtmlCaptureBackend;
  readonly request: HtmlRasterRequest;
  readonly range: { readonly startFrame: number; readonly endFrameExclusive: number };
  readonly workerCount: number;
  readonly destination: string;
  readonly options: LocalHtmlRenderOptions;
  readonly subtreeCacheHits: number;
  readonly signal: AbortSignal;
}): Promise<RenderedVisual | undefined> {
  const { backend, request, range, workerCount, destination, options, subtreeCacheHits, signal } = input;
  const totalFrames = range.endFrameExclusive - range.startFrame;
  const fps = request.program.frameRate.numerator / request.program.frameRate.denominator;
  const { chunks, lanes } = planWorkStealingGopLanes(range, fps, workerCount);
  if (chunks.length < 2) return undefined;
  const activeWorkerCount = Math.min(workerCount, lanes.length);

  const tmpDir = await mkdtemp(join(tmpdir(), "hypit-parallel-wc-"));
  const perChunkCompleted = new Array<number>(chunks.length).fill(0);
  const reportProgress = () => {
    const completedFrames = Math.min(totalFrames, perChunkCompleted.reduce((a, b) => a + b, 0));
    options.onProgress?.({ completedFrames, totalFrames });
  };
  const canUseWarmForZero = options.warmWorker !== undefined && backend.id === options.warmWorker.backend.id;

  type ChunkEntry = {
    readonly chunk: { readonly startFrame: number; readonly endFrameExclusive: number };
    readonly h264Path: string;
    readonly res: WebCodecsChunkResult;
  };
  const results = new Array<ChunkEntry | undefined>(chunks.length);
  // Contiguous-range FSS work-stealing deques with graceful sibling lane retirement:
  // each lane pops sequentially from its own head (preserving VideoDecoder locality) and steals
  // the smallest tail chunk from the peer with the most remaining frames. If a sibling lane (> 0)
  // hits a real driver/encoder session limit or runtime error, it returns its unfinished chunk
  // and exits cleanly so surviving lanes finish the export without restarting.
  const laneHead = lanes.map(lane => lane.head);
  const laneTail = lanes.map(lane => lane.tail);
  const returnedChunks: number[] = [];
  let inFlightChunks = 0;
  let survivingLanes = activeWorkerCount;
  let retiredAny = false;
  let softwareFallback = false;
  let observedHardwareEncoder: boolean | undefined;
  const waiters = new Set<() => void>();
  const wakeAll = (): void => {
    for (const wake of waiters) wake();
    waiters.clear();
  };
  const waitForUpdate = (): Promise<void> => new Promise<void>((resolve) => {
    const onWake = (): void => {
      signal.removeEventListener("abort", onWake);
      waiters.delete(onWake);
      resolve();
    };
    waiters.add(onWake);
    signal.addEventListener("abort", onWake, { once: true });
  });
  const remainingFramesInLane = (lane: number): number => {
    let frames = 0;
    for (let i = laneHead[lane]!; i < laneTail[lane]!; i += 1) {
      const c = chunks[i]!;
      frames += c.endFrameExclusive - c.startFrame;
    }
    return frames;
  };
  const hasRemainingChunks = (): boolean => {
    if (returnedChunks.length > 0) return true;
    for (let w = 0; w < activeWorkerCount; w += 1) {
      if (laneHead[w]! < laneTail[w]!) return true;
    }
    return false;
  };
  const claimNextChunk = (lane: number): number | undefined => {
    if (laneHead[lane]! < laneTail[lane]!) {
      const idx = laneHead[lane]!;
      laneHead[lane] = idx + 1;
      return idx;
    }
    if (returnedChunks.length > 0) {
      return returnedChunks.pop()!;
    }
    let victim = -1;
    let bestRemainingFrames = 0;
    for (let w = 0; w < activeWorkerCount; w += 1) {
      const remFrames = remainingFramesInLane(w);
      if (remFrames > bestRemainingFrames) {
        bestRemainingFrames = remFrames;
        victim = w;
      }
    }
    if (victim < 0) return undefined;
    const idx = laneTail[victim]! - 1;
    laneTail[victim] = idx;
    return idx;
  };
  const retireSibling = async (failedIndex?: number): Promise<void> => {
    if (failedIndex !== undefined) {
      perChunkCompleted[failedIndex] = 0;
      reportProgress();
      await rm(join(tmpDir, `chunk-${failedIndex}.h264`), { force: true }).catch(() => undefined);
      returnedChunks.push(failedIndex);
    }
    retiredAny = true;
    survivingLanes = Math.max(1, survivingLanes - 1);
    wakeAll();
  };

  const runWorkStealingLane = async (
    lane: number,
    laneWorker: HtmlFrameCaptureWorker,
    laneStage: StagedHtmlProgram,
  ): Promise<void> => {
    while (true) {
      signal.throwIfAborted();
      const index = claimNextChunk(lane);
      if (index === undefined) {
        if (lane === 0 && inFlightChunks > 0) {
          await waitForUpdate();
          continue;
        }
        break;
      }
      const chunk = chunks[index]!;
      const h264Path = join(tmpDir, `chunk-${index}.h264`);
      const chunkRequest: HtmlRasterRequest = { ...request, range: chunk };
      const chunkOptions: LocalHtmlRenderOptions = {
        ...options,
        onProgress: (p) => {
          perChunkCompleted[index] = p.completedFrames;
          reportProgress();
        },
      };
      inFlightChunks += 1;
      try {
        const res = await runWebCodecsExportChunk({
          worker: laneWorker,
          request: chunkRequest,
          staged: laneStage,
          destination: h264Path,
          rawH264Destination: h264Path,
          options: chunkOptions,
          signal,
        });
        if (lane > 0 && observedHardwareEncoder === true && !res.detail.hardwareEncoder) {
          await retireSibling(index);
          return;
        }
        if (lane === 0 && observedHardwareEncoder === undefined) {
          observedHardwareEncoder = res.detail.hardwareEncoder;
        }
        perChunkCompleted[index] = chunk.endFrameExclusive - chunk.startFrame;
        reportProgress();
        results[index] = { chunk, h264Path, res };
      } catch (error) {
        if (lane === 0 || signal.aborted) throw error;
        await retireSibling(index);
        return;
      } finally {
        inFlightChunks -= 1;
        wakeAll();
      }
    }
  };

  try {
    if (canUseWarmForZero) {
      await options.warmWorker!.run(request.program, signal, async ({ worker, stage }) => {
        if (worker.gpuInfo !== undefined) options.onGpuObserved?.(worker.gpuInfo);
        if (worker.gpuInfo?.hardwareAccelerated === false && typeof options.parallelWebCodecs !== "number") {
          options.warmWorker?.recordParallelCeiling(1);
          softwareFallback = true;
          return;
        }
        if (activeWorkerCount > 1 && worker.openSibling !== undefined) {
          await stage.syncDocument?.();
        }
        await Promise.all(Array.from({ length: activeWorkerCount }, async (_, lane) => {
          if (lane === 0) {
            await runWorkStealingLane(lane, worker, stage);
            return;
          }
          if (!hasRemainingChunks()) return;
          try {
            if (worker.openSibling !== undefined) {
              const sibling = await worker.openSibling({
                url: stage.url,
                width: request.program.canvas.width,
                height: request.program.canvas.height,
                selection: [range],
                signal,
              });
              try {
                await runWorkStealingLane(lane, sibling, stage);
              } finally {
                await sibling.close().catch(() => undefined);
              }
            } else {
              await staged(request.program, [range], options, async (files) => {
                const extraWorker = await backend.createWorker({ ...request, range }, files, { ...options, signal });
                try {
                  await runWorkStealingLane(lane, extraWorker, files);
                } finally {
                  await extraWorker.close().catch(() => undefined);
                }
              });
            }
          } catch (error) {
            if (signal.aborted) throw error;
            await retireSibling();
          }
        }));
      });
    } else {
      await staged(request.program, [range], options, async (files) => {
        const primaryWorker = await backend.createWorker({ ...request, range }, files, { ...options, signal });
        if (primaryWorker.gpuInfo !== undefined) options.onGpuObserved?.(primaryWorker.gpuInfo);
        try {
          if (primaryWorker.gpuInfo?.hardwareAccelerated === false && typeof options.parallelWebCodecs !== "number") {
            softwareFallback = true;
            return;
          }
          await Promise.all(Array.from({ length: activeWorkerCount }, async (_, lane) => {
            if (lane === 0) {
              await runWorkStealingLane(lane, primaryWorker, files);
              return;
            }
            if (!hasRemainingChunks()) return;
            try {
              if (primaryWorker.openSibling !== undefined) {
                const sibling = await primaryWorker.openSibling({
                  url: files.url,
                  width: request.program.canvas.width,
                  height: request.program.canvas.height,
                  selection: [range],
                  signal,
                });
                try {
                  await runWorkStealingLane(lane, sibling, files);
                } finally {
                  await sibling.close().catch(() => undefined);
                }
              } else {
                const extraWorker = await backend.createWorker({ ...request, range }, files, { ...options, signal });
                try {
                  await runWorkStealingLane(lane, extraWorker, files);
                } finally {
                  await extraWorker.close().catch(() => undefined);
                }
              }
            } catch (error) {
              if (signal.aborted) throw error;
              await retireSibling();
            }
          }));
        } finally {
          await primaryWorker.close().catch(() => undefined);
        }
      });
    }

    if (softwareFallback) return undefined;
    if (retiredAny && !signal.aborted) {
      options.warmWorker?.recordParallelCeiling(survivingLanes);
    }

    // Verify all parallel chunks emitted homogeneous H.264 codec & colorimetry before Annex-B splice.
    const chunkResults: ChunkEntry[] = [];
    for (let i = 0; i < chunks.length; i += 1) {
      const entry = results[i];
      if (entry === undefined) return undefined;
      chunkResults.push(entry);
    }
    const first = chunkResults[0]!.res;
    const expectedCodec = first.detail.codec;
    const expectedColor = colorimetrySignature(first.colorimetry);
    for (let i = 1; i < chunkResults.length; i += 1) {
      const cur = chunkResults[i]!.res;
      if (cur.detail.codec !== expectedCodec || colorimetrySignature(cur.colorimetry) !== expectedColor) {
        return undefined;
      }
    }

    const combinedH264Path = join(tmpDir, "combined.h264");
    await concatBinaryFiles(
      chunkResults.map(entry => entry.h264Path),
      combinedH264Path,
      signal,
    );
    const audioPath = options.audioPathPromise === undefined ? undefined : await options.audioPathPromise;
    signal.throwIfAborted();
    await remuxAnnexBToMp4({
      h264Path: combinedH264Path,
      destination,
      frameRate: request.program.frameRate,
      ...(first.colorimetry === undefined ? {} : { colorimetry: first.colorimetry }),
      ffmpegPath: options.ffmpegPath ?? "ffmpeg",
      ...(audioPath === undefined ? {} : { audioPath }),
      faststart: true,
      signal,
    });
    if (audioPath !== undefined) options.onAudioMuxed?.();
    options.onExecutionDetail?.({
      capture: "webcodecs",
      encoder: "webcodecs",
      ...(expectedCodec === undefined ? {} : { codec: expectedCodec }),
      hardwareEncoder: first.detail.hardwareEncoder,
      ...(first.detail.gpuRenderer === undefined ? {} : { gpuRenderer: first.detail.gpuRenderer }),
      ...(first.detail.hardwareGpu === undefined ? {} : { hardwareGpu: first.detail.hardwareGpu }),
      timings: mergeExecutionTimings(
        chunkResults.map(entry => ({
          frames: entry.chunk.endFrameExclusive - entry.chunk.startFrame,
          ...(entry.res.detail.timings === undefined ? {} : { timings: entry.res.detail.timings }),
        })),
        { subtreeCacheHits, parallelWorkers: survivingLanes },
      ),
    });
    const info = await stat(destination);
    return {
      resource: { address: destination, mediaType: "video/mp4", size: info.size },
      frameRate: structuredClone(request.program.frameRate),
      frameCount: totalFrames,
      width: request.program.canvas.width,
      height: request.program.canvas.height,
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function renderHtmlVisualLocally(input: {
  readonly backend: HtmlCaptureBackend;
  readonly request: HtmlRasterRequest;
  readonly destination: string;
  readonly options?: LocalHtmlRenderOptions;
}): Promise<RenderedVisual> {
  const range = input.request.range ?? { startFrame: 0, endFrameExclusive: input.request.program.frameCount };
  const baseOptions: LocalHtmlRenderOptions = { ...input.options };
  const format = baseOptions.format ?? "mp4";
  const alpha = input.request.picture.alpha;
  const controller = new AbortController();
  const signal = baseOptions.signal === undefined
    ? controller.signal
    : AbortSignal.any([controller.signal, baseOptions.signal]);

  // Stage 3a: Consult ExecutionPlan (Smart Render pass-through + host RenderCache segments) before launching Chromium.
  let executionPlan: DeliveryExecutionPlan | undefined;
  if (
    format === "mp4"
    && alpha !== "straight"
    && (baseOptions.videoEncoder === undefined || baseOptions.videoEncoder === "webcodecs")
  ) {
    executionPlan = await planDeliveryExecution({
      program: input.request.program,
      range,
      quality: input.request.quality,
      format,
      alpha,
      ...(baseOptions.smartRender === undefined ? {} : { smartRender: baseOptions.smartRender }),
      ...(baseOptions.segmentStore === undefined ? {} : { segmentStore: baseOptions.segmentStore }),
      ...(baseOptions.cache === undefined ? {} : { cache: baseOptions.cache }),
      ...(baseOptions.indexVideoFrames === undefined ? {} : { indexVideoFrames: baseOptions.indexVideoFrames }),
      ...(baseOptions.ffprobePath === undefined ? {} : { ffprobePath: baseOptions.ffprobePath }),
      signal,
    });
    if (executionPlan.passthroughFrames > 0 && executionPlan.gpuFrames === 0 && executionPlan.cachedFrames === 0) {
      try {
        const copied = await executePassthroughDeliveryPlan({
          request: input.request,
          plan: executionPlan,
          destination: input.destination,
          options: baseOptions,
          signal,
        });
        if (copied !== undefined) return copied;
      } catch (error) {
        if (signal.aborted) throw error;
        await rm(input.destination, { force: true }).catch(() => undefined);
      }
    }
    if (executionPlan.cachedFrames > 0 && executionPlan.gpuFrames === 0) {
      const fullCached = await executeCachedDeliveryPlan({
        backend: input.backend,
        request: input.request,
        plan: executionPlan,
        destination: input.destination,
        options: baseOptions,
        subtreeCacheHits: 0,
        signal,
      });
      if (fullCached !== undefined) return fullCached;
    }
  }

  // Stage 3b: Apply straight-alpha heavy subtree cache substitutions before executing GPU work.
  const { request: effectiveRequest, hits: subtreeCacheHits } = await applyCachedSubtreeSubstitutions(
    input.request,
    baseOptions,
  );
  const effectiveOptions: LocalHtmlRenderOptions = subtreeCacheHits === 0
    ? baseOptions
    : {
        ...baseOptions,
        onExecutionDetail: (detail) => {
          const mergedTimings: HtmlVideoExecutionTimings = detail.timings === undefined
            ? mergeExecutionTimings([], { subtreeCacheHits })
            : { ...detail.timings, subtreeCacheHits };
          baseOptions.onExecutionDetail?.({ ...detail, timings: mergedTimings });
        },
      };

  // Stage 3c: Execute partial cached-segment delivery plan if any segments hit.
  if (executionPlan !== undefined && executionPlan.cachedFrames > 0) {
    try {
      const spliced = await executeCachedDeliveryPlan({
        backend: input.backend,
        request: effectiveRequest,
        plan: executionPlan,
        destination: input.destination,
        options: baseOptions,
        subtreeCacheHits,
        signal,
      });
      if (spliced !== undefined) return spliced;
    } catch (error) {
      if (signal.aborted) throw error;
      await rm(input.destination, { force: true }).catch(() => undefined);
    }
  }

  // Stage 3d: Parallel multi-worker WebCodecs export + lossless concat for long parallelizable spans.
  const rangeFrames = range.endFrameExclusive - range.startFrame;
  const programFps = effectiveRequest.program.frameRate.numerator / effectiveRequest.program.frameRate.denominator;
  const gopFrames = Math.max(1, Math.round(programFps * 2));
  const observedGpu = baseOptions.warmWorker?.gpuInfo;
  const parallelBudget = parallelWebCodecsBudget({
    ...(baseOptions.parallelWebCodecs === undefined ? {} : { requested: baseOptions.parallelWebCodecs }),
    ...(observedGpu === undefined ? {} : { hardwareAccelerated: observedGpu.hardwareAccelerated }),
    ...(baseOptions.warmWorker?.learnedParallelCeiling === undefined
      ? {}
      : { learnedCeiling: baseOptions.warmWorker.learnedParallelCeiling }),
  });
  // Parallelize whenever the span covers at least 3 closed GOPs (or >= 4 frames on explicit override);
  // planWorkStealingGopLanes bounds active lanes to min(budget, totalGops).
  const minParallelFrames = typeof baseOptions.parallelWebCodecs === "number" ? 4 : gopFrames * 3;
  if (
    format === "mp4"
    && alpha !== "straight"
    && (baseOptions.videoEncoder === undefined || baseOptions.videoEncoder === "webcodecs")
    && parallelBudget >= 2
    && rangeFrames >= minParallelFrames
    && programTemporalMode(effectiveRequest.program, range) !== "sequential"
  ) {
    try {
      const parallelResult = await executeParallelWebCodecsExport({
        backend: input.backend,
        request: effectiveRequest,
        range,
        workerCount: parallelBudget,
        destination: input.destination,
        options: baseOptions,
        subtreeCacheHits,
        signal,
      });
      if (parallelResult !== undefined) return parallelResult;
    } catch (error) {
      if (signal.aborted) throw error;
      await rm(input.destination, { force: true }).catch(() => undefined);
    }
  }

  const canUseWarmWebCodecs = format === "mp4"
    && effectiveOptions.warmWorker !== undefined
    && input.backend.id === effectiveOptions.warmWorker.backend.id
    && effectiveRequest.picture.alpha !== "straight"
    && (effectiveOptions.videoEncoder === undefined || effectiveOptions.videoEncoder === "webcodecs");

  let skipWebCodecsReason: string | undefined;
  if (canUseWarmWebCodecs) {
    try {
      return await effectiveOptions.warmWorker!.run(effectiveRequest.program, signal, async ({ worker, stage }) => {
        if (worker.gpuInfo !== undefined) effectiveOptions.onGpuObserved?.(worker.gpuInfo);
        return await tryZeroCopyWebCodecsExport({
          worker,
          request: effectiveRequest,
          staged: stage,
          destination: input.destination,
          options: effectiveOptions,
          signal,
        });
      });
    } catch (error) {
      if (signal.aborted) throw error;
      skipWebCodecsReason = error instanceof Error ? error.message : String(error);
    }
  }

  return await staged(effectiveRequest.program, [range], effectiveOptions, async (files) =>
    await renderVisualUnified({
      backend: input.backend,
      request: effectiveRequest,
      staged: files,
      destination: input.destination,
      options: effectiveOptions,
      ...(skipWebCodecsReason === undefined ? {} : { skipWebCodecsReason }),
    }));
}

export async function captureHtmlFrameLocally(input: {
  readonly backend: HtmlCaptureBackend;
  readonly request: HtmlFrameRequest;
  readonly options?: LocalHtmlRenderOptions;
}): Promise<Uint8Array> {
  if (input.request.frames.length !== 1) throw new Error("HTML capture requires one frame.");
  const [frame] = await captureHtmlFramesLocally(input);
  return frame!;
}

/** Reusable isolated measurement page, with serialized requests and explicit ownership. */
export function openHtmlPictureMeasurementsLocally(backend: HtmlCaptureBackend) {
  const lifetime = new AbortController(), cache = new PreviewSourceCache(0);
  let files: Awaited<ReturnType<typeof openLiveStage>> | undefined;
  let worker: HtmlFrameCaptureWorker | undefined;
  let state: import("@hypit/picture-program").HtmlProgramState | undefined;
  let revision = 0;
  let pending = Promise.resolve();
  const reset = async () => {
    const previousWorker = worker, previousFiles = files;
    worker = undefined; files = undefined; state = undefined; revision = 0;
    try { await previousWorker?.close(); } finally { await previousFiles?.close(); }
  };
  const measure = async (pictures: readonly HtmlVisual[], signal?: AbortSignal): Promise<readonly { width: number; height: number }[]> => {
    signal?.throwIfAborted(); lifetime.signal.throwIfAborted();
    if (pictures.length === 0) return [];
    const spans = [{ startFrame: 0, endFrameExclusive: 1 }];
    const children: HtmlPictureElement[] = pictures.map(({ setup: _setup, ...program }, index) => ({
      id: `measure-${index}`, kind: "program", spans, program, style: [
        { name: "display", value: "flow-root" }, { name: "width", value: "max-content" },
        { name: "height", value: "max-content" }, { name: "min-width", value: "1px" }, { name: "min-height", value: "1px" },
      ],
    }));
    const program = compileHtmlPictureProgram({ id: "picture-measurement", frameCount: 1, frameRate: { numerator: 1, denominator: 1 },
      canvas: { width: 256, height: 256, background: "transparent" },
      root: { id: "measure-root", kind: "box", spans, style: [], children } });
    const elements = children.map(child => child.id);
    try {
      if (worker === undefined) {
        files = await openLiveStage(program, { signal: lifetime.signal }, cache);
        worker = await backend.createWorker({ program, frames: [0], picture: { alpha: "straight" } }, files, { signal: lifetime.signal });
        state = files.state;
      } else {
        const next = await files!.update(program);
        await worker.update(diffHtmlProgramState(state!, next.state, revision, revision + 1));
        revision++; state = next.state;
      }
      if (worker.measure === undefined) throw new Error(`HTML backend ${backend.id} cannot measure pictures.`);
      const extents = await worker.measure(elements);
      signal?.throwIfAborted();
      if (!Array.isArray(extents) || extents.length !== elements.length || !extents.every(value =>
        value !== null && typeof value === "object" && [value.width, value.height].every(size => Number.isFinite(size) && size > 0))) {
        throw new Error("HTML backend returned invalid picture dimensions.");
      }
      return extents;
    } catch (error) { await reset(); throw error; }
  };
  return {
    measure(pictures: readonly HtmlVisual[], signal?: AbortSignal) {
      const result = pending.then(() => measure(pictures, signal));
      pending = result.then(() => {}, () => {});
      return result;
    },
    async close() { lifetime.abort(); await pending; try { await reset(); } finally { cache.close(); } },
  };
}

export async function measureHtmlPicturesLocally(backend: HtmlCaptureBackend, pictures: readonly HtmlVisual[], signal?: AbortSignal) {
  const session = openHtmlPictureMeasurementsLocally(backend);
  try { return await session.measure(pictures, signal); } finally { await session.close(); }
}

export function htmlPictureMeasurementScript(elements: readonly string[]): string {
  return `(async () => {
    await window.__hypitFrameProgram.prepare([{startFrame:0,endFrameExclusive:1}]);
    const byId = new Map(Array.from(document.querySelectorAll('[data-hypit-element-id]'), element => [element.dataset.hypitElementId, element]));
    return ${JSON.stringify(elements)}.map(id => {
      const element = byId.get(id);
      if (!element) throw new Error('Cannot measure HTML picture ' + id);
      const { width, height } = element.getBoundingClientRect();
      return { width, height };
    });
  })()`;
}

export async function captureHtmlFramesLocally(input: {
  readonly backend: HtmlCaptureBackend;
  readonly request: HtmlFrameRequest;
  readonly options?: LocalHtmlRenderOptions;
}): Promise<readonly Uint8Array[]> {
  const { backend, request, options = {} } = input;
  if (request.frames.length === 0 || request.frames.some(frame => !Number.isSafeInteger(frame)
    || frame < 0 || frame >= request.program.frameCount)) {
    throw new Error("HTML capture requires frames inside the Programme.");
  }
  options.signal?.throwIfAborted();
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

/** Keep a prepared HTML page open for repeated, serialized frame reads. */
export async function openHtmlFrameCaptureLocally(input: {
  readonly backend: HtmlCaptureBackend;
  readonly request: Pick<HtmlRasterRequest, "program" | "picture">;
  readonly options?: LocalHtmlRenderOptions;
}) {
  const { backend, request, options = {} } = input;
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
          || frame < 0 || frame >= request.program.frameCount)) throw new Error("HTML capture requires frames inside the Programme.");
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

export async function renderHtmlFramesLocally(input: {
  readonly backend: HtmlCaptureBackend;
  readonly request: HtmlFrameRequest;
  readonly destination: string;
  readonly options?: LocalHtmlRenderOptions;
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
    const plan = htmlWorkerPlan(options, input.request.frames.length, fps);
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
                throw new Error(`HTML frame ${frame} is outside Programme.`);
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
