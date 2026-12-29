import type { WorkingColorSpace } from "../../compositor-graph.js";
import { resolveShaderBypassInputId, type PictureCompositorDocument } from "../../gpu-compositor.js";
import { isNodeShutterSubframeInvariant } from "../../node-descriptors.js";
import type { PictureRect } from "../../picture-space.js";
import type { PictureProgramState } from "../../program.js";
import {
  collectFrameTemporalFootprint,
  makeSampleInstant,
  type SampleClock,
  type SampleInstant,
} from "../../temporal-footprint.js";
import type { CompositorBackend } from "./backend-contract.js";
import type { ShaderDynamicResult } from "./eval-shader.js";
import type { LeafRenderer } from "./leaves.js";
import type { MediaSurfaces } from "./media-surfaces.js";
import type { CompositorSessionMetrics } from "./session-metrics.js";
import type { ShaderFeedbackManager } from "./shader-feedback.js";
import {
  OFFSCREEN_FORMAT,
  type CompositorPolicy,
  type CompositorSurface,
  type RuntimeCompositorNode,
  type RuntimeVideoEntry,
  type RuntimeVisualEntry,
} from "./types.js";

/**
 * Per-frame shared DAG surface cache, rotary-shutter subframe-invariant surface cache,
 * and depth AOV surface registry extracted from `render-frame.ts`.
 */

export type DagCacheEntry = {
  readonly key: string;
  readonly surf: CompositorSurface;
  remaining: number;
  released: boolean;
};

export type FrameDagSurfaceCacheDeps = {
  readonly gpu: CompositorBackend;
  readonly media: MediaSurfaces;
  readonly leaves: LeafRenderer;
  readonly shaderFeedback: ShaderFeedbackManager;
  readonly metrics: CompositorSessionMetrics;
  readonly state: PictureProgramState;
  readonly comp: PictureCompositorDocument;
  readonly compNodes: Readonly<Record<string, RuntimeCompositorNode>>;
  readonly rendersById: ReadonlyMap<string, RuntimeVisualEntry>;
  readonly videosById: ReadonlyMap<string, RuntimeVideoEntry>;
  readonly rootSpace: WorkingColorSpace;
  readonly frame: number;
  readonly clock: SampleClock;
  readonly outputDensity: number;
  readonly rootDensity: number;
  readonly rootDensityKey: number;
  readonly policy: CompositorPolicy | null;
  readonly precomputedDagUseCounts: ReadonlyMap<string, number> | null;
  readonly instantCacheKey: (inst: SampleInstant) => string;
  readonly getSubtreeOverrideSig: (nodeId: string) => string;
  readonly getFeedbackHistoryKey: (nodeId: string, overrideSig: string, outputDensity?: number) => string | undefined;
  readonly evalDynamic: (nodeId: string, node: RuntimeCompositorNode, inst?: SampleInstant) => unknown;
  readonly evalToSurface: (
    nodeId: string,
    density: number,
    requestedRegion: PictureRect | null,
    inst?: SampleInstant,
    bypassShared?: boolean,
    mipmapped?: boolean,
  ) => Promise<CompositorSurface | null>;
};

export type FrameDagSurfaceCache = {
  readonly hasAnyDepthAov: boolean;
  readonly requestedDepthNodes: Map<string, CompositorSurface | null>;
  readonly producedDepthByKey: Map<string, CompositorSurface>;
  depthNodeKey(id: string, sampleInst: SampleInstant, density: number): string;
  makeEmptyAovSurface(region: PictureRect): CompositorSurface;
  releaseRequestedDepthNodes(): void;
  isRuntimeSubframeInvariant(nodeId: string): boolean;
  isSubframeInvariantActive(): boolean;
  acquireSubframeInvariantSurface(
    nodeId: string,
    density: number,
    inst: SampleInstant,
    mipmapped?: boolean,
  ): Promise<CompositorSurface | null>;
  withSubframeInvariantCache<T>(enabled: boolean, fn: () => Promise<T>): Promise<T>;
  withSuspendedSubframeInvariantCache<T>(fn: () => Promise<T>): Promise<T>;
  dagUseCountFor(nodeId: string, inst: SampleInstant): number;
  acquireSharedSurface(
    nodeId: string,
    density: number,
    inst: SampleInstant,
    mipmapped?: boolean,
  ): Promise<DagCacheEntry | null>;
  consumeDagEntry(entry: DagCacheEntry | null | undefined): void;
  releaseDagCache(): void;
};

export function createFrameDagSurfaceCache(deps: FrameDagSurfaceCacheDeps): FrameDagSurfaceCache {
  const {
    gpu,
    media,
    leaves,
    shaderFeedback,
    metrics,
    state,
    comp,
    compNodes,
    rendersById,
    videosById,
    rootSpace,
    frame,
    clock,
    outputDensity,
    rootDensity,
    rootDensityKey,
    policy,
    precomputedDagUseCounts,
    instantCacheKey,
    getSubtreeOverrideSig,
    getFeedbackHistoryKey,
    evalDynamic,
    evalToSurface,
  } = deps;

  let subframeInvariantCache: Map<string, { readonly surf: CompositorSurface } | null> | null = null;
  let dagUseCountsMap: ReadonlyMap<string, number> | null = precomputedDagUseCounts;
  const dagSurfaceCache = new Map<string, DagCacheEntry>();
  const requestedDepthNodes = new Map<string, CompositorSurface | null>();
  const producedDepthByKey = new Map<string, CompositorSurface>();
  const runtimeInvariantCache = new Map<string, boolean>();
  const runtimeInvariantVisiting = new Set<string>();

  let hasAnyDepthAov = false;
  for (const cn of Object.values(compNodes)) {
    if (cn.kind === "shader" && cn.aovInputs !== undefined) {
      for (const aov of Object.values(cn.aovInputs)) {
        if (aov.kind === "depth") {
          hasAnyDepthAov = true;
          break;
        }
      }
      if (hasAnyDepthAov) break;
    }
  }

  function depthNodeKey(id: string, sampleInst: SampleInstant, d: number): string {
    return `${id}@${instantCacheKey(sampleInst)}@${Math.round(d * 1000)}`;
  }

  function releaseRequestedDepthNodes(): void {
    const released = new Set<CompositorSurface>();
    for (const surf of requestedDepthNodes.values()) {
      if (surf && !released.has(surf)) {
        released.add(surf);
        gpu.releaseSurface(surf);
      }
    }
    requestedDepthNodes.clear();
    for (const surf of producedDepthByKey.values()) {
      if (!released.has(surf)) {
        released.add(surf);
        gpu.releaseSurface(surf);
      }
    }
    producedDepthByKey.clear();
  }

  function makeEmptyAovSurface(region: PictureRect): CompositorSurface {
    return {
      tex: null,
      view: gpu.empty2dView,
      width: 1,
      height: 1,
      format: OFFSCREEN_FORMAT,
      region,
      pooled: false,
      contentToken: "aov-empty",
    };
  }

  function isRuntimeSubframeInvariant(nodeId: string): boolean {
    if (runtimeInvariantCache.has(nodeId)) return runtimeInvariantCache.get(nodeId)!;
    if (runtimeInvariantVisiting.has(nodeId)) return false;
    const node = compNodes[nodeId];
    if (!node) return true;
    runtimeInvariantVisiting.add(nodeId);
    const inv = isNodeShutterSubframeInvariant(node, {
      isChildInvariant: isRuntimeSubframeInvariant,
      isVideoSourceDynamic: sourceId => videosById.get(sourceId)?.currentFrameSubframeVarying === true,
      isCanvasLeafSelfInvariant: canvasNode => {
        const leaf = rendersById.get(nodeId);
        const tm = leaf?.temporal ?? canvasNode.temporal;
        const hasAnimParams = Boolean(leaf?.animatedParams && Object.keys(leaf.animatedParams).length > 0);
        return canvasNode.contract?.temporal === "static"
          || tm?.mode === "sequential"
          || (tm?.mode === "static" && !hasAnimParams);
      },
    });
    runtimeInvariantVisiting.delete(nodeId);
    runtimeInvariantCache.set(nodeId, inv);
    return inv;
  }

  function releaseSubframeInvariantCache(cache: Map<string, { readonly surf: CompositorSurface } | null> | null): void {
    if (!cache) return;
    for (const entry of cache.values()) {
      if (entry && entry.surf) gpu.releaseSurface(entry.surf);
    }
    cache.clear();
  }

  async function acquireSubframeInvariantSurface(
    nodeId: string,
    density: number,
    inst: SampleInstant,
    mipmapped = false,
  ): Promise<CompositorSurface | null> {
    const key = nodeId + "@" + Math.round(density * 1000) + (mipmapped ? ":mip" : "");
    const hit = subframeInvariantCache!.get(key);
    if (hit !== undefined) {
      metrics.stats.temporalInvariantHits += 1;
      return hit ? { ...hit.surf, pooled: false } : null;
    }
    const hostInstant = makeSampleInstant(inst.shutterHost!.progFrameRat, clock);
    const prevCache = subframeInvariantCache;
    subframeInvariantCache = null;
    let surf: CompositorSurface | null;
    try {
      surf = await evalToSurface(nodeId, density, null, hostInstant, true, mipmapped);
    } finally {
      subframeInvariantCache = prevCache;
    }
    if (!surf) {
      subframeInvariantCache!.set(key, null);
      return null;
    }
    if (surf.externalSource) surf = media.materializeExternalSurface(surf, mipmapped);
    subframeInvariantCache!.set(key, { surf });
    return { ...surf, pooled: false };
  }

  async function withSubframeInvariantCache<T>(enabled: boolean, fn: () => Promise<T>): Promise<T> {
    const prevInvCache = subframeInvariantCache;
    const localInvCache = enabled ? new Map<string, { readonly surf: CompositorSurface } | null>() : null;
    subframeInvariantCache = localInvCache;
    try {
      return await fn();
    } finally {
      subframeInvariantCache = prevInvCache;
      releaseSubframeInvariantCache(localInvCache);
    }
  }

  async function withSuspendedSubframeInvariantCache<T>(fn: () => Promise<T>): Promise<T> {
    const prevInvCache = subframeInvariantCache;
    subframeInvariantCache = null;
    try {
      return await fn();
    } finally {
      subframeInvariantCache = prevInvCache;
    }
  }

  function dagUseCountFor(nodeId: string, inst: SampleInstant): number {
    if (dagUseCountsMap === null) {
      dagUseCountsMap = collectFrameTemporalFootprint({
        compositor: comp,
        spans: state.document.spans,
        workingSpace: rootSpace,
        frame,
        frameCount: state.frameCount,
        clock,
        ...(policy?.motionBlurSamplesCap === undefined ? {} : { motionBlurSamplesCap: policy.motionBlurSamplesCap }),
        getFeedbackPrerollStart: (fbNodeId, targetPf, prerollFrames, clipOriginPf) => {
          const ovSig = getSubtreeOverrideSig(fbNodeId);
          const hKey = getFeedbackHistoryKey(fbNodeId, ovSig, outputDensity);
          return shaderFeedback.planPrerollStart(fbNodeId, targetPf, prerollFrames, clipOriginPf, ovSig, rootDensityKey, hKey);
        },
        getCanvasLeafPrerollStart: (leafNodeId, targetPf, prerollFrames, clipOriginPf) =>
          leaves.planPrerollStart(leafNodeId, targetPf, prerollFrames, clipOriginPf, getSubtreeOverrideSig(leafNodeId), rootDensity),
        resolveShaderBypass: (shaderNodeId, shaderNode, sInst) => {
          const rtNode = compNodes[shaderNodeId];
          if (!rtNode || rtNode.kind !== "shader") return null;
          const ev = evalDynamic(shaderNodeId, rtNode, sInst) as ShaderDynamicResult | null;
          return resolveShaderBypassInputId(shaderNode, ev?.uniforms, ev?.spatial);
        },
      }).dagUseCounts;
    }
    const key = `${nodeId}|${inst.key}|${inst.shutterHost?.key ?? ""}`;
    return dagUseCountsMap.get(key) ?? 1;
  }

  async function acquireSharedSurface(
    nodeId: string,
    density: number,
    inst: SampleInstant,
    mipmapped = false,
  ): Promise<DagCacheEntry | null> {
    const useCount = dagUseCountFor(nodeId, inst);
    const key = `${nodeId}|${inst.key}|${inst.shutterHost?.key ?? ""}@${Math.round(density * 1000)}${mipmapped ? ":mip" : ""}`;
    let entry = dagSurfaceCache.get(key);
    if (!entry) {
      let surf = await evalToSurface(nodeId, density, null, inst, true, mipmapped);
      if (!surf) return null;
      if (surf.externalSource) surf = media.materializeExternalSurface(surf, mipmapped);
      entry = { key, surf, remaining: useCount, released: false };
      dagSurfaceCache.set(key, entry);
    }
    return entry;
  }

  function consumeDagEntry(entry: DagCacheEntry | null | undefined): void {
    if (!entry || entry.released) return;
    entry.remaining -= 1;
    if (entry.remaining <= 0) {
      entry.released = true;
      dagSurfaceCache.delete(entry.key);
      gpu.releaseSurface(entry.surf);
    }
  }

  function releaseDagCache(): void {
    for (const entry of dagSurfaceCache.values()) {
      if (!entry.released) {
        entry.released = true;
        gpu.releaseSurface(entry.surf);
      }
    }
    dagSurfaceCache.clear();
  }

  return {
    hasAnyDepthAov,
    requestedDepthNodes,
    producedDepthByKey,
    depthNodeKey,
    makeEmptyAovSurface,
    releaseRequestedDepthNodes,
    isRuntimeSubframeInvariant,
    isSubframeInvariantActive: () => subframeInvariantCache !== null,
    acquireSubframeInvariantSurface,
    withSubframeInvariantCache,
    withSuspendedSubframeInvariantCache,
    dagUseCountFor,
    acquireSharedSurface,
    consumeDagEntry,
    releaseDagCache,
  };
}
