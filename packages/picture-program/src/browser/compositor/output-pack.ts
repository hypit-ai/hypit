import { wgslRgbaPack16Source, wgslRgbaPackSource } from "../../builtin-shaders.js";
import type {
  BackendFragmentProgram,
  BackendTextureFormat,
  BackendTextureView,
  CompositorBackendDriver,
  PackedReadbackParams,
} from "./backend-contract.js";
import { packInternalPackUniforms } from "./quad-geometry.js";
import type { RenderTarget } from "./types.js";

/**
 * Single owner of fragment output packing (background composite, alpha mode, display transform, OETF
 * and dither) into a render target. Presentation and the WebGL 2 packed readback both draw through it;
 * WebGPU packed readback runs the same `finishPackedRgba` in a compute pass.
 *
 * `rgba32uint` targets hold two 16-bit RGBA pixels per texel, every other format one pixel per texel.
 */

export type OutputPackParams = Pick<
  PackedReadbackParams,
  "bgRgba" | "alphaMode" | "encodeSrgb" | "displayTransform" | "ditherStep"
>;

export type OutputPacker = {
  /** `width` and `height` are the target's texel dimensions. */
  pack(target: RenderTarget, width: number, height: number, srcView: BackendTextureView, params: OutputPackParams): void;
  dispose(): void;
};

export function createOutputPacker(
  gpu: Pick<CompositorBackendDriver, "compileFragmentProgram" | "runFragmentPass">,
): OutputPacker {
  const programs = new Map<BackendTextureFormat, BackendFragmentProgram>();
  const uniforms = new Float32Array(8);

  function getProgram(format: BackendTextureFormat): BackendFragmentProgram {
    let prog = programs.get(format);
    if (!prog) {
      const is16 = format === "rgba32uint";
      prog = gpu.compileFragmentProgram({
        label: `rgbaPack:${format}`,
        wgsl: is16 ? wgslRgbaPack16Source : wgslRgbaPackSource,
        vsEntry: "vs_full",
        fsEntry: is16 ? "fs_pack16" : "fs_pack",
        format,
        hasUniform0: true,
        textures: [{ binding: 1, sampleType: "unfilterable-float" }],
        blend: "none",
      });
      programs.set(format, prog);
    }
    return prog;
  }

  return {
    pack(target, width, height, srcView, params): void {
      packInternalPackUniforms(
        uniforms,
        params.bgRgba,
        params.alphaMode,
        params.encodeSrgb,
        params.displayTransform,
        params.ditherStep,
      );
      gpu.runFragmentPass({
        program: getProgram(target.format),
        target,
        width,
        height,
        uniforms0: uniforms,
        textures: [{ binding: 1, view: srcView }],
        // A float clear is an invalid operation on integer targets; the fullscreen draw writes every texel.
        ...(target.format === "rgba32uint" ? {} : { clear: [0, 0, 0, 0] as const }),
      });
    },
    dispose(): void {
      for (const prog of programs.values()) prog.destroy?.();
      programs.clear();
    },
  };
}
