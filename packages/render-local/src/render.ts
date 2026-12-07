import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diffHtmlProgramState, compileHtmlPictureProgram, type HtmlPictureElement, type HtmlVisual, type HtmlFrameRequest, type HtmlRasterRequest, type RenderedVisual } from "@hypit/picture-program";
import type { HtmlVideoEncoder } from "@hypit/picture-program/video";
import { CaptureConcurrency, captureBatches, htmlWorkerPlan } from "./concurrency.js";
import { buildLocalH264EncoderArgs, probeLocalVideoEncoder, type GpuRendererInfo } from "./hardware.js";
import { OrderedFrameSink } from "./ordered-frame-sink.js";
import { serveHtmlProgram } from "./server.js";
import { createPreparedSourceFrames } from "./source-frames.js";
import { openPreviewStage } from "./preview-stage.js";
import { PreviewSourceCache } from "./preview-sources.js";
import { stageHtmlProgram } from "./stage.js";
import type { HtmlCaptureBackend, HtmlFrameCaptureWorker, LocalHtmlRenderOptions, StagedHtmlProgram } from "./types.js";

export async function openStaged(program: HtmlRasterRequest["program"], selection: readonly { startFrame: number; endFrameExclusive: number }[],
  options: LocalHtmlRenderOptions, lazy = false, sourceCache?: PreviewSourceCache) {
  const directory = await mkdtemp(join(tmpdir(), "hypit-html-render-"));
  const controller = new AbortController();
  const signal = options.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, options.signal]);
  let server: Awaited<ReturnType<typeof serveHtmlProgram>> | undefined;
  let closeSources: (() => Promise<void>) | undefined;
  let sourceFailure: { readonly error: unknown } | undefined;
  const diagnostic = (error: unknown) => sourceFailure === undefined ? error : sourceFailure.error;
  const close = async () => {
    controller.abort();
    try {
      if (server === undefined) await closeSources?.();
      else await server.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  try {
    const files = await stageHtmlProgram(program, directory, selection, lazy ? "reference" : "copy");
    signal.throwIfAborted();
    const sourceFormat = options.sourceFormat ?? "png";
    const sourceFrames = program.videoSources.length === 0 ? undefined : createPreparedSourceFrames({
      program,
      selection,
      lazy,
      format: sourceFormat,
      artifactPaths: files.artifactPaths,
      directory: join(directory, "decoded"),
      ffmpegPath: options.ffmpegPath ?? "ffmpeg",
      ffprobePath: options.ffprobePath ?? "ffprobe",
      maxBytes: options.maxDecodedSourceBytes ?? 512 * 1024 * 1024,
      ...(files.videoVersions === undefined ? {} : { videoVersions: files.videoVersions }),
      ...(options.indexVideoFrames === undefined ? {} : { indexVideoFrames: options.indexVideoFrames }),
      signal,
    });
    if (sourceFrames !== undefined) {
      void sourceFrames.catch(error => { sourceFailure = { error }; });
      closeSources = async () => { await (await sourceFrames.catch(() => undefined))?.close(); };
    }
    const read = async (source: string, frame: number, requestSignal?: AbortSignal) =>
      (await sourceFrames!).read(source, frame, requestSignal);
    server = await serveHtmlProgram(directory, sourceFrames === undefined ? undefined : {
      read: sourceCache === undefined ? read : await sourceCache.bind(program, read), close: closeSources!,
    }, files.referencedArtifacts);
    signal.throwIfAborted();
    return { ...files, url: server.url, sourceFormat, awaitRawFrame: server.awaitRawFrame, close, diagnostic };
  } catch (error) {
    await close();
    throw diagnostic(error);
  }
}

async function staged<T>(program: HtmlRasterRequest["program"], selection: readonly { startFrame: number; endFrameExclusive: number }[],
  options: LocalHtmlRenderOptions, run: (staged: StagedHtmlProgram) => Promise<T>): Promise<T> {
  const files = await openStaged(program, selection, options);
  try {
    return await run(files);
  } catch (error) {
    throw files.diagnostic(error);
  } finally {
    await files.close();
  }
}

async function runFrameBufferEncodeAttempt(input: {
  readonly backend: Extract<HtmlCaptureBackend, { readonly mode: "frame-buffer" }>;
  readonly request: HtmlRasterRequest;
  readonly staged: StagedHtmlProgram;
  readonly destination: string;
  readonly options: LocalHtmlRenderOptions;
  readonly encoder: HtmlVideoEncoder;
  readonly hardwareEncoder: boolean;
  readonly fallbackReason?: string;
}): Promise<RenderedVisual> {
  const range = input.request.range ?? { startFrame: 0, endFrameExclusive: input.request.program.frameCount };
  const frameCount = range.endFrameExclusive - range.startFrame;
  if (frameCount <= 0) throw new Error("HTML capture frame range is empty.");

  const controller = new AbortController();
  const signal = input.options.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, input.options.signal]);

  // Launch the first worker upfront so we inspect real GPU acceleration & raw-rgba capability before spawning FFmpeg.
  const firstLaunched = performance.now();
  const firstWorker = await input.backend.createWorker(input.request, input.staged, { ...input.options, signal });
  let startupMs = performance.now() - firstLaunched;
  const gpuInfo: GpuRendererInfo | undefined = firstWorker.gpuInfo;
  if (gpuInfo !== undefined) input.options.onGpuObserved?.(gpuInfo);

  const useRawRgba = firstWorker.captureRaw !== undefined && input.staged.awaitRawFrame !== undefined;
  const { width, height } = input.request.program.canvas;
  const fps = input.request.program.frameRate.numerator / input.request.program.frameRate.denominator;
  const encoderArgs = buildLocalH264EncoderArgs({
    encoder: input.encoder,
    quality: input.request.quality,
    width,
    height,
    fps,
  });

  const inputArgs = useRawRgba
    ? [
        "-f", "rawvideo",
        "-pix_fmt", "rgba",
        "-s", `${width}x${height}`,
        "-framerate", `${input.request.program.frameRate.numerator}/${input.request.program.frameRate.denominator}`,
        "-i", "pipe:0",
      ]
    : [
        "-f", "image2pipe",
        "-framerate", `${input.request.program.frameRate.numerator}/${input.request.program.frameRate.denominator}`,
        "-i", "pipe:0",
      ];

  const ffmpeg = spawn(input.options.ffmpegPath ?? "ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    ...encoderArgs.inputArgs,
    ...inputArgs,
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

  // GPU-accelerated capture saturates the hardware encoder with 2-3 workers immediately; software WebGL scales across CPU cores.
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

  const captureFromWorker = async (
    worker: HtmlFrameCaptureWorker,
    frame: number,
    transparent: boolean,
    lastRaw: { bytes: Uint8Array | undefined },
  ): Promise<Uint8Array> => {
    if (useRawRgba && worker.captureRaw !== undefined && input.staged.awaitRawFrame !== undefined) {
      const token = randomUUID();
      const uploadUrl = new URL(`/__hypit_capture/${token}`, input.staged.url).href;
      const result = await worker.captureRaw(frame, transparent, uploadUrl, signal);
      if (result.repeated && lastRaw.bytes !== undefined) {
        return lastRaw.bytes;
      }
      const bytes = await input.staged.awaitRawFrame(token, signal);
      lastRaw.bytes = bytes;
      return bytes;
    }
    return await worker.capture(frame, transparent, signal);
  };

  const launch = (): void => {
    active += 1;
    const reused = prewarmedWorker;
    prewarmedWorker = undefined;
    if (reused === undefined) initializing += 1;
    let stillInitializing = reused === undefined;
    const task = (async () => {
      const launched = performance.now();
      let worker: HtmlFrameCaptureWorker | undefined = reused;
      const lastRaw: { bytes: Uint8Array | undefined } = { bytes: undefined };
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
            const bytes = await captureFromWorker(worker, frame, input.request.picture.alpha === "straight", lastRaw);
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
      capture: useRawRgba ? "raw-rgba" : "frame-buffer",
      encoder: input.encoder,
      hardwareEncoder: input.hardwareEncoder,
      ...(gpuInfo === undefined ? {} : {
        gpuRenderer: gpuInfo.renderer,
        hardwareGpu: gpuInfo.hardwareAccelerated,
      }),
      ...(input.fallbackReason === undefined ? {} : { fallbackReason: input.fallbackReason }),
    });
    const information = await stat(input.destination);
    return {
      resource: { address: input.destination, mediaType: "video/mp4", size: information.size },
      frameRate: structuredClone(input.request.program.frameRate), frameCount,
      width: input.request.program.canvas.width, height: input.request.program.canvas.height,
    };
  } finally {
    if (prewarmedWorker !== undefined) await prewarmedWorker.close().catch(() => undefined);
    signal.removeEventListener("abort", abort);
    if (ffmpeg.exitCode === null && ffmpeg.signalCode === null) ffmpeg.kill("SIGTERM");
  }
}

async function frameBufferVisual(input: {
  readonly backend: Extract<HtmlCaptureBackend, { readonly mode: "frame-buffer" }>;
  readonly request: HtmlRasterRequest;
  readonly staged: StagedHtmlProgram;
  readonly destination: string;
  readonly options: LocalHtmlRenderOptions;
}): Promise<RenderedVisual> {
  const ffmpegPath = input.options.ffmpegPath ?? "ffmpeg";
  const probed = input.options.videoEncoder !== undefined
    ? { encoder: input.options.videoEncoder, hardware: input.options.videoEncoder !== "libx264" }
    : await probeLocalVideoEncoder(ffmpegPath);
  try {
    return await runFrameBufferEncodeAttempt({
      ...input,
      encoder: probed.encoder,
      hardwareEncoder: probed.hardware,
    });
  } catch (error) {
    if (!probed.hardware || input.options.signal?.aborted) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    await rm(input.destination, { force: true }).catch(() => undefined);
    return await runFrameBufferEncodeAttempt({
      ...input,
      encoder: "libx264",
      hardwareEncoder: false,
      fallbackReason: `${probed.encoder} failed, fell back to libx264: ${reason}`,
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
  const effectiveOptions: LocalHtmlRenderOptions = {
    sourceFormat: "rgba",
    ...input.options,
  };
  return await staged(input.request.program, [range], effectiveOptions, async (files) => input.backend.mode === "encoded-stream"
    ? await input.backend.renderVisual(input.request, files, input.destination, {
        ffmpegPath: effectiveOptions.ffmpegPath ?? "ffmpeg", ...effectiveOptions,
      })
    : await frameBufferVisual({ backend: input.backend, request: input.request, staged: files,
        destination: input.destination, options: effectiveOptions }));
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
  if (backend.mode !== "frame-buffer") throw new Error(`HTML backend ${backend.id} cannot measure pictures.`);
  const lifetime = new AbortController(), cache = new PreviewSourceCache(0);
  let files: Awaited<ReturnType<typeof openPreviewStage>> | undefined;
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
      id: `measure-${index}`, kind: "program", spans, slots: [], program, style: [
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
        files = await openPreviewStage(program, { signal: lifetime.signal }, cache);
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
  if (backend.mode !== "frame-buffer") throw new Error(`HTML backend ${backend.id} does not render frame images.`);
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
  if (backend.mode !== "frame-buffer") throw new Error(`HTML backend ${backend.id} does not render frame images.`);
  const lifetime = new AbortController();
  const signal = options.signal === undefined ? lifetime.signal : AbortSignal.any([options.signal, lifetime.signal]);
  const files = await openStaged(request.program, [{ startFrame: 0, endFrameExclusive: request.program.frameCount }],
    { ...options, signal }, true);
  let worker: Awaited<ReturnType<typeof backend.createWorker>>;
  try {
    // A reusable page has no requested frame yet. applyFrame loads each frame's inputs on demand.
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
  if (input.backend.mode !== "frame-buffer") throw new Error(`HTML backend ${input.backend.id} does not render frame images.`);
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
