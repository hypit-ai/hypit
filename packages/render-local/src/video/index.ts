import { constants } from "node:fs";
import { copyFile, link, mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { addAbortSignal } from "node:stream";
import { buffer } from "node:stream/consumers";
import { chromiumHtmlBackend, inspectChromiumExecutable } from "../chromium/index.js";
import { probeLocalVideoEncoder, type GpuRendererInfo } from "../hardware.js";
import type { LocalWarmRenderWorker } from "../warm-worker.js";
import { captureHtmlFramesLocally, createHtmlSourceFrameIndexReader, createPreparedSourceFrames, openHtmlPictureMeasurementsLocally, openHtmlFrameCaptureLocally,
  remuxAnnexBToMp4, renderHtmlVisualLocally, type HtmlCaptureBackend, type HtmlVisualExecutionTelemetry } from "../index.js";
import type {
  HtmlAudioDeliveryPlan,
  HtmlAudioStemResult,
  HtmlAudioStemsDeliveryPlan,
  HtmlRenderSegmentStore,
  HtmlVideoCapabilities,
  HtmlVideoExecution,
  HtmlVideoExecutionOptions,
  HtmlVideoExecutionReport,
  HtmlVideoExecutionResult,
  HtmlVideoExecutor,
  HtmlVideoDeliveryPlan,
  HtmlVideoRenderer,
  HtmlVideoRendererAvailability,
  HtmlFrameExecutor,
  HtmlFrameCapture,
  HtmlSourceFrames,
  MeasureHtmlPictures,
  HtmlPictureMeasurements,
} from "@hypit/picture-program/video";
import {
  assertLocalAudioProgramExecutable,
  inspectLocalMediaToolchain,
  muxLocalVideo,
  renderAudioProgramLocally,
  resolveLocalAudioFormatSpec,
  resolveLocalMediaToolchain,
  type LocalMediaToolchain,
  type LocalMediaToolchainOptions,
} from "../media/index.js";

async function publishDeliveryFile(source: string, destination: string): Promise<void> {
  try {
    await link(source, destination);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error)
      || (error.code !== "ENOTSUP" && error.code !== "EOPNOTSUPP" && error.code !== "EPERM")) throw error;
    // Some portable drives do not support hard links. Still publish without replacing another file.
    await copyFile(source, destination, constants.COPYFILE_EXCL);
  }
}
export type LocalHtmlVideoTools = LocalMediaToolchainOptions & {
  readonly chromePath?: string;
  readonly remuxCacheRoot?: string;
  readonly warmWorker?: LocalWarmRenderWorker;
  readonly segmentStore?: HtmlRenderSegmentStore;
  readonly onExportStart?: () => void;
  readonly onExportEnd?: () => void;
  readonly onGpuObserved?: (info: GpuRendererInfo) => void;
};

class LocalHtmlVideoExecutor implements HtmlVideoExecutor, HtmlFrameExecutor {
  readonly #media: LocalMediaToolchain;
  readonly #tools: LocalHtmlVideoTools;
  #mediaReady: Promise<void> | undefined;
  #capabilities: Promise<HtmlVideoCapabilities> | undefined;
  #observedGpu: GpuRendererInfo | undefined;
  readonly #chromium: HtmlCaptureBackend | undefined;
  readonly #indexVideoFrames = createHtmlSourceFrameIndexReader();
  readonly #pictureMeasurements = new Map<string, { readonly width: number; readonly height: number }>();
  #sharedMeasurement: ReturnType<typeof openHtmlPictureMeasurementsLocally> | undefined;
  #measurementIdleTimer: ReturnType<typeof setTimeout> | undefined;
  #measurementInFlight = 0;
  #closed = false;

  constructor(tools: LocalHtmlVideoTools) {
    this.#tools = { ...tools };
    this.#media = resolveLocalMediaToolchain(tools);
    this.#chromium = tools.chromePath === undefined ? undefined : chromiumHtmlBackend(tools.chromePath);
  }

  #frameBackend(): HtmlCaptureBackend {
    return this.#chromium ?? chromiumHtmlBackend();
  }

  #ensureSharedMeasurement(): ReturnType<typeof openHtmlPictureMeasurementsLocally> {
    if (this.#measurementIdleTimer !== undefined) {
      clearTimeout(this.#measurementIdleTimer);
      this.#measurementIdleTimer = undefined;
    }
    this.#sharedMeasurement ??= openHtmlPictureMeasurementsLocally(this.#frameBackend());
    return this.#sharedMeasurement;
  }

  #scheduleMeasurementIdleRelease(): void {
    if (this.#measurementIdleTimer !== undefined) {
      clearTimeout(this.#measurementIdleTimer);
      this.#measurementIdleTimer = undefined;
    }
    if (this.#closed || this.#measurementInFlight > 0 || this.#sharedMeasurement === undefined) return;
    this.#measurementIdleTimer = setTimeout(() => {
      this.#measurementIdleTimer = undefined;
      if (this.#measurementInFlight > 0 || this.#sharedMeasurement === undefined) return;
      const old = this.#sharedMeasurement;
      this.#sharedMeasurement = undefined;
      void old.close().catch(() => undefined);
    }, 45_000).unref();
  }

  measurePictures: MeasureHtmlPictures = async (pictures, signal) => {
    if (this.#closed) throw new Error("Local HTML video executor is closed.");
    this.#measurementInFlight += 1;
    try {
      const session = this.#ensureSharedMeasurement();
      return await this.#measure(this.#frameBackend(), pictures, signal, session);
    } finally {
      this.#measurementInFlight = Math.max(0, this.#measurementInFlight - 1);
      this.#scheduleMeasurementIdleRelease();
    }
  };

  /** Share the single host-scoped lazy measurement Chromium across all sessions and exports. */
  async openMeasurements(): Promise<HtmlPictureMeasurements> {
    let closed = false;
    return {
      measure: (pictures, signal) => {
        if (closed) return Promise.reject(new Error("HTML picture measurement session is closed."));
        return this.measurePictures(pictures, signal);
      },
      async close() { closed = true; },
    };
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#measurementIdleTimer !== undefined) {
      clearTimeout(this.#measurementIdleTimer);
      this.#measurementIdleTimer = undefined;
    }
    const old = this.#sharedMeasurement;
    this.#sharedMeasurement = undefined;
    await old?.close().catch(() => undefined);
  }

  async #measure(backend: HtmlCaptureBackend, pictures: Parameters<MeasureHtmlPictures>[0],
    signal: AbortSignal | undefined, session: ReturnType<typeof openHtmlPictureMeasurementsLocally>): ReturnType<MeasureHtmlPictures> {
    signal?.throwIfAborted();
    const versions = new Map(await Promise.all([...new Set(pictures.flatMap(picture =>
      (picture.dependencies ?? []).map(dependency => dependency.resource.address)))].map(async address => {
      const file = await stat(address, { bigint: true });
      return [address, [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":")] as const;
    })));
    const keys = pictures.map(({ setup: _setup, ...picture }) => createHash("sha256")
      .update(JSON.stringify([backend.id, picture, (picture.dependencies ?? []).map(dependency =>
        versions.get(dependency.resource.address))])).digest("hex"));
    const missing = new Map<string, Parameters<MeasureHtmlPictures>[0][number]>();
    const completed = new Map<string, { readonly width: number; readonly height: number }>();
    keys.forEach((key, index) => {
      const cached = this.#pictureMeasurements.get(key);
      if (cached === undefined) missing.set(key, pictures[index]!);
      else {
        completed.set(key, cached);
        this.#pictureMeasurements.delete(key); this.#pictureMeasurements.set(key, cached);
      }
    });
    signal?.throwIfAborted();
    if (missing.size > 0) {
      const extents = await session.measure([...missing.values()], signal);
      [...missing.keys()].forEach((key, index) => {
        const extent = extents[index]!;
        completed.set(key, extent);
        this.#pictureMeasurements.set(key, extent);
        if (this.#pictureMeasurements.size > 2048) this.#pictureMeasurements.delete(this.#pictureMeasurements.keys().next().value!);
      });
    }
    return keys.map(key => ({ ...completed.get(key)! }));
  }

  async observeCapabilities(): Promise<HtmlVideoCapabilities> {
    const base = await (this.#capabilities ??= this.#probeCapabilities());
    if (this.#observedGpu === undefined || base.hardware === undefined) return base;
    return {
      ...base,
      hardware: {
        ...base.hardware,
        gpuRenderer: this.#observedGpu.renderer,
        hardwareGpu: this.#observedGpu.hardwareAccelerated,
      },
    };
  }

  async #probeCapabilities(): Promise<HtmlVideoCapabilities> {
    const check = async (renderer: HtmlVideoRenderer, probe: () => Promise<unknown>): Promise<HtmlVideoRendererAvailability> => {
      try {
        await Promise.all([this.#checkMedia(), probe()]);
        return { renderer, state: "available" };
      } catch (error) {
        return { renderer, state: "unavailable", diagnostic: error instanceof Error ? error.message : String(error) };
      }
    };
    const [chromiumAvailability, probedEncoder] = await Promise.all([
      check("chromium", () => inspectChromiumExecutable(this.#tools.chromePath)),
      this.#checkMedia().then(() => probeLocalVideoEncoder(this.#media.ffmpegPath), () => undefined),
    ]);
    const renderers = [chromiumAvailability];
    const defaultRenderer = renderers.find(option => option.state === "available")?.renderer;
    const hardware = probedEncoder === undefined ? undefined : {
      platform: process.platform,
      videoEncoder: probedEncoder.encoder,
      hardwareEncoder: probedEncoder.hardware,
      ...(this.#observedGpu === undefined ? {} : {
        gpuRenderer: this.#observedGpu.renderer,
        hardwareGpu: this.#observedGpu.hardwareAccelerated,
      }),
    };
    return {
      renderers,
      ...(defaultRenderer === undefined ? {} : { defaultRenderer }),
      ...(hardware === undefined ? {} : { hardware }),
    };
  }

  async prepare(renderer?: HtmlVideoRenderer, signal?: AbortSignal): Promise<HtmlVideoExecution> {
    signal?.throwIfAborted();
    const capabilities = await this.observeCapabilities();
    signal?.throwIfAborted();
    const selected = renderer ?? capabilities.defaultRenderer;
    if (selected === undefined) {
      throw new Error(capabilities.renderers.map(option =>
        option.state === "unavailable" ? `${option.renderer}: ${option.diagnostic}` : option.renderer).join("\n"));
    }
    const option = capabilities.renderers.find(entry => entry.renderer === selected);
    if (option?.state !== "available") {
      throw new Error(`Video renderer ${selected} is unavailable${option === undefined ? "." : `: ${option.diagnostic}`}`);
    }
    const backend = this.#frameBackend();
    return {
      renderer: selected,
      measurePictures: (pictures, measureSignal) => this.measurePictures(pictures, measureSignal),
      execute: (plan, options) => this.#execute(selected, backend, plan, options),
    };
  }

  async #checkMedia(): Promise<void> {
    this.#mediaReady ??= inspectLocalMediaToolchain(this.#media).then((inspection) => {
      if (inspection.state !== "ready") {
        throw new Error(`Local Media toolchain is ${inspection.state}: ${inspection.diagnostic} Install compatible FFmpeg and FFprobe executables or configure their explicit paths.`);
      }
    });
    await this.#mediaReady;
  }

  async capture(request: Parameters<HtmlFrameExecutor["capture"]>[0], signal?: AbortSignal): Promise<Uint8Array> {
    if (request.frames.length !== 1) throw new Error("HTML capture requires one frame.");
    const [frame] = await this.captureFrames(request, signal);
    return frame!;
  }

  async captureFrames(request: Parameters<HtmlFrameExecutor["capture"]>[0], signal?: AbortSignal): Promise<readonly Uint8Array[]> {
    if (request.program.videoSources.length > 0) await this.#checkMedia();
    return await captureHtmlFramesLocally({
      backend: this.#frameBackend(), request, options: {
        ffmpegPath: this.#media.ffmpegPath, ffprobePath: this.#media.ffprobePath,
        ...(this.#tools.remuxCacheRoot === undefined ? {} : { remuxCacheRoot: this.#tools.remuxCacheRoot }),
        indexVideoFrames: this.#indexVideoFrames,
        ...(signal === undefined ? {} : { signal }),
      },
    });
  }

  async openCapture(request: Parameters<NonNullable<HtmlFrameExecutor["openCapture"]>>[0], signal?: AbortSignal): Promise<HtmlFrameCapture> {
    if (request.program.videoSources.length > 0) await this.#checkMedia();
    return await openHtmlFrameCaptureLocally({ backend: this.#frameBackend(), request, options: {
      ffmpegPath: this.#media.ffmpegPath, ffprobePath: this.#media.ffprobePath, indexVideoFrames: this.#indexVideoFrames,
      ...(this.#tools.remuxCacheRoot === undefined ? {} : { remuxCacheRoot: this.#tools.remuxCacheRoot }),
      maxDecodedSourceBytes: 64 * 1024 * 1024, ...(signal === undefined ? {} : { signal }),
    } });
  }

  async openSourceFrames(program: Parameters<NonNullable<HtmlFrameExecutor["openSourceFrames"]>>[0],
    signal: AbortSignal): Promise<HtmlSourceFrames> {
    signal.throwIfAborted();
    await this.#checkMedia();
    const directory = await mkdtemp(join(tmpdir(), "hypit-preview-sources-"));
    try {
      const frames = await createPreparedSourceFrames({
        program, directory, signal, lazy: true,
        selection: [{ startFrame: 0, endFrameExclusive: program.frameCount }],
        artifactPaths: new Map(program.videoSources.map(({ resource }) => [resource.address, resource.address])),
        ffmpegPath: this.#media.ffmpegPath, ffprobePath: this.#media.ffprobePath, maxBytes: 128 * 1024 * 1024,
        indexVideoFrames: this.#indexVideoFrames,
      });
      return {
        read: async (source, frame, requestSignal) => {
          const value = await frames.read(source, frame, requestSignal);
          const readSignal = requestSignal === undefined ? signal : AbortSignal.any([signal, requestSignal]);
          try { return await buffer(addAbortSignal(readSignal, value.stream)); }
          finally { await value.release(); }
        },
        close: async () => {
          try { await frames.close(); }
          finally { await rm(directory, { recursive: true, force: true }); }
        },
      };
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  validateAudio = assertLocalAudioProgramExecutable;

  async executeAudio(plan: HtmlAudioDeliveryPlan, options: HtmlVideoExecutionOptions): Promise<HtmlVideoExecutionResult> {
    options.signal?.throwIfAborted();
    this.validateAudio(plan.audio, plan.range);
    await this.#checkMedia();
    options.signal?.throwIfAborted();
    if (await stat(options.destination).then(() => true, () => false)) {
      throw new Error(`Audio delivery destination already exists: ${options.destination}.`);
    }
    await mkdir(dirname(options.destination), { recursive: true });
    const spec = resolveLocalAudioFormatSpec(plan.format, options.destination, plan.bitrateKbps);
    const directory = await mkdtemp(join(dirname(options.destination), ".hypit-audio-"));
    const tempOutput = join(directory, `delivery${spec.extension}`);
    const startedAt = performance.now();
    this.#tools.onExportStart?.();
    try {
      options.onProgress?.({ phase: "audio" });
      const rendered = await renderAudioProgramLocally({
        program: plan.audio,
        destination: tempOutput,
        format: plan.format,
        ...(plan.bitrateKbps === undefined ? {} : { bitrateKbps: plan.bitrateKbps }),
        ffmpegPath: this.#media.ffmpegPath,
        ...(plan.range === undefined ? {} : { range: plan.range }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      options.signal?.throwIfAborted();
      await publishDeliveryFile(tempOutput, options.destination);
      const elapsedSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
      process.stderr.write(
        `[hypit:export] audio (${spec.codec}) ${rendered.sampleFrames} samples @ ${rendered.sampleRate}Hz in ${elapsedSec.toFixed(2)}s\n`,
      );
      return {
        resource: { ...rendered.resource, address: options.destination },
        execution: {
          renderer: "chromium",
          capture: "audio-only",
          encoder: "audio-only",
          codec: spec.codec,
          hardwareEncoder: false,
        },
      };
    } finally {
      this.#tools.onExportEnd?.();
      await rm(directory, { recursive: true, force: true });
    }
  }

  async executeAudioStems(plan: HtmlAudioStemsDeliveryPlan, options: HtmlVideoExecutionOptions): Promise<HtmlVideoExecutionResult> {
    options.signal?.throwIfAborted();
    if (plan.stems.length === 0) throw new Error("Audio Bus Stems delivery requires at least one Bus.");
    for (const stem of plan.stems) this.validateAudio(stem.program, plan.range);
    await this.#checkMedia();
    options.signal?.throwIfAborted();
    const existing = await stat(options.destination).catch(() => undefined);
    if (existing !== undefined && !existing.isDirectory()) {
      throw new Error(`Audio Bus Stems destination must be a directory, but a file already exists at: ${options.destination}.`);
    }
    const spec = resolveLocalAudioFormatSpec(plan.format, "", plan.bitrateKbps);
    const targets = plan.stems.map(stem => {
      if (stem.bus.length === 0 || /[/\\]/u.test(stem.bus) || stem.bus === "." || stem.bus === "..") {
        throw new Error(`Audio Bus identity "${stem.bus}" cannot be used as a stem filename.`);
      }
      return { stem, filePath: join(options.destination, `${stem.bus}${spec.extension}`) };
    });
    for (const { filePath } of targets) {
      if (await stat(filePath).then(() => true, () => false)) {
        throw new Error(`Audio stem destination already exists: ${filePath}.`);
      }
    }
    await mkdir(options.destination, { recursive: true });
    const directory = await mkdtemp(join(options.destination, ".hypit-stems-"));
    const startedAt = performance.now();
    this.#tools.onExportStart?.();
    const publishedPaths: string[] = [];
    try {
      const totalStems = targets.length;
      options.onProgress?.({ phase: "audio", completedStems: 0, totalStems });
      const staged: { readonly bus: string; readonly name: string; readonly tempPath: string; readonly filePath: string; readonly mediaType: string; readonly size: number }[] = [];
      let completedStems = 0;
      for (const { stem, filePath } of targets) {
        options.signal?.throwIfAborted();
        const tempPath = join(directory, `${stem.bus}${spec.extension}`);
        const rendered = await renderAudioProgramLocally({
          program: stem.program,
          destination: tempPath,
          format: plan.format,
          ...(plan.bitrateKbps === undefined ? {} : { bitrateKbps: plan.bitrateKbps }),
          ffmpegPath: this.#media.ffmpegPath,
          ...(plan.range === undefined ? {} : { range: plan.range }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
        staged.push({ bus: stem.bus, name: stem.name, tempPath, filePath, mediaType: rendered.resource.mediaType, size: rendered.resource.size ?? 0 });
        completedStems += 1;
        options.onProgress?.({ phase: "audio", completedStems, totalStems });
      }
      options.signal?.throwIfAborted();
      const stems: HtmlAudioStemResult[] = [];
      for (const entry of staged) {
        await publishDeliveryFile(entry.tempPath, entry.filePath);
        publishedPaths.push(entry.filePath);
        stems.push({
          bus: entry.bus,
          name: entry.name,
          resource: { address: entry.filePath, mediaType: entry.mediaType, size: entry.size },
        });
      }
      const primary = stems.find(entry => entry.bus === "master") ?? stems[0]!;
      const elapsedSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
      process.stderr.write(
        `[hypit:export] audio-stems (${spec.codec}) ${stems.length} bus(es) in ${elapsedSec.toFixed(2)}s\n`,
      );
      return {
        resource: primary.resource,
        stems,
        execution: {
          renderer: "chromium",
          capture: "audio-only",
          encoder: "audio-only",
          codec: spec.codec,
          hardwareEncoder: false,
        },
      };
    } catch (error) {
      await Promise.allSettled(publishedPaths.map(path => rm(path, { force: true })));
      throw error;
    } finally {
      this.#tools.onExportEnd?.();
      await rm(directory, { recursive: true, force: true });
    }
  }

  async #execute(renderer: HtmlVideoRenderer, backend: HtmlCaptureBackend, plan: HtmlVideoDeliveryPlan,
    options: HtmlVideoExecutionOptions): Promise<HtmlVideoExecutionResult> {
    options.signal?.throwIfAborted();
    if (plan.audio !== undefined) this.validateAudio(plan.audio, plan.range);
    await this.#checkMedia();
    options.signal?.throwIfAborted();
    if (await stat(options.destination).then(() => true, () => false)) {
      throw new Error(`Video delivery destination already exists: ${options.destination}.`);
    }
    await mkdir(dirname(options.destination), { recursive: true });
    const format = plan.format ?? "mp4";
    const videoExt = format === "mov-prores4444" ? ".mov" : format === "webm-vp9" ? ".webm" : ".mp4";
    const directory = await mkdtemp(join(dirname(options.destination), ".hypit-html-video-"));
    const visualPath = join(directory, `visual${videoExt}`);
    const rawH264Path = join(directory, "visual.h264");
    const audioPath = join(directory, "audio.wav");
    const outputPath = join(directory, `delivery${videoExt}`);
    this.#tools.onExportStart?.();
    const exportStartedAt = performance.now();
    const renderVisual = async () => {
      const range = plan.visual.range;
      const totalFrames = range === undefined ? plan.visual.program.frameCount : range.endFrameExclusive - range.startFrame;
      let detail: HtmlVisualExecutionTelemetry | undefined;
      const renderOptions = {
        ffmpegPath: this.#media.ffmpegPath,
        ffprobePath: this.#media.ffprobePath,
        format,
        ...(this.#tools.remuxCacheRoot === undefined ? {} : { remuxCacheRoot: this.#tools.remuxCacheRoot }),
        ...(this.#tools.warmWorker === undefined ? {} : { warmWorker: this.#tools.warmWorker }),
        ...(this.#tools.segmentStore === undefined ? {} : { segmentStore: this.#tools.segmentStore }),
        ...(plan.cache === undefined ? {} : { cache: plan.cache }),
        ...(plan.smartRender === undefined ? {} : { smartRender: plan.smartRender }),
        indexVideoFrames: this.#indexVideoFrames,
        onGpuObserved: (info: GpuRendererInfo) => {
          this.#observedGpu = info;
          this.#tools.onGpuObserved?.(info);
        },
        onExecutionDetail: (next: HtmlVisualExecutionTelemetry) => { detail = next; },
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      };
      const capture = (captureBackend: HtmlCaptureBackend) => {
        const onProgress = (frames: { completedFrames: number; totalFrames: number }) =>
          options.onProgress?.({ phase: "visual", attempt: "initial", ...frames });
        onProgress({ completedFrames: 0, totalFrames });
        return renderHtmlVisualLocally({ backend: captureBackend, request: plan.visual, destination: visualPath,
          options: { ...renderOptions, ...(format === "mp4" ? { rawH264Destination: rawH264Path } : {}), onProgress } });
      };
      const visual = await capture(backend);
      const elapsedSec = Math.max(0.001, (performance.now() - exportStartedAt) / 1000);
      const execution: HtmlVideoExecutionReport = {
        renderer,
        capture: detail?.capture ?? "webcodecs",
        encoder: detail?.encoder ?? "webcodecs",
        ...(detail?.codec === undefined ? {} : { codec: detail.codec }),
        hardwareEncoder: detail?.hardwareEncoder ?? false,
        ...(detail?.gpuRenderer === undefined ? {} : { gpuRenderer: detail.gpuRenderer }),
        ...(detail?.hardwareGpu === undefined ? {} : { hardwareGpu: detail.hardwareGpu }),
        throughputFps: Number((totalFrames / elapsedSec).toFixed(2)),
        ...(detail?.timings === undefined ? {} : { timings: detail.timings }),
        ...(detail?.fallbackReason === undefined ? {} : { fallbackReason: detail.fallbackReason }),
      };
      const timingSummary = execution.timings === undefined
        ? ""
        : ` · decode=${execution.timings.decodeMs}ms`
          + `${execution.timings.decoderMode && execution.timings.decoderMode !== "none" ? `(${execution.timings.decoderMode})` : ""}`
          + ` render=${execution.timings.renderMs}ms encode=${execution.timings.encodeMs}ms`
          + ` tierC=${execution.timings.tierCFrames}`
          + `${execution.timings.tierCSpawns ? `(${execution.timings.tierCSpawns}p)` : ""}`
          + `${execution.timings.decoderResets !== undefined ? ` resets=${execution.timings.decoderResets}` : ""}`
          + `${execution.timings.peakSurfaces !== undefined && execution.timings.peakSurfaces > 0 ? ` surf=${execution.timings.peakSurfaces}` : ""}`
          + `${execution.timings.htmlLeafRasterizations !== undefined && execution.timings.htmlLeafRasterizations > 0 ? ` htmlRast=${execution.timings.htmlLeafRasterizations}` : ""}`
          + `${execution.timings.cachedSegmentFrames !== undefined && execution.timings.cachedSegmentFrames > 0 ? ` cached=${execution.timings.cachedSegmentFrames}f` : ""}`
          + `${execution.timings.subtreeCacheHits !== undefined && execution.timings.subtreeCacheHits > 0 ? ` subtreeHits=${execution.timings.subtreeCacheHits}` : ""}`
          + `${execution.timings.passthroughFrames !== undefined && execution.timings.passthroughFrames > 0 ? ` copy=${execution.timings.passthroughFrames}f` : ""}`
          + `${execution.timings.parallelWorkers !== undefined && execution.timings.parallelWorkers > 1 ? ` workers=${execution.timings.parallelWorkers}` : ""}`;
      const encSummary = `${execution.encoder}(${execution.hardwareEncoder ? "hw" : "sw"}${execution.codec ? `:${execution.codec}` : ""})`;
      const gpuSummary = execution.gpuRenderer ? ` · gpu=${execution.gpuRenderer}` : "";
      const fallbackSummary = execution.fallbackReason ? ` · fallback=${execution.fallbackReason}` : "";
      process.stderr.write(
        `[hypit:export] ${totalFrames}f in ${elapsedSec.toFixed(1)}s (${execution.throughputFps} fps) · ${execution.capture} ${encSummary}${gpuSummary}${timingSummary}${fallbackSummary}\n`,
      );
      return { visual, execution, colorimetry: detail?.colorimetry };
    };
    try {
      let audioPending = plan.audio !== undefined;
      const [{ visual, execution, colorimetry }, audio] = await Promise.all([
        renderVisual().then(value => {
          if (audioPending) options.onProgress?.({ phase: "audio" });
          return value;
        }),
        plan.audio === undefined ? Promise.resolve(undefined) : renderAudioProgramLocally({
          program: plan.audio,
          destination: audioPath,
          format: format === "mov-prores4444" ? "wav-24" : "wav-16",
          ffmpegPath: this.#media.ffmpegPath,
          ...(plan.range === undefined ? {} : { range: plan.range }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        }).then(value => {
          audioPending = false;
          return value;
        }),
      ]);
      options.signal?.throwIfAborted();
      options.onProgress?.({ phase: "mux" });
      let result: import("@hypit/media").MediaResource;
      if (visual.resource.mediaType === "video/h264") {
        // Single-pass FFmpeg mux: combines Annex-B H.264 (+ observed colorimetry VUI + CFR timestamps) and optional audio directly into faststart MP4.
        await remuxAnnexBToMp4({
          h264Path: visual.resource.address,
          ...(audio === undefined ? {} : { audioPath: audio.resource.address }),
          destination: outputPath,
          frameRate: visual.frameRate,
          ...(colorimetry === undefined ? {} : { colorimetry }),
          ffmpegPath: this.#media.ffmpegPath,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
        const info = await stat(outputPath);
        result = { address: outputPath, mediaType: "video/mp4", size: info.size };
      } else if (audio === undefined) {
        // Visual path already emitted a final faststart container with no audio track: zero-copy rename.
        await rename(visual.resource.address, outputPath);
        const info = await stat(outputPath);
        result = { address: outputPath, mediaType: visual.resource.mediaType, size: info.size };
      } else {
        result = await muxLocalVideo({
          visual,
          format,
          audio,
          destination: outputPath,
          ffmpegPath: this.#media.ffmpegPath,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
      }
      options.signal?.throwIfAborted();
      await publishDeliveryFile(outputPath, options.destination);
      return { resource: { ...result, address: options.destination }, execution };
    } finally {
      this.#tools.onExportEnd?.();
      await rm(directory, { recursive: true, force: true });
    }
  }
}

export type LocalHtmlVideoExecutorHandle = HtmlVideoExecutor & HtmlFrameExecutor & {
  close(): Promise<void>;
};

export function createLocalHtmlVideoExecutor(tools: LocalHtmlVideoTools = {}): LocalHtmlVideoExecutorHandle {
  return new LocalHtmlVideoExecutor(tools);
}
