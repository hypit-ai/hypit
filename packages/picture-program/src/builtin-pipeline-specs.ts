import { wgslOpticalFlowInterpSource } from "./optical-flow-shaders.js";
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
  wgslImageNorm16Source,
  wgslMipDownsampleSource,
  wgslPoly3dDepthSource,
  wgslPoly3dSource,
  wgslRgbTransferSource,
  wgslRgbaPack16Source,
  wgslRgbaPackSource,
  wgslShadowCompositeSource,
  wgslVideoNorm2dSource,
  wgslVideoNormYuvSource,
} from "./webgpu-shaders.js";

/**
 * Single declarative registry of all backend-shared built-in WGSL fragment pipelines.
 *
 * Both the native WebGPU driver (`backends/webgpu`) and the lazy WebGL 2 driver
 * (`backends/webgl2`) derive their bind-group layouts / GLSL programs and texture slot
 * expectations directly from this table.
 */

export type BuiltinTexSlotKind = "float-2d" | "unfilterable-2d" | "uint-2d" | "float-3d";

export type BuiltinFullPipelineName =
  | "videoNorm2d"
  | "videoNormYuv"
  | "imageNorm16"
  | "rgbaPack"
  | "rgbaPack16"
  | "colorSpaceConvert"
  | "blend"
  | "alphaMix"
  | "gaussianBlur"
  | "border"
  | "shadowComp"
  | "dissolve"
  | "rgbTransfer"
  | "detailBlur"
  | "detail"
  | "mipDownsample"
  | "opticalFlowInterp";

export type BuiltinFullPipelineSpec = {
  readonly name: BuiltinFullPipelineName;
  readonly wgsl: string;
  readonly vsEntry: "vs_full";
  readonly fsEntry: string;
  readonly hasUniform: boolean;
  readonly hasSampler: boolean;
  readonly textures: readonly BuiltinTexSlotKind[];
  /** WGSL `@group(0) @binding(...)` index of the first texture binding. */
  readonly firstTextureBinding: number;
  /** Whether to eagerly precompile the `rgba8unorm` variant during backend startup. */
  readonly precompileOnStartup: boolean;
};

export const BUILTIN_FULL_PIPELINE_SPECS: readonly BuiltinFullPipelineSpec[] = [
  {
    name: "videoNorm2d",
    wgsl: wgslVideoNorm2dSource,
    vsEntry: "vs_full",
    fsEntry: "fs_video_norm",
    hasUniform: true,
    hasSampler: true,
    textures: ["float-2d"],
    firstTextureBinding: 2,
    precompileOnStartup: true,
  },
  {
    name: "videoNormYuv",
    wgsl: wgslVideoNormYuvSource,
    vsEntry: "vs_full",
    fsEntry: "fs_video_norm_yuv",
    hasUniform: true,
    hasSampler: false,
    textures: ["uint-2d", "uint-2d", "uint-2d"],
    firstTextureBinding: 1,
    precompileOnStartup: true,
  },
  {
    name: "imageNorm16",
    wgsl: wgslImageNorm16Source,
    vsEntry: "vs_full",
    fsEntry: "fs_image_norm16",
    hasUniform: true,
    hasSampler: false,
    textures: ["uint-2d"],
    firstTextureBinding: 1,
    precompileOnStartup: true,
  },
  {
    name: "rgbaPack",
    wgsl: wgslRgbaPackSource,
    vsEntry: "vs_full",
    fsEntry: "fs_pack",
    hasUniform: true,
    hasSampler: false,
    textures: ["unfilterable-2d"],
    firstTextureBinding: 1,
    precompileOnStartup: true,
  },
  {
    name: "rgbaPack16",
    wgsl: wgslRgbaPack16Source,
    vsEntry: "vs_full",
    fsEntry: "fs_pack16",
    hasUniform: true,
    hasSampler: false,
    textures: ["unfilterable-2d"],
    firstTextureBinding: 1,
    precompileOnStartup: false,
  },
  {
    name: "colorSpaceConvert",
    wgsl: wgslColorSpaceConvertSource,
    vsEntry: "vs_full",
    fsEntry: "fs_cs_convert",
    hasUniform: true,
    hasSampler: true,
    textures: ["float-2d"],
    firstTextureBinding: 2,
    precompileOnStartup: true,
  },
  {
    name: "blend",
    wgsl: wgslBlendSource,
    vsEntry: "vs_full",
    fsEntry: "fs_blend",
    hasUniform: true,
    hasSampler: false,
    textures: ["unfilterable-2d", "unfilterable-2d"],
    firstTextureBinding: 1,
    precompileOnStartup: true,
  },
  {
    name: "alphaMix",
    wgsl: wgslAlphaMixSource,
    vsEntry: "vs_full",
    fsEntry: "fs_alpha_mix",
    hasUniform: true,
    hasSampler: true,
    textures: ["float-2d", "float-2d", "float-2d"],
    firstTextureBinding: 2,
    precompileOnStartup: true,
  },
  {
    name: "gaussianBlur",
    wgsl: wgslGaussianBlurSource,
    vsEntry: "vs_full",
    fsEntry: "fs_blur",
    hasUniform: true,
    hasSampler: true,
    textures: ["float-2d"],
    firstTextureBinding: 2,
    precompileOnStartup: true,
  },
  {
    name: "border",
    wgsl: wgslBorderSource,
    vsEntry: "vs_full",
    fsEntry: "fs_border",
    hasUniform: true,
    hasSampler: true,
    textures: ["float-2d"],
    firstTextureBinding: 2,
    precompileOnStartup: true,
  },
  {
    name: "shadowComp",
    wgsl: wgslShadowCompositeSource,
    vsEntry: "vs_full",
    fsEntry: "fs_shadow_comp",
    hasUniform: true,
    hasSampler: true,
    textures: ["float-2d", "float-2d"],
    firstTextureBinding: 2,
    precompileOnStartup: true,
  },
  {
    name: "dissolve",
    wgsl: wgslDissolveSource,
    vsEntry: "vs_full",
    fsEntry: "fs_dissolve",
    hasUniform: true,
    hasSampler: true,
    textures: ["float-2d", "float-2d"],
    firstTextureBinding: 2,
    precompileOnStartup: true,
  },
  {
    name: "rgbTransfer",
    wgsl: wgslRgbTransferSource,
    vsEntry: "vs_full",
    fsEntry: "fs_rgb_transfer",
    hasUniform: true,
    hasSampler: true,
    textures: ["unfilterable-2d", "float-3d", "unfilterable-2d", "unfilterable-2d", "unfilterable-2d"],
    firstTextureBinding: 2,
    precompileOnStartup: true,
  },
  {
    name: "detailBlur",
    wgsl: wgslDetailBlurSource,
    vsEntry: "vs_full",
    fsEntry: "fs_detail_blur",
    hasUniform: true,
    hasSampler: true,
    textures: ["float-2d"],
    firstTextureBinding: 2,
    precompileOnStartup: true,
  },
  {
    name: "detail",
    wgsl: wgslDetailSource,
    vsEntry: "vs_full",
    fsEntry: "fs_detail",
    hasUniform: true,
    hasSampler: true,
    textures: ["float-2d", "float-2d", "float-2d"],
    firstTextureBinding: 2,
    precompileOnStartup: true,
  },
  {
    name: "mipDownsample",
    wgsl: wgslMipDownsampleSource,
    vsEntry: "vs_full",
    fsEntry: "fs_mip_downsample",
    hasUniform: false,
    hasSampler: true,
    textures: ["float-2d"],
    firstTextureBinding: 1,
    precompileOnStartup: true,
  },
  {
    name: "opticalFlowInterp",
    wgsl: wgslOpticalFlowInterpSource,
    vsEntry: "vs_full",
    fsEntry: "fs_flow_interp",
    hasUniform: true,
    hasSampler: true,
    textures: ["float-2d", "float-2d", "float-2d", "float-2d"],
    firstTextureBinding: 2,
    precompileOnStartup: false,
  },
] as const;

export const BUILTIN_FULL_PIPELINE_BY_NAME: Readonly<Record<BuiltinFullPipelineName, BuiltinFullPipelineSpec>> =
  Object.fromEntries(BUILTIN_FULL_PIPELINE_SPECS.map(spec => [spec.name, spec])) as Record<
    BuiltinFullPipelineName,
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

export const BUILTIN_POLY_3D_DEPTH_PIPELINE = {
  name: "poly3dDepth",
  wgsl: wgslPoly3dDepthSource,
  vsEntry: "vs_poly3d_depth",
  fsEntry: "fs_poly3d_depth",
} as const;
