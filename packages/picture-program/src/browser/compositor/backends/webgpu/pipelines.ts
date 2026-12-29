import {
  needsUndoBt709Apple,
  type BackendPolicyPlatform,
} from "../../../../backend-policy.js";
import {
  wgslBlit2dSource,
  wgslBlitExternalSource,
  wgslMipDownsampleSource,
} from "../../../../builtin-shaders.js";
import type { PictureRect } from "../../../../picture-space.js";
import type { Mat4 } from "../../../../space-math.js";
import { createFatalGpuRenderError } from "../../../../wgsl-params.js";
import {
  GPU_SHADER_STAGE,
  type GpuBindGroup,
  type GpuBindGroupLayout,
  type GpuBindGroupLayoutEntry,
  type GpuBlendState,
  type GpuBuffer,
  type GpuCompilationMessage,
  type GpuDevice,
  type GpuError,
  type GpuRenderPipeline,
  type GpuRenderPipelineDescriptor,
  type GpuShaderModule,
  type GpuTextureFormat,
  type GpuTextureView,
} from "../../../webgpu-types.js";
import type {
  BackendFragmentProgram,
  BackendPoly3dProgram,
  BackendTexture,
  BackendTextureView,
  BlitBlendMode,
  DrawPoly3dInput,
  FragmentProgramSpec,
  FragmentSamplerBindingSpec,
  Poly3dProgramSpec,
  RunFragmentPassInput,
} from "../../backend-contract.js";
import { packBlitQuadUniforms } from "../../quad-geometry.js";
import { OFFSCREEN_FORMAT, type CompositorSurface, type RenderTarget } from "../../types.js";
import { extractBackendTexture, unwrapView, type WebGpuResources } from "./resources.js";

/**
 * WebGPU shader compilation, validated pipeline creation, mipmap generation,
 * and draw execution primitives (`runFragmentPass`, `drawPoly3d`, `drawQuad`).
 */

type WebGpuFragmentProgram = BackendFragmentProgram & {
  readonly spec: FragmentProgramSpec;
  readonly bgl0: GpuBindGroupLayout;
  readonly pipeline: GpuRenderPipeline;
  readonly externalBgl0: GpuBindGroupLayout | null;
  readonly externalPipeline: GpuRenderPipeline | null;
  readonly samplers: readonly FragmentSamplerBindingSpec[];
};

type WebGpuPoly3dProgram = BackendPoly3dProgram & {
  readonly bgl0: GpuBindGroupLayout;
  readonly pipeline: GpuRenderPipeline;
};

function formatCustomWgslErrors(label: string, headerLineCount: number, messages: readonly GpuCompilationMessage[]): string {
  const details = messages.map(m => {
    const userLine = m.lineNum > headerLineCount ? m.lineNum - headerLineCount : m.lineNum;
    return `${userLine > 0 ? `line ${userLine}:${m.linePos} ` : ""}${m.message}`;
  });
  return `${label}: WGSL shader compilation failed (${details.join("; ")})`;
}

export type WebGpuPipelines = {
  warmStartupPipelines(): Promise<void>;
  compileFragmentProgram(spec: FragmentProgramSpec): BackendFragmentProgram;
  compileFragmentProgramAsync(spec: FragmentProgramSpec): Promise<BackendFragmentProgram>;
  compileFragmentProgramsAsync<T extends readonly FragmentProgramSpec[]>(
    specs: T,
  ): Promise<{ readonly [K in keyof T]: BackendFragmentProgram }>;
  compilePoly3dProgram(spec: Poly3dProgramSpec): BackendPoly3dProgram;
  compilePoly3dProgramAsync(spec: Poly3dProgramSpec): Promise<BackendPoly3dProgram>;
  runFragmentPass(input: RunFragmentPassInput): void;
  drawPoly3d(input: DrawPoly3dInput): void;
  drawQuad(
    target: RenderTarget,
    targetRegion: PictureRect,
    targetW: number,
    targetH: number,
    srcView: BackendTextureView | null,
    quadRect: PictureRect,
    worldMatrix: Mat4,
    opacity: number,
    clipRect: PictureRect | null,
    clipRadius?: number,
    blendMode?: BlitBlendMode,
    uvRect?: readonly [number, number, number, number] | null,
    uvRot?: number,
    externalSource?: VideoFrame | null,
    nearest?: boolean,
  ): void;
  generateMipmaps(target: CompositorSurface | BackendTexture): void;
  dispose(): void;
};

export function createWebGpuPipelines(deps: {
  readonly device: GpuDevice;
  readonly presentationFormat: GpuTextureFormat;
  readonly platform: BackendPolicyPlatform;
  readonly resources: WebGpuResources;
  readonly isAlive: () => boolean;
}): WebGpuPipelines {
  const { device, presentationFormat, platform, resources, isAlive } = deps;

  const blitBlendStates: Record<BlitBlendMode, GpuBlendState | undefined> = {
    over: {
      color: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
      alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
    },
    add: {
      color: { srcFactor: "one", dstFactor: "one", operation: "add" },
      alpha: { srcFactor: "one", dstFactor: "one", operation: "add" },
    },
    max: {
      color: { srcFactor: "one", dstFactor: "one", operation: "max" },
      alpha: { srcFactor: "one", dstFactor: "one", operation: "max" },
    },
    none: undefined,
  };

  const modBlit2d = device.createShaderModule({ label: "blit2d", code: wgslBlit2dSource });
  const modBlitExt = device.createShaderModule({ label: "blitExt", code: wgslBlitExternalSource });
  const modMipDownsample = device.createShaderModule({ label: "mipDownsample", code: wgslMipDownsampleSource });

  const bglBlit2d = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPU_SHADER_STAGE.VERTEX | GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 144 } },
      { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
      { binding: 2, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
    ],
  });
  const bglBlitExt = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPU_SHADER_STAGE.VERTEX | GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
      { binding: 2, visibility: GPU_SHADER_STAGE.FRAGMENT, externalTexture: {} },
    ],
  });
  const bglMipDownsample = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
      { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
    ],
  });
  const customGroup1Bgl = device.createBindGroupLayout({
    entries: [{ binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } }],
  });
  const bglPoly3d = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPU_SHADER_STAGE.VERTEX | GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
      { binding: 2, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
    ],
  });

  const plBlit2d = device.createPipelineLayout({ bindGroupLayouts: [bglBlit2d] });
  const plBlitExt = device.createPipelineLayout({ bindGroupLayouts: [bglBlitExt] });
  const plMipDownsample = device.createPipelineLayout({ bindGroupLayouts: [bglMipDownsample] });
  const plPoly3d = device.createPipelineLayout({ bindGroupLayouts: [bglPoly3d] });

  const createPipeAsync = typeof device.createRenderPipelineAsync === "function"
    ? (desc: GpuRenderPipelineDescriptor): Promise<GpuRenderPipeline> => device.createRenderPipelineAsync!(desc)
    : (desc: GpuRenderPipelineDescriptor): Promise<GpuRenderPipeline> => Promise.resolve(device.createRenderPipeline(desc));

  const blitPipeCache = new Map<string, GpuRenderPipeline>();
  const mipPipeCache = new Map<string, GpuRenderPipeline>();

  function makeBlitPipelineDesc(isExternal: boolean, targetFmt: GpuTextureFormat, blendMode: BlitBlendMode) {
    const mode = blendMode || "over";
    const key = (isExternal ? "ext:" : "2d:") + targetFmt + ":" + mode;
    const module = isExternal ? modBlitExt : modBlit2d;
    const blend = blitBlendStates[mode];
    return {
      key,
      desc: {
        label: "blit-" + key,
        layout: isExternal ? plBlitExt : plBlit2d,
        vertex: { module, entryPoint: "vs_blit" },
        fragment: { module, entryPoint: "fs_blit", targets: [{ format: targetFmt, ...(blend ? { blend } : {}) }] },
        primitive: { topology: "triangle-list" as const, cullMode: "none" as const },
      },
    };
  }

  function getBlitPipeline(isExternal: boolean, targetFmt: GpuTextureFormat, blendMode: BlitBlendMode): GpuRenderPipeline {
    const mode = blendMode || "over";
    const key = (isExternal ? "ext:" : "2d:") + targetFmt + ":" + mode;
    let pipe = blitPipeCache.get(key);
    if (!pipe) {
      pipe = device.createRenderPipeline(makeBlitPipelineDesc(isExternal, targetFmt, mode).desc);
      blitPipeCache.set(key, pipe);
    }
    return pipe;
  }

  function getMipPipeline(fmt: GpuTextureFormat): GpuRenderPipeline {
    let pipe = mipPipeCache.get(fmt);
    if (!pipe) {
      pipe = device.createRenderPipeline({
        label: "mipDownsample:" + fmt,
        layout: plMipDownsample,
        vertex: { module: modMipDownsample, entryPoint: "vs_full" },
        fragment: { module: modMipDownsample, entryPoint: "fs_mip_downsample", targets: [{ format: fmt }] },
        primitive: { topology: "triangle-list", cullMode: "none" },
      });
      mipPipeCache.set(fmt, pipe);
    }
    return pipe;
  }

  async function warmStartupPipelines(): Promise<void> {
    const hotBlitSpecs = [
      makeBlitPipelineDesc(false, OFFSCREEN_FORMAT, "over"),
      makeBlitPipelineDesc(false, OFFSCREEN_FORMAT, "none"),
      makeBlitPipelineDesc(true, OFFSCREEN_FORMAT, "over"),
      ...(presentationFormat !== OFFSCREEN_FORMAT ? [
        makeBlitPipelineDesc(false, presentationFormat, "over"),
        makeBlitPipelineDesc(true, presentationFormat, "none"),
      ] : []),
    ];
    const warmPipes = await Promise.all([
      ...hotBlitSpecs.map(s => createPipeAsync(s.desc)),
      createPipeAsync({
        label: "mipDownsample:" + OFFSCREEN_FORMAT,
        layout: plMipDownsample,
        vertex: { module: modMipDownsample, entryPoint: "vs_full" },
        fragment: { module: modMipDownsample, entryPoint: "fs_mip_downsample", targets: [{ format: OFFSCREEN_FORMAT }] },
        primitive: { topology: "triangle-list", cullMode: "none" },
      }),
    ]);
    for (let i = 0; i < hotBlitSpecs.length; i++) {
      blitPipeCache.set(hotBlitSpecs[i]!.key, warmPipes[i]!);
    }
    mipPipeCache.set(OFFSCREEN_FORMAT, warmPipes[hotBlitSpecs.length]!);
  }

  async function createValidatedShaderModule(input: {
    readonly label: string;
    readonly code: string;
    readonly failurePrefix: string;
    readonly headerLineCount?: number;
  }): Promise<GpuShaderModule> {
    const hasScopes = typeof device.pushErrorScope === "function" && typeof device.popErrorScope === "function";
    let module!: GpuShaderModule;
    let scopePromise: Promise<GpuError | null> = Promise.resolve(null);
    if (hasScopes) device.pushErrorScope!("validation");
    try {
      module = device.createShaderModule({ label: input.label, code: input.code });
    } finally {
      if (hasScopes) scopePromise = device.popErrorScope!();
    }
    const [scopeError, info] = await Promise.all([
      scopePromise,
      typeof module.getCompilationInfo === "function" ? module.getCompilationInfo() : Promise.resolve(null),
    ]);
    const errors = info?.messages?.filter(m => m.type === "error") ?? [];
    if (errors.length > 0) {
      if (input.headerLineCount !== undefined) {
        throw createFatalGpuRenderError(formatCustomWgslErrors(input.failurePrefix, input.headerLineCount, errors));
      }
      const detail = errors.map(e => `${e.lineNum > 0 ? `L${e.lineNum}:${e.linePos} ` : ""}${e.message}`).join("; ");
      throw createFatalGpuRenderError(`${input.failurePrefix} failed WGSL compilation: ${detail}`);
    }
    if (scopeError !== null) {
      throw createFatalGpuRenderError(`${input.failurePrefix} validation failed: ${scopeError.message}`);
    }
    return module;
  }

  async function createValidatedPipeline<T>(input: {
    readonly failurePrefix: string;
    readonly create: () => Promise<T>;
  }): Promise<T> {
    const hasScopes = typeof device.pushErrorScope === "function" && typeof device.popErrorScope === "function";
    let pipePromise!: Promise<T>;
    let scopePromise: Promise<GpuError | null> = Promise.resolve(null);
    if (hasScopes) device.pushErrorScope!("validation");
    try {
      pipePromise = input.create();
    } finally {
      if (hasScopes) scopePromise = device.popErrorScope!();
    }
    const [pipeSettled, scopeSettled] = await Promise.allSettled([pipePromise, scopePromise]);
    if (pipeSettled.status === "rejected") {
      const reason = pipeSettled.reason;
      if (reason && typeof reason === "object" && (reason as { readonly code?: unknown }).code === "GPU_DEVICE_LOST") {
        throw reason;
      }
      const msg = reason instanceof Error ? reason.message : String(reason);
      throw createFatalGpuRenderError(`${input.failurePrefix} creation failed: ${msg}`, { cause: reason });
    }
    if (scopeSettled.status === "fulfilled" && scopeSettled.value !== null) {
      throw createFatalGpuRenderError(`${input.failurePrefix} validation failed: ${scopeSettled.value.message}`);
    }
    return pipeSettled.value;
  }

  function buildFragmentBgl0(spec: FragmentProgramSpec, useExternal: boolean): GpuBindGroupLayout {
    const entries: GpuBindGroupLayoutEntry[] = [];
    if (spec.hasUniform0) {
      entries.push({
        binding: 0,
        visibility: GPU_SHADER_STAGE.VERTEX | GPU_SHADER_STAGE.FRAGMENT,
        buffer: { type: "uniform" },
      });
    }
    if (spec.samplers) {
      for (const s of spec.samplers) {
        entries.push({
          binding: s.binding,
          visibility: GPU_SHADER_STAGE.FRAGMENT,
          sampler: { type: "filtering" },
        });
      }
    }
    const extBinding = spec.externalTextureBinding ?? 2;
    for (const t of spec.textures) {
      if (useExternal && t.binding === extBinding) {
        entries.push({
          binding: t.binding,
          visibility: GPU_SHADER_STAGE.FRAGMENT,
          externalTexture: {},
        });
      } else {
        entries.push({
          binding: t.binding,
          visibility: GPU_SHADER_STAGE.FRAGMENT,
          texture: {
            sampleType: t.sampleType ?? "float",
            viewDimension: t.dimension ?? "2d",
          },
        });
      }
    }
    return device.createBindGroupLayout({ entries });
  }

  function buildFragmentPipelineDesc(
    spec: FragmentProgramSpec,
    module: GpuShaderModule,
    bgl0: GpuBindGroupLayout,
    suffix = "",
  ): GpuRenderPipelineDescriptor {
    const blend = blitBlendStates[spec.blend ?? "none"];
    return {
      label: spec.label + suffix,
      layout: device.createPipelineLayout({
        bindGroupLayouts: spec.hasUniform1 ? [bgl0, customGroup1Bgl] : [bgl0],
      }),
      vertex: { module, entryPoint: spec.vsEntry ?? "vs_full" },
      fragment: {
        module,
        entryPoint: spec.fsEntry,
        targets: [{ format: spec.format as GpuTextureFormat, ...(blend ? { blend } : {}) }],
      },
      primitive: { topology: "triangle-list", cullMode: "none" },
    };
  }

  function compileFragmentProgram(spec: FragmentProgramSpec): BackendFragmentProgram {
    const bgl0 = buildFragmentBgl0(spec, false);
    const mod = device.createShaderModule({ label: spec.label, code: spec.wgsl });
    const pipeline = device.createRenderPipeline(buildFragmentPipelineDesc(spec, mod, bgl0));
    let externalBgl0: GpuBindGroupLayout | null = null;
    let externalPipeline: GpuRenderPipeline | null = null;
    if (spec.externalWgsl) {
      externalBgl0 = buildFragmentBgl0(spec, true);
      const extMod = device.createShaderModule({ label: spec.label + ":ext", code: spec.externalWgsl });
      externalPipeline = device.createRenderPipeline(buildFragmentPipelineDesc(spec, extMod, externalBgl0, ":ext"));
    }
    const prog: WebGpuFragmentProgram = {
      label: spec.label,
      format: spec.format,
      spec,
      bgl0,
      pipeline,
      externalBgl0,
      externalPipeline,
      samplers: spec.samplers ?? [],
    };
    return prog;
  }

  async function compileFragmentProgramAsync(spec: FragmentProgramSpec): Promise<BackendFragmentProgram> {
    const bgl0 = buildFragmentBgl0(spec, false);
    const mod = await createValidatedShaderModule({
      label: spec.label,
      code: spec.wgsl,
      failurePrefix: spec.label,
      ...(spec.headerLineCount !== undefined ? { headerLineCount: spec.headerLineCount } : {}),
    });
    const pipeline = await createValidatedPipeline({
      failurePrefix: spec.label,
      create: () => createPipeAsync(buildFragmentPipelineDesc(spec, mod, bgl0)),
    });
    let externalBgl0: GpuBindGroupLayout | null = null;
    let externalPipeline: GpuRenderPipeline | null = null;
    if (spec.externalWgsl) {
      externalBgl0 = buildFragmentBgl0(spec, true);
      const extMod = await createValidatedShaderModule({
        label: spec.label + ":ext",
        code: spec.externalWgsl,
        failurePrefix: spec.label + ":ext",
      });
      externalPipeline = await createValidatedPipeline({
        failurePrefix: spec.label + ":ext",
        create: () => createPipeAsync(buildFragmentPipelineDesc(spec, extMod, externalBgl0!, ":ext")),
      });
    }
    const prog: WebGpuFragmentProgram = {
      label: spec.label,
      format: spec.format,
      spec,
      bgl0,
      pipeline,
      externalBgl0,
      externalPipeline,
      samplers: spec.samplers ?? [],
    };
    return prog;
  }

  async function compileFragmentProgramsAsync<T extends readonly FragmentProgramSpec[]>(
    specs: T,
  ): Promise<{ readonly [K in keyof T]: BackendFragmentProgram }> {
    return (await Promise.all(specs.map(spec => compileFragmentProgramAsync(spec)))) as unknown as {
      readonly [K in keyof T]: BackendFragmentProgram;
    };
  }

  function buildPoly3dPipelineDesc(spec: Poly3dProgramSpec, module: GpuShaderModule): GpuRenderPipelineDescriptor {
    const blend = blitBlendStates[spec.blend];
    return {
      label: spec.label,
      layout: plPoly3d,
      vertex: {
        module,
        entryPoint: spec.vsEntry,
        buffers: [{
          arrayStride: spec.vertexStrideFloats * 4,
          attributes: spec.attributes.map(a => ({
            shaderLocation: a.shaderLocation,
            offset: a.offsetFloats * 4,
            format: a.format,
          })),
        }],
      },
      fragment: {
        module,
        entryPoint: spec.fsEntry,
        targets: [{ format: spec.format as GpuTextureFormat, ...(blend ? { blend } : {}) }],
      },
      primitive: { topology: "triangle-list", cullMode: "none" },
    };
  }

  function compilePoly3dProgram(spec: Poly3dProgramSpec): BackendPoly3dProgram {
    const mod = device.createShaderModule({ label: spec.label, code: spec.wgsl });
    const pipeline = device.createRenderPipeline(buildPoly3dPipelineDesc(spec, mod));
    const prog: WebGpuPoly3dProgram = {
      label: spec.label,
      format: spec.format,
      bgl0: bglPoly3d,
      pipeline,
    };
    return prog;
  }

  async function compilePoly3dProgramAsync(spec: Poly3dProgramSpec): Promise<BackendPoly3dProgram> {
    const mod = await createValidatedShaderModule({
      label: spec.label,
      code: spec.wgsl,
      failurePrefix: spec.label,
    });
    const pipeline = await createValidatedPipeline({
      failurePrefix: spec.label,
      create: () => createPipeAsync(buildPoly3dPipelineDesc(spec, mod)),
    });
    const prog: WebGpuPoly3dProgram = {
      label: spec.label,
      format: spec.format,
      bgl0: bglPoly3d,
      pipeline,
    };
    return prog;
  }

  function runFragmentPass(input: RunFragmentPassInput): void {
    const prog = input.program as WebGpuFragmentProgram;
    let hasExternal = false;
    for (const tb of input.textures) {
      if ("externalVideo" in tb) {
        hasExternal = true;
      } else {
        resources.flushPendingClearRaw(unwrapView(tb.view));
      }
    }
    const useExternal = hasExternal && prog.externalPipeline !== null && prog.externalBgl0 !== null;
    if (hasExternal && !useExternal) {
      throw createFatalGpuRenderError(
        `WebGPU fragment program "${prog.spec.label}" received an externalVideo binding without an externalWgsl pipeline.`,
      );
    }
    const entries: { readonly binding: number; readonly resource: unknown }[] = [];
    if (prog.spec.hasUniform0) {
      const uData = input.uniforms0 ?? new Float32Array(4);
      entries.push({ binding: 0, resource: resources.writeUniformData(uData) });
    }
    for (const s of prog.samplers) {
      entries.push({ binding: s.binding, resource: resources.resolveSampler(s.spec) });
    }
    for (const tb of input.textures) {
      if ("externalVideo" in tb) {
        entries.push({
          binding: tb.binding,
          resource: device.importExternalTexture({ source: tb.externalVideo }),
        });
      } else {
        entries.push({ binding: tb.binding, resource: unwrapView(tb.view) });
      }
    }
    const bg0 = device.createBindGroup({
      layout: useExternal ? prog.externalBgl0! : prog.bgl0,
      entries: entries as Parameters<GpuDevice["createBindGroup"]>[0]["entries"],
    });
    let bg1: GpuBindGroup | null = null;
    if (prog.spec.hasUniform1) {
      const u1Data = input.uniforms1 ?? new Uint8Array(16);
      bg1 = device.createBindGroup({
        layout: customGroup1Bgl,
        entries: [{ binding: 0, resource: resources.writeUniformData(u1Data) }],
      });
    }
    const dstView = unwrapView(input.target.view);
    let loadOp: "clear" | "load" = "load";
    let clearRgba: readonly [number, number, number, number] | null = null;
    if (input.clear) {
      resources.deletePendingClear(dstView);
      loadOp = "clear";
      clearRgba = input.clear;
    } else if (input.consumePendingClear) {
      const pending = resources.consumePendingClear(dstView);
      if (pending) {
        loadOp = "clear";
        clearRgba = pending;
      }
    } else {
      resources.flushPendingClearRaw(dstView);
    }
    const enc = resources.ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{
        view: dstView,
        ...(loadOp === "clear" && clearRgba
          ? { loadOp: "clear" as const, clearValue: { r: clearRgba[0], g: clearRgba[1], b: clearRgba[2], a: clearRgba[3] } }
          : { loadOp: "load" as const }),
        storeOp: "store",
      }],
    });
    pass.setViewport(0, 0, input.width, input.height, 0, 1);
    pass.setPipeline(useExternal ? prog.externalPipeline! : prog.pipeline);
    pass.setBindGroup(0, bg0);
    if (bg1) pass.setBindGroup(1, bg1);
    pass.draw(3);
    pass.end();
    if (hasExternal && !input.deferFlush) resources.flush();
  }

  function drawPoly3d(input: DrawPoly3dInput): void {
    const prog = input.program as WebGpuPoly3dProgram;
    if (input.items.length === 0) return;
    for (const item of input.items) {
      resources.flushPendingClearRaw(unwrapView(item.texture));
    }
    const vBuf = resources.writeVertexFloats(input.vertices);
    const dstView = unwrapView(input.target.view);
    let loadOp: "clear" | "load" = "load";
    let clearRgba: readonly [number, number, number, number] | null = null;
    if (input.clear) {
      resources.deletePendingClear(dstView);
      loadOp = "clear";
      clearRgba = input.clear;
    } else if (input.consumePendingClear) {
      const pending = resources.consumePendingClear(dstView);
      if (pending) {
        loadOp = "clear";
        clearRgba = pending;
      }
    } else {
      resources.flushPendingClearRaw(dstView);
    }
    const enc = resources.ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{
        view: dstView,
        ...(loadOp === "clear" && clearRgba
          ? { loadOp: "clear" as const, clearValue: { r: clearRgba[0], g: clearRgba[1], b: clearRgba[2], a: clearRgba[3] } }
          : { loadOp: "load" as const }),
        storeOp: "store",
      }],
    });
    pass.setViewport(0, 0, input.width, input.height, 0, 1);
    pass.setPipeline(prog.pipeline);
    pass.setVertexBuffer(0, vBuf.buffer, vBuf.offset);
    for (const item of input.items) {
      const uBinding = resources.writeUniformFloats(item.uniforms);
      const bg = device.createBindGroup({
        layout: prog.bgl0,
        entries: [
          { binding: 0, resource: uBinding },
          { binding: 1, resource: resources.mipSampler },
          { binding: 2, resource: unwrapView(item.texture) },
        ],
      });
      pass.setBindGroup(0, bg);
      pass.draw(item.vertCount, 1, item.firstVert, 0);
    }
    pass.end();
  }

  const blitBindGroupCache = new WeakMap<GpuTextureView, Map<GpuBuffer, GpuBindGroup>>();
  const blitNearestBindGroupCache = new WeakMap<GpuTextureView, Map<GpuBuffer, GpuBindGroup>>();
  function getBlit2dBindGroup(buf: GpuBuffer, srcView: GpuTextureView, nearest = false): GpuBindGroup {
    const cache = nearest ? blitNearestBindGroupCache : blitBindGroupCache;
    let byBuf = cache.get(srcView);
    if (!byBuf) {
      byBuf = new Map();
      cache.set(srcView, byBuf);
    }
    let bg = byBuf.get(buf);
    if (!bg) {
      bg = device.createBindGroup({
        layout: bglBlit2d,
        entries: [
          { binding: 0, resource: { buffer: buf, offset: 0, size: 144 } },
          { binding: 1, resource: nearest ? resources.nearestSampler : resources.mipSampler },
          { binding: 2, resource: srcView },
        ],
      });
      byBuf.set(buf, bg);
    }
    return bg;
  }

  const blitU = new Float32Array(36);

  function drawQuad(
    target: RenderTarget,
    targetRegion: PictureRect,
    targetW: number,
    targetH: number,
    srcView: BackendTextureView | null,
    quadRect: PictureRect,
    worldMatrix: Mat4,
    opacity: number,
    clipRect: PictureRect | null,
    clipRadius = 0,
    blendMode: BlitBlendMode = "over",
    uvRect: readonly [number, number, number, number] | null = null,
    uvRot = 0,
    externalSource: VideoFrame | null = null,
    nearest = false,
  ): void {
    const isExternal = externalSource !== null;
    packBlitQuadUniforms(blitU, {
      targetRegion,
      targetW,
      targetH,
      quadRect,
      worldMatrix,
      opacity,
      clipRect,
      clipRadius,
      blendMode,
      uvRect,
      uvRot,
      undoBt709Apple: externalSource !== null && needsUndoBt709Apple(externalSource, "webgpu", platform),
    });

    const rawSrcView = srcView ? unwrapView(srcView) : null;
    if (rawSrcView) resources.flushPendingClearRaw(rawSrcView);
    const uBinding = resources.writeUniformFloats(blitU);
    const pipe = getBlitPipeline(isExternal, target.format as GpuTextureFormat, blendMode);
    const bg = isExternal
      ? device.createBindGroup({
          layout: bglBlitExt,
          entries: [
            { binding: 0, resource: uBinding },
            { binding: 1, resource: resources.linearSampler },
            { binding: 2, resource: device.importExternalTexture({ source: externalSource }) },
          ],
        })
      : getBlit2dBindGroup(uBinding.buffer, rawSrcView!, nearest);
    const dstView = unwrapView(target.view);
    const pendingClear = resources.consumePendingClear(dstView);
    let active = resources.getActivePass();
    if (pendingClear || !active.pass || active.view !== dstView) {
      resources.endActivePass();
      const enc = resources.ensureRawEncoder();
      const pass = enc.beginRenderPass({
        colorAttachments: [{
          view: dstView,
          ...(pendingClear
            ? { clearValue: { r: pendingClear[0], g: pendingClear[1], b: pendingClear[2], a: pendingClear[3] }, loadOp: "clear" as const }
            : { loadOp: "load" as const }),
          storeOp: "store",
        }],
      });
      resources.setActivePass(pass, dstView, -1, -1);
      active = resources.getActivePass();
    }
    const pass = active.pass!;
    if (active.width !== targetW || active.height !== targetH) {
      pass.setViewport(0, 0, targetW, targetH, 0, 1);
      resources.setActivePass(pass, dstView, targetW, targetH);
    }
    pass.setPipeline(pipe);
    if (isExternal) {
      pass.setBindGroup(0, bg);
    } else {
      pass.setBindGroup(0, bg, [uBinding.offset]);
    }
    pass.draw(6);
    if (isExternal) resources.flush();
  }

  function generateMipmaps(target: CompositorSurface | BackendTexture): void {
    const bt = extractBackendTexture(target);
    if (!bt || bt.mipLevelCount <= 1 || !isAlive()) return;
    if (bt.rawRenderView) resources.flushPendingClearRaw(bt.rawRenderView);
    const enc = resources.ensureEncoder();
    const pipe = getMipPipeline(bt.format as GpuTextureFormat);
    let prevView = bt.rawRenderView ?? bt.raw.createView({ baseMipLevel: 0, mipLevelCount: 1 });
    let mw = bt.width;
    let mh = bt.height;
    for (let level = 1; level < bt.mipLevelCount; level++) {
      mw = Math.max(1, mw >> 1);
      mh = Math.max(1, mh >> 1);
      const dstView = bt.raw.createView({ baseMipLevel: level, mipLevelCount: 1 });
      const bg = device.createBindGroup({
        layout: bglMipDownsample,
        entries: [
          { binding: 0, resource: resources.linearSampler },
          { binding: 1, resource: prevView },
        ],
      });
      const pass = enc.beginRenderPass({
        colorAttachments: [{ view: dstView, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
      });
      pass.setViewport(0, 0, mw, mh, 0, 1);
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bg);
      pass.draw(3);
      pass.end();
      prevView = dstView;
    }
  }

  function dispose(): void {
    blitPipeCache.clear();
    mipPipeCache.clear();
  }

  return {
    warmStartupPipelines,
    compileFragmentProgram,
    compileFragmentProgramAsync,
    compileFragmentProgramsAsync,
    compilePoly3dProgram,
    compilePoly3dProgramAsync,
    runFragmentPass,
    drawPoly3d,
    drawQuad,
    generateMipmaps,
    dispose,
  };
}
