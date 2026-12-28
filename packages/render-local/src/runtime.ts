import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ProjectMediaRemuxExecutor, ProjectMediaRemuxRequest } from "@hypit/media/asset/service";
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
  /** Base host cache directory (`<cacheRoot>`) deriving render-segments, render-remux, and media-proxies roots. */
  readonly cacheRoot?: string;
  /** ApplicationHost-owned cache directory for content-addressed render segments (e.g. `<cacheRoot>/render-segments`). */
  readonly segmentCacheRoot?: string;
  readonly maxSegmentCacheBytes?: number;
  /** ApplicationHost-owned cache directory for content-addressed f32le audio mixdowns (e.g. `<cacheRoot>/render-audio`). */
  readonly audioCacheRoot?: string;
  readonly maxAudioCacheBytes?: number;
  /** ApplicationHost-owned LRU cache directory for lossless container remuxes (e.g. `<cacheRoot>/render-remux`). */
  readonly remuxCacheRoot?: string;
  /** ApplicationHost-owned cache directory for derived media preview proxies (e.g. `<cacheRoot>/media-proxies`). */
  readonly mediaProxyCacheRoot?: string;
  /** ApplicationHost-owned cache directory for rendered component/composition timeline thumbnails (e.g. `<cacheRoot>/picture-previews`). */
  readonly picturePreviewCacheRoot?: string;
  /** ApplicationHost-owned cache directory for derived source media previews (waveforms, filmstrips, posters; e.g. `<cacheRoot>/source-previews`). */
  readonly sourcePreviewCacheRoot?: string;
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
  readonly segmentStore: PictureRenderSegmentStore | undefined;
  readonly audioMixdownStore: AudioMixdownStore | undefined;
  readonly diskCacheQuota: LocalDiskCacheQuotaManager;
  readonly mediaProxyCacheRoot: string | undefined;
  readonly picturePreviewCacheRoot: string | undefined;
  readonly sourcePreviewCacheRoot: string | undefined;
  readonly remuxCacheRoot: string | undefined;
  readonly mediaProxyExecutor: {
    generate(generation: Parameters<typeof generateLocalMediaProxy>[0]): ReturnType<typeof generateLocalMediaProxy>;
    close(): Promise<void>;
  };
  readonly mediaRemuxExecutor: ProjectMediaRemuxExecutor;

  readonly #ownsCpuGate: boolean;
  readonly #ownsGpuGate: boolean;
  readonly #ownsStageRegistry: boolean;
  readonly #ownsRemoteBridge: boolean;
  readonly #ownsBackend: boolean;
  readonly #backend: PictureWorkerBackend;
  readonly #segmentStoreImpl: LocalRenderSegmentStore | undefined;
  readonly #audioMixdownStoreImpl: LocalAudioMixdownStore | undefined;
  readonly #warmWorker: LocalWarmRenderWorker;
  readonly #unsubLoopbackPreempt: () => void;
  readonly #unsubLoopbackIdle: () => void;
  readonly #unsubTopology: (() => void) | undefined;
  readonly #bootSweep: ReturnType<typeof setTimeout>;

  constructor(tools: LocalRenderRuntimeOptions = {}) {
    this.tools = { ...tools };
    const baseCacheRoot = tools.cacheRoot?.trim() ? tools.cacheRoot.trim() : undefined;
    const segmentCacheRoot = tools.segmentCacheRoot?.trim()
      || (baseCacheRoot === undefined ? undefined : join(baseCacheRoot, "render-segments"));
    const audioCacheRoot = tools.audioCacheRoot?.trim()
      || (baseCacheRoot === undefined ? undefined : join(baseCacheRoot, "render-audio"));
    const remuxCacheRoot = tools.remuxCacheRoot?.trim()
      || (baseCacheRoot === undefined ? undefined : join(baseCacheRoot, "render-remux"));
    this.remuxCacheRoot = remuxCacheRoot;
    this.mediaProxyCacheRoot = tools.mediaProxyCacheRoot?.trim()
      || (baseCacheRoot === undefined ? undefined : join(baseCacheRoot, "media-proxies"));
    this.picturePreviewCacheRoot = tools.picturePreviewCacheRoot?.trim()
      || (baseCacheRoot === undefined ? undefined : join(baseCacheRoot, "picture-previews"));
    this.sourcePreviewCacheRoot = tools.sourcePreviewCacheRoot?.trim()
      || (baseCacheRoot === undefined ? undefined : join(baseCacheRoot, "source-previews"));
    this.diskCacheQuota = new LocalDiskCacheQuotaManager({
      ...(segmentCacheRoot === undefined ? {} : {
        renderSegments: {
          directory: segmentCacheRoot,
          ...(tools.maxSegmentCacheBytes === undefined ? {} : { maxBytes: tools.maxSegmentCacheBytes }),
        },
      }),
      ...(audioCacheRoot === undefined ? {} : {
        renderAudio: {
          directory: audioCacheRoot,
          ...(tools.maxAudioCacheBytes === undefined ? {} : { maxBytes: tools.maxAudioCacheBytes }),
        },
      }),
      ...(this.picturePreviewCacheRoot === undefined ? {} : {
        picturePreviews: { directory: this.picturePreviewCacheRoot },
      }),
      ...(this.mediaProxyCacheRoot === undefined ? {} : {
        mediaProxies: { directory: this.mediaProxyCacheRoot },
      }),
      ...(remuxCacheRoot === undefined ? {} : {
        renderRemux: { directory: remuxCacheRoot },
      }),
      ...(this.sourcePreviewCacheRoot === undefined ? {} : {
        sourcePreviews: { directory: this.sourcePreviewCacheRoot },
      }),
    });
    // Schedule one gentle background startup sweep so stale caches from closed projects are reclaimed automatically.
    this.#bootSweep = setTimeout(() => { void this.diskCacheQuota.enforceNow(); }, 10_000);
    this.#bootSweep.unref();

    this.#ownsCpuGate = tools.cpuGate === undefined;
    this.cpuGate = tools.cpuGate ?? new HostCpuGate();
    this.#ownsStageRegistry = tools.stageRegistry === undefined;
    this.stageRegistry = tools.stageRegistry ?? createRenderStageRegistry();

    const recordObservedGpu = (info: GpuRendererInfo) => {
      this.#segmentStoreImpl?.setSoftwareGpu(!info.hardwareAccelerated);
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
      ...(remuxCacheRoot === undefined ? {} : { remuxCacheRoot }),
      ...(this.mediaProxyCacheRoot === undefined ? {} : { proxyCacheRoot: this.mediaProxyCacheRoot }),
      cpuGate: this.cpuGate,
      allowHevcDirect: allowHevcDirectForClient,
      onRemuxWrite: () => this.diskCacheQuota.notifyWrite("render-remux"),
      onProxyWrite: () => this.diskCacheQuota.notifyWrite("media-proxies"),
      onSourcePreviewWrite: () => this.diskCacheQuota.notifyWrite("source-previews"),
    });
    if (audioCacheRoot !== undefined) {
      this.#audioMixdownStoreImpl = new LocalAudioMixdownStore({
        directory: audioCacheRoot,
        ffmpegPath: this.media.paths.ffmpegPath,
        cpuGate: this.cpuGate,
        diskCacheQuota: this.diskCacheQuota,
      });
      this.audioMixdownStore = this.#audioMixdownStoreImpl;
    }
    this.audio = createLocalAudioExecutor({
      media: this.media,
      cpuGate: this.cpuGate,
      ...(this.audioMixdownStore === undefined ? {} : { mixdownStore: this.audioMixdownStore }),
    });
    this.muxer = createLocalContainerMuxer({ media: this.media });

    this.mediaProxyExecutor = {
      generate: (generation) => this.generateMediaProxy(generation),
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
      ...(remuxCacheRoot === undefined ? {} : { remuxCacheRoot }),
      onRemuxWrite: () => this.diskCacheQuota.notifyWrite("render-remux"),
      onGpuObserved: recordObservedGpu,
    });

    // Single-owner GPU preemption policy:
    // Link GPU preemption to HostCpuGate only when the active backend runs loopback on this
    // physical machine; remote browser clients never stall host-side CPU proxies.
    // Idle auxiliary warm workers already release all VideoEncoder/VideoDecoder/surface resources
    // on job preemption and are naturally reaped by their idle timeout without D3D12 churn.
    this.#unsubLoopbackPreempt = this.gpuGate.onPreempt((reason, detail) => {
      const activeClientId = this.#backend.clientProfile()?.clientId;
      const matchesActive = detail?.clientId === undefined
        || activeClientId === undefined
        || detail.clientId === activeClientId;
      if (this.#backend.locality === "loopback" && matchesActive) {
        this.cpuGate.setExternalBusy(true, reason);
      }
    });
    this.#unsubLoopbackIdle = this.gpuGate.onIdle(() => {
      if (
        this.#backend.locality !== "loopback"
        || this.gpuGate.canRunBackground(this.#backend.clientProfile()?.clientId)
      ) {
        this.cpuGate.setExternalBusy(false);
      }
    });

    if (segmentCacheRoot !== undefined) {
      this.#segmentStoreImpl = new LocalRenderSegmentStore({
        directory: segmentCacheRoot,
        gpuGate: this.gpuGate,
        stageRegistry: this.stageRegistry,
        warmWorker: this.#warmWorker,
        diskCacheQuota: this.diskCacheQuota,
        ...(tools.maxSegmentCacheBytes === undefined ? {} : { maxBytes: tools.maxSegmentCacheBytes }),
        ...(remuxCacheRoot === undefined ? {} : { remuxCacheRoot }),
        onRemuxWrite: () => this.diskCacheQuota.notifyWrite("render-remux"),
        ...(tools.chromePath === undefined ? {} : { chromePath: tools.chromePath }),
        ...(tools.ffmpegPath === undefined ? {} : { ffmpegPath: tools.ffmpegPath }),
        ...(tools.ffprobePath === undefined ? {} : { ffprobePath: tools.ffprobePath }),
        onGpuObserved: recordObservedGpu,
      });
      this.segmentStore = this.#segmentStoreImpl;
      this.remoteBridge.setOpfsInventoryHandler((clientId, segments) => {
        this.#segmentStoreImpl?.hydrateClientOpfs(clientId, segments);
      });
    }

    this.#unsubTopology = this.#backend.onTopologyChanged?.(() => {
      const profile = this.#backend.clientProfile();
      this.#segmentStoreImpl?.setSoftwareGpu(profile?.hardwareGpu === false);
      if (this.#backend.locality !== "loopback" || this.gpuGate.canRunBackground(profile?.clientId)) {
        this.cpuGate.setExternalBusy(false);
      }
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
      ...(this.segmentStore === undefined ? {} : { segmentStore: this.segmentStore }),
      onGpuObserved: recordObservedGpu,
    });

    this.video = createLocalPictureVideoExecutor({
      media: this.media,
      audio: this.audio,
      muxer: this.muxer,
      picture: this.picture,
      cpuGate: this.cpuGate,
      gpuGate: this.gpuGate,
      stageRegistry: this.stageRegistry,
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

  openMediaViewExecutor(directory: string): MediaViewExecutor {
    return this.media.openMediaViews(directory);
  }

  mediaProxyDirectory(projectId: string): string | undefined {
    return this.media.proxyDirectory(projectId);
  }

  picturePreviewDirectory(projectId: string): string | undefined {
    return this.picturePreviewCacheRoot === undefined ? undefined : join(this.picturePreviewCacheRoot, projectId);
  }

  sourcePreviewDirectory(projectId: string): string | undefined {
    return this.sourcePreviewCacheRoot === undefined ? undefined : join(this.sourcePreviewCacheRoot, projectId);
  }

  notifyPicturePreviewWrite(): void {
    this.diskCacheQuota.notifyWrite("picture-previews");
  }

  async clearProjectCache(projectId: string): Promise<void> {
    await Promise.all([
      this.segmentStore?.clearScope(projectId).catch(() => undefined),
      this.audioMixdownStore?.clearScope(projectId).catch(() => undefined),
      this.mediaProxyCacheRoot === undefined
        ? Promise.resolve()
        : rm(join(this.mediaProxyCacheRoot, projectId), { recursive: true, force: true }).catch(() => undefined),
      this.picturePreviewCacheRoot === undefined
        ? Promise.resolve()
        : rm(join(this.picturePreviewCacheRoot, projectId), { recursive: true, force: true }).catch(() => undefined),
      this.sourcePreviewCacheRoot === undefined
        ? Promise.resolve()
        : rm(join(this.sourcePreviewCacheRoot, projectId), { recursive: true, force: true }).catch(() => undefined),
    ]);
  }

  async close(): Promise<void> {
    clearTimeout(this.#bootSweep);
    this.diskCacheQuota.close();
    this.#unsubTopology?.();
    this.#unsubLoopbackPreempt();
    this.#unsubLoopbackIdle();
    if (this.#ownsGpuGate) this.gpuGate.close();
    if (this.#ownsCpuGate) this.cpuGate.close();
    await Promise.all([
      this.#segmentStoreImpl?.close(),
      this.#audioMixdownStoreImpl?.close(),
      this.video.close(),
      this.picture.close(),
    ]);
    await this.#warmWorker.close();
    if (this.#ownsStageRegistry) await this.stageRegistry.close();
    if (this.#ownsBackend) await this.#backend.close?.();
    if (this.#ownsRemoteBridge) await this.remoteBridge.close();
  }
}

export function openLocalRenderRuntime(tools: LocalRenderRuntimeOptions = {}): LocalRenderRuntime {
  return new LocalRenderRuntime(tools);
}
