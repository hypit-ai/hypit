import type { HtmlFrameExecutor, HtmlRenderSegmentStore, HtmlVideoExecutor, HtmlVideoHardwareProfile } from "@hypit/picture-program/video";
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
import { createHtmlSourceFrameIndexReader } from "./source-frames.js";
import { createLocalHtmlVideoExecutor, type LocalHtmlVideoExecutorHandle, type LocalHtmlVideoTools } from "./video/index.js";
import { LocalWarmRenderWorker } from "./warm-worker.js";

export type LocalRenderRuntimeOptions = LocalHtmlVideoTools & {
  /** ApplicationHost-owned cache directory for content-addressed render segments (e.g. `<cacheRoot>/render-segments`). */
  readonly segmentCacheRoot?: string;
  readonly maxSegmentCacheBytes?: number;
  /** ApplicationHost-owned LRU cache directory for lossless container remuxes (e.g. `<cacheRoot>/render-remux`). */
  readonly remuxCacheRoot?: string;
};

/**
 * Host-scoped audiovisual runtime coordinating hardware capability probing,
 * the single HardwareGate (Export > ForegroundBusy > Idle background), and shared media/render executors.
 */
export class LocalRenderRuntime {
  readonly tools: LocalHtmlVideoTools;
  readonly gate = new HardwareGate();
  readonly video: LocalHtmlVideoExecutorHandle;
  readonly segmentStore: HtmlRenderSegmentStore | undefined;
  readonly #segmentStoreImpl: LocalRenderSegmentStore | undefined;
  readonly #warmWorker: LocalWarmRenderWorker;
  readonly #exportReleases: Array<() => void> = [];
  #observedGpu: GpuRendererInfo | undefined;

  constructor(tools: LocalRenderRuntimeOptions = {}) {
    this.tools = { ...tools };
    const sharedVideoIndexReader = createHtmlSourceFrameIndexReader();
    this.#warmWorker = new LocalWarmRenderWorker({
      ...(tools.chromePath === undefined ? {} : { chromePath: tools.chromePath }),
      ...(tools.ffmpegPath === undefined ? {} : { ffmpegPath: tools.ffmpegPath }),
      ...(tools.ffprobePath === undefined ? {} : { ffprobePath: tools.ffprobePath }),
      ...(tools.remuxCacheRoot === undefined ? {} : { remuxCacheRoot: tools.remuxCacheRoot }),
      indexVideoFrames: sharedVideoIndexReader,
      onGpuObserved: info => { this.#observedGpu = info; },
    });
    if (tools.segmentCacheRoot !== undefined && tools.segmentCacheRoot.trim().length > 0) {
      this.#segmentStoreImpl = new LocalRenderSegmentStore({
        directory: tools.segmentCacheRoot,
        gate: this.gate,
        warmWorker: this.#warmWorker,
        indexVideoFrames: sharedVideoIndexReader,
        ...(tools.maxSegmentCacheBytes === undefined ? {} : { maxBytes: tools.maxSegmentCacheBytes }),
        ...(tools.remuxCacheRoot === undefined ? {} : { remuxCacheRoot: tools.remuxCacheRoot }),
        ...(tools.chromePath === undefined ? {} : { chromePath: tools.chromePath }),
        ...(tools.ffmpegPath === undefined ? {} : { ffmpegPath: tools.ffmpegPath }),
        ...(tools.ffprobePath === undefined ? {} : { ffprobePath: tools.ffprobePath }),
        onGpuObserved: info => { this.#observedGpu = info; },
      });
      this.segmentStore = this.#segmentStoreImpl;
    }
    this.video = createLocalHtmlVideoExecutor({
      ...this.tools,
      warmWorker: this.#warmWorker,
      ...(tools.remuxCacheRoot === undefined ? {} : { remuxCacheRoot: tools.remuxCacheRoot }),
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

  async generateMediaProxy(
    generation: Parameters<typeof generateLocalMediaProxy>[0],
    signal?: AbortSignal,
  ): ReturnType<typeof generateLocalMediaProxy> {
    const effectiveSignal = signal ?? generation.signal;
    return await this.gate.runBackgroundProxy(
      (preemptSignal) => generateLocalMediaProxy(
        { ...generation, signal: preemptSignal },
        {
          ...(this.tools.ffmpegPath === undefined ? {} : { ffmpegPath: this.tools.ffmpegPath }),
          ...(this.tools.ffprobePath === undefined ? {} : { ffprobePath: this.tools.ffprobePath }),
        },
      ),
      effectiveSignal,
    );
  }

  openMediaViewExecutor(directory: string) {
    const source = new LocalMediaSourcePreviews(directory, this.tools);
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
      close: () => source.close(),
    };
  }

  async close(): Promise<void> {
    while (this.#exportReleases.length > 0) this.#exportReleases.pop()?.();
    this.gate.close();
    await Promise.all([
      this.#segmentStoreImpl?.close(),
      this.video.close(),
    ]);
    await this.#warmWorker.close();
  }
}

export function openLocalRenderRuntime(tools: LocalRenderRuntimeOptions = {}): LocalRenderRuntime {
  return new LocalRenderRuntime(tools);
}
