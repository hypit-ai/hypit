import type { PictureRect } from "../../picture-space.js";
import type { CompositorCore, GpuTextureHandle } from "./compositor-core.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  type CompositorSurface,
  type OffscreenSurfaceFormat,
} from "./types.js";

/**
 * Shared backend-agnostic multi-scale pyramidal bidirectional optical flow orchestrator.
 *
 * Owns pyramid sizing, `flowCache` + `pinCount` ledger eviction, TDR batch splitting,
 * GPU-resident scene-cut detection, occlusion-aware frame interpolation, and McGuire
 * centered velocity + tile/neighbor reduction. Dispatches concrete kernels via
 * `gpu.opticalFlow` (WebGPU compute pass or WebGL 2 fragment passes).
 */

const FLOW_MAX_LONG_EDGE = 640;
const FLOW_MAX_PYRAMID_LEVELS = 6;
const FLOW_REFINE_ITERS_COARSE = 2;
const FLOW_REFINE_ITERS_FINE = 2;
const FLOW_TILE_SIZE = 16;

type CachedFlowEntry = {
  readonly key: string;
  readonly flow: GpuTextureHandle;
  readonly cut: GpuTextureHandle;
  readonly flowW: number;
  readonly flowH: number;
  pinCount: number;
};

export type OpticalFlowAovHandle = {
  readonly flowSurf: CompositorSurface;
  readonly cutSurf: CompositorSurface;
  readonly neighborMaxSurf?: CompositorSurface;
  readonly release: () => void;
};

export type OpticalFlowEngine = {
  precompile(formats?: readonly OffscreenSurfaceFormat[]): Promise<void>;
  computeFlowAov(input: {
    readonly cacheKey: string | null;
    readonly surfA: CompositorSurface;
    readonly surfB: CompositorSurface;
    readonly isLinear: boolean;
  }): OpticalFlowAovHandle;
  computeCenteredVelocityAov(input: {
    readonly currSurf: CompositorSurface;
    readonly prevSurf: CompositorSurface | null;
    readonly nextSurf: CompositorSurface | null;
    readonly isLinear: boolean;
    readonly needCut?: boolean;
    readonly needNeighborMax?: boolean;
    readonly velocityScale?: number;
    readonly maxRadiusPx?: number;
  }): OpticalFlowAovHandle;
  interpolateFrame(input: {
    readonly cacheKey: string | null;
    readonly surfA: CompositorSurface;
    readonly surfB: CompositorSurface;
    readonly alpha: number;
    readonly reference: PictureRect;
    readonly outputFormat: OffscreenSurfaceFormat;
    readonly outputLinear: boolean;
    readonly mipmapped?: boolean;
  }): CompositorSurface;
  clearCache(): void;
  dispose(): void;
};

function computeFlowDims(srcW: number, srcH: number): { readonly width: number; readonly height: number } {
  const minW = srcW >= srcH ? 16 : 9;
  const minH = srcW >= srcH ? 9 : 16;
  const maxDim = Math.max(srcW, srcH);
  if (maxDim <= FLOW_MAX_LONG_EDGE) {
    return { width: Math.max(minW, srcW), height: Math.max(minH, srcH) };
  }
  const scale = FLOW_MAX_LONG_EDGE / maxDim;
  return {
    width: Math.max(minW, Math.round(srcW * scale)),
    height: Math.max(minH, Math.round(srcH * scale)),
  };
}

function buildPyramidDims(baseW: number, baseH: number): { readonly w: number; readonly h: number }[] {
  const minW = baseW >= baseH ? 16 : 9;
  const minH = baseW >= baseH ? 9 : 16;
  const levels: { readonly w: number; readonly h: number }[] = [{ w: baseW, h: baseH }];
  let w = baseW;
  let h = baseH;
  while (levels.length < FLOW_MAX_PYRAMID_LEVELS && Math.max(w, h) > 24) {
    w = Math.max(minW, Math.ceil(w / 2));
    h = Math.max(minH, Math.ceil(h / 2));
    levels.push({ w, h });
  }
  return levels;
}

export function createOpticalFlowEngine(gpu: CompositorCore): OpticalFlowEngine {
  const flowCache = new Map<string, CachedFlowEntry>();
  const u4 = new Float32Array(4);
  const u8 = new Float32Array(8);

  function deleteFlowEntry(key: string): void {
    const existing = flowCache.get(key);
    if (!existing) return;
    flowCache.delete(key);
    existing.flow.destroy();
    existing.cut.destroy();
  }

  function pinFlowEntry(entry: CachedFlowEntry): () => void {
    entry.pinCount += 1;
    entry.flow.ledger.setPinned(true);
    entry.cut.ledger.setPinned(true);
    gpu.textureLedger.pinForFrame(entry.flow.ledger);
    gpu.textureLedger.pinForFrame(entry.cut.ledger);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.pinCount = Math.max(0, entry.pinCount - 1);
      if (entry.pinCount === 0) {
        entry.flow.ledger.setPinned(false);
        entry.cut.ledger.setPinned(false);
        gpu.textureLedger.enforceBudget();
      }
    };
  }

  function computeBidirectionalFlow(
    cacheKey: string | null,
    texA: GpuTextureHandle,
    texB: GpuTextureHandle,
    srcW: number,
    srcH: number,
    isLinear: boolean,
  ): {
    readonly flowTex: GpuTextureHandle;
    readonly cutTex: GpuTextureHandle;
    readonly flowW: number;
    readonly flowH: number;
    readonly release: () => void;
  } {
    if (cacheKey !== null) {
      const hit = flowCache.get(cacheKey);
      if (hit !== undefined) {
        hit.flow.ledger.touch();
        hit.cut.ledger.touch();
        const release = pinFlowEntry(hit);
        return {
          flowTex: hit.flow,
          cutTex: hit.cut,
          flowW: hit.flowW,
          flowH: hit.flowH,
          release,
        };
      }
    }

    const { width: flowW, height: flowH } = computeFlowDims(srcW, srcH);
    const levels = buildPyramidDims(flowW, flowH);
    const dummyRegion: PictureRect = { x: 0, y: 0, width: flowW, height: flowH };
    const pyrA: CompositorSurface[] = [];
    const pyrB: CompositorSurface[] = [];
    let currentFlow: CompositorSurface | null = null;
    let tempFlow: CompositorSurface | null = null;
    let cachedFlow: GpuTextureHandle | null = null;
    let cachedCut: GpuTextureHandle | null = null;
    let cutSurf: CompositorSurface | null = null;
    let batchOpen = false;

    try {
      let cutDstTex: GpuTextureHandle;
      if (cacheKey !== null) {
        cachedFlow = gpu.createTexture({
          width: flowW,
          height: flowH,
          format: FLOAT16_FORMAT,
          copyDst: true,
          pinned: true,
          evict: () => deleteFlowEntry(cacheKey),
        });
        cachedCut = gpu.createTexture({
          width: 1,
          height: 1,
          format: FLOAT16_FORMAT,
          renderTarget: true,
          storage: true,
          copySrc: true,
          pinned: true,
          evict: () => deleteFlowEntry(cacheKey),
        });
        cutDstTex = cachedCut;
      } else {
        cutSurf = gpu.acquireSurface(1, 1, { x: 0, y: 0, width: 1, height: 1 }, FLOAT16_FORMAT, false, true);
        cutDstTex = cutSurf.tex!;
      }

      gpu.opticalFlow.beginBatch("optical-flow-pyramid");
      batchOpen = true;

      // 1. Extract L0 opponent-color + alpha features for A and B
      const fA0 = gpu.acquireSurface(flowW, flowH, dummyRegion, FLOAT16_FORMAT, false, true);
      pyrA.push(fA0);
      const fB0 = gpu.acquireSurface(flowW, flowH, dummyRegion, FLOAT16_FORMAT, false, true);
      pyrB.push(fB0);

      u8[0] = isLinear ? 1 : 0; u8[1] = srcW; u8[2] = srcH; u8[3] = 0;
      u8[4] = flowW; u8[5] = flowH; u8[6] = 0; u8[7] = 0;
      gpu.opticalFlow.dispatch("feat", fA0.tex!, u8, [texA]);
      gpu.opticalFlow.dispatch("feat", fB0.tex!, u8, [texB]);

      // 2. Build 2x Gaussian feature pyramids L1..L_max
      for (let lvl = 1; lvl < levels.length; lvl++) {
        const prev = levels[lvl - 1]!;
        const cur = levels[lvl]!;
        const sA = gpu.acquireSurface(cur.w, cur.h, dummyRegion, FLOAT16_FORMAT, false, true);
        pyrA.push(sA);
        const sB = gpu.acquireSurface(cur.w, cur.h, dummyRegion, FLOAT16_FORMAT, false, true);
        pyrB.push(sB);
        u4[0] = 1 / prev.w; u4[1] = 1 / prev.h; u4[2] = 0; u4[3] = 0;
        gpu.opticalFlow.dispatch("pyrDown", sA.tex!, u4, [pyrA[lvl - 1]!.tex!]);
        gpu.opticalFlow.dispatch("pyrDown", sB.tex!, u4, [pyrB[lvl - 1]!.tex!]);
      }

      // 3. Coarsest-level bidirectional patch search
      const topIdx = levels.length - 1;
      const top = levels[topIdx]!;
      currentFlow = gpu.acquireSurface(top.w, top.h, dummyRegion, FLOAT16_FORMAT, false, true);
      u4[0] = 1 / top.w; u4[1] = 1 / top.h; u4[2] = 5; u4[3] = 0;
      gpu.opticalFlow.dispatch("coarse", currentFlow.tex!, u4, [pyrA[topIdx]!.tex!, pyrB[topIdx]!.tex!]);

      tempFlow = gpu.acquireSurface(top.w, top.h, dummyRegion, FLOAT16_FORMAT, false, true);
      u4[0] = 1 / top.w; u4[1] = 1 / top.h; u4[2] = 24.0; u4[3] = 0.14;
      gpu.opticalFlow.dispatch("smooth", tempFlow.tex!, u4, [pyrA[topIdx]!.tex!, pyrB[topIdx]!.tex!, currentFlow.tex!]);
      gpu.releaseSurface(currentFlow);
      currentFlow = tempFlow;
      tempFlow = null;

      // 4. Coarse-to-fine bidirectional variational Lucas-Kanade refinement + median + joint bilateral smoothing
      for (let lvl = topIdx; lvl >= 0; lvl--) {
        if (lvl === 1 && levels.length >= 4) {
          gpu.opticalFlow.flushBatch();
          batchOpen = false;
          gpu.flushEncoder();
          gpu.opticalFlow.beginBatch("optical-flow-pyramid-fine");
          batchOpen = true;
        }
        const cur = levels[lvl]!;
        const iters = lvl === 0 ? FLOW_REFINE_ITERS_FINE : FLOW_REFINE_ITERS_COARSE;
        for (let it = 0; it < iters; it++) {
          const refined = gpu.acquireSurface(cur.w, cur.h, dummyRegion, FLOAT16_FORMAT, false, true);
          tempFlow = refined;
          u4[0] = 1 / cur.w; u4[1] = 1 / cur.h; u4[2] = 1.5; u4[3] = 0.0025;
          gpu.opticalFlow.dispatch("refine", refined.tex!, u4, [pyrA[lvl]!.tex!, pyrB[lvl]!.tex!, currentFlow.tex!]);
          gpu.releaseSurface(currentFlow);
          currentFlow = refined;
          tempFlow = null;

          const smoothed = gpu.acquireSurface(cur.w, cur.h, dummyRegion, FLOAT16_FORMAT, false, true);
          tempFlow = smoothed;
          u4[0] = 1 / cur.w; u4[1] = 1 / cur.h; u4[2] = 28.0; u4[3] = 0.14;
          gpu.opticalFlow.dispatch("smooth", smoothed.tex!, u4, [pyrA[lvl]!.tex!, pyrB[lvl]!.tex!, currentFlow.tex!]);
          gpu.releaseSurface(currentFlow);
          currentFlow = smoothed;
          tempFlow = null;
        }
        if (lvl > 0 && Math.max(cur.w, cur.h) >= 48 && Math.min(cur.w, cur.h) >= 28) {
          const med = gpu.acquireSurface(cur.w, cur.h, dummyRegion, FLOAT16_FORMAT, false, true);
          tempFlow = med;
          u4[0] = 0; u4[1] = 0; u4[2] = 0; u4[3] = 0;
          gpu.opticalFlow.dispatch("median", med.tex!, u4, [currentFlow.tex!]);
          gpu.releaseSurface(currentFlow);
          currentFlow = med;
          tempFlow = null;
        }
      }

      // 5. 1x1 GPU-resident scene-cut metric
      u4[0] = 0.20; u4[1] = 0.32; u4[2] = flowW; u4[3] = flowH;
      gpu.opticalFlow.dispatch("cutMetric", cutDstTex, u4, [pyrA[topIdx]!.tex!, pyrB[topIdx]!.tex!, currentFlow.tex!], {
        workgroupsX: 1,
        workgroupsY: 1,
      });

      gpu.opticalFlow.flushBatch();
      batchOpen = false;

      // 6. Materialize final cached or transient flow handle
      if (cacheKey !== null && cachedFlow !== null && cachedCut !== null) {
        gpu.copyTexture(currentFlow.tex!, cachedFlow);
        const cached: CachedFlowEntry = {
          key: cacheKey,
          flow: cachedFlow,
          cut: cachedCut,
          flowW,
          flowH,
          pinCount: 0,
        };
        cachedFlow = null;
        cachedCut = null;
        const release = pinFlowEntry(cached);
        flowCache.set(cacheKey, cached);
        return {
          flowTex: cached.flow,
          cutTex: cached.cut,
          flowW,
          flowH,
          release,
        };
      }

      const ownedFlow = currentFlow;
      const ownedCut = cutSurf!;
      currentFlow = null;
      cutSurf = null;
      return {
        flowTex: ownedFlow.tex!,
        cutTex: ownedCut.tex!,
        flowW,
        flowH,
        release() {
          gpu.releaseSurface(ownedFlow);
          gpu.releaseSurface(ownedCut);
        },
      };
    } catch (err) {
      if (batchOpen) { try { gpu.opticalFlow.flushBatch(); } catch {} }
      cachedFlow?.destroy();
      cachedCut?.destroy();
      if (cutSurf) gpu.releaseSurface(cutSurf);
      throw err;
    } finally {
      for (const s of pyrA) gpu.releaseSurface(s);
      for (const s of pyrB) gpu.releaseSurface(s);
      if (tempFlow) gpu.releaseSurface(tempFlow);
      if (currentFlow) gpu.releaseSurface(currentFlow);
    }
  }

  function interpolateFrame(input: {
    readonly cacheKey: string | null;
    readonly surfA: CompositorSurface;
    readonly surfB: CompositorSurface;
    readonly alpha: number;
    readonly reference: PictureRect;
    readonly outputFormat: OffscreenSurfaceFormat;
    readonly outputLinear: boolean;
    readonly mipmapped?: boolean;
  }): CompositorSurface {
    const { surfA, surfB, alpha, reference, outputFormat, outputLinear, mipmapped = false } = input;
    const fmt: OffscreenSurfaceFormat = outputLinear ? FLOAT16_FORMAT : outputFormat;
    gpu.flushPendingClear(surfA.tex);
    gpu.flushPendingClear(surfB.tex);

    const flow = computeBidirectionalFlow(
      input.cacheKey,
      surfA.tex!,
      surfB.tex!,
      surfA.width,
      surfA.height,
      outputLinear,
    );
    const out = gpu.acquireSurface(surfA.width, surfA.height, reference, fmt, mipmapped);
    try {
      gpu.runOpticalFlowInterpPass(
        out,
        surfA.tex!,
        surfB.tex!,
        flow.flowTex,
        flow.cutTex,
        alpha,
        1 / flow.flowW,
        1 / flow.flowH,
        outputLinear,
      );
      if ((out.mipLevelCount ?? 1) > 1 && out.tex) {
        gpu.generateMipmaps(out.tex);
      }
      out.contentToken = `of:${surfA.contentToken}\0${surfB.contentToken}|${alpha.toFixed(5)}|${fmt}`;
      return out;
    } catch (err) {
      gpu.releaseSurface(out);
      throw err;
    } finally {
      flow.release();
    }
  }

  function makeEmptyAovSurface(region: PictureRect): CompositorSurface {
    return {
      tex: gpu.empty2dTex,
      width: 1,
      height: 1,
      format: OFFSCREEN_FORMAT,
      region,
      pooled: false,
      contentToken: "aov-empty",
    };
  }

  function computeFlowAov(input: {
    readonly cacheKey: string | null;
    readonly surfA: CompositorSurface;
    readonly surfB: CompositorSurface;
    readonly isLinear: boolean;
  }): OpticalFlowAovHandle {
    const { cacheKey, surfA, surfB, isLinear } = input;
    const unitRect: PictureRect = { x: 0, y: 0, width: 1, height: 1 };
    if (surfA.contentToken.length > 0 && surfA.contentToken === surfB.contentToken) {
      return {
        flowSurf: makeEmptyAovSurface(surfA.region),
        cutSurf: makeEmptyAovSurface(unitRect),
        release() {},
      };
    }
    gpu.flushPendingClear(surfA.tex);
    gpu.flushPendingClear(surfB.tex);
    const flow = computeBidirectionalFlow(cacheKey, surfA.tex!, surfB.tex!, surfA.width, surfA.height, isLinear);
    const flowToken = cacheKey !== null ? `flow:${cacheKey}` : `flow:${surfA.contentToken}\0${surfB.contentToken}`;
    const flowSurf: CompositorSurface = {
      tex: flow.flowTex,
      width: flow.flowW,
      height: flow.flowH,
      format: FLOAT16_FORMAT,
      region: surfA.region,
      pooled: false,
      contentToken: flowToken,
    };
    const cutSurf: CompositorSurface = {
      tex: flow.cutTex,
      width: 1,
      height: 1,
      format: FLOAT16_FORMAT,
      region: unitRect,
      pooled: false,
      contentToken: `cut:${flowToken}`,
    };
    return { flowSurf, cutSurf, release: flow.release };
  }

  function computeCenteredVelocityAov(input: {
    readonly currSurf: CompositorSurface;
    readonly prevSurf: CompositorSurface | null;
    readonly nextSurf: CompositorSurface | null;
    readonly isLinear: boolean;
    readonly needCut?: boolean;
    readonly needNeighborMax?: boolean;
    readonly velocityScale?: number;
    readonly maxRadiusPx?: number;
  }): OpticalFlowAovHandle {
    const {
      currSurf,
      prevSurf,
      nextSurf,
      isLinear,
      needCut = false,
      needNeighborMax = false,
      velocityScale = 1.0,
      maxRadiusPx = 1e6,
    } = input;
    const unitRect: PictureRect = { x: 0, y: 0, width: 1, height: 1 };
    const emptyHandle = (): OpticalFlowAovHandle => ({
      flowSurf: makeEmptyAovSurface(currSurf.region),
      cutSurf: makeEmptyAovSurface(unitRect),
      ...(needNeighborMax ? { neighborMaxSurf: makeEmptyAovSurface(currSurf.region) } : {}),
      release() {},
    });
    if (velocityScale <= 1e-4 || maxRadiusPx <= 0.1) {
      return emptyHandle();
    }
    const currTok = currSurf.contentToken;
    const prevTok = prevSurf?.contentToken ?? "";
    const nextTok = nextSurf?.contentToken ?? "";
    const hasCurrTok = currTok.length > 0;
    const prevIdentical = prevSurf !== null && hasCurrTok && prevTok === currTok;
    const nextIdentical = nextSurf !== null && hasCurrTok && nextTok === currTok;
    const needPrev = prevSurf !== null && !prevIdentical;
    const needNext = nextSurf !== null && !nextIdentical;
    if (!needPrev && !needNext) {
      return emptyHandle();
    }

    gpu.flushPendingClear(currSurf.tex);
    if (needPrev) gpu.flushPendingClear(prevSurf.tex);
    if (needNext) gpu.flushPendingClear(nextSurf.tex);

    const w = currSurf.width;
    const h = currSurf.height;
    const dimsKey = `${w}x${h}:${isLinear ? 1 : 0}`;
    const prevKey = needPrev && prevTok.length > 0 && hasCurrTok
      ? `flow:${prevTok}\0${currTok}:${dimsKey}`
      : null;
    const nextKey = needNext && nextTok.length > 0 && hasCurrTok
      ? `flow:${currTok}\0${nextTok}:${dimsKey}`
      : null;

    let flowPrev: ReturnType<typeof computeBidirectionalFlow> | null = null;
    let flowNext: ReturnType<typeof computeBidirectionalFlow> | null = null;
    let velSurf: CompositorSurface | null = null;
    let tileSurf: CompositorSurface | null = null;
    let neighSurf: CompositorSurface | null = null;
    let cutOut: CompositorSurface | null = null;

    try {
      flowPrev = needPrev
        ? computeBidirectionalFlow(prevKey, prevSurf.tex!, currSurf.tex!, w, h, isLinear)
        : null;
      if (flowPrev !== null && needNext) gpu.flushEncoder();
      flowNext = needNext
        ? computeBidirectionalFlow(nextKey, currSurf.tex!, nextSurf.tex!, w, h, isLinear)
        : null;
      const refFlow = flowNext ?? flowPrev;
      if (!refFlow) {
        return emptyHandle();
      }
      const flowW = refFlow.flowW;
      const flowH = refFlow.flowH;
      const tileW = Math.max(1, Math.ceil(flowW / FLOW_TILE_SIZE));
      const tileH = Math.max(1, Math.ceil(flowH / FLOW_TILE_SIZE));
      velSurf = gpu.acquireSurface(flowW, flowH, currSurf.region, FLOAT16_FORMAT, false, true);
      if (needNeighborMax) {
        tileSurf = gpu.acquireSurface(tileW, tileH, { x: 0, y: 0, width: tileW, height: tileH }, FLOAT16_FORMAT, false, true);
        neighSurf = gpu.acquireSurface(tileW, tileH, { x: 0, y: 0, width: tileW, height: tileH }, FLOAT16_FORMAT, false, true);
      }
      if (needCut) {
        cutOut = gpu.acquireSurface(1, 1, unitRect, FLOAT16_FORMAT, false, true);
      }

      gpu.opticalFlow.beginBatch("motion-aov-centered-vel");
      try {
        u8[0] = velocityScale;
        u8[1] = maxRadiusPx;
        u8[2] = flowW;
        u8[3] = flowH;
        u8[4] = flowPrev ? 1 : 0;
        u8[5] = flowNext ? 1 : 0;
        u8[6] = Math.max(1, currSurf.region.width);
        u8[7] = Math.max(1, currSurf.region.height);
        gpu.opticalFlow.dispatch(
          "velCombine",
          velSurf.tex!,
          u8,
          [
            flowPrev ? flowPrev.flowTex : refFlow.flowTex,
            flowNext ? flowNext.flowTex : refFlow.flowTex,
            flowPrev ? flowPrev.cutTex : refFlow.cutTex,
            flowNext ? flowNext.cutTex : refFlow.cutTex,
          ],
        );

        if (needNeighborMax && tileSurf && neighSurf) {
          u4[0] = 1 / flowW; u4[1] = 1 / flowH; u4[2] = FLOW_TILE_SIZE; u4[3] = 0;
          gpu.opticalFlow.dispatch("velTileMax", tileSurf.tex!, u4, [velSurf.tex!], {
            workgroupsX: tileW,
            workgroupsY: tileH,
            tileSize: FLOW_TILE_SIZE,
          });

          const flowScale = Math.max(flowW / Math.max(1, currSurf.region.width), flowH / Math.max(1, currSurf.region.height));
          const tileRadius = Math.max(1, Math.min(8, Math.ceil((Math.min(maxRadiusPx, 256) * flowScale) / FLOW_TILE_SIZE)));
          u4[0] = 1 / tileW; u4[1] = 1 / tileH; u4[2] = tileRadius; u4[3] = 0;
          gpu.opticalFlow.dispatch("velNeighborMax", neighSurf.tex!, u4, [tileSurf.tex!]);
        }

        if (needCut && cutOut) {
          u4[0] = flowPrev ? 1 : 0;
          u4[1] = flowNext ? 1 : 0;
          u4[2] = 0;
          u4[3] = 0;
          gpu.opticalFlow.dispatch(
            "cutCombine",
            cutOut.tex!,
            u4,
            [
              flowPrev ? flowPrev.cutTex : refFlow.cutTex,
              flowNext ? flowNext.cutTex : refFlow.cutTex,
            ],
            { workgroupsX: 1, workgroupsY: 1 },
          );
        }
      } finally {
        gpu.opticalFlow.flushBatch();
      }

      const ownedVel = velSurf;
      const ownedNeigh = neighSurf;
      const ownedCut = cutOut;
      ownedVel.contentToken = `cvel:${prevTok}\0${currTok}\0${nextTok}|${dimsKey}|s=${velocityScale.toFixed(4)}|r=${maxRadiusPx.toFixed(1)}`;
      if (ownedNeigh) ownedNeigh.contentToken = `cneigh:${ownedVel.contentToken}`;
      if (ownedCut) ownedCut.contentToken = `ccut:${ownedVel.contentToken}`;
      velSurf = null;
      neighSurf = null;
      cutOut = null;
      let released = false;
      return {
        flowSurf: ownedVel,
        cutSurf: ownedCut ?? makeEmptyAovSurface(unitRect),
        ...(ownedNeigh !== null ? { neighborMaxSurf: ownedNeigh } : {}),
        release() {
          if (released) return;
          released = true;
          gpu.releaseSurface(ownedVel);
          if (ownedNeigh) gpu.releaseSurface(ownedNeigh);
          if (ownedCut) gpu.releaseSurface(ownedCut);
        },
      };
    } catch (err) {
      if (velSurf) gpu.releaseSurface(velSurf);
      if (neighSurf) gpu.releaseSurface(neighSurf);
      if (cutOut) gpu.releaseSurface(cutOut);
      throw err;
    } finally {
      if (tileSurf) gpu.releaseSurface(tileSurf);
      flowPrev?.release();
      flowNext?.release();
    }
  }

  function clearCache(): void {
    for (const key of [...flowCache.keys()]) deleteFlowEntry(key);
  }

  return {
    precompile: formats => gpu.opticalFlow.precompile(formats),
    computeFlowAov,
    computeCenteredVelocityAov,
    interpolateFrame,
    clearCache,
    dispose(): void {
      clearCache();
    },
  };
}
