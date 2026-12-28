import {
  wgslCutCombineSource,
  wgslFlowCoarseSearchSource,
  wgslFlowCutMetricSource,
  wgslFlowFeatureSource,
  wgslFlowMedianSource,
  wgslFlowPyrDownSource,
  wgslFlowRefineSource,
  wgslFlowSmoothSource,
  wgslVelCombineSource,
  wgslVelNeighborMaxSource,
  wgslVelTileMaxSource,
} from "../../../../optical-flow-shaders.js";
import {
  GPU_SHADER_STAGE,
  type GpuBindGroupEntry,
  type GpuBindGroupLayout,
  type GpuBindGroupLayoutEntry,
  type GpuBufferBinding,
  type GpuCommandEncoder,
  type GpuComputePassEncoder,
  type GpuComputePipeline,
  type GpuComputePipelineDescriptor,
  type GpuDevice,
  type GpuSampler,
  type GpuShaderModule,
} from "../../../webgpu-types.js";
import type { GpuTextureHandle, OpticalFlowDriver, OpticalFlowKernelKind } from "../../gpu-driver.js";
import { FLOAT16_FORMAT, OFFSCREEN_FORMAT, type OffscreenSurfaceFormat } from "../../types.js";
import { asWebGpuTex } from "./types.js";

/**
 * WebGPU `OpticalFlowDriver`: batched single-`GPUComputePassEncoder` compute kernel dispatch.
 * All pyramid geometry, caching, pinCount, and TDR splitting live in shared `optical-flow.ts`.
 */

type WebGpuFlowKernelSpec = {
  readonly label: string;
  readonly code: string;
  readonly entryPoint: string;
  readonly texCount: 1 | 2 | 3 | 4;
};

const KERNEL_SPECS: Readonly<Record<OpticalFlowKernelKind, WebGpuFlowKernelSpec>> = {
  feat: { label: "flow-feat", code: wgslFlowFeatureSource, entryPoint: "cs_flow_feat", texCount: 1 },
  pyrDown: { label: "flow-pyr-down", code: wgslFlowPyrDownSource, entryPoint: "cs_flow_pyr_down", texCount: 1 },
  coarse: { label: "flow-coarse", code: wgslFlowCoarseSearchSource, entryPoint: "cs_flow_coarse", texCount: 2 },
  median: { label: "flow-median", code: wgslFlowMedianSource, entryPoint: "cs_flow_median", texCount: 1 },
  refine: { label: "flow-refine", code: wgslFlowRefineSource, entryPoint: "cs_flow_refine", texCount: 3 },
  smooth: { label: "flow-smooth", code: wgslFlowSmoothSource, entryPoint: "cs_flow_smooth", texCount: 3 },
  cutMetric: { label: "flow-cut", code: wgslFlowCutMetricSource, entryPoint: "cs_flow_cut", texCount: 3 },
  cutCombine: { label: "flow-cut-combine", code: wgslCutCombineSource, entryPoint: "cs_cut_combine", texCount: 2 },
  velCombine: { label: "flow-vel-combine", code: wgslVelCombineSource, entryPoint: "cs_vel_combine", texCount: 4 },
  velTileMax: { label: "flow-vel-tile", code: wgslVelTileMaxSource, entryPoint: "cs_vel_tile_max", texCount: 1 },
  velNeighborMax: { label: "flow-vel-neigh", code: wgslVelNeighborMaxSource, entryPoint: "cs_vel_neighbor_max", texCount: 1 },
};

const KERNEL_KINDS = Object.keys(KERNEL_SPECS) as OpticalFlowKernelKind[];

type CompiledFlowComputeSet = {
  readonly bgls: Readonly<Record<1 | 2 | 3 | 4, GpuBindGroupLayout>>;
  readonly pipelines: Readonly<Record<OpticalFlowKernelKind, GpuComputePipeline>>;
};

export function createWebGpuOpticalFlowDriver(deps: {
  readonly device: GpuDevice;
  readonly linearSampler: GpuSampler;
  readonly isAlive: () => boolean;
  readonly assertAlive: (stage: string) => void;
  readonly reportError: (msg: string) => void;
  readonly ensureEncoder: () => GpuCommandEncoder;
  readonly writeUniformFloats: (f32: Float32Array) => GpuBufferBinding;
  readonly createComputePipeAsync: (desc: GpuComputePipelineDescriptor) => Promise<GpuComputePipeline>;
  readonly createValidatedShaderModule: (input: {
    readonly label: string;
    readonly code: string;
    readonly failurePrefix: string;
  }) => Promise<GpuShaderModule>;
  readonly createValidatedPipeline: <T>(input: {
    readonly failurePrefix: string;
    readonly create: () => Promise<T>;
  }) => Promise<T>;
  readonly precompileInterp: (formats: readonly OffscreenSurfaceFormat[]) => Promise<void>;
}): OpticalFlowDriver & { dispose(): void } {
  const {
    device,
    linearSampler,
    isAlive,
    assertAlive,
    reportError,
    ensureEncoder,
    writeUniformFloats,
    createComputePipeAsync,
    createValidatedShaderModule,
    createValidatedPipeline,
    precompileInterp,
  } = deps;

  let compiled: CompiledFlowComputeSet | null = null;
  let precompilePromise: Promise<void> | null = null;
  let activeComputePass: GpuComputePassEncoder | null = null;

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
    return device.createBindGroupLayout({ entries });
  }

  function createModuleCheckedSync(label: string, code: string): GpuShaderModule {
    const module = device.createShaderModule({ label, code });
    if (typeof module.getCompilationInfo === "function") {
      void module.getCompilationInfo().then((info) => {
        const errors = info?.messages?.filter(m => m.type === "error") ?? [];
        if (errors.length > 0) {
          const detail = errors
            .map(e => `${e.lineNum > 0 ? `L${e.lineNum}:${e.linePos} ` : ""}${e.message}`)
            .join("; ");
          reportError(`Built-in optical-flow shader '${label}' failed WGSL compilation: ${detail}`);
        }
      }, () => {});
    }
    return module;
  }

  async function precompile(formats: readonly OffscreenSurfaceFormat[] = [OFFSCREEN_FORMAT]): Promise<void> {
    if (!isAlive()) return;
    if (compiled === null) {
      if (precompilePromise === null) {
        precompilePromise = (async () => {
          assertAlive("optical-flow-precompile");
          const bgls: Record<1 | 2 | 3 | 4, GpuBindGroupLayout> = {
            1: createComputeBgl(1),
            2: createComputeBgl(2),
            3: createComputeBgl(3),
            4: createComputeBgl(4),
          };
          const modules = await Promise.all(
            KERNEL_KINDS.map(kind => {
              const spec = KERNEL_SPECS[kind];
              return createValidatedShaderModule({
                label: spec.label,
                code: spec.code,
                failurePrefix: `Built-in optical-flow shader '${spec.label}' WebGPU`,
              });
            }),
          );
          const builtPipes = await Promise.all(
            KERNEL_KINDS.map((kind, idx) => {
              const spec = KERNEL_SPECS[kind];
              const bgl = bgls[spec.texCount];
              return createValidatedPipeline({
                failurePrefix: `Built-in optical-flow compute pipeline '${spec.label}'`,
                create: () => createComputePipeAsync({
                  label: spec.label,
                  layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
                  compute: { module: modules[idx]!, entryPoint: spec.entryPoint },
                }),
              });
            }),
          );
          assertAlive("optical-flow-precompile-complete");
          const pipelines = {} as Record<OpticalFlowKernelKind, GpuComputePipeline>;
          for (let i = 0; i < KERNEL_KINDS.length; i++) {
            pipelines[KERNEL_KINDS[i]!] = builtPipes[i]!;
          }
          compiled = { bgls, pipelines };
        })();
        precompilePromise.catch(() => { precompilePromise = null; });
      }
      await precompilePromise;
    }
    await precompileInterp(formats);
  }

  function ensureCompiled(): CompiledFlowComputeSet {
    if (compiled !== null) return compiled;
    const bgls: Record<1 | 2 | 3 | 4, GpuBindGroupLayout> = {
      1: createComputeBgl(1),
      2: createComputeBgl(2),
      3: createComputeBgl(3),
      4: createComputeBgl(4),
    };
    const pipelines = {} as Record<OpticalFlowKernelKind, GpuComputePipeline>;
    for (const kind of KERNEL_KINDS) {
      const spec = KERNEL_SPECS[kind];
      const mod = createModuleCheckedSync(spec.label, spec.code);
      pipelines[kind] = device.createComputePipeline({
        label: spec.label,
        layout: device.createPipelineLayout({ bindGroupLayouts: [bgls[spec.texCount]] }),
        compute: { module: mod, entryPoint: spec.entryPoint },
      });
    }
    compiled = { bgls, pipelines };
    return compiled;
  }

  function beginBatch(label = "optical-flow"): void {
    flushBatch();
    const enc = ensureEncoder();
    activeComputePass = enc.beginComputePass({ label });
  }

  function flushBatch(): void {
    if (activeComputePass) {
      try { activeComputePass.end(); } catch {}
      activeComputePass = null;
    }
  }

  function dispatch(
    kernel: OpticalFlowKernelKind,
    dst: GpuTextureHandle,
    uniforms: Float32Array,
    inputs: readonly GpuTextureHandle[],
    extra?: { readonly workgroupsX?: number; readonly workgroupsY?: number; readonly tileSize?: number },
  ): void {
    const set = ensureCompiled();
    const spec = KERNEL_SPECS[kernel];
    const pipeline = set.pipelines[kernel];
    const bgl = set.bgls[spec.texCount];
    const dstTex = asWebGpuTex(dst);
    const uBinding = writeUniformFloats(uniforms);
    const entries: GpuBindGroupEntry[] = [
      { binding: 0, resource: uBinding },
      { binding: 1, resource: linearSampler },
      { binding: 2, resource: dstTex.renderView },
    ];
    for (let i = 0; i < inputs.length; i++) {
      entries.push({ binding: 3 + i, resource: asWebGpuTex(inputs[i]!).view });
    }
    const bg = device.createBindGroup({ layout: bgl, entries });
    const wgx = extra?.workgroupsX ?? Math.ceil(dst.width / 8);
    const wgy = extra?.workgroupsY ?? Math.ceil(dst.height / 8);

    if (activeComputePass) {
      activeComputePass.setPipeline(pipeline);
      activeComputePass.setBindGroup(0, bg);
      activeComputePass.dispatchWorkgroups(wgx, wgy, 1);
      return;
    }
    const enc = ensureEncoder();
    const cPass = enc.beginComputePass({ label: spec.label });
    cPass.setPipeline(pipeline);
    cPass.setBindGroup(0, bg);
    cPass.dispatchWorkgroups(wgx, wgy, 1);
    cPass.end();
  }

  function dispose(): void {
    flushBatch();
    compiled = null;
    precompilePromise = null;
  }

  return {
    precompile,
    beginBatch,
    flushBatch,
    dispatch,
    dispose,
  };
}
