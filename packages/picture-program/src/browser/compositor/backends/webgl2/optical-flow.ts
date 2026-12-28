import {
  wgslCutCombineFragmentSource,
  wgslFlowCoarseSearchFragmentSource,
  wgslFlowCutMetricFragmentSource,
  wgslFlowFeatureFragmentSource,
  wgslFlowMedianFragmentSource,
  wgslFlowPyrDownFragmentSource,
  wgslFlowRefineFragmentSource,
  wgslFlowSmoothFragmentSource,
  wgslVelCombineFragmentSource,
  wgslVelNeighborMaxFragmentSource,
  wgslVelTileMaxHFragmentSource,
  wgslVelTileMaxVFragmentSource,
} from "../../../../optical-flow-shaders.js";
import type {
  CreateGpuTextureDesc,
  GpuRenderTarget,
  GpuTextureHandle,
  OpticalFlowDriver,
  OpticalFlowKernelKind,
} from "../../gpu-driver.js";
import type { GpuTextureLedger } from "../../gpu-ledger.js";
import { FLOAT16_FORMAT, type OffscreenSurfaceFormat } from "../../types.js";
import type { WebGl2ProgramHandle, WebGl2TextureHandle } from "./types.js";

/**
 * WebGL 2 `OpticalFlowDriver`: executes the 12 shared `@fragment` WGSL kernels
 * (translated through `naga-wasm`) with separable 2-pass `velTileMaxH` + `velTileMaxV`
 * and 1x1 `flowCutMetric` reduction.
 *
 * All pyramid geometry, caching, pinCount, and TDR batch boundaries live in Layer 2 `optical-flow.ts`.
 */

type WebGl2FlowProgramName =
  | Exclude<OpticalFlowKernelKind, "velTileMax">
  | "velTileMaxH"
  | "velTileMaxV";

type WebGl2FlowKernelSpec = {
  readonly label: string;
  readonly wgsl: string;
  readonly fsEntry: string;
  readonly firstTextureBinding: number;
};

const FLOW_FRAGMENT_SPECS: Readonly<Record<WebGl2FlowProgramName, WebGl2FlowKernelSpec>> = {
  feat: {
    label: "flow-feat",
    wgsl: wgslFlowFeatureFragmentSource,
    fsEntry: "fs_flow_feat",
    firstTextureBinding: 2,
  },
  pyrDown: {
    label: "flow-pyr-down",
    wgsl: wgslFlowPyrDownFragmentSource,
    fsEntry: "fs_flow_pyr_down",
    firstTextureBinding: 2,
  },
  coarse: {
    label: "flow-coarse",
    wgsl: wgslFlowCoarseSearchFragmentSource,
    fsEntry: "fs_flow_coarse",
    firstTextureBinding: 2,
  },
  median: {
    label: "flow-median",
    wgsl: wgslFlowMedianFragmentSource,
    fsEntry: "fs_flow_median",
    firstTextureBinding: 0,
  },
  refine: {
    label: "flow-refine",
    wgsl: wgslFlowRefineFragmentSource,
    fsEntry: "fs_flow_refine",
    firstTextureBinding: 2,
  },
  smooth: {
    label: "flow-smooth",
    wgsl: wgslFlowSmoothFragmentSource,
    fsEntry: "fs_flow_smooth",
    firstTextureBinding: 2,
  },
  cutMetric: {
    label: "flow-cut",
    wgsl: wgslFlowCutMetricFragmentSource,
    fsEntry: "fs_flow_cut",
    firstTextureBinding: 2,
  },
  cutCombine: {
    label: "flow-cut-combine",
    wgsl: wgslCutCombineFragmentSource,
    fsEntry: "fs_cut_combine",
    firstTextureBinding: 1,
  },
  velCombine: {
    label: "flow-vel-combine",
    wgsl: wgslVelCombineFragmentSource,
    fsEntry: "fs_vel_combine",
    firstTextureBinding: 2,
  },
  velTileMaxH: {
    label: "flow-vel-tile-h",
    wgsl: wgslVelTileMaxHFragmentSource,
    fsEntry: "fs_vel_tile_max_h",
    firstTextureBinding: 1,
  },
  velTileMaxV: {
    label: "flow-vel-tile-v",
    wgsl: wgslVelTileMaxVFragmentSource,
    fsEntry: "fs_vel_tile_max_v",
    firstTextureBinding: 1,
  },
  velNeighborMax: {
    label: "flow-vel-neigh",
    wgsl: wgslVelNeighborMaxFragmentSource,
    fsEntry: "fs_vel_neighbor_max",
    firstTextureBinding: 1,
  },
};

const FLOW_PROGRAM_NAMES = Object.keys(FLOW_FRAGMENT_SPECS) as WebGl2FlowProgramName[];

export function createWebGl2OpticalFlowDriver(deps: {
  readonly gl: WebGL2RenderingContext;
  readonly textureLedger: GpuTextureLedger;
  readonly isAlive: () => boolean;
  readonly assertAlive: (stage: string) => void;
  readonly createTexture: (desc: CreateGpuTextureDesc) => WebGl2TextureHandle;
  readonly compileProgram: (label: string, wgsl: string, vsEntry: string, fsEntry: string) => WebGl2ProgramHandle;
  readonly runFullscreenProgram: (
    program: WebGl2ProgramHandle,
    target: GpuRenderTarget,
    uniformBytes: Uint8Array | Float32Array | null,
    textures: readonly GpuTextureHandle[],
    firstTextureBinding: number,
  ) => void;
  readonly ensureInterpCompiled: () => void;
}): OpticalFlowDriver & { dispose(): void } {
  const {
    gl,
    textureLedger,
    isAlive,
    assertAlive,
    createTexture,
    compileProgram,
    runFullscreenProgram,
    ensureInterpCompiled,
  } = deps;

  const programs = new Map<WebGl2FlowProgramName, WebGl2ProgramHandle>();
  let velTileMaxHScratch: WebGl2TextureHandle | null = null;
  let inBatch = false;

  function getProgram(name: WebGl2FlowProgramName): WebGl2ProgramHandle {
    let prog = programs.get(name);
    if (!prog) {
      const spec = FLOW_FRAGMENT_SPECS[name];
      prog = compileProgram(spec.label, spec.wgsl, "vs_full", spec.fsEntry);
      programs.set(name, prog);
    }
    return prog;
  }

  function ensureTileMaxHScratch(width: number, height: number): WebGl2TextureHandle {
    if (velTileMaxHScratch && !velTileMaxHScratch.destroyed && velTileMaxHScratch.width === width && velTileMaxHScratch.height === height) {
      velTileMaxHScratch.ledger.touch();
      textureLedger.pinForFrame(velTileMaxHScratch.ledger);
      return velTileMaxHScratch;
    }
    if (velTileMaxHScratch) {
      const old = velTileMaxHScratch;
      velTileMaxHScratch = null;
      old.destroy(true);
    }
    const created = createTexture({
      width,
      height,
      format: FLOAT16_FORMAT,
      renderTarget: true,
      copySrc: false,
      evict: () => {
        if (velTileMaxHScratch === created) {
          velTileMaxHScratch = null;
          created.destroy(true);
        }
      },
    });
    textureLedger.pinForFrame(created.ledger);
    velTileMaxHScratch = created;
    return created;
  }

  function texTarget(tex: GpuTextureHandle): GpuRenderTarget {
    return {
      kind: "texture",
      tex,
      format: tex.format,
      width: tex.width,
      height: tex.height,
      isScreen: false,
    };
  }

  async function precompile(_formats?: readonly OffscreenSurfaceFormat[]): Promise<void> {
    if (!isAlive()) return;
    assertAlive("optical-flow-precompile");
    for (const name of FLOW_PROGRAM_NAMES) {
      getProgram(name);
    }
    ensureInterpCompiled();
  }

  function beginBatch(_label?: string): void {
    inBatch = true;
  }

  function flushBatch(): void {
    if (inBatch) {
      inBatch = false;
      if (isAlive()) gl.flush();
    }
  }

  function dispatch(
    kernel: OpticalFlowKernelKind,
    dst: GpuTextureHandle,
    uniforms: Float32Array,
    inputs: readonly GpuTextureHandle[],
  ): void {
    if (kernel === "velTileMax") {
      const src = inputs[0]!;
      const scratch = ensureTileMaxHScratch(dst.width, src.height);
      const progH = getProgram("velTileMaxH");
      runFullscreenProgram(
        progH,
        texTarget(scratch),
        uniforms,
        [src],
        FLOW_FRAGMENT_SPECS.velTileMaxH.firstTextureBinding,
      );
      const progV = getProgram("velTileMaxV");
      runFullscreenProgram(
        progV,
        texTarget(dst),
        uniforms,
        [scratch],
        FLOW_FRAGMENT_SPECS.velTileMaxV.firstTextureBinding,
      );
      return;
    }

    const spec = FLOW_FRAGMENT_SPECS[kernel];
    const prog = getProgram(kernel);
    runFullscreenProgram(
      prog,
      texTarget(dst),
      kernel === "median" ? null : uniforms,
      inputs,
      spec.firstTextureBinding,
    );
  }

  function dispose(): void {
    inBatch = false;
    if (velTileMaxHScratch) {
      velTileMaxHScratch.destroy(true);
      velTileMaxHScratch = null;
    }
    for (const prog of programs.values()) prog.destroy();
    programs.clear();
  }

  return {
    precompile,
    beginBatch,
    flushBatch,
    dispatch,
    dispose,
  };
}
