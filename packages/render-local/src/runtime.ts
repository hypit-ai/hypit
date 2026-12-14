import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ProjectMediaRemuxExecutor, ProjectMediaRemuxRequest } from "@hypit/media/asset/service";
import type { HtmlRenderSegmentStore, HtmlVideoHardwareProfile } from "@hypit/picture-program/video";
import { chromiumHtmlBackend, SharedChromiumBrowser } from "./chromium/index.js";
import { LocalDiskCacheQuotaManager } from "./disk-cache-quota.js";
import { probeLocalVideoEncoder, type GpuRendererInfo } from "./hardware.js";
import { HardwareGate } from "./hardware-gate.js";
import {
  LocalMediaSourcePreviews,
  generateLocalMediaProxy,
  inspectMediaFileForAdoption,
  renderLocalMediaView,
  resolveLocalMediaToolchain,
  type LocalMediaToolchainOptions,
} from "./media/index.js";
import { LocalRenderSegmentStore } from "./segment-store.js";
import { createHtmlSourceFrameIndexReader, remuxVideoResourceToMp4 } from "./source-frames.js";
import { createLocalHtmlVideoExecutor, type LocalHtmlVideoExecutorHandle, type LocalHtmlVideoTools } from "./video/index.js";
import { LocalWarmRenderWorker } from "./warm-worker.js";

export type LocalRenderRuntimeOptions = LocalHtmlVideoTools & {
  /** Base host cache directory (`<cacheRoot>`) deriving render-segments, render-remux, and media-proxies roots. */
  readonly cacheRoot?: string;
  /** ApplicationHost-owned cache directory for content-addressed render segments (e.g. `<cacheRoot>/render-segments`). */
  readonly segmentCacheRoot?: string;
  readonly maxSegmentCacheBytes?: number;
  /** ApplicationHost-owned LRU cache directory for lossless container remuxes (e.g. `<cacheRoot>/render-remux`). */
  readonly remuxCacheRoot?: string;
  /** ApplicationHost-owned cache directory for derived media preview proxies (e.g. `<cacheRoot>/media-proxies`). */
  readonly mediaProxyCacheRoot?: string;
  /** ApplicationHost-owned cache directory for rendered component/composition timeline thumbnails (e.g. `<cacheRoot>/picture-previews`). */
  readonly picturePreviewCacheRoot?: string;
  /** ApplicationHost-owned cache directory for derived source media previews (waveforms, filmstrips, posters; e.g. `<cacheRoot>/source-previews`). */
  readonly sourcePreviewCacheRoot?: string;
};

/**
 * Host-scoped audiovisual runtime coordinating hardware capability probing,
 * the single HardwareGate (Export > ForegroundBusy > Idle background),
 * host-level audiovisual caches, and shared media/render executors.
 */
export class LocalRenderRuntime {
  readonly tools: LocalHtmlVideoTools;
  readonly gate = new HardwareGate();
  readonly diskCacheQuota: LocalDiskCacheQuotaManager;
  readonly video: LocalHtmlVideoExecutorHandle;
  readonly segmentStore: HtmlRenderSegmentStore | undefined;
  readonly mediaProxyCacheRoot: string | undefined;
  readonly picturePreviewCacheRoot: string | undefined;
  readonly sourcePreviewCacheRoot: string | undefined;
  readonly remuxCacheRoot: string | undefined;
  readonly mediaProxyExecutor: {
    generate(generation: Parameters<typeof generateLocalMediaProxy>[0]): ReturnType<typeof generateLocalMediaProxy>;
    close(): Promise<void>;
  };
  readonly mediaRemuxExecutor: ProjectMediaRemuxExecutor;
  readonly #segmentStoreImpl: LocalRenderSegmentStore | undefined;
  readonly #sharedBrowser: SharedChromiumBrowser;
  readonly #warmWorker: LocalWarmRenderWorker;
  readonly #exportReleases: Array<() => void> = [];
  #observedGpu: GpuRendererInfo | undefined;

  constructor(tools: LocalRenderRuntimeOptions = {}) {
    this.tools = { ...tools };
    const baseCacheRoot = tools.cacheRoot?.trim() ? tools.cacheRoot.trim() : undefined;
    const segmentCacheRoot = tools.segmentCacheRoot?.trim()
      || (baseCacheRoot === undefined ? undefined : join(baseCacheRoot, "render-segments"));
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
    const bootSweep = setTimeout(() => { void this.diskCacheQuota.enforceNow(); }, 10_000);
    bootSweep.unref();
    this.mediaProxyExecutor = {
      generate: (generation) => this.generateMediaProxy(generation),
      close: async () => {},
    };
    this.mediaRemuxExecutor = {
      remux: (request) => this.remuxVideo(request),
      close: async () => {},
    };
    const sharedVideoIndexReader = createHtmlSourceFrameIndexReader();
    this.#sharedBrowser = new SharedChromiumBrowser();
    const sharedBackend = chromiumHtmlBackend(tools.chromePath, this.#sharedBrowser);
    this.#warmWorker = new LocalWarmRenderWorker({
      backend: sharedBackend,
      ...(tools.chromePath === undefined ? {} : { chromePath: tools.chromePath }),
      ...(tools.ffmpegPath === undefined ? {} : { ffmpegPath: tools.ffmpegPath }),
      ...(tools.ffprobePath === undefined ? {} : { ffprobePath: tools.ffprobePath }),
      ...(remuxCacheRoot === undefined ? {} : { remuxCacheRoot }),
      indexVideoFrames: sharedVideoIndexReader,
      onGpuObserved: info => { this.#observedGpu = info; },
    });
    if (segmentCacheRoot !== undefined) {
      this.#segmentStoreImpl = new LocalRenderSegmentStore({
        directory: segmentCacheRoot,
        gate: this.gate,
        diskCacheQuota: this.diskCacheQuota,
        warmWorker: this.#warmWorker,
        indexVideoFrames: sharedVideoIndexReader,
        ...(tools.maxSegmentCacheBytes === undefined ? {} : { maxBytes: tools.maxSegmentCacheBytes }),
        ...(remuxCacheRoot === undefined ? {} : { remuxCacheRoot }),
        ...(tools.chromePath === undefined ? {} : { chromePath: tools.chromePath }),
        ...(tools.ffmpegPath === undefined ? {} : { ffmpegPath: tools.ffmpegPath }),
        ...(tools.ffprobePath === undefined ? {} : { ffprobePath: tools.ffprobePath }),
        onGpuObserved: info => { this.#observedGpu = info; },
      });
      this.segmentStore = this.#segmentStoreImpl;
    }
    this.video = createLocalHtmlVideoExecutor({
      ...this.tools,
      sharedBrowser: this.#sharedBrowser,
      warmWorker: this.#warmWorker,
      ...(this.segmentStore === undefined ? {} : { segmentStore: this.segmentStore }),
      ...(remuxCacheRoot === undefined ? {} : { remuxCacheRoot }),
      onExportStart: () => {
        this.#exportReleases.push(this.gate.beginExport());
      },
      onExportEnd: () => {
        this.#exportReleases.pop()?.();
      },
      onGpuObserved: (info) => { this.#observedGpu = info; },
    });
  }

  warmWorkerStats(): { readonly launches: number; readonly reuses: number } {
    return this.#warmWorker.stats();
  }

  setForegroundBusy(
    leaseId: string,
    busy: boolean,
    cooldownMs?: number,
    options?: { readonly releaseAuxiliary?: boolean },
  ): void {
    if (this.#segmentStoreImpl !== undefined) {
      this.#segmentStoreImpl.setForegroundBusy(leaseId, busy, cooldownMs, options);
      return;
    }
    this.gate.setForegroundBusy(leaseId, busy, cooldownMs);
    if (busy && options?.releaseAuxiliary === true && !this.gate.isExporting()) {
      this.#warmWorker.releaseAuxiliarySlots();
    }
  }

  releaseForegroundLease(leaseId: string): void {
    this.gate.releaseForegroundLease(leaseId);
  }

  setIdlePrerenderEnabled(enabled: boolean): void {
    this.#segmentStoreImpl?.setPrerenderEnabled(enabled);
  }

  async hardwareProfile(): Promise<HtmlVideoHardwareProfile> {
    const media = resolveLocalMediaToolchain(this.tools);
    const probed = await probeLocalVideoEncoder(media.ffmpegPath);
    return {
      platform: process.platform,
      videoEncoder: probed.encoder,
      hardwareEncoder: probed.hardware,
      ...(this.#observedGpu === undefined ? {} : {
        gpuRenderer: this.#observedGpu.renderer,
        hardwareGpu: this.#observedGpu.hardwareAccelerated,
      }),
    };
  }

  inspectMedia(path: string, mediaType: string, signal?: AbortSignal) {
    const options: LocalMediaToolchainOptions & { readonly signal?: AbortSignal } = {
      ...(this.tools.ffmpegPath === undefined ? {} : { ffmpegPath: this.tools.ffmpegPath }),
      ...(this.tools.ffprobePath === undefined ? {} : { ffprobePath: this.tools.ffprobePath }),
      ...(signal === undefined ? {} : { signal }),
    };
    return inspectMediaFileForAdoption(path, mediaType, options);
  }

  async remuxVideo(request: ProjectMediaRemuxRequest) {
    if (this.remuxCacheRoot === undefined) return undefined;
    const media = resolveLocalMediaToolchain(this.tools);
    const result = await remuxVideoResourceToMp4({
      source: request.source,
      streamIndex: request.streamIndex,
      cacheDir: this.remuxCacheRoot,
      ffmpegPath: media.ffmpegPath,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    if (result !== undefined) this.diskCacheQuota.notifyWrite("render-remux");
    return result;
  }

  async generateMediaProxy(
    generation: Parameters<typeof generateLocalMediaProxy>[0],
    signal?: AbortSignal,
  ): ReturnType<typeof generateLocalMediaProxy> {
    const effectiveSignal = signal ?? generation.signal;
    const result = await this.gate.runBackgroundProxy(
      (preemptSignal) => generateLocalMediaProxy(
        { ...generation, signal: preemptSignal },
        {
          ...(this.tools.ffmpegPath === undefined ? {} : { ffmpegPath: this.tools.ffmpegPath }),
          ...(this.tools.ffprobePath === undefined ? {} : { ffprobePath: this.tools.ffprobePath }),
        },
      ),
      effectiveSignal,
    );
    this.diskCacheQuota.notifyWrite("media-proxies");
    return result;
  }

  openMediaViewExecutor(directory: string) {
    const source = new LocalMediaSourcePreviews(directory, this.tools, {
      onWrite: () => this.diskCacheQuota.notifyWrite("source-previews"),
    });
    return {
      render: (
        media: Parameters<typeof renderLocalMediaView>[0]["media"],
        request: Parameters<typeof renderLocalMediaView>[0]["request"],
        signal: AbortSignal,
      ) => renderLocalMediaView({ media, request, tools: source.tools, signal }),
      sourcePreview: (
        media: Parameters<LocalMediaSourcePreviews["read"]>[0],
        request: Parameters<LocalMediaSourcePreviews["read"]>[1],
        signal: AbortSignal,
      ) => source.read(media, request, signal),
      poster: (
        media: Parameters<LocalMediaSourcePreviews["readPoster"]>[0],
        signal: AbortSignal,
      ) => source.readPoster(media, signal),
      resourcePoster: (
        request: Parameters<LocalMediaSourcePreviews["readResourcePoster"]>[0],
        signal: AbortSignal,
      ) => source.readResourcePoster(request, signal),
      close: () => source.close(),
    };
  }

  mediaProxyDirectory(projectId: string): string | undefined {
    return this.mediaProxyCacheRoot === undefined ? undefined : join(this.mediaProxyCacheRoot, projectId);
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
    while (this.#exportReleases.length > 0) this.#exportReleases.pop()?.();
    this.diskCacheQuota.close();
    this.gate.close();
    await Promise.all([
      this.#segmentStoreImpl?.close(),
      this.video.close(),
    ]);
    await this.#warmWorker.close();
    await this.#sharedBrowser.close();
  }
}

export function openLocalRenderRuntime(tools: LocalRenderRuntimeOptions = {}): LocalRenderRuntime {
  return new LocalRenderRuntime(tools);
}
