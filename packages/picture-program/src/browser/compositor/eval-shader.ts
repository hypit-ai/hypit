import {
  addRational,
  compareRational,
  rational,
  rationalToNumber,
  subtractRational,
} from "@hypit/temporal/algebra";
import { compositorChildIds } from "../../compositor-graph.js";
import {
  DEFAULT_MOTION_AOV_DIRECTION,
  resolveShaderBypassInputId,
  shaderFeedbackPrerollFrames,
  type PictureCompositorDocument,
  type PictureSpatialEvaluation,
  type PictureUniformValue,
} from "../../gpu-compositor.js";
import { createFatalGpuRenderError } from "../../wgsl-params.js";
import type { PictureRect } from "../../picture-space.js";
import {
  mat4Identity,
  projectPicture,
  rectExpand,
  rectIntersect,
  rectUnion,
} from "../../space-math.js";
import {
  computeMotionNeighborInstants,
  computeShaderTemporalTapInstant,
  makeSampleInstant,
  resolveSpanOriginProgFrame,
  type SampleClock,
  type SampleInstant,
} from "../../temporal-footprint.js";
import {
  computeSpatialClip,
  rectsApproxEqual,
  solveNodeWorkRegion,
} from "./frame-geometry.js";
import { formatFeedbackHistoryKey } from "./frame-fingerprint.js";
import { surfTarget, type CompositorBackend, type FragmentTextureBindingValue } from "./backend-contract.js";
import type { MediaSurfaces } from "./media-surfaces.js";
import type { OpticalFlowEngine } from "./optical-flow.js";
import type { ShaderAndGradePasses } from "./passes.js";
import type { CompositorSessionMetrics } from "./session-metrics.js";
import type { FeedbackBufferSpec, ShaderFeedbackManager } from "./shader-feedback.js";
import { renderSpace3dNode, type Space3dBspCache, type Space3dEvaluation } from "./space3d-bsp.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  type CompositorHostDeps,
  type CompositorPolicy,
  type CompositorSurface,
  type OffscreenSurfaceFormat,
  type RuntimeCompositorNode,
  type RuntimeVideoEntry,
} from "./types.js";

/**
 * Modular NF-4 `shader` node evaluator extracted from `render-frame.ts`:
 * work-region planning (`solveNodeWorkRegion`), GPU persistent feedback stepping,
 * declarative temporal taps, on-demand motion / motion-pair / depth AOVs, analytic
 * spatial & source velocity builtins, and multi-pass fragment/compute execution.
 */

export type ShaderDynamicResult = {
  readonly uniforms: Record<string, PictureUniformValue>;
  readonly spatial?: PictureSpatialEvaluation;
};

type QuantizedRegion = { readonly region: PictureRect; readonly width: number; readonly height: number };
type ShaderNode = Extract<RuntimeCompositorNode, { readonly kind: "shader" }>;

export type ShaderEvalContext = {
  readonly gpu: CompositorBackend;
  readonly metrics: CompositorSessionMetrics;
  readonly host: CompositorHostDeps;
  readonly media: MediaSurfaces;
  readonly passes: ShaderAndGradePasses;
  readonly opticalFlow: OpticalFlowEngine;
  readonly shaderFeedback: ShaderFeedbackManager;
  readonly space3dBspCache: Space3dBspCache;
  readonly comp: PictureCompositorDocument;
  readonly compNodes: Readonly<Record<string, RuntimeCompositorNode>>;
  readonly videosById: ReadonlyMap<string, RuntimeVideoEntry>;
  readonly policy: CompositorPolicy | null;
  readonly signal: AbortSignal | undefined;
  readonly clock: SampleClock;
  readonly maxProgFrame: number;
  readonly rootDensity: number;
  readonly rootDensityKey: number;
  readonly compInstanceSeq: number;
  readonly feedbackSubtreeFingerprint: (nodeId: string) => string;
  /** Motion already measured for this frame, shared by its shutter samples. */
  readonly frameMotion: Map<string, { readonly outputs: readonly (readonly [string, CompositorSurface])[]; readonly release: () => void }>;
  readonly requestedDepthNodes: Map<string, CompositorSurface | null>;
  readonly producedDepthByKey: Map<string, CompositorSurface>;
  readonly isNodeActive: (nodeId: string, df: number) => boolean;
  readonly activeDiscreteFrame: (inst: SampleInstant) => number;
  readonly instantCacheKey: (inst: SampleInstant) => string;
  readonly nodeIsLinear: (id: string) => boolean;
  readonly surfaceFormatFor: (id: string) => OffscreenSurfaceFormat;
  readonly nodeSupport: (id: string, inst: SampleInstant) => PictureRect;
  readonly evalDynamic: (id: string, node: RuntimeCompositorNode, inst: SampleInstant) => unknown;
  readonly quantizeRegion: (rect: PictureRect, density: number) => QuantizedRegion;
  readonly getSubtreeOverrideSig: (id: string) => string;
  readonly makeEmptyAovSurface: (region: PictureRect) => CompositorSurface;
  readonly findSpace3dNodeId: (startId: string, sampleInst: SampleInstant) => string | null;
  readonly depthNodeKey: (id: string, sampleInst: SampleInstant, d: number) => string;
  readonly withSuspendedSubframeInvariantCache: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly acquireInputSurfaceOrHandoff: (
    childId: string,
    q: QuantizedRegion,
    requiredFmt: OffscreenSurfaceFormat,
    density: number,
    inst: SampleInstant,
    requireOwnedCopy?: boolean,
    mipmapped?: boolean,
    nearest?: boolean,
  ) => Promise<CompositorSurface>;
  readonly evalToSurface: (
    nodeId: string,
    density: number,
    requestedRegion: PictureRect | null,
    inst: SampleInstant,
    bypassShared?: boolean,
    mipmapped?: boolean,
  ) => Promise<CompositorSurface | null>;
};

export async function evalShaderNode(
  ctx: ShaderEvalContext,
  nodeId: string,
  node: ShaderNode,
  requestedRegion: PictureRect | null,
  density: number,
  inst: SampleInstant,
  mipmapped: boolean,
): Promise<CompositorSurface | null> {
  const {
    gpu,
    metrics,
    host,
    media,
    passes,
    opticalFlow,
    shaderFeedback,
    space3dBspCache,
    comp,
    compNodes,
    videosById,
    policy,
    signal,
    clock,
    maxProgFrame,
    rootDensity,
    rootDensityKey,
    compInstanceSeq,
    feedbackSubtreeFingerprint,
    frameMotion,
    requestedDepthNodes,
    producedDepthByKey,
    isNodeActive,
    activeDiscreteFrame,
    instantCacheKey,
    nodeIsLinear,
    surfaceFormatFor,
    nodeSupport,
    evalDynamic,
    quantizeRegion,
    getSubtreeOverrideSig,
    makeEmptyAovSurface,
    findSpace3dNodeId,
    depthNodeKey,
    withSuspendedSubframeInvariantCache,
    acquireInputSurfaceOrHandoff,
    evalToSurface,
  } = ctx;

  const state = host.getState();
  const hasFeedback = node.feedback !== undefined;
  const effInst = hasFeedback && inst.shutterHost !== undefined
    ? makeSampleInstant(inst.shutterHost.progFrameRat, clock)
    : inst;
  const rootEv = evalDynamic(nodeId, node, effInst) as ShaderDynamicResult | null;
  const rootSp = rootEv?.spatial ?? {};
  // Declarative zero-strength bypass: forward upstream input zero-copy without allocating AOVs or running passes.
  const bypassForwardId = resolveShaderBypassInputId(node, rootEv?.uniforms, rootSp);
  if (bypassForwardId !== null) {
    return await evalToSurface(bypassForwardId, density, requestedRegion, effInst, false, mipmapped);
  }
  const inputIds = Object.values(node.inputs);
  const contentInputIds = node.inputEncodings === undefined
    ? inputIds
    : Object.entries(node.inputs)
      .filter(([k]) => node.inputEncodings![k] !== "data")
      .map(([, cid]) => cid);
  const regionInputIds = contentInputIds.length > 0 ? contentInputIds : inputIds;
  const tapEntries = node.temporalInputs !== undefined ? Object.entries(node.temporalInputs) : [];
  const aovEntries = node.aovInputs !== undefined ? Object.entries(node.aovInputs) : [];
  const optionalInputSet = node.optionalInputs !== undefined ? new Set(node.optionalInputs) : null;
  const multiSampledInputNames = new Set<string>();
  for (const [, tap] of tapEntries) {
    multiSampledInputNames.add(tap.input);
  }
  for (const [, aov] of aovEntries) {
    if (aov.kind === "motion") {
      multiSampledInputNames.add(aov.input);
    } else if (aov.kind === "motion-pair") {
      multiSampledInputNames.add(aov.from);
      multiSampledInputNames.add(aov.to);
    }
  }

  let baseRegion: PictureRect;
  let neighborUnion: PictureRect | null = null;
  if (hasFeedback) {
    baseRegion = node.reference;
  } else {
    const supportRects: PictureRect[] = [];
    for (const cid of regionInputIds) supportRects.push(nodeSupport(cid, effInst));
    for (const [, tap] of tapEntries) {
      if (node.inputEncodings?.[tap.input] === "data" && contentInputIds.length > 0) continue;
      const childId = node.inputs[tap.input]!;
      const tapInst = computeShaderTemporalTapInstant({ tap, center: effInst, maxProgFrame, clock });
      if (tapInst !== null) supportRects.push(nodeSupport(childId, tapInst));
    }
    baseRegion = supportRects.length === 0 ? node.reference : rectUnion(supportRects);
    if (rootSp.includeReference) baseRegion = rectUnion([baseRegion, node.reference]);
    const motionAovs = aovEntries.filter(([, a]) => a.kind === "motion");
    if (motionAovs.length > 0) {
      const nbrs = computeMotionNeighborInstants({ center: effInst, maxProgFrame, clock });
      const nbrRects: PictureRect[] = [];
      for (const [, aov] of motionAovs) {
        if (aov.kind !== "motion") continue;
        const childId = node.inputs[aov.input];
        if (childId === undefined) continue;
        const dir = aov.direction ?? DEFAULT_MOTION_AOV_DIRECTION;
        if ((dir === "backward" || dir === "centered") && nbrs.prev !== null) {
          nbrRects.push(nodeSupport(childId, nbrs.prev));
        }
        if ((dir === "forward" || dir === "centered") && nbrs.next !== null) {
          nbrRects.push(nodeSupport(childId, nbrs.next));
        }
      }
      if (nbrRects.length > 0) neighborUnion = rectUnion(nbrRects);
    }
  }
  if (baseRegion.width <= 0 || baseRegion.height <= 0) return null;

  let currentRegion = baseRegion;
  for (const pass of node.passes) if (pass.outset) currentRegion = rectExpand(currentRegion, pass.outset);
  if (rootSp.outset) currentRegion = rectExpand(currentRegion, rootSp.outset);
  const clipRect = computeSpatialClip(node.reference, rootSp.clip, rootSp.clipInset);
  if (clipRect) currentRegion = rectIntersect(currentRegion, clipRect);
  if (currentRegion.width <= 0 || currentRegion.height <= 0) return null;

  const samplingBounds = neighborUnion && neighborUnion.width > 0 && neighborUnion.height > 0
    ? rectUnion([baseRegion, neighborUnion, currentRegion])
    : rectUnion([baseRegion, currentRegion]);
  const { outputRegion, workRegion } = solveNodeWorkRegion({
    outputDomain: currentRegion,
    samplingBounds,
    requestedRegion,
    inputMargin: node.inputMargin ?? "unbounded",
    lockToFullDomain: hasFeedback,
  });
  if (outputRegion.width <= 0 || outputRegion.height <= 0) return null;

  const evalDensity = hasFeedback ? rootDensity : density;
  const qFull = quantizeRegion(outputRegion, evalDensity);
  const qWork = workRegion === outputRegion || rectsApproxEqual(workRegion, outputRegion)
    ? qFull
    : quantizeRegion(workRegion, evalDensity);
  const nodeFmt = surfaceFormatFor(nodeId);
  const frameDurationSec = state.frameRate.denominator / Math.max(1, state.frameRate.numerator);

  const resolvePrimaryVideoSourceId = (sampleDf: number): string | null => {
    if (node.sourceTime !== undefined || inputIds.length === 0) return null;
    let foundVideoId: string | null = null;
    let ambiguous = false;
    const seenVel = new Set<string>();
    const findVid = (cid: string): void => {
      if (ambiguous || seenVel.has(cid)) return;
      seenVel.add(cid);
      if (!isNodeActive(cid, sampleDf)) return;
      const cn = compNodes[cid];
      if (!cn) return;
      if (cn.kind === "video") {
        if (foundVideoId === null) foundVideoId = cn.sourceId;
        else if (foundVideoId !== cn.sourceId) ambiguous = true;
        return;
      }
      for (const sub of compositorChildIds(cn)) findVid(sub);
    };
    for (const cid of inputIds) findVid(cid);
    return ambiguous ? null : foundVideoId;
  };

  const mipmappedSources = new Set<string>();
  for (const pass of node.passes) {
    if (pass.mipmapped === true) mipmappedSources.add(pass.id);
    if (pass.samplers !== undefined) {
      for (const [bindingName, samplerSpec] of Object.entries(pass.samplers)) {
        if (samplerSpec.filter === "mipmap-linear") {
          const srcKey = pass.inputs[bindingName];
          if (srcKey !== undefined) mipmappedSources.add(srcKey);
        }
      }
    }
  }

  const feedbackSourcePrec = new Map<string, OffscreenSurfaceFormat>();
  if (node.feedback !== undefined) {
    for (const spec of Object.values(node.feedback.buffers)) {
      const want = spec.precision === "rgba8" ? OFFSCREEN_FORMAT : FLOAT16_FORMAT;
      if (feedbackSourcePrec.get(spec.source) !== FLOAT16_FORMAT) {
        feedbackSourcePrec.set(spec.source, want);
      }
    }
  }

  const lastUsePass = new Map<string, number>();
  for (let pIdx = 0; pIdx < node.passes.length; pIdx++) {
    const pass = node.passes[pIdx]!;
    for (const sourceKey of Object.values(pass.inputs)) {
      lastUsePass.set(sourceKey, pIdx);
    }
  }
  if (node.feedback !== undefined) {
    for (const spec of Object.values(node.feedback.buffers)) {
      lastUsePass.set(spec.source, node.passes.length);
    }
  }

  const runShaderStep = async (
    stepInst: SampleInstant,
    stepPf: number,
    isTargetStep: boolean,
    clipOriginPf: number,
    feedbackSurfaces: ReadonlyMap<string, CompositorSurface> | null,
  ): Promise<CompositorSurface | null> => {
    const ev = stepInst === effInst ? rootEv : (evalDynamic(nodeId, node, stepInst) as ShaderDynamicResult | null);
    const pf = stepInst.progFrame;
    const tSec = rationalToNumber(stepInst.timeRat);
    const sourceTimeSec = node.sourceTime !== undefined
      ? (host.timeEval.readSourceTimeSec(node.sourceTime, stepInst) ?? tSec)
      : tSec;
    let sourceVelocity = 1;
    if (node.sourceTime !== undefined) {
      sourceVelocity = host.timeEval.readSourceTimeVelocity(node.sourceTime, stepInst) ?? 1;
    } else {
      const activeVideoSourceId = resolvePrimaryVideoSourceId(activeDiscreteFrame(stepInst));
      if (activeVideoSourceId !== null) {
        const ve = videosById.get(activeVideoSourceId);
        if (ve?.sourceTime !== undefined) {
          sourceVelocity = host.timeEval.evalTimeMapVelocityAtInstant(ve.sourceTime, stepInst) ?? 1;
        }
      }
    }

    const resolvedTaps: readonly { readonly name: string; readonly childId: string; readonly tapInst: SampleInstant | null }[] =
      tapEntries.map(([tapName, tap]) => {
        const childId = node.inputs[tap.input]!;
        return {
          name: tapName,
          childId,
          tapInst: computeShaderTemporalTapInstant({ tap, center: stepInst, maxProgFrame, clock }),
        };
      });

    const buffers = new Map<string, CompositorSurface>();
    const ownedBuffers = new Set<CompositorSurface>();
    const aovReleases: (() => void)[] = [];
    const depthSpaceByAovName = new Map<string, string | null>();
    const registeredDepthKeys = new Map<string, string>();
    if (feedbackSurfaces !== null) {
      for (const [fbName, fbSurf] of feedbackSurfaces) {
        buffers.set(fbName, fbSurf);
      }
    }

    try {
      for (const [aovName, aov] of aovEntries) {
        if (aov.kind !== "depth") continue;
        const childId = node.inputs[aov.input];
        const space3dId = childId !== undefined ? findSpace3dNodeId(childId, stepInst) : null;
        depthSpaceByAovName.set(aovName, space3dId);
        if (space3dId !== null) {
          const dKey = depthNodeKey(space3dId, stepInst, evalDensity);
          if (!registeredDepthKeys.has(space3dId) && !requestedDepthNodes.has(dKey)) {
            requestedDepthNodes.set(dKey, null);
            registeredDepthKeys.set(space3dId, dKey);
          }
        }
      }

      const inputTokenParts: string[] = [];
      for (const [inputName, childId] of Object.entries(node.inputs)) {
        const needsMip = mipmappedSources.has(inputName);
        const isDataInput = node.inputEncodings?.[inputName] === "data";
        const inputFmt = surfaceFormatFor(childId);
        const needOwned = !isTargetStep || multiSampledInputNames.has(inputName);
        let surf: CompositorSurface;
        if (!isNodeActive(childId, activeDiscreteFrame(stepInst))) {
          surf = gpu.acquireSurface(qWork.width, qWork.height, qWork.region, inputFmt, needsMip);
          gpu.clearTarget(surfTarget(surf), [0, 0, 0, 0]);
          if (needsMip && (surf.mipLevelCount ?? 1) > 1 && surf.tex) {
            gpu.flushPendingClear(surf.renderView ?? surf.view);
            gpu.generateMipmaps(surf);
          }
          surf.contentToken = `empty:${qWork.width}x${qWork.height}`;
        } else {
          surf = await acquireInputSurfaceOrHandoff(childId, qWork, inputFmt, evalDensity, stepInst, needOwned, needsMip, isDataInput);
        }
        inputTokenParts.push(`${inputName}=${surf.contentToken}`);
        buffers.set(inputName, surf);
        ownedBuffers.add(surf);
      }

      if (resolvedTaps.length > 0) {
        await withSuspendedSubframeInvariantCache(async () => {
          for (const tap of resolvedTaps) {
            const needsMip = mipmappedSources.has(tap.name);
            const tapFmt = surfaceFormatFor(tap.childId);
            let surf: CompositorSurface;
            if (tap.tapInst === null || !isNodeActive(tap.childId, activeDiscreteFrame(tap.tapInst))) {
              surf = gpu.acquireSurface(qWork.width, qWork.height, qWork.region, tapFmt, needsMip);
              gpu.clearTarget(surfTarget(surf), [0, 0, 0, 0]);
              if (needsMip && (surf.mipLevelCount ?? 1) > 1 && surf.tex) {
                gpu.flushPendingClear(surf.renderView ?? surf.view);
                gpu.generateMipmaps(surf);
              }
              surf.contentToken = `empty:${qWork.width}x${qWork.height}`;
            } else {
              surf = await acquireInputSurfaceOrHandoff(tap.childId, qWork, tapFmt, evalDensity, tap.tapInst, true, needsMip);
            }
            inputTokenParts.push(`${tap.name}=${surf.contentToken}`);
            buffers.set(tap.name, surf);
            ownedBuffers.add(surf);
          }
        });
      }

      if (aovEntries.length > 0) {
        const resolvedDepthBySpaceId = new Map<string, CompositorSurface>();
        const motionNeighborsByInput = new Map<string, { prevSurf: CompositorSurface | null; nextSurf: CompositorSurface | null; prevFetched: boolean; nextFetched: boolean }>();
        const aovNeighbors = aovEntries.some(([, a]) => a.kind === "motion")
          ? computeMotionNeighborInstants({ center: stepInst, maxProgFrame, clock })
          : null;
        const getMotionNeighbor = async (inputName: string, side: "prev" | "next"): Promise<CompositorSurface | null> => {
          let rec = motionNeighborsByInput.get(inputName);
          if (!rec) {
            rec = { prevSurf: null, nextSurf: null, prevFetched: false, nextFetched: false };
            motionNeighborsByInput.set(inputName, rec);
          }
          if (side === "prev" && rec.prevFetched) return rec.prevSurf;
          if (side === "next" && rec.nextFetched) return rec.nextSurf;
          const nbrInst = side === "prev" ? aovNeighbors?.prev ?? null : aovNeighbors?.next ?? null;
          const childId = node.inputs[inputName]!;
          let surf: CompositorSurface | null = null;
          if (nbrInst !== null && isNodeActive(childId, activeDiscreteFrame(nbrInst))) {
            surf = await withSuspendedSubframeInvariantCache(() =>
              acquireInputSurfaceOrHandoff(childId, qWork, surfaceFormatFor(childId), evalDensity, nbrInst, true, false),
            );
            ownedBuffers.add(surf);
          }
          if (side === "prev") {
            rec.prevSurf = surf;
            rec.prevFetched = true;
          } else {
            rec.nextSurf = surf;
            rec.nextFetched = true;
          }
          return surf;
        };

        const shaderLinear = nodeIsLinear(nodeId);
        const unitRect: PictureRect = { x: 0, y: 0, width: 1, height: 1 };
        for (const [aovName, aov] of aovEntries) {
          if (aov.kind === "depth") {
            if (!gpu.hasFloat16Render) {
              throw createFatalGpuRenderError(
                `Shader "${nodeId}" depth AOV "${aovName}" requires float16 render target support (EXT_color_buffer_float or EXT_color_buffer_half_float), which is unavailable on this GPU context.`,
              );
            }
            const space3dId = depthSpaceByAovName.get(aovName) ?? null;
            if (space3dId === null) {
              buffers.set(aovName, makeEmptyAovSurface(qWork.region));
              continue;
            }
            let depthSurf = resolvedDepthBySpaceId.get(space3dId) ?? null;
            if (depthSurf === null) {
              const dKey = registeredDepthKeys.get(space3dId) ?? depthNodeKey(space3dId, stepInst, evalDensity);
              const cachedProduced = producedDepthByKey.get(dKey) ?? null;
              let rawDepth = cachedProduced ?? requestedDepthNodes.get(dKey) ?? null;
              let ownsRawDepth = registeredDepthKeys.delete(space3dId);
              if (ownsRawDepth) {
                requestedDepthNodes.delete(dKey);
              }
              // When the surface is owned by frame-level `producedDepthByKey`, do not release it locally.
              if (cachedProduced !== null && rawDepth === cachedProduced) {
                ownsRawDepth = false;
              }
              if (rawDepth === null) {
                const s3dNode = compNodes[space3dId];
                if (s3dNode && s3dNode.kind === "space-3d" && isNodeActive(space3dId, activeDiscreteFrame(stepInst))) {
                  const s3dEv = evalDynamic(space3dId, s3dNode, stepInst) as Space3dEvaluation | null;
                  const s3dFull = quantizeRegion(s3dNode.reference, evalDensity);
                  const discardedColor = await renderSpace3dNode({
                    gpu,
                    metrics,
                    passes,
                    nodeId: space3dId,
                    node: s3dNode,
                    ev: s3dEv,
                    qFull: s3dFull,
                    nodeFmt: surfaceFormatFor(space3dId),
                    isLinear: nodeIsLinear(space3dId),
                    density: evalDensity,
                    instant: stepInst,
                    bspCache: space3dBspCache,
                    evalChildSurface: (cid, texDensity, ci) => evalToSurface(cid, texDensity, null, ci, false, true),
                    materializeExternalSurface: surf => media.materializeExternalSurface(surf, true),
                    onDepthSurface: d => { rawDepth = d; },
                  });
                  gpu.releaseSurface(discardedColor);
                  if (rawDepth !== null) {
                    producedDepthByKey.set(dKey, rawDepth);
                    ownsRawDepth = false;
                  }
                }
              }
              if (rawDepth === null) {
                depthSurf = makeEmptyAovSurface(qWork.region);
              } else {
                if (rawDepth.width !== qWork.width || rawDepth.height !== qWork.height || !rectsApproxEqual(rawDepth.region, qWork.region)) {
                  const aligned = gpu.acquireSurface(qWork.width, qWork.height, qWork.region, FLOAT16_FORMAT);
                  try {
                    const aTarget = surfTarget(aligned);
                    gpu.clearTarget(aTarget, [0, 0, 0, 0]);
                    gpu.flushPendingClear(rawDepth.view);
                    gpu.drawQuad(aTarget, qWork.region, qWork.width, qWork.height, rawDepth.view!, rawDepth.region, mat4Identity(), 1, null, 0, "none", null, 0, null, "nearest");
                    aligned.contentToken = `${rawDepth.contentToken}|align:${qWork.width}x${qWork.height}`;
                  } catch (err) {
                    gpu.releaseSurface(aligned);
                    if (ownsRawDepth) gpu.releaseSurface(rawDepth);
                    throw err;
                  }
                  if (ownsRawDepth) gpu.releaseSurface(rawDepth);
                  rawDepth = aligned;
                  ownsRawDepth = true;
                }
                if (ownsRawDepth) ownedBuffers.add(rawDepth);
                depthSurf = rawDepth;
              }
              resolvedDepthBySpaceId.set(space3dId, depthSurf);
            }
            buffers.set(aovName, depthSurf);
          } else if (aov.kind === "motion-pair") {
            const surfA = buffers.get(aov.from)!;
            const surfB = buffers.get(aov.to)!;
            const tokA = surfA.contentToken;
            const tokB = surfB.contentToken;
            const pairKey = tokA.length > 0 && tokB.length > 0
              ? `aovPair:${tokA}\0${tokB}:${surfA.width}x${surfA.height}:${shaderLinear ? 1 : 0}`
              : null;
            const handle = opticalFlow.computeFlowAov({ cacheKey: pairKey, surfA, surfB, isLinear: shaderLinear });
            aovReleases.push(handle.release);
            buffers.set(aovName, handle.flowSurf);
            if (aov.cut !== undefined) buffers.set(aov.cut, handle.cutSurf);
          } else {
            const motionKey = policy?.motionPerFrame === true && stepInst.shutterHost !== undefined
              ? [nodeId, aovName, stepInst.shutterHost.progFrame, qWork.width, qWork.height, qWork.region.x, qWork.region.y].join("|")
              : null;
            const measured = motionKey === null ? undefined : frameMotion.get(motionKey);
            if (measured !== undefined) {
              for (const [name, surface] of measured.outputs) buffers.set(name, surface);
              continue;
            }
            const keepMotion = (handle: { readonly release: () => void }, outputs: readonly (readonly [string | undefined, CompositorSurface])[]): void => {
              const named = outputs.flatMap(([name, surface]) => name === undefined ? [] : [[name, surface] as const]);
              for (const [name, surface] of named) buffers.set(name, surface);
              if (motionKey === null) aovReleases.push(handle.release);
              else frameMotion.set(motionKey, { outputs: named, release: handle.release });
            };
            const currSurf = buffers.get(aov.input)!;
            const inputLinear = nodeIsLinear(node.inputs[aov.input]!);
            if (aov.direction === "centered") {
              const readScalarUniform = (name: string, fallback: number): number => {
                const raw = ev?.uniforms?.[name];
                return typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
              };
              let velocityScale = aov.velocityScaleMultiplier ?? 1;
              if (aov.velocityScaleUniforms !== undefined) {
                for (const uName of aov.velocityScaleUniforms) {
                  velocityScale *= Math.max(0, readScalarUniform(uName, 1));
                }
              }
              const maxRadiusPx = aov.maxRadiusUniform !== undefined
                ? Math.max(0, readScalarUniform(aov.maxRadiusUniform, 1e6))
                : 1e6;
              if (velocityScale <= 1e-4 || maxRadiusPx <= 0.1) {
                buffers.set(aovName, makeEmptyAovSurface(qWork.region));
                if (aov.neighborMax !== undefined) buffers.set(aov.neighborMax, makeEmptyAovSurface(qWork.region));
                if (aov.cut !== undefined) buffers.set(aov.cut, makeEmptyAovSurface(unitRect));
              } else {
                const prevSurf = await getMotionNeighbor(aov.input, "prev");
                const nextSurf = await getMotionNeighbor(aov.input, "next");
                const handle = opticalFlow.computeCenteredVelocityAov({
                  currSurf,
                  prevSurf,
                  nextSurf,
                  isLinear: inputLinear,
                  needCut: aov.cut !== undefined,
                  needNeighborMax: aov.neighborMax !== undefined,
                  velocityScale,
                  maxRadiusPx,
                });
                keepMotion(handle, [
                  [aovName, handle.flowSurf],
                  [aov.neighborMax, handle.neighborMaxSurf ?? makeEmptyAovSurface(qWork.region)],
                  [aov.cut, handle.cutSurf],
                ]);
              }
            } else if ((aov.direction ?? DEFAULT_MOTION_AOV_DIRECTION) === "forward") {
              const nextSurf = await getMotionNeighbor(aov.input, "next");
              if (!nextSurf) {
                buffers.set(aovName, makeEmptyAovSurface(qWork.region));
                if (aov.cut !== undefined) buffers.set(aov.cut, makeEmptyAovSurface(unitRect));
              } else {
                const cTok = currSurf.contentToken;
                const nTok = nextSurf.contentToken;
                const fwdKey = cTok.length > 0 && nTok.length > 0
                  ? `aovFlow:${cTok}\0${nTok}:${currSurf.width}x${currSurf.height}:${inputLinear ? 1 : 0}`
                  : null;
                const handle = opticalFlow.computeFlowAov({ cacheKey: fwdKey, surfA: currSurf, surfB: nextSurf, isLinear: inputLinear });
                keepMotion(handle, [[aovName, handle.flowSurf], [aov.cut, handle.cutSurf]]);
              }
            } else {
              const prevSurf = await getMotionNeighbor(aov.input, "prev");
              if (!prevSurf) {
                buffers.set(aovName, makeEmptyAovSurface(qWork.region));
                if (aov.cut !== undefined) buffers.set(aov.cut, makeEmptyAovSurface(unitRect));
              } else {
                const pTok = prevSurf.contentToken;
                const cTok = currSurf.contentToken;
                const bwdKey = pTok.length > 0 && cTok.length > 0
                  ? `aovFlow:${pTok}\0${cTok}:${currSurf.width}x${currSurf.height}:${inputLinear ? 1 : 0}`
                  : null;
                const handle = opticalFlow.computeFlowAov({ cacheKey: bwdKey, surfA: prevSurf, surfB: currSurf, isLinear: inputLinear });
                keepMotion(handle, [[aovName, handle.flowSurf], [aov.cut, handle.cutSurf]]);
              }
            }
          }
        }
      }

      let spatialVelComputed = false;
      let spatialVelX = 0;
      let spatialVelY = 0;
      const ensureSpatialVelocity = (): void => {
        if (spatialVelComputed) return;
        spatialVelComputed = true;
        const halfRat = rational(1n, 2n);
        let minBound = 0;
        let maxBound = maxProgFrame;
        const nodeSpans = state.document.spans[nodeId];
        if (nodeSpans !== undefined) {
          const curDf = activeDiscreteFrame(stepInst);
          for (let si = 0; si < nodeSpans.length; si++) {
            const sp = nodeSpans[si]!;
            if (curDf >= sp.startFrame && curDf < sp.endFrameExclusive) {
              minBound = Math.max(minBound, sp.startFrame);
              maxBound = Math.min(maxBound, Math.max(sp.startFrame, sp.endFrameExclusive - 1));
              break;
            }
          }
        }
        const minRat = rational(BigInt(minBound), 1n);
        const maxRat = rational(BigInt(maxBound), 1n);
        let prevRat = subtractRational(stepInst.progFrameRat, halfRat);
        if (compareRational(prevRat, minRat) < 0) prevRat = minRat;
        let nextRat = addRational(stepInst.progFrameRat, halfRat);
        if (compareRational(nextRat, maxRat) > 0) nextRat = maxRat;
        const centerAt = (sample: SampleInstant): readonly [number, number] | null => {
          let r = inputIds.length === 0 ? node.reference : rectUnion(inputIds.map(cid => nodeSupport(cid, sample)));
          if (r.width <= 0 || r.height <= 0) return null;
          const sampleEv = evalDynamic(nodeId, node, sample) as ShaderDynamicResult | null;
          if (sampleEv?.spatial?.transform) r = projectPicture(r, sampleEv.spatial.transform);
          return [r.x + r.width * 0.5, r.y + r.height * 0.5];
        };
        let p0Inst = makeSampleInstant(prevRat, clock);
        let p1Inst = makeSampleInstant(nextRat, clock);
        let c0 = centerAt(p0Inst);
        let c1 = centerAt(p1Inst);
        if (c0 === null && c1 !== null) {
          p0Inst = stepInst;
          c0 = centerAt(stepInst);
        } else if (c1 === null && c0 !== null) {
          p1Inst = stepInst;
          c1 = centerAt(stepInst);
        }
        const dtSec = rationalToNumber(p1Inst.timeRat) - rationalToNumber(p0Inst.timeRat);
        if (dtSec > 1e-6 && c0 !== null && c1 !== null) {
          spatialVelX = (c1[0] - c0[0]) / dtSec;
          spatialVelY = (c1[1] - c0[1]) / dtSec;
        }
      };

      let lastSurf: CompositorSurface | null = null;
      const lastPassIdx = node.passes.length - 1;
      for (let pIdx = 0; pIdx < node.passes.length; pIdx++) {
        const pass = node.passes[pIdx]!;
        const passScale = pass.scale ?? 1;
        const passW = Math.max(1, Math.min(gpu.maxTexSize, Math.round(qWork.width * passScale)));
        const passH = Math.max(1, Math.min(gpu.maxTexSize, Math.round(qWork.height * passScale)));
        const fbFmt = feedbackSourcePrec.get(pass.id);
        const explicitlyRequiresFloat16 = pass.precision === "rgba16f"
          || (pass.precision === undefined && (fbFmt === FLOAT16_FORMAT || node.precision === "rgba16f"));
        if (explicitlyRequiresFloat16 && !gpu.hasFloat16Render) {
          throw createFatalGpuRenderError(
            `Shader "${nodeId}" pass "${pass.id}" requires float16 render target support (EXT_color_buffer_float or EXT_color_buffer_half_float), which is unavailable on this GPU context.`,
          );
        }
        const passFmt: OffscreenSurfaceFormat = pass.precision === "rgba16f"
          ? FLOAT16_FORMAT
          : pass.precision === "rgba8"
            ? OFFSCREEN_FORMAT
            : fbFmt !== undefined
              ? fbFmt
              : (node.precision === "rgba16f" || (pIdx === lastPassIdx && nodeFmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT);
        const passMipmapped = pass.mipmapped === true || mipmappedSources.has(pass.id) || (pIdx === lastPassIdx && isTargetStep && mipmapped);
        const outSurf = gpu.acquireSurface(passW, passH, qWork.region, passFmt, passMipmapped);
        ownedBuffers.add(outSurf);

        const customBuiltinsU = new Float32Array(20);
        const fillBuiltins = (): void => {
          customBuiltinsU[0] = qWork.region.x; customBuiltinsU[1] = qWork.region.y;
          customBuiltinsU[2] = qWork.region.width; customBuiltinsU[3] = qWork.region.height;
          customBuiltinsU[4] = node.reference.x; customBuiltinsU[5] = node.reference.y;
          customBuiltinsU[6] = node.reference.width; customBuiltinsU[7] = node.reference.height;
          customBuiltinsU[8] = passW; customBuiltinsU[9] = passH;
          customBuiltinsU[10] = evalDensity * passScale;
          customBuiltinsU[11] = inputIds.length === 0 ? sourceTimeSec : tSec;
          customBuiltinsU[12] = pf;
          customBuiltinsU[13] = sourceTimeSec;
          customBuiltinsU[14] = sourceVelocity;
          customBuiltinsU[15] = frameDurationSec;
          customBuiltinsU[16] = spatialVelX;
          customBuiltinsU[17] = spatialVelY;
          customBuiltinsU[18] = nodeIsLinear(nodeId) ? 1 : 0;
          customBuiltinsU[19] = policy?.motionBlurSamplesCap !== undefined
            ? 0
            : (comp.quality === "draft" ? 0 : comp.quality === "high" ? 2 : 1);
        };

        const entry = await passes.ensureCustomPipeline(pass.shader, pass.inputs, passFmt, { nodeId, passId: pass.id }, pass.samplers);
        if (entry.usesSpatialVelocity) ensureSpatialVelocity();
        fillBuiltins();

        const executePassDraw = (): void => {
          const textures: FragmentTextureBindingValue[] = [];
          for (let idx = 0; idx < entry.sortedNames.length; idx++) {
            const bindingName = entry.sortedNames[idx]!;
            const sourceKey = pass.inputs[bindingName]!;
            let src = buffers.get(sourceKey);
            if (!src) {
              if (optionalInputSet !== null && optionalInputSet.has(sourceKey)) {
                src = makeEmptyAovSurface(qWork.region);
              } else {
                throw new Error("Missing shader pass input " + sourceKey);
              }
            }
            gpu.flushPendingClear(src.renderView ?? src.view);
            textures.push({ binding: 2 + idx, view: src.view! });
          }
          const mergedUniforms = pass.uniforms !== undefined
            ? (ev?.uniforms !== undefined ? { ...ev.uniforms, ...pass.uniforms } : pass.uniforms)
            : ev?.uniforms;
          const uniforms1 = entry.layout ? passes.packCustomParamsBytes(entry, mergedUniforms) : null;
          gpu.runFragmentPass({
            program: entry.program,
            target: surfTarget(outSurf),
            width: passW,
            height: passH,
            uniforms0: customBuiltinsU,
            uniforms1,
            textures,
            clear: [0, 0, 0, 0],
          });
        };

        if (!entry.validatedDraw) {
          gpu.flush();
          await gpu.runValidatedGpuWork(`shader ${nodeId}/${pass.id}`, () => {
            executePassDraw();
            gpu.flush();
          });
          entry.validatedDraw = true;
        } else {
          executePassDraw();
        }

        if (passMipmapped && (outSurf.mipLevelCount ?? 1) > 1) {
          gpu.generateMipmaps(outSurf);
        }

        buffers.set(pass.id, outSurf);
        lastSurf = outSurf;
        for (const [key, buf] of [...buffers.entries()]) {
          if (buf === lastSurf) continue;
          if ((lastUsePass.get(key) ?? -1) <= pIdx) {
            buffers.delete(key);
            let stillReferenced = false;
            for (const other of buffers.values()) {
              if (other === buf) { stillReferenced = true; break; }
            }
            if (!stillReferenced && ownedBuffers.delete(buf)) gpu.releaseSurface(buf);
          }
        }
      }

      if (isTargetStep && lastSurf !== null) {
        if (qWork !== qFull && !rectsApproxEqual(qWork.region, qFull.region)) {
          const cropped = gpu.acquireSurface(qFull.width, qFull.height, qFull.region, lastSurf.format, mipmapped);
          ownedBuffers.add(cropped);
          const cTarget = surfTarget(cropped);
          gpu.clearTarget(cTarget, [0, 0, 0, 0]);
          gpu.drawQuad(cTarget, qFull.region, qFull.width, qFull.height, lastSurf.view!, lastSurf.region, mat4Identity(), 1, null, 0);
          if (mipmapped && (cropped.mipLevelCount ?? 1) > 1) {
            gpu.flushPendingClear(cropped.renderView ?? cropped.view);
            gpu.generateMipmaps(cropped);
          }
          lastSurf = cropped;
        }
        const subOv = getSubtreeOverrideSig(nodeId);
        const isStaticShader = node.contract?.temporal === "static"
          && !hasFeedback
          && tapEntries.length === 0
          && aovEntries.length === 0;
        const timeTag = isStaticShader ? "" : `@${instantCacheKey(stepInst)}`;
        lastSurf.contentToken = `shader:${compInstanceSeq}:${nodeId}${timeTag}|${lastSurf.width}x${lastSurf.height}|in=${inputTokenParts.join(",")}${subOv ? `|ov=${subOv}` : ""}`;
      }
      if (node.feedback !== undefined) {
        shaderFeedback.commitStep({
          nodeId,
          pf: stepPf,
          clipOriginPf,
          passOutputs: buffers,
          feedback: node.feedback,
          finalOutput: isTargetStep ? lastSurf : null,
          isTargetFrame: isTargetStep,
        });
      }
      const keepSurf = isTargetStep ? lastSurf : null;
      for (const s of ownedBuffers) if (s !== keepSurf) gpu.releaseSurface(s);
      return keepSurf;
    } catch (err) {
      for (const s of ownedBuffers) gpu.releaseSurface(s);
      throw err;
    } finally {
      for (const rel of aovReleases) rel();
      for (const dKey of registeredDepthKeys.values()) {
        const unclaimed = requestedDepthNodes.get(dKey);
        if (unclaimed && producedDepthByKey.get(dKey) !== unclaimed) gpu.releaseSurface(unclaimed);
        requestedDepthNodes.delete(dKey);
      }
    }
  };

  if (!hasFeedback) {
    return await runShaderStep(effInst, activeDiscreteFrame(effInst), true, 0, null);
  }

  const feedbackSpec = node.feedback!;
  const targetPf = activeDiscreteFrame(effInst);
  const clipOriginPf = resolveSpanOriginProgFrame(state.document.spans[nodeId], targetPf);
  const prerollFrames = shaderFeedbackPrerollFrames(feedbackSpec, state.frameRate);
  const fbOverrideSig = getSubtreeOverrideSig(nodeId);
  const subtreeFp = feedbackSubtreeFingerprint(nodeId);
  const historyKey = formatFeedbackHistoryKey(subtreeFp, qWork.width, qWork.height, qWork.region, rootDensityKey, fbOverrideSig);
  const passById = new Map(node.passes.map(p => [p.id, p] as const));
  const bufferSpecs: FeedbackBufferSpec[] = Object.entries(feedbackSpec.buffers).map(([bufName, bufSpec]) => {
    const srcPass = passById.get(bufSpec.source);
    const passScale = srcPass?.scale ?? 1;
    const bw = Math.max(1, Math.min(gpu.maxTexSize, Math.round(qWork.width * passScale)));
    const bh = Math.max(1, Math.min(gpu.maxTexSize, Math.round(qWork.height * passScale)));
    const format: OffscreenSurfaceFormat = bufSpec.precision === "rgba8" ? OFFSCREEN_FORMAT : FLOAT16_FORMAT;
    if (format === FLOAT16_FORMAT && !gpu.hasFloat16Render) {
      throw createFatalGpuRenderError(
        `Shader "${nodeId}" feedback buffer "${bufName}" requires float16 render target support (EXT_color_buffer_float or EXT_color_buffer_half_float), which is unavailable on this GPU context.`,
      );
    }
    return { name: bufName, width: bw, height: bh, format, mipmapped: mipmappedSources.has(bufName) };
  });

  const plan = shaderFeedback.beginStep({
    nodeId,
    targetPf,
    historyKey,
    overrideSig: fbOverrideSig,
    densityKey: rootDensityKey,
    clipOriginPf,
    prerollFrames,
    bufferSpecs,
    wantMipmappedOutput: mipmapped,
  });
  if (plan.kind === "same-frame") {
    return plan.output;
  }

  try {
    return await withSuspendedSubframeInvariantCache(async () => {
      let resultSurf: CompositorSurface | null = null;
      for (let stepPf = plan.startPf; stepPf <= targetPf; stepPf += 1) {
        signal?.throwIfAborted();
        const isTarget = stepPf === targetPf;
        const stepInst = isTarget ? effInst : makeSampleInstant(rational(BigInt(stepPf)), clock);
        const readableFb = shaderFeedback.getReadableSurfaces(nodeId, qWork.region);
        const out = await runShaderStep(stepInst, stepPf, isTarget, clipOriginPf, readableFb);
        if (isTarget) {
          resultSurf = out;
        } else {
          const stepOffset = stepPf - plan.startPf;
          if (stepOffset % 16 === 15) {
            gpu.flush();
            await gpu.waitSubmittedWorkDone();
          } else if (stepOffset % 4 === 3) {
            gpu.flush();
          }
        }
      }
      return resultSurf;
    });
  } catch (err) {
    shaderFeedback.markDirty(nodeId);
    throw err;
  } finally {
    shaderFeedback.finishNodeStep(nodeId);
  }
}
