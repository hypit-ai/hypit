import type { PictureRect } from "../../picture-space.js";
import { mat4Identity } from "../../space-math.js";
import {
  wgslAlphaMixSource,
  wgslBlendSource,
  wgslBorderSource,
  wgslColorSpaceConvertSource,
  wgslDetailBlurSource,
  wgslDetailSource,
  wgslDissolveSource,
  wgslGaussianBlurSource,
  wgslImageNorm16Source,
  wgslRgbTransferSource,
  wgslShadowCompositeSource,
  wgslVideoNorm2dSource,
  wgslVideoNormExternalSource,
  wgslVideoNormYuvSource,
} from "../../builtin-shaders.js";
import { createCorrectionTextures, prepareCorrection } from "../rgb-correction.js";
import {
  packLutRgba16f,
  surfTarget,
  surfView,
  type BackendFragmentProgram,
  type BackendTexture,
  type BackendTextureView,
  type CompositorBackend,
  type DecodedImage16,
  type FragmentProgramSpec,
  type FragmentTextureBindingValue,
  type PictureCstPlan,
  type VideoColorRemap,
} from "./backend-contract.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  type CompositorHostDeps,
  type CompositorSurface,
  type LutTableEntry,
  type OffscreenSurfaceFormat,
  type PlanarYuvFrame,
  type RenderTarget,
  type RgbTransferOverride,
} from "./types.js";

/**
 * Single authoritative Layer 2 owner of declarative built-in `@fragment` shader passes,
 * 3D LUT + OKLab correction texture caches, and RGB grading / detail pipelines.
 *
 * Backend-agnostic: calls ONLY `CompositorBackend` hardware primitives.
 */

type BuiltinPassKind =
  | "videoNorm"
  | "videoNormYuv"
  | "imageNorm16"
  | "colorSpaceConvert"
  | "blend"
  | "alphaMix"
  | "gaussianBlur"
  | "border"
  | "shadowComp"
  | "dissolve"
  | "rgbTransfer"
  | "detailBlur"
  | "detail";

export type BuiltinPasses = {
  runColorSpaceConvert(
    srcSurf: CompositorSurface,
    direction: "srgb-to-linear" | "linear-to-srgb",
    targetFormat?: OffscreenSurfaceFormat,
  ): CompositorSurface;
  runGaussianBlur(
    outSurf: CompositorSurface,
    srcView: BackendTextureView,
    dirX: number,
    dirY: number,
    regionW: number,
    regionH: number,
    radius: number,
    density: number,
    opacity: number,
    mode: number,
  ): void;
  runBorder(
    outSurf: CompositorSurface,
    inpView: BackendTextureView,
    uniforms16: Float32Array,
  ): void;
  runShadowComp(
    outSurf: CompositorSurface,
    inpView: BackendTextureView,
    blurView: BackendTextureView,
    uniforms12: Float32Array,
  ): void;
  runDissolve(
    outSurf: CompositorSurface,
    outView: BackendTextureView,
    inView: BackendTextureView,
    progress: number,
  ): void;
  runAlphaMix(
    outSurf: CompositorSurface,
    contentView: BackendTextureView,
    effectView: BackendTextureView,
    matteView: BackendTextureView,
    uniforms4: Float32Array,
  ): void;
  runBlend(
    target: RenderTarget,
    width: number,
    height: number,
    backdropView: BackendTextureView,
    srcView: BackendTextureView,
    modeCode: number,
    opacity: number,
    isFloat16: boolean,
    isLinear: boolean,
  ): void;
  runVideoNorm(
    outSurf: { readonly target: RenderTarget; readonly width: number; readonly height: number; readonly format?: OffscreenSurfaceFormat },
    src: { readonly view: BackendTextureView } | { readonly externalVideo: VideoFrame },
    rotDeg: number,
    colorRemap: VideoColorRemap | null,
    cst: PictureCstPlan | null,
    forceOpaque: boolean,
    undoBt709Apple: boolean,
    outputLinear?: boolean,
    packedAlphaMode?: 0 | 1 | 2,
    halfPixelV?: number,
    deferFlush?: boolean,
  ): void;
  runVideoNormYuv(
    outSurf: { readonly target: RenderTarget; readonly width: number; readonly height: number; readonly format?: OffscreenSurfaceFormat },
    yuv: PlanarYuvFrame,
    rotDeg: number,
    colorMatrix: "bt601" | "bt709" | "bt2020nc",
    fullRange: boolean,
    cst: PictureCstPlan | null,
    forceOpaque: boolean,
    outputLinear?: boolean,
    packedAlphaMode?: 0 | 1 | 2,
    halfPixelV?: number,
    deferFlush?: boolean,
  ): void;
  runImageNorm16(
    outSurf: { readonly target: RenderTarget; readonly width: number; readonly height: number; readonly format?: OffscreenSurfaceFormat },
    image16: DecodedImage16,
    cst: PictureCstPlan | null,
    forceOpaque: boolean,
    outputLinear?: boolean,
    premultiplied?: boolean,
  ): void;
  runRgbTransfer(
    inputSurf: CompositorSurface,
    transferIndex: number,
    frame: number,
    reference: PictureRect,
    override: RgbTransferOverride | null,
    outputFormat?: OffscreenSurfaceFormat,
    isLinearSpace?: boolean,
    inputLinearSpace?: boolean,
  ): CompositorSurface;
  clearTables(): void;
  dispose(): void;
};

function makeBuiltinProgramSpec(kind: BuiltinPassKind, format: OffscreenSurfaceFormat): FragmentProgramSpec {
  switch (kind) {
    case "videoNorm":
      return {
        label: `videoNorm:${format}`,
        wgsl: wgslVideoNorm2dSource,
        externalWgsl: wgslVideoNormExternalSource,
        externalTextureBinding: 2,
        vsEntry: "vs_full",
        fsEntry: "fs_video_norm",
        format,
        hasUniform0: true,
        samplers: [{ binding: 1, spec: "linear" }],
        textures: [{ binding: 2, sampleType: "float", dimension: "2d" }],
        blend: "none",
      };
    case "videoNormYuv":
      return {
        label: `videoNormYuv:${format}`,
        wgsl: wgslVideoNormYuvSource,
        vsEntry: "vs_full",
        fsEntry: "fs_video_norm_yuv",
        format,
        hasUniform0: true,
        textures: [
          { binding: 1, sampleType: "uint", dimension: "2d" },
          { binding: 2, sampleType: "uint", dimension: "2d" },
          { binding: 3, sampleType: "uint", dimension: "2d" },
        ],
        blend: "none",
      };
    case "imageNorm16":
      return {
        label: `imageNorm16:${format}`,
        wgsl: wgslImageNorm16Source,
        vsEntry: "vs_full",
        fsEntry: "fs_image_norm16",
        format,
        hasUniform0: true,
        textures: [{ binding: 1, sampleType: "uint", dimension: "2d" }],
        blend: "none",
      };
    case "colorSpaceConvert":
      return {
        label: `colorSpaceConvert:${format}`,
        wgsl: wgslColorSpaceConvertSource,
        vsEntry: "vs_full",
        fsEntry: "fs_cs_convert",
        format,
        hasUniform0: true,
        samplers: [{ binding: 1, spec: "linear" }],
        textures: [{ binding: 2, sampleType: "float", dimension: "2d" }],
        blend: "none",
      };
    case "blend":
      return {
        label: `blend:${format}`,
        wgsl: wgslBlendSource,
        vsEntry: "vs_full",
        fsEntry: "fs_blend",
        format,
        hasUniform0: true,
        textures: [
          { binding: 1, sampleType: "float", dimension: "2d" },
          { binding: 2, sampleType: "float", dimension: "2d" },
        ],
        blend: "none",
      };
    case "alphaMix":
      return {
        label: `alphaMix:${format}`,
        wgsl: wgslAlphaMixSource,
        vsEntry: "vs_full",
        fsEntry: "fs_alpha_mix",
        format,
        hasUniform0: true,
        samplers: [{ binding: 1, spec: "linear" }],
        textures: [
          { binding: 2, sampleType: "float", dimension: "2d" },
          { binding: 3, sampleType: "float", dimension: "2d" },
          { binding: 4, sampleType: "float", dimension: "2d" },
        ],
        blend: "none",
      };
    case "gaussianBlur":
      return {
        label: `gaussianBlur:${format}`,
        wgsl: wgslGaussianBlurSource,
        vsEntry: "vs_full",
        fsEntry: "fs_blur",
        format,
        hasUniform0: true,
        samplers: [{ binding: 1, spec: "linear" }],
        textures: [{ binding: 2, sampleType: "float", dimension: "2d" }],
        blend: "none",
      };
    case "border":
      return {
        label: `border:${format}`,
        wgsl: wgslBorderSource,
        vsEntry: "vs_full",
        fsEntry: "fs_border",
        format,
        hasUniform0: true,
        samplers: [{ binding: 1, spec: "linear" }],
        textures: [{ binding: 2, sampleType: "float", dimension: "2d" }],
        blend: "none",
      };
    case "shadowComp":
      return {
        label: `shadowComp:${format}`,
        wgsl: wgslShadowCompositeSource,
        vsEntry: "vs_full",
        fsEntry: "fs_shadow_comp",
        format,
        hasUniform0: true,
        samplers: [{ binding: 1, spec: "linear" }],
        textures: [
          { binding: 2, sampleType: "float", dimension: "2d" },
          { binding: 3, sampleType: "float", dimension: "2d" },
        ],
        blend: "none",
      };
    case "dissolve":
      return {
        label: `dissolve:${format}`,
        wgsl: wgslDissolveSource,
        vsEntry: "vs_full",
        fsEntry: "fs_dissolve",
        format,
        hasUniform0: true,
        samplers: [{ binding: 1, spec: "linear" }],
        textures: [
          { binding: 2, sampleType: "float", dimension: "2d" },
          { binding: 3, sampleType: "float", dimension: "2d" },
        ],
        blend: "none",
      };
    case "rgbTransfer":
      return {
        label: `rgbTransfer:${format}`,
        wgsl: wgslRgbTransferSource,
        vsEntry: "vs_full",
        fsEntry: "fs_rgb_transfer",
        format,
        hasUniform0: true,
        samplers: [{ binding: 1, spec: "linear" }],
        textures: [
          { binding: 2, sampleType: "float", dimension: "2d" },
          { binding: 3, sampleType: "float", dimension: "3d" },
          { binding: 4, sampleType: "unfilterable-float", dimension: "2d" },
          { binding: 5, sampleType: "unfilterable-float", dimension: "2d" },
          { binding: 6, sampleType: "unfilterable-float", dimension: "2d" },
        ],
        blend: "none",
      };
    case "detailBlur":
      return {
        label: `detailBlur:${format}`,
        wgsl: wgslDetailBlurSource,
        vsEntry: "vs_full",
        fsEntry: "fs_detail_blur",
        format,
        hasUniform0: true,
        samplers: [{ binding: 1, spec: "linear" }],
        textures: [{ binding: 2, sampleType: "float", dimension: "2d" }],
        blend: "none",
      };
    case "detail":
      return {
        label: `detail:${format}`,
        wgsl: wgslDetailSource,
        vsEntry: "vs_full",
        fsEntry: "fs_detail",
        format,
        hasUniform0: true,
        samplers: [{ binding: 1, spec: "linear" }],
        textures: [
          { binding: 2, sampleType: "float", dimension: "2d" },
          { binding: 3, sampleType: "float", dimension: "2d" },
          { binding: 4, sampleType: "float", dimension: "2d" },
        ],
        blend: "none",
      };
  }
}

export function createBuiltinPasses(
  gpu: CompositorBackend,
  host: CompositorHostDeps,
): BuiltinPasses {
  const builtinProgCache = new Map<string, BackendFragmentProgram>();
  const resolveCorrection = createCorrectionTextures(gpu);

  const csConvertU = new Float32Array(4);
  const blurU = new Float32Array(8);
  const dissolveU = new Float32Array(4);
  const blendU = new Float32Array(4);
  const videoNormU = new Float32Array(36);
  const videoNormYuvU = new Float32Array(48);
  const detailBlurU = new Float32Array(4);
  const rgbTransferBuf = new ArrayBuffer(160);
  const rgbTransferF32 = new Float32Array(rgbTransferBuf);
  const rgbTransferI32 = new Int32Array(rgbTransferBuf);
  const rgbTransferU32 = new Uint32Array(rgbTransferBuf);
  const detailBuf = new ArrayBuffer(64);
  const detailF32 = new Float32Array(detailBuf);
  const detailU32 = new Uint32Array(detailBuf);

  function getBuiltinProgram(kind: BuiltinPassKind, fmt: OffscreenSurfaceFormat = OFFSCREEN_FORMAT): BackendFragmentProgram {
    const cacheFmt = gpu.formatSpecificPrograms ? fmt : "any";
    const key = `${kind}:${cacheFmt}`;
    let prog = builtinProgCache.get(key);
    if (!prog) {
      prog = gpu.compileFragmentProgram(makeBuiltinProgramSpec(kind, fmt));
      builtinProgCache.set(key, prog);
    }
    return prog;
  }

  const lutTexCache = new Map<LutTableEntry, BackendTexture>();
  function deleteLutTexture(table: LutTableEntry): void {
    const entry = lutTexCache.get(table);
    if (!entry) return;
    lutTexCache.delete(table);
    entry.destroy();
  }

  function runColorSpaceConvert(
    srcSurf: CompositorSurface,
    direction: "srgb-to-linear" | "linear-to-srgb",
    targetFormat?: OffscreenSurfaceFormat,
  ): CompositorSurface {
    const outFmt: OffscreenSurfaceFormat = targetFormat || (direction === "srgb-to-linear" ? FLOAT16_FORMAT : OFFSCREEN_FORMAT);
    const out = gpu.acquireSurface(srcSurf.width, srcSurf.height, srcSurf.region, outFmt);
    csConvertU[0] = direction === "linear-to-srgb" ? 1 : 0;
    csConvertU[1] = 0;
    csConvertU[2] = 0;
    csConvertU[3] = 0;
    gpu.flushPendingClear(surfView(srcSurf));
    gpu.runFragmentPass({
      program: getBuiltinProgram("colorSpaceConvert", outFmt),
      target: surfTarget(out),
      width: out.width,
      height: out.height,
      uniforms0: csConvertU,
      textures: [{ binding: 2, view: surfView(srcSurf)! }],
      clear: [0, 0, 0, 0],
    });
    out.contentToken = `${srcSurf.contentToken}|csc:${direction}:${outFmt}`;
    return out;
  }

  function runGaussianBlur(
    outSurf: CompositorSurface,
    srcView: BackendTextureView,
    dirX: number,
    dirY: number,
    regionW: number,
    regionH: number,
    radius: number,
    density: number,
    opacity: number,
    mode: number,
  ): void {
    blurU[0] = dirX;
    blurU[1] = dirY;
    blurU[2] = regionW;
    blurU[3] = regionH;
    blurU[4] = radius;
    blurU[5] = density;
    blurU[6] = opacity;
    blurU[7] = mode;
    gpu.flushPendingClear(srcView);
    gpu.runFragmentPass({
      program: getBuiltinProgram("gaussianBlur", outSurf.format ?? OFFSCREEN_FORMAT),
      target: surfTarget(outSurf),
      width: outSurf.width,
      height: outSurf.height,
      uniforms0: blurU,
      textures: [{ binding: 2, view: srcView }],
      clear: [0, 0, 0, 0],
    });
  }

  function runBorder(outSurf: CompositorSurface, inpView: BackendTextureView, uniforms16: Float32Array): void {
    gpu.flushPendingClear(inpView);
    gpu.runFragmentPass({
      program: getBuiltinProgram("border", outSurf.format ?? OFFSCREEN_FORMAT),
      target: surfTarget(outSurf),
      width: outSurf.width,
      height: outSurf.height,
      uniforms0: uniforms16,
      textures: [{ binding: 2, view: inpView }],
      clear: [0, 0, 0, 0],
    });
  }

  function runShadowComp(
    outSurf: CompositorSurface,
    inpView: BackendTextureView,
    blurView: BackendTextureView,
    uniforms12: Float32Array,
  ): void {
    gpu.flushPendingClear(inpView);
    gpu.flushPendingClear(blurView);
    gpu.runFragmentPass({
      program: getBuiltinProgram("shadowComp", outSurf.format ?? OFFSCREEN_FORMAT),
      target: surfTarget(outSurf),
      width: outSurf.width,
      height: outSurf.height,
      uniforms0: uniforms12,
      textures: [
        { binding: 2, view: inpView },
        { binding: 3, view: blurView },
      ],
      clear: [0, 0, 0, 0],
    });
  }

  function runDissolve(
    outSurf: CompositorSurface,
    outView: BackendTextureView,
    inView: BackendTextureView,
    progress: number,
  ): void {
    dissolveU[0] = progress; dissolveU[1] = 0; dissolveU[2] = 0; dissolveU[3] = 0;
    gpu.flushPendingClear(outView);
    gpu.flushPendingClear(inView);
    gpu.runFragmentPass({
      program: getBuiltinProgram("dissolve", outSurf.format ?? OFFSCREEN_FORMAT),
      target: surfTarget(outSurf),
      width: outSurf.width,
      height: outSurf.height,
      uniforms0: dissolveU,
      textures: [
        { binding: 2, view: outView },
        { binding: 3, view: inView },
      ],
      clear: [0, 0, 0, 0],
    });
  }

  function runAlphaMix(
    outSurf: CompositorSurface,
    contentView: BackendTextureView,
    effectView: BackendTextureView,
    matteView: BackendTextureView,
    uniforms4: Float32Array,
  ): void {
    gpu.flushPendingClear(contentView);
    gpu.flushPendingClear(effectView);
    gpu.flushPendingClear(matteView);
    gpu.runFragmentPass({
      program: getBuiltinProgram("alphaMix", outSurf.format ?? OFFSCREEN_FORMAT),
      target: surfTarget(outSurf),
      width: outSurf.width,
      height: outSurf.height,
      uniforms0: uniforms4,
      textures: [
        { binding: 2, view: contentView },
        { binding: 3, view: effectView },
        { binding: 4, view: matteView },
      ],
      clear: [0, 0, 0, 0],
    });
  }

  function runBlend(
    target: RenderTarget,
    width: number,
    height: number,
    backdropView: BackendTextureView,
    srcView: BackendTextureView,
    modeCode: number,
    opacity: number,
    isFloat16: boolean,
    isLinear: boolean,
  ): void {
    blendU[0] = modeCode;
    blendU[1] = opacity;
    blendU[2] = isFloat16 ? 1 : 0;
    blendU[3] = isLinear ? 1 : 0;
    const fmt: OffscreenSurfaceFormat = target.format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    gpu.runFragmentPass({
      program: getBuiltinProgram("blend", fmt),
      target,
      width,
      height,
      uniforms0: blendU,
      textures: [
        { binding: 1, view: backdropView },
        { binding: 2, view: srcView },
      ],
      clear: [0, 0, 0, 0],
    });
  }

  function runVideoNorm(
    outSurf: { readonly target: RenderTarget; readonly width: number; readonly height: number; readonly format?: OffscreenSurfaceFormat },
    src: { readonly view: BackendTextureView } | { readonly externalVideo: VideoFrame },
    rotDeg: number,
    colorRemap: VideoColorRemap | null,
    cst: PictureCstPlan | null,
    forceOpaque: boolean,
    undoBt709Apple: boolean,
    outputLinear = false,
    packedAlphaMode: 0 | 1 | 2 = 0,
    halfPixelV = 0,
    deferFlush = false,
  ): void {
    if (colorRemap) {
      const m = colorRemap.matrix;
      videoNormU[0] = m[0]!; videoNormU[1] = m[1]!; videoNormU[2] = m[2]!; videoNormU[3] = 0;
      videoNormU[4] = m[3]!; videoNormU[5] = m[4]!; videoNormU[6] = m[5]!; videoNormU[7] = 0;
      videoNormU[8] = m[6]!; videoNormU[9] = m[7]!; videoNormU[10] = m[8]!; videoNormU[11] = 0;
      videoNormU[12] = colorRemap.offset[0]!; videoNormU[13] = colorRemap.offset[1]!; videoNormU[14] = colorRemap.offset[2]!; videoNormU[15] = 1;
    } else {
      videoNormU[0] = 1; videoNormU[1] = 0; videoNormU[2] = 0; videoNormU[3] = 0;
      videoNormU[4] = 0; videoNormU[5] = 1; videoNormU[6] = 0; videoNormU[7] = 0;
      videoNormU[8] = 0; videoNormU[9] = 0; videoNormU[10] = 1; videoNormU[11] = 0;
      videoNormU[12] = 0; videoNormU[13] = 0; videoNormU[14] = 0; videoNormU[15] = 0;
    }
    if (cst) {
      const m = cst.gamutMatrix;
      videoNormU[16] = m[0]!; videoNormU[17] = m[1]!; videoNormU[18] = m[2]!; videoNormU[19] = 0;
      videoNormU[20] = m[3]!; videoNormU[21] = m[4]!; videoNormU[22] = m[5]!; videoNormU[23] = 0;
      videoNormU[24] = m[6]!; videoNormU[25] = m[7]!; videoNormU[26] = m[8]!; videoNormU[27] = 0;
      videoNormU[28] = rotDeg || 0;
      videoNormU[29] = 1;
      videoNormU[30] = cst.transferId;
      videoNormU[31] = forceOpaque ? 1 : 0;
    } else {
      videoNormU[16] = 1; videoNormU[17] = 0; videoNormU[18] = 0; videoNormU[19] = 0;
      videoNormU[20] = 0; videoNormU[21] = 1; videoNormU[22] = 0; videoNormU[23] = 0;
      videoNormU[24] = 0; videoNormU[25] = 0; videoNormU[26] = 1; videoNormU[27] = 0;
      videoNormU[28] = rotDeg || 0;
      videoNormU[29] = 0;
      videoNormU[30] = 0;
      videoNormU[31] = forceOpaque ? 1 : 0;
    }
    videoNormU[32] = undoBt709Apple ? 1 : 0;
    videoNormU[33] = outputLinear ? 1 : 0;
    videoNormU[34] = packedAlphaMode;
    videoNormU[35] = halfPixelV;

    const texBinding: FragmentTextureBindingValue = "externalVideo" in src
      ? { binding: 2, externalVideo: src.externalVideo }
      : { binding: 2, view: src.view };
    if ("view" in src) gpu.flushPendingClear(src.view);
    gpu.runFragmentPass({
      program: getBuiltinProgram("videoNorm", outSurf.format ?? OFFSCREEN_FORMAT),
      target: outSurf.target,
      width: outSurf.width,
      height: outSurf.height,
      uniforms0: videoNormU,
      textures: [texBinding],
      clear: [0, 0, 0, 0],
      deferFlush,
    });
  }

  function runVideoNormYuv(
    outSurf: { readonly target: RenderTarget; readonly width: number; readonly height: number; readonly format?: OffscreenSurfaceFormat },
    yuv: PlanarYuvFrame,
    rotDeg: number,
    colorMatrix: "bt601" | "bt709" | "bt2020nc",
    fullRange: boolean,
    cst: PictureCstPlan | null,
    forceOpaque: boolean,
    outputLinear = false,
    packedAlphaMode: 0 | 1 | 2 = 0,
    halfPixelV = 0,
    deferFlush = false,
  ): void {
    const planes = gpu.uploadPlanarYuv(yuv);

    videoNormYuvU[0] = 1; videoNormYuvU[1] = 0; videoNormYuvU[2] = 0; videoNormYuvU[3] = 0;
    videoNormYuvU[4] = 0; videoNormYuvU[5] = 1; videoNormYuvU[6] = 0; videoNormYuvU[7] = 0;
    videoNormYuvU[8] = 0; videoNormYuvU[9] = 0; videoNormYuvU[10] = 1; videoNormYuvU[11] = 0;
    videoNormYuvU[12] = 0; videoNormYuvU[13] = 0; videoNormYuvU[14] = 0; videoNormYuvU[15] = 0;
    if (cst) {
      const m = cst.gamutMatrix;
      videoNormYuvU[16] = m[0]!; videoNormYuvU[17] = m[1]!; videoNormYuvU[18] = m[2]!; videoNormYuvU[19] = 0;
      videoNormYuvU[20] = m[3]!; videoNormYuvU[21] = m[4]!; videoNormYuvU[22] = m[5]!; videoNormYuvU[23] = 0;
      videoNormYuvU[24] = m[6]!; videoNormYuvU[25] = m[7]!; videoNormYuvU[26] = m[8]!; videoNormYuvU[27] = 0;
      videoNormYuvU[28] = rotDeg || 0;
      videoNormYuvU[29] = 1;
      videoNormYuvU[30] = cst.transferId;
      videoNormYuvU[31] = forceOpaque ? 1 : 0;
    } else {
      videoNormYuvU[16] = 1; videoNormYuvU[17] = 0; videoNormYuvU[18] = 0; videoNormYuvU[19] = 0;
      videoNormYuvU[20] = 0; videoNormYuvU[21] = 1; videoNormYuvU[22] = 0; videoNormYuvU[23] = 0;
      videoNormYuvU[24] = 0; videoNormYuvU[25] = 0; videoNormYuvU[26] = 1; videoNormYuvU[27] = 0;
      videoNormYuvU[28] = rotDeg || 0;
      videoNormYuvU[29] = 0;
      videoNormYuvU[30] = 0;
      videoNormYuvU[31] = forceOpaque ? 1 : 0;
    }
    videoNormYuvU[32] = 0;
    videoNormYuvU[33] = outputLinear ? 1 : 0;
    videoNormYuvU[34] = packedAlphaMode;
    videoNormYuvU[35] = halfPixelV;

    const bitScale = 1 << (yuv.bitDepth - 8);
    const fullMax = (1 << yuv.bitDepth) - 1;
    const yOffset = fullRange ? 0 : 16 * bitScale;
    const yInvSpan = fullRange ? (1 / fullMax) : (1 / (219 * bitScale));
    const cOffset = 128 * bitScale;
    const cInvSpan = fullRange ? (1 / fullMax) : (1 / (224 * bitScale));
    const kr = colorMatrix === "bt601" ? 0.299 : colorMatrix === "bt2020nc" ? 0.2627 : 0.2126;
    const kb = colorMatrix === "bt601" ? 0.114 : colorMatrix === "bt2020nc" ? 0.0593 : 0.0722;

    videoNormYuvU[36] = yuv.width;
    videoNormYuvU[37] = yuv.height;
    videoNormYuvU[38] = yuv.chromaWidth;
    videoNormYuvU[39] = yuv.chromaHeight;
    videoNormYuvU[40] = yOffset;
    videoNormYuvU[41] = yInvSpan;
    videoNormYuvU[42] = cOffset;
    videoNormYuvU[43] = cInvSpan;
    videoNormYuvU[44] = yuv.bitShift;
    videoNormYuvU[45] = yuv.biplanar ? 1 : 0;
    videoNormYuvU[46] = kr;
    videoNormYuvU[47] = kb;

    gpu.runFragmentPass({
      program: getBuiltinProgram("videoNormYuv", outSurf.format ?? OFFSCREEN_FORMAT),
      target: outSurf.target,
      width: outSurf.width,
      height: outSurf.height,
      uniforms0: videoNormYuvU,
      textures: [
        { binding: 1, view: planes.yView },
        { binding: 2, view: planes.uView },
        { binding: 3, view: planes.vView },
      ],
      clear: [0, 0, 0, 0],
      deferFlush,
    });
  }

  function runImageNorm16(
    outSurf: { readonly target: RenderTarget; readonly width: number; readonly height: number; readonly format?: OffscreenSurfaceFormat },
    image16: DecodedImage16,
    cst: PictureCstPlan | null,
    forceOpaque: boolean,
    outputLinear = false,
    premultiplied = false,
  ): void {
    const rawTracked = gpu.createPersistentTexture({
      width: image16.width,
      height: image16.height,
      format: "rgba16uint",
      pinned: true,
    });
    try {
      gpu.uploadRgba16Data(rawTracked, image16.data);
      videoNormU[0] = 1; videoNormU[1] = 0; videoNormU[2] = 0; videoNormU[3] = 0;
      videoNormU[4] = 0; videoNormU[5] = 1; videoNormU[6] = 0; videoNormU[7] = 0;
      videoNormU[8] = 0; videoNormU[9] = 0; videoNormU[10] = 1; videoNormU[11] = 0;
      videoNormU[12] = 0; videoNormU[13] = 0; videoNormU[14] = 0; videoNormU[15] = 0;
      if (cst) {
        const m = cst.gamutMatrix;
        videoNormU[16] = m[0]!; videoNormU[17] = m[1]!; videoNormU[18] = m[2]!; videoNormU[19] = 0;
        videoNormU[20] = m[3]!; videoNormU[21] = m[4]!; videoNormU[22] = m[5]!; videoNormU[23] = 0;
        videoNormU[24] = m[6]!; videoNormU[25] = m[7]!; videoNormU[26] = m[8]!; videoNormU[27] = 0;
        videoNormU[28] = 0;
        videoNormU[29] = 1;
        videoNormU[30] = cst.transferId;
        videoNormU[31] = forceOpaque ? 1 : 0;
      } else {
        videoNormU[16] = 1; videoNormU[17] = 0; videoNormU[18] = 0; videoNormU[19] = 0;
        videoNormU[20] = 0; videoNormU[21] = 1; videoNormU[22] = 0; videoNormU[23] = 0;
        videoNormU[24] = 0; videoNormU[25] = 0; videoNormU[26] = 1; videoNormU[27] = 0;
        videoNormU[28] = 0;
        videoNormU[29] = 0;
        videoNormU[30] = 0;
        videoNormU[31] = forceOpaque ? 1 : 0;
      }
      videoNormU[32] = 0;
      videoNormU[33] = outputLinear ? 1 : 0;
      videoNormU[34] = premultiplied ? 1 : 0;
      videoNormU[35] = 0;

      gpu.runFragmentPass({
        program: getBuiltinProgram("imageNorm16", outSurf.format ?? OFFSCREEN_FORMAT),
        target: outSurf.target,
        width: outSurf.width,
        height: outSurf.height,
        uniforms0: videoNormU,
        textures: [{ binding: 1, view: rawTracked.view }],
        clear: [0, 0, 0, 0],
      });
      gpu.flush();
    } finally {
      rawTracked.destroy();
    }
  }

  function runRgbTransfer(
    inputSurf: CompositorSurface,
    transferIndex: number,
    frame: number,
    reference: PictureRect,
    override: RgbTransferOverride | null,
    outputFormat: OffscreenSurfaceFormat = OFFSCREEN_FORMAT,
    isLinearSpace = false,
    inputLinearSpace = isLinearSpace,
  ): CompositorSurface {
    const base = host.getRgbTransfers()[transferIndex]!;
    const linear = override && Object.prototype.hasOwnProperty.call(override, "linear") ? (override.linear ?? undefined) : base.linear;
    const correction = override && Object.prototype.hasOwnProperty.call(override, "correction") ? (override.correction ?? undefined) : base.correction;
    const lut = base.lut;
    const detail = override && Object.prototype.hasOwnProperty.call(override, "detail") ? (override.detail ?? undefined) : base.detail;
    const prepared = prepareCorrection(correction);
    const amount = override && override.lutAmount !== undefined
      ? Math.max(0, Math.min(1, override.lutAmount))
      : (lut?.amount ?? 0);
    const table = amount > 0 && lut ? host.getLutTables()[lut.table] : undefined;
    if (table && typeof table.rgb === "string") {
      const bytes = Uint8Array.from(atob(table.rgb), ch => ch.charCodeAt(0));
      const view = new DataView(bytes.buffer);
      const rgb = new Float32Array(bytes.length / 4);
      for (let i = 0; i < rgb.length; i++) rgb[i] = view.getFloat32(i * 4, true);
      table.rgb = rgb;
    }
    if (!linear && !prepared && !table && !detail && inputLinearSpace === isLinearSpace) return inputSurf;

    const { width, height, region } = inputSurf;
    const sharpen = detail?.sharpen ?? 0;
    const clarity = detail?.clarity ?? 0;
    const vignette = detail?.vignette ?? 0;
    const grain = detail?.grain ?? 0;
    const inlineDetail = sharpen === 0 && clarity === 0 && (vignette !== 0 || grain !== 0);
    const outFmt: OffscreenSurfaceFormat = outputFormat === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const gradedFmt: OffscreenSurfaceFormat = (outFmt === FLOAT16_FORMAT || sharpen !== 0 || clarity !== 0) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const graded = gpu.acquireSurface(width, height, region, gradedFmt);
    let gradedReleased = false;
    const releaseGraded = () => {
      if (!gradedReleased) {
        gradedReleased = true;
        gpu.releaseSurface(graded);
      }
    };
    try {
      const hasValidLut = Boolean(table && table.size <= gpu.maxCubeSize);
      let lutView = gpu.emptyLutView;
      if (hasValidLut && table) {
        let lutEntry = lutTexCache.get(table);
        if (!lutEntry) {
          lutEntry = gpu.createPersistentTexture({
            width: table.size,
            height: table.size,
            depthOrArrayLayers: table.size,
            dimension: "3d",
            format: "rgba16float",
            evict: () => deleteLutTexture(table),
          });
          gpu.uploadLut3dData(lutEntry, table.size, packLutRgba16f(table.rgb as Float32Array, table.size));
          lutTexCache.set(table, lutEntry);
        } else {
          lutEntry.ledger.touch();
        }
        gpu.textureLedger.pinForFrame(lutEntry.ledger);
        lutView = lutEntry.view;
      }

      const corr = resolveCorrection(prepared);

      rgbTransferF32.fill(0);
      if (hasValidLut && table) {
        rgbTransferF32[0] = table.minimum[0]; rgbTransferF32[1] = table.minimum[1]; rgbTransferF32[2] = table.minimum[2];
        rgbTransferF32[3] = amount;
        rgbTransferF32[4] = table.maximum[0]; rgbTransferF32[5] = table.maximum[1]; rgbTransferF32[6] = table.maximum[2];
      } else {
        rgbTransferF32[3] = 0;
        rgbTransferF32[4] = 1; rgbTransferF32[5] = 1; rgbTransferF32[6] = 1;
      }
      rgbTransferI32[7] = linear ? 1 : 0;
      if (linear) {
        rgbTransferF32[8] = linear.gains[0]; rgbTransferF32[9] = linear.gains[1]; rgbTransferF32[10] = linear.gains[2];
        rgbTransferF32[11] = linear.contrast;
        rgbTransferF32[12] = linear.pivot;
        rgbTransferF32[13] = linear.saturation;
      } else {
        rgbTransferF32[8] = 1; rgbTransferF32[9] = 1; rgbTransferF32[10] = 1;
        rgbTransferF32[11] = 1; rgbTransferF32[12] = 0; rgbTransferF32[13] = 1;
      }
      rgbTransferI32[14] = inlineDetail ? 1 : 0;
      rgbTransferF32[15] = corr.vibrance;
      if (inlineDetail) {
        rgbTransferF32[16] = 0.75 * Math.abs(vignette);
        rgbTransferF32[17] = vignette < 0 ? 1.0 : 0.0;
        rgbTransferF32[18] = (16 / 255) * grain;
        rgbTransferF32[19] = 1080 / Math.min(reference.width, reference.height);
        rgbTransferF32[20] = region.x; rgbTransferF32[21] = region.y; rgbTransferF32[22] = region.width; rgbTransferF32[23] = region.height;
        rgbTransferF32[24] = reference.x; rgbTransferF32[25] = reference.y; rgbTransferF32[26] = reference.width; rgbTransferF32[27] = reference.height;
      }
      rgbTransferI32[28] = corr.useCorrection;
      rgbTransferI32[29] = corr.useChannelCurves;
      rgbTransferI32[30] = corr.useSelective;
      rgbTransferI32[31] = corr.useSaturationAxis;
      rgbTransferI32[32] = corr.colorRangeCount;
      rgbTransferU32[33] = inlineDetail ? (Math.imul((grain ? host.grainFrameAt(frame) : 0) + 1, 0x9e3779b1) >>> 0) : 0;
      rgbTransferU32[34] = (inputSurf.format === FLOAT16_FORMAT ? 1 : 0) | (inputLinearSpace ? 2 : 0);
      rgbTransferU32[35] = (gradedFmt === FLOAT16_FORMAT ? 1 : 0) | (isLinearSpace ? 2 : 0);
      rgbTransferF32[36] = linear?.highlightRolloff ?? 0;

      gpu.flushPendingClear(inputSurf.view);
      gpu.runFragmentPass({
        program: getBuiltinProgram("rgbTransfer", gradedFmt),
        target: surfTarget(graded),
        width,
        height,
        uniforms0: new Uint8Array(rgbTransferBuf),
        textures: [
          { binding: 2, view: surfView(inputSurf)! },
          { binding: 3, view: lutView },
          { binding: 4, view: corr.rowsView },
          { binding: 5, view: corr.boundaryView },
          { binding: 6, view: corr.rangesView },
        ],
        clear: [0, 0, 0, 0],
      });

      const tokenParts = `rgb:${inputSurf.contentToken}|t=${transferIndex}|${outFmt}|${isLinearSpace ? 1 : 0}|${inputLinearSpace ? 1 : 0}${override ? `|ov=${JSON.stringify(override)}` : ""}${grain !== 0 ? `|g=${host.grainFrameAt(frame)}` : ""}`;
      if (sharpen === 0 && clarity === 0) {
        graded.contentToken = tokenParts;
        gpu.releaseSurface(inputSurf);
        gradedReleased = true;
        return graded;
      }

      const sx = width / region.width;
      const sy = height / region.height;
      const fineRadius = Math.max(0.75, Math.min(reference.width * sx, reference.height * sy) / 720);

      const runDetailBlur = (srcView: BackendTextureView, radius: number, scale = 1): CompositorSurface => {
        const bw = scale < 1 ? Math.max(2, Math.round(width * scale)) : width;
        const bh = scale < 1 ? Math.max(2, Math.round(height * scale)) : height;
        const effRadius = radius * (bw / width);
        let inView = srcView;
        let downSurf: CompositorSurface | null = null;
        let tmp: CompositorSurface | null = null;
        let dst: CompositorSurface | null = null;
        try {
          if (bw !== width || bh !== height) {
            downSurf = gpu.acquireSurface(bw, bh, region, gradedFmt);
            const downTarget = surfTarget(downSurf);
            gpu.clearTarget(downTarget, [0, 0, 0, 0]);
            gpu.drawQuad(downTarget, region, bw, bh, srcView, region, mat4Identity(), 1, null, 0, "none");
            inView = downSurf.view!;
          }
          tmp = gpu.acquireSurface(bw, bh, region, gradedFmt);
          dst = gpu.acquireSurface(bw, bh, region, gradedFmt);
          const detailBlurProg = getBuiltinProgram("detailBlur", gradedFmt);
          const unclampedFlag = gradedFmt === FLOAT16_FORMAT ? 1 : 0;

          detailBlurU[0] = effRadius / bw;
          detailBlurU[1] = 0;
          detailBlurU[2] = unclampedFlag;
          detailBlurU[3] = 0;
          gpu.runFragmentPass({
            program: detailBlurProg,
            target: surfTarget(tmp),
            width: bw,
            height: bh,
            uniforms0: detailBlurU,
            textures: [{ binding: 2, view: inView }],
            clear: [0, 0, 0, 0],
          });

          detailBlurU[0] = 0;
          detailBlurU[1] = effRadius / bh;
          detailBlurU[2] = unclampedFlag;
          detailBlurU[3] = 0;
          gpu.runFragmentPass({
            program: detailBlurProg,
            target: surfTarget(dst),
            width: bw,
            height: bh,
            uniforms0: detailBlurU,
            textures: [{ binding: 2, view: tmp.view! }],
            clear: [0, 0, 0, 0],
          });

          return dst;
        } catch (err) {
          if (dst) gpu.releaseSurface(dst);
          throw err;
        } finally {
          if (tmp) gpu.releaseSurface(tmp);
          if (downSurf) gpu.releaseSurface(downSurf);
        }
      };

      const coarseScale = (width >= 320 && height >= 180) ? (fineRadius * 4 >= 6 ? 0.25 : 0.5) : 1;
      let fineSurf: CompositorSurface | null = null;
      let coarseSurf: CompositorSurface | null = null;
      let out: CompositorSurface | null = null;
      try {
        fineSurf = sharpen !== 0 ? runDetailBlur(graded.view!, fineRadius, 1) : null;
        coarseSurf = clarity !== 0 ? runDetailBlur(graded.view!, fineRadius * 4, coarseScale) : null;
        out = gpu.acquireSurface(width, height, region, outFmt);
        detailF32[0] = sharpen;
        detailF32[1] = clarity;
        detailF32[2] = 0.75 * Math.abs(vignette);
        detailF32[3] = vignette < 0 ? 1.0 : 0.0;
        detailF32[4] = (16 / 255) * grain;
        detailF32[5] = 1080 / Math.min(reference.width, reference.height);
        detailU32[6] = Math.imul((grain ? host.grainFrameAt(frame) : 0) + 1, 0x9e3779b1) >>> 0;
        detailU32[7] = (gradedFmt === FLOAT16_FORMAT ? 1 : 0) | (outFmt === FLOAT16_FORMAT ? 2 : 0) | (isLinearSpace ? 4 : 0);
        detailF32[8] = region.x; detailF32[9] = region.y; detailF32[10] = region.width; detailF32[11] = region.height;
        detailF32[12] = reference.x; detailF32[13] = reference.y; detailF32[14] = reference.width; detailF32[15] = reference.height;

        gpu.runFragmentPass({
          program: getBuiltinProgram("detail", outFmt),
          target: surfTarget(out),
          width,
          height,
          uniforms0: new Uint8Array(detailBuf),
          textures: [
            { binding: 2, view: graded.view! },
            { binding: 3, view: fineSurf ? fineSurf.view! : graded.view! },
            { binding: 4, view: coarseSurf ? coarseSurf.view! : graded.view! },
          ],
          clear: [0, 0, 0, 0],
        });

        gpu.releaseSurface(inputSurf);
        out.contentToken = tokenParts;
        const result = out;
        out = null;
        return result;
      } finally {
        if (out) gpu.releaseSurface(out);
        if (fineSurf) gpu.releaseSurface(fineSurf);
        if (coarseSurf) gpu.releaseSurface(coarseSurf);
      }
    } finally {
      releaseGraded();
    }
  }

  return {
    runColorSpaceConvert,
    runGaussianBlur,
    runBorder,
    runShadowComp,
    runDissolve,
    runAlphaMix,
    runBlend,
    runVideoNorm,
    runVideoNormYuv,
    runImageNorm16,
    runRgbTransfer,
    clearTables(): void {
      for (const table of [...lutTexCache.keys()]) deleteLutTexture(table);
      resolveCorrection.clear();
    },
    dispose(): void {
      for (const entry of lutTexCache.values()) entry.destroy(true);
      lutTexCache.clear();
      resolveCorrection.dispose();
      for (const prog of builtinProgCache.values()) prog.destroy?.();
      builtinProgCache.clear();
    },
  };
}
