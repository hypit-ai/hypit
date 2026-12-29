import { createFatalGpuRenderError } from "../../wgsl-params.js";
import type { PictureRect } from "../../picture-space.js";
import {
  wgslCutCombineSource,
  wgslFlowCoarseSearchSource,
  wgslFlowCutMetricSource,
  wgslFlowFeatureSource,
  wgslFlowMedianSource,
  wgslFlowPyrDownSource,
  wgslFlowRefineSource,
  wgslFlowSmoothSource,
  wgslOpticalFlowInterpSource,
  wgslVelCombineSource,
  wgslVelNeighborMaxSource,
  wgslVelTileMaxHSource,
  wgslVelTileMaxVSource,
} from "../../optical-flow-shaders.js";
import {
  surfTarget,
  texTarget,
  type BackendFragmentProgram,
  type BackendTexture,
  type BackendTextureView,
  type CompositorBackend,
  type FragmentProgramSpec,
} from "./backend-contract.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  type CompositorSurface,
  type OffscreenSurfaceFormat,
} from "./types.js";

/**
 * Backend-agnostic multi-scale pyramidal bidirectional optical flow engine with unified
 * `GpuTextureLedger` memory accounting, single-source `@fragment` WGSL kernels (zero `@compute`,
 * zero `var<workgroup>`, runs natively on WebGPU and via `naga-wasm` on WebGL 2), R4.8 TDR
 * fine-level flush splitting, GPU-resident scene-cut detection, occlusion-aware frame
 * interpolation (`optical-flow`), and separable McGuire tile-max / neighbor-max velocity dilation.
 */

const FLOW_MAX_LONG_EDGE = 640;
const FLOW_MAX_PYRAMID_LEVELS = 6;
const FLOW_REFINE_ITERS_COARSE = 2;
const FLOW_REFINE_ITERS_FINE = 2;
const FLOW_TILE_SIZE = 16;

type CachedFlowEntry = {
  readonly key: string;
  readonly flow: BackendTexture;
  readonly cut: BackendTexture;
  readonly flowW: number;
  readonly flowH: number;
  pinCount: number;
};

type FlowProgramSet = {
  readonly feat: BackendFragmentProgram;
  readonly pyrDown: BackendFragmentProgram;
  readonly coarse: BackendFragmentProgram;
  readonly median: BackendFragmentProgram;
  readonly refine: BackendFragmentProgram;
  readonly smooth: BackendFragmentProgram;
  readonly cutMetric: BackendFragmentProgram;
  readonly cutCombine: BackendFragmentProgram;
  readonly velCombine: BackendFragmentProgram;
  readonly velTileMaxH: BackendFragmentProgram;
  readonly velTileMaxV: BackendFragmentProgram;
  readonly velNeighborMax: BackendFragmentProgram;
  readonly interpByFmt: Map<OffscreenSurfaceFormat, BackendFragmentProgram>;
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

function flowProgramSpec(
  label: string,
  wgsl: string,
  fsEntry: string,
  texCount: number,
  options?: { readonly format?: OffscreenSurfaceFormat; readonly hasUniform0?: boolean; readonly hasSampler?: boolean },
): FragmentProgramSpec {
  const textures = [];
  for (let i = 0; i < texCount; i++) {
    textures.push({ binding: 2 + i, sampleType: "float" as const, dimension: "2d" as const });
  }
  return {
    label,
    wgsl,
    vsEntry: "vs_full",
    fsEntry,
    format: options?.format ?? FLOAT16_FORMAT,
    hasUniform0: options?.hasUniform0 ?? true,
    textures,
    ...(options?.hasSampler === false ? {} : { samplers: [{ binding: 1, spec: "linear" as const }] }),
    blend: "none",
  };
}

export function createOpticalFlowEngine(gpu: CompositorBackend): OpticalFlowEngine {
  let progs: FlowProgramSet | null = null;
  let precompilePromise: Promise<void> | null = null;
  const flowCache = new Map<string, CachedFlowEntry>();
  const u4 = new Float32Array(4);
  const u8 = new Float32Array(8);

  const flowSpecs = {
    feat: flowProgramSpec("flow-feat", wgslFlowFeatureSource, "fs_flow_feat", 1),
    pyrDown: flowProgramSpec("flow-pyr-down", wgslFlowPyrDownSource, "fs_flow_pyr_down", 1),
    coarse: flowProgramSpec("flow-coarse", wgslFlowCoarseSearchSource, "fs_flow_coarse", 2),
    median: flowProgramSpec("flow-median", wgslFlowMedianSource, "fs_flow_median", 1, { hasUniform0: false, hasSampler: false }),
    refine: flowProgramSpec("flow-refine", wgslFlowRefineSource, "fs_flow_refine", 3),
    smooth: flowProgramSpec("flow-smooth", wgslFlowSmoothSource, "fs_flow_smooth", 3),
    cutMetric: flowProgramSpec("flow-cut", wgslFlowCutMetricSource, "fs_flow_cut", 3),
    cutCombine: flowProgramSpec("flow-cut-combine", wgslCutCombineSource, "fs_cut_combine", 2, { hasSampler: false }),
    velCombine: flowProgramSpec("flow-vel-combine", wgslVelCombineSource, "fs_vel_combine", 4),
    velTileMaxH: flowProgramSpec("flow-vel-tile-h", wgslVelTileMaxHSource, "fs_vel_tile_max_h", 1, { hasSampler: false }),
    velTileMaxV: flowProgramSpec("flow-vel-tile-v", wgslVelTileMaxVSource, "fs_vel_tile_max_v", 1, { hasSampler: false }),
    velNeighborMax: flowProgramSpec("flow-vel-neigh", wgslVelNeighborMaxSource, "fs_vel_neighbor_max", 1, { hasSampler: false }),
  } as const;

  function interpSpec(fmt: OffscreenSurfaceFormat): FragmentProgramSpec {
    return flowProgramSpec("flow-interp:" + fmt, wgslOpticalFlowInterpSource, "fs_flow_interp", 4, { format: fmt });
  }

  function assertFloat16RenderSupport(stage: string): void {
    if (!gpu.hasFloat16Render) {
      throw createFatalGpuRenderError(
        `Optical flow (${stage}) requires float16 render target support (EXT_color_buffer_float or EXT_color_buffer_half_float), which is unavailable on this GPU context.`,
      );
    }
  }

  async function precompile(formats: readonly OffscreenSurfaceFormat[] = [OFFSCREEN_FORMAT]): Promise<void> {
    assertFloat16RenderSupport("precompile");
    if (!gpu.isAlive()) return;
    if (progs === null) {
      if (precompilePromise === null) {
        precompilePromise = (async () => {
          gpu.assertAlive("optical-flow-precompile");
          const [
            feat, pyrDown, coarse, median, refine, smooth,
            cutMetric, cutCombine, velCombine, velTileMaxH, velTileMaxV, velNeighborMax,
          ] = await gpu.compileFragmentProgramsAsync([
            flowSpecs.feat,
            flowSpecs.pyrDown,
            flowSpecs.coarse,
            flowSpecs.median,
            flowSpecs.refine,
            flowSpecs.smooth,
            flowSpecs.cutMetric,
            flowSpecs.cutCombine,
            flowSpecs.velCombine,
            flowSpecs.velTileMaxH,
            flowSpecs.velTileMaxV,
            flowSpecs.velNeighborMax,
          ] as const);
          gpu.assertAlive("optical-flow-precompile-complete");
          progs = {
            feat,
            pyrDown,
            coarse,
            median,
            refine,
            smooth,
            cutMetric,
            cutCombine,
            velCombine,
            velTileMaxH,
            velTileMaxV,
            velNeighborMax,
            interpByFmt: new Map(),
          };
        })();
        precompilePromise.catch(() => { precompilePromise = null; });
      }
      await precompilePromise;
    }
    const p = progs;
    if (!p) return;
    const fmtTasks: Promise<void>[] = [];
    const seenFmtKeys = new Set<OffscreenSurfaceFormat>();
    for (const fmt of formats) {
      const keyFmt: OffscreenSurfaceFormat = gpu.formatSpecificPrograms ? fmt : OFFSCREEN_FORMAT;
      if (!seenFmtKeys.has(keyFmt) && !p.interpByFmt.has(keyFmt)) {
        seenFmtKeys.add(keyFmt);
        fmtTasks.push(
          gpu.compileFragmentProgramAsync(interpSpec(keyFmt)).then(prog => { p.interpByFmt.set(keyFmt, prog); }),
        );
      }
    }
    if (fmtTasks.length > 0) await Promise.all(fmtTasks);
  }

  function ensureProgs(): FlowProgramSet {
    assertFloat16RenderSupport("execute");
    if (progs !== null) return progs;
    progs = {
      feat: gpu.compileFragmentProgram(flowSpecs.feat),
      pyrDown: gpu.compileFragmentProgram(flowSpecs.pyrDown),
      coarse: gpu.compileFragmentProgram(flowSpecs.coarse),
      median: gpu.compileFragmentProgram(flowSpecs.median),
      refine: gpu.compileFragmentProgram(flowSpecs.refine),
      smooth: gpu.compileFragmentProgram(flowSpecs.smooth),
      cutMetric: gpu.compileFragmentProgram(flowSpecs.cutMetric),
      cutCombine: gpu.compileFragmentProgram(flowSpecs.cutCombine),
      velCombine: gpu.compileFragmentProgram(flowSpecs.velCombine),
      velTileMaxH: gpu.compileFragmentProgram(flowSpecs.velTileMaxH),
      velTileMaxV: gpu.compileFragmentProgram(flowSpecs.velTileMaxV),
      velNeighborMax: gpu.compileFragmentProgram(flowSpecs.velNeighborMax),
      interpByFmt: new Map(),
    };
    return progs;
  }

  function getInterpProgram(p: FlowProgramSet, fmt: OffscreenSurfaceFormat): BackendFragmentProgram {
    const keyFmt: OffscreenSurfaceFormat = gpu.formatSpecificPrograms ? fmt : OFFSCREEN_FORMAT;
    let prog = p.interpByFmt.get(keyFmt);
    if (!prog) {
      prog = gpu.compileFragmentProgram(interpSpec(keyFmt));
      p.interpByFmt.set(keyFmt, prog);
    }
    return prog;
  }

  function runFlowPass(
    dst: CompositorSurface | BackendTexture,
    program: BackendFragmentProgram,
    uniforms: Float32Array | null,
    texViews: readonly BackendTextureView[],
  ): void {
    const isSurf = "pooled" in dst;
    gpu.runFragmentPass({
      program,
      target: isSurf ? surfTarget(dst) : texTarget(dst),
      width: dst.width,
      height: dst.height,
      ...(uniforms !== null ? { uniforms0: uniforms } : {}),
      textures: texViews.map((view, idx) => ({ binding: 2 + idx, view })),
      clear: [0, 0, 0, 0],
    });
  }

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
    viewA: BackendTextureView,
    viewB: BackendTextureView,
    srcW: number,
    srcH: number,
    isLinear: boolean,
  ): {
    readonly flowView: BackendTextureView;
    readonly cutTex: BackendTexture;
    readonly cutView: BackendTextureView;
    readonly flowW: number;
    readonly flowH: number;
    readonly release: () => void;
  } {
    assertFloat16RenderSupport("bidirectional-flow");
    if (cacheKey !== null) {
      const hit = flowCache.get(cacheKey);
      if (hit !== undefined) {
        hit.flow.ledger.touch();
        hit.cut.ledger.touch();
        const release = pinFlowEntry(hit);
        return {
          flowView: hit.flow.view,
          cutTex: hit.cut,
          cutView: hit.cut.view,
          flowW: hit.flowW,
          flowH: hit.flowH,
          release,
        };
      }
    }

    const p = ensureProgs();
    const { width: flowW, height: flowH } = computeFlowDims(srcW, srcH);
    const levels = buildPyramidDims(flowW, flowH);
    const dummyRegion: PictureRect = { x: 0, y: 0, width: flowW, height: flowH };
    const pyrA: CompositorSurface[] = [];
    const pyrB: CompositorSurface[] = [];
    let currentFlow: CompositorSurface | null = null;
    let tempFlow: CompositorSurface | null = null;
    let cachedFlow: BackendTexture | null = null;
    let cachedCut: BackendTexture | null = null;
    let cutSurf: CompositorSurface | null = null;

    try {
      let cutDst: CompositorSurface | BackendTexture;
      if (cacheKey !== null) {
        cachedFlow = gpu.createPersistentTexture({
          width: flowW,
          height: flowH,
          format: FLOAT16_FORMAT,
          renderable: true,
          pinned: true,
          evict: () => deleteFlowEntry(cacheKey),
        });
        cachedCut = gpu.createPersistentTexture({
          width: 1,
          height: 1,
          format: FLOAT16_FORMAT,
          renderable: true,
          pinned: true,
          evict: () => deleteFlowEntry(cacheKey),
        });
        cutDst = cachedCut;
      } else {
        cutSurf = gpu.acquireSurface(1, 1, { x: 0, y: 0, width: 1, height: 1 }, FLOAT16_FORMAT);
        cutDst = cutSurf;
      }

      // 1. Extract L0 opponent-color + alpha features for A and B
      const fA0 = gpu.acquireSurface(flowW, flowH, dummyRegion, FLOAT16_FORMAT);
      pyrA.push(fA0);
      const fB0 = gpu.acquireSurface(flowW, flowH, dummyRegion, FLOAT16_FORMAT);
      pyrB.push(fB0);

      u4[0] = isLinear ? 1 : 0; u4[1] = flowW; u4[2] = flowH; u4[3] = 0;
      runFlowPass(fA0, p.feat, u4, [viewA]);
      runFlowPass(fB0, p.feat, u4, [viewB]);

      // 2. Build 2x Gaussian feature pyramids L1..L_max
      for (let lvl = 1; lvl < levels.length; lvl++) {
        const prev = levels[lvl - 1]!;
        const cur = levels[lvl]!;
        const sA = gpu.acquireSurface(cur.w, cur.h, dummyRegion, FLOAT16_FORMAT);
        pyrA.push(sA);
        const sB = gpu.acquireSurface(cur.w, cur.h, dummyRegion, FLOAT16_FORMAT);
        pyrB.push(sB);
        u4[0] = 1 / prev.w; u4[1] = 1 / prev.h; u4[2] = 0; u4[3] = 0;
        runFlowPass(sA, p.pyrDown, u4, [pyrA[lvl - 1]!.view!]);
        runFlowPass(sB, p.pyrDown, u4, [pyrB[lvl - 1]!.view!]);
      }

      // 3. Coarsest-level bidirectional patch search (r = 5 on <=20px top level covers >=25% frame width)
      const topIdx = levels.length - 1;
      const top = levels[topIdx]!;
      currentFlow = gpu.acquireSurface(top.w, top.h, dummyRegion, FLOAT16_FORMAT);
      u4[0] = 1 / top.w; u4[1] = 1 / top.h; u4[2] = 5; u4[3] = 0;
      runFlowPass(currentFlow, p.coarse, u4, [pyrA[topIdx]!.view!, pyrB[topIdx]!.view!]);

      // Edge-aware joint bilateral smooth on coarse initialization
      tempFlow = gpu.acquireSurface(top.w, top.h, dummyRegion, FLOAT16_FORMAT);
      u4[0] = 1 / top.w; u4[1] = 1 / top.h; u4[2] = 24.0; u4[3] = 0.14;
      runFlowPass(tempFlow, p.smooth, u4, [pyrA[topIdx]!.view!, pyrB[topIdx]!.view!, currentFlow.view!]);
      gpu.releaseSurface(currentFlow);
      currentFlow = tempFlow;
      tempFlow = null;

      // 4. Coarse-to-fine bidirectional variational Lucas-Kanade refinement + median + joint bilateral smoothing
      for (let lvl = topIdx; lvl >= 0; lvl--) {
        // R4.8 TDR split: submit coarse feature extraction + coarse pyramid passes before heavy fine-level
        // (L1/L0) refinement so a single pyramid submission never approaches Windows WDDM 2s TDR on iGPUs.
        if (lvl === 1 && levels.length >= 4) {
          gpu.flush();
        }
        const cur = levels[lvl]!;
        const iters = lvl === 0 ? FLOW_REFINE_ITERS_FINE : FLOW_REFINE_ITERS_COARSE;
        for (let it = 0; it < iters; it++) {
          const refined = gpu.acquireSurface(cur.w, cur.h, dummyRegion, FLOAT16_FORMAT);
          tempFlow = refined;
          u4[0] = 1 / cur.w; u4[1] = 1 / cur.h; u4[2] = 1.5; u4[3] = 0.0025;
          runFlowPass(refined, p.refine, u4, [pyrA[lvl]!.view!, pyrB[lvl]!.view!, currentFlow.view!]);
          gpu.releaseSurface(currentFlow);
          currentFlow = refined;
          tempFlow = null;

          const smoothed = gpu.acquireSurface(cur.w, cur.h, dummyRegion, FLOAT16_FORMAT);
          tempFlow = smoothed;
          u4[0] = 1 / cur.w; u4[1] = 1 / cur.h; u4[2] = 28.0; u4[3] = 0.14;
          runFlowPass(smoothed, p.smooth, u4, [pyrA[lvl]!.view!, pyrB[lvl]!.view!, currentFlow.view!]);
          gpu.releaseSurface(currentFlow);
          currentFlow = smoothed;
          tempFlow = null;
        }
        if (lvl > 0 && Math.max(cur.w, cur.h) >= 48 && Math.min(cur.w, cur.h) >= 28) {
          const med = gpu.acquireSurface(cur.w, cur.h, dummyRegion, FLOAT16_FORMAT);
          tempFlow = med;
          runFlowPass(med, p.median, null, [currentFlow.view!]);
          gpu.releaseSurface(currentFlow);
          currentFlow = med;
          tempFlow = null;
        }
      }

      // 5. 1x1 GPU-resident scene-cut metric (exact 8x8=64-point NCC + warping gain + FB consistency)
      u4[0] = 0.20; u4[1] = 0.32; u4[2] = flowW; u4[3] = flowH;
      runFlowPass(cutDst, p.cutMetric, u4, [pyrA[topIdx]!.view!, pyrB[topIdx]!.view!, currentFlow.view!]);

      // 6. Materialize final cached or transient flow handle
      if (cacheKey !== null && cachedFlow !== null && cachedCut !== null) {
        gpu.copySurface(currentFlow, cachedFlow);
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
          flowView: cached.flow.view,
          cutTex: cached.cut,
          cutView: cached.cut.view,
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
        flowView: ownedFlow.view!,
        cutTex: ownedCut.tex!,
        cutView: ownedCut.view!,
        flowW,
        flowH,
        release() {
          gpu.releaseSurface(ownedFlow);
          gpu.releaseSurface(ownedCut);
        },
      };
    } catch (err) {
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
    const p = ensureProgs();
    const { surfA, surfB, alpha, reference, outputFormat, outputLinear, mipmapped = false } = input;
    const fmt: OffscreenSurfaceFormat = outputLinear ? FLOAT16_FORMAT : outputFormat;
    gpu.flushPendingClear(surfA.view);
    gpu.flushPendingClear(surfB.view);

    const flow = computeBidirectionalFlow(
      input.cacheKey,
      surfA.view!,
      surfB.view!,
      surfA.width,
      surfA.height,
      outputLinear,
    );
    const out = gpu.acquireSurface(surfA.width, surfA.height, reference, fmt, mipmapped);
    try {
      const isLin = outputLinear ? 1 : 0;
      u4[0] = Math.max(0, Math.min(1, alpha));
      u4[1] = 1 / flow.flowW;
      u4[2] = 1 / flow.flowH;
      u4[3] = isLin;
      runFlowPass(out, getInterpProgram(p, fmt), u4, [surfA.view!, surfB.view!, flow.flowView, flow.cutView]);
      if ((out.mipLevelCount ?? 1) > 1) {
        gpu.generateMipmaps(out);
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
    gpu.flushPendingClear(surfA.view);
    gpu.flushPendingClear(surfB.view);
    const flow = computeBidirectionalFlow(cacheKey, surfA.view!, surfB.view!, surfA.width, surfA.height, isLinear);
    const flowToken = cacheKey !== null ? `flow:${cacheKey}` : `flow:${surfA.contentToken}\0${surfB.contentToken}`;
    const flowSurf: CompositorSurface = {
      tex: null,
      view: flow.flowView,
      width: flow.flowW,
      height: flow.flowH,
      format: FLOAT16_FORMAT,
      region: surfA.region,
      pooled: false,
      contentToken: flowToken,
    };
    const cutSurf: CompositorSurface = {
      tex: null,
      view: flow.cutView,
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

    const p = ensureProgs();
    gpu.flushPendingClear(currSurf.view);
    if (needPrev) gpu.flushPendingClear(prevSurf.view);
    if (needNext) gpu.flushPendingClear(nextSurf.view);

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
    let tileHSurf: CompositorSurface | null = null;
    let tileSurf: CompositorSurface | null = null;
    let neighSurf: CompositorSurface | null = null;
    let cutOut: CompositorSurface | null = null;

    try {
      flowPrev = needPrev
        ? computeBidirectionalFlow(prevKey, prevSurf.view!, currSurf.view!, w, h, isLinear)
        : null;
      if (flowPrev !== null && needNext) gpu.flush();
      flowNext = needNext
        ? computeBidirectionalFlow(nextKey, currSurf.view!, nextSurf.view!, w, h, isLinear)
        : null;
      const refFlow = flowNext ?? flowPrev;
      if (!refFlow) {
        return emptyHandle();
      }
      const flowW = refFlow.flowW;
      const flowH = refFlow.flowH;
      const tileW = Math.max(1, Math.ceil(flowW / FLOW_TILE_SIZE));
      const tileH = Math.max(1, Math.ceil(flowH / FLOW_TILE_SIZE));
      velSurf = gpu.acquireSurface(flowW, flowH, currSurf.region, FLOAT16_FORMAT);
      if (needNeighborMax) {
        tileHSurf = gpu.acquireSurface(tileW, flowH, { x: 0, y: 0, width: tileW, height: flowH }, FLOAT16_FORMAT);
        tileSurf = gpu.acquireSurface(tileW, tileH, { x: 0, y: 0, width: tileW, height: tileH }, FLOAT16_FORMAT);
        neighSurf = gpu.acquireSurface(tileW, tileH, { x: 0, y: 0, width: tileW, height: tileH }, FLOAT16_FORMAT);
      }
      if (needCut) {
        cutOut = gpu.acquireSurface(1, 1, unitRect, FLOAT16_FORMAT);
      }

      u8[0] = velocityScale;
      u8[1] = maxRadiusPx;
      u8[2] = flowW;
      u8[3] = flowH;
      u8[4] = flowPrev ? 1 : 0;
      u8[5] = flowNext ? 1 : 0;
      u8[6] = Math.max(1, currSurf.region.width);
      u8[7] = Math.max(1, currSurf.region.height);
      runFlowPass(velSurf, p.velCombine, u8, [
        flowPrev ? flowPrev.flowView : refFlow.flowView,
        flowNext ? flowNext.flowView : refFlow.flowView,
        flowPrev ? flowPrev.cutView : refFlow.cutView,
        flowNext ? flowNext.cutView : refFlow.cutView,
      ]);

      if (needNeighborMax && tileHSurf && tileSurf && neighSurf) {
        u4[0] = 1 / flowW; u4[1] = 1 / flowH; u4[2] = FLOW_TILE_SIZE; u4[3] = 0;
        runFlowPass(tileHSurf, p.velTileMaxH, u4, [velSurf.view!]);
        runFlowPass(tileSurf, p.velTileMaxV, u4, [tileHSurf.view!]);

        const flowScale = Math.max(flowW / Math.max(1, currSurf.region.width), flowH / Math.max(1, currSurf.region.height));
        const tileRadius = Math.max(1, Math.min(8, Math.ceil((Math.min(maxRadiusPx, 256) * flowScale) / FLOW_TILE_SIZE)));
        u4[0] = 1 / tileW; u4[1] = 1 / tileH; u4[2] = tileRadius; u4[3] = 0;
        runFlowPass(neighSurf, p.velNeighborMax, u4, [tileSurf.view!]);
      }

      if (needCut && cutOut) {
        u4[0] = flowPrev ? 1 : 0;
        u4[1] = flowNext ? 1 : 0;
        u4[2] = 0;
        u4[3] = 0;
        runFlowPass(cutOut, p.cutCombine, u4, [
          flowPrev ? flowPrev.cutView : refFlow.cutView,
          flowNext ? flowNext.cutView : refFlow.cutView,
        ]);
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
      if (tileHSurf) gpu.releaseSurface(tileHSurf);
      if (tileSurf) gpu.releaseSurface(tileSurf);
      flowPrev?.release();
      flowNext?.release();
    }
  }

  function clearCache(): void {
    for (const key of [...flowCache.keys()]) deleteFlowEntry(key);
  }

  return {
    precompile,
    computeFlowAov,
    computeCenteredVelocityAov,
    interpolateFrame,
    clearCache,
    dispose(): void {
      clearCache();
      if (progs !== null) {
        progs.feat.destroy?.();
        progs.pyrDown.destroy?.();
        progs.coarse.destroy?.();
        progs.median.destroy?.();
        progs.refine.destroy?.();
        progs.smooth.destroy?.();
        progs.cutMetric.destroy?.();
        progs.cutCombine.destroy?.();
        progs.velCombine.destroy?.();
        progs.velTileMaxH.destroy?.();
        progs.velTileMaxV.destroy?.();
        progs.velNeighborMax.destroy?.();
        for (const p of progs.interpByFmt.values()) p.destroy?.();
      }
      progs = null;
      precompilePromise = null;
    },
  };
}
