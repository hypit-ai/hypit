import {
  wgslAlphaMixSource,
  wgslBlendSource,
  wgslBlit2dSource,
  wgslBorderSource,
  wgslColorSpaceConvertSource,
  wgslDetailBlurSource,
  wgslDetailSource,
  wgslDissolveSource,
  wgslGaussianBlurSource,
  wgslMipDownsampleSource,
  wgslPoly3dSource,
  wgslRgbTransferSource,
  wgslRgbaPackSource,
  wgslShadowCompositeSource,
  wgslVideoNorm2dSource,
} from "../../webgpu-shaders.js";
import type { FullPipelineName } from "./backend-contract.js";

/**
 * Single declarative registry of all built-in WGSL compositor pipelines.
 *
 * Both the native WebGPU backend and the WebGL 2 (`naga-wasm` + `@luma.gl/webgl`)
 * backend derive their built-in shaders and binding expectations from this table.
 * Adding a new built-in WGSL fragment pass here automatically enables it on both backends.
 */

export type BuiltinBindLayoutKind =
  | "u1Tex1Samp"
  | "u1Tex2Samp"
  | "u1Tex3Samp"
  | "pack"
  | "blend"
  | "rgbTransfer"
  | "mipDownsample";

export type BuiltinFullPipelineSpec = {
  readonly name: Exclude<FullPipelineName, "videoNormExt">;
  readonly wgsl: string;
  readonly vsEntry: "vs_full";
  readonly fsEntry: string;
  readonly layout: BuiltinBindLayoutKind;
  /** Number of texture bindings expected in `runFullPass(..., textures)` */
  readonly textureCount: number;
};

export const BUILTIN_FULL_PIPELINE_SPECS: readonly BuiltinFullPipelineSpec[] = [
  { name: "videoNorm2d", wgsl: wgslVideoNorm2dSource, vsEntry: "vs_full", fsEntry: "fs_video_norm", layout: "u1Tex1Samp", textureCount: 1 },
  { name: "rgbaPack", wgsl: wgslRgbaPackSource, vsEntry: "vs_full", fsEntry: "fs_pack", layout: "pack", textureCount: 1 },
  { name: "colorSpaceConvert", wgsl: wgslColorSpaceConvertSource, vsEntry: "vs_full", fsEntry: "fs_cs_convert", layout: "u1Tex1Samp", textureCount: 1 },
  { name: "blend", wgsl: wgslBlendSource, vsEntry: "vs_full", fsEntry: "fs_blend", layout: "blend", textureCount: 2 },
  { name: "alphaMix", wgsl: wgslAlphaMixSource, vsEntry: "vs_full", fsEntry: "fs_alpha_mix", layout: "u1Tex3Samp", textureCount: 3 },
  { name: "gaussianBlur", wgsl: wgslGaussianBlurSource, vsEntry: "vs_full", fsEntry: "fs_blur", layout: "u1Tex1Samp", textureCount: 1 },
  { name: "border", wgsl: wgslBorderSource, vsEntry: "vs_full", fsEntry: "fs_border", layout: "u1Tex1Samp", textureCount: 1 },
  { name: "shadowComp", wgsl: wgslShadowCompositeSource, vsEntry: "vs_full", fsEntry: "fs_shadow_comp", layout: "u1Tex2Samp", textureCount: 2 },
  { name: "dissolve", wgsl: wgslDissolveSource, vsEntry: "vs_full", fsEntry: "fs_dissolve", layout: "u1Tex2Samp", textureCount: 2 },
  { name: "rgbTransfer", wgsl: wgslRgbTransferSource, vsEntry: "vs_full", fsEntry: "fs_rgb_transfer", layout: "rgbTransfer", textureCount: 5 },
  { name: "detailBlur", wgsl: wgslDetailBlurSource, vsEntry: "vs_full", fsEntry: "fs_detail_blur", layout: "u1Tex1Samp", textureCount: 1 },
  { name: "detail", wgsl: wgslDetailSource, vsEntry: "vs_full", fsEntry: "fs_detail", layout: "u1Tex3Samp", textureCount: 3 },
  { name: "mipDownsample", wgsl: wgslMipDownsampleSource, vsEntry: "vs_full", fsEntry: "fs_mip_downsample", layout: "mipDownsample", textureCount: 1 },
] as const;

export const BUILTIN_FULL_PIPELINE_BY_NAME: Readonly<Record<BuiltinFullPipelineSpec["name"], BuiltinFullPipelineSpec>> =
  Object.fromEntries(BUILTIN_FULL_PIPELINE_SPECS.map((spec) => [spec.name, spec])) as Record<
    BuiltinFullPipelineSpec["name"],
    BuiltinFullPipelineSpec
  >;

export const BUILTIN_BLIT_2D_PIPELINE = {
  name: "blit2d",
  wgsl: wgslBlit2dSource,
  vsEntry: "vs_blit",
  fsEntry: "fs_blit",
} as const;

export const BUILTIN_POLY_3D_PIPELINE = {
  name: "poly3d",
  wgsl: wgslPoly3dSource,
  vsEntry: "vs_poly3d",
  fsEntry: "fs_poly3d",
} as const;
