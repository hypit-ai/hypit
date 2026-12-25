import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ProjectMediaRemuxRequest, ProjectMediaRemuxResult } from "@hypit/media/asset/service";
import {
  type PictureFrameRequest,
  type PictureProgramState,
  type PictureRasterRequest,
} from "@hypit/picture-program";
import type { AudioMixdownStore } from "@hypit/picture-program/audio";
import {
  supportsWebCodecsEncodedH264,
  videoDeliveryFormatSpec,
  type PictureAudioDeliveryPlan,
  type PictureAudioStemResult,
  type PictureAudioStemsDeliveryPlan,
  type PictureClientDownloadPlan,
  type PictureClientDownloadSegment,
  type PictureClientDownloadSession,
  type PictureDeliveryOutputFile,
  type PictureFrameCapture,
  type PictureRenderSegmentStore,
  type PictureVideoCapabilities,
  type PictureVideoDeliveryPlan,
  type PictureVideoExecution,
  type PictureVideoExecutionOptions,
  type PictureVideoExecutionReport,
  type PictureVideoExecutionResult,
  type PictureVideoHardwareProfile,
  type PictureVideoRenderer,
  type PictureVideoRendererAvailability,
} from "@hypit/picture-program/video";
import {
  concatMediaSegmentsLosslessly,
  extractPassthroughMp4Segment,
  planDeliveryExecution,
} from "./execution-plan.js";
import {
  computeH264TargetBitrate,
  enrichRenderClientProfile,
  probeHostMediaProfile,
  type GpuRendererInfo,
  type HostMediaProfile,
  type RenderClientProfile,
} from "./hardware.js";
import type { HostCpuGate, RenderClientGpuGate } from "./hardware-gate.js";
import {
  LocalMediaSourcePreviews,
  assertLocalAudioProgramExecutable,
  generateLocalMediaProxy,
  inspectLocalMediaToolchain,
  inspectMediaFileForAdoption,
  muxLocalVideo,
  renderAudioProgramLocally,
  resolveLocalAudioFormatSpec,
  resolveLocalMediaToolchain,
  type LocalMediaToolchain,
  type LocalMediaToolchainOptions,
} from "./media/index.js";
import {
  capturePictureFramesLocally,
  openPictureFrameCaptureLocally,
  remuxAnnexBToMp4,
  renderPictureStillDeliveryLocally,
  renderPictureVisualLocally,
} from "./render.js";
import type { RenderStageRegistry } from "./server.js";
import { createPictureSourceFrameIndexReader, remuxVideoResourceToMp4 } from "./source-frames.js";
import { stagePictureProgram } from "./stage.js";
import {
  NO_RENDER_CLIENT_CONNECTED_CODE,
  NoRenderClientError,
  resolveRawRgbaPictureBackend,
  type PictureSourceFrameIndexReader,
  type PictureVisualExecutionTelemetry,
  type PictureWorkerBackend,
} from "./types.js";
import type { LocalWarmRenderWorker } from "./warm-worker.js";
import { computeClosedGopFrames } from "./webcodecs-chunk.js";

async function publishDeliveryFile(source: string, destination: string, overwrite = false): Promise<void> {
  if (overwrite) {
    try {
      await rename(source, destination);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EXDEV") throw error;
      await copyFile(source, destination);
      await rm(source, { force: true }).catch(() => undefined);
    }
    return;
  }
  try {
    await link(source, destination);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error)
      || (error.code !== "ENOTSUP" && error.code !== "EOPNOTSUPP" && error.code !== "EPERM")) throw error;
    // Some portable drives do not support hard links. Still publish without replacing another file.
    await copyFile(source, destination, constants.COPYFILE_EXCL);
  }
}

function stripImageExtension(filePath: string): string {
  const match = /\.(?:png|jpe?g)$/iu.exec(filePath);
  return match === null ? filePath : filePath.slice(0, match.index);
}

export function buildHardwareProfile(
  host: HostMediaProfile,
  client?: RenderClientProfile,
): PictureVideoHardwareProfile {
  const resolved = enrichRenderClientProfile(client);
  return {
    platform: host.platform,
    videoEncoder: host.videoEncoder,
    hardwareEncoder: host.hardwareEncoder,
    ...(resolved?.gpuRenderer === undefined ? {} : { gpuRenderer: resolved.gpuRenderer }),
    ...(resolved?.hardwareGpu === undefined ? {} : { hardwareGpu: resolved.hardwareGpu }),
    host: {
      platform: host.platform,
      arch: host.arch,
      availableCores: host.availableCores,
      totalMemoryBytes: host.totalMemoryBytes,
      videoEncoder: host.videoEncoder,
      hardwareEncoder: host.hardwareEncoder,
    },
    ...(resolved === undefined ? {} : {
      client: {
        clientId: resolved.clientId,
        locality: resolved.locality,
        ...(resolved.platform === undefined ? {} : { platform: resolved.platform }),
        ...(resolved.arch === undefined ? {} : { arch: resolved.arch }),
        ...(resolved.gpuVendor === undefined ? {} : { gpuVendor: resolved.gpuVendor }),
        ...(resolved.gpuRenderer === undefined ? {} : { gpuRenderer: resolved.gpuRenderer }),
        ...(resolved.hardwareGpu === undefined ? {} : { hardwareGpu: resolved.hardwareGpu }),
        ...(resolved.hardwareConcurrency === undefined ? {} : { hardwareConcurrency: resolved.hardwareConcurrency }),
        ...(resolved.deviceMemoryGiB === undefined ? {} : { deviceMemoryGiB: resolved.deviceMemoryGiB }),
        ...(resolved.supportedVideoEncoders === undefined ? {} : { supportedVideoEncoders: resolved.supportedVideoEncoders }),
        ...(resolved.opfsAvailable === undefined ? {} : { opfsAvailable: resolved.opfsAvailable }),
      },
    }),
  };
}

// ---------------------------------------------------------------------------
// Port 1: MediaToolchain (Host CPU / FFmpeg / FFprobe — zero browser/GPU)
// ---------------------------------------------------------------------------

export type MediaViewExecutor = {
  sourcePreview: (
    media: Parameters<LocalMediaSourcePreviews["read"]>[0],
    request: Parameters<LocalMediaSourcePreviews["read"]>[1],
    signal: AbortSignal,
  ) => ReturnType<LocalMediaSourcePreviews["read"]>;
  poster: (
    media: Parameters<LocalMediaSourcePreviews["readPoster"]>[0],
    signal: AbortSignal,
  ) => ReturnType<LocalMediaSourcePreviews["readPoster"]>;
  close(): Promise<void>;
};

export type MediaToolchain = {
  readonly paths: LocalMediaToolchain;
  readonly remuxCacheRoot: string | undefined;
  readonly proxyCacheRoot: string | undefined;
  readonly onRemuxWrite: (() => void) | undefined;
  readonly indexVideoFrames: PictureSourceFrameIndexReader;
  checkReady(): Promise<void>;
  hostProfile(): Promise<HostMediaProfile>;
  inspectMedia(
    path: string,
    mediaType: string,
    signal?: AbortSignal,
  ): ReturnType<typeof inspectMediaFileForAdoption>;
  remuxVideo(request: ProjectMediaRemuxRequest): Promise<ProjectMediaRemuxResult | undefined>;
  generateProxy(
    generation: Parameters<typeof generateLocalMediaProxy>[0],
    signal?: AbortSignal,
  ): ReturnType<typeof generateLocalMediaProxy>;
  openMediaViews(directory: string): MediaViewExecutor;
  proxyDirectory(projectId: string): string | undefined;
};

export type LocalMediaToolchainPortOptions = LocalMediaToolchainOptions & {
  readonly remuxCacheRoot?: string;
  readonly proxyCacheRoot?: string;
  readonly cpuGate: HostCpuGate;
  readonly indexVideoFrames?: PictureSourceFrameIndexReader;
  readonly onRemuxWrite?: () => void;
  readonly onProxyWrite?: () => void;
  readonly onSourcePreviewWrite?: () => void;
};

export function createLocalMediaToolchain(options: LocalMediaToolchainPortOptions): MediaToolchain {
  const paths = resolveLocalMediaToolchain(options);
  const remuxCacheRoot = options.remuxCacheRoot;
  const proxyCacheRoot = options.proxyCacheRoot;
  const indexVideoFrames = options.indexVideoFrames ?? createPictureSourceFrameIndexReader();
  const cpuGate = options.cpuGate;
  let mediaReady: Promise<void> | undefined;

  const checkReady = async (): Promise<void> => {
    mediaReady ??= inspectLocalMediaToolchain(paths).then((inspection) => {
      if (inspection.state !== "ready") {
        throw new Error(
          `Local Media toolchain is ${inspection.state}: ${inspection.diagnostic} Install compatible FFmpeg and FFprobe executables or configure their explicit paths.`,
        );
      }
    });
    await mediaReady;
  };

  return {
    paths,
    remuxCacheRoot,
    proxyCacheRoot,
    onRemuxWrite: options.onRemuxWrite,
    indexVideoFrames,
    checkReady,
    async hostProfile() {
      await checkReady();
      return await probeHostMediaProfile(paths.ffmpegPath);
    },
    inspectMedia(path, mediaType, signal) {
      return inspectMediaFileForAdoption(path, mediaType, {
        ffprobePath: paths.ffprobePath,
        ...(signal === undefined ? {} : { signal }),
      });
    },
    async remuxVideo(request) {
      if (remuxCacheRoot === undefined) return undefined;
      return await remuxVideoResourceToMp4({
        source: request.source,
        streamIndex: request.streamIndex,
        ...(request.interpretation === undefined ? {} : { interpretation: request.interpretation }),
        cacheDir: remuxCacheRoot,
        ...(options.onRemuxWrite === undefined ? {} : { onCacheWrite: options.onRemuxWrite }),
        ffmpegPath: paths.ffmpegPath,
        ffprobePath: paths.ffprobePath,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
    },
    async generateProxy(generation, signal) {
      const effectiveSignal = signal ?? generation.signal;
      const result = await cpuGate.runBackgroundProxy(
        (preemptSignal) => generateLocalMediaProxy(
          { ...generation, signal: preemptSignal },
          { ffmpegPath: paths.ffmpegPath, ffprobePath: paths.ffprobePath },
        ),
        effectiveSignal,
      );
      options.onProxyWrite?.();
      return result;
    },
    openMediaViews(directory) {
      const source = new LocalMediaSourcePreviews(directory, {
        ffmpegPath: paths.ffmpegPath,
        ffprobePath: paths.ffprobePath,
      }, {
        ...(options.onSourcePreviewWrite === undefined ? {} : { onWrite: options.onSourcePreviewWrite }),
      });
      return {
        sourcePreview: (media, request, signal) => source.read(media, request, signal),
        poster: (media, signal) => source.readPoster(media, signal),
        close: () => source.close(),
      };
    },
    proxyDirectory(projectId) {
      return proxyCacheRoot === undefined ? undefined : join(proxyCacheRoot, projectId);
    },
  };
}

// ---------------------------------------------------------------------------
// Port 2: AudioExecutor (Host CPU / FFmpeg — zero browser/GPU)
// ---------------------------------------------------------------------------

export type AudioExecutor = {
  readonly validateAudio: typeof assertLocalAudioProgramExecutable;
  renderAudio(
    input: Omit<Parameters<typeof renderAudioProgramLocally>[0], "ffmpegPath"> & {
      readonly cacheScope?: string;
    },
  ): ReturnType<typeof renderAudioProgramLocally>;
  executeAudio(
    plan: PictureAudioDeliveryPlan,
    options: PictureVideoExecutionOptions,
  ): Promise<PictureVideoExecutionResult>;
  executeAudioStems(
    plan: PictureAudioStemsDeliveryPlan,
    options: PictureVideoExecutionOptions,
  ): Promise<PictureVideoExecutionResult>;
};

export function createLocalAudioExecutor(input: {
  readonly media: MediaToolchain;
  readonly cpuGate: HostCpuGate;
  readonly mixdownStore?: AudioMixdownStore;
}): AudioExecutor {
  const { media, cpuGate, mixdownStore } = input;

  const renderAudio: AudioExecutor["renderAudio"] = (req) => {
    const { cacheScope, ...renderReq } = req;
    if (mixdownStore !== undefined && cacheScope !== undefined) {
      return mixdownStore.materializeAudioFile({
        scope: cacheScope,
        program: renderReq.program,
        destination: renderReq.destination,
        ...(renderReq.format === undefined ? {} : { format: renderReq.format }),
        ...(renderReq.bitrateKbps === undefined ? {} : { bitrateKbps: renderReq.bitrateKbps }),
        ...(renderReq.range === undefined ? {} : { range: renderReq.range }),
        ...(renderReq.signal === undefined ? {} : { signal: renderReq.signal }),
      });
    }
    return renderAudioProgramLocally({ ...renderReq, ffmpegPath: media.paths.ffmpegPath });
  };

  return {
    validateAudio: assertLocalAudioProgramExecutable,
    renderAudio,
    async executeAudio(plan, options) {
      options.signal?.throwIfAborted();
      assertLocalAudioProgramExecutable(plan.audio, plan.range);
      await media.checkReady();
      options.signal?.throwIfAborted();
      const existing = await stat(options.destination).catch(() => undefined);
      if (existing !== undefined) {
        if (existing.isDirectory()) {
          throw new Error(`Audio delivery destination is a directory: ${options.destination}.`);
        }
        if (options.overwrite !== true) {
          throw new Error(`Audio delivery destination already exists: ${options.destination}.`);
        }
      }
      await mkdir(dirname(options.destination), { recursive: true });
      const spec = resolveLocalAudioFormatSpec(plan.format, options.destination, plan.bitrateKbps);
      const directory = await mkdtemp(join(dirname(options.destination), ".hypit-audio-"));
      const tempOutput = join(directory, `delivery${spec.extension}`);
      const startedAt = performance.now();
      let releaseCpu: (() => void) | undefined;
      try {
        options.onProgress?.({ phase: "audio" });
        // Start renderAudio synchronously before beginPriorityWork so materializeAudioFile claims
        // any matching in-flight prewarm stream before synchronous CPU priority preemption runs.
        const renderPromise = renderAudio({
          program: plan.audio,
          destination: tempOutput,
          format: plan.format,
          ...(plan.cache?.scope === undefined ? {} : { cacheScope: plan.cache.scope }),
          ...(plan.bitrateKbps === undefined ? {} : { bitrateKbps: plan.bitrateKbps }),
          ...(plan.range === undefined ? {} : { range: plan.range }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
        releaseCpu = cpuGate.beginPriorityWork("Preempted by host audio export.");
        const rendered = await renderPromise;
        options.signal?.throwIfAborted();
        await publishDeliveryFile(tempOutput, options.destination, options.overwrite === true);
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
        releaseCpu?.();
        await rm(directory, { recursive: true, force: true });
      }
    },
    async executeAudioStems(plan, options) {
      options.signal?.throwIfAborted();
      if (plan.stems.length === 0) throw new Error("Audio Bus Stems delivery requires at least one Bus.");
      for (const stem of plan.stems) assertLocalAudioProgramExecutable(stem.program, plan.range);
      await media.checkReady();
      options.signal?.throwIfAborted();
      const existing = await stat(options.destination).catch(() => undefined);
      if (existing !== undefined && !existing.isDirectory()) {
        throw new Error(
          `Audio Bus Stems destination must be a directory, but a file already exists at: ${options.destination}.`,
        );
      }
      const spec = resolveLocalAudioFormatSpec(plan.format, "", plan.bitrateKbps);
      const targets = plan.stems.map(stem => {
        if (stem.bus.length === 0 || /[/\\]/u.test(stem.bus) || stem.bus === "." || stem.bus === "..") {
          throw new Error(`Audio Bus identity "${stem.bus}" cannot be used as a stem filename.`);
        }
        return { stem, filePath: join(options.destination, `${stem.bus}${spec.extension}`) };
      });
      for (const { filePath } of targets) {
        const existingFile = await stat(filePath).catch(() => undefined);
        if (existingFile !== undefined) {
          if (existingFile.isDirectory()) {
            throw new Error(`Audio stem destination is a directory: ${filePath}.`);
          }
          if (options.overwrite !== true) {
            throw new Error(`Audio stem destination already exists: ${filePath}.`);
          }
        }
      }
      await mkdir(options.destination, { recursive: true });
      const directory = await mkdtemp(join(options.destination, ".hypit-stems-"));
      const startedAt = performance.now();
      const releaseCpu = cpuGate.beginPriorityWork("Preempted by host audio stems export.");
      const publishedPaths: string[] = [];
      try {
        const totalStems = targets.length;
        options.onProgress?.({ phase: "audio", completedStems: 0, totalStems });
        const staged: {
          readonly bus: string;
          readonly name: string;
          readonly tempPath: string;
          readonly filePath: string;
          readonly mediaType: string;
          readonly size: number;
        }[] = [];
        let completedStems = 0;
        for (const { stem, filePath } of targets) {
          options.signal?.throwIfAborted();
          const tempPath = join(directory, `${stem.bus}${spec.extension}`);
          const rendered = await renderAudio({
            program: stem.program,
            destination: tempPath,
            format: plan.format,
            ...(plan.cache?.scope === undefined ? {} : { cacheScope: plan.cache.scope }),
            ...(plan.bitrateKbps === undefined ? {} : { bitrateKbps: plan.bitrateKbps }),
            ...(plan.range === undefined ? {} : { range: plan.range }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          });
          staged.push({
            bus: stem.bus,
            name: stem.name,
            tempPath,
            filePath,
            mediaType: rendered.resource.mediaType,
            size: rendered.resource.size ?? 0,
          });
          completedStems += 1;
          options.onProgress?.({ phase: "audio", completedStems, totalStems });
        }
        options.signal?.throwIfAborted();
        const stems: PictureAudioStemResult[] = [];
        for (const entry of staged) {
          await publishDeliveryFile(entry.tempPath, entry.filePath, options.overwrite === true);
          if (options.overwrite !== true) publishedPaths.push(entry.filePath);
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
        releaseCpu();
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Port 3: ContainerMuxer (Host FFmpeg lossless packaging — zero browser/GPU)
// ---------------------------------------------------------------------------

export type ContainerMuxer = {
  remuxAnnexBToMp4(input: Omit<Parameters<typeof remuxAnnexBToMp4>[0], "ffmpegPath">): Promise<void>;
  extractPassthroughSegment(
    input: Omit<Parameters<typeof extractPassthroughMp4Segment>[0], "ffmpegPath">,
  ): Promise<void>;
  concatSegmentsLosslessly(
    input: Omit<Parameters<typeof concatMediaSegmentsLosslessly>[0], "ffmpegPath">,
  ): Promise<void>;
  muxVideoAudio(input: Omit<Parameters<typeof muxLocalVideo>[0], "ffmpegPath">): ReturnType<typeof muxLocalVideo>;
};

export function createLocalContainerMuxer(input: { readonly media: MediaToolchain }): ContainerMuxer {
  const { media } = input;
  return {
    remuxAnnexBToMp4: (req) => remuxAnnexBToMp4({ ...req, ffmpegPath: media.paths.ffmpegPath }),
    extractPassthroughSegment: (req) => extractPassthroughMp4Segment({ ...req, ffmpegPath: media.paths.ffmpegPath }),
    concatSegmentsLosslessly: (req) => concatMediaSegmentsLosslessly({ ...req, ffmpegPath: media.paths.ffmpegPath }),
    muxVideoAudio: (req) => muxLocalVideo({ ...req, ffmpegPath: media.paths.ffmpegPath }),
  };
}

// ---------------------------------------------------------------------------
// Port 4: PictureExecutor (Transport-agnostic GPU picture scheduling)
// ---------------------------------------------------------------------------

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
    options?: import("./types.js").PictureFrameCaptureFormatOptions & { readonly signal?: AbortSignal },
  ): Promise<Uint8Array>;
  captureFrames(request: PictureFrameRequest, signal?: AbortSignal): Promise<readonly Uint8Array[]>;
  openCapture(
    request: Pick<PictureRasterRequest, "program" | "picture">,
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
  readonly segmentStore?: PictureRenderSegmentStore;
  readonly onGpuObserved?: (info: GpuRendererInfo) => void;
};

export function createLocalPictureExecutor(options: LocalPictureExecutorOptions): PictureExecutor {
  const { media, audio, muxer, cpuGate, gpuGate, stageRegistry, backend, warmWorker, segmentStore } = options;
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
    const releaseCpu = cpuGate.beginPriorityWork("Preempted by still-image export.");
    const releaseGpu = gpuGate.beginExport(
      "Preempted by still-image export.",
      activeBackend.clientProfile()?.clientId,
    );
    const exportStartedAt = performance.now();
    const publishedPaths: string[] = [];
    let detail: PictureVisualExecutionTelemetry | undefined;
    try {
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
          ...(media.remuxCacheRoot === undefined ? {} : { remuxCacheRoot: media.remuxCacheRoot }),
          ...(media.onRemuxWrite === undefined ? {} : { onRemuxWrite: media.onRemuxWrite }),
          allowHevcDirect: allowHevcDirectForClient(),
          ...(warmWorker === undefined ? {} : { warmWorker }),
          ...(segmentStore === undefined ? {} : { segmentStore }),
          ...(plan.cache === undefined ? {} : { cache: plan.cache }),
          indexVideoFrames: media.indexVideoFrames,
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
        ...(detail?.gpuRenderer === undefined ? {} : { gpuRenderer: detail.gpuRenderer }),
        ...(detail?.hardwareGpu === undefined ? {} : { hardwareGpu: detail.hardwareGpu }),
        throughputFps: Number((totalFrames / elapsedSec).toFixed(2)),
        ...(detail?.timings === undefined ? {} : { timings: detail.timings }),
      };
      const kindTag = sheet !== undefined
        ? `sheet ${sheet.columns}x${sheet.rows} (${outputs.length}p)`
        : `still (${outputs.length} file${outputs.length === 1 ? "" : "s"})`;
      const gpuSummary = execution.gpuRenderer ? ` · gpu=${execution.gpuRenderer}` : "";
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
      releaseGpu();
      releaseCpu();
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
    const releaseCpu = cpuGate.beginPriorityWork("Preempted by active video export.");
    const releaseGpu = gpuGate.beginExport("Preempted by active video export.");
    const audioPathPromise = effectiveAudio !== undefined
      ? audioTask.then(value => value?.resource.address)
      : undefined;
    void audioPathPromise?.catch(() => undefined);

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
          ...(plan.loop === undefined ? {} : { loop: plan.loop }),
          ...(audioPathPromise === undefined ? {} : { audioPathPromise, onAudioMuxed: () => { audioAlreadyMuxed = true; } }),
          ...(media.remuxCacheRoot === undefined ? {} : { remuxCacheRoot: media.remuxCacheRoot }),
          ...(media.onRemuxWrite === undefined ? {} : { onRemuxWrite: media.onRemuxWrite }),
          allowHevcDirect: allowHevcDirectForClient(),
          ...(warmWorker === undefined ? {} : { warmWorker }),
          ...(segmentStore === undefined ? {} : { segmentStore }),
          ...(plan.cache === undefined ? {} : { cache: plan.cache }),
          ...(plan.smartRender === undefined ? {} : { smartRender: plan.smartRender }),
          indexVideoFrames: media.indexVideoFrames,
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
      const gpuSummary = execution.gpuRenderer ? ` · gpu=${execution.gpuRenderer}` : "";
      const fallbackSummary = execution.fallbackReason ? ` · fallback=${execution.fallbackReason}` : "";
      process.stderr.write(
        `[hypit:export] ${totalFrames}f in ${elapsedSec.toFixed(1)}s (${execution.throughputFps} fps) · ${execution.capture} ${encSummary}${gpuSummary}${timingSummary}${fallbackSummary}\n`,
      );
      return { visual, execution };
    };

    try {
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
      releaseGpu();
      releaseCpu();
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
      if (backend === undefined) {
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
      const backendCheck = await backend.observeAvailability();
      signal?.throwIfAborted();
      if (!backendCheck.available && backendCheck.code === NO_RENDER_CLIENT_CONNECTED_CODE) {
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
            ...(media.remuxCacheRoot === undefined ? {} : { remuxCacheRoot: media.remuxCacheRoot }),
            allowHevcDirect: allowHevcDirectForClient(),
            indexVideoFrames: media.indexVideoFrames,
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
          return await warmWorker.run(request.program, attemptSignal, async ({ worker }) => {
            return await worker.capture(frame, request.picture.alpha === "straight", attemptSignal, { format, quality });
          });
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
      return await capturePictureFramesLocally({
        backend: activeBackend,
        request,
        options: {
          ffmpegPath: media.paths.ffmpegPath,
          ffprobePath: media.paths.ffprobePath,
          stageRegistry,
          ...(media.remuxCacheRoot === undefined ? {} : { remuxCacheRoot: media.remuxCacheRoot }),
          ...(media.onRemuxWrite === undefined ? {} : { onRemuxWrite: media.onRemuxWrite }),
          allowHevcDirect: allowHevcDirectForClient(),
          indexVideoFrames: media.indexVideoFrames,
          ...(signal === undefined ? {} : { signal }),
        },
      });
    },
    async openCapture(request, signal) {
      const activeBackend = requireBackend();
      if (request.program.videoSources.length > 0) await media.checkReady();
      return await openPictureFrameCaptureLocally({
        backend: activeBackend,
        request,
        options: {
          ffmpegPath: media.paths.ffmpegPath,
          ffprobePath: media.paths.ffprobePath,
          stageRegistry,
          indexVideoFrames: media.indexVideoFrames,
          allowHevcDirect: allowHevcDirectForClient(),
          ...(media.remuxCacheRoot === undefined ? {} : { remuxCacheRoot: media.remuxCacheRoot }),
          ...(media.onRemuxWrite === undefined ? {} : { onRemuxWrite: media.onRemuxWrite }),
          ...(signal === undefined ? {} : { signal }),
        },
      });
    },
    async prepareClientDownload(plan, dlOptions = {}): Promise<PictureClientDownloadSession> {
      const signal = dlOptions.signal;
      signal?.throwIfAborted();
      const format = plan.format ?? "mp4";
      if (!supportsWebCodecsEncodedH264(format, plan.visual.picture.alpha)) {
        throw new Error('Browser local download currently supports opaque "mp4" delivery only.');
      }
      const program = plan.visual.program;
      const range = plan.visual.range ?? { startFrame: 0, endFrameExclusive: program.frameCount };
      const totalFrames = Math.max(0, range.endFrameExclusive - range.startFrame);
      if (totalFrames <= 0) {
        throw new Error("Cannot prepare browser download for an empty frame range.");
      }

      const workDir = await mkdtemp(join(tmpdir(), "hypit-client-dl-"));
      let mounted: Awaited<ReturnType<RenderStageRegistry["mount"]>> | undefined;
      let releaseGpu: (() => void) | undefined;
      try {
        const execPlan = await planDeliveryExecution({
          program,
          range,
          quality: plan.visual.quality,
          format: "mp4",
          alpha: "opaque",
          allowEncodedReuse: true,
          materializeClientOpfs: false,
          ...(plan.smartRender === undefined ? {} : { smartRender: plan.smartRender }),
          ...(segmentStore === undefined ? {} : { segmentStore }),
          ...(plan.cache === undefined ? {} : { cache: plan.cache }),
          indexVideoFrames: media.indexVideoFrames,
          ffprobePath: media.paths.ffprobePath,
          ...(signal === undefined ? {} : { signal }),
        });
        signal?.throwIfAborted();

        const referencedArtifacts = new Map<string, string>();
        let audioSubpath: string | undefined;
        const audioTask = (async () => {
          if (plan.audio === undefined) return;
          const audioDest = join(workDir, "audio.aac");
          await audio.executeAudio(
            {
              audio: plan.audio,
              format: "aac",
              bitrateKbps: 192,
              ...(plan.cache === undefined ? {} : { cache: { scope: plan.cache.scope } }),
              ...(plan.range === undefined ? {} : { range: plan.range }),
            },
            {
              destination: audioDest,
              overwrite: true,
              ...(signal === undefined ? {} : { signal }),
            },
          );
          const info = await stat(audioDest).catch(() => undefined);
          if (info !== undefined && info.isFile() && info.size > 0) {
            audioSubpath = "__hypit_download/audio.aac";
            referencedArtifacts.set(`/${audioSubpath}`, audioDest);
          }
        })();

        let stagedState: PictureProgramState | undefined;
        let stageRoot = workDir;
        const needsGpuStage = execPlan.gpuFrames > 0 || execPlan.segments.some(
          seg => seg.kind === "cached-segment" && seg.artifact.location?.kind === "client-opfs",
        );
        const allowHevcDirect = allowHevcDirectForClient();
        if (needsGpuStage) {
          const stageDir = join(workDir, "stage");
          const stagedFiles = await stagePictureProgram(
            program,
            stageDir,
            [range],
            undefined,
            {
              ffmpegPath: media.paths.ffmpegPath,
              ffprobePath: media.paths.ffprobePath,
              ...(media.remuxCacheRoot === undefined ? {} : { cacheDir: media.remuxCacheRoot }),
              ...(media.onRemuxWrite === undefined ? {} : { onCacheWrite: media.onRemuxWrite }),
              allowHevcDirect,
              ...(signal === undefined ? {} : { signal }),
            },
          );
          stageRoot = stagedFiles.directory;
          stagedState = stagedFiles.state;
          for (const [key, filePath] of stagedFiles.referencedArtifacts) {
            referencedArtifacts.set(key, filePath);
          }
        }

        const rawSegments: (
          | { readonly kind: "client-opfs"; readonly startFrame: number; readonly endFrameExclusive: number; readonly signature: string; readonly clientId: string; readonly opfsKey: string }
          | { readonly kind: "host-mp4"; readonly startFrame: number; readonly endFrameExclusive: number; readonly subpath: string }
          | { readonly kind: "gpu-render"; readonly startFrame: number; readonly endFrameExclusive: number }
        )[] = [];
        let cachedOpfsFrames = 0;

        for (let idx = 0; idx < execPlan.segments.length; idx += 1) {
          signal?.throwIfAborted();
          const seg = execPlan.segments[idx]!;
          if (seg.kind === "cached-segment") {
            const loc = seg.artifact.location;
            if (
              loc?.kind === "client-opfs"
              && dlOptions.clientId !== undefined
              && loc.clientId === dlOptions.clientId
            ) {
              cachedOpfsFrames += seg.endFrameExclusive - seg.startFrame;
              rawSegments.push({
                kind: "client-opfs",
                startFrame: seg.startFrame,
                endFrameExclusive: seg.endFrameExclusive,
                signature: seg.signature,
                clientId: loc.clientId,
                opfsKey: loc.opfsKey,
              });
            } else if (loc?.kind === "host-disk" || !seg.artifact.resource.address.startsWith("hypit-opfs://")) {
              const subpath = `__hypit_download/seg-${idx}.mp4`;
              referencedArtifacts.set(`/${subpath}`, seg.artifact.resource.address);
              rawSegments.push({
                kind: "host-mp4",
                startFrame: seg.startFrame,
                endFrameExclusive: seg.endFrameExclusive,
                subpath,
              });
            } else {
              rawSegments.push({
                kind: "gpu-render",
                startFrame: seg.startFrame,
                endFrameExclusive: seg.endFrameExclusive,
              });
            }
          } else if (seg.kind === "passthrough-copy") {
            const passDest = join(workDir, `pass-${idx}.mp4`);
            await extractPassthroughMp4Segment({
              segment: seg,
              frameRate: program.frameRate,
              destination: passDest,
              ffmpegPath: media.paths.ffmpegPath,
              faststart: true,
              ...(signal === undefined ? {} : { signal }),
            });
            const subpath = `__hypit_download/pass-${idx}.mp4`;
            referencedArtifacts.set(`/${subpath}`, passDest);
            rawSegments.push({
              kind: "host-mp4",
              startFrame: seg.startFrame,
              endFrameExclusive: seg.endFrameExclusive,
              subpath,
            });
          } else {
            rawSegments.push({
              kind: "gpu-render",
              startFrame: seg.startFrame,
              endFrameExclusive: seg.endFrameExclusive,
            });
          }
        }

        await audioTask;
        signal?.throwIfAborted();

        const needsStage = stagedState !== undefined || referencedArtifacts.size > 0;
        let stagePrefix = "";
        if (needsStage) {
          mounted = await stageRegistry.mount(stageRoot, {
            getState: () => {
              if (stagedState === undefined) {
                throw new Error("Client download stage does not include a GPU picture programme.");
              }
              return stagedState;
            },
            referencedArtifacts,
          });
          stagePrefix = stageRegistry.mountedOrigin() !== undefined
            ? new URL(mounted.url).pathname
            : mounted.url;
          if (!stagePrefix.endsWith("/")) stagePrefix = `${stagePrefix}/`;
        }

        const segments: PictureClientDownloadSegment[] = rawSegments.map((seg) =>
          seg.kind === "host-mp4"
            ? {
                kind: "host-mp4",
                startFrame: seg.startFrame,
                endFrameExclusive: seg.endFrameExclusive,
                url: `${stagePrefix}${seg.subpath}`,
              }
            : seg,
        );
        const fps = program.frameRate.numerator / program.frameRate.denominator;
        const sessionId = randomUUID();
        const gpuFrames = segments
          .filter((seg) => seg.kind === "gpu-render")
          .reduce((sum, seg) => sum + (seg.endFrameExclusive - seg.startFrame), 0);
        if (gpuFrames > 0) {
          releaseGpu = gpuGate.beginExport("Paused for client browser download GPU export.");
        }

        const downloadPlan: PictureClientDownloadPlan = {
          sessionId,
          ...(stagedState === undefined ? {} : { stagePath: stagePrefix }),
          ...(audioSubpath === undefined ? {} : { audioUrl: `${stagePrefix}${audioSubpath}` }),
          width: program.canvas.width,
          height: program.canvas.height,
          frameRate: program.frameRate,
          totalFrames,
          quality: plan.visual.quality,
          bitrate: computeH264TargetBitrate(plan.visual.quality, program.canvas.width, program.canvas.height, fps),
          gopFrames: computeClosedGopFrames(program.frameRate, totalFrames),
          ...(execPlan.expectedColorimetry === undefined ? {} : { colorimetry: execPlan.expectedColorimetry }),
          segments,
          cachedOpfsFrames,
          passthroughFrames: execPlan.passthroughFrames,
          gpuFrames,
        };

        let closed = false;
        return {
          plan: downloadPlan,
          async close() {
            if (closed) return;
            closed = true;
            releaseGpu?.();
            releaseGpu = undefined;
            await mounted?.close().catch(() => undefined);
            await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
          },
        };
      } catch (error) {
        releaseGpu?.();
        releaseGpu = undefined;
        await mounted?.close().catch(() => undefined);
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    },
    async close() {
      unsubTopology?.();
    },
  };
}
