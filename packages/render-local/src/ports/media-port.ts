import { join } from "node:path";
import type { ProjectMediaRemuxRequest, ProjectMediaRemuxResult } from "@hypit/media/asset/service";
import type { PictureVideoHardwareProfile } from "@hypit/picture-program/video";
import {
  enrichRenderClientProfile,
  probeHostMediaProfile,
  type HostMediaProfile,
  type RenderClientProfile,
} from "../hardware.js";
import type { HostCpuGate } from "../hardware-gate.js";
import {
  LocalMediaSourcePreviews,
  generateLocalMediaProxy,
  inspectLocalMediaToolchain,
  inspectMediaFileForAdoption,
  resolveLocalMediaToolchain,
  type LocalMediaToolchain,
  type LocalMediaToolchainOptions,
} from "../media/index.js";
import { remuxVideoResourceToMp4 } from "../source-frames.js";

/** Port 1: Host CPU / FFmpeg / FFprobe media toolchain (zero browser/GPU). */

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
  readonly allowHevcDirect?: () => boolean;
  readonly onRemuxWrite?: () => void;
  readonly onProxyWrite?: () => void;
  readonly onSourcePreviewWrite?: () => void;
};

export function createLocalMediaToolchain(options: LocalMediaToolchainPortOptions): MediaToolchain {
  const paths = resolveLocalMediaToolchain(options);
  const remuxCacheRoot = options.remuxCacheRoot;
  const proxyCacheRoot = options.proxyCacheRoot;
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
        ...(options.allowHevcDirect === undefined ? {} : { allowHevcDirect: options.allowHevcDirect() }),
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
