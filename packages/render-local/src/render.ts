import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { diffHtmlProgramState, compileHtmlPictureProgram, type HtmlPictureElement, type HtmlVisual, type HtmlFrameRequest, type HtmlRasterRequest, type RenderedVisual } from "@hypit/picture-program";
import type { HtmlVideoEncoder, HtmlVideoFormat } from "@hypit/picture-program/video";
import { CaptureConcurrency, captureBatches, htmlWorkerPlan } from "./concurrency.js";
import { buildLocalH264EncoderArgs, buildLocalVideoFormatEncoderArgs, computeH264TargetBitrate, probeLocalVideoEncoder, type GpuRendererInfo } from "./hardware.js";
import { openLiveStage } from "./live-stage.js";
import { OrderedFrameSink } from "./ordered-frame-sink.js";
import { PreviewSourceCache } from "./preview-sources.js";
import { serveHtmlProgram } from "./server.js";
import { createPreparedSourceFrames } from "./source-frames.js";
import { stageHtmlProgram } from "./stage.js";
import type { HtmlCaptureBackend, HtmlFrameCaptureWorker, LocalHtmlRenderOptions, StagedHtmlProgram } from "./types.js";

const execFileAsync = promisify(execFile);

/**
 * Losslessly mux a raw Annex-B H.264 stream from WebCodecs into a faststart BT.709 MP4 container
 * with exact rational CFR timestamps (~20-50ms, zero re-encoding).
 */
export async function remuxAnnexBToMp4(input: {
  readonly h264Path: string;
  readonly destination: string;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly ffmpegPath: string;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const { numerator, denominator } = input.frameRate;
  const baseArgs = [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
    "-fflags", "+genpts",
    "-r", `${numerator}/${denominator}`,
    "-i", input.h264Path,
    "-an", "-c:v", "copy",
    "-video_track_timescale", String(numerator),
    "-colorspace", "bt709",
    "-color_primaries", "bt709",
    "-color_trc", "bt709",
    "-color_range", "tv",
    "-movflags", "+faststart",
  ];
  const withVui = [
    ...baseArgs,
    "-bsf:v",
    `h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0,setts=pts=N:dts=N:duration=1:time_base=${denominator}/${numerator}`,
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

async function tryZeroCopyWebCodecsExport(input: {
  readonly worker: HtmlFrameCaptureWorker;
  readonly request: HtmlRasterRequest;
  readonly staged: StagedHtmlProgram;
  readonly destination: string;
  readonly options: LocalHtmlRenderOptions;
  readonly signal: AbortSignal;
}): Promise<RenderedVisual> {
  const range = input.request.range ?? { startFrame: 0, endFrameExclusive: input.request.program.frameCount };
  const frameCount = range.endFrameExclusive - range.startFrame;
  const { width, height } = input.request.program.canvas;
  const fps = input.request.program.frameRate.numerator / input.request.program.frameRate.denominator;
  const bitrate = computeH264TargetBitrate(input.request.quality, width, height, fps);
  const gopFrames = Math.max(1, Math.round(fps * 2));
  const token = randomUUID();
  const h264Path = join(input.staged.directory, `export-${token}.h264`);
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

    await remuxAnnexBToMp4({
      h264Path,
      destination: input.destination,
      frameRate: input.request.program.frameRate,
      ffmpegPath: input.options.ffmpegPath ?? "ffmpeg",
      signal: input.signal,
    });

    const gpuInfo = input.worker.gpuInfo;
    const tierCSpawns = Math.max(0, (input.staged.tierCSpawns?.() ?? 0) - tierCSpawnsBefore);
    const timings = summary.timings === undefined
      ? undefined
      : {
          ...summary.timings,
          ...(tierCSpawns > 0 || summary.timings.tierCFrames > 0 ? { tierCSpawns } : {}),
        };
    input.options.onExecutionDetail?.({
      capture: "webcodecs",
      encoder: "webcodecs",
      codec: summary.codec,
      hardwareEncoder: summary.hardwareEncoder,
      ...(timings === undefined ? {} : { timings }),
      ...(summary.encoderFallback === undefined ? {} : { fallbackReason: summary.encoderFallback }),
      ...(gpuInfo === undefined ? {} : {
        gpuRenderer: gpuInfo.renderer,
        hardwareGpu: gpuInfo.hardwareAccelerated,
      }),
    });
    const information = await stat(input.destination);
    return {
      resource: { address: input.destination, mediaType: "video/mp4", size: information.size },
      frameRate: structuredClone(input.request.program.frameRate),
      frameCount,
      width,
      height,
    };
  } catch (error) {
    stream.abort();
    await rm(h264Path, { force: true }).catch(() => undefined);
    await rm(input.destination, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    await rm(h264Path, { force: true }).catch(() => undefined);
  }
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

  const basePlan = htmlWorkerPlan(input.options, frameCount, fps);
  const hardwareGpu = gpuInfo?.hardwareAccelerated === true;
  const gpuWorkerCap = frameCount >= 60 ? 3 : 2;
  const effectiveLimit = hardwareGpu && input.options.workers === undefined
    ? Math.min(basePlan.limit, gpuWorkerCap)
    : basePlan.limit;
  const effectiveAutomatic = hardwareGpu && input.options.workers === undefined ? false : basePlan.automatic;
  const concurrency = new CaptureConcurrency(effectiveLimit, effectiveAutomatic);
  const batches = captureBatches(frameCount, fps, effectiveLimit);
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

export async function renderHtmlVisualLocally(input: {
  readonly backend: HtmlCaptureBackend;
  readonly request: HtmlRasterRequest;
  readonly destination: string;
  readonly options?: LocalHtmlRenderOptions;
}): Promise<RenderedVisual> {
  const range = input.request.range ?? { startFrame: 0, endFrameExclusive: input.request.program.frameCount };
  const effectiveOptions: LocalHtmlRenderOptions = { ...input.options };
  const format = effectiveOptions.format ?? "mp4";
  const canUseWarmWebCodecs = format === "mp4"
    && effectiveOptions.warmWorker !== undefined
    && input.backend.id === effectiveOptions.warmWorker.backend.id
    && input.request.picture.alpha !== "straight"
    && (effectiveOptions.videoEncoder === undefined || effectiveOptions.videoEncoder === "webcodecs");

  let skipWebCodecsReason: string | undefined;
  if (canUseWarmWebCodecs) {
    const controller = new AbortController();
    const signal = effectiveOptions.signal === undefined
      ? controller.signal
      : AbortSignal.any([controller.signal, effectiveOptions.signal]);
    try {
      return await effectiveOptions.warmWorker!.run(input.request.program, signal, async ({ worker, stage }) => {
        if (worker.gpuInfo !== undefined) effectiveOptions.onGpuObserved?.(worker.gpuInfo);
        return await tryZeroCopyWebCodecsExport({
          worker,
          request: input.request,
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

  return await staged(input.request.program, [range], effectiveOptions, async (files) =>
    await renderVisualUnified({
      backend: input.backend,
      request: input.request,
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
    const plan = htmlWorkerPlan(options, input.request.frames.length, fps);
    const concurrency = new CaptureConcurrency(plan.limit, plan.automatic);
    const batches = captureBatches(input.request.frames.length, fps, plan.limit);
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
