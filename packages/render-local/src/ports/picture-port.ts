import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CompositorBackendPreference, PictureFrameRequest } from "@hypit/picture-program";
import {
  videoDeliveryFormatSpec,
  type PictureClientDownloadSession,
  type PictureDeliveryOutputFile,
  type PictureFrameCapture,
  type PictureFrameCaptureRequest,
  type PictureRenderSegmentStore,
  type PictureVideoCapabilities,
  type PictureVideoDeliveryPlan,
  type PictureVideoExecution,
  type PictureVideoExecutionOptions,
  type PictureVideoExecutionReport,
  type PictureVideoExecutionResult,
  type PictureVideoRenderer,
  type PictureVideoRendererAvailability,
} from "@hypit/picture-program/video";
import {
  enrichRenderClientProfile,
  type GpuRendererInfo,
  type HostMediaProfile,
  type RenderClientProfile,
} from "../hardware.js";
import type { HostCpuGate, RenderClientGpuGate } from "../hardware-gate.js";
import {
  capturePictureFramesLocally,
  openPictureFrameCaptureLocally,
  renderPictureStillDeliveryLocally,
  renderPictureVisualLocally,
} from "../render.js";
import type { RenderStageRegistry } from "../server.js";
import {
  NO_RENDER_CLIENT_CONNECTED_CODE,
  NoRenderClientError,
  resolveRawRgbaPictureBackend,
  type PictureFrameCaptureFormatOptions,
  type PictureVisualExecutionTelemetry,
  type PictureWorkerBackend,
} from "../types.js";
import type { LocalWarmRenderWorker } from "../warm-worker.js";
import type { AudioExecutor } from "./audio-port.js";
import { prepareClientDownloadSession } from "./client-download.js";
import { buildHardwareProfile, type MediaToolchain } from "./media-port.js";
import { publishDeliveryFile, type ContainerMuxer } from "./muxer-port.js";

/** Port 4: Transport-agnostic GPU picture scheduling, still/video export, and capture. */

function stripImageExtension(filePath: string): string {
  const match = /\.(?:png|jpe?g)$/iu.exec(filePath);
  return match === null ? filePath : filePath.slice(0, match.index);
}

export type PictureExecutor = {
  readonly backend: PictureWorkerBackend | undefined;
  readonly stageRegistry: RenderStageRegistry;
  readonly gpuGate: RenderClientGpuGate;
  clientProfile(): RenderClientProfile | undefined;
  observeCapabilities(): Promise<PictureVideoCapabilities>;
  subscribeCapabilities?(listener: () => void): () => void;
  prepare(renderer?: PictureVideoRenderer, signal?: AbortSignal): Promise<PictureVideoExecution>;
  executeVisual(
    plan: PictureVideoDeliveryPlan,
    options: PictureVideoExecutionOptions,
    renderer?: PictureVideoRenderer,
  ): Promise<PictureVideoExecutionResult>;
  capture(request: PictureFrameRequest, signal?: AbortSignal): Promise<Uint8Array>;
  captureBackgroundFrame(
    request: PictureFrameRequest,
    options?: PictureFrameCaptureFormatOptions & { readonly signal?: AbortSignal },
  ): Promise<Uint8Array>;
  captureFrames(request: PictureFrameRequest, signal?: AbortSignal): Promise<readonly Uint8Array[]>;
  openCapture(
    request: PictureFrameCaptureRequest,
    signal?: AbortSignal,
  ): Promise<PictureFrameCapture>;
  prepareClientDownload(
    plan: PictureVideoDeliveryPlan,
    options?: { readonly clientId?: string; readonly signal?: AbortSignal },
  ): Promise<PictureClientDownloadSession>;
  close(): Promise<void>;
};

export type LocalPictureExecutorOptions = {
  readonly media: MediaToolchain;
  readonly audio: AudioExecutor;
  readonly muxer: ContainerMuxer;
  readonly cpuGate: HostCpuGate;
  readonly gpuGate: RenderClientGpuGate;
  readonly stageRegistry: RenderStageRegistry;
  readonly backend?: PictureWorkerBackend;
  readonly warmWorker?: LocalWarmRenderWorker;
  readonly preferredBackend?: CompositorBackendPreference;
  readonly segmentStore?: PictureRenderSegmentStore;
  readonly onGpuObserved?: (info: GpuRendererInfo) => void;
};

export function createLocalPictureExecutor(options: LocalPictureExecutorOptions): PictureExecutor {
  const { media, audio, muxer, cpuGate, gpuGate, stageRegistry, backend, warmWorker, preferredBackend, segmentStore } = options;
  let observedGpu: GpuRendererInfo | undefined;
  const unsubTopology = backend?.onTopologyChanged?.(() => {
    observedGpu = undefined;
  });

  const recordGpu = (info: GpuRendererInfo) => {
    observedGpu = info;
    options.onGpuObserved?.(info);
  };

  const clientProfile = (): RenderClientProfile | undefined => {
    if (backend === undefined) return undefined;
    return enrichRenderClientProfile(backend.clientProfile(), warmWorker?.gpuInfo ?? observedGpu);
  };

  const requireBackend = (): PictureWorkerBackend => {
    if (backend === undefined || backend.clientProfile() === undefined) throw new NoRenderClientError();
    return backend;
  };

  const observeCapabilities = async (): Promise<PictureVideoCapabilities> => {
    let mediaError: string | undefined;
    let host: HostMediaProfile | undefined;
    try {
      host = await media.hostProfile();
    } catch (error) {
      mediaError = error instanceof Error ? error.message : String(error);
    }

    let availability: PictureVideoRendererAvailability;
    if (mediaError !== undefined) {
      availability = { renderer: "chromium", state: "unavailable", diagnostic: mediaError };
    } else if (backend === undefined) {
      availability = { renderer: "chromium", state: "unavailable", diagnostic: new NoRenderClientError().message };
    } else {
      const check = await backend.observeAvailability();
      availability = check.available
        ? { renderer: "chromium", state: "available" }
        : { renderer: "chromium", state: "unavailable", diagnostic: check.diagnostic };
    }

    const renderers = [availability];
    const defaultRenderer = renderers.find(option => option.state === "available")?.renderer;
    const hardware = host === undefined ? undefined : buildHardwareProfile(host, clientProfile());
    const rawRgbaBackend = resolveRawRgbaPictureBackend(backend);
    const supportsRawRgba = rawRgbaBackend === undefined
      ? false
      : rawRgbaBackend === backend
        ? availability.state === "available"
        : (await rawRgbaBackend.observeAvailability()).available;
    return {
      renderers,
      ...(defaultRenderer === undefined ? {} : { defaultRenderer }),
      ...(hardware === undefined ? {} : { hardware }),
      supportsRawRgba,
    };
  };

  const allowHevcDirectForClient = (): boolean => {
    const profile = clientProfile();
    return profile?.platform !== undefined
      ? profile.platform === "darwin"
      : process.platform === "darwin";
  };

  const acquireGpuExecutionGates = async (input: {
    readonly targetBackend: PictureWorkerBackend | undefined;
    readonly reason: string;
    readonly forceLocalHeadless?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly targetClientId?: string; readonly release: () => void }> => {
    const activeBackend = input.targetBackend;
    const profile = activeBackend?.clientProfile();
    const isLocalHeadless = input.forceLocalHeadless === true
      || activeBackend?.id === "hypit.picture.chromium-local";
    const isLoopback = isLocalHeadless || activeBackend?.locality === "loopback";
    const targetClientId = isLocalHeadless ? undefined : profile?.clientId;
    const releaseCpu = cpuGate.beginPriorityWork(input.reason);
    const releaseGpu = gpuGate.beginExport(input.reason, isLoopback ? undefined : targetClientId);
    let releaseLease: (() => void) | undefined;
    try {
      if (backend?.acquireGpuHibernationLease !== undefined && (isLoopback || targetClientId !== undefined)) {
        releaseLease = await backend.acquireGpuHibernationLease({
          scope: isLoopback ? "loopback" : "client",
          ...(targetClientId === undefined ? {} : { targetClientId }),
          ...(isLocalHeadless || targetClientId === undefined ? {} : { executingClientId: targetClientId }),
          reason: input.reason,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
      }
    } catch (error) {
      releaseGpu();
      releaseCpu();
      throw error;
    }
    let released = false;
    return {
      ...(targetClientId === undefined ? {} : { targetClientId }),
      release: () => {
        if (released) return;
        released = true;
        releaseLease?.();
        releaseGpu();
        releaseCpu();
      },
    };
  };

  const executeStill = async (
    renderer: PictureVideoRenderer,
    plan: PictureVideoDeliveryPlan,
    format: "png" | "jpg",
    execOptions: PictureVideoExecutionOptions,
  ): Promise<PictureVideoExecutionResult> => {
    const activeBackend = requireBackend();
    const formatSpec = videoDeliveryFormatSpec(format);
    const ext = formatSpec.extension;
    const range = plan.visual.range;
    const totalFrames = plan.visual.frames !== undefined
      ? plan.visual.frames.length
      : range === undefined
        ? plan.visual.program.frameCount
        : range.endFrameExclusive - range.startFrame;
    const sheet = plan.sheet;
    const hasImageExt = /\.(?:png|jpe?g)$/iu.test(execOptions.destination);
    const existingDest = await stat(execOptions.destination).catch(() => undefined);
    const destIsDir = existingDest !== undefined ? existingDest.isDirectory() : !hasImageExt;
    if (!hasImageExt && existingDest !== undefined && !existingDest.isDirectory()) {
      throw new Error(`Still-image directory destination already exists as a file: ${execOptions.destination}.`);
    }
    if (hasImageExt && existingDest !== undefined && existingDest.isDirectory()) {
      throw new Error(`Still-image delivery destination is a directory: ${execOptions.destination}.`);
    }

    const perPage = sheet === undefined ? 1 : sheet.columns * sheet.rows;
    const outputCount = sheet === undefined ? totalFrames : Math.ceil(totalFrames / perPage);
    const stem = stripImageExtension(execOptions.destination);
    const targetPaths: string[] = [];
    if (sheet !== undefined) {
      for (let p = 1; p <= outputCount; p += 1) {
        if (destIsDir) {
          targetPaths.push(join(execOptions.destination, `sheet-${String(p).padStart(3, "0")}${ext}`));
        } else if (outputCount === 1) {
          targetPaths.push(execOptions.destination);
        } else {
          targetPaths.push(`${stem}-${String(p).padStart(3, "0")}${ext}`);
        }
      }
    } else {
      for (let i = 0; i < totalFrames; i += 1) {
        const frameNum = plan.stillFrames?.[i]?.frame ?? i;
        if (destIsDir) {
          targetPaths.push(join(execOptions.destination, `frame-${String(frameNum).padStart(6, "0")}${ext}`));
        } else if (totalFrames === 1) {
          targetPaths.push(execOptions.destination);
        } else {
          targetPaths.push(`${stem}-${String(frameNum).padStart(6, "0")}${ext}`);
        }
      }
    }

    for (const targetPath of targetPaths) {
      const existing = await stat(targetPath).catch(() => undefined);
      if (existing !== undefined) {
        if (existing.isDirectory()) {
          throw new Error(`Still-image delivery destination is a directory: ${targetPath}.`);
        }
        if (execOptions.overwrite !== true) {
          throw new Error(`Video delivery destination already exists: ${targetPath}.`);
        }
      }
    }

    const parentDir = destIsDir ? execOptions.destination : dirname(execOptions.destination);
    await mkdir(parentDir, { recursive: true });
    const directory = await mkdtemp(join(parentDir, ".hypit-picture-still-"));
    const exportStartedAt = performance.now();
    const publishedPaths: string[] = [];
    let detail: PictureVisualExecutionTelemetry | undefined;
    let releaseGates: (() => void) | undefined;
    try {
      const gates = await acquireGpuExecutionGates({
        targetBackend: activeBackend,
        reason: "Preempted by still-image export.",
        ...(execOptions.signal === undefined ? {} : { signal: execOptions.signal }),
      });
      releaseGates = gates.release;
      const targetClientId = gates.targetClientId;
      const onProgress = (frames: { completedFrames: number; totalFrames: number }) =>
        execOptions.onProgress?.({ phase: "visual", attempt: "initial", ...frames });
      onProgress({ completedFrames: 0, totalFrames });
      const rendered = await renderPictureStillDeliveryLocally({
        backend: activeBackend,
        request: plan.visual,
        format,
        tempDir: directory,
        ...(plan.stillFrames === undefined ? {} : { stillFrames: plan.stillFrames }),
        ...(sheet === undefined ? {} : { sheet }),
        options: {
          ffmpegPath: media.paths.ffmpegPath,
          ffprobePath: media.paths.ffprobePath,
          format,
          stageRegistry,
          ...(preferredBackend === undefined ? {} : { preferredBackend }),
          ...(media.remuxCacheRoot === undefined ? {} : { remuxCacheRoot: media.remuxCacheRoot }),
          ...(media.onRemuxWrite === undefined ? {} : { onRemuxWrite: media.onRemuxWrite }),
          allowHevcDirect: allowHevcDirectForClient(),
          ...(targetClientId === undefined ? {} : { targetClientId }),
          ...(warmWorker === undefined ? {} : { warmWorker }),
          ...(segmentStore === undefined ? {} : { segmentStore }),
          ...(plan.cache === undefined ? {} : { cache: plan.cache }),
          onGpuObserved: recordGpu,
          onExecutionDetail: (next: PictureVisualExecutionTelemetry) => { detail = next; },
          onProgress,
          ...(execOptions.signal === undefined ? {} : { signal: execOptions.signal }),
        },
      });
      execOptions.signal?.throwIfAborted();
      if (rendered.length !== targetPaths.length) {
        throw new Error(`Still-image delivery produced ${rendered.length} of ${targetPaths.length} expected file(s).`);
      }

      const outputs: PictureDeliveryOutputFile[] = [];
      for (let i = 0; i < rendered.length; i += 1) {
        const entry = rendered[i]!;
        const targetPath = targetPaths[i]!;
        await publishDeliveryFile(entry.path, targetPath, execOptions.overwrite === true);
        if (execOptions.overwrite !== true) publishedPaths.push(targetPath);
        outputs.push({
          resource: { address: targetPath, mediaType: entry.mediaType, size: entry.size },
          width: entry.width,
          height: entry.height,
          ...(entry.frame === undefined ? {} : { frame: entry.frame }),
          ...(entry.seconds === undefined ? {} : { seconds: entry.seconds }),
          ...(entry.page === undefined ? {} : { page: entry.page }),
          ...(entry.pages === undefined ? {} : { pages: entry.pages }),
          ...(entry.frames === undefined ? {} : { frames: entry.frames }),
        });
      }

      const elapsedSec = Math.max(0.001, (performance.now() - exportStartedAt) / 1000);
      const execution: PictureVideoExecutionReport = {
        renderer,
        capture: detail?.capture ?? "frame-buffer",
        encoder: detail?.encoder ?? formatSpec.defaultEncoder,
        ...(detail?.codec === undefined ? {} : { codec: detail.codec }),
        hardwareEncoder: false,
        ...(detail?.gpuBackend === undefined ? {} : { gpuBackend: detail.gpuBackend }),
        ...(detail?.gpuBackendReason === undefined ? {} : { gpuBackendReason: detail.gpuBackendReason }),
        ...(detail?.gpuRenderer === undefined ? {} : { gpuRenderer: detail.gpuRenderer }),
        ...(detail?.hardwareGpu === undefined ? {} : { hardwareGpu: detail.hardwareGpu }),
        throughputFps: Number((totalFrames / elapsedSec).toFixed(2)),
        ...(detail?.timings === undefined ? {} : { timings: detail.timings }),
      };
      const kindTag = sheet !== undefined
        ? `sheet ${sheet.columns}x${sheet.rows} (${outputs.length}p)`
        : `still (${outputs.length} file${outputs.length === 1 ? "" : "s"})`;
      const gpuSummary = execution.gpuRenderer
        ? ` · gpu=${execution.gpuRenderer}${execution.gpuBackend ? `(${execution.gpuBackend})` : ""}`
        : "";
      process.stderr.write(
        `[hypit:export] ${kindTag} ${totalFrames}f in ${elapsedSec.toFixed(2)}s (${execution.throughputFps} fps) · ${execution.encoder}${gpuSummary}\n`,
      );
      return {
        resource: outputs[0]!.resource,
        outputs,
        execution,
      };
    } catch (error) {
      await Promise.allSettled(publishedPaths.map(path => rm(path, { force: true })));
      throw error;
    } finally {
      releaseGates?.();
      await rm(directory, { recursive: true, force: true });
    }
  };

  const executeVisual = async (
    plan: PictureVideoDeliveryPlan,
    execOptions: PictureVideoExecutionOptions,
    renderer: PictureVideoRenderer = "chromium",
  ): Promise<PictureVideoExecutionResult> => {
    execOptions.signal?.throwIfAborted();
    if (plan.audio !== undefined) audio.validateAudio(plan.audio, plan.range);
    await media.checkReady();
    execOptions.signal?.throwIfAborted();
    const format = plan.format ?? "mp4";
    const formatSpec = videoDeliveryFormatSpec(format);
    if (formatSpec.kind === "still-image") {
      return await executeStill(renderer, plan, format as "png" | "jpg", execOptions);
    }
    const existingDest = await stat(execOptions.destination).catch(() => undefined);
    if (existingDest !== undefined) {
      if (existingDest.isDirectory()) {
        throw new Error(`Video delivery destination is a directory: ${execOptions.destination}.`);
      }
      if (execOptions.overwrite !== true) {
        throw new Error(`Video delivery destination already exists: ${execOptions.destination}.`);
      }
    }
    await mkdir(dirname(execOptions.destination), { recursive: true });
    const videoExt = formatSpec.extension;
    const directory = await mkdtemp(join(dirname(execOptions.destination), ".hypit-picture-video-"));
    const visualPath = join(directory, `visual${videoExt}`);
    const audioPath = join(directory, "audio.wav");
    const outputPath = join(directory, `delivery${videoExt}`);
    const exportStartedAt = performance.now();
    const runController = new AbortController();
    const combinedSignal = execOptions.signal === undefined
      ? runController.signal
      : AbortSignal.any([runController.signal, execOptions.signal]);
    let audioAlreadyMuxed = false;
    const effectiveAudio = formatSpec.supportsAudio ? plan.audio : undefined;
    let audioPending = effectiveAudio !== undefined;
    // Start audioTask before beginPriorityWork so materializeAudioFile synchronously claims any
    // matching in-flight prewarm stream before synchronous CPU priority preemption aborts idle streams.
    const audioTask = effectiveAudio === undefined
      ? Promise.resolve(undefined)
      : audio.renderAudio({
          program: effectiveAudio,
          destination: audioPath,
          format: formatSpec.audioFormat ?? "wav-16",
          ...(plan.cache?.scope === undefined ? {} : { cacheScope: plan.cache.scope }),
          ...(plan.range === undefined ? {} : { range: plan.range }),
          signal: combinedSignal,
        }).then(value => {
          audioPending = false;
          return value;
        });
    const forceLocalHeadless = format !== "mp4" || plan.visual.picture.alpha === "straight";
    const audioPathPromise = effectiveAudio !== undefined
      ? audioTask.then(value => value?.resource.address)
      : undefined;
    void audioPathPromise?.catch(() => undefined);

    let releaseGates: (() => void) | undefined;
    let targetClientId: string | undefined;

    const renderVisual = async () => {
      const range = plan.visual.range;
      const totalFrames = range === undefined ? plan.visual.program.frameCount : range.endFrameExclusive - range.startFrame;
      let detail: PictureVisualExecutionTelemetry | undefined;
      const onProgress = (frames: { completedFrames: number; totalFrames: number }) =>
        execOptions.onProgress?.({ phase: "visual", attempt: "initial", ...frames });
      onProgress({ completedFrames: 0, totalFrames });
      const visual = await renderPictureVisualLocally({
        ...(backend === undefined ? {} : { backend }),
        request: plan.visual,
        destination: visualPath,
        options: {
          ffmpegPath: media.paths.ffmpegPath,
          ffprobePath: media.paths.ffprobePath,
          format,
          stageRegistry,
          ...(preferredBackend === undefined ? {} : { preferredBackend }),
          ...(plan.loop === undefined ? {} : { loop: plan.loop }),
          ...(audioPathPromise === undefined ? {} : { audioPathPromise, onAudioMuxed: () => { audioAlreadyMuxed = true; } }),
          ...(media.remuxCacheRoot === undefined ? {} : { remuxCacheRoot: media.remuxCacheRoot }),
          ...(media.onRemuxWrite === undefined ? {} : { onRemuxWrite: media.onRemuxWrite }),
          allowHevcDirect: allowHevcDirectForClient(),
          ...(targetClientId === undefined ? {} : { targetClientId }),
          ...(warmWorker === undefined ? {} : { warmWorker }),
          ...(segmentStore === undefined ? {} : { segmentStore }),
          ...(plan.cache === undefined ? {} : { cache: plan.cache }),
          ...(plan.smartRender === undefined ? {} : { smartRender: plan.smartRender }),
          muxer,
          onGpuObserved: recordGpu,
          onExecutionDetail: (next: PictureVisualExecutionTelemetry) => { detail = next; },
          onProgress,
          signal: combinedSignal,
        },
      });
      const elapsedSec = Math.max(0.001, (performance.now() - exportStartedAt) / 1000);
      const execution: PictureVideoExecutionReport = {
        renderer,
        capture: detail?.capture ?? "webcodecs",
        encoder: detail?.encoder ?? "webcodecs",
        ...(detail?.codec === undefined ? {} : { codec: detail.codec }),
        hardwareEncoder: detail?.hardwareEncoder ?? false,
        ...(detail?.gpuBackend === undefined ? {} : { gpuBackend: detail.gpuBackend }),
        ...(detail?.gpuBackendReason === undefined ? {} : { gpuBackendReason: detail.gpuBackendReason }),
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
          + `${execution.timings.decoderResets !== undefined ? ` resets=${execution.timings.decoderResets}` : ""}`
          + `${execution.timings.peakSurfaces !== undefined && execution.timings.peakSurfaces > 0 ? ` surf=${execution.timings.peakSurfaces}` : ""}`
          + `${execution.timings.leafRasterizations !== undefined && execution.timings.leafRasterizations > 0 ? ` leafRast=${execution.timings.leafRasterizations}` : ""}`
          + `${execution.timings.cachedSegmentFrames !== undefined && execution.timings.cachedSegmentFrames > 0 ? ` cached=${execution.timings.cachedSegmentFrames}f` : ""}`
          + `${execution.timings.passthroughFrames !== undefined && execution.timings.passthroughFrames > 0 ? ` copy=${execution.timings.passthroughFrames}f` : ""}`;
      const encSummary = `${execution.encoder}(${execution.hardwareEncoder ? "hw" : "sw"}${execution.codec ? `:${execution.codec}` : ""})`;
      const gpuSummary = execution.gpuRenderer
        ? ` · gpu=${execution.gpuRenderer}${execution.gpuBackend ? `(${execution.gpuBackend})` : ""}`
        : "";
      const fallbackSummary = execution.fallbackReason ? ` · fallback=${execution.fallbackReason}` : "";
      process.stderr.write(
        `[hypit:export] ${totalFrames}f in ${elapsedSec.toFixed(1)}s (${execution.throughputFps} fps) · ${execution.capture} ${encSummary}${gpuSummary}${timingSummary}${fallbackSummary}\n`,
      );
      return { visual, execution };
    };

    try {
      const gates = await acquireGpuExecutionGates({
        targetBackend: backend,
        reason: "Preempted by active video export.",
        forceLocalHeadless,
        signal: combinedSignal,
      });
      releaseGates = gates.release;
      targetClientId = gates.targetClientId;
      const [{ visual, execution }, audioResult] = await Promise.all([
        renderVisual().then(value => {
          if (audioPending) execOptions.onProgress?.({ phase: "audio" });
          return value;
        }, (error) => {
          runController.abort(error);
          throw error;
        }),
        audioTask,
      ]);
      execOptions.signal?.throwIfAborted();
      execOptions.onProgress?.({ phase: "mux" });
      if (audioAlreadyMuxed || audioResult === undefined) {
        const info = await stat(visual.resource.address);
        await publishDeliveryFile(visual.resource.address, execOptions.destination, execOptions.overwrite === true);
        return { resource: { ...visual.resource, size: info.size, address: execOptions.destination }, execution };
      }
      const result = await muxer.muxVideoAudio({
        visual,
        format,
        audio: audioResult,
        destination: outputPath,
        ...(execOptions.signal === undefined ? {} : { signal: execOptions.signal }),
      });
      execOptions.signal?.throwIfAborted();
      await publishDeliveryFile(outputPath, execOptions.destination, execOptions.overwrite === true);
      return { resource: { ...result, address: execOptions.destination }, execution };
    } catch (error) {
      runController.abort(error);
      throw error;
    } finally {
      await audioTask.catch(() => undefined);
      releaseGates?.();
      await rm(directory, { recursive: true, force: true });
    }
  };

  return {
    backend,
    stageRegistry,
    gpuGate,
    clientProfile,
    observeCapabilities,
    subscribeCapabilities(listener) {
      return backend?.onTopologyChanged?.(listener) ?? (() => {});
    },
    async prepare(renderer, signal) {
      signal?.throwIfAborted();
      const backendCheck = backend === undefined ? undefined : await backend.observeAvailability();
      signal?.throwIfAborted();
      if (backend === undefined || (!backendCheck!.available && backendCheck!.code === NO_RENDER_CLIENT_CONNECTED_CODE)) {
        await media.checkReady();
        signal?.throwIfAborted();
        const selected = renderer ?? "chromium";
        if (selected !== "chromium") {
          throw new Error(`Video renderer ${selected} is unavailable.`);
        }
        return {
          renderer: selected,
          execute: (plan, execOptions) => executeVisual(plan, execOptions, selected),
        };
      }
      const capabilities = await observeCapabilities();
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
      return {
        renderer: selected,
        execute: (plan, execOptions) => executeVisual(plan, execOptions, selected),
      };
    },
    executeVisual,
    async capture(request, signal) {
      if (request.frames.length !== 1) throw new Error("Picture capture requires one frame.");
      const [frame] = await this.captureFrames(request, signal);
      return frame!;
    },
    async captureBackgroundFrame(request, captureOptions = {}) {
      if (request.frames.length !== 1) throw new Error("Background picture capture requires one frame.");
      const frame = request.frames[0]!;
      if (!Number.isSafeInteger(frame) || frame < 0 || frame >= request.program.frameCount) {
        throw new Error("Background picture capture requires a frame inside the Programme.");
      }
      const callerSignal = captureOptions.signal;
      callerSignal?.throwIfAborted();
      const activeBackend = requireBackend();
      if (request.program.videoSources.length > 0) await media.checkReady();
      const format = captureOptions.format ?? "jpg";
      const quality = captureOptions.quality ?? 0.85;
      if (warmWorker === undefined) {
        const [captured] = await capturePictureFramesLocally({
          backend: activeBackend,
          request,
          options: {
            ffmpegPath: media.paths.ffmpegPath,
            ffprobePath: media.paths.ffprobePath,
            stageRegistry,
            ...(preferredBackend === undefined ? {} : { preferredBackend }),
            ...(media.remuxCacheRoot === undefined ? {} : { remuxCacheRoot: media.remuxCacheRoot }),
            allowHevcDirect: allowHevcDirectForClient(),
            ...(callerSignal === undefined ? {} : { signal: callerSignal }),
          },
        });
        return captured!;
      }
      while (true) {
        callerSignal?.throwIfAborted();
        const clientId = activeBackend.clientProfile()?.clientId;
        await gpuGate.waitForBackgroundWindow(callerSignal, clientId);
        callerSignal?.throwIfAborted();
        const preemptController = new AbortController();
        let preempted = false;
        const unsubscribePreempt = gpuGate.onPreempt((reason, detail) => {
          if (detail?.clientId === undefined || clientId === undefined || detail.clientId === clientId) {
            preempted = true;
            preemptController.abort(new DOMException(reason, "AbortError"));
          }
        });
        const attemptSignal = callerSignal === undefined
          ? preemptController.signal
          : AbortSignal.any([callerSignal, preemptController.signal]);
        try {
          return await warmWorker.run(
            request.program,
            attemptSignal,
            async ({ worker }) => {
              return await worker.capture(frame, request.picture.alpha === "straight", attemptSignal, { format, quality });
            },
            clientId === undefined ? undefined : { targetClientId: clientId },
          );
        } catch (error) {
          if (preempted && !callerSignal?.aborted) {
            continue;
          }
          throw error;
        } finally {
          unsubscribePreempt();
        }
      }
    },
    async captureFrames(request, signal) {
      const activeBackend = requireBackend();
      if (request.program.videoSources.length > 0) await media.checkReady();
      const gates = await acquireGpuExecutionGates({
        targetBackend: activeBackend,
        reason: "Preempted by picture frame capture.",
        ...(signal === undefined ? {} : { signal }),
      });
      try {
        return await capturePictureFramesLocally({
          backend: activeBackend,
          request,
          options: {
            ffmpegPath: media.paths.ffmpegPath,
            ffprobePath: media.paths.ffprobePath,
            stageRegistry,
            ...(preferredBackend === undefined ? {} : { preferredBackend }),
            ...(media.remuxCacheRoot === undefined ? {} : { remuxCacheRoot: media.remuxCacheRoot }),
            ...(media.onRemuxWrite === undefined ? {} : { onRemuxWrite: media.onRemuxWrite }),
            allowHevcDirect: allowHevcDirectForClient(),
            ...(gates.targetClientId === undefined ? {} : { targetClientId: gates.targetClientId }),
            ...(signal === undefined ? {} : { signal }),
          },
        });
      } finally {
        gates.release();
      }
    },
    async openCapture(request, signal) {
      const activeBackend = requireBackend();
      if (request.program.videoSources.length > 0) await media.checkReady();
      if (request.priority === "background") {
        // Low-priority Studio timeline/component thumbnail capture: never acquire `gpu.lease`
        // (which would hibernate Studio's own foreground preview for the 15s idle window),
        // and yield cleanly to active exports via `gpuGate.waitForBackgroundWindow`.
        const targetClientId = activeBackend.clientProfile()?.clientId;
        await gpuGate.waitForBackgroundWindow(signal, targetClientId);
        signal?.throwIfAborted();
        const opened = await openPictureFrameCaptureLocally({
          backend: activeBackend,
          request,
          options: {
            ffmpegPath: media.paths.ffmpegPath,
            ffprobePath: media.paths.ffprobePath,
            stageRegistry,
            ...(preferredBackend === undefined ? {} : { preferredBackend }),
            allowHevcDirect: allowHevcDirectForClient(),
            ...(targetClientId === undefined ? {} : { targetClientId }),
            ...(media.remuxCacheRoot === undefined ? {} : { remuxCacheRoot: media.remuxCacheRoot }),
            ...(media.onRemuxWrite === undefined ? {} : { onRemuxWrite: media.onRemuxWrite }),
            ...(signal === undefined ? {} : { signal }),
          },
        });
        return {
          async captureFrames(frames, batchSignal) {
            const callSignal = signal === undefined
              ? batchSignal
              : batchSignal === undefined
                ? signal
                : AbortSignal.any([signal, batchSignal]);
            await gpuGate.waitForBackgroundWindow(callSignal, targetClientId);
            callSignal?.throwIfAborted();
            return await opened.captureFrames(frames, batchSignal);
          },
          close: opened.close,
        };
      }

      const gates = await acquireGpuExecutionGates({
        targetBackend: activeBackend,
        reason: "Preempted by picture capture session.",
        ...(signal === undefined ? {} : { signal }),
      });
      const onSignalAbort = () => {
        gates.release();
      };
      signal?.addEventListener("abort", onSignalAbort, { once: true });
      const releaseAll = () => {
        signal?.removeEventListener("abort", onSignalAbort);
        gates.release();
      };
      if (signal?.aborted) {
        releaseAll();
        signal.throwIfAborted();
      }
      try {
        const opened = await openPictureFrameCaptureLocally({
          backend: activeBackend,
          request,
          options: {
            ffmpegPath: media.paths.ffmpegPath,
            ffprobePath: media.paths.ffprobePath,
            stageRegistry,
            ...(preferredBackend === undefined ? {} : { preferredBackend }),
            allowHevcDirect: allowHevcDirectForClient(),
            ...(gates.targetClientId === undefined ? {} : { targetClientId: gates.targetClientId }),
            ...(media.remuxCacheRoot === undefined ? {} : { remuxCacheRoot: media.remuxCacheRoot }),
            ...(media.onRemuxWrite === undefined ? {} : { onRemuxWrite: media.onRemuxWrite }),
            ...(signal === undefined ? {} : { signal }),
          },
        });
        return {
          captureFrames: opened.captureFrames,
          async close() {
            try {
              await opened.close();
            } finally {
              releaseAll();
            }
          },
        };
      } catch (error) {
        releaseAll();
        throw error;
      }
    },
    prepareClientDownload(plan, dlOptions) {
      return prepareClientDownloadSession(
        {
          media,
          audio,
          muxer,
          gpuGate,
          stageRegistry,
          ...(preferredBackend === undefined ? {} : { preferredBackend }),
          ...(backend === undefined ? {} : { backend }),
          ...(segmentStore === undefined ? {} : { segmentStore }),
          allowHevcDirectForClient,
        },
        plan,
        dlOptions,
      );
    },
    async close() {
      unsubTopology?.();
    },
  };
}
