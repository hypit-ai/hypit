import { createCompositorBackend, type CreateCompositorBackendOptions } from "./backend-factory.js";
import { createLeafRenderer } from "./leaves.js";
import { createMediaSurfaces } from "./media-surfaces.js";
import { createShaderAndGradePasses } from "./passes.js";
import { createFrameRenderer } from "./render-frame.js";
import {
  createDeviceLostError,
  type CompositorHostDeps,
  type PictureCompositor,
  type RuntimeVisualEntry,
} from "./types.js";

export { createDeviceLostError };
export type {
  BakeVideoFrameInput,
  CachedVideoFrameHandle,
  CompositorHostDeps,
  CompositorNodeOverride,
  CompositorPolicy,
  LutTableEntry,
  PictureCompositor,
  RenderFrameResult,
  RuntimeVideoEntry,
  RuntimeVisualEntry,
  VideoSourceLike,
} from "./types.js";

export type { CreateCompositorBackendOptions } from "./backend-factory.js";
export type {
  CompositorBackendKind,
  CompositorBackendPreference,
  HostGpuDriverInfo,
} from "./backend-contract.js";
export async function createPictureCompositor(
  canvas: OffscreenCanvas,
  epoch = 0,
  onDeviceLost: ((reason: string) => void) | null = null,
  host: CompositorHostDeps,
  backendOptions?: CreateCompositorBackendOptions,
): Promise<PictureCompositor> {
  const gpu = await createCompositorBackend(canvas, onDeviceLost, host, backendOptions);
  const media = createMediaSurfaces(gpu, host);
  const leaves = createLeafRenderer(gpu, host);
  const passes = createShaderAndGradePasses(gpu, host);
  const frameRenderer = createFrameRenderer(gpu, host, media, leaves, passes);

  function invalidateLeaf(nodeId: string): void {
    leaves.invalidateNode(nodeId);
    media.invalidateNode(nodeId);
    passes.invalidateNode(nodeId);
    frameRenderer.clearCaches(false);
  }

  function invalidateAllLeaves(): void {
    leaves.invalidateAll();
    media.invalidateAllCanvasInputs();
    frameRenderer.clearCaches(false);
  }

  function saveCanvasCheckpoint(nodeId: string, leaf: unknown): void {
    leaves.saveCanvasCheckpoint(nodeId, leaf as RuntimeVisualEntry | null | undefined);
  }

  function clearTables(): void {
    passes.clearTables();
    frameRenderer.clearCaches(false);
  }

  function pruneLive(liveNodeIds: Set<string>, liveSourceIds: Set<string>): void {
    leaves.pruneLive(liveNodeIds);
    media.pruneLive(liveNodeIds, liveSourceIds);
    passes.pruneLive(liveNodeIds);
    frameRenderer.clearCaches(false);
  }

  function dispose(): void {
    frameRenderer.clearCaches(true);
    leaves.dispose();
    media.dispose();
    passes.dispose();
    gpu.dispose();
  }

  return {
    epoch,
    isAlive: () => gpu.isAlive(),
    dispose,
    renderFrame: (frame, signal, outputDensity, policy, presentToScreen, overrideTargetSurf, overrideBgRgba, packOutput) =>
      frameRenderer.renderFrame(frame, signal, outputDensity, policy, presentToScreen, overrideTargetSurf, overrideBgRgba, packOutput),
    readPackedSlot: (slotIndex, dst, signal) => gpu.readPackedSlot(slotIndex, dst, signal),
    discardPackedSlot: slotIndex => gpu.discardPackedSlot(slotIndex),
    getGpuInfo: () => gpu.getGpuInfo(),
    staticSignatureAt: frame => frameRenderer.staticSignatureAt(frame),
    presentExternalSource: (source, outputDensity) => gpu.presentExternalSource(source, outputDensity),
    acquireCachedVideoFrame: key => media.acquireCachedVideoFrame(key),
    bakeVideoFrameToCache: input => media.bakeVideoFrameToCache(input),
    releaseCachedVideoFramesForUrl: url => media.releaseCachedVideoFramesForUrl(url),
    clearVideoFrameCache: () => media.clearVideoFrameCache(),
    precompileShaders: () => passes.precompileShaders(),
    waitSubmittedWorkDone: () => gpu.waitSubmittedWorkDone(),
    getOutputCanvas: () => gpu.getOutputCanvas(),
    isCpuReadbackOutput: () => gpu.isCpuReadbackOutput(),
    invalidateLeaf,
    invalidateAllLeaves,
    saveCanvasCheckpoint,
    clearTables,
    pruneLive,
    clearSurfacePool: (releaseCachedAssets = false) => {
      frameRenderer.clearCaches(true);
      if (releaseCachedAssets) {
        leaves.clearCachedTextures();
        media.clearCachedTextures();
      }
      gpu.clearSurfacePool();
    },
    resetRenderStats: () => gpu.resetRenderStats(),
    getRenderStats: () => gpu.getRenderStats(),
  };
}
