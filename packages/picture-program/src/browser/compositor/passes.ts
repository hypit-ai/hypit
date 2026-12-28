import {
  decimalToRational,
  rational,
} from "@hypit/temporal/algebra";
import type {
  PictureSamplerSpec,
  PictureUniformValue,
} from "../../gpu-compositor.js";
import type { PictureRect } from "../../picture-space.js";
import { mat4Identity } from "../../space-math.js";
import { makeSampleInstant, type SampleInstant } from "../../temporal-footprint.js";
import {
  wgslAlphaMixSource,
  wgslBlendSource,
  wgslBorderSource,
  wgslColorSpaceConvertSource,
  wgslCustomShaderHeader,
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
import { wgslCommonPreludeForSource } from "../../wgsl-common.js";
import {
  wgslShaderUsesSpatialVelocity,
  type WgslParamsLayout,
} from "../../wgsl-params.js";
import {
  evalAnimatedParamOn,
  evalAnimatedParamTangentOn,
  evalAnimatedParamVisibleOn,
} from "../animation-eval.js";
import { createBuiltinEvaluator } from "../builtin-evaluators.js";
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
  type RuntimeCompositorNode,
} from "./types.js";

/**
 * Single authoritative owner of ALL built-in & custom `@fragment` shader passes,
 * dynamic evaluator caching, 3D LUT + OKLab correction textures, and RGB grading.
 *
 * Backend-agnostic: calls ONLY `CompositorBackend` hardware primitives (`compileFragmentProgram`,
 * `runFragmentPass`, `createPersistentTexture`, `uploadPlanarYuv`, `uploadRgba16Data`, `uploadLut3dData`).
 */

export type CustomPipelineMeta = {
  readonly nodeId?: string;
  readonly passId?: string;
};

export type CustomPipelineEntry = {
  readonly program: BackendFragmentProgram;
  readonly sortedNames: readonly string[];
  readonly sortedSamplerNames: readonly string[];
  readonly samplerSpecs: readonly PictureSamplerSpec[];
  readonly usesSpatialVelocity: boolean;
  readonly layout: WgslParamsLayout | null;
  readonly scratchBuf: ArrayBuffer | null;
  validatedDraw: boolean;
};

type EvaluatorAnimHost = {
  readonly animatedParams?: unknown;
  readonly controls?: unknown;
};

type EvaluatorCacheEntry = {
  readonly key: string;
  readonly frameRateKey: string;
  readonly data: unknown;
  readonly resources: unknown;
  readonly controls: unknown;
  readonly animatedParams: unknown;
  readonly reference: PictureRect;
  readonly hostRef: { current: EvaluatorAnimHost };
  readonly fn: (inst: SampleInstant, ...scriptArgs: unknown[]) => unknown;
};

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

export type ShaderAndGradePasses = {
  ensureCustomPipeline(
    shaderIndex: number,
    passInputs: Readonly<Record<string, string>>,
    format?: OffscreenSurfaceFormat,
    meta?: CustomPipelineMeta,
    passSamplers?: Readonly<Record<string, PictureSamplerSpec>>,
  ): Promise<CustomPipelineEntry>;
  packCustomParamsBytes(
    entry: { readonly layout: WgslParamsLayout | null; readonly scratchBuf: ArrayBuffer | null },
    uniforms: Readonly<Record<string, PictureUniformValue>> | undefined,
  ): Uint8Array;
  precompileShaders(): Promise<void>;
  getEvaluator(nodeId: string, node: RuntimeCompositorNode): ((inst: SampleInstant, ...scriptArgs: unknown[]) => unknown) | null;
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
  invalidateNode(nodeId: string): void;
  clearTables(): void;
  pruneLive(liveNodeIds: ReadonlySet<string>): void;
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

export function createShaderAndGradePasses(gpu: CompositorBackend, host: CompositorHostDeps): ShaderAndGradePasses {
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
    const key = `${kind}:${fmt}`;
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
  const evaluatorCache = new Map<string, EvaluatorCacheEntry>();
  const customPipelineCache = new Map<string, CustomPipelineEntry>();
  const customPipelinePromises = new Map<string, Promise<CustomPipelineEntry>>();
  const customPipelineErrors = new Map<string, Error>();

  function formatCustomPipelineLabel(shaderIndex: number, meta?: CustomPipelineMeta): string {
    if (meta?.nodeId && meta?.passId) return `Shader "${meta.nodeId}" pass "${meta.passId}"`;
    if (meta?.passId) return `Shader pass "${meta.passId}"`;
    if (meta?.nodeId) return `Shader "${meta.nodeId}"`;
    return `Shader #${shaderIndex}`;
  }

  function prepareCustomPipelineDesc(
    shaderIndex: number,
    passInputs: Readonly<Record<string, string>>,
    format: OffscreenSurfaceFormat = OFFSCREEN_FORMAT,
    passSamplers?: Readonly<Record<string, PictureSamplerSpec>>,
  ) {
    const comp = host.getState().document.compositor;
    const src = comp.shaders[shaderIndex]!;
    const layout = comp.shaderLayouts?.[shaderIndex] ?? null;
    const sortedNames = Object.keys(passInputs).sort();
    const sortedSamplerNames = passSamplers ? Object.keys(passSamplers).sort() : [];
    const samplerSpecs = sortedSamplerNames.map(name => passSamplers![name]!);
    const samplerSig = sortedSamplerNames.map((name, i) => {
      const s = samplerSpecs[i]!;
      const u = s.addressModeU ?? s.addressMode ?? "clamp-to-edge";
      const v = s.addressModeV ?? s.addressMode ?? "clamp-to-edge";
      const f = s.filter ?? "linear";
      return `${name}:${u}:${v}:${f}`;
    }).join(",");
    const fmt: OffscreenSurfaceFormat = format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const cacheFmt = gpu.getGpuInfo().backend === "webgl2" ? "any" : fmt;
    const key = src + "\0" + sortedNames.join(",") + "\0" + samplerSig + "\0" + (layout ? "1" : "0") + "\0" + cacheFmt;
    const texDecls = sortedNames.map((name, idx) => "@group(0) @binding(" + (2 + idx) + ") var " + name + ": texture_2d<f32>;").join("\n");
    const samplerDecls = sortedSamplerNames.map((name, sIdx) => {
      const s = samplerSpecs[sIdx]!;
      const u = s.addressModeU ?? s.addressMode ?? "clamp-to-edge";
      const v = s.addressModeV ?? s.addressMode ?? "clamp-to-edge";
      const bindingIdx = 2 + sortedNames.length + sIdx;
      const decl = `@group(0) @binding(${bindingIdx}) var samp_${name}: sampler;`;
      const conds: string[] = [];
      if (u === "transparent-border") conds.push("uv.x >= 0.0 && uv.x <= 1.0");
      if (v === "transparent-border") conds.push("uv.y >= 0.0 && uv.y <= 1.0");
      const helper = conds.length > 0
        ? `fn sample_${name}(uv: vec2<f32>, lod: f32) -> vec4<f32> { let c = textureSampleLevel(${name}, samp_${name}, uv, lod); return select(vec4<f32>(0.0), c, ${conds.join(" && ")}); }`
        : `fn sample_${name}(uv: vec2<f32>, lod: f32) -> vec4<f32> { return textureSampleLevel(${name}, samp_${name}, uv, lod); }`;
      return `${decl}\n${helper}`;
    }).join("\n");
    const paramsDecl = layout ? "\n@group(1) @binding(0) var<uniform> u: Params;\n" : "\n";
    const commonPrelude = wgslCommonPreludeForSource(src);
    const header = wgslCustomShaderHeader + commonPrelude + texDecls + (samplerDecls.length > 0 ? "\n" + samplerDecls : "") + paramsDecl;
    const headerLineCount = header.split("\n").length - 1;
    const code = header + src;
    const usesSpatialVelocity = wgslShaderUsesSpatialVelocity(src);
    return { key, code, headerLineCount, sortedNames, sortedSamplerNames, samplerSpecs, usesSpatialVelocity, layout, format: fmt };
  }

  function ensureCustomPipeline(
    shaderIndex: number,
    passInputs: Readonly<Record<string, string>>,
    format: OffscreenSurfaceFormat = OFFSCREEN_FORMAT,
    meta?: CustomPipelineMeta,
    passSamplers?: Readonly<Record<string, PictureSamplerSpec>>,
  ): Promise<CustomPipelineEntry> {
    const prep = prepareCustomPipelineDesc(shaderIndex, passInputs, format, passSamplers);
    const cached = customPipelineCache.get(prep.key);
    if (cached !== undefined) return Promise.resolve(cached);
    const cachedError = customPipelineErrors.get(prep.key);
    if (cachedError !== undefined) return Promise.reject(cachedError);
    const inflight = customPipelinePromises.get(prep.key);
    if (inflight !== undefined) return inflight;

    const label = formatCustomPipelineLabel(shaderIndex, meta);
    const compilePromise = (async (): Promise<CustomPipelineEntry> => {
      gpu.assertAlive(`compile-shader:${label}`);
      const textures = prep.sortedNames.map((_, idx) => ({
        binding: 2 + idx,
        sampleType: "float" as const,
        dimension: "2d" as const,
      }));
      const samplers: { readonly binding: number; readonly spec: PictureSamplerSpec | "linear" }[] = [
        { binding: 1, spec: "linear" },
        ...prep.samplerSpecs.map((spec, sIdx) => ({
          binding: 2 + prep.sortedNames.length + sIdx,
          spec,
        })),
      ];
      const program = await gpu.compileFragmentProgramAsync({
        label,
        wgsl: prep.code,
        vsEntry: "vs_full",
        fsEntry: "main",
        format: prep.format,
        hasUniform0: true,
        hasUniform1: prep.layout !== null,
        textures,
        samplers,
        blend: "none",
        headerLineCount: prep.headerLineCount,
      });
      gpu.assertAlive(`compile-shader-complete:${label}`);
      const entry: CustomPipelineEntry = {
        program,
        sortedNames: prep.sortedNames,
        sortedSamplerNames: prep.sortedSamplerNames,
        samplerSpecs: prep.samplerSpecs,
        usesSpatialVelocity: prep.usesSpatialVelocity,
        layout: prep.layout,
        scratchBuf: prep.layout ? new ArrayBuffer(prep.layout.byteLength) : null,
        validatedDraw: false,
      };
      if (customPipelineCache.size >= 128) {
        const oldestKey = customPipelineCache.keys().next().value;
        if (oldestKey !== undefined) {
          const oldest = customPipelineCache.get(oldestKey);
          customPipelineCache.delete(oldestKey);
          oldest?.program.destroy?.();
        }
      }
      customPipelineCache.set(prep.key, entry);
      return entry;
    })().catch((err: unknown) => {
      const error = err instanceof Error ? err : new Error(String(err));
      if (gpu.isAlive()) {
        if (customPipelineErrors.size >= 64) customPipelineErrors.clear();
        customPipelineErrors.set(prep.key, error);
      }
      throw error;
    }).finally(() => {
      customPipelinePromises.delete(prep.key);
    });

    customPipelinePromises.set(prep.key, compilePromise);
    return compilePromise;
  }

  function packCustomParamsBytes(
    entry: { readonly layout: WgslParamsLayout | null; readonly scratchBuf: ArrayBuffer | null },
    uniforms: Readonly<Record<string, PictureUniformValue>> | undefined,
  ): Uint8Array {
    const layout = entry.layout!;
    const buf = entry.scratchBuf!;
    const u8 = new Uint8Array(buf);
    u8.fill(0);
    if (uniforms) {
      const f32 = new Float32Array(buf);
      const i32 = new Int32Array(buf);
      const u32 = new Uint32Array(buf);
      for (const field of layout.fields) {
        const val = uniforms[field.name];
        if (val === undefined) continue;
        const idx = field.offset >> 2;
        if (field.type === "f32") {
          f32[idx] = typeof val === "number" ? val : (val[0] ?? 0);
        } else if (field.type === "i32") {
          i32[idx] = Math.trunc(typeof val === "number" ? val : (val[0] ?? 0));
        } else if (field.type === "u32") {
          u32[idx] = (typeof val === "number" ? val : (val[0] ?? 0)) >>> 0;
        } else if (field.type === "vec2f") {
          const arr = val as readonly number[];
          f32[idx] = arr[0] ?? 0;
          f32[idx + 1] = arr[1] ?? 0;
        } else if (field.type === "vec3f") {
          const arr = val as readonly number[];
          f32[idx] = arr[0] ?? 0;
          f32[idx + 1] = arr[1] ?? 0;
          f32[idx + 2] = arr[2] ?? 0;
        } else if (field.type === "vec4f") {
          const arr = val as readonly number[];
          f32[idx] = arr[0] ?? 0;
          f32[idx + 1] = arr[1] ?? 0;
          f32[idx + 2] = arr[2] ?? 0;
          f32[idx + 3] = arr[3] ?? 0;
        } else if (field.type === "mat3x3f") {
          const arr = val as readonly number[];
          f32[idx] = arr[0] ?? 0; f32[idx + 1] = arr[1] ?? 0; f32[idx + 2] = arr[2] ?? 0;
          f32[idx + 4] = arr[3] ?? 0; f32[idx + 5] = arr[4] ?? 0; f32[idx + 6] = arr[5] ?? 0;
          f32[idx + 8] = arr[6] ?? 0; f32[idx + 9] = arr[7] ?? 0; f32[idx + 10] = arr[8] ?? 0;
        } else if (field.type === "mat4x4f") {
          const arr = val as readonly number[];
          for (let k = 0; k < 16; k++) f32[idx + k] = arr[k] ?? 0;
        }
      }
    }
    return u8;
  }

  async function precompileShaders(): Promise<void> {
    if (!gpu.isAlive()) return;
    const comp = host.getState().document.compositor;
    if (!comp || !comp.nodes) return;
    const precomputedFormats = comp.nodeSurfaceFormats;
    const tasks: Promise<unknown>[] = [];
    for (const [nodeId, node] of Object.entries(comp.nodes)) {
      if (node.kind === "shader") {
        const nodeFmt: OffscreenSurfaceFormat = precomputedFormats?.[nodeId] === "rgba16f" ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
        const feedbackSourcePrec = new Map<string, OffscreenSurfaceFormat>();
        if (node.feedback !== undefined) {
          for (const spec of Object.values(node.feedback.buffers)) {
            const want = spec.precision === "rgba8" ? OFFSCREEN_FORMAT : FLOAT16_FORMAT;
            if (feedbackSourcePrec.get(spec.source) !== FLOAT16_FORMAT) {
              feedbackSourcePrec.set(spec.source, want);
            }
          }
        }
        const lastIdx = node.passes.length - 1;
        for (let i = 0; i < node.passes.length; i++) {
          const pass = node.passes[i]!;
          const fbFmt = feedbackSourcePrec.get(pass.id);
          const passFmt: OffscreenSurfaceFormat = pass.precision === "rgba16f"
            ? FLOAT16_FORMAT
            : pass.precision === "rgba8"
              ? OFFSCREEN_FORMAT
              : fbFmt !== undefined
                ? fbFmt
                : (node.precision === "rgba16f" || (i === lastIdx && nodeFmt === FLOAT16_FORMAT) ? FLOAT16_FORMAT : OFFSCREEN_FORMAT);
          tasks.push(ensureCustomPipeline(pass.shader, pass.inputs, passFmt, { nodeId, passId: pass.id }, pass.samplers));
        }
      }
    }
    if (tasks.length > 0) await Promise.all(tasks);
  }

  function getEvaluator(nodeId: string, node: RuntimeCompositorNode): ((inst: SampleInstant, ...scriptArgs: unknown[]) => unknown) | null {
    const builtinId = "builtinEvaluator" in node ? node.builtinEvaluator : undefined;
    const evalIdx = "evaluate" in node ? node.evaluate : undefined;
    if (builtinId === undefined && evalIdx === undefined) return null;
    const state = host.getState();
    const cacheKey = builtinId !== undefined
      ? `builtin:${builtinId}`
      : `script:${state.document.compositor.evaluators[evalIdx!]!}`;
    const frameRateKey = `${state.frameRate.numerator}/${state.frameRate.denominator}`;
    const nodeControls = "controls" in node ? node.controls : undefined;
    const nodeAnimParams = "animatedParams" in node ? node.animatedParams : undefined;
    const nodeData = "data" in node ? node.data : undefined;
    const nodeResources = "resources" in node ? node.resources : undefined;
    const animHost = node as EvaluatorAnimHost;
    const cached = evaluatorCache.get(nodeId);
    if (
      cached && cached.key === cacheKey && cached.frameRateKey === frameRateKey && cached.data === nodeData
      && cached.resources === nodeResources
      && cached.controls === nodeControls && cached.animatedParams === nodeAnimParams
      && cached.reference === node.reference
    ) {
      cached.hostRef.current = animHost;
      return cached.fn;
    }
    const hostRef: { current: EvaluatorAnimHost } = { current: animHost };
    let typedFn: (inst: SampleInstant, ...scriptArgs: unknown[]) => unknown;
    if (builtinId !== undefined) {
      const builtinContext = Object.freeze({
        reference: Object.freeze({ ...node.reference }),
        frameRate: state.frameRate.numerator / state.frameRate.denominator,
        resource(id: string) {
          return nodeResources?.[id];
        },
        param<T = unknown>(name: string, inst: SampleInstant, fallback?: T): T {
          return evalAnimatedParamOn(host.timeEval, hostRef.current as Parameters<typeof evalAnimatedParamOn>[1], name, inst, fallback) as T;
        },
        paramTangent(name: string, inst: SampleInstant) {
          return evalAnimatedParamTangentOn(host.timeEval, hostRef.current as Parameters<typeof evalAnimatedParamTangentOn>[1], name, inst);
        },
        paramVisible(name: string, inst: SampleInstant) {
          return evalAnimatedParamVisibleOn(host.timeEval, hostRef.current as Parameters<typeof evalAnimatedParamVisibleOn>[1], name, inst);
        },
        controlTimeRat(name: string, inst: SampleInstant) {
          return host.timeEval.readControlTimeRat(nodeControls, name, inst);
        },
      });
      const nativeFn = createBuiltinEvaluator(builtinId, nodeData, builtinContext);
      typedFn = (inst: SampleInstant) => {
        gpu.stats.builtinEvaluatorCalls += 1;
        return nativeFn(inst);
      };
    } else {
      let activeInstant: SampleInstant | undefined;
      const resolveScriptInstant = (frame?: number): SampleInstant => {
        if (activeInstant !== undefined && (frame === undefined || frame === activeInstant.progFrame)) {
          return activeInstant;
        }
        const curState = host.getState();
        const pfRat = frame === undefined ? rational(0n) : (Number.isInteger(frame) ? rational(BigInt(frame)) : decimalToRational(frame));
        return makeSampleInstant(pfRat, { frameRate: curState.frameRate });
      };
      const scriptContext = Object.freeze({
        reference: Object.freeze({ ...node.reference }),
        frameRate: state.frameRate.numerator / state.frameRate.denominator,
        resource(id: string) {
          return nodeResources?.[id];
        },
        param<T = unknown>(name: string, frame?: number, fallback?: T): T {
          return evalAnimatedParamOn(host.timeEval, hostRef.current as Parameters<typeof evalAnimatedParamOn>[1], name, resolveScriptInstant(frame), fallback) as T;
        },
        paramTangent(name: string, frame?: number) {
          return evalAnimatedParamTangentOn(host.timeEval, hostRef.current as Parameters<typeof evalAnimatedParamTangentOn>[1], name, resolveScriptInstant(frame));
        },
        paramVisible(name: string, frame?: number) {
          return evalAnimatedParamVisibleOn(host.timeEval, hostRef.current as Parameters<typeof evalAnimatedParamVisibleOn>[1], name, resolveScriptInstant(frame));
        },
        controlPosition(name: string, frame?: number) {
          return host.timeEval.controlPosition(nodeControls, name, resolveScriptInstant(frame));
        },
      });
      const script = state.document.compositor.evaluators[evalIdx!]!;
      const factory = new Function("data", "context", script) as (data: unknown, ctx: unknown) => unknown;
      const fn = factory(structuredClone(nodeData), scriptContext);
      if (typeof fn !== "function") throw new Error("Picture compositor evaluator must return a function.");
      const scriptFn = fn as (...args: unknown[]) => unknown;
      typedFn = (inst: SampleInstant, ...scriptArgs: unknown[]) => {
        const prev = activeInstant;
        activeInstant = inst;
        try {
          return scriptArgs.length > 0 ? scriptFn(...scriptArgs) : scriptFn(inst.progFrame);
        } finally {
          activeInstant = prev;
        }
      };
    }
    evaluatorCache.set(nodeId, {
      key: cacheKey,
      frameRateKey,
      data: nodeData,
      resources: nodeResources,
      controls: nodeControls,
      animatedParams: nodeAnimParams,
      reference: node.reference,
      hostRef,
      fn: typedFn,
    });
    return typedFn;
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
    ensureCustomPipeline,
    packCustomParamsBytes,
    precompileShaders,
    getEvaluator,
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
    invalidateNode(nodeId: string): void {
      evaluatorCache.delete(nodeId);
    },
    clearTables(): void {
      for (const table of [...lutTexCache.keys()]) deleteLutTexture(table);
      resolveCorrection.clear();
    },
    pruneLive(liveNodeIds: ReadonlySet<string>): void {
      for (const id of [...evaluatorCache.keys()]) if (!liveNodeIds.has(id)) evaluatorCache.delete(id);
    },
    dispose(): void {
      for (const entry of lutTexCache.values()) entry.destroy(true);
      lutTexCache.clear();
      resolveCorrection.dispose();
      for (const prog of builtinProgCache.values()) prog.destroy?.();
      builtinProgCache.clear();
      for (const entry of customPipelineCache.values()) entry.program.destroy?.();
      customPipelineCache.clear();
      customPipelinePromises.clear();
      customPipelineErrors.clear();
      evaluatorCache.clear();
    },
  };
}
