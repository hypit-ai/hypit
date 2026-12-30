import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ProjectMediaProxyExecutor, ProjectMediaRemuxExecutor, ProjectMediaRemuxRequest } from "@hypit/media/asset/service";
import type { CompositorBackendPreference, PictureRuntimeConfig } from "@hypit/picture-program";
import type { AudioMixdownStore } from "@hypit/picture-program/audio";
import type { PictureRenderSegmentStore, PictureVideoHardwareProfile } from "@hypit/picture-program/video";
import { LocalAudioMixdownStore } from "./audio-mixdown-store.js";
import { localChromiumPictureBackend } from "./chromium/index.js";
import { LocalDiskCacheQuotaManager } from "./disk-cache-quota.js";
import {
  buildPictureRuntimeConfig,
  type GpuRendererInfo,
  type HostMediaProfile,
  type RenderClientProfile,
} from "./hardware.js";
import { HostCpuGate, RenderClientGpuGate } from "./hardware-gate.js";
import type { generateLocalMediaProxy, LocalMediaToolchainOptions } from "./media/index.js";
import { PICTURE_TRANSCODE_RECIPE } from "./media/transcode.js";
import {
  buildHardwareProfile,
  createLocalAudioExecutor,
  createLocalContainerMuxer,
  createLocalMediaToolchain,
  createLocalPictureExecutor,
  type AudioExecutor,
  type ContainerMuxer,
  type MediaToolchain,
  type MediaViewExecutor,
  type PictureExecutor,
} from "./ports.js";
import {
  createRemoteBrowserBridge,
  createRoutingPictureBackend,
  type RemoteBrowserBridge,
} from "./remote-backend.js";
import { LocalRenderSegmentStore } from "./segment-store.js";
import { createRenderStageRegistry, type RenderStageRegistry } from "./server.js";
import type { PictureWorkerBackend } from "./types.js";
import { createLocalPictureVideoExecutor, type LocalPictureVideoExecutorHandle } from "./video/index.js";
import { LocalWarmRenderWorker } from "./warm-worker.js";

export type LocalRenderRuntimeOptions = LocalMediaToolchainOptions & {
  readonly chromePath?: string;
  /** Explicit transport-agnostic GPU PictureWorkerBackend (overrides default routing backend). */
  readonly backend?: PictureWorkerBackend;
  /** Optional custom loopback PictureWorkerBackend (e.g. Electron WebContents) replacing headless Chrome fallback. */
  readonly localBackend?: PictureWorkerBackend;
  /** Optional shared RemoteBrowserBridge for `/api/render-worker` browser connections. */
  readonly remoteBridge?: RemoteBrowserBridge;
  /** Prefer connected remote browsers over local headless Chromium fallback (defaults to true). */
  readonly preferRemoteBrowser?: boolean;
  /** Disable local headless Chromium fallback (e.g. cloud containers without GPU/Chrome). */
  readonly disableLocalBrowser?: boolean;
  /** Explicit compositor backend preference (`"auto"` | `"webgpu"` | `"webgl2"`), overriding `HYPIT_RENDER_BACKEND`. */
  readonly preferredBackend?: CompositorBackendPreference;
  /** Optional shared same-origin RenderStage registry mountable onto ApplicationHost. */
  readonly stageRegistry?: RenderStageRegistry;
  /** Optional host CPU gate governing background proxy encoding and priority host FFmpeg work. */
  readonly cpuGate?: HostCpuGate;
  /** Optional render-client GPU gate governing preview/prerender/export preemption. */
  readonly gpuGate?: RenderClientGpuGate;
  /** Host cache directory. Every derived file of this runtime lives in one subdirectory of it per kind. */
  readonly cacheRoot: string;
  readonly onGpuObserved?: (info: GpuRendererInfo) => void;
};

/**
 * Host-scoped audiovisual runtime composing four orthogonal Stage 4 ports
 * (`MediaToolchain`, `AudioExecutor`, `ContainerMuxer`, `PictureExecutor`),
 * decoupled `HostCpuGate` + `RenderClientGpuGate`, dual hardware profiles
 * (`HostMediaProfile` + `RenderClientProfile`), same-origin `RenderStageRegistry`,
 * and `RemoteBrowserBridge` (`/api/render-worker`) with dynamic local/remote routing.
 */
export class LocalRenderRuntime {
  readonly tools: LocalRenderRuntimeOptions;
  readonly cpuGate: HostCpuGate;
  readonly gpuGate: RenderClientGpuGate;
  readonly stageRegistry: RenderStageRegistry;
  readonly remoteBridge: RemoteBrowserBridge;
  readonly media: MediaToolchain;
  readonly audio: AudioExecutor;
  readonly muxer: ContainerMuxer;
  readonly picture: PictureExecutor;
  readonly video: LocalPictureVideoExecutorHandle;
  readonly segmentStore: LocalRenderSegmentStore;
  readonly audioMixdownStore: LocalAudioMixdownStore;
  readonly diskCacheQuota: LocalDiskCacheQuotaManager;
  readonly mediaProxyCacheRoot: string;
  readonly picturePreviewCacheRoot: string;
  readonly sourcePreviewCacheRoot: string;
  readonly remuxCacheRoot: string;
  readonly mediaProxyExecutor: ProjectMediaProxyExecutor;
  readonly mediaRemuxExecutor: ProjectMediaRemuxExecutor;

  readonly #ownsCpuGate: boolean;
  readonly #ownsGpuGate: boolean;
  readonly #ownsStageRegistry: boolean;
  readonly #ownsRemoteBridge: boolean;
  readonly #ownsBackend: boolean;
  readonly #backend: PictureWorkerBackend;
  readonly #warmWorker: LocalWarmRenderWorker;
  readonly #unsubTopology: (() => void) | undefined;
  readonly #bootSweep: ReturnType<typeof setTimeout>;

  constructor(tools: LocalRenderRuntimeOptions) {
    this.tools = { ...tools };
    const cacheDirectory = (kind: string) => join(tools.cacheRoot, kind);
    const segmentCacheRoot = cacheDirectory("render-segments");
    const audioCacheRoot = cacheDirectory("render-audio");
    const remuxCacheRoot = cacheDirectory("render-remux");
    this.remuxCacheRoot = remuxCacheRoot;
    this.mediaProxyCacheRoot = cacheDirectory("media-proxies");
    this.picturePreviewCacheRoot = cacheDirectory("picture-previews");
    this.sourcePreviewCacheRoot = cacheDirectory("source-previews");
    this.diskCacheQuota = new LocalDiskCacheQuotaManager({
      renderSegments: { directory: segmentCacheRoot },
      renderAudio: { directory: audioCacheRoot },
      picturePreviews: { directory: this.picturePreviewCacheRoot },
      mediaProxies: { directory: this.mediaProxyCacheRoot },
      renderRemux: { directory: remuxCacheRoot },
      sourcePreviews: { directory: this.sourcePreviewCacheRoot },
    });
    // Schedule one gentle background startup sweep so stale caches from closed projects are reclaimed automatically.
    this.#bootSweep = setTimeout(() => { void this.diskCacheQuota.enforceNow(); }, 10_000);
    this.#bootSweep.unref();

    this.#ownsCpuGate = tools.cpuGate === undefined;
    this.cpuGate = tools.cpuGate ?? new HostCpuGate();
    this.#ownsStageRegistry = tools.stageRegistry === undefined;
    this.stageRegistry = tools.stageRegistry ?? createRenderStageRegistry();

    const recordObservedGpu = (info: GpuRendererInfo) => {
      this.segmentStore?.setSoftwareGpu(!info.hardwareAccelerated);
      tools.onGpuObserved?.(info);
    };

    this.#ownsGpuGate = tools.gpuGate === undefined;
    this.gpuGate = tools.gpuGate ?? new RenderClientGpuGate();

    this.#ownsRemoteBridge = tools.remoteBridge === undefined;
    this.remoteBridge = tools.remoteBridge ?? createRemoteBrowserBridge({
      gpuGate: this.gpuGate,
      onGpuObserved: recordObservedGpu,
      allowLoopbackClients: tools.disableLocalBrowser !== true,
    });

    if (tools.backend !== undefined) {
      this.#ownsBackend = false;
      this.#backend = tools.backend;
    } else {
      this.#ownsBackend = true;
      const localBackend = tools.disableLocalBrowser === true
        ? undefined
        : (tools.localBackend ?? localChromiumPictureBackend(
            tools.chromePath === undefined ? {} : { chromePath: tools.chromePath },
          ));
      this.#backend = createRoutingPictureBackend({
        remote: this.remoteBridge,
        ...(localBackend === undefined ? {} : { local: localBackend }),
        ...(tools.preferRemoteBrowser === undefined ? {} : { preferRemote: tools.preferRemoteBrowser }),
      });
    }

    // Port 1–3: pure Host CPU / FFmpeg ports (zero browser/GPU coupling).
    const allowHevcDirectForClient = (): boolean => {
      const profile = this.#backend.clientProfile();
      return profile?.platform !== undefined ? profile.platform === "darwin" : process.platform === "darwin";
    };
    this.media = createLocalMediaToolchain({
      ...(tools.ffmpegPath === undefined ? {} : { ffmpegPath: tools.ffmpegPath }),
      ...(tools.ffprobePath === undefined ? {} : { ffprobePath: tools.ffprobePath }),
      remuxCacheRoot,
      proxyCacheRoot: this.mediaProxyCacheRoot,
      cpuGate: this.cpuGate,
      allowHevcDirect: allowHevcDirectForClient,
      onRemuxWrite: () => this.diskCacheQuota.notifyWrite("render-remux"),
      onProxyWrite: () => this.diskCacheQuota.notifyWrite("media-proxies"),
      onSourcePreviewWrite: () => this.diskCacheQuota.notifyWrite("source-previews"),
    });
    this.audioMixdownStore = new LocalAudioMixdownStore({
      directory: audioCacheRoot,
      ffmpegPath: this.media.paths.ffmpegPath,
      cpuGate: this.cpuGate,
      diskCacheQuota: this.diskCacheQuota,
    });
    this.audio = createLocalAudioExecutor({
      media: this.media,
      cpuGate: this.cpuGate,
      mixdownStore: this.audioMixdownStore,
    });
    this.muxer = createLocalContainerMuxer({ media: this.media });

    this.mediaProxyExecutor = {
      recipe: PICTURE_TRANSCODE_RECIPE,
      generate: (generation) => this.generateMediaProxy(generation),
      hasRoom: () => this.diskCacheQuota.hasRoom("media-proxies"),
      close: async () => {},
    };
    this.mediaRemuxExecutor = {
      remux: (request) => this.remuxVideo(request),
      close: async () => {},
    };

    this.#warmWorker = new LocalWarmRenderWorker({
      backend: this.#backend,
      stageRegistry: this.stageRegistry,
      ...(tools.preferredBackend === undefined ? {} : { preferredBackend: tools.preferredBackend }),
      ...(tools.chromePath === undefined ? {} : { chromePath: tools.chromePath }),
      ...(tools.ffmpegPath === undefined ? {} : { ffmpegPath: tools.ffmpegPath }),
      ...(tools.ffprobePath === undefined ? {} : { ffprobePath: tools.ffprobePath }),
      remuxCacheRoot,
      onRemuxWrite: () => this.diskCacheQuota.notifyWrite("render-remux"),
      onGpuObserved: recordObservedGpu,
    });

    this.segmentStore = new LocalRenderSegmentStore({
      directory: segmentCacheRoot,
      gpuGate: this.gpuGate,
      stageRegistry: this.stageRegistry,
      warmWorker: this.#warmWorker,
      diskCacheQuota: this.diskCacheQuota,
      remuxCacheRoot,
      onRemuxWrite: () => this.diskCacheQuota.notifyWrite("render-remux"),
      ...(tools.chromePath === undefined ? {} : { chromePath: tools.chromePath }),
      ...(tools.ffmpegPath === undefined ? {} : { ffmpegPath: tools.ffmpegPath }),
      ...(tools.ffprobePath === undefined ? {} : { ffprobePath: tools.ffprobePath }),
      onGpuObserved: recordObservedGpu,
    });
    this.remoteBridge.setOpfsHandlers({
      onInventory: (browserId, segments) => { this.segmentStore.hydrateBrowserSegments(browserId, segments); },
      onEvicted: (browserId, opfsKeys) => this.segmentStore.evictBrowserSegments(browserId, opfsKeys),
    });

    this.#unsubTopology = this.#backend.onTopologyChanged?.(() => {
      const profile = this.#backend.clientProfile();
      this.segmentStore.setSoftwareGpu(profile?.hardwareGpu === false);
    });

    // Port 4: transport-agnostic GPU PictureExecutor over dynamic PictureWorkerBackend.
    this.picture = createLocalPictureExecutor({
      media: this.media,
      audio: this.audio,
      muxer: this.muxer,
      cpuGate: this.cpuGate,
      gpuGate: this.gpuGate,
      stageRegistry: this.stageRegistry,
      backend: this.#backend,
      warmWorker: this.#warmWorker,
      ...(tools.preferredBackend === undefined ? {} : { preferredBackend: tools.preferredBackend }),
      segmentStore: this.segmentStore,
      onGpuObserved: recordObservedGpu,
    });

    this.video = createLocalPictureVideoExecutor({
      media: this.media,
      audio: this.audio,
      muxer: this.muxer,
      picture: this.picture,
    });
  }

  warmWorkerStats(): {
    readonly launches: number;
    readonly reuses: number;
    readonly backend?: "webgpu" | "webgl2";
  } {
    return this.#warmWorker.stats();
  }

  hostMediaProfile(): Promise<HostMediaProfile> {
    return this.media.hostProfile();
  }

  renderClientProfile(): RenderClientProfile | undefined {
    return this.picture.clientProfile();
  }

  async hardwareProfile(): Promise<PictureVideoHardwareProfile> {
    const host = await this.media.hostProfile();
    return buildHardwareProfile(host, this.picture.clientProfile());
  }

  renderRuntimeConfig(input: { readonly isLoopback: boolean }): Promise<PictureRuntimeConfig> {
    return buildPictureRuntimeConfig({
      ...(this.tools.preferredBackend === undefined ? {} : { preferredBackend: this.tools.preferredBackend }),
      isLoopback: input.isLoopback,
    });
  }

  captureBackgroundFrame(
    request: import("@hypit/picture-program").PictureFrameRequest,
    options?: import("./types.js").PictureFrameCaptureFormatOptions & { readonly signal?: AbortSignal },
  ): Promise<Uint8Array> {
    return this.picture.captureBackgroundFrame(request, options);
  }

  inspectMedia(path: string, mediaType: string, signal?: AbortSignal) {
    return this.media.inspectMedia(path, mediaType, signal);
  }

  remuxVideo(request: ProjectMediaRemuxRequest) {
    return this.media.remuxVideo(request);
  }

  generateMediaProxy(
    generation: Parameters<typeof generateLocalMediaProxy>[0],
    signal?: AbortSignal,
  ): ReturnType<typeof generateLocalMediaProxy> {
    return this.media.generateProxy(generation, signal);
  }

  /** Pause background media work while a preview on this machine plays. Remote previews use their own machine. */
  setPreviewActive(viewportId: string, active: boolean): void {
    if (this.tools.disableLocalBrowser !== true) this.cpuGate.setPreviewActive(viewportId, active);
  }

  /** Media tools for project sessions, with short background reads scheduled by the host CPU gate. */
  mediaTools(): LocalMediaToolchainOptions {
    return {
      ...this.media.paths,
      runBackground: (operation, signal) => this.cpuGate.runBackground("sample", operation, signal),
    };
  }

  openMediaViewExecutor(directory: string): MediaViewExecutor {
    return this.media.openMediaViews(directory);
  }

  mediaProxyDirectory(projectId: string): string | undefined {
    return this.media.proxyDirectory(projectId);
  }

  picturePreviewDirectory(projectId: string): string {
    return join(this.picturePreviewCacheRoot, projectId);
  }

  sourcePreviewDirectory(projectId: string): string {
    return join(this.sourcePreviewCacheRoot, projectId);
  }

  notifyPicturePreviewWrite(): void {
    this.diskCacheQuota.notifyWrite("picture-previews");
  }

  async clearProjectCache(projectId: string): Promise<void> {
    await Promise.all([
      this.segmentStore.clearScope(projectId).catch(() => undefined),
      this.audioMixdownStore.clearScope(projectId).catch(() => undefined),
      rm(join(this.mediaProxyCacheRoot, projectId), { recursive: true, force: true }).catch(() => undefined),
      rm(join(this.picturePreviewCacheRoot, projectId), { recursive: true, force: true }).catch(() => undefined),
      rm(join(this.sourcePreviewCacheRoot, projectId), { recursive: true, force: true }).catch(() => undefined),
    ]);
  }

  async close(): Promise<void> {
    clearTimeout(this.#bootSweep);
    this.diskCacheQuota.close();
    this.#unsubTopology?.();
    if (this.#ownsGpuGate) this.gpuGate.close();
    if (this.#ownsCpuGate) this.cpuGate.close();
    await Promise.all([
      this.segmentStore.close(),
      this.audioMixdownStore.close(),
      this.picture.close(),
    ]);
    await this.#warmWorker.close();
    if (this.#ownsStageRegistry) await this.stageRegistry.close();
    if (this.#ownsBackend) await this.#backend.close?.();
    if (this.#ownsRemoteBridge) await this.remoteBridge.close();
  }
}

export function openLocalRenderRuntime(tools: LocalRenderRuntimeOptions): LocalRenderRuntime {
  return new LocalRenderRuntime(tools);
}
