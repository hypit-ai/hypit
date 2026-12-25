import type { PictureRect } from "../../picture-space.js";
import { createFatalGpuRenderError } from "../../wgsl-params.js";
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
  wgslVelTileMaxSource,
} from "../../optical-flow-shaders.js";
import {
  GPU_SHADER_STAGE,
  GPU_TEXTURE_USAGE,
  type GpuBindGroupEntry,
  type GpuBindGroupLayout,
  type GpuBindGroupLayoutEntry,
  type GpuComputePassEncoder,
  type GpuComputePipeline,
  type GpuError,
  type GpuRenderPipeline,
  type GpuShaderModule,
  type GpuTexture,
  type GpuTextureFormat,
  type GpuTextureView,
} from "../webgpu-types.js";
import type { GpuContext, TextureLedgerHandle } from "./gpu-context.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  type CompositorSurface,
  type OffscreenSurfaceFormat,
} from "./types.js";

/**
 * WebGPU multi-scale pyramidal bidirectional optical flow engine with unified `GpuTextureLedger`
 * memory accounting, batched Compute Pass pyramid & workgroup parallel reductions (1 ComputePass
 * per flow pair + 1 ComputePass for velocity tile/neighbor reduction), GPU-resident scene-cut
 * detection, occlusion-aware frame interpolation (`optical-flow` reconstruction), and McGuire
 * velocity-guided pixel motion blur.
 */

const FLOW_MAX_LONG_EDGE = 640;
const FLOW_MAX_PYRAMID_LEVELS = 6;
const FLOW_REFINE_ITERS_COARSE = 2;
const FLOW_REFINE_ITERS_FINE = 2;
const FLOW_TILE_SIZE = 16;
const MAX_CACHED_FLOW_PAIRS = 8;

type CachedFlowEntry = {
  readonly key: string;
  readonly flowTex: GpuTexture;
  readonly flowView: GpuTextureView;
  readonly cutTex: GpuTexture;
  readonly cutView: GpuTextureView;
  readonly flowW: number;
  readonly flowH: number;
  readonly bytes: number;
  readonly ledger: TextureLedgerHandle;
  pinCount: number;
  lastAccessSeq: number;
};

type FlowPipeSet = {
  readonly bgl4Tex: GpuBindGroupLayout;
  readonly cbgl1Tex: GpuBindGroupLayout;
  readonly cbgl2Tex: GpuBindGroupLayout;
  readonly cbgl3Tex: GpuBindGroupLayout;
  readonly cbgl4Tex: GpuBindGroupLayout;
  readonly feat: GpuComputePipeline;
  readonly pyrDown: GpuComputePipeline;
  readonly coarse: GpuComputePipeline;
  readonly median: GpuComputePipeline;
  readonly refine: GpuComputePipeline;
  readonly smooth: GpuComputePipeline;
  readonly cutMetric: GpuComputePipeline;
  readonly cutCombine: GpuComputePipeline;
  readonly velCombine: GpuComputePipeline;
  readonly velTileMax: GpuComputePipeline;
  readonly velNeighborMax: GpuComputePipeline;
  readonly interpByFmt: Map<OffscreenSurfaceFormat, GpuRenderPipeline>;
  readonly modInterp: GpuShaderModule;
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

export function createOpticalFlowEngine(gpu: GpuContext): OpticalFlowEngine {
  let pipes: FlowPipeSet | null = null;
  let precompilePromise: Promise<void> | null = null;
  const flowCache = new Map<string, CachedFlowEntry>();
  const u4 = new Float32Array(4);
  const u8 = new Float32Array(8);

  function createBgl4Tex(): GpuBindGroupLayout {
    return gpu.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
        { binding: 2, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 3, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 4, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 5, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
      ],
    });
  }

  function createComputeBgl(texCount: number): GpuBindGroupLayout {
    const entries: GpuBindGroupLayoutEntry[] = [
      { binding: 0, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPU_SHADER_STAGE.COMPUTE, sampler: { type: "filtering" } },
      {
        binding: 2,
        visibility: GPU_SHADER_STAGE.COMPUTE,
        storageTexture: { access: "write-only", format: FLOAT16_FORMAT, viewDimension: "2d" },
      },
    ];
    for (let i = 0; i < texCount; i++) {
      entries.push({ binding: 3 + i, visibility: GPU_SHADER_STAGE.COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } });
    }
    return gpu.device.createBindGroupLayout({ entries });
  }

  function createModuleCheckedSync(label: string, code: string): GpuShaderModule {
    const module = gpu.device.createShaderModule({ label, code });
    if (typeof module.getCompilationInfo === "function") {
      void module.getCompilationInfo().then((info) => {
        const errors = info?.messages?.filter(m => m.type === "error") ?? [];
        if (errors.length > 0) {
          const detail = errors
            .map(e => `${e.lineNum > 0 ? `L${e.lineNum}:${e.linePos} ` : ""}${e.message}`)
            .join("; ");
          gpu.reportGpuError(`Built-in optical-flow shader '${label}' failed WGSL compilation: ${detail}`);
        }
      }, () => {});
    }
    return module;
  }

  async function createValidatedModule(label: string, code: string): Promise<GpuShaderModule> {
    const hasScopes = typeof gpu.device.pushErrorScope === "function" && typeof gpu.device.popErrorScope === "function";
    let module!: GpuShaderModule;
    let scopePromise: Promise<GpuError | null> = Promise.resolve(null);
    if (hasScopes) gpu.device.pushErrorScope!("validation");
    try {
      module = gpu.device.createShaderModule({ label, code });
    } finally {
      if (hasScopes) scopePromise = gpu.device.popErrorScope!();
    }
    const [scopeError, info] = await Promise.all([
      scopePromise,
      typeof module.getCompilationInfo === "function" ? module.getCompilationInfo() : Promise.resolve(null),
    ]);
    const errors = info?.messages?.filter(m => m.type === "error") ?? [];
    if (errors.length > 0) {
      const detail = errors
        .map(e => `${e.lineNum > 0 ? `L${e.lineNum}:${e.linePos} ` : ""}${e.message}`)
        .join("; ");
      throw createFatalGpuRenderError(`Built-in optical-flow shader '${label}' failed WGSL compilation: ${detail}`);
    }
    if (scopeError !== null) {
      throw createFatalGpuRenderError(`Built-in optical-flow shader '${label}' WebGPU validation failed: ${scopeError.message}`);
    }
    return module;
  }

  async function createValidatedComputePipeline(
    label: string,
    module: GpuShaderModule,
    entryPoint: string,
    bgl: GpuBindGroupLayout,
  ): Promise<GpuComputePipeline> {
    const hasScopes = typeof gpu.device.pushErrorScope === "function" && typeof gpu.device.popErrorScope === "function";
    let pipePromise!: Promise<GpuComputePipeline>;
    let scopePromise: Promise<GpuError | null> = Promise.resolve(null);
    if (hasScopes) gpu.device.pushErrorScope!("validation");
    try {
      pipePromise = gpu.createComputePipeAsync({
        label,
        layout: gpu.device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
        compute: { module, entryPoint },
      });
    } finally {
      if (hasScopes) scopePromise = gpu.device.popErrorScope!();
    }
    const [pipeSettled, scopeSettled] = await Promise.allSettled([pipePromise, scopePromise]);
    if (pipeSettled.status === "rejected") {
      const reason = pipeSettled.reason;
      if (reason && typeof reason === "object" && (reason as { readonly code?: unknown }).code === "GPU_DEVICE_LOST") {
        throw reason;
      }
      const msg = reason instanceof Error ? reason.message : String(reason);
      throw createFatalGpuRenderError(`Built-in optical-flow compute pipeline '${label}' creation failed: ${msg}`, { cause: reason });
    }
    if (scopeSettled.status === "fulfilled" && scopeSettled.value !== null) {
      throw createFatalGpuRenderError(`Built-in optical-flow compute pipeline '${label}' validation failed: ${scopeSettled.value.message}`);
    }
    return pipeSettled.value;
  }

  async function createValidatedRenderPipeline(
    label: string,
    module: GpuShaderModule,
    entryPoint: string,
    bgl: GpuBindGroupLayout,
    format: GpuTextureFormat = FLOAT16_FORMAT,
  ): Promise<GpuRenderPipeline> {
    const hasScopes = typeof gpu.device.pushErrorScope === "function" && typeof gpu.device.popErrorScope === "function";
    let pipePromise!: Promise<GpuRenderPipeline>;
    let scopePromise: Promise<GpuError | null> = Promise.resolve(null);
    if (hasScopes) gpu.device.pushErrorScope!("validation");
    try {
      pipePromise = gpu.createPipeAsync({
        label,
        layout: gpu.device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
        vertex: { module, entryPoint: "vs_full" },
        fragment: { module, entryPoint, targets: [{ format }] },
        primitive: { topology: "triangle-list", cullMode: "none" },
      });
    } finally {
      if (hasScopes) scopePromise = gpu.device.popErrorScope!();
    }
    const [pipeSettled, scopeSettled] = await Promise.allSettled([pipePromise, scopePromise]);
    if (pipeSettled.status === "rejected") {
      const reason = pipeSettled.reason;
      if (reason && typeof reason === "object" && (reason as { readonly code?: unknown }).code === "GPU_DEVICE_LOST") {
        throw reason;
      }
      const msg = reason instanceof Error ? reason.message : String(reason);
      throw createFatalGpuRenderError(`Built-in optical-flow pipeline '${label}' creation failed: ${msg}`, { cause: reason });
    }
    if (scopeSettled.status === "fulfilled" && scopeSettled.value !== null) {
      throw createFatalGpuRenderError(`Built-in optical-flow pipeline '${label}' validation failed: ${scopeSettled.value.message}`);
    }
    return pipeSettled.value;
  }

  async function precompile(formats: readonly OffscreenSurfaceFormat[] = [OFFSCREEN_FORMAT]): Promise<void> {
    if (!gpu.isAlive()) return;
    if (pipes === null) {
      if (precompilePromise === null) {
        precompilePromise = (async () => {
          gpu.assertAlive("optical-flow-precompile");
          const bgl4Tex = createBgl4Tex();
          const cbgl1Tex = createComputeBgl(1);
          const cbgl2Tex = createComputeBgl(2);
          const cbgl3Tex = createComputeBgl(3);
          const cbgl4Tex = createComputeBgl(4);
          const [
            modFeat, modPyrDown, modCoarse, modMedian, modRefine, modSmooth,
            modCut, modCutCombine, modVelCombine, modVelTile, modVelNeigh, modInterp,
          ] = await Promise.all([
            createValidatedModule("flow-feat", wgslFlowFeatureSource),
            createValidatedModule("flow-pyr-down", wgslFlowPyrDownSource),
            createValidatedModule("flow-coarse", wgslFlowCoarseSearchSource),
            createValidatedModule("flow-median", wgslFlowMedianSource),
            createValidatedModule("flow-refine", wgslFlowRefineSource),
            createValidatedModule("flow-smooth", wgslFlowSmoothSource),
            createValidatedModule("flow-cut", wgslFlowCutMetricSource),
            createValidatedModule("flow-cut-combine", wgslCutCombineSource),
            createValidatedModule("flow-vel-combine", wgslVelCombineSource),
            createValidatedModule("flow-vel-tile", wgslVelTileMaxSource),
            createValidatedModule("flow-vel-neigh", wgslVelNeighborMaxSource),
            createValidatedModule("flow-interp", wgslOpticalFlowInterpSource),
          ]);
          const [
            feat, pyrDown, coarse, median, refine, smooth,
            cutMetric, cutCombine, velCombine, velTileMax, velNeighborMax,
          ] = await Promise.all([
            createValidatedComputePipeline("flow-feat", modFeat, "cs_flow_feat", cbgl1Tex),
            createValidatedComputePipeline("flow-pyr-down", modPyrDown, "cs_flow_pyr_down", cbgl1Tex),
            createValidatedComputePipeline("flow-coarse", modCoarse, "cs_flow_coarse", cbgl2Tex),
            createValidatedComputePipeline("flow-median", modMedian, "cs_flow_median", cbgl1Tex),
            createValidatedComputePipeline("flow-refine", modRefine, "cs_flow_refine", cbgl3Tex),
            createValidatedComputePipeline("flow-smooth", modSmooth, "cs_flow_smooth", cbgl3Tex),
            createValidatedComputePipeline("flow-cut", modCut, "cs_flow_cut", cbgl3Tex),
            createValidatedComputePipeline("flow-cut-combine", modCutCombine, "cs_cut_combine", cbgl2Tex),
            createValidatedComputePipeline("flow-vel-combine", modVelCombine, "cs_vel_combine", cbgl4Tex),
            createValidatedComputePipeline("flow-vel-tile", modVelTile, "cs_vel_tile_max", cbgl1Tex),
            createValidatedComputePipeline("flow-vel-neigh", modVelNeigh, "cs_vel_neighbor_max", cbgl1Tex),
          ]);
          gpu.assertAlive("optical-flow-precompile-complete");
          pipes = {
            bgl4Tex,
            cbgl1Tex,
            cbgl2Tex,
            cbgl3Tex,
            cbgl4Tex,
            feat,
            pyrDown,
            coarse,
            median,
            refine,
            smooth,
            cutMetric,
            cutCombine,
            velCombine,
            velTileMax,
            velNeighborMax,
            interpByFmt: new Map(),
            modInterp,
          };
        })();
        precompilePromise.catch(() => { precompilePromise = null; });
      }
      await precompilePromise;
    }
    const p = pipes;
    if (!p) return;
    const fmtTasks: Promise<void>[] = [];
    for (const fmt of formats) {
      if (!p.interpByFmt.has(fmt)) {
        fmtTasks.push(
          createValidatedRenderPipeline("flow-interp:" + fmt, p.modInterp, "fs_flow_interp", p.bgl4Tex, fmt)
            .then(pipe => { p.interpByFmt.set(fmt, pipe); }),
        );
      }
    }
    if (fmtTasks.length > 0) await Promise.all(fmtTasks);
  }

  function ensurePipes(): FlowPipeSet {
    if (pipes !== null) return pipes;
    const bgl4Tex = createBgl4Tex();
    const cbgl1Tex = createComputeBgl(1);
    const cbgl2Tex = createComputeBgl(2);
    const cbgl3Tex = createComputeBgl(3);
    const cbgl4Tex = createComputeBgl(4);
    const makeComputePipe = (
      label: string,
      code: string,
      entryPoint: string,
      bgl: GpuBindGroupLayout,
    ): GpuComputePipeline => {
      const module = createModuleCheckedSync(label, code);
      return gpu.device.createComputePipeline({
        label,
        layout: gpu.device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
        compute: { module, entryPoint },
      });
    };

    const feat = makeComputePipe("flow-feat", wgslFlowFeatureSource, "cs_flow_feat", cbgl1Tex);
    const pyrDown = makeComputePipe("flow-pyr-down", wgslFlowPyrDownSource, "cs_flow_pyr_down", cbgl1Tex);
    const coarse = makeComputePipe("flow-coarse", wgslFlowCoarseSearchSource, "cs_flow_coarse", cbgl2Tex);
    const median = makeComputePipe("flow-median", wgslFlowMedianSource, "cs_flow_median", cbgl1Tex);
    const refine = makeComputePipe("flow-refine", wgslFlowRefineSource, "cs_flow_refine", cbgl3Tex);
    const smooth = makeComputePipe("flow-smooth", wgslFlowSmoothSource, "cs_flow_smooth", cbgl3Tex);
    const cutMetric = makeComputePipe("flow-cut", wgslFlowCutMetricSource, "cs_flow_cut", cbgl3Tex);
    const cutCombine = makeComputePipe("flow-cut-combine", wgslCutCombineSource, "cs_cut_combine", cbgl2Tex);
    const velCombine = makeComputePipe("flow-vel-combine", wgslVelCombineSource, "cs_vel_combine", cbgl4Tex);
    const velTileMax = makeComputePipe("flow-vel-tile", wgslVelTileMaxSource, "cs_vel_tile_max", cbgl1Tex);
    const velNeighborMax = makeComputePipe("flow-vel-neigh", wgslVelNeighborMaxSource, "cs_vel_neighbor_max", cbgl1Tex);
    const modInterp = createModuleCheckedSync("flow-interp", wgslOpticalFlowInterpSource);

    pipes = {
      bgl4Tex,
      cbgl1Tex,
      cbgl2Tex,
      cbgl3Tex,
      cbgl4Tex,
      feat,
      pyrDown,
      coarse,
      median,
      refine,
      smooth,
      cutMetric,
      cutCombine,
      velCombine,
      velTileMax,
      velNeighborMax,
      interpByFmt: new Map(),
      modInterp,
    };
    return pipes;
  }

  function getInterpPipeline(p: FlowPipeSet, fmt: OffscreenSurfaceFormat): GpuRenderPipeline {
    let pipe = p.interpByFmt.get(fmt);
    if (!pipe) {
      pipe = gpu.device.createRenderPipeline({
        label: "flow-interp:" + fmt,
        layout: gpu.device.createPipelineLayout({ bindGroupLayouts: [p.bgl4Tex] }),
        vertex: { module: p.modInterp, entryPoint: "vs_full" },
        fragment: { module: p.modInterp, entryPoint: "fs_flow_interp", targets: [{ format: fmt }] },
        primitive: { topology: "triangle-list", cullMode: "none" },
      });
      p.interpByFmt.set(fmt, pipe);
    }
    return pipe;
  }

  function dispatchCompute(
    cPass: GpuComputePassEncoder,
    dstView: GpuTextureView,
    workgroupsX: number,
    workgroupsY: number,
    pipeline: GpuComputePipeline,
    bgl: GpuBindGroupLayout,
    uniforms: Float32Array,
    texViews: readonly GpuTextureView[],
  ): void {
    const uBinding = gpu.writeUniformFloats(uniforms);
    const entries: GpuBindGroupEntry[] = [
      { binding: 0, resource: uBinding },
      { binding: 1, resource: gpu.linearSampler },
      { binding: 2, resource: dstView },
    ];
    for (let i = 0; i < texViews.length; i++) {
      entries.push({ binding: 3 + i, resource: texViews[i]! });
    }
    const bg = gpu.device.createBindGroup({ layout: bgl, entries });
    cPass.setPipeline(pipeline);
    cPass.setBindGroup(0, bg);
    cPass.dispatchWorkgroups(workgroupsX, workgroupsY, 1);
  }

  function runFullPass(
    dstView: GpuTextureView,
    w: number,
    h: number,
    pipeline: GpuRenderPipeline,
    bgl: GpuBindGroupLayout,
    uniforms: Float32Array,
    texViews: readonly GpuTextureView[],
  ): void {
    const uBinding = gpu.writeUniformFloats(uniforms);
    const entries: GpuBindGroupEntry[] = [
      { binding: 0, resource: uBinding },
      { binding: 1, resource: gpu.linearSampler },
    ];
    for (let i = 0; i < texViews.length; i++) {
      entries.push({ binding: 2 + i, resource: texViews[i]! });
    }
    const bg = gpu.device.createBindGroup({ layout: bgl, entries });
    const enc = gpu.ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: dstView, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    pass.setViewport(0, 0, w, h, 0, 1);
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
  }

  function deleteFlowEntry(key: string): void {
    const existing = flowCache.get(key);
    if (!existing) return;
    flowCache.delete(key);
    existing.ledger.remove();
    gpu.destroyResource(existing.flowTex);
    gpu.destroyResource(existing.cutTex);
  }

  function pinFlowEntry(entry: CachedFlowEntry): () => void {
    entry.pinCount += 1;
    entry.ledger.setPinned(true);
    gpu.textureLedger.pinForFrame(entry.ledger);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.pinCount = Math.max(0, entry.pinCount - 1);
      if (entry.pinCount === 0) {
        entry.ledger.setPinned(false);
        evictFlowCacheOverflow();
        gpu.textureLedger.enforceBudget();
      }
    };
  }

  function evictFlowCacheOverflow(): void {
    while (flowCache.size > MAX_CACHED_FLOW_PAIRS) {
      let oldest: CachedFlowEntry | undefined;
      for (const entry of flowCache.values()) {
        if (entry.pinCount > 0) continue;
        if (!oldest || entry.lastAccessSeq < oldest.lastAccessSeq) oldest = entry;
      }
      if (!oldest) break;
      deleteFlowEntry(oldest.key);
    }
  }

  function computeBidirectionalFlow(
    cacheKey: string | null,
    viewA: GpuTextureView,
    viewB: GpuTextureView,
    srcW: number,
    srcH: number,
    isLinear: boolean,
  ): {
    readonly flowView: GpuTextureView;
    readonly cutTex: GpuTexture;
    readonly cutView: GpuTextureView;
    readonly flowW: number;
    readonly flowH: number;
    readonly release: () => void;
  } {
    if (cacheKey !== null) {
      const hit = flowCache.get(cacheKey);
      if (hit !== undefined) {
        hit.lastAccessSeq = gpu.textureLedger.nextAccessSeq();
        hit.ledger.touch();
        const release = pinFlowEntry(hit);
        return {
          flowView: hit.flowView,
          cutTex: hit.cutTex,
          cutView: hit.cutView,
          flowW: hit.flowW,
          flowH: hit.flowH,
          release,
        };
      }
    }

    const p = ensurePipes();
    const { width: flowW, height: flowH } = computeFlowDims(srcW, srcH);
    const levels = buildPyramidDims(flowW, flowH);
    const dummyRegion: PictureRect = { x: 0, y: 0, width: flowW, height: flowH };
    const pyrA: CompositorSurface[] = [];
    const pyrB: CompositorSurface[] = [];
    let currentFlow: CompositorSurface | null = null;
    let tempFlow: CompositorSurface | null = null;
    let cachedFlowTex: GpuTexture | null = null;
    let cachedCutTex: GpuTexture | null = null;
    let cutSurf: CompositorSurface | null = null;
    let cPass: GpuComputePassEncoder | null = null;

    try {
      // Pre-allocate destination cut texture so the entire pyramid + 8x8 workgroup cut reduction
      // runs inside ONE continuous GPUComputePassEncoder.
      let cutDstView: GpuTextureView;
      if (cacheKey !== null) {
        cachedFlowTex = gpu.device.createTexture({
          size: [flowW, flowH, 1],
          format: FLOAT16_FORMAT,
          usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST,
        });
        cachedCutTex = gpu.device.createTexture({
          size: [1, 1, 1],
          format: FLOAT16_FORMAT,
          usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.STORAGE_BINDING | GPU_TEXTURE_USAGE.COPY_SRC,
        });
        cutDstView = cachedCutTex.createView();
      } else {
        cutSurf = gpu.acquireSurface(1, 1, { x: 0, y: 0, width: 1, height: 1 }, FLOAT16_FORMAT, false, true);
        cutDstView = cutSurf.view!;
      }

      const enc = gpu.ensureEncoder();
      cPass = enc.beginComputePass({ label: "optical-flow-pyramid" });

      // 1. Extract L0 opponent-color + alpha features for A and B
      const fA0 = gpu.acquireSurface(flowW, flowH, dummyRegion, FLOAT16_FORMAT, false, true);
      pyrA.push(fA0);
      const fB0 = gpu.acquireSurface(flowW, flowH, dummyRegion, FLOAT16_FORMAT, false, true);
      pyrB.push(fB0);

      u4[0] = isLinear ? 1 : 0; u4[1] = srcW; u4[2] = srcH; u4[3] = 0;
      const wg0X = Math.ceil(flowW / 8);
      const wg0Y = Math.ceil(flowH / 8);
      dispatchCompute(cPass, fA0.view!, wg0X, wg0Y, p.feat, p.cbgl1Tex, u4, [viewA]);
      dispatchCompute(cPass, fB0.view!, wg0X, wg0Y, p.feat, p.cbgl1Tex, u4, [viewB]);

      // 2. Build 2x Gaussian feature pyramids L1..L_max
      for (let lvl = 1; lvl < levels.length; lvl++) {
        const prev = levels[lvl - 1]!;
        const cur = levels[lvl]!;
        const sA = gpu.acquireSurface(cur.w, cur.h, dummyRegion, FLOAT16_FORMAT, false, true);
        pyrA.push(sA);
        const sB = gpu.acquireSurface(cur.w, cur.h, dummyRegion, FLOAT16_FORMAT, false, true);
        pyrB.push(sB);
        u4[0] = 1 / prev.w; u4[1] = 1 / prev.h; u4[2] = 0; u4[3] = 0;
        const wgx = Math.ceil(cur.w / 8);
        const wgy = Math.ceil(cur.h / 8);
        dispatchCompute(cPass, sA.view!, wgx, wgy, p.pyrDown, p.cbgl1Tex, u4, [pyrA[lvl - 1]!.view!]);
        dispatchCompute(cPass, sB.view!, wgx, wgy, p.pyrDown, p.cbgl1Tex, u4, [pyrB[lvl - 1]!.view!]);
      }

      // 3. Coarsest-level bidirectional patch search (r = 5 on <=20px top level covers >=25% frame width)
      const topIdx = levels.length - 1;
      const top = levels[topIdx]!;
      const topWgX = Math.ceil(top.w / 8);
      const topWgY = Math.ceil(top.h / 8);
      currentFlow = gpu.acquireSurface(top.w, top.h, dummyRegion, FLOAT16_FORMAT, false, true);
      u4[0] = 1 / top.w; u4[1] = 1 / top.h; u4[2] = 5; u4[3] = 0;
      dispatchCompute(cPass, currentFlow.view!, topWgX, topWgY, p.coarse, p.cbgl2Tex, u4, [pyrA[topIdx]!.view!, pyrB[topIdx]!.view!]);

      // Edge-aware joint bilateral smooth on coarse initialization (never unweighted median on tiny top levels)
      tempFlow = gpu.acquireSurface(top.w, top.h, dummyRegion, FLOAT16_FORMAT, false, true);
      u4[0] = 1 / top.w; u4[1] = 1 / top.h; u4[2] = 24.0; u4[3] = 0.14;
      dispatchCompute(cPass, tempFlow.view!, topWgX, topWgY, p.smooth, p.cbgl3Tex, u4, [pyrA[topIdx]!.view!, pyrB[topIdx]!.view!, currentFlow.view!]);
      gpu.releaseSurface(currentFlow);
      currentFlow = tempFlow;
      tempFlow = null;

      // 4. Coarse-to-fine bidirectional variational Lucas-Kanade refinement + median + joint bilateral smoothing
      for (let lvl = topIdx; lvl >= 0; lvl--) {
        const cur = levels[lvl]!;
        const wgx = Math.ceil(cur.w / 8);
        const wgy = Math.ceil(cur.h / 8);
        const iters = lvl === 0 ? FLOW_REFINE_ITERS_FINE : FLOW_REFINE_ITERS_COARSE;
        for (let it = 0; it < iters; it++) {
          const refined = gpu.acquireSurface(cur.w, cur.h, dummyRegion, FLOAT16_FORMAT, false, true);
          tempFlow = refined;
          u4[0] = 1 / cur.w; u4[1] = 1 / cur.h; u4[2] = 1.5; u4[3] = 0.0025;
          dispatchCompute(cPass, refined.view!, wgx, wgy, p.refine, p.cbgl3Tex, u4, [pyrA[lvl]!.view!, pyrB[lvl]!.view!, currentFlow.view!]);
          gpu.releaseSurface(currentFlow);
          currentFlow = refined;
          tempFlow = null;

          const smoothed = gpu.acquireSurface(cur.w, cur.h, dummyRegion, FLOAT16_FORMAT, false, true);
          tempFlow = smoothed;
          u4[0] = 1 / cur.w; u4[1] = 1 / cur.h; u4[2] = 28.0; u4[3] = 0.14;
          dispatchCompute(cPass, smoothed.view!, wgx, wgy, p.smooth, p.cbgl3Tex, u4, [pyrA[lvl]!.view!, pyrB[lvl]!.view!, currentFlow.view!]);
          gpu.releaseSurface(currentFlow);
          currentFlow = smoothed;
          tempFlow = null;
        }
        if (lvl > 0 && Math.max(cur.w, cur.h) >= 48 && Math.min(cur.w, cur.h) >= 28) {
          const med = gpu.acquireSurface(cur.w, cur.h, dummyRegion, FLOAT16_FORMAT, false, true);
          tempFlow = med;
          u4[0] = 0; u4[1] = 0; u4[2] = 0; u4[3] = 0;
          dispatchCompute(cPass, med.view!, wgx, wgy, p.median, p.cbgl1Tex, u4, [currentFlow.view!]);
          gpu.releaseSurface(currentFlow);
          currentFlow = med;
          tempFlow = null;
        }
      }

      // 5. 1x1 GPU-resident scene-cut metric (8x8 workgroup parallel tree reduction on Gaussian top pyramid)
      u4[0] = 0.20; u4[1] = 0.32; u4[2] = flowW; u4[3] = flowH;
      dispatchCompute(cPass, cutDstView, 1, 1, p.cutMetric, p.cbgl3Tex, u4, [pyrA[topIdx]!.view!, pyrB[topIdx]!.view!, currentFlow.view!]);

      cPass.end();
      cPass = null;

      // 6. Materialize final cached or transient flow handle
      if (cacheKey !== null && cachedFlowTex !== null && cachedCutTex !== null) {
        const flowView = cachedFlowTex.createView();
        enc.copyTextureToTexture(
          { texture: currentFlow.tex! },
          { texture: cachedFlowTex },
          [flowW, flowH, 1],
        );
        const bytes = flowW * flowH * 8 + 8;
        const ledger = gpu.textureLedger.register({
          bytes,
          pinned: true,
          evict: () => deleteFlowEntry(cacheKey),
        });
        const cached: CachedFlowEntry = {
          key: cacheKey,
          flowTex: cachedFlowTex,
          flowView,
          cutTex: cachedCutTex,
          cutView: cutDstView,
          flowW,
          flowH,
          bytes,
          ledger,
          pinCount: 0,
          lastAccessSeq: gpu.textureLedger.nextAccessSeq(),
        };
        cachedFlowTex = null;
        cachedCutTex = null;
        const release = pinFlowEntry(cached);
        flowCache.set(cacheKey, cached);
        evictFlowCacheOverflow();
        gpu.textureLedger.enforceBudget(ledger);
        return {
          flowView,
          cutTex: cached.cutTex,
          cutView: cutDstView,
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
      if (cPass) { try { cPass.end(); } catch {} }
      if (cachedFlowTex) gpu.destroyResource(cachedFlowTex);
      if (cachedCutTex) gpu.destroyResource(cachedCutTex);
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
    const p = ensurePipes();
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
      runFullPass(
        (out.renderView ?? out.view)!,
        out.width,
        out.height,
        getInterpPipeline(p, fmt),
        p.bgl4Tex,
        u4,
        [surfA.view!, surfB.view!, flow.flowView, flow.cutView],
      );
      if ((out.mipLevelCount ?? 1) > 1 && out.tex) {
        gpu.generateMipmaps(out.tex, out.width, out.height, fmt, out.mipLevelCount!, out.renderView ?? undefined);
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

    const p = ensurePipes();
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
    let tileSurf: CompositorSurface | null = null;
    let neighSurf: CompositorSurface | null = null;
    let cutOut: CompositorSurface | null = null;

    try {
      flowPrev = needPrev
        ? computeBidirectionalFlow(prevKey, prevSurf.view!, currSurf.view!, w, h, isLinear)
        : null;
      if (flowPrev !== null && needNext) gpu.flushEncoder();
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
      velSurf = gpu.acquireSurface(flowW, flowH, currSurf.region, FLOAT16_FORMAT, false, true);
      if (needNeighborMax) {
        tileSurf = gpu.acquireSurface(tileW, tileH, { x: 0, y: 0, width: tileW, height: tileH }, FLOAT16_FORMAT, false, true);
        neighSurf = gpu.acquireSurface(tileW, tileH, { x: 0, y: 0, width: tileW, height: tileH }, FLOAT16_FORMAT, false, true);
      }
      if (needCut) {
        cutOut = gpu.acquireSurface(1, 1, unitRect, FLOAT16_FORMAT, false, true);
      }

      const enc = gpu.ensureEncoder();
      const cPass = enc.beginComputePass({ label: "motion-aov-centered-vel" });
      try {
        u8[0] = velocityScale;
        u8[1] = maxRadiusPx;
        u8[2] = flowW;
        u8[3] = flowH;
        u8[4] = flowPrev ? 1 : 0;
        u8[5] = flowNext ? 1 : 0;
        u8[6] = Math.max(1, currSurf.region.width);
        u8[7] = Math.max(1, currSurf.region.height);
        dispatchCompute(
          cPass,
          velSurf.view!,
          Math.ceil(flowW / 8),
          Math.ceil(flowH / 8),
          p.velCombine,
          p.cbgl4Tex,
          u8,
          [
            flowPrev ? flowPrev.flowView : refFlow.flowView,
            flowNext ? flowNext.flowView : refFlow.flowView,
            flowPrev ? flowPrev.cutView : refFlow.cutView,
            flowNext ? flowNext.cutView : refFlow.cutView,
          ],
        );

        if (needNeighborMax && tileSurf && neighSurf) {
          u4[0] = 1 / flowW; u4[1] = 1 / flowH; u4[2] = FLOW_TILE_SIZE; u4[3] = 0;
          dispatchCompute(cPass, tileSurf.view!, tileW, tileH, p.velTileMax, p.cbgl1Tex, u4, [velSurf.view!]);

          const flowScale = Math.max(flowW / Math.max(1, currSurf.region.width), flowH / Math.max(1, currSurf.region.height));
          const tileRadius = Math.max(1, Math.min(8, Math.ceil((Math.min(maxRadiusPx, 256) * flowScale) / FLOW_TILE_SIZE)));
          u4[0] = 1 / tileW; u4[1] = 1 / tileH; u4[2] = tileRadius; u4[3] = 0;
          dispatchCompute(
            cPass,
            neighSurf.view!,
            Math.ceil(tileW / 8),
            Math.ceil(tileH / 8),
            p.velNeighborMax,
            p.cbgl1Tex,
            u4,
            [tileSurf.view!],
          );
        }

        if (needCut && cutOut) {
          u4[0] = flowPrev ? 1 : 0;
          u4[1] = flowNext ? 1 : 0;
          u4[2] = 0;
          u4[3] = 0;
          dispatchCompute(
            cPass,
            cutOut.view!,
            1,
            1,
            p.cutCombine,
            p.cbgl2Tex,
            u4,
            [
              flowPrev ? flowPrev.cutView : refFlow.cutView,
              flowNext ? flowNext.cutView : refFlow.cutView,
            ],
          );
        }
      } finally {
        cPass.end();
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
    precompile,
    computeFlowAov,
    computeCenteredVelocityAov,
    interpolateFrame,
    clearCache,
    dispose(): void {
      clearCache();
      pipes = null;
      precompilePromise = null;
    },
  };
}
