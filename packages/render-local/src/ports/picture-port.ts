import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CompositorBackendPreference, PictureFrameRequest } from "@hypit/picture-program";
import {
  videoDeliveryFormatSpec,
  type PictureBrowserDeliveryHandle,
  type PictureBrowserDeliverySegment,
  type PictureDeliveryOutputFile,
  type PictureFrameCapture,
  type PictureFrameCaptureRequest,
  type PictureRenderSegmentArtifact,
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
  isWebCodecsUnavailableError,
  renderRawVisualLocally,
} from "../render.js";
import { findDeliverySegment, planDeliveryExecution, type PlanDeliveryExecutionInput } from "../execution-plan.js";
import { mergeExecutionTimings } from "../execution-timings.js";
import { resolveRenderRoute, type RenderRoute } from "../render-route.js";
import { extractPassthroughSegments, renderDeliverySegments } from "../segment-delivery.js";
import type { RenderStageRegistry } from "../server.js";
import {
  NO_RENDER_CLIENT_CONNECTED_CODE,
  NoRenderClientError,
  RemoteRawRgbaDisallowedError,
  resolveRawRgbaPictureBackend,
  type PictureFrameCaptureFormatOptions,
  type PictureVisualExecutionTelemetry,
  type PictureWorkerBackend,
} from "../types.js";
import type { LocalWarmRenderWorker } from "../warm-worker.js";
import type { AudioExecutor } from "./audio-port.js";
import { buildHardwareProfile, type MediaToolchain } from "./media-port.js";
import { publishDeliveryFile, type ContainerMuxer } from "./muxer-port.js";

/** Port 4: Transport-agnostic GPU picture scheduling, still/video export, and capture. */

/** How long an export waits for its browser after the page was closed or reloaded. */
const BROWSER_RETURN_MS = 30_000;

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
  executeForBrowser(
    plan: PictureVideoDeliveryPlan,
    options: Pick<PictureVideoExecutionOptions, "signal" | "onProgress"> & { readonly clientId: string },
  ): Promise<PictureBrowserDeliveryHandle>;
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
  readonly warmWorker: LocalWarmRenderWorker;
  readonly preferredBackend?: CompositorBackendPreference;
  readonly segmentStore: PictureRenderSegmentStore;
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
    return enrichRenderClientProfile(backend.clientProfile(), warmWorker.gpuInfo ?? observedGpu);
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
    /** Browser tab that has to render, when the request came from one. */
    readonly clientId?: string;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly targetClientId?: string; readonly release: () => void }> => {
    const activeBackend = input.targetBackend;
    const profile = input.clientId === undefined
      ? activeBackend?.clientProfile()
      : activeBackend?.clientProfileFor?.(input.clientId);
    if (input.forceLocalHeadless !== true && profile === undefined) throw new NoRenderClientError();
    const isLocalHeadless = input.forceLocalHeadless === true
      || activeBackend?.id === "hypit.picture.chromium-local";
    const isLoopback = isLocalHeadless || profile?.locality === "loopback";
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

  const renderOptions = () => ({
    ffmpegPath: media.paths.ffmpegPath,
    ffprobePath: media.paths.ffprobePath,
    stageRegistry,
    ...(preferredBackend === undefined ? {} : { preferredBackend }),
    ...(media.remuxCacheRoot === undefined ? {} : { remuxCacheRoot: media.remuxCacheRoot }),
    ...(media.onRemuxWrite === undefined ? {} : { onRemuxWrite: media.onRemuxWrite }),
    allowHevcDirect: allowHevcDirectForClient(),
    warmWorker,
    onGpuObserved: recordGpu,
  });

  const clientOption = (clientId: string | undefined) => clientId === undefined ? {} : { clientId };

  /** Resolve once a browser can go on with an export whose browser went away. */
  const awaitSuccessor = async (lost: RenderClientProfile, signal: AbortSignal): Promise<RenderClientProfile> => {
    // A remote movie lives in one browser, so only that browser can continue it. Here any browser can.
    const find = () => lost.locality === "remote"
      ? backend?.clientProfileOfBrowser?.(lost.browserId)
      : backend?.clientProfileFor?.(lost.clientId) ?? backend?.clientProfile();
    return await new Promise((resolve, reject) => {
      const finish = (settle: () => void) => {
        clearTimeout(timer);
        unsubscribe?.();
        signal.removeEventListener("abort", onAbort);
        settle();
      };
      const check = () => {
        const profile = find();
        if (profile !== undefined) finish(() => resolve(profile));
      };
      const onAbort = () => finish(() => reject(signal.reason));
      const timer = setTimeout(() => finish(() => reject(new NoRenderClientError())), BROWSER_RETURN_MS);
      const unsubscribe = backend?.onTopologyChanged?.(check);
      signal.addEventListener("abort", onAbort, { once: true });
      check();
    });
  };

  /** One export's hold on the GPU. Taken when the first frame has to be rendered, released once. */
  const gpuReservation = (input: { readonly reason: string; readonly signal: AbortSignal; readonly client: RenderClientProfile | undefined; readonly clientId?: string }) => {
    let held: ReturnType<typeof acquireGpuExecutionGates> | undefined;
    let { client, clientId } = input;
    const release = () => {
      void held?.then(gates => gates.release(), () => undefined);
      held = undefined;
    };
    return {
      /** Move to the browser that can continue. Rejects with `error` when no browser went away. */
      recover: async (error: unknown): Promise<void> => {
        const gone = client !== undefined && backend?.clientProfileFor?.(client.clientId) === undefined;
        if (client === undefined || !(gone || error instanceof NoRenderClientError || (error instanceof Error && error.name === "AbortError"))) throw error;
        release();
        client = await awaitSuccessor(client, input.signal);
        clientId = clientId === undefined ? undefined : client.clientId;
      },
      reserve: async (options: { readonly forceLocalHeadless?: boolean } = {}): Promise<{ readonly clientId?: string }> => {
        held ??= acquireGpuExecutionGates({
          targetBackend: backend, reason: input.reason, signal: input.signal, ...clientOption(clientId), ...options,
        });
        return clientOption((await held).targetClientId);
      },
      release,
    };
  };

  type H264Part = { readonly path: string; readonly opfsKey?: string; readonly frameCount: number };

  /** Everything an H.264 movie is joined from: lossless copies of project Media, or stored segments. */
  const prepareH264Parts = async (input: {
    readonly plan: PictureVideoDeliveryPlan;
    readonly directory: string;
    readonly signal: AbortSignal;
    readonly gpu: ReturnType<typeof gpuReservation>;
    readonly onProgress: (progress: { readonly completedFrames: number; readonly totalFrames: number }) => void;
    /** Browser that renders and stores this movie's segments. */
    readonly route: RenderRoute;
    /** `host` needs every part as a file. `browser` reads its own segments from its own storage. */
    readonly target: "host" | "browser";
  }): Promise<{
    readonly parts: readonly H264Part[];
    readonly detail: PictureVisualExecutionTelemetry;
    readonly replacedSegments: number;
    readonly colorimetry?: PictureRenderSegmentArtifact["colorimetry"];
    readonly release: () => void;
  }> => {
    const { plan, signal } = input;
    const { program, quality } = plan.visual;
    const { cache } = plan;
    if (cache === undefined) throw new Error("H.264 delivery requires a segment plan.");
    const range = plan.visual.range ?? { startFrame: 0, endFrameExclusive: program.frameCount };
    const request: PlanDeliveryExecutionInput = {
      program, range, quality, segmentStore, cache, signal, ffprobePath: media.paths.ffprobePath,
      ...(input.route.kind === "browser" ? { browserId: input.route.browserId } : {}),
      ...(plan.smartRender === undefined ? {} : { smartRender: plan.smartRender }),
    };
    const execution = await planDeliveryExecution(request);
    if (execution.kind === "passthrough") {
      const paths = await extractPassthroughSegments({
        segments: execution.segments, frameRate: program.frameRate, directory: input.directory, muxer, signal,
      });
      const frames = range.endFrameExclusive - range.startFrame;
      input.onProgress({ completedFrames: frames, totalFrames: frames });
      return {
        parts: paths.map((path, index) => ({ path, frameCount: execution.segments[index]!.frameCount })),
        detail: {
          capture: "stream-copy", encoder: "stream-copy", codec: "h264", hardwareEncoder: false,
          timings: mergeExecutionTimings([], { passthroughFrames: frames }),
        },
        replacedSegments: 0,
        release: () => {},
      };
    }
    const rendered = await renderDeliverySegments({
      segments: execution.segments, plan, scope: cache.scope, store: segmentStore,
      reserveGpu: () => input.gpu.reserve(), recover: error => input.gpu.recover(error),
      findStored: span => findDeliverySegment(request, span), signal, onProgress: input.onProgress,
    });
    try {
      const parts: H264Part[] = [];
      for (const artifact of rendered.artifacts) {
        const { frameCount, location } = artifact;
        if (location.kind === "host-disk") {
          parts.push({ path: location.path, frameCount });
        } else if (input.target === "browser") {
          parts.push({ path: "", opfsKey: location.opfsKey, frameCount });
        } else {
          const path = join(input.directory, `segment-${parts.length}.mp4`);
          if (!await segmentStore.copyFromBrowser(artifact, path, signal)) {
            const missing = new Error("The browser no longer stores part of this movie. Export again to render it.");
            // The page may only be reloading.
            await input.gpu.recover(missing);
            if (!await segmentStore.copyFromBrowser(artifact, path, signal)) throw missing;
          }
          parts.push({ path, frameCount });
        }
      }
      const { colorimetry } = rendered.artifacts[0] ?? {};
      return {
        parts,
        detail: rendered.detail,
        replacedSegments: rendered.replacedSegments,
        ...(colorimetry === undefined ? {} : { colorimetry }),
        release: rendered.release,
      };
    } catch (error) {
      rendered.release();
      throw error;
    }
  };

  const executionReport = (
    renderer: PictureVideoRenderer,
    detail: PictureVisualExecutionTelemetry,
    totalFrames: number,
    startedAt: number,
    replacedSegments: number,
  ): PictureVideoExecutionReport => {
    const seconds = Math.max(0.001, (performance.now() - startedAt) / 1000);
    const { capture, encoder, codec, hardwareEncoder, gpuBackend, gpuBackendReason, gpuRenderer, hardwareGpu, timings, fallbackReason } = detail;
    const execution: PictureVideoExecutionReport = {
      renderer,
      capture,
      encoder,
      hardwareEncoder,
      throughputFps: Number((totalFrames / seconds).toFixed(2)),
      ...(codec === undefined ? {} : { codec }),
      ...(gpuBackend === undefined ? {} : { gpuBackend }),
      ...(gpuBackendReason === undefined ? {} : { gpuBackendReason }),
      ...(gpuRenderer === undefined ? {} : { gpuRenderer }),
      ...(hardwareGpu === undefined ? {} : { hardwareGpu }),
      ...(timings === undefined ? {} : { timings }),
      ...(fallbackReason === undefined ? {} : { fallbackReason }),
      ...(replacedSegments === 0 ? {} : { replacedSegments }),
    };
    const facts = [
      `[hypit:export] ${totalFrames}f in ${seconds.toFixed(1)}s (${execution.throughputFps} fps)`,
      `${capture} ${encoder}(${hardwareEncoder ? "hw" : "sw"}${codec === undefined ? "" : `:${codec}`})`,
      gpuRenderer === undefined ? "" : `gpu=${gpuRenderer}${gpuBackend === undefined ? "" : `(${gpuBackend})`}`,
      timings === undefined ? "" : [
        `decode=${timings.decodeMs}ms${timings.decoderMode === undefined || timings.decoderMode === "none" ? "" : `(${timings.decoderMode})`}`,
        `render=${timings.renderMs}ms encode=${timings.encodeMs}ms`,
        timings.decoderResets === undefined ? "" : `resets=${timings.decoderResets}`,
        (timings.peakSurfaces ?? 0) > 0 ? `surf=${timings.peakSurfaces}` : "",
        (timings.leafRasterizations ?? 0) > 0 ? `leafRast=${timings.leafRasterizations}` : "",
        (timings.cachedSegmentFrames ?? 0) > 0 ? `cached=${timings.cachedSegmentFrames}f` : "",
        (timings.passthroughFrames ?? 0) > 0 ? `copy=${timings.passthroughFrames}f` : "",
      ].filter(Boolean).join(" "),
      replacedSegments === 0 ? "" : `reencoded=${replacedSegments} segments`,
      fallbackReason === undefined ? "" : `fallback=${fallbackReason}`,
    ];
    process.stderr.write(`${facts.filter(Boolean).join(", ")}\n`);
    return execution;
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
        execOptions.onProgress?.({ phase: "visual", ...frames });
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
          warmWorker,
          segmentStore,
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
    const requester = execOptions.clientId === undefined ? undefined : backend?.clientProfileFor?.(execOptions.clientId);
    const client = requester ?? backend?.clientProfile();
    const route = resolveRenderRoute(client);
    const videoExt = formatSpec.extension;
    const directory = await mkdtemp(join(dirname(execOptions.destination), ".hypit-picture-video-"));
    const visualPath = join(directory, `visual${videoExt}`);
    let outputPath = join(directory, `delivery${videoExt}`);
    const exportStartedAt = performance.now();
    const runController = new AbortController();
    const signal = execOptions.signal === undefined
      ? runController.signal
      : AbortSignal.any([runController.signal, execOptions.signal]);
    const range = plan.visual.range ?? { startFrame: 0, endFrameExclusive: plan.visual.program.frameCount };
    const totalFrames = range.endFrameExclusive - range.startFrame;
    const { frameRate } = plan.visual.program;
    const onProgress = (frames: { completedFrames: number; totalFrames: number }) =>
      execOptions.onProgress?.({ phase: "visual", ...frames });

    const effectiveAudio = formatSpec.supportsAudio ? plan.audio : undefined;
    let audioPending = effectiveAudio !== undefined;
    // Start audio before reserving the GPU, so it can take over a matching mixdown that is already streaming.
    const audioTask = effectiveAudio === undefined
      ? Promise.resolve(undefined)
      : audio.renderAudio({
          program: effectiveAudio,
          destination: join(directory, "audio.wav"),
          format: formatSpec.audioFormat ?? "wav-16",
          ...(plan.cache?.scope === undefined ? {} : { cacheScope: plan.cache.scope }),
          ...(plan.range === undefined ? {} : { range: plan.range }),
          signal,
        }).finally(() => { audioPending = false; });
    audioTask.catch(error => runController.abort(error));

    const gpu = gpuReservation({ reason: "Preempted by active video export.", signal, client, ...clientOption(execOptions.clientId) });
    try {
      onProgress({ completedFrames: 0, totalFrames });
      let detail: PictureVisualExecutionTelemetry | undefined;
      let replacedSegments = 0;
      /** Files to join, or one finished picture track in another format. */
      let parts: readonly string[] | undefined;
      let encoderFailure: string | undefined;
      let releaseSegments = () => {};
      if (formatSpec.primarySink === "encoded-h264" && plan.visual.picture.alpha !== "straight") {
        try {
          const prepared = await prepareH264Parts({ plan, directory, signal, onProgress, gpu, route, target: "host" });
          releaseSegments = prepared.release;
          detail = prepared.detail;
          replacedSegments = prepared.replacedSegments;
          parts = prepared.parts.map(part => part.path);
        } catch (error) {
          if (signal.aborted || !isWebCodecsUnavailableError(error) || route.kind === "browser") {
            throw error;
          }
          encoderFailure = error instanceof Error ? error.message : String(error);
        }
      }
      try {
        if (parts === undefined) {
          if (resolveRenderRoute(requester).kind === "browser") throw new RemoteRawRgbaDisallowedError();
          await gpu.reserve({ forceLocalHeadless: true });
          const rendered = await renderRawVisualLocally({
            backend,
            request: plan.visual,
            destination: visualPath,
            ...(encoderFailure === undefined ? {} : { encoderFailure }),
            options: {
              ...renderOptions(),
              format,
              ...(plan.loop === undefined ? {} : { loop: plan.loop }),
              onExecutionDetail: (next: PictureVisualExecutionTelemetry) => { detail = next; },
              onProgress,
              signal,
            },
          });
          parts = [rendered.resource.address];
        }
        gpu.release();
        if (audioPending) execOptions.onProgress?.({ phase: "audio" });
        const audioPath = (await audioTask)?.resource.address;
        signal.throwIfAborted();
        execOptions.onProgress?.({ phase: "mux" });
        // A finished track that needs no audio is the delivery itself.
        if (audioPath === undefined && parts.length === 1 && dirname(parts[0]!) === directory) {
          outputPath = parts[0]!;
        } else {
          await muxer.concatSegmentsLosslessly({
            format, segmentPaths: parts, destination: outputPath, frameRate, ...(audioPath === undefined ? {} : { audioPath }), signal,
          });
        }
      } finally {
        releaseSegments();
      }
      signal.throwIfAborted();
      await publishDeliveryFile(outputPath, execOptions.destination, execOptions.overwrite === true);
      const { size } = await stat(execOptions.destination);
      const execution = executionReport(renderer, detail!, totalFrames, exportStartedAt, replacedSegments);
      return { resource: { address: execOptions.destination, mediaType: formatSpec.mediaType, size }, execution };
    } catch (error) {
      runController.abort(error);
      throw error;
    } finally {
      gpu.release();
      await audioTask.catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  };

  const executeForBrowser: PictureExecutor["executeForBrowser"] = async (plan, options) => {
    const { clientId } = options;
    const client = backend?.clientProfileFor?.(clientId);
    if (client === undefined) throw new NoRenderClientError();
    const route = resolveRenderRoute(client);
    if (route.kind !== "browser") throw new Error("This browser runs on the Host's machine. Export the video to a file instead.");
    const format = plan.format ?? "mp4";
    if (videoDeliveryFormatSpec(format).primarySink !== "encoded-h264" || plan.visual.picture.alpha === "straight") {
      throw new RemoteRawRgbaDisallowedError();
    }
    if (plan.audio !== undefined) audio.validateAudio(plan.audio, plan.range);
    await media.checkReady();
    const startedAt = performance.now();
    const controller = new AbortController();
    const signal = options.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, options.signal]);
    const { program } = plan.visual;
    const range = plan.visual.range ?? { startFrame: 0, endFrameExclusive: program.frameCount };
    const totalFrames = range.endFrameExclusive - range.startFrame;
    const directory = await mkdtemp(join(tmpdir(), "hypit-browser-delivery-"));
    const files = new Map<string, string>();
    const activity = new Set<() => void>();
    const gpu = gpuReservation({ reason: "Preempted by active video export.", signal, client, clientId });
    let mounted: Awaited<ReturnType<RenderStageRegistry["mount"]>> | undefined;
    let releaseSegments = () => {};
    let closing: Promise<void> | undefined;
    const close = () => closing ??= (async () => {
      activity.clear();
      releaseSegments();
      await mounted?.close().catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    })();
    const audioPath = join(directory, "audio.aac");
    const audioTask = plan.audio === undefined ? Promise.resolve() : audio.executeAudio({
      audio: plan.audio,
      format: "aac",
      bitrateKbps: 192,
      ...(plan.cache === undefined ? {} : { cache: { scope: plan.cache.scope } }),
      ...(plan.range === undefined ? {} : { range: plan.range }),
    }, { destination: audioPath, overwrite: true, signal }).then(() => { files.set("/audio.aac", audioPath); });
    audioTask.catch(error => controller.abort(error));
    try {
      const prepared = await prepareH264Parts({
        plan, directory, signal, gpu, route, target: "browser",
        onProgress: frames => options.onProgress?.({ phase: "visual", ...frames }),
      });
      releaseSegments = prepared.release;
      gpu.release();
      options.onProgress?.({ phase: "audio" });
      await audioTask;
      signal.throwIfAborted();
      const segments = prepared.parts.map((part, index): PictureBrowserDeliverySegment => {
        if (part.opfsKey !== undefined) return { kind: "browser", opfsKey: part.opfsKey, frameCount: part.frameCount };
        files.set(`/segment-${index}.mp4`, part.path);
        return { kind: "host", url: `segment-${index}.mp4`, frameCount: part.frameCount };
      });
      if (files.size > 0) {
        mounted = await stageRegistry.mount(directory, {
          getState: () => { throw new Error("A browser delivery has no picture programme."); },
          referencedArtifacts: files,
          onAccess: () => { for (const listener of activity) listener(); },
        });
      }
      const located = (name: string) => new URL(name, mounted!.url).pathname;
      return {
        delivery: {
          width: program.canvas.width,
          height: program.canvas.height,
          frameRate: program.frameRate,
          totalFrames,
          ...(prepared.colorimetry === undefined ? {} : { colorimetry: prepared.colorimetry }),
          ...(files.has("/audio.aac") ? { audioUrl: located("audio.aac") } : {}),
          segments: segments.map(segment => segment.kind === "host" ? { ...segment, url: located(segment.url) } : segment),
          execution: executionReport("chromium", prepared.detail, totalFrames, startedAt, prepared.replacedSegments),
        },
        onActivity(listener) {
          activity.add(listener);
          return () => { activity.delete(listener); };
        },
        close,
      };
    } catch (error) {
      controller.abort(error);
      await audioTask.catch(() => undefined);
      await close();
      throw error;
    } finally {
      gpu.release();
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
    executeForBrowser,
    async close() {
      unsubTopology?.();
    },
  };
}
