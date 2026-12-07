import type { HtmlFrameExecutor, HtmlVideoExecutor, HtmlVideoHardwareProfile } from "@hypit/picture-program/video";
import { probeLocalVideoEncoder, type GpuRendererInfo } from "./hardware.js";
import {
  LocalMediaSourcePreviews,
  generateLocalMediaProxy,
  inspectMediaFileForAdoption,
  renderLocalMediaView,
  resolveLocalMediaToolchain,
  type LocalMediaToolchainOptions,
} from "./media/index.js";
import { createLocalHtmlVideoExecutor, type LocalHtmlVideoTools } from "./video/index.js";

/**
 * Host-scoped audiovisual runtime coordinating hardware capability probing,
 * video export priority over background proxy encoding, and shared media/render executors.
 */
export class LocalRenderRuntime {
  readonly tools: LocalHtmlVideoTools;
  readonly video: HtmlVideoExecutor & HtmlFrameExecutor;
  #activeExports = 0;
  readonly #exportIdleWaiters = new Set<() => void>();
  #observedGpu: GpuRendererInfo | undefined;

  constructor(tools: LocalHtmlVideoTools = {}) {
    this.tools = { ...tools };
    this.video = createLocalHtmlVideoExecutor({
      ...this.tools,
      onExportStart: () => { this.#activeExports += 1; },
      onExportEnd: () => {
        this.#activeExports = Math.max(0, this.#activeExports - 1);
        if (this.#activeExports === 0) {
          for (const wake of this.#exportIdleWaiters) wake();
          this.#exportIdleWaiters.clear();
        }
      },
      onGpuObserved: (info) => { this.#observedGpu = info; },
    });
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

  /** Pause background media proxy work while an active video export owns the local GPU/CPU. */
  async #waitForBackgroundWindow(signal?: AbortSignal): Promise<void> {
    while (this.#activeExports > 0) {
      signal?.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          this.#exportIdleWaiters.delete(wake);
          reject(signal?.reason);
        };
        this.#exportIdleWaiters.add(wake);
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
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
    await this.#waitForBackgroundWindow(signal);
    return await generateLocalMediaProxy(generation, {
      ...(this.tools.ffmpegPath === undefined ? {} : { ffmpegPath: this.tools.ffmpegPath }),
      ...(this.tools.ffprobePath === undefined ? {} : { ffprobePath: this.tools.ffprobePath }),
      ...(signal === undefined ? {} : { signal }),
    });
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
    for (const wake of this.#exportIdleWaiters) wake();
    this.#exportIdleWaiters.clear();
  }
}

export function openLocalRenderRuntime(tools: LocalHtmlVideoTools = {}): LocalRenderRuntime {
  return new LocalRenderRuntime(tools);
}
