import {
  createCompositorBackend,
  type CreateCompositorBackendOptions,
} from "./backend-factory.js";
import {
  computeRootOutputDimensions,
  computeSubtreeOverrideSig,
  indexOverridesByNode,
} from "./frame-overrides.js";
import { createLeafRenderer } from "./leaves.js";
import { createMediaSurfaces } from "./media-surfaces.js";
import { createOpticalFlowEngine } from "./optical-flow.js";
import { createShaderAndGradePasses } from "./passes.js";
import { createCompositorPresentation } from "./presentation.js";
import { createFrameRenderer } from "./render-frame.js";
import { createCompositorSessionMetrics } from "./session-metrics.js";
import { createShaderFeedbackManager } from "./shader-feedback.js";
import {
  createDeviceLostError,
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  type CompositorHostDeps,
  type OffscreenSurfaceFormat,
  type PictureCompositor,
  type RuntimeVisualEntry,
} from "./types.js";

export { createDeviceLostError };
export type {
  BakeVideoFrameInput,
  CachedVideoFrameHandle,
  CompositorHostDeps,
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
  const metrics = createCompositorSessionMetrics();
  const gpu = await createCompositorBackend(
    canvas,
    onDeviceLost,
    {
      getBudgetCanvasSpec: () => {
        const st = host.getState();
        return {
          width: st.canvas.width,
          height: st.canvas.height,
          linear: st.document.compositor.workingSpace?.colorSpace === "linear-srgb",
        };
      },
      waitForAbortable: (promise, signal) => host.waitForFrame(promise, signal),
      onFusedClear: () => { metrics.stats.fusedClearPasses += 1; },
      onFloat16Surface: () => { metrics.stats.float16Surfaces += 1; },
    },
    backendOptions,
  );
  const opticalFlow = createOpticalFlowEngine(gpu);
  const passes = createShaderAndGradePasses(gpu, host, metrics);
  const presentation = createCompositorPresentation(canvas, gpu, host, metrics);
  const media = createMediaSurfaces(gpu, host, opticalFlow, passes, presentation, metrics);
  const leaves = createLeafRenderer(gpu, host, passes, metrics);
  const shaderFeedback = createShaderFeedbackManager(gpu);
  const frameRenderer = createFrameRenderer(gpu, host, media, leaves, passes, opticalFlow, shaderFeedback, presentation, metrics);

  function invalidateLeaf(nodeId: string, preserveCheckpoints = false): void {
    leaves.invalidateNode(nodeId, preserveCheckpoints);
    media.invalidateNode(nodeId);
    passes.invalidateNode(nodeId);
    shaderFeedback.invalidateNode(nodeId);
    opticalFlow.clearCache();
    frameRenderer.clearCaches(false);
  }

  function invalidateAllLeaves(): void {
    leaves.invalidateAll();
    media.invalidateAllCanvasInputs();
    shaderFeedback.clearAll();
    opticalFlow.clearCache();
    frameRenderer.clearCaches(true);
  }

  function saveCanvasCheckpoint(nodeId: string, leaf: RuntimeVisualEntry | null | undefined): void {
    leaves.saveCanvasCheckpoint(nodeId, leaf);
  }

  function clearTables(): void {
    passes.clearTables();
    shaderFeedback.clearAll();
    opticalFlow.clearCache();
    frameRenderer.clearCaches(true);
  }

  function pruneLive(liveNodeIds: Set<string>, liveSourceIds: Set<string>): void {
    leaves.pruneLive(liveNodeIds);
    media.pruneLive(liveNodeIds, liveSourceIds);
    passes.pruneLive(liveNodeIds);
    shaderFeedback.pruneLive(liveNodeIds);
    opticalFlow.clearCache();
    frameRenderer.syncInstalledProgram();
    frameRenderer.clearCaches(false);
  }

  function dispose(): void {
    frameRenderer.dispose();
    shaderFeedback.dispose();
    leaves.dispose();
    media.dispose();
    presentation.dispose();
    passes.dispose();
    opticalFlow.dispose();
    gpu.dispose();
  }

  return {
    epoch,
    isAlive: () => gpu.isAlive(),
    dispose,
    renderFrame: (frame, signal, outputDensity, policy, presentToScreen, packOutput, dagUseCounts) =>
      frameRenderer.renderFrame(frame, signal, outputDensity, policy, presentToScreen, packOutput, dagUseCounts),
    readPackedSlot: (slotIndex, dst, signal) => gpu.readPackedSlot(slotIndex, dst, signal),
    discardPackedSlot: slotIndex => gpu.discardPackedSlot(slotIndex),
    getGpuInfo: () => gpu.getGpuInfo(),
    getLedgerStats: () => ({
      totalBytes: gpu.textureLedger.totalBytes,
      budgetBytes: gpu.textureLedger.budgetBytes,
      peakBytes: gpu.textureLedger.peakBytes,
      pinnedBytes: gpu.textureLedger.pinnedBytes,
      availableBytes: gpu.textureLedger.availableBytes,
    }),
    staticSignatureAt: frame => frameRenderer.staticSignatureAt(frame),
    presentExternalSource: (source, outputDensity) => presentation.presentExternalSource(source, outputDensity),
    flushPendingWork: () => gpu.flush(),
    acquireCachedVideoFrame: key => media.acquireCachedVideoFrame(key),
    bakeVideoFrameToCache: input => media.bakeVideoFrameToCache(input),
    releaseCachedVideoFramesForUrl: url => media.releaseCachedVideoFramesForUrl(url),
    clearVideoFrameCache: () => media.clearVideoFrameCache(),
    getFeedbackPrerollStart: (nodeId, targetFrame, prerollFrames, clipOriginFrame, policy, outputDensity) => {
      const state = host.getState();
      const compNodes = state.document.compositor?.nodes;
      const overridesByNode = indexOverridesByNode(policy?.nodeOverrides);
      const overrideSig = compNodes ? computeSubtreeOverrideSig(nodeId, compNodes, overridesByNode) : "";
      const { densityKey } = computeRootOutputDimensions(state.canvas.width, state.canvas.height, outputDensity ?? 1);
      const historyKey = frameRenderer.getFeedbackHistoryKey(nodeId, overrideSig, outputDensity ?? 1);
      return shaderFeedback.planPrerollStart(nodeId, targetFrame, prerollFrames, clipOriginFrame, overrideSig, densityKey, historyKey);
    },
    getCanvasLeafPrerollStart: (nodeId, targetFrame, prerollFrames, clipOriginFrame, policy, outputDensity) => {
      const state = host.getState();
      const compNodes = state.document.compositor?.nodes;
      const overridesByNode = indexOverridesByNode(policy?.nodeOverrides);
      const overrideSig = compNodes ? computeSubtreeOverrideSig(nodeId, compNodes, overridesByNode) : "";
      const { rootDensity } = computeRootOutputDimensions(state.canvas.width, state.canvas.height, outputDensity ?? 1);
      return leaves.planPrerollStart(nodeId, targetFrame, prerollFrames, clipOriginFrame, overrideSig, rootDensity);
    },
    precompileShaders: async () => {
      await passes.precompileShaders();
      const doc = host.getState().document;
      const comp = doc.compositor;
      const usesFlow = Boolean(comp && Object.values(comp.nodes).some(n =>
        n.kind === "shader" && n.aovInputs !== undefined && Object.values(n.aovInputs).some(a => a.kind === "motion" || a.kind === "motion-pair")))
        || [...host.getVideosById().values()].some(v => v.reconstruction === "optical-flow");
      if (usesFlow) {
        const fmts = new Set<OffscreenSurfaceFormat>([OFFSCREEN_FORMAT]);
        if (
          comp?.workingSpace?.colorSpace === "linear-srgb"
          || (comp?.nodeSurfaceFormats && Object.values(comp.nodeSurfaceFormats).some(f => f === "rgba16f"))
        ) {
          fmts.add(FLOAT16_FORMAT);
        }
        await opticalFlow.precompile([...fmts]);
      }
    },
    waitSubmittedWorkDone: () => gpu.waitSubmittedWorkDone(),
    getOutputCanvas: () => presentation.getOutputCanvas(),
    isCpuReadbackOutput: () => presentation.isCpuReadbackOutput(),
    invalidateLeaf,
    invalidateAllLeaves,
    saveCanvasCheckpoint,
    clearTables,
    pruneLive,
    clearSurfacePool: (releaseCachedAssets = false) => {
      frameRenderer.clearCaches(true);
      shaderFeedback.clearAll();
      opticalFlow.clearCache();
      if (releaseCachedAssets) {
        leaves.invalidateAll();
        media.clearCachedTextures();
      }
      gpu.clearSurfacePool();
    },
    resetRenderStats: () => metrics.reset(),
    getRenderStats: () => metrics.snapshot(),
  };
}
