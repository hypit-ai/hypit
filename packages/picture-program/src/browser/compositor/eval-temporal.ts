import type { PictureCompositorNode } from "../../gpu-compositor.js";
import type { PictureRect } from "../../picture-space.js";
import { mat4Identity, pictureMagnification, type Mat4 } from "../../space-math.js";
import type { SampleInstant, TemporalSamplePoint } from "../../temporal-footprint.js";
import { yieldToMessages } from "../worker-scheduler.js";
import { MAX_RENDER_DENSITY } from "../display-surface.js";
import { surfTarget, surfView, type CompositorBackend } from "./backend-contract.js";
import type { MediaSurfaces } from "./media-surfaces.js";
import type { CompositorSessionMetrics } from "./session-metrics.js";
import type {
  CompositorSurface,
  OffscreenSurfaceFormat,
  RenderTarget,
  RuntimeCompositorNode,
} from "./types.js";

/**
 * Modular `temporal` operator evaluator extracted from `render-frame.ts`:
 * rotary shutter stationary bypass, single-surface affine/2.5D transform chain fast-path,
 * subframe-invariant cache scoping, and multi-sample additive/max accumulation.
 */

type TemporalNode = Extract<PictureCompositorNode, { readonly kind: "temporal" }>;
type ShutterChainEntry = {
  readonly id: string;
  readonly node: Extract<RuntimeCompositorNode, { readonly kind: "spatial" | "remap" | "box" }>;
};
type QuantizedRegion = { readonly region: PictureRect; readonly width: number; readonly height: number };

export type TemporalEvalContext = {
  readonly gpu: CompositorBackend;
  readonly metrics: CompositorSessionMetrics;
  readonly media: MediaSurfaces;
  readonly signal: AbortSignal | undefined;
  /** False while the frame draws straight into the canvas, whose texture only lives for one task. */
  readonly canYield: boolean;
  readonly compInstanceSeq: number;
  readonly activeDiscreteFrame: (inst: SampleInstant) => number;
  readonly instantCacheKey: (inst: SampleInstant) => string;
  readonly temporalScheduleFor: (node: TemporalNode, center: SampleInstant) => readonly TemporalSamplePoint[];
  readonly surfaceFormatFor: (id: string) => OffscreenSurfaceFormat;
  readonly nodeSupport: (id: string, inst: SampleInstant) => PictureRect;
  readonly quantizeRegion: (rect: PictureRect, density: number) => QuantizedRegion;
  readonly getSubtreeOverrideSig: (id: string) => string;
  readonly collectSubtreeMediaTokens: (rootId: string, inst: SampleInstant) => string;
  readonly isShutterSubtreeStationary: (
    inputId: string,
    schedule: readonly TemporalSamplePoint[],
    hostInstant: SampleInstant,
    density: number,
  ) => boolean;
  readonly tryAnalyzeShutterTransformChain: (
    inputId: string,
    hostDf: number,
  ) => { readonly baseId: string; readonly chain: readonly ShutterChainEntry[] } | null;
  readonly evalShutterTransformSample: (
    chain: readonly ShutterChainEntry[],
    sampleInst: SampleInstant,
  ) => { readonly mat: Mat4; readonly op: number } | null;
  readonly shutterChainIsStationary: (
    baseSup: PictureRect,
    samples: readonly { readonly mat: Mat4; readonly op: number; readonly weight: number }[],
  ) => boolean;
  readonly isDirectSurfaceTemporalInput: (id: string) => boolean;
  readonly withSubframeInvariantCache: <T>(
    enabled: boolean,
    fn: () => Promise<T>,
  ) => Promise<T>;
  readonly evalToSurface: (
    nodeId: string,
    density: number,
    requestedRegion: PictureRect | null,
    inst: SampleInstant,
    bypassShared?: boolean,
    mipmapped?: boolean,
  ) => Promise<CompositorSurface | null>;
  readonly renderIntoTarget: (
    nodeId: string,
    target: RenderTarget,
    targetRegion: PictureRect,
    targetW: number,
    targetH: number,
    worldMatrix: Mat4,
    opacity: number,
    clipRect: PictureRect | null,
    clipRadius: number,
    density: number,
    inst: SampleInstant,
    bypassShared?: boolean,
  ) => Promise<void>;
};

export async function evalTemporalNode(
  ctx: TemporalEvalContext,
  nodeId: string,
  node: TemporalNode,
  target: PictureRect,
  requestedRegion: PictureRect | null,
  density: number,
  inst: SampleInstant,
): Promise<CompositorSurface | null> {
  const {
    gpu,
    metrics,
    media,
    signal,
    canYield,
    compInstanceSeq,
    activeDiscreteFrame,
    instantCacheKey,
    temporalScheduleFor,
    surfaceFormatFor,
    nodeSupport,
    quantizeRegion,
    getSubtreeOverrideSig,
    collectSubtreeMediaTokens,
    isShutterSubtreeStationary,
    tryAnalyzeShutterTransformChain,
    evalShutterTransformSample,
    shutterChainIsStationary,
    isDirectSurfaceTemporalInput,
    withSubframeInvariantCache,
    evalToSurface,
    renderIntoTarget,
  } = ctx;

  const isShutter = node.semantics === "shutter";
  if (isShutter && inst.shutterHost !== undefined) {
    return await evalToSurface(node.input, density, requestedRegion, inst);
  }
  const schedule = temporalScheduleFor(node, inst);
  if (schedule.length <= 1) {
    return await evalToSurface(node.input, density, requestedRegion, schedule[0]!.instant);
  }
  if (isShutter && node.mode !== "max") {
    const hostInstant = inst;
    const hostDf = activeDiscreteFrame(hostInstant);
    if (isShutterSubtreeStationary(node.input, schedule, hostInstant, density)) {
      metrics.stats.temporalShutterBypassed += 1;
      return await evalToSurface(node.input, density, requestedRegion, hostInstant);
    }
    const analyzed = tryAnalyzeShutterTransformChain(node.input, hostDf);
    if (analyzed) {
      const evaluated: { readonly mat: Mat4; readonly op: number; readonly weight: number }[] = [];
      let chainOk = true;
      for (let i = 0; i < schedule.length; i++) {
        const ev = evalShutterTransformSample(analyzed.chain, schedule[i]!.instant);
        if (!ev) { chainOk = false; break; }
        evaluated.push({ mat: ev.mat, op: ev.op, weight: schedule[i]!.weight });
      }
      if (chainOk) {
        const baseSup = nodeSupport(analyzed.baseId, hostInstant);
        if (baseSup.width <= 0 || baseSup.height <= 0) return null;
        if (shutterChainIsStationary(baseSup, evaluated)) {
          metrics.stats.temporalShutterBypassed += 1;
          return await evalToSurface(node.input, density, requestedRegion, hostInstant);
        }
        let maxMag = 1;
        for (let i = 0; i < evaluated.length; i++) {
          if (evaluated[i]!.op <= 1e-5) continue;
          const mag = pictureMagnification(baseSup, evaluated[i]!.mat);
          if (mag > maxMag) maxMag = mag;
        }
        const baseDensity = Math.min(
          density * Math.min(MAX_RENDER_DENSITY, maxMag),
          gpu.maxTexSize / Math.max(1, Math.max(baseSup.width, baseSup.height)),
        );
        const baseSurf = await evalToSurface(analyzed.baseId, Math.max(1e-3, baseDensity), null, hostInstant, true);
        if (!baseSurf) return null;
        let ownedBase = baseSurf;
        if (baseSurf.externalSource) {
          ownedBase = media.materializeExternalSurface(baseSurf);
          gpu.releaseSurface(baseSurf);
        }
        const q = quantizeRegion(target, density);
        const acc = gpu.acquireSurface(q.width, q.height, q.region, surfaceFormatFor(nodeId));
        const accTarget = surfTarget(acc);
        try {
          gpu.clearTarget(accTarget, [0, 0, 0, 0]);
          for (let i = 0; i < evaluated.length; i++) {
            const s = evaluated[i]!;
            if (s.op <= 1e-5 || s.weight <= 0) continue;
            gpu.drawQuad(accTarget, q.region, q.width, q.height, surfView(ownedBase), ownedBase.region, s.mat, s.op * s.weight, null, 0, "add");
          }
          metrics.stats.temporalShutterFastDraws += 1;
          const subOv = getSubtreeOverrideSig(nodeId);
          acc.contentToken = `tfast:${compInstanceSeq}:${nodeId}:${ownedBase.contentToken}@${instantCacheKey(inst)}@${q.width}x${q.height}${subOv ? `|ov=${subOv}` : ""}`;
          return acc;
        } catch (err) {
          gpu.releaseSurface(acc);
          throw err;
        } finally {
          gpu.releaseSurface(ownedBase);
        }
      }
    }
  }

  const q = quantizeRegion(target, density);
  const directInput = isDirectSurfaceTemporalInput(node.input);
  const acc = gpu.acquireSurface(q.width, q.height, q.region, surfaceFormatFor(nodeId));
  const sampleSurf = directInput ? null : gpu.acquireSurface(q.width, q.height, q.region, surfaceFormatFor(node.input));
  const accTarget = surfTarget(acc);
  const sampleTarget = sampleSurf ? surfTarget(sampleSurf) : null;
  const blend = node.mode === "max" ? "max" : "add";
  const maxScheduleWeight = node.mode === "max"
    ? (schedule.reduce((m, s) => (s.weight > m ? s.weight : m), 0) || 1)
    : 1;

  try {
    return await withSubframeInvariantCache(isShutter, async () => {
      gpu.clearTarget(accTarget, [0, 0, 0, 0]);
      let renderedSubframes = 0;
      for (const { instant: sampleInstant, weight } of schedule) {
        signal?.throwIfAborted();
        if (weight <= 0) continue;
        const sampleOpacity = node.mode === "max" ? (weight / maxScheduleWeight) : weight;
        if (directInput) {
          const s = await evalToSurface(node.input, density, q.region, sampleInstant);
          if (s) {
            try {
              gpu.drawQuad(
                accTarget, q.region, q.width, q.height,
                s.externalSource ? null : surfView(s),
                s.region, mat4Identity(), sampleOpacity, null, 0, blend,
                null, s.uvRot || 0, s.externalSource || null,
              );
            } finally {
              gpu.releaseSurface(s);
            }
          }
        } else {
          gpu.clearTarget(sampleTarget!, [0, 0, 0, 0]);
          await renderIntoTarget(node.input, sampleTarget!, q.region, q.width, q.height, mat4Identity(), 1, null, 0, density, sampleInstant);
          gpu.drawQuad(accTarget, q.region, q.width, q.height, sampleSurf!.view!, q.region, mat4Identity(), sampleOpacity, null, 0, blend);
        }
        renderedSubframes += 1;
        // Submit in bounded batches so 11–17 subframe temporal accumulations never trip Windows WDDM 2s TDR.
        if (renderedSubframes % 4 === 0) {
          gpu.flush();
          if (canYield) await yieldToMessages();
        }
      }
      const subOv = getSubtreeOverrideSig(nodeId);
      acc.contentToken = `temp:${compInstanceSeq}:${nodeId}@${instantCacheKey(inst)}@${q.width}x${q.height}|m=${collectSubtreeMediaTokens(nodeId, inst)}${subOv ? `|ov=${subOv}` : ""}`;
      return acc;
    });
  } catch (err) {
    gpu.releaseSurface(acc);
    throw err;
  } finally {
    if (sampleSurf) gpu.releaseSurface(sampleSurf);
  }
}
