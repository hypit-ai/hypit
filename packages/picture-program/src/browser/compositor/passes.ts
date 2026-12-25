import {
  decimalToRational,
  rational,
} from "@hypit/temporal/algebra";
import type {
  PictureSamplerSpec,
  PictureUniformValue,
} from "../../gpu-compositor.js";
import type { PictureRect } from "../../picture-space.js";
import { makeSampleInstant, type SampleInstant } from "../../temporal-footprint.js";
import { wgslComputeShaderHeader, wgslCustomShaderHeader } from "../../webgpu-shaders.js";
import { wgslCommonPreludeForSource } from "../../wgsl-common.js";
import {
  createFatalGpuRenderError,
  validateWgslComputePass,
  wgslShaderUsesSpatialVelocity,
  type WgslParamsLayout,
} from "../../wgsl-params.js";
import {
  evalAnimatedParamOn,
  evalAnimatedParamTangentOn,
  evalAnimatedParamVisibleOn,
} from "../animation-eval.js";
import { createBuiltinEvaluator } from "../builtin-evaluators.js";
import { prepareCorrection } from "../rgb-correction.js";
import { mat4Identity } from "../../space-math.js";
import {
  GPU_SHADER_STAGE,
  GPU_TEXTURE_USAGE,
  type GpuBindGroupLayout,
  type GpuBindGroupLayoutEntry,
  type GpuBufferBinding,
  type GpuCompilationMessage,
  type GpuComputePipeline,
  type GpuComputePipelineDescriptor,
  type GpuError,
  type GpuRenderPipeline,
  type GpuRenderPipelineDescriptor,
  type GpuShaderModule,
  type GpuTexture,
  type GpuTextureView,
} from "../webgpu-types.js";
import { surfTarget, surfView, type GpuContext, type TextureLedgerHandle } from "./gpu-context.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  type CompositorHostDeps,
  type CompositorSurface,
  type LutTableEntry,
  type OffscreenSurfaceFormat,
  type RgbTransferOverride,
  type RuntimeCompositorNode,
} from "./types.js";

/** Custom WGSL shader pipelines, dynamic evaluator cache, and RGB color grading. */

export type CustomPipelineMeta = {
  readonly nodeId?: string;
  readonly passId?: string;
};

export type CustomPipelineEntry = {
  readonly pipeline: GpuRenderPipeline;
  readonly bgl0: GpuBindGroupLayout;
  readonly sortedNames: readonly string[];
  readonly sortedSamplerNames: readonly string[];
  readonly samplerSpecs: readonly PictureSamplerSpec[];
  readonly usesSpatialVelocity: boolean;
  readonly layout: WgslParamsLayout | null;
  readonly scratchBuf: ArrayBuffer | null;
  validatedDraw: boolean;
};

export type CustomComputePipelineEntry = {
  readonly pipeline: GpuComputePipeline;
  readonly bgl0: GpuBindGroupLayout;
  readonly sortedNames: readonly string[];
  readonly sortedSamplerNames: readonly string[];
  readonly samplerSpecs: readonly PictureSamplerSpec[];
  readonly workgroupSize: readonly [number, number];
  readonly usesSpatialVelocity: boolean;
  readonly layout: WgslParamsLayout | null;
  readonly scratchBuf: ArrayBuffer | null;
  validatedDispatch: boolean;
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

export type ShaderAndGradePasses = {
  ensureCustomPipeline(
    shaderIndex: number,
    passInputs: Readonly<Record<string, string>>,
    format?: OffscreenSurfaceFormat,
    meta?: CustomPipelineMeta,
    passSamplers?: Readonly<Record<string, PictureSamplerSpec>>,
  ): Promise<CustomPipelineEntry>;
  ensureCustomComputePipeline(
    shaderIndex: number,
    passInputs: Readonly<Record<string, string>>,
    format?: OffscreenSurfaceFormat,
    meta?: CustomPipelineMeta,
    passSamplers?: Readonly<Record<string, PictureSamplerSpec>>,
    workgroupSize?: readonly [number, number],
  ): Promise<CustomComputePipelineEntry>;
  packCustomParams(
    entry: { readonly layout: WgslParamsLayout | null; readonly scratchBuf: ArrayBuffer | null },
    uniforms: Readonly<Record<string, PictureUniformValue>> | undefined,
  ): GpuBufferBinding;
  precompileShaders(): Promise<void>;
  getEvaluator(nodeId: string, node: RuntimeCompositorNode): ((inst: SampleInstant, ...scriptArgs: unknown[]) => unknown) | null;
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

export function createShaderAndGradePasses(gpu: GpuContext, host: CompositorHostDeps): ShaderAndGradePasses {
  const lutTexCache = new Map<LutTableEntry, { readonly tex: GpuTexture; readonly view: GpuTextureView; readonly ledger: TextureLedgerHandle }>();
  function deleteLutTexture(table: LutTableEntry): void {
    const entry = lutTexCache.get(table);
    if (!entry) return;
    lutTexCache.delete(table);
    entry.ledger.remove();
    gpu.destroyResource(entry.tex);
  }
  const evaluatorCache = new Map<string, EvaluatorCacheEntry>();
  const customPipelineCache = new Map<string, CustomPipelineEntry>();
  const customPipelinePromises = new Map<string, Promise<CustomPipelineEntry>>();
  const customPipelineErrors = new Map<string, Error>();
  const customComputePipelineCache = new Map<string, CustomComputePipelineEntry>();
  const customComputePipelinePromises = new Map<string, Promise<CustomComputePipelineEntry>>();
  const customComputePipelineErrors = new Map<string, Error>();
  const customGroup0BglCache = new Map<string, GpuBindGroupLayout>();

  function formatCustomPipelineLabel(shaderIndex: number, meta?: CustomPipelineMeta): string {
    if (meta?.nodeId && meta?.passId) return `Shader "${meta.nodeId}" pass "${meta.passId}"`;
    if (meta?.passId) return `Shader pass "${meta.passId}"`;
    if (meta?.nodeId) return `Shader "${meta.nodeId}"`;
    return `Shader #${shaderIndex}`;
  }

  function formatWgslCompilationMessages(
    messages: readonly GpuCompilationMessage[],
    headerLineCount: number,
    label: string,
  ): string {
    const lines = messages.map(msg => {
      if (msg.lineNum > headerLineCount) {
        const userLine = msg.lineNum - headerLineCount;
        return `  line ${userLine}:${msg.linePos}: ${msg.message}`;
      }
      if (msg.lineNum > 0) {
        return `  header line ${msg.lineNum}:${msg.linePos}: ${msg.message}`;
      }
      return `  ${msg.message}`;
    });
    return `${label} WGSL shader compilation failed:\n${lines.join("\n")}`;
  }

  function getCustomGroup0Layout(texCount: number, extraSamplerCount: number): GpuBindGroupLayout {
    const cacheKey = `${texCount}:${extraSamplerCount}`;
    let bgl = customGroup0BglCache.get(cacheKey);
    if (!bgl) {
      const entries: GpuBindGroupLayoutEntry[] = [
        { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
      ];
      for (let i = 0; i < texCount; i++) {
        entries.push({ binding: 2 + i, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } });
      }
      for (let s = 0; s < extraSamplerCount; s++) {
        entries.push({ binding: 2 + texCount + s, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } });
      }
      bgl = gpu.device.createBindGroupLayout({ entries });
      customGroup0BglCache.set(cacheKey, bgl);
    }
    return bgl;
  }

  function getCustomComputeGroup0Layout(
    texCount: number,
    extraSamplerCount: number,
    storageFormat: OffscreenSurfaceFormat,
  ): GpuBindGroupLayout {
    const cacheKey = `compute:${storageFormat}:${texCount}:${extraSamplerCount}`;
    let bgl = customGroup0BglCache.get(cacheKey);
    if (!bgl) {
      const entries: GpuBindGroupLayoutEntry[] = [
        { binding: 0, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPU_SHADER_STAGE.COMPUTE, sampler: { type: "filtering" } },
        {
          binding: 2,
          visibility: GPU_SHADER_STAGE.COMPUTE,
          storageTexture: { access: "write-only", format: storageFormat, viewDimension: "2d" },
        },
      ];
      for (let i = 0; i < texCount; i++) {
        entries.push({ binding: 3 + i, visibility: GPU_SHADER_STAGE.COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } });
      }
      for (let s = 0; s < extraSamplerCount; s++) {
        entries.push({ binding: 3 + texCount + s, visibility: GPU_SHADER_STAGE.COMPUTE, sampler: { type: "filtering" } });
      }
      bgl = gpu.device.createBindGroupLayout({ entries });
      customGroup0BglCache.set(cacheKey, bgl);
    }
    return bgl;
  }

  function prepareCustomComputePipelineDesc(
    shaderIndex: number,
    passInputs: Readonly<Record<string, string>>,
    format: OffscreenSurfaceFormat = OFFSCREEN_FORMAT,
    passSamplers?: Readonly<Record<string, PictureSamplerSpec>>,
    declaredWorkgroupSize?: readonly [number, number],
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
    const workgroupSize = declaredWorkgroupSize
      ?? validateWgslComputePass(src, passInputs, undefined, `Shader #${shaderIndex}`, passSamplers).workgroupSize;
    const key = "compute\0" + src + "\0" + sortedNames.join(",") + "\0" + samplerSig + "\0" + (layout ? "1" : "0") + "\0" + fmt + "\0" + workgroupSize[0] + "x" + workgroupSize[1];
    const texDecls = sortedNames.map((name, idx) => "@group(0) @binding(" + (3 + idx) + ") var " + name + ": texture_2d<f32>;").join("\n");
    const samplerDecls = sortedSamplerNames.map((name, sIdx) => {
      const s = samplerSpecs[sIdx]!;
      const u = s.addressModeU ?? s.addressMode ?? "clamp-to-edge";
      const v = s.addressModeV ?? s.addressMode ?? "clamp-to-edge";
      const bindingIdx = 3 + sortedNames.length + sIdx;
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
    const header = wgslComputeShaderHeader(fmt) + commonPrelude + texDecls + (samplerDecls.length > 0 ? "\n" + samplerDecls : "") + paramsDecl;
    const headerLineCount = header.split("\n").length - 1;
    const code = header + src;
    const bgl0 = getCustomComputeGroup0Layout(sortedNames.length, sortedSamplerNames.length, fmt);
    const bgls = layout ? [bgl0, gpu.customGroup1Bgl] : [bgl0];
    const usesSpatialVelocity = wgslShaderUsesSpatialVelocity(src);
    return { key, code, headerLineCount, bgl0, bgls, sortedNames, sortedSamplerNames, samplerSpecs, workgroupSize, usesSpatialVelocity, layout, format: fmt };
  }

  function ensureCustomComputePipeline(
    shaderIndex: number,
    passInputs: Readonly<Record<string, string>>,
    format: OffscreenSurfaceFormat = OFFSCREEN_FORMAT,
    meta?: CustomPipelineMeta,
    passSamplers?: Readonly<Record<string, PictureSamplerSpec>>,
    workgroupSize?: readonly [number, number],
  ): Promise<CustomComputePipelineEntry> {
    const prep = prepareCustomComputePipelineDesc(shaderIndex, passInputs, format, passSamplers, workgroupSize);
    const cached = customComputePipelineCache.get(prep.key);
    if (cached !== undefined) return Promise.resolve(cached);
    const cachedError = customComputePipelineErrors.get(prep.key);
    if (cachedError !== undefined) return Promise.reject(cachedError);
    const inflight = customComputePipelinePromises.get(prep.key);
    if (inflight !== undefined) return inflight;

    const label = formatCustomPipelineLabel(shaderIndex, meta);
    const compilePromise = (async (): Promise<CustomComputePipelineEntry> => {
      gpu.assertAlive(`compile-compute-shader:${label}`);
      const hasScopes = typeof gpu.device.pushErrorScope === "function" && typeof gpu.device.popErrorScope === "function";

      let module!: GpuShaderModule;
      let moduleScopePromise: Promise<GpuError | null> = Promise.resolve(null);
      if (hasScopes) gpu.device.pushErrorScope!("validation");
      try {
        module = gpu.device.createShaderModule({ label: "custom-compute-" + shaderIndex, code: prep.code });
      } finally {
        if (hasScopes) moduleScopePromise = gpu.device.popErrorScope!();
      }
      const [moduleScopeError, compInfo] = await Promise.all([
        moduleScopePromise,
        typeof module.getCompilationInfo === "function" ? module.getCompilationInfo() : Promise.resolve(null),
      ]);
      const compErrors = compInfo?.messages.filter(m => m.type === "error") ?? [];
      if (compErrors.length > 0) {
        throw createFatalGpuRenderError(formatWgslCompilationMessages(compErrors, prep.headerLineCount, label));
      }
      if (moduleScopeError !== null) {
        throw createFatalGpuRenderError(`${label} WebGPU compute shader validation failed: ${moduleScopeError.message}`);
      }

      let pipePromise!: Promise<GpuComputePipeline>;
      let pipeScopePromise: Promise<GpuError | null> = Promise.resolve(null);
      if (hasScopes) gpu.device.pushErrorScope!("validation");
      try {
        const desc: GpuComputePipelineDescriptor = {
          label: "custom-compute-pipe-" + shaderIndex + ":" + prep.format,
          layout: gpu.device.createPipelineLayout({ bindGroupLayouts: prep.bgls }),
          compute: { module, entryPoint: "main" },
        };
        pipePromise = gpu.createComputePipeAsync(desc);
      } finally {
        if (hasScopes) pipeScopePromise = gpu.device.popErrorScope!();
      }
      const [pipeSettled, pipeScopeSettled] = await Promise.allSettled([pipePromise, pipeScopePromise]);
      if (pipeSettled.status === "rejected") {
        const reason = pipeSettled.reason;
        if (reason && typeof reason === "object" && (reason as { readonly code?: unknown }).code === "GPU_DEVICE_LOST") {
          throw reason;
        }
        const msg = reason instanceof Error ? reason.message : String(reason);
        throw createFatalGpuRenderError(`${label} WebGPU compute pipeline creation failed: ${msg}`, { cause: reason });
      }
      if (pipeScopeSettled.status === "fulfilled" && pipeScopeSettled.value !== null) {
        throw createFatalGpuRenderError(`${label} WebGPU compute pipeline validation failed: ${pipeScopeSettled.value.message}`);
      }
      gpu.assertAlive(`compile-compute-shader-complete:${label}`);
      const entry: CustomComputePipelineEntry = {
        pipeline: pipeSettled.value,
        bgl0: prep.bgl0,
        sortedNames: prep.sortedNames,
        sortedSamplerNames: prep.sortedSamplerNames,
        samplerSpecs: prep.samplerSpecs,
        workgroupSize: prep.workgroupSize,
        usesSpatialVelocity: prep.usesSpatialVelocity,
        layout: prep.layout,
        scratchBuf: prep.layout ? new ArrayBuffer(prep.layout.byteLength) : null,
        validatedDispatch: false,
      };
      customComputePipelineCache.set(prep.key, entry);
      return entry;
    })().catch((err: unknown) => {
      const error = err instanceof Error ? err : new Error(String(err));
      if (gpu.isAlive()) {
        if (customComputePipelineErrors.size >= 64) customComputePipelineErrors.clear();
        customComputePipelineErrors.set(prep.key, error);
      }
      throw error;
    }).finally(() => {
      customComputePipelinePromises.delete(prep.key);
    });

    customComputePipelinePromises.set(prep.key, compilePromise);
    return compilePromise;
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
    const key = src + "\0" + sortedNames.join(",") + "\0" + samplerSig + "\0" + (layout ? "1" : "0") + "\0" + fmt;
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
    const bgl0 = getCustomGroup0Layout(sortedNames.length, sortedSamplerNames.length);
    const bgls = layout ? [bgl0, gpu.customGroup1Bgl] : [bgl0];
    const usesSpatialVelocity = wgslShaderUsesSpatialVelocity(src);
    return { key, code, headerLineCount, bgl0, bgls, sortedNames, sortedSamplerNames, samplerSpecs, usesSpatialVelocity, layout, format: fmt };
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
      const hasScopes = typeof gpu.device.pushErrorScope === "function" && typeof gpu.device.popErrorScope === "function";

      // Push/pop error scope synchronously around createShaderModule so concurrent compilations never interleave scopes.
      let module!: GpuShaderModule;
      let moduleScopePromise: Promise<GpuError | null> = Promise.resolve(null);
      if (hasScopes) gpu.device.pushErrorScope!("validation");
      try {
        module = gpu.device.createShaderModule({ label: "custom-shader-" + shaderIndex, code: prep.code });
      } finally {
        if (hasScopes) moduleScopePromise = gpu.device.popErrorScope!();
      }
      const [moduleScopeError, compInfo] = await Promise.all([
        moduleScopePromise,
        typeof module.getCompilationInfo === "function" ? module.getCompilationInfo() : Promise.resolve(null),
      ]);
      const compErrors = compInfo?.messages.filter(m => m.type === "error") ?? [];
      if (compErrors.length > 0) {
        throw createFatalGpuRenderError(formatWgslCompilationMessages(compErrors, prep.headerLineCount, label));
      }
      if (moduleScopeError !== null) {
        throw createFatalGpuRenderError(`${label} WebGPU shader validation failed: ${moduleScopeError.message}`);
      }

      // Push/pop error scope synchronously around layout + pipeline creation dispatch.
      let pipePromise!: Promise<GpuRenderPipeline>;
      let pipeScopePromise: Promise<GpuError | null> = Promise.resolve(null);
      if (hasScopes) gpu.device.pushErrorScope!("validation");
      try {
        const desc: GpuRenderPipelineDescriptor = {
          label: "custom-pipe-" + shaderIndex + ":" + prep.format,
          layout: gpu.device.createPipelineLayout({ bindGroupLayouts: prep.bgls }),
          vertex: { module, entryPoint: "vs_full" },
          fragment: { module, entryPoint: "main", targets: [{ format: prep.format }] },
          primitive: { topology: "triangle-list", cullMode: "none" },
        };
        pipePromise = gpu.createPipeAsync(desc);
      } finally {
        if (hasScopes) pipeScopePromise = gpu.device.popErrorScope!();
      }
      const [pipeSettled, pipeScopeSettled] = await Promise.allSettled([pipePromise, pipeScopePromise]);
      if (pipeSettled.status === "rejected") {
        const reason = pipeSettled.reason;
        if (reason && typeof reason === "object" && (reason as { readonly code?: unknown }).code === "GPU_DEVICE_LOST") {
          throw reason;
        }
        const msg = reason instanceof Error ? reason.message : String(reason);
        throw createFatalGpuRenderError(`${label} WebGPU render pipeline creation failed: ${msg}`, { cause: reason });
      }
      if (pipeScopeSettled.status === "fulfilled" && pipeScopeSettled.value !== null) {
        throw createFatalGpuRenderError(`${label} WebGPU render pipeline validation failed: ${pipeScopeSettled.value.message}`);
      }
      gpu.assertAlive(`compile-shader-complete:${label}`);
      const entry: CustomPipelineEntry = {
        pipeline: pipeSettled.value,
        bgl0: prep.bgl0,
        sortedNames: prep.sortedNames,
        sortedSamplerNames: prep.sortedSamplerNames,
        samplerSpecs: prep.samplerSpecs,
        usesSpatialVelocity: prep.usesSpatialVelocity,
        layout: prep.layout,
        scratchBuf: prep.layout ? new ArrayBuffer(prep.layout.byteLength) : null,
        validatedDraw: false,
      };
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

  function packCustomParams(
    entry: { readonly layout: WgslParamsLayout | null; readonly scratchBuf: ArrayBuffer | null },
    uniforms: Readonly<Record<string, PictureUniformValue>> | undefined,
  ): GpuBufferBinding {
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
    return gpu.writeUniformBytes(u8);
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
          if (pass.kind === "compute") {
            tasks.push(ensureCustomComputePipeline(pass.shader, pass.inputs, passFmt, { nodeId, passId: pass.id }, pass.samplers, pass.workgroupSize));
          } else {
            tasks.push(ensureCustomPipeline(pass.shader, pass.inputs, passFmt, { nodeId, passId: pass.id }, pass.samplers));
          }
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
    const hasValidLut = Boolean(table && table.size <= gpu.maxCubeSize);
    let lutView = gpu.emptyLutView;
    if (hasValidLut && table) {
      let lutEntry = lutTexCache.get(table);
      if (!lutEntry) {
        const tex = gpu.device.createTexture({
          size: [table.size, table.size, table.size],
          dimension: "3d",
          format: "rgba16float",
          usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST,
        });
        gpu.device.queue.writeTexture(
          { texture: tex },
          gpu.packLutRgba16f(table.rgb as Float32Array),
          { bytesPerRow: table.size * 8, rowsPerImage: table.size },
          [table.size, table.size, table.size],
        );
        const ledger = gpu.textureLedger.register({
          bytes: table.size * table.size * table.size * 8,
          evict: () => deleteLutTexture(table),
        });
        lutEntry = { tex, view: tex.createView({ dimension: "3d" }), ledger };
        lutTexCache.set(table, lutEntry);
        gpu.textureLedger.enforceBudget(ledger);
      } else {
        lutEntry.ledger.touch();
      }
      gpu.textureLedger.pinForFrame(lutEntry.ledger);
      lutView = lutEntry.view;
    }

    const corr = gpu.resolveCorrection(prepared);
    const { rgbTransferBuf, rgbTransferF32, rgbTransferI32, rgbTransferU32 } = gpu;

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

    const uBinding = gpu.writeUniformBytes(new Uint8Array(rgbTransferBuf));
    const bg = gpu.device.createBindGroup({
      layout: gpu.bglRgbTransfer,
      entries: [
        { binding: 0, resource: uBinding },
        { binding: 1, resource: gpu.linearSampler },
        { binding: 2, resource: surfView(inputSurf)! },
        { binding: 3, resource: lutView },
        { binding: 4, resource: corr.rowsView },
        { binding: 5, resource: corr.boundaryView },
        { binding: 6, resource: corr.rangesView },
      ],
    });
    gpu.flushPendingClear(inputSurf.view);
    const enc = gpu.ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: graded.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    pass.setViewport(0, 0, width, height, 0, 1);
    pass.setPipeline(gpu.getFullPipeline("rgbTransfer", gradedFmt));
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();

    const tokenParts = `rgb:${inputSurf.contentToken}|t=${transferIndex}|${outFmt}|${isLinearSpace ? 1 : 0}|${inputLinearSpace ? 1 : 0}${override ? `|ov=${JSON.stringify(override)}` : ""}${grain !== 0 ? `|g=${host.grainFrameAt(frame)}` : ""}`;
    if (sharpen === 0 && clarity === 0) {
      graded.contentToken = tokenParts;
      gpu.releaseSurface(inputSurf);
      return graded;
    }

    const sx = width / region.width;
    const sy = height / region.height;
    const fineRadius = Math.max(0.75, Math.min(reference.width * sx, reference.height * sy) / 720);

    const runDetailBlur = (srcView: GpuTextureView, radius: number, scale = 1): CompositorSurface => {
      const bw = scale < 1 ? Math.max(2, Math.round(width * scale)) : width;
      const bh = scale < 1 ? Math.max(2, Math.round(height * scale)) : height;
      const effRadius = radius * (bw / width);
      let inView = srcView;
      let downSurf: CompositorSurface | null = null;
      if (bw !== width || bh !== height) {
        downSurf = gpu.acquireSurface(bw, bh, region, gradedFmt);
        const downTarget = surfTarget(downSurf);
        gpu.clearTarget(downTarget, [0, 0, 0, 0]);
        gpu.drawQuad(downTarget, region, bw, bh, srcView, region, mat4Identity(), 1, null, 0, "none");
        inView = downSurf.view!;
      }
      const tmp = gpu.acquireSurface(bw, bh, region, gradedFmt);
      const dst = gpu.acquireSurface(bw, bh, region, gradedFmt);
      const detailBlurPipe = gpu.getFullPipeline("detailBlur", gradedFmt);
      const unclampedFlag = gradedFmt === FLOAT16_FORMAT ? 1 : 0;
      gpu.detailBlurU[0] = effRadius / bw;
      gpu.detailBlurU[1] = 0;
      gpu.detailBlurU[2] = unclampedFlag;
      gpu.detailBlurU[3] = 0;
      const uX = gpu.writeUniformFloats(gpu.detailBlurU);
      const bgX = gpu.device.createBindGroup({
        layout: gpu.bglU1Tex1Samp,
        entries: [{ binding: 0, resource: uX }, { binding: 1, resource: gpu.linearSampler }, { binding: 2, resource: inView }],
      });
      let pEnc = gpu.ensureEncoder();
      const p1 = pEnc.beginRenderPass({ colorAttachments: [{ view: tmp.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }] });
      p1.setViewport(0, 0, bw, bh, 0, 1);
      p1.setPipeline(detailBlurPipe);
      p1.setBindGroup(0, bgX);
      p1.draw(3);
      p1.end();

      gpu.detailBlurU[0] = 0;
      gpu.detailBlurU[1] = effRadius / bh;
      gpu.detailBlurU[2] = unclampedFlag;
      gpu.detailBlurU[3] = 0;
      const uY = gpu.writeUniformFloats(gpu.detailBlurU);
      const bgY = gpu.device.createBindGroup({
        layout: gpu.bglU1Tex1Samp,
        entries: [{ binding: 0, resource: uY }, { binding: 1, resource: gpu.linearSampler }, { binding: 2, resource: tmp.view! }],
      });
      pEnc = gpu.ensureEncoder();
      const p2 = pEnc.beginRenderPass({ colorAttachments: [{ view: dst.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }] });
      p2.setViewport(0, 0, bw, bh, 0, 1);
      p2.setPipeline(detailBlurPipe);
      p2.setBindGroup(0, bgY);
      p2.draw(3);
      p2.end();

      gpu.releaseSurface(tmp);
      if (downSurf) gpu.releaseSurface(downSurf);
      return dst;
    };

    const coarseScale = (width >= 320 && height >= 180) ? (fineRadius * 4 >= 6 ? 0.25 : 0.5) : 1;
    const fineSurf = sharpen !== 0 ? runDetailBlur(graded.view!, fineRadius, 1) : null;
    const coarseSurf = clarity !== 0 ? runDetailBlur(graded.view!, fineRadius * 4, coarseScale) : null;
    const out = gpu.acquireSurface(width, height, region, outFmt);
    const { detailBuf, detailF32, detailU32 } = gpu;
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
    const uDetail = gpu.writeUniformBytes(new Uint8Array(detailBuf));
    const bgDetail = gpu.device.createBindGroup({
      layout: gpu.bglU1Tex3Samp,
      entries: [
        { binding: 0, resource: uDetail },
        { binding: 1, resource: gpu.linearSampler },
        { binding: 2, resource: graded.view! },
        { binding: 3, resource: fineSurf ? fineSurf.view! : graded.view! },
        { binding: 4, resource: coarseSurf ? coarseSurf.view! : graded.view! },
      ],
    });
    const dEnc = gpu.ensureEncoder();
    const dPass = dEnc.beginRenderPass({
      colorAttachments: [{ view: out.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    dPass.setViewport(0, 0, width, height, 0, 1);
    dPass.setPipeline(gpu.getFullPipeline("detail", outFmt));
    dPass.setBindGroup(0, bgDetail);
    dPass.draw(3);
    dPass.end();

    gpu.releaseSurface(inputSurf);
    gpu.releaseSurface(graded);
    if (fineSurf) gpu.releaseSurface(fineSurf);
    if (coarseSurf) gpu.releaseSurface(coarseSurf);
    out.contentToken = tokenParts;
    return out;
  }

  return {
    ensureCustomPipeline,
    ensureCustomComputePipeline,
    packCustomParams,
    precompileShaders,
    getEvaluator,
    runRgbTransfer,
    invalidateNode(nodeId: string): void {
      evaluatorCache.delete(nodeId);
    },
    clearTables(): void {
      for (const table of [...lutTexCache.keys()]) deleteLutTexture(table);
      gpu.resolveCorrection.clear();
    },
    pruneLive(liveNodeIds: ReadonlySet<string>): void {
      for (const id of [...evaluatorCache.keys()]) if (!liveNodeIds.has(id)) evaluatorCache.delete(id);
    },
    dispose(): void {
      for (const entry of lutTexCache.values()) { entry.ledger.remove(); try { entry.tex.destroy(); } catch {} }
      lutTexCache.clear();
      customPipelineCache.clear();
      customPipelinePromises.clear();
      customPipelineErrors.clear();
      customComputePipelineCache.clear();
      customComputePipelinePromises.clear();
      customComputePipelineErrors.clear();
      customGroup0BglCache.clear();
      evaluatorCache.clear();
    },
  };
}
