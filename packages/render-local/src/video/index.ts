import type {
  HtmlAudioDeliveryPlan,
  HtmlAudioStemsDeliveryPlan,
  HtmlFrameCapture,
  HtmlFrameExecutor,
  HtmlRenderSegmentStore,
  HtmlVideoCapabilities,
  HtmlVideoExecution,
  HtmlVideoExecutionOptions,
  HtmlVideoExecutionResult,
  HtmlVideoExecutor,
  HtmlVideoRenderer,
} from "@hypit/picture-program/video";
import { localChromiumPictureBackend } from "../chromium/index.js";
import type { GpuRendererInfo } from "../hardware.js";
import { HostCpuGate, RenderClientGpuGate } from "../hardware-gate.js";
import type { LocalMediaToolchainOptions } from "../media/index.js";
import {
  createLocalAudioExecutor,
  createLocalContainerMuxer,
  createLocalMediaToolchain,
  createLocalPictureExecutor,
  type AudioExecutor,
  type ContainerMuxer,
  type MediaToolchain,
  type PictureExecutor,
} from "../ports.js";
import { createRenderStageRegistry, type RenderStageRegistry } from "../server.js";
import type { PictureWorkerBackend } from "../types.js";
import type { LocalWarmRenderWorker } from "../warm-worker.js";

export type LocalHtmlVideoTools = LocalMediaToolchainOptions & {
  readonly chromePath?: string;
  readonly backend?: PictureWorkerBackend;
  readonly disableLocalBrowser?: boolean;
  readonly stageRegistry?: RenderStageRegistry;
  readonly cpuGate?: HostCpuGate;
  readonly gpuGate?: RenderClientGpuGate;
  readonly media?: MediaToolchain;
  readonly audio?: AudioExecutor;
  readonly muxer?: ContainerMuxer;
  readonly picture?: PictureExecutor;
  readonly remuxCacheRoot?: string;
  readonly warmWorker?: LocalWarmRenderWorker;
  readonly segmentStore?: HtmlRenderSegmentStore;
  readonly onGpuObserved?: (info: GpuRendererInfo) => void;
};

export type LocalHtmlVideoExecutorHandle = HtmlVideoExecutor & HtmlFrameExecutor & {
  readonly media: MediaToolchain;
  readonly audio: AudioExecutor;
  readonly muxer: ContainerMuxer;
  readonly picture: PictureExecutor;
  close(): Promise<void>;
};

/**
 * Thin `HtmlVideoExecutor & HtmlFrameExecutor` composition facade over the four orthogonal
 * Stage 4 ports (`MediaToolchain`, `AudioExecutor`, `ContainerMuxer`, `PictureExecutor`).
 */
export function createLocalHtmlVideoExecutor(tools: LocalHtmlVideoTools = {}): LocalHtmlVideoExecutorHandle {
  const ownsCpuGate = tools.cpuGate === undefined;
  const cpuGate = tools.cpuGate ?? new HostCpuGate();
  const ownsGpuGate = tools.gpuGate === undefined;
  const gpuGate = tools.gpuGate ?? new RenderClientGpuGate("local");
  const ownsStageRegistry = tools.stageRegistry === undefined;
  const stageRegistry = tools.stageRegistry ?? createRenderStageRegistry();

  const media = tools.media ?? createLocalMediaToolchain({
    ...(tools.ffmpegPath === undefined ? {} : { ffmpegPath: tools.ffmpegPath }),
    ...(tools.ffprobePath === undefined ? {} : { ffprobePath: tools.ffprobePath }),
    ...(tools.remuxCacheRoot === undefined ? {} : { remuxCacheRoot: tools.remuxCacheRoot }),
    cpuGate,
  });
  const audio = tools.audio ?? createLocalAudioExecutor({ media, cpuGate });
  const muxer = tools.muxer ?? createLocalContainerMuxer({ media });

  const ownsBackend = tools.picture === undefined && tools.backend === undefined && tools.disableLocalBrowser !== true;
  const backend = tools.picture !== undefined
    ? tools.picture.backend
    : tools.backend ?? (tools.disableLocalBrowser === true
        ? undefined
        : localChromiumPictureBackend(
            tools.chromePath === undefined ? {} : { chromePath: tools.chromePath },
          ));

  const ownsPicture = tools.picture === undefined;
  const picture = tools.picture ?? createLocalPictureExecutor({
    media,
    audio,
    muxer,
    cpuGate,
    gpuGate,
    stageRegistry,
    ...(backend === undefined ? {} : { backend }),
    ...(tools.warmWorker === undefined ? {} : { warmWorker: tools.warmWorker }),
    ...(tools.segmentStore === undefined ? {} : { segmentStore: tools.segmentStore }),
    ...(tools.onGpuObserved === undefined ? {} : { onGpuObserved: tools.onGpuObserved }),
  });

  return {
    media,
    audio,
    muxer,
    picture,
    observeCapabilities(): Promise<HtmlVideoCapabilities> {
      return picture.observeCapabilities();
    },
    subscribeCapabilities(listener: () => void): () => void {
      return picture.subscribeCapabilities?.(listener) ?? (() => {});
    },
    prepare(renderer?: HtmlVideoRenderer, signal?: AbortSignal): Promise<HtmlVideoExecution> {
      return picture.prepare(renderer, signal);
    },
    capture(request, signal?: AbortSignal): Promise<Uint8Array> {
      return picture.capture(request, signal);
    },
    captureFrames(request, signal?: AbortSignal): Promise<readonly Uint8Array[]> {
      return picture.captureFrames(request, signal);
    },
    openCapture(request, signal?: AbortSignal): Promise<HtmlFrameCapture> {
      return picture.openCapture(request, signal);
    },
    validateAudio: audio.validateAudio,
    executeAudio(plan: HtmlAudioDeliveryPlan, options: HtmlVideoExecutionOptions): Promise<HtmlVideoExecutionResult> {
      return audio.executeAudio(plan, options);
    },
    executeAudioStems(plan: HtmlAudioStemsDeliveryPlan, options: HtmlVideoExecutionOptions): Promise<HtmlVideoExecutionResult> {
      return audio.executeAudioStems(plan, options);
    },
    prepareClientDownload(plan, options) {
      return picture.prepareClientDownload(plan, options);
    },
    async close(): Promise<void> {
      if (ownsPicture) await picture.close();
      if (ownsBackend) await backend?.close?.();
      if (ownsStageRegistry) await stageRegistry.close();
      if (ownsGpuGate) gpuGate.close();
      if (ownsCpuGate) cpuGate.close();
    },
  };
}
