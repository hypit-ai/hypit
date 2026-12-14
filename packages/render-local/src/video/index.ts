import type {
  PictureAudioDeliveryPlan,
  PictureAudioStemsDeliveryPlan,
  PictureFrameCapture,
  PictureFrameExecutor,
  PictureRenderSegmentStore,
  PictureVideoCapabilities,
  PictureVideoExecution,
  PictureVideoExecutionOptions,
  PictureVideoExecutionResult,
  PictureVideoExecutor,
  PictureVideoRenderer,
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

export type LocalPictureVideoTools = LocalMediaToolchainOptions & {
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
  readonly segmentStore?: PictureRenderSegmentStore;
  readonly onGpuObserved?: (info: GpuRendererInfo) => void;
};

export type LocalPictureVideoExecutorHandle = PictureVideoExecutor & PictureFrameExecutor & {
  readonly media: MediaToolchain;
  readonly audio: AudioExecutor;
  readonly muxer: ContainerMuxer;
  readonly picture: PictureExecutor;
  close(): Promise<void>;
};

/**
 * Thin `PictureVideoExecutor & PictureFrameExecutor` composition facade over the four orthogonal
 * Stage 4 ports (`MediaToolchain`, `AudioExecutor`, `ContainerMuxer`, `PictureExecutor`).
 */
export function createLocalPictureVideoExecutor(tools: LocalPictureVideoTools = {}): LocalPictureVideoExecutorHandle {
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
    observeCapabilities(): Promise<PictureVideoCapabilities> {
      return picture.observeCapabilities();
    },
    subscribeCapabilities(listener: () => void): () => void {
      return picture.subscribeCapabilities?.(listener) ?? (() => {});
    },
    prepare(renderer?: PictureVideoRenderer, signal?: AbortSignal): Promise<PictureVideoExecution> {
      return picture.prepare(renderer, signal);
    },
    capture(request, signal?: AbortSignal): Promise<Uint8Array> {
      return picture.capture(request, signal);
    },
    captureFrames(request, signal?: AbortSignal): Promise<readonly Uint8Array[]> {
      return picture.captureFrames(request, signal);
    },
    openCapture(request, signal?: AbortSignal): Promise<PictureFrameCapture> {
      return picture.openCapture(request, signal);
    },
    validateAudio: audio.validateAudio,
    executeAudio(plan: PictureAudioDeliveryPlan, options: PictureVideoExecutionOptions): Promise<PictureVideoExecutionResult> {
      return audio.executeAudio(plan, options);
    },
    executeAudioStems(plan: PictureAudioStemsDeliveryPlan, options: PictureVideoExecutionOptions): Promise<PictureVideoExecutionResult> {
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
