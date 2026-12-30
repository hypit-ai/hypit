import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeCanonicalVideoTiming,
  isFatalGpuRenderError,
  type PictureFrameRequest,
  type PictureFrameSpan,
  type PictureRasterRequest,
  type PictureOutputColorimetry,
  type RenderedVisual,
} from "@hypit/picture-program";
import {
  supportsWebCodecsEncodedH264,
  videoDeliveryFormatSpec,
  type PictureVideoEncoder,
  type PictureVideoFormat,
} from "@hypit/picture-program/video";
import {
  colorimetryKey,
  concatMediaSegmentsLosslessly,
  extractPassthroughMp4Segment,
  planDeliveryExecution,
  type DeliveryExecutionPlan,
} from "./execution-plan.js";
import {
  buildRawRgbaFfmpegArgs,
  mergeExecutionTimings,
} from "./execution-timings.js";
import {
  buildLocalVideoFormatEncoderArgs,
  probeLocalFfmpegEncoderAvailable,
  probeLocalHevcEncoder,
  probeLocalVideoEncoder,
  type GpuRendererInfo,
} from "./hardware.js";
import { mediaProcessEnv } from "./media/process-env.js";
import { terminateLocalChildGracefully } from "./process-tree.js";
import { openStaged, withStagedPictureProgram } from "./staged-program.js";
import { renderPictureStillDeliveryLocally, type RenderedStillOutput } from "./still-delivery.js";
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
import { computeClosedGopFrames, encodeWebCodecsH264Chunk, remuxAnnexBToMp4 } from "./webcodecs-chunk.js";

export { openStaged, renderPictureStillDeliveryLocally, remuxAnnexBToMp4 };
export type { RenderedStillOutput };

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

export function isWebCodecsUnavailableError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "WebCodecsUnavailableError") return true;
  return /^(?:WebCodecs|All WebCodecs)\b/u.test(error.message);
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
  if (input.format === "png" || input.format === "jpg") {
    throw new Error(`Still image format "${input.format}" cannot run through Sink B raw-rgba export.`);
  }
  const encoderArgs = buildLocalVideoFormatEncoderArgs({
    format: input.format,
    alpha: input.request.picture.alpha,
    quality: input.request.quality,
    width,
    height,
    fps,
    frameRate: input.request.program.frameRate,
    encoder: input.encoder,
    ...(input.gopFrames === undefined ? {} : { gopFrames: input.gopFrames }),
    ...(input.options.loop === undefined ? {} : { loop: input.options.loop }),
    ...(input.faststart === undefined ? {} : { faststart: input.faststart }),
    ...(input.threads === undefined ? {} : { threads: input.threads }),
    ...(input.videoTrackTimescale === undefined ? {} : { videoTrackTimescale: input.videoTrackTimescale }),
  });
  const mediaType = encoderArgs.mediaType;
  const resolvedEncoder = encoderArgs.encoder;

  const ffmpeg = spawn(
    input.options.ffmpegPath ?? "ffmpeg",
    buildRawRgbaFfmpegArgs({
      inputArgs: encoderArgs.inputArgs,
      outputArgs: encoderArgs.outputArgs,
      packBitDepth,
      width,
      height,
      frameRate: input.request.program.frameRate,
      frameCount,
      destination: input.destination,
    }),
    { stdio: ["pipe", "ignore", "pipe"], windowsHide: true, env: mediaProcessEnv() },
  );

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
      codec: encoderArgs.codec,
      hardwareEncoder: input.hardwareEncoder,
      ...(timings === undefined ? {} : { timings }),
      ...(gpuInfo === undefined ? {} : {
        ...(gpuInfo.backend === undefined ? {} : { gpuBackend: gpuInfo.backend }),
        ...(gpuInfo.backendReason === undefined ? {} : { gpuBackendReason: gpuInfo.backendReason }),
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

/**
 * Render formats that H.264 segments cannot hold (HEVC, ProRes, VP9, alpha, GIF, WebP), and H.264 when
 * the browser has no usable encoder. Uncompressed frames only travel to a browser on this machine.
 */
export async function renderRawVisualLocally(input: {
  readonly backend: PictureWorkerBackend | undefined;
  readonly request: PictureRasterRequest;
  readonly destination: string;
  readonly options: LocalPictureRenderOptions;
  /** Why the browser's own H.264 encoder was not used. */
  readonly encoderFailure?: string;
}): Promise<RenderedVisual> {
  const { options, request, encoderFailure } = input;
  const range = request.range ?? { startFrame: 0, endFrameExclusive: request.program.frameCount };
  const format = options.format ?? "mp4";
  const { alpha } = request.picture;
  const controller = new AbortController();
  const signal = options.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, options.signal]);
  const formatSpec = videoDeliveryFormatSpec(format);
  if (formatSpec.primarySink === "worker-still") {
    throw new Error(`Still image format "${format}" must be executed via renderPictureStillDeliveryLocally.`);
  }
  if (input.backend === undefined || input.backend.clientProfile() === undefined) throw new NoRenderClientError();
  const backend = resolveRawRgbaPictureBackend(input.backend);
  if (backend === undefined || (backend !== input.backend && !(await backend.observeAvailability()).available)) {
    throw new RemoteRawRgbaDisallowedError(encoderFailure === undefined
      ? `REMOTE_RAW_RGBA_DISALLOWED: Delivery format "${format}"${alpha === "straight" ? " (straight alpha)" : ""} requires uncompressed raw-rgba streaming, which is disabled on remote render clients. Use opaque "mp4", "png", "jpg", contact sheets, pure audio, or Smart Render passthrough.`
      : `REMOTE_RAW_RGBA_DISALLOWED: Remote browser WebCodecs H.264 encoding failed (${encoderFailure}); raw-rgba fallback over network is disabled.`);
  }
  const ffmpegPath = options.ffmpegPath ?? "ffmpeg";
  if (
    formatSpec.requiredFfmpegEncoder !== undefined
    && !(await probeLocalFfmpegEncoderAvailable(ffmpegPath, formatSpec.requiredFfmpegEncoder))
  ) {
    throw new Error(`Delivery format "${format}" requires a host FFmpeg compiled with the "${formatSpec.requiredFfmpegEncoder}" encoder.`);
  }

  let primary: { readonly encoder: PictureVideoEncoder; readonly hardware: boolean };
  if (formatSpec.hardwareProbeFamily === "h264") {
    primary = await probeLocalVideoEncoder(ffmpegPath);
  } else if (formatSpec.hardwareProbeFamily === "hevc") {
    const probedHevc = await probeLocalHevcEncoder(ffmpegPath);
    if (probedHevc === undefined) {
      throw new Error('HEVC ("mp4-hevc") delivery requires a host FFmpeg with hardware HEVC or libx265 encoder support.');
    }
    primary = probedHevc;
  } else {
    primary = { encoder: formatSpec.defaultEncoder, hardware: false };
  }

  const totalFrames = range.endFrameExclusive - range.startFrame;
  const encode = async (encoder: PictureVideoEncoder, hardwareEncoder: boolean, fallbackReason: string | undefined) => {
    const run = async (worker: PictureFrameCaptureWorker, staged: StagedPictureProgram) => {
      if (worker.gpuInfo !== undefined) options.onGpuObserved?.(worker.gpuInfo);
      return await runRawRgbaExportChunk({
        worker,
        request: { ...request, range },
        staged,
        destination: input.destination,
        format,
        encoder,
        hardwareEncoder,
        faststart: true,
        ...(formatSpec.usesCanonicalVideoTimescale
          ? { videoTrackTimescale: computeCanonicalVideoTiming(request.program.frameRate).timescale }
          : {}),
        ...(fallbackReason === undefined ? {} : { fallbackReason }),
        options: {
          ...options,
          onProgress: ({ completedFrames }) => options.onProgress?.({ completedFrames, totalFrames }),
        },
        signal,
      });
    };
    const { warmWorker } = options;
    const result = warmWorker !== undefined && backend.id === warmWorker.backend.id
      ? await warmWorker.run(request.program, signal, ({ worker, stage }) => run(worker, stage))
      : await withStagedPictureProgram(request.program, [range], options, async (files) => {
          const worker = await backend.createWorker({ ...request, range }, files, {
            ...options, targetClientId: backend.clientProfile()!.clientId, signal,
          });
          try {
            return await run(worker, files);
          } finally {
            await worker.close().catch(() => undefined);
          }
        });
    options.onProgress?.({ completedFrames: totalFrames, totalFrames });
    options.onExecutionDetail?.(result.detail);
    return result.rendered;
  };

  try {
    return await encode(primary.encoder, primary.hardware, encoderFailure);
  } catch (error) {
    const fallback = formatSpec.softwareFallbackEncoder;
    if (!primary.hardware || fallback === undefined || primary.encoder === fallback || signal.aborted || isFatalGpuRenderError(error)
      || (formatSpec.hardwareProbeFamily !== "h264" && !(await probeLocalFfmpegEncoderAvailable(ffmpegPath, fallback)))) {
      throw error;
    }
    await rm(input.destination, { force: true }).catch(() => undefined);
    const reason = `${primary.encoder} failed, fell back to ${fallback}: ${error instanceof Error ? error.message : String(error)}`;
    return await encode(fallback, false, [encoderFailure, reason].filter(Boolean).join(" | "));
  }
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
  return await withStagedPictureProgram(request.program, selection, options, async (files) => {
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
