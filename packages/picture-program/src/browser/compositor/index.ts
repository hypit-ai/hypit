import { createGpuContext } from "./gpu-context.js";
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
  CompositorHostDeps,
  CompositorNodeOverride,
  CompositorPolicy,
  CompositorRenderStats,
  GpuInfo,
  LutTableEntry,
  PictureCompositor,
  RenderFrameResult,
  RuntimeVideoEntry,
  RuntimeVisualEntry,
  SpriteAtlasPlan,
  SpriteDrawResult,
  VideoFrameSlot,
  VideoSourceLike,
} from "./types.js";

export async function createPictureCompositor(
  canvas: OffscreenCanvas,
  epoch = 0,
  onDeviceLost: ((reason: string) => void) | null = null,
  host: CompositorHostDeps,
): Promise<PictureCompositor> {
  const gpu = await createGpuContext(canvas, onDeviceLost, host);
  const media = createMediaSurfaces(gpu, host);
  const leaves = createLeafRenderer(gpu, host);
  const passes = createShaderAndGradePasses(gpu, host);
  const frameRenderer = createFrameRenderer(gpu, host, media, leaves, passes);

  function invalidateLeaf(nodeId: string): void {
    leaves.invalidateNode(nodeId);
    media.invalidateNode(nodeId);
    passes.invalidateNode(nodeId);
  }

  function invalidateAllLeaves(): void {
    leaves.invalidateAll();
    media.invalidateAllCanvasInputs();
  }

  function saveCanvasCheckpoint(nodeId: string, leaf: unknown): void {
    leaves.saveCanvasCheckpoint(nodeId, leaf as RuntimeVisualEntry | null | undefined);
  }

  function clearTables(): void {
    passes.clearTables();
  }

  function pruneLive(liveNodeIds: Set<string>, liveSourceIds: Set<string>): void {
    leaves.pruneLive(liveNodeIds);
    media.pruneLive(liveNodeIds, liveSourceIds);
    passes.pruneLive(liveNodeIds);
  }

  function dispose(): void {
    leaves.dispose();
    media.dispose();
    passes.dispose();
    gpu.dispose();
  }

  return {
    epoch,
    isAlive: () => gpu.isAlive(),
    dispose,
    renderFrame: (frame, signal, outputDensity, policy, presentToScreen, overrideTargetSurf, overrideBgRgba, packOutput, presentPackedAlpha) =>
      frameRenderer.renderFrame(frame, signal, outputDensity, policy, presentToScreen, overrideTargetSurf, overrideBgRgba, packOutput, presentPackedAlpha),
    readPackedSlot: (slotIndex, dst, signal) => gpu.readPackedSlot(slotIndex, dst, signal),
    discardPackedSlot: slotIndex => gpu.discardPackedSlot(slotIndex),
    getGpuInfo: () => gpu.getGpuInfo(),
    staticSignatureAt: frame => frameRenderer.staticSignatureAt(frame),
    presentExternalSource: (source, outputDensity) => gpu.presentExternalSource(source, outputDensity),
    precompileShaders: () => passes.precompileShaders(),
    waitSubmittedWorkDone: () => gpu.waitSubmittedWorkDone(),
    getOutputCanvas: () => gpu.getOutputCanvas(),
    isCpuReadbackOutput: () => gpu.isCpuReadbackOutput(),
    invalidateLeaf,
    invalidateAllLeaves,
    saveCanvasCheckpoint,
    clearTables,
    pruneLive,
    clearSurfacePool: () => gpu.clearSurfacePool(),
    resetRenderStats: () => gpu.resetRenderStats(),
    getRenderStats: () => gpu.getRenderStats(),
  };
}
