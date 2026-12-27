import type { PictureRect } from "../../../../picture-space.js";
import { mat4Identity, mat4Multiply, mat4Ortho, type Mat4 } from "../../../../space-math.js";
import {
  wgslBlitExternalSource,
  wgslVideoNormExternalSource,
} from "../../../../webgpu-shaders.js";
import { createCorrectionTextures } from "../../../rgb-correction.js";
import {
  GPU_BUFFER_USAGE,
  GPU_MAP_MODE,
  GPU_SHADER_STAGE,
  GPU_TEXTURE_USAGE,
  getNavigatorGpu,
  getWebGpuContext,
  type GpuAdapter,
  type GpuBindGroup,
  type GpuBindGroupEntry,
  type GpuBindGroupLayout,
  type GpuBindGroupLayoutEntry,
  type GpuBlendState,
  type GpuBuffer,
  type GpuBufferBinding,
  type GpuCanvasContext,
  type GpuCommandEncoder,
  type GpuDestroyable,
  type GpuDevice,
  type GpuExternalTexture,
  type GpuRenderPassEncoder,
  type GpuRenderPipeline,
  type GpuRenderPipelineDescriptor,
  type GpuShaderModule,
  type GpuTexture,
  type GpuTextureFormat,
  type GpuTextureView,
} from "../../../webgpu-types.js";
import {
  computeMipLevelCount,
  isOpaqueVideoSource,
  needsUndoBt709Apple,
  packLutRgba16f,
  surfTex,
  surfView,
  type BackendCustomPipeline,
  type BackendLut3d,
  type BackendPersistentTexture,
  type BackendResource,
  type BackendTexture,
  type BackendTextureFormat,
  type BackendTextureView,
  type BlitBlendMode,
  type CompositorBackend,
  type CustomShaderPrep,
  type FullPipelineName,
  type PackSurface,
  type PictureCstPlan,
  type Poly3dDrawItem,
  type TextureLedgerHandle,
  type VideoColorRemap,
} from "../../backend-contract.js";
import {
  BUILTIN_BLIT_2D_PIPELINE,
  BUILTIN_FULL_PIPELINE_SPECS,
  BUILTIN_POLY_3D_PIPELINE,
  type BuiltinBindLayoutKind,
} from "../../builtin-pipelines.js";
import { createTextureLedger } from "../../texture-ledger.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  createDeviceLostError,
  type CompositorHostDeps,
  type CompositorRenderStats,
  type CompositorSurface,
  type GpuInfo,
  type OffscreenSurfaceFormat,
  type RenderTarget,
  type UploadTextureEntry,
  type VideoSourceLike,
} from "../../types.js";

/**
 * Isolated native WebGPU compositor backend.
 *
 * Single owner of all native `GPUDevice` / `GPUCommandEncoder` / `GPUBindGroup` / `GPUExternalTexture`
 * execution. Zero WebGL or shader-translator imports; executes identically to the original native
 * WebGPU compositor path.
 */

type UniformChunk = {
  readonly gpuBuf: GpuBuffer;
  readonly cpu: Uint8Array;
  offset: number;
};

type ReadbackSlot = {
  buf: GpuBuffer | null;
  byteLength: number;
  bytesPerRow: number;
  width: number;
  height: number;
  mapPromise: Promise<void> | null;
};

type WebGpuCustomPipelineInternal = BackendCustomPipeline & {
  readonly pipeline: GpuRenderPipeline;
  readonly bgl0: GpuBindGroupLayout;
};

type CanvasInputEntry =
  | {
      readonly mode: "webgpu";
      ownerNodeId: string;
      readonly canvas: OffscreenCanvas;
      readonly ctx: GpuCanvasContext;
      width: number;
      height: number;
    }
  | {
      readonly mode: "2d";
      ownerNodeId: string;
      readonly canvas: OffscreenCanvas;
      readonly ctx: OffscreenCanvasRenderingContext2D;
      staging: GpuBuffer | null;
      stagingBytes: number;
      imageData: ImageData | null;
      width: number;
      height: number;
    };

export type CreateWebGpuBackendOptions = {
  readonly preacquiredAdapter?: GpuAdapter | null;
  readonly usedFallbackRequest?: boolean;
  readonly backendReason?: string;
};

export async function createWebGpuBackend(
  canvas: OffscreenCanvas,
  onDeviceLost: ((reason: string) => void) | null,
  host: CompositorHostDeps,
  options?: CreateWebGpuBackendOptions,
): Promise<CompositorBackend> {
  const gpu = getNavigatorGpu();
  if (!gpu) {
    throw new Error("WebGPU (navigator.gpu) is unavailable in this browser context (requires a Secure Context and WebGPU-capable browser).");
  }
  let adapter: GpuAdapter | null = options?.preacquiredAdapter ?? null;
  let usedFallbackRequest = Boolean(options?.usedFallbackRequest);
  if (!adapter) {
    adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
    usedFallbackRequest = false;
    if (!adapter) {
      adapter = await gpu.requestAdapter({ forceFallbackAdapter: true });
      usedFallbackRequest = true;
    }
  }
  if (!adapter) {
    throw new Error("Failed to acquire a WebGPU adapter.");
  }
  const adapterInfo = adapter.info ?? {};
  const desc = [adapterInfo.description, adapterInfo.device, adapterInfo.architecture, adapterInfo.vendor].filter(Boolean).join(" ");
  const isFallback = Boolean(
    usedFallbackRequest
    || adapter.isFallbackAdapter
    || /swiftshader|llvmpipe|softpipe|basic render|warp|cpu/i.test(desc),
  );
  const vendor = adapterInfo.vendor || "";
  const renderer = adapterInfo.description || adapterInfo.device || adapterInfo.architecture || adapterInfo.vendor || "WebGPU";
  const backendReason = options?.backendReason ?? "webgpu-default";

  const desiredLimits: Record<string, number> = {};
  if (adapter.limits) {
    if (adapter.limits.maxTextureDimension2D) {
      desiredLimits.maxTextureDimension2D = Math.min(8192, adapter.limits.maxTextureDimension2D);
    }
    if (adapter.limits.maxBufferSize) {
      desiredLimits.maxBufferSize = Math.min(256 * 1024 * 1024, adapter.limits.maxBufferSize);
    }
  }
  let device: GpuDevice;
  try {
    device = await adapter.requestDevice({ requiredLimits: desiredLimits });
  } catch {
    device = await adapter.requestDevice();
  }

  const forceOffscreen = Boolean(
    (globalThis as unknown as { readonly __hypitForceWebGpuOffscreenReadback?: boolean }).__hypitForceWebGpuOffscreenReadback === true,
  );
  const ua = typeof navigator !== "undefined" ? (navigator.userAgent || "") : "";
  const plat = typeof navigator !== "undefined"
    ? ((navigator as { readonly userAgentData?: { readonly platform?: string }; readonly platform?: string }).userAgentData?.platform ?? navigator.platform ?? "")
    : "";
  const isLinux = /linux/i.test(plat) || /linux/i.test(ua);
  const brokenCanvasSwapchain = forceOffscreen || (isFallback && isLinux);
  const brokenCopyExternalImage = brokenCanvasSwapchain;

  const presentationFormat: GpuTextureFormat = typeof gpu.getPreferredCanvasFormat === "function"
    ? gpu.getPreferredCanvasFormat()
    : "bgra8unorm";
  const ctx = brokenCanvasSwapchain ? null : getWebGpuContext(canvas);
  if (!brokenCanvasSwapchain) {
    if (!ctx) {
      try { device.destroy(); } catch {}
      throw new Error("Failed to acquire WebGPU canvas context.");
    }
    ctx.configure({
      device,
      format: presentationFormat,
      alphaMode: "premultiplied",
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.COPY_SRC,
    });
  }

  let disposed = false;
  let deviceLost = false;
  if (typeof device.addEventListener === "function") {
    device.addEventListener("uncapturederror", event => {
      try {
        const err = event?.error as { readonly message?: string } | undefined;
        console.error("[hypit:webgpu] uncaptured error:", err?.message || String(err || event));
      } catch {}
    });
  }
  void device.lost.then(info => {
    deviceLost = true;
    if (!disposed && typeof onDeviceLost === "function") {
      onDeviceLost(info?.message || info?.reason || "device-lost");
    }
  });

  const maxTexSize = Math.min(8192, device.limits?.maxTextureDimension2D || 4096);
  const maxCubeSize = Math.min(256, device.limits?.maxTextureDimension3D || 64);
  const uniformAlign = Math.max(256, device.limits?.minUniformBufferOffsetAlignment || 256);

  const stats = {
    leafRasterizations: 0,
    float16Surfaces: 0,
    canvasInputCpuReadbacks: 0,
    temporalShutterFastDraws: 0,
    temporalShutterBypassed: 0,
    temporalInvariantHits: 0,
    space3dFastDraws: 0,
    space3dBspDraws: 0,
    fusedColorTransferPasses: 0,
    fusedClearPasses: 0,
    directSurfaceHandoffs: 0,
    builtinEvaluatorCalls: 0,
  };

  function isAlive(): boolean {
    return !disposed && !deviceLost;
  }
  function assertAlive(stage: string): void {
    if (!isAlive()) throw createDeviceLostError(stage);
  }

  const linearSampler = device.createSampler({
    magFilter: "linear",
    minFilter: "linear",
    addressModeU: "clamp-to-edge",
    addressModeV: "clamp-to-edge",
    addressModeW: "clamp-to-edge",
  });
  const mipSampler = device.createSampler({
    magFilter: "linear",
    minFilter: "linear",
    mipmapFilter: "linear",
    addressModeU: "clamp-to-edge",
    addressModeV: "clamp-to-edge",
    addressModeW: "clamp-to-edge",
    maxAnisotropy: 8,
  });

  const pendingDestroy: GpuDestroyable[] = [];
  const pendingClears = new Map<GpuTextureView, readonly [number, number, number, number]>();
  let currentEncoder: GpuCommandEncoder | null = null;
  let activePass: GpuRenderPassEncoder | null = null;
  let activePassView: GpuTextureView | null = null;
  let activePassW = -1;
  let activePassH = -1;

  function destroyResource(res: BackendResource | null | undefined): void {
    if (!res) return;
    if (currentEncoder) pendingDestroy.push(res);
    else { try { res.destroy(); } catch {} }
  }

  const UNIFORM_CHUNK_SIZE = 256 * 1024;
  const uniformChunks: UniformChunk[] = [];
  let activeChunkIdx = 0;
  function allocUniformChunk(): UniformChunk {
    const gpuBuf = device.createBuffer({
      size: UNIFORM_CHUNK_SIZE,
      usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
    });
    return { gpuBuf, cpu: new Uint8Array(UNIFORM_CHUNK_SIZE), offset: 0 };
  }
  uniformChunks.push(allocUniformChunk());

  function writeUniformBytes(bytes: Uint8Array): GpuBufferBinding {
    const len = bytes.byteLength;
    const aligned = Math.ceil(Math.max(16, len) / uniformAlign) * uniformAlign;
    let chunk = uniformChunks[activeChunkIdx]!;
    if (chunk.offset + aligned > UNIFORM_CHUNK_SIZE) {
      activeChunkIdx += 1;
      if (activeChunkIdx >= uniformChunks.length) uniformChunks.push(allocUniformChunk());
      chunk = uniformChunks[activeChunkIdx]!;
      chunk.offset = 0;
    }
    const off = chunk.offset;
    chunk.cpu.set(bytes, off);
    chunk.offset += aligned;
    return { buffer: chunk.gpuBuf, offset: off, size: Math.max(16, Math.ceil(len / 16) * 16) };
  }
  function writeUniformFloats(f32: Float32Array): GpuBufferBinding {
    return writeUniformBytes(new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength));
  }

  const VERTEX_CHUNK_SIZE = 256 * 1024;
  const vertexChunks: UniformChunk[] = [];
  let activeVertexChunkIdx = 0;
  function allocVertexChunk(): UniformChunk {
    const gpuBuf = device.createBuffer({
      size: VERTEX_CHUNK_SIZE,
      usage: GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.COPY_DST,
    });
    return { gpuBuf, cpu: new Uint8Array(VERTEX_CHUNK_SIZE), offset: 0 };
  }
  function writeVertexFloats(f32: Float32Array): { readonly buffer: GpuBuffer; readonly offset: number } {
    const bytes = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
    const len = bytes.byteLength;
    const aligned = Math.ceil(Math.max(4, len) / 4) * 4;
    if (aligned > VERTEX_CHUNK_SIZE) {
      const gpuBuf = device.createBuffer({ size: aligned, usage: GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.COPY_DST });
      device.queue.writeBuffer(gpuBuf, 0, bytes);
      destroyResource(gpuBuf);
      return { buffer: gpuBuf, offset: 0 };
    }
    if (vertexChunks.length === 0) vertexChunks.push(allocVertexChunk());
    let chunk = vertexChunks[activeVertexChunkIdx]!;
    if (chunk.offset + aligned > VERTEX_CHUNK_SIZE) {
      activeVertexChunkIdx += 1;
      if (activeVertexChunkIdx >= vertexChunks.length) vertexChunks.push(allocVertexChunk());
      chunk = vertexChunks[activeVertexChunkIdx]!;
      chunk.offset = 0;
    }
    const off = chunk.offset;
    chunk.cpu.set(bytes, off);
    chunk.offset += aligned;
    return { buffer: chunk.gpuBuf, offset: off };
  }

  function endActivePass(): void {
    if (activePass) {
      try { activePass.end(); } catch {}
      activePass = null;
      activePassView = null;
      activePassW = -1;
      activePassH = -1;
    }
  }
  function ensureRawEncoder(): GpuCommandEncoder {
    if (!currentEncoder) currentEncoder = device.createCommandEncoder();
    return currentEncoder;
  }
  function ensureEncoder(): GpuCommandEncoder {
    endActivePass();
    return ensureRawEncoder();
  }
  function consumePendingClear(view: GpuTextureView): readonly [number, number, number, number] | null {
    const rgba = pendingClears.get(view);
    if (!rgba) return null;
    pendingClears.delete(view);
    stats.fusedClearPasses += 1;
    return rgba;
  }
  function flushPendingClear(view: BackendTextureView | null | undefined): void {
    const gpuView = view as GpuTextureView | null | undefined;
    if (!gpuView || pendingClears.size === 0) return;
    const rgba = pendingClears.get(gpuView);
    if (!rgba) return;
    pendingClears.delete(gpuView);
    endActivePass();
    const enc = ensureRawEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{
        view: gpuView,
        clearValue: { r: rgba[0], g: rgba[1], b: rgba[2], a: rgba[3] },
        loadOp: "clear",
        storeOp: "store",
      }],
    });
    pass.end();
  }
  function flushAllPendingClears(): void {
    if (pendingClears.size === 0) return;
    endActivePass();
    const enc = ensureRawEncoder();
    for (const [view, rgba] of pendingClears) {
      const pass = enc.beginRenderPass({
        colorAttachments: [{
          view,
          clearValue: { r: rgba[0], g: rgba[1], b: rgba[2], a: rgba[3] },
          loadOp: "clear",
          storeOp: "store",
        }],
      });
      pass.end();
    }
    pendingClears.clear();
  }
  function flushEncoder(): void {
    flushAllPendingClears();
    endActivePass();
    for (let i = 0; i <= activeChunkIdx && i < uniformChunks.length; i++) {
      const ch = uniformChunks[i]!;
      if (ch.offset > 0) {
        device.queue.writeBuffer(ch.gpuBuf, 0, ch.cpu, 0, ch.offset);
        ch.offset = 0;
      }
    }
    activeChunkIdx = 0;
    for (let i = 0; i <= activeVertexChunkIdx && i < vertexChunks.length; i++) {
      const ch = vertexChunks[i]!;
      if (ch.offset > 0) {
        device.queue.writeBuffer(ch.gpuBuf, 0, ch.cpu, 0, ch.offset);
        ch.offset = 0;
      }
    }
    activeVertexChunkIdx = 0;
    if (currentEncoder) {
      const cmd = currentEncoder.finish();
      currentEncoder = null;
      device.queue.submit([cmd]);
    }
    if (pendingDestroy.length > 0) {
      const list = pendingDestroy.splice(0);
      for (const res of list) { try { res.destroy(); } catch {} }
    }
  }
  function discardPendingEncoder(): void {
    pendingClears.clear();
    endActivePass();
    if (currentEncoder) {
      currentEncoder = null;
      for (let i = 0; i <= activeChunkIdx && i < uniformChunks.length; i++) uniformChunks[i]!.offset = 0;
      activeChunkIdx = 0;
      for (let i = 0; i <= activeVertexChunkIdx && i < vertexChunks.length; i++) vertexChunks[i]!.offset = 0;
      activeVertexChunkIdx = 0;
      for (const res of pendingDestroy.splice(0)) { try { res.destroy(); } catch {} }
    }
  }

  // Compile built-in WGSL shader modules once (from single declarative BUILTIN_* registry + WebGPU external variants)
  const modBlit2d = device.createShaderModule({ label: BUILTIN_BLIT_2D_PIPELINE.name, code: BUILTIN_BLIT_2D_PIPELINE.wgsl });
  const modPoly3d = device.createShaderModule({ label: BUILTIN_POLY_3D_PIPELINE.name, code: BUILTIN_POLY_3D_PIPELINE.wgsl });
  const modBlitExt = device.createShaderModule({ label: "blitExt", code: wgslBlitExternalSource });
  const modVideoNormExt = device.createShaderModule({ label: "videoNormExt", code: wgslVideoNormExternalSource });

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
  const bglPoly3d = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPU_SHADER_STAGE.VERTEX | GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
      { binding: 2, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
    ],
  });
  const bglU1Tex1Samp = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
      { binding: 2, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
    ],
  });
  const bglU1ExtSamp = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
      { binding: 2, visibility: GPU_SHADER_STAGE.FRAGMENT, externalTexture: {} },
    ],
  });
  const bglU1Tex2Samp = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
      { binding: 2, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
      { binding: 3, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
    ],
  });
  const bglU1Tex3Samp = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
      { binding: 2, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
      { binding: 3, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
      { binding: 4, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
    ],
  });
  const bglPack = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "unfilterable-float", viewDimension: "2d" } },
    ],
  });
  const bglBlend = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "unfilterable-float", viewDimension: "2d" } },
      { binding: 2, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "unfilterable-float", viewDimension: "2d" } },
    ],
  });
  const bglRgbTransfer = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
      { binding: 2, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "unfilterable-float", viewDimension: "2d" } },
      { binding: 3, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "3d" } },
      { binding: 4, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "unfilterable-float", viewDimension: "2d" } },
      { binding: 5, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "unfilterable-float", viewDimension: "2d" } },
      { binding: 6, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "unfilterable-float", viewDimension: "2d" } },
    ],
  });
  const customGroup1Bgl = device.createBindGroupLayout({
    entries: [{ binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } }],
  });
  const bglMipDownsample = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
      { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
    ],
  });

  const bglByLayoutKind: Record<BuiltinBindLayoutKind, GpuBindGroupLayout> = {
    u1Tex1Samp: bglU1Tex1Samp,
    u1Tex2Samp: bglU1Tex2Samp,
    u1Tex3Samp: bglU1Tex3Samp,
    pack: bglPack,
    blend: bglBlend,
    rgbTransfer: bglRgbTransfer,
    mipDownsample: bglMipDownsample,
  };

  const createPipeAsync = typeof device.createRenderPipelineAsync === "function"
    ? (desc: GpuRenderPipelineDescriptor): Promise<GpuRenderPipeline> => device.createRenderPipelineAsync!(desc)
    : (desc: GpuRenderPipelineDescriptor): Promise<GpuRenderPipeline> => Promise.resolve(device.createRenderPipeline(desc));

  function makeFullPipelineDesc(
    label: string,
    module: GpuShaderModule,
    fsEntry: string,
    bgl: GpuBindGroupLayout,
    format: GpuTextureFormat = OFFSCREEN_FORMAT,
  ): GpuRenderPipelineDescriptor {
    return {
      label,
      layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
      vertex: { module, entryPoint: "vs_full" },
      fragment: { module, entryPoint: fsEntry, targets: [{ format }] },
      primitive: { topology: "triangle-list", cullMode: "none" },
    };
  }

  type FullSpecRuntime = {
    readonly module: GpuShaderModule;
    readonly entry: string;
    readonly bgl: GpuBindGroupLayout;
    readonly layoutKind: BuiltinBindLayoutKind | "u1ExtSamp";
  };
  const fullPipeSpecs = {} as Record<FullPipelineName, FullSpecRuntime>;
  for (const spec of BUILTIN_FULL_PIPELINE_SPECS) {
    fullPipeSpecs[spec.name] = {
      module: device.createShaderModule({ label: spec.name, code: spec.wgsl }),
      entry: spec.fsEntry,
      bgl: bglByLayoutKind[spec.layout],
      layoutKind: spec.layout,
    };
  }
  fullPipeSpecs.videoNormExt = {
    module: modVideoNormExt,
    entry: "fs_video_norm",
    bgl: bglU1ExtSamp,
    layoutKind: "u1ExtSamp",
  };

  const fullPipeNames = Object.keys(fullPipeSpecs) as FullPipelineName[];
  const fullPipeCache = new Map<string, GpuRenderPipeline>();
  function getFullPipeline(name: FullPipelineName, format: GpuTextureFormat = OFFSCREEN_FORMAT): GpuRenderPipeline {
    const fmt = format || OFFSCREEN_FORMAT;
    const key = name + ":" + fmt;
    let pipe = fullPipeCache.get(key);
    if (!pipe) {
      const spec = fullPipeSpecs[name];
      pipe = device.createRenderPipeline(makeFullPipelineDesc(key, spec.module, spec.entry, spec.bgl, fmt));
      fullPipeCache.set(key, pipe);
    }
    return pipe;
  }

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
  const plBlit2d = device.createPipelineLayout({ bindGroupLayouts: [bglBlit2d] });
  const plBlitExt = device.createPipelineLayout({ bindGroupLayouts: [bglBlitExt] });
  const plPoly3d = device.createPipelineLayout({ bindGroupLayouts: [bglPoly3d] });
  const poly3dPipeCache = new Map<string, GpuRenderPipeline>();
  const poly3dU = new Float32Array(20);
  function getPoly3dPipeline(targetFmt: GpuTextureFormat = OFFSCREEN_FORMAT, blendMode: BlitBlendMode = "over"): GpuRenderPipeline {
    const fmt = targetFmt || OFFSCREEN_FORMAT;
    const mode = blendMode || "over";
    const key = fmt + ":" + mode;
    let pipe = poly3dPipeCache.get(key);
    if (!pipe) {
      const blend = blitBlendStates[mode];
      pipe = device.createRenderPipeline({
        label: "poly3d:" + key,
        layout: plPoly3d,
        vertex: {
          module: modPoly3d,
          entryPoint: BUILTIN_POLY_3D_PIPELINE.vsEntry,
          buffers: [{
            arrayStride: 20,
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x3" },
              { shaderLocation: 1, offset: 12, format: "float32x2" },
            ],
          }],
        },
        fragment: {
          module: modPoly3d,
          entryPoint: BUILTIN_POLY_3D_PIPELINE.fsEntry,
          targets: [{ format: fmt, ...(blend ? { blend } : {}) }],
        },
        primitive: { topology: "triangle-list", cullMode: "none" },
      });
      poly3dPipeCache.set(key, pipe);
    }
    return pipe;
  }

  const blitPipeCache = new Map<string, GpuRenderPipeline>();
  function makeBlitPipelineDesc(
    isExternal: boolean,
    targetFmt: GpuTextureFormat,
    blendMode: BlitBlendMode,
  ): { readonly key: string; readonly desc: GpuRenderPipelineDescriptor } {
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
        fragment: {
          module,
          entryPoint: "fs_blit",
          targets: [{ format: targetFmt, ...(blend ? { blend } : {}) }],
        },
        primitive: { topology: "triangle-list", cullMode: "none" },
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

  // Compile all built-in fullscreen pipelines and hot blit variants in parallel
  const hotBlitSpecs = [
    makeBlitPipelineDesc(false, OFFSCREEN_FORMAT, "over"),
    makeBlitPipelineDesc(false, OFFSCREEN_FORMAT, "none"),
    makeBlitPipelineDesc(true, OFFSCREEN_FORMAT, "over"),
    ...(presentationFormat !== OFFSCREEN_FORMAT ? [
      makeBlitPipelineDesc(false, presentationFormat, "over"),
      makeBlitPipelineDesc(true, presentationFormat, "none"),
    ] : []),
  ];
  const compiledStartupPipes = await Promise.all([
    ...fullPipeNames.map(name => {
      const spec = fullPipeSpecs[name];
      return createPipeAsync(makeFullPipelineDesc(name + ":" + OFFSCREEN_FORMAT, spec.module, spec.entry, spec.bgl, OFFSCREEN_FORMAT));
    }),
    ...hotBlitSpecs.map(spec => createPipeAsync(spec.desc)),
  ]);
  for (let i = 0; i < fullPipeNames.length; i++) {
    fullPipeCache.set(fullPipeNames[i]! + ":" + OFFSCREEN_FORMAT, compiledStartupPipes[i]!);
  }
  for (let i = 0; i < hotBlitSpecs.length; i++) {
    blitPipeCache.set(hotBlitSpecs[i]!.key, compiledStartupPipes[fullPipeNames.length + i]!);
  }

  const blitBindGroupCache = new WeakMap<GpuTextureView, Map<GpuBuffer, GpuBindGroup>>();
  function getBlit2dBindGroup(buf: GpuBuffer, srcView: GpuTextureView): GpuBindGroup {
    let byBuf = blitBindGroupCache.get(srcView);
    if (!byBuf) {
      byBuf = new Map();
      blitBindGroupCache.set(srcView, byBuf);
    }
    let bg = byBuf.get(buf);
    if (!bg) {
      bg = device.createBindGroup({
        layout: bglBlit2d,
        entries: [
          { binding: 0, resource: { buffer: buf, offset: 0, size: 144 } },
          { binding: 1, resource: mipSampler },
          { binding: 2, resource: srcView },
        ],
      });
      byBuf.set(buf, bg);
    }
    return bg;
  }

  const customGroup0BglCache = new Map<number, GpuBindGroupLayout>();
  function getCustomGroup0Layout(texCount: number): GpuBindGroupLayout {
    let bgl = customGroup0BglCache.get(texCount);
    if (!bgl) {
      const entries: GpuBindGroupLayoutEntry[] = [
        { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
      ];
      for (let i = 0; i < texCount; i++) {
        entries.push({ binding: 2 + i, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } });
      }
      bgl = device.createBindGroupLayout({ entries });
      customGroup0BglCache.set(texCount, bgl);
    }
    return bgl;
  }

  const blitU = new Float32Array(36);
  const videoNormU = new Float32Array(36);
  const packU = new Float32Array(8);
  const csConvertU = new Float32Array(4);
  const blendU = new Float32Array(4);
  const matteU = new Float32Array(4);
  const blurU = new Float32Array(8);
  const borderU = new Float32Array(16);
  const shadowCompU = new Float32Array(12);
  const dissolveU = new Float32Array(4);
  const rgbTransferBuf = new ArrayBuffer(160);
  const rgbTransferF32 = new Float32Array(rgbTransferBuf);
  const rgbTransferI32 = new Int32Array(rgbTransferBuf);
  const rgbTransferU32 = new Uint32Array(rgbTransferBuf);
  const detailBlurU = new Float32Array(4);
  const detailBuf = new ArrayBuffer(64);
  const detailF32 = new Float32Array(detailBuf);
  const detailU32 = new Uint32Array(detailBuf);
  const customBuiltinsU = new Float32Array(16);

  function createDataTexture2d(
    width: number,
    height: number,
    format: BackendTextureFormat,
    data: Float32Array | null,
    bytesPerRow: number,
  ): { readonly tex: BackendTexture; readonly view: BackendTextureView } {
    const tex = device.createTexture({
      size: [width, height, 1],
      format,
      usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST,
    });
    if (data) {
      device.queue.writeTexture({ texture: tex }, data, { bytesPerRow, rowsPerImage: height }, [width, height, 1]);
    }
    return { tex, view: tex.createView() };
  }

  function createLut3dTexture(size: number, rgb: Float32Array): BackendLut3d {
    const tex = device.createTexture({
      size: [size, size, size],
      dimension: "3d",
      format: "rgba16float",
      usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST,
    });
    device.queue.writeTexture(
      { texture: tex },
      packLutRgba16f(rgb),
      { bytesPerRow: size * 8, rowsPerImage: size },
      [size, size, size],
    );
    return { tex, view: tex.createView({ dimension: "3d" }) };
  }

  const emptyLutTex = device.createTexture({
    size: [1, 1, 1],
    dimension: "3d",
    format: "rgba16float",
    usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST,
  });
  device.queue.writeTexture({ texture: emptyLutTex }, new Uint16Array([0, 0, 0, 0x3c00]), { bytesPerRow: 8, rowsPerImage: 1 }, [1, 1, 1]);
  const emptyLutView = emptyLutTex.createView({ dimension: "3d" });

  const empty2dTex = device.createTexture({
    size: [1, 1, 1],
    format: OFFSCREEN_FORMAT,
    usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST,
  });
  device.queue.writeTexture({ texture: empty2dTex }, new Uint8Array([0, 0, 0, 0]), { bytesPerRow: 4, rowsPerImage: 1 }, [1, 1, 1]);
  const empty2dView = empty2dTex.createView();
  const resolveCorrection = createCorrectionTextures({ createDataTexture2d, destroyResource });

  // Double-buffered Sink B readback slots
  let packSurf: PackSurface | null = null;
  const readbackSlots: [ReadbackSlot, ReadbackSlot] = [
    { buf: null, byteLength: 0, bytesPerRow: 0, width: 0, height: 0, mapPromise: null },
    { buf: null, byteLength: 0, bytesPerRow: 0, width: 0, height: 0, mapPromise: null },
  ];
  function ensurePackSurface(width: number, height: number): PackSurface {
    if (packSurf && packSurf.width === width && packSurf.height === height) return packSurf;
    if (packSurf) {
      destroyResource(packSurf.tex);
      packSurf = null;
    }
    const tex = device.createTexture({
      size: [width, height, 1],
      format: OFFSCREEN_FORMAT,
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.COPY_SRC,
    });
    const created: PackSurface = { tex, view: tex.createView(), width, height };
    packSurf = created;
    return created;
  }
  function detachAndDestroySlotBuffer(slot: {
    buf: GpuBuffer | null;
    byteLength: number;
    mapPromise: Promise<void> | null;
  }): void {
    const stale = slot.buf;
    slot.buf = null;
    slot.byteLength = 0;
    slot.mapPromise = null;
    if (stale) {
      try { stale.destroy(); } catch {}
    }
  }
  function discardPackedSlot(slotIndex: 0 | 1): void {
    const slot = readbackSlots[slotIndex];
    if (!slot) return;
    if (slot.mapPromise !== null || (slot.buf !== null && slot.buf.mapState !== undefined && slot.buf.mapState !== "unmapped")) {
      detachAndDestroySlotBuffer(slot);
    }
  }
  function startReadbackSlot(slotIndex: 0 | 1, srcTex: BackendTexture, width: number, height: number): void {
    const slot = readbackSlots[slotIndex];
    if (!slot) throw new Error("Invalid readback slot " + slotIndex);
    if (slot.mapPromise !== null || (slot.buf !== null && slot.buf.mapState !== undefined && slot.buf.mapState !== "unmapped")) {
      detachAndDestroySlotBuffer(slot);
    }
    const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
    const byteLength = bytesPerRow * height;
    if (!slot.buf || slot.byteLength < byteLength) {
      if (slot.buf) { try { slot.buf.destroy(); } catch {} }
      slot.buf = device.createBuffer({
        size: byteLength,
        usage: GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.MAP_READ,
      });
      slot.byteLength = byteLength;
    }
    slot.bytesPerRow = bytesPerRow;
    slot.width = width;
    slot.height = height;
    flushAllPendingClears();
    const enc = ensureEncoder();
    enc.copyTextureToBuffer(
      { texture: srcTex as GpuTexture },
      { buffer: slot.buf, bytesPerRow, rowsPerImage: height },
      [width, height, 1],
    );
    flushEncoder();
    const p = slot.buf.mapAsync(GPU_MAP_MODE.READ, 0, byteLength);
    p.catch(() => {});
    slot.mapPromise = p;
    assertAlive("startReadbackSlot");
  }
  async function readPackedSlot(slotIndex: 0 | 1, dst: Uint8Array, signal?: AbortSignal): Promise<number> {
    const slot = readbackSlots[slotIndex];
    if (!slot || !slot.buf || !slot.mapPromise) throw new Error("Readback slot " + slotIndex + " has no pending readback.");
    const p = slot.mapPromise;
    const width = slot.width;
    const height = slot.height;
    const bytesPerRow = slot.bytesPerRow;
    const needed = bytesPerRow * height;
    const tightRow = width * 4;
    const tightTotal = tightRow * height;
    if (dst.byteLength < tightTotal) throw new Error("Readback destination buffer too small.");
    try {
      await host.waitForFrame(p, signal);
    } catch (err) {
      detachAndDestroySlotBuffer(slot);
      throw err;
    }
    slot.mapPromise = null;
    assertAlive("readPackedSlot");
    const mapped = new Uint8Array(slot.buf.getMappedRange(0, needed));
    try {
      if (bytesPerRow === tightRow) {
        dst.set(mapped.subarray(0, tightTotal));
      } else {
        for (let y = 0; y < height; y++) {
          dst.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + tightRow), y * tightRow);
        }
      }
      return tightTotal;
    } finally {
      slot.buf.unmap();
    }
  }

  let frameSerial = 0;
  let inFrame = false;
  const ledgerController = createTextureLedger(host, () => ({ frameSerial, inFrame }));
  const textureLedger = ledgerController.ledger;

  // Pooled offscreen GPUTexture surfaces
  const surfaceBuckets = new Map<string, CompositorSurface[]>();
  const surfaceLru: CompositorSurface[] = [];
  const surfaceLastUsed = new WeakMap<CompositorSurface, number>();
  const surfaceLedgerHandles = new WeakMap<CompositorSurface, TextureLedgerHandle>();
  const maxSurfacePoolCount = 48;

  function removePooledSurfaceAt(lruIdx: number): void {
    const old = surfaceLru.splice(lruIdx, 1)[0]!;
    const oldMipSuffix = (old.mipLevelCount ?? 1) > 1 ? ":mip" : "";
    const oldKey = (old.format || OFFSCREEN_FORMAT) + ":" + old.width + "x" + old.height + oldMipSuffix;
    const ob = surfaceBuckets.get(oldKey);
    if (ob) {
      const idx = ob.indexOf(old);
      if (idx >= 0) ob.splice(idx, 1);
    }
    surfaceLedgerHandles.get(old)?.remove();
    surfaceLedgerHandles.delete(old);
    destroyResource(surfTex(old));
  }

  function removePooledSurface(target: CompositorSurface): void {
    const idx = surfaceLru.indexOf(target);
    if (idx >= 0) {
      removePooledSurfaceAt(idx);
    } else {
      surfaceLedgerHandles.get(target)?.remove();
      surfaceLedgerHandles.delete(target);
    }
  }

  function evictStaleSurfaces(olderThanFrame: number, onlyWhileOverCount: boolean): void {
    let i = 0;
    while (i < surfaceLru.length) {
      if (onlyWhileOverCount && surfaceLru.length <= maxSurfacePoolCount) {
        break;
      }
      const s = surfaceLru[i]!;
      const used = surfaceLastUsed.get(s) ?? 0;
      if (used < olderThanFrame) {
        removePooledSurfaceAt(i);
      } else {
        i += 1;
      }
    }
  }

  function beginFrame(): void {
    frameSerial += 1;
    inFrame = true;
  }

  function endFrame(): void {
    const expiryCutoff = frameSerial - 1;
    if (expiryCutoff > 0) {
      evictStaleSurfaces(expiryCutoff, false);
    }
    evictStaleSurfaces(frameSerial, true);
    textureLedger.enforceBudget(undefined, true);
    inFrame = false;
  }

  function acquireScreenTarget(width: number, height: number): RenderTarget {
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const screenTex = ctx!.getCurrentTexture();
    return { tex: screenTex, view: screenTex.createView(), format: presentationFormat, isScreen: true };
  }

  function acquireSurface(
    width: number,
    height: number,
    region: PictureRect,
    format: OffscreenSurfaceFormat = OFFSCREEN_FORMAT,
    mipmapped = false,
  ): CompositorSurface {
    assertAlive("acquireSurface");
    const w = Math.max(1, Math.min(maxTexSize, width | 0));
    const h = Math.max(1, Math.min(maxTexSize, height | 0));
    const fmt: OffscreenSurfaceFormat = format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const mipLevelCount = mipmapped ? computeMipLevelCount(w, h) : 1;
    if (fmt === FLOAT16_FORMAT) stats.float16Surfaces += 1;
    const key = fmt + ":" + w + "x" + h + (mipLevelCount > 1 ? ":mip" : "");
    const bucket = surfaceBuckets.get(key);
    if (bucket && bucket.length > 0) {
      const s = bucket.pop()!;
      const idx = surfaceLru.indexOf(s);
      if (idx >= 0) surfaceLru.splice(idx, 1);
      surfaceLedgerHandles.get(s)?.remove();
      surfaceLedgerHandles.delete(s);
      s.region = region;
      surfaceLastUsed.set(s, frameSerial);
      return s;
    }
    const bpp = fmt === FLOAT16_FORMAT ? 8 : 4;
    const tex = device.createTexture({
      size: [w, h, 1],
      format: fmt,
      ...(mipLevelCount > 1 ? { mipLevelCount } : {}),
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_SRC | GPU_TEXTURE_USAGE.COPY_DST,
    });
    const view = tex.createView();
    const renderView = mipLevelCount > 1 ? tex.createView({ baseMipLevel: 0, mipLevelCount: 1 }) : undefined;
    const bytes = mipLevelCount > 1 ? Math.ceil((w * h * bpp * 4) / 3) : w * h * bpp;
    const created: CompositorSurface = {
      tex,
      view,
      ...(renderView ? { renderView } : {}),
      width: w,
      height: h,
      mipLevelCount,
      format: fmt,
      bytes,
      region,
      pooled: true,
    };
    surfaceLastUsed.set(created, frameSerial);
    return created;
  }

  function releaseSurface(surface: CompositorSurface | null | undefined): void {
    if (!surface) return;
    if (activePassView !== null && (activePassView === surface.view || (surface.renderView != null && activePassView === surface.renderView))) {
      endActivePass();
    }
    if (typeof surface.__consumeDag === "function") {
      surface.__consumeDag();
      return;
    }
    if (!surface.pooled) return;
    if (surface.view) pendingClears.delete(surface.view as GpuTextureView);
    if (surface.renderView) pendingClears.delete(surface.renderView as GpuTextureView);
    const rawTex = surfTex(surface);
    if (disposed || deviceLost) {
      destroyResource(rawTex);
      return;
    }
    const fmt = surface.format || OFFSCREEN_FORMAT;
    const mipSuffix = (surface.mipLevelCount ?? 1) > 1 ? ":mip" : "";
    const key = fmt + ":" + surface.width + "x" + surface.height + mipSuffix;
    let bucket = surfaceBuckets.get(key);
    if (!bucket) {
      bucket = [];
      surfaceBuckets.set(key, bucket);
    }
    surfaceLastUsed.set(surface, frameSerial);
    bucket.push(surface);
    surfaceLru.push(surface);
    const handle = textureLedger.register({
      bytes: surface.bytes ?? 0,
      evict: () => { removePooledSurface(surface); },
    });
    surfaceLedgerHandles.set(surface, handle);
    if (surfaceLru.length > maxSurfacePoolCount) {
      evictStaleSurfaces(frameSerial - 1, true);
      const burstMaxCount = maxSurfacePoolCount * 2;
      while (surfaceLru.length > burstMaxCount) {
        removePooledSurfaceAt(0);
      }
    }
    textureLedger.enforceBudget(handle);
  }

  function clearSurfacePool(): void {
    pendingClears.clear();
    for (const s of surfaceLru) {
      surfaceLedgerHandles.get(s)?.remove();
      surfaceLedgerHandles.delete(s);
      destroyResource(surfTex(s));
    }
    surfaceLru.length = 0;
    surfaceBuckets.clear();
    if (uploadScratchCanvas) {
      uploadScratchCanvas.width = 0;
      uploadScratchCanvas.height = 0;
    }
  }

  function createUploadTexture(w: number, h: number, mipLevelCount = 1): UploadTextureEntry {
    const texW = Math.max(1, w);
    const texH = Math.max(1, h);
    const mips = Math.max(1, Math.min(mipLevelCount | 0, computeMipLevelCount(texW, texH)));
    const tex = device.createTexture({
      size: [texW, texH, 1],
      format: OFFSCREEN_FORMAT,
      ...(mips > 1 ? { mipLevelCount: mips } : {}),
      usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST | GPU_TEXTURE_USAGE.RENDER_ATTACHMENT,
    });
    return { tex, view: tex.createView(), width: texW, height: texH, mipLevelCount: mips };
  }

  function createPersistentRenderTexture(
    width: number,
    height: number,
    format: OffscreenSurfaceFormat,
    mipLevelCount = 1,
  ): BackendPersistentTexture {
    const w = Math.max(1, width | 0);
    const h = Math.max(1, height | 0);
    const mips = Math.max(1, Math.min(mipLevelCount | 0, computeMipLevelCount(w, h)));
    const tex = device.createTexture({
      size: [w, h, 1],
      format,
      ...(mips > 1 ? { mipLevelCount: mips } : {}),
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_SRC,
    });
    const view = tex.createView();
    const renderView = mips > 1 ? tex.createView({ baseMipLevel: 0, mipLevelCount: 1 }) : view;
    return { tex, view, renderView, width: w, height: h, format, mipLevelCount: mips };
  }

  function generateMipmaps(
    tex: BackendTexture,
    width: number,
    height: number,
    format: OffscreenSurfaceFormat,
    mipLevelCount: number,
    baseRenderView?: BackendTextureView,
  ): void {
    if (mipLevelCount <= 1 || !isAlive()) return;
    if (baseRenderView) flushPendingClear(baseRenderView);
    const gpuTex = tex as GpuTexture;
    const enc = ensureEncoder();
    const pipe = getFullPipeline("mipDownsample", format);
    let prevView = (baseRenderView as GpuTextureView | undefined) ?? gpuTex.createView({ baseMipLevel: 0, mipLevelCount: 1 });
    let mw = width;
    let mh = height;
    for (let level = 1; level < mipLevelCount; level++) {
      mw = Math.max(1, mw >> 1);
      mh = Math.max(1, mh >> 1);
      const dstView = gpuTex.createView({ baseMipLevel: level, mipLevelCount: 1 });
      const bg = device.createBindGroup({
        layout: bglMipDownsample,
        entries: [
          { binding: 0, resource: linearSampler },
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

  let rgbaUploadScratch: Uint8Array | null = null;
  function uploadRgbaToTexture(
    entry: { readonly tex: GpuTexture },
    src: { readonly width: number; readonly height: number; readonly pixels: Uint8Array },
    opts?: { readonly opaque?: boolean; readonly premultiplied?: boolean },
  ): void {
    const w = src.width;
    const h = src.height;
    const raw = src.pixels;
    const skipPremul = opts?.opaque === true || opts?.premultiplied === true;
    const rowBytes = w * 4;
    if (skipPremul) {
      device.queue.writeTexture({ texture: entry.tex }, raw, { bytesPerRow: rowBytes, rowsPerImage: h }, [w, h, 1]);
      return;
    }
    const needed = rowBytes * h;
    if (!rgbaUploadScratch || rgbaUploadScratch.byteLength < needed) {
      rgbaUploadScratch = new Uint8Array(needed);
    }
    const dst = rgbaUploadScratch;
    for (let i = 0; i < needed; i += 4) {
      const a = raw[i + 3]!;
      if (a === 255) {
        dst[i] = raw[i]!;
        dst[i + 1] = raw[i + 1]!;
        dst[i + 2] = raw[i + 2]!;
        dst[i + 3] = 255;
      } else if (a === 0) {
        dst[i] = 0;
        dst[i + 1] = 0;
        dst[i + 2] = 0;
        dst[i + 3] = 0;
      } else {
        const f = a / 255;
        dst[i] = Math.round(raw[i]! * f);
        dst[i + 1] = Math.round(raw[i + 1]! * f);
        dst[i + 2] = Math.round(raw[i + 2]! * f);
        dst[i + 3] = a;
      }
    }
    device.queue.writeTexture({ texture: entry.tex }, dst.subarray(0, needed), { bytesPerRow: rowBytes, rowsPerImage: h }, [w, h, 1]);
  }

  let uploadScratchCanvas: OffscreenCanvas | null = null;
  let uploadScratchCtx: OffscreenCanvasRenderingContext2D | null = null;
  function uploadTexture(
    entry: { readonly tex: BackendTexture; readonly width: number; readonly height: number },
    source: VideoSourceLike,
    opts?: {
      readonly opaque?: boolean;
      readonly premultiplied?: boolean;
    },
  ): void {
    if (currentEncoder) flushEncoder();
    const gpuTex = entry.tex as GpuTexture;
    const opaque = opts?.opaque === true;
    const premultiplied = opts?.premultiplied === true;
    const imgSource = source as CanvasImageSource;
    if (brokenCopyExternalImage) {
      const w = entry.width;
      const h = entry.height;
      if (!uploadScratchCanvas) {
        uploadScratchCanvas = new OffscreenCanvas(w, h);
        uploadScratchCtx = uploadScratchCanvas.getContext("2d", { willReadFrequently: true });
      }
      if (uploadScratchCanvas.width !== w) uploadScratchCanvas.width = w;
      if (uploadScratchCanvas.height !== h) uploadScratchCanvas.height = h;
      uploadScratchCtx!.globalCompositeOperation = "copy";
      uploadScratchCtx!.drawImage(imgSource, 0, 0, w, h);
      let imgData: ImageData;
      try {
        imgData = uploadScratchCtx!.getImageData(0, 0, w, h);
      } catch (error) {
        if (error && typeof error === "object" && "name" in error && (error as { name: string }).name === "SecurityError") {
          throw new Error('Canvas visual was tainted by a cross-origin image; use context.input(name) or context.loadImage(id).', { cause: error });
        }
        throw error;
      }
      uploadRgbaToTexture(
        { tex: gpuTex },
        { width: w, height: h, pixels: new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength) },
        { opaque, premultiplied },
      );
      return;
    }
    try {
      device.queue.copyExternalImageToTexture(
        { source: imgSource, flipY: false },
        { texture: gpuTex, premultipliedAlpha: !opaque && !premultiplied },
        [entry.width, entry.height],
      );
    } catch (error) {
      if (error && typeof error === "object" && "name" in error && (error as { name: string }).name === "SecurityError") {
        throw new Error('Canvas visual was tainted by a cross-origin image; use context.input(name) or context.loadImage(id).', { cause: error });
      }
      throw error;
    }
  }

  function clearTarget(target: RenderTarget, rgba: readonly [number, number, number, number]): void {
    const view = target.view as GpuTextureView;
    if (activePass && activePassView === view) {
      endActivePass();
    }
    pendingClears.set(view, [rgba[0], rgba[1], rgba[2], rgba[3]]);
  }

  function copySurfaceToSurface(srcTex: BackendTexture, dstTex: BackendTexture, width: number, height: number): void {
    const enc = ensureEncoder();
    enc.copyTextureToTexture(
      { texture: srcTex as GpuTexture },
      { texture: dstTex as GpuTexture },
      [width, height, 1],
    );
  }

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
  ): void {
    const isExternal = externalSource !== null;
    const ortho = mat4Ortho(targetRegion.x, targetRegion.y, targetRegion.width, targetRegion.height);
    const mvp = mat4Multiply(ortho, worldMatrix);
    for (let i = 0; i < 16; i++) blitU[i] = mvp[i]!;
    blitU[16] = quadRect.x;
    blitU[17] = quadRect.y;
    blitU[18] = quadRect.width;
    blitU[19] = quadRect.height;
    if (uvRect) {
      blitU[20] = uvRect[0];
      blitU[21] = uvRect[1];
      blitU[22] = uvRect[2];
      blitU[23] = uvRect[3];
    } else {
      blitU[20] = 0;
      blitU[21] = 0;
      blitU[22] = 1;
      blitU[23] = 1;
    }
    if (clipRect) {
      blitU[24] = clipRect.x;
      blitU[25] = clipRect.y;
      blitU[26] = clipRect.x + clipRect.width;
      blitU[27] = clipRect.y + clipRect.height;
    } else {
      blitU[24] = 0;
      blitU[25] = 0;
      blitU[26] = 0;
      blitU[27] = 0;
    }
    blitU[28] = opacity;
    blitU[29] = uvRot || 0;
    blitU[30] = clipRect ? 1 : 0;
    blitU[31] = isExternal && needsUndoBt709Apple(externalSource) ? 1 : 0;
    const isAxisAlignedOrFlip = Math.abs(worldMatrix[1]!) < 1e-6 && Math.abs(worldMatrix[2]!) < 1e-6 && Math.abs(worldMatrix[3]!) < 1e-6
      && Math.abs(worldMatrix[4]!) < 1e-6 && Math.abs(worldMatrix[6]!) < 1e-6 && Math.abs(worldMatrix[7]!) < 1e-6
      && Math.abs(worldMatrix[15]! - 1) < 1e-6;
    let padX = 0;
    let padY = 0;
    let edgeAa = 0;
    if (blendMode !== "none" && !isAxisAlignedOrFlip && quadRect.width > 0 && quadRect.height > 0) {
      const qx0 = quadRect.x, qy0 = quadRect.y;
      const qx1 = qx0 + quadRect.width, qy1 = qy0 + quadRect.height;
      const halfW = targetW * 0.5;
      const halfH = targetH * 0.5;
      let minScaleX = Infinity;
      let minScaleY = Infinity;
      let minW = Infinity;
      const corners: readonly (readonly [number, number])[] = [
        [qx0, qy0],
        [qx1, qy0],
        [qx1, qy1],
        [qx0, qy1],
      ];
      for (let i = 0; i < 4; i++) {
        const lx = corners[i]![0], ly = corners[i]![1];
        const cx = mvp[0]! * lx + mvp[4]! * ly + mvp[12]!;
        const cy = mvp[1]! * lx + mvp[5]! * ly + mvp[13]!;
        const cw = mvp[3]! * lx + mvp[7]! * ly + mvp[15]!;
        if (cw < minW) minW = cw;
        if (!(cw > 1e-3)) continue;
        const invW2 = 1 / (cw * cw);
        const dxdx = (mvp[0]! * cw - cx * mvp[3]!) * invW2 * halfW;
        const dydx = (mvp[1]! * cw - cy * mvp[3]!) * invW2 * halfH;
        const dxdy = (mvp[4]! * cw - cx * mvp[7]!) * invW2 * halfW;
        const dydy = (mvp[5]! * cw - cy * mvp[7]!) * invW2 * halfH;
        const sx = Math.hypot(dxdx, dydx);
        const sy = Math.hypot(dxdy, dydy);
        if (sx > 1e-5 && sx < minScaleX) minScaleX = sx;
        if (sy > 1e-5 && sy < minScaleY) minScaleY = sy;
      }
      if (minW > 0.05 && Number.isFinite(minScaleX) && Number.isFinite(minScaleY)) {
        const rawPadX = Math.min(quadRect.width * 0.1, 1.5 / minScaleX);
        const rawPadY = Math.min(quadRect.height * 0.1, 1.5 / minScaleY);
        const maxDw = Math.abs(mvp[3]!) * rawPadX + Math.abs(mvp[7]!) * rawPadY;
        if (minW - maxDw > 0.02) {
          padX = rawPadX;
          padY = rawPadY;
          edgeAa = 1;
        }
      }
    }
    blitU[32] = clipRect && clipRadius > 0 ? clipRadius : 0;
    blitU[33] = padX;
    blitU[34] = padY;
    blitU[35] = edgeAa;

    if (srcView) flushPendingClear(srcView);
    const uBinding = writeUniformFloats(blitU);
    const pipe = getBlitPipeline(isExternal, target.format, blendMode);
    const bg = isExternal
      ? device.createBindGroup({
          layout: bglBlitExt,
          entries: [
            { binding: 0, resource: uBinding },
            { binding: 1, resource: linearSampler },
            { binding: 2, resource: device.importExternalTexture({ source: externalSource }) },
          ],
        })
      : getBlit2dBindGroup(uBinding.buffer, srcView as GpuTextureView);
    const targetView = target.view as GpuTextureView;
    const pendingClear = consumePendingClear(targetView);
    if (pendingClear || !activePass || activePassView !== targetView) {
      endActivePass();
      const enc = ensureRawEncoder();
      activePass = enc.beginRenderPass({
        colorAttachments: [{
          view: targetView,
          ...(pendingClear
            ? { clearValue: { r: pendingClear[0], g: pendingClear[1], b: pendingClear[2], a: pendingClear[3] }, loadOp: "clear" as const }
            : { loadOp: "load" as const }),
          storeOp: "store",
        }],
      });
      activePassView = targetView;
      activePassW = -1;
      activePassH = -1;
    }
    if (activePassW !== targetW || activePassH !== targetH) {
      activePass.setViewport(0, 0, targetW, targetH, 0, 1);
      activePassW = targetW;
      activePassH = targetH;
    }
    activePass.setPipeline(pipe);
    if (isExternal) {
      activePass.setBindGroup(0, bg);
    } else {
      activePass.setBindGroup(0, bg, [uBinding.offset]);
    }
    activePass.draw(6);
    if (isExternal) flushEncoder();
  }

  function runFullPass(
    name: FullPipelineName,
    target: { readonly view: BackendTextureView; readonly width: number; readonly height: number; readonly format?: BackendTextureFormat },
    uniformBytes: Uint8Array | Float32Array,
    textures: readonly BackendTextureView[],
  ): void {
    const spec = fullPipeSpecs[name];
    const uBinding = uniformBytes instanceof Float32Array
      ? writeUniformFloats(uniformBytes)
      : writeUniformBytes(uniformBytes);
    const entries: GpuBindGroupEntry[] = [{ binding: 0, resource: uBinding }];
    const hasSampler = spec.layoutKind === "u1Tex1Samp"
      || spec.layoutKind === "u1Tex2Samp"
      || spec.layoutKind === "u1Tex3Samp"
      || spec.layoutKind === "rgbTransfer";
    let bindingIdx = 1;
    if (hasSampler) {
      entries.push({ binding: bindingIdx++, resource: linearSampler });
    }
    for (let i = 0; i < textures.length; i++) {
      const tv = textures[i]!;
      flushPendingClear(tv);
      entries.push({ binding: bindingIdx++, resource: tv as GpuTextureView });
    }
    const bg = device.createBindGroup({ layout: spec.bgl, entries });
    const targetView = target.view as GpuTextureView;
    pendingClears.delete(targetView);
    const enc = ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: targetView, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    pass.setViewport(0, 0, target.width, target.height, 0, 1);
    pass.setPipeline(getFullPipeline(name, target.format || OFFSCREEN_FORMAT));
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
  }

  function compileCustomShader(prep: CustomShaderPrep): BackendCustomPipeline {
    const bgl0 = getCustomGroup0Layout(prep.sortedNames.length);
    const bgls = prep.layout ? [bgl0, customGroup1Bgl] : [bgl0];
    const module = device.createShaderModule({ label: prep.label, code: prep.code });
    const pipeline = device.createRenderPipeline({
      label: prep.label + ":" + prep.format,
      layout: device.createPipelineLayout({ bindGroupLayouts: bgls }),
      vertex: { module, entryPoint: "vs_full" },
      fragment: { module, entryPoint: "main", targets: [{ format: prep.format }] },
      primitive: { topology: "triangle-list", cullMode: "none" },
    });
    const entry: WebGpuCustomPipelineInternal = {
      pipeline,
      bgl0,
      sortedNames: prep.sortedNames,
      layout: prep.layout,
      scratchBuf: prep.layout ? new ArrayBuffer(prep.layout.byteLength) : null,
    };
    return entry;
  }

  async function compileCustomShaderAsync(prep: CustomShaderPrep): Promise<BackendCustomPipeline> {
    const bgl0 = getCustomGroup0Layout(prep.sortedNames.length);
    const bgls = prep.layout ? [bgl0, customGroup1Bgl] : [bgl0];
    const module = device.createShaderModule({ label: prep.label, code: prep.code });
    const pipeline = await createPipeAsync({
      label: prep.label + ":" + prep.format,
      layout: device.createPipelineLayout({ bindGroupLayouts: bgls }),
      vertex: { module, entryPoint: "vs_full" },
      fragment: { module, entryPoint: "main", targets: [{ format: prep.format }] },
      primitive: { topology: "triangle-list", cullMode: "none" },
    });
    const entry: WebGpuCustomPipelineInternal = {
      pipeline,
      bgl0,
      sortedNames: prep.sortedNames,
      layout: prep.layout,
      scratchBuf: prep.layout ? new ArrayBuffer(prep.layout.byteLength) : null,
    };
    return entry;
  }

  function runCustomPass(
    pipelineHandle: BackendCustomPipeline,
    target: { readonly view: BackendTextureView; readonly width: number; readonly height: number; readonly format: OffscreenSurfaceFormat },
    builtinsF32: Float32Array,
    textures: readonly BackendTextureView[],
    paramsBytes: Uint8Array | null,
  ): void {
    const entry = pipelineHandle as WebGpuCustomPipelineInternal;
    const bBinding = writeUniformFloats(builtinsF32);
    const bg0Entries: GpuBindGroupEntry[] = [
      { binding: 0, resource: bBinding },
      { binding: 1, resource: linearSampler },
    ];
    for (let i = 0; i < textures.length; i++) {
      const tv = textures[i]!;
      flushPendingClear(tv);
      bg0Entries.push({ binding: 2 + i, resource: tv as GpuTextureView });
    }
    const bg0 = device.createBindGroup({ layout: entry.bgl0, entries: bg0Entries });
    let bg1: GpuBindGroup | null = null;
    if (entry.layout && paramsBytes) {
      const uBinding = writeUniformBytes(paramsBytes);
      bg1 = device.createBindGroup({ layout: customGroup1Bgl, entries: [{ binding: 0, resource: uBinding }] });
    }
    const targetView = target.view as GpuTextureView;
    pendingClears.delete(targetView);
    const enc = ensureEncoder();
    const rPass = enc.beginRenderPass({
      colorAttachments: [{ view: targetView, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    rPass.setViewport(0, 0, target.width, target.height, 0, 1);
    rPass.setPipeline(entry.pipeline);
    rPass.setBindGroup(0, bg0);
    if (bg1) rPass.setBindGroup(1, bg1);
    rPass.draw(3);
    rPass.end();
  }

  function drawPoly3dBatch(
    outSurf: CompositorSurface,
    width: number,
    height: number,
    format: OffscreenSurfaceFormat,
    vertexFloats: Float32Array,
    vpMatrix: ArrayLike<number>,
    items: readonly Poly3dDrawItem[],
  ): void {
    const vBinding = writeVertexFloats(vertexFloats);
    poly3dU.set(vpMatrix, 0);
    for (let i = 0; i < items.length; i++) {
      flushPendingClear(items[i]!.surfView);
    }
    const outView = outSurf.view as GpuTextureView;
    let pass: GpuRenderPassEncoder | null = null;
    const openNormalPass = (): GpuRenderPassEncoder => {
      if (pass) return pass;
      const pendingClear = consumePendingClear(outView);
      const enc = ensureEncoder();
      pass = enc.beginRenderPass({
        colorAttachments: [{
          view: outView,
          ...(pendingClear
            ? { clearValue: { r: pendingClear[0], g: pendingClear[1], b: pendingClear[2], a: pendingClear[3] }, loadOp: "clear" as const }
            : { loadOp: "load" as const }),
          storeOp: "store",
        }],
      });
      pass.setViewport(0, 0, width, height, 0, 1);
      pass.setPipeline(getPoly3dPipeline(format, "over"));
      pass.setVertexBuffer(0, vBinding.buffer, vBinding.offset);
      return pass;
    };
    const closeNormalPass = (): void => {
      if (pass) {
        pass.end();
        pass = null;
      }
    };
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      if (item.blendModeIndex === 0) {
        poly3dU[16] = item.opacity;
        poly3dU[17] = item.edgeAa ? 1 : 0;
        poly3dU[18] = 0;
        poly3dU[19] = 0;
        const uBinding = writeUniformFloats(poly3dU);
        const bg = device.createBindGroup({
          layout: bglPoly3d,
          entries: [
            { binding: 0, resource: uBinding },
            { binding: 1, resource: mipSampler },
            { binding: 2, resource: item.surfView as GpuTextureView },
          ],
        });
        const rp = openNormalPass();
        rp.setBindGroup(0, bg);
        rp.draw(item.vertCount, 1, item.firstVert, 0);
      } else {
        closeNormalPass();
        flushPendingClear(outView);
        const layerSurf = acquireSurface(width, height, outSurf.region, format);
        const backdropSurf = acquireSurface(width, height, outSurf.region, format);
        try {
          const enc = ensureEncoder();
          poly3dU[16] = 1;
          poly3dU[17] = item.edgeAa ? 1 : 0;
          poly3dU[18] = 0;
          poly3dU[19] = 0;
          const uBinding = writeUniformFloats(poly3dU);
          const bgPoly = device.createBindGroup({
            layout: bglPoly3d,
            entries: [
              { binding: 0, resource: uBinding },
              { binding: 1, resource: mipSampler },
              { binding: 2, resource: item.surfView as GpuTextureView },
            ],
          });
          const lp = enc.beginRenderPass({
            colorAttachments: [{ view: layerSurf.view as GpuTextureView, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
          });
          lp.setViewport(0, 0, width, height, 0, 1);
          lp.setPipeline(getPoly3dPipeline(format, "none"));
          lp.setVertexBuffer(0, vBinding.buffer, vBinding.offset);
          lp.setBindGroup(0, bgPoly);
          lp.draw(item.vertCount, 1, item.firstVert, 0);
          lp.end();

          enc.copyTextureToTexture(
            { texture: outSurf.tex as GpuTexture },
            { texture: backdropSurf.tex as GpuTexture },
            [width, height, 1],
          );
          blendU[0] = item.blendModeIndex;
          blendU[1] = item.opacity;
          blendU[2] = format === FLOAT16_FORMAT ? 1 : 0;
          blendU[3] = 0;
          const bBinding = writeUniformFloats(blendU);
          const bgBlend = device.createBindGroup({
            layout: bglBlend,
            entries: [
              { binding: 0, resource: bBinding },
              { binding: 1, resource: backdropSurf.view as GpuTextureView },
              { binding: 2, resource: layerSurf.view as GpuTextureView },
            ],
          });
          const bp = enc.beginRenderPass({
            colorAttachments: [{ view: outView, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
          });
          bp.setViewport(0, 0, width, height, 0, 1);
          bp.setPipeline(getFullPipeline("blend", format));
          bp.setBindGroup(0, bgBlend);
          bp.draw(3);
          bp.end();
        } finally {
          releaseSurface(layerSurf);
          releaseSurface(backdropSurf);
        }
      }
    }
    closeNormalPass();
  }

  function runPackPass(
    dstView: BackendTextureView,
    dstFormat: BackendTextureFormat,
    dstW: number,
    dstH: number,
    srcView: BackendTextureView,
    bgRgba: readonly [number, number, number, number],
    alphaMode: number,
    encodeSrgb: boolean,
  ): void {
    packU[0] = bgRgba[0];
    packU[1] = bgRgba[1];
    packU[2] = bgRgba[2];
    packU[3] = bgRgba[3];
    packU[4] = alphaMode;
    packU[5] = encodeSrgb ? 1 : 0;
    packU[6] = 0;
    packU[7] = 0;
    const uBinding = writeUniformFloats(packU);
    const bg = device.createBindGroup({
      layout: bglPack,
      entries: [
        { binding: 0, resource: uBinding },
        { binding: 1, resource: srcView as GpuTextureView },
      ],
    });
    flushPendingClear(srcView);
    const dstGpuView = dstView as GpuTextureView;
    pendingClears.delete(dstGpuView);
    const enc = ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: dstGpuView, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    pass.setViewport(0, 0, dstW, dstH, 0, 1);
    pass.setPipeline(getFullPipeline("rgbaPack", dstFormat || OFFSCREEN_FORMAT));
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
  }

  function runColorSpaceConvertPass(
    srcSurf: CompositorSurface,
    direction: "srgb-to-linear" | "linear-to-srgb",
    targetFormat?: OffscreenSurfaceFormat,
  ): CompositorSurface {
    const outFmt: OffscreenSurfaceFormat = targetFormat || (direction === "srgb-to-linear" ? FLOAT16_FORMAT : OFFSCREEN_FORMAT);
    const out = acquireSurface(srcSurf.width, srcSurf.height, srcSurf.region, outFmt);
    csConvertU[0] = direction === "linear-to-srgb" ? 1 : 0;
    csConvertU[1] = 0;
    csConvertU[2] = 0;
    csConvertU[3] = 0;
    const uBinding = writeUniformFloats(csConvertU);
    const bg = device.createBindGroup({
      layout: bglU1Tex1Samp,
      entries: [
        { binding: 0, resource: uBinding },
        { binding: 1, resource: linearSampler },
        { binding: 2, resource: surfView(srcSurf) as GpuTextureView },
      ],
    });
    flushPendingClear(surfView(srcSurf));
    const enc = ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: out.view as GpuTextureView, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    pass.setViewport(0, 0, out.width, out.height, 0, 1);
    pass.setPipeline(getFullPipeline("colorSpaceConvert", outFmt));
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
    return out;
  }

  function runVideoNormPassInternal(
    outSurf: { readonly view: BackendTextureView; readonly width: number; readonly height: number; readonly format?: OffscreenSurfaceFormat },
    srcRes: GpuTextureView | GpuExternalTexture,
    isExternal: boolean,
    rotDeg: number,
    colorRemap: VideoColorRemap | null,
    cst: PictureCstPlan | null,
    forceOpaque: boolean,
    undoBt709Apple: boolean,
    outputLinear = false,
    packedAlphaMode: 0 | 1 | 2 = 0,
    halfPixelV = 0,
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

    const uBinding = writeUniformFloats(videoNormU);
    const bg = device.createBindGroup({
      layout: isExternal ? bglU1ExtSamp : bglU1Tex1Samp,
      entries: [
        { binding: 0, resource: uBinding },
        { binding: 1, resource: linearSampler },
        { binding: 2, resource: srcRes },
      ],
    });
    if (!isExternal) flushPendingClear(srcRes as BackendTextureView);
    const outView = outSurf.view as GpuTextureView;
    pendingClears.delete(outView);
    const enc = ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: outView, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    pass.setViewport(0, 0, outSurf.width, outSurf.height, 0, 1);
    pass.setPipeline(getFullPipeline(isExternal ? "videoNormExt" : "videoNorm2d", outSurf.format || OFFSCREEN_FORMAT));
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
    if (isExternal) flushEncoder();
  }

  function runVideoNormPass(
    outSurf: { readonly view: BackendTextureView; readonly width: number; readonly height: number; readonly format?: OffscreenSurfaceFormat },
    srcView: BackendTextureView,
    rotDeg: number,
    colorRemap: VideoColorRemap | null,
    cst: PictureCstPlan | null,
    forceOpaque: boolean,
    undoBt709Apple: boolean,
    outputLinear = false,
    packedAlphaMode: 0 | 1 | 2 = 0,
    halfPixelV = 0,
  ): void {
    runVideoNormPassInternal(outSurf, srcView as GpuTextureView, false, rotDeg, colorRemap, cst, forceOpaque, undoBt709Apple, outputLinear, packedAlphaMode, halfPixelV);
  }

  function runExternalVideoNormPass(
    outSurf: { readonly view: BackendTextureView; readonly width: number; readonly height: number; readonly format?: OffscreenSurfaceFormat },
    source: VideoFrame,
    rotDeg: number,
    colorRemap: VideoColorRemap | null,
    cst: PictureCstPlan | null,
    forceOpaque: boolean,
    undoBt709Apple: boolean,
    outputLinear = false,
    packedAlphaMode: 0 | 1 | 2 = 0,
    halfPixelV = 0,
  ): void {
    const ext = device.importExternalTexture({ source });
    runVideoNormPassInternal(outSurf, ext, true, rotDeg, colorRemap, cst, forceOpaque, undoBt709Apple, outputLinear, packedAlphaMode, halfPixelV);
  }

  function runGaussianBlurPass(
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
    const uBinding = writeUniformFloats(blurU);
    const bg = device.createBindGroup({
      layout: bglU1Tex1Samp,
      entries: [
        { binding: 0, resource: uBinding },
        { binding: 1, resource: linearSampler },
        { binding: 2, resource: srcView as GpuTextureView },
      ],
    });
    flushPendingClear(srcView);
    const outView = outSurf.view as GpuTextureView;
    pendingClears.delete(outView);
    const enc = ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: outView, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    pass.setViewport(0, 0, outSurf.width, outSurf.height, 0, 1);
    pass.setPipeline(getFullPipeline("gaussianBlur", outSurf.format));
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
  }

  // Canvas-input bridges (`surfaceToInputCanvas`) owned by backend
  const canvasInputCanvases = new Map<string, CanvasInputEntry>();
  function disposeCanvasInputEntry(entry: CanvasInputEntry | undefined): void {
    if (!entry) return;
    if (entry.mode === "webgpu") {
      try { entry.ctx.unconfigure(); } catch {}
    } else if (entry.staging) {
      try { entry.staging.destroy(); } catch {}
      entry.staging = null;
      entry.stagingBytes = 0;
    }
  }
  function pruneInputCanvases(ownerNodeId: string): void {
    for (const [k, entry] of [...canvasInputCanvases]) {
      if (entry.ownerNodeId === ownerNodeId) {
        disposeCanvasInputEntry(entry);
        canvasInputCanvases.delete(k);
      }
    }
  }
  function pruneInputCanvasesNotIn(liveNodeIds: ReadonlySet<string>): void {
    for (const [k, entry] of [...canvasInputCanvases]) {
      if (!liveNodeIds.has(entry.ownerNodeId)) {
        disposeCanvasInputEntry(entry);
        canvasInputCanvases.delete(k);
      }
    }
  }
  function clearInputCanvases(): void {
    for (const entry of canvasInputCanvases.values()) disposeCanvasInputEntry(entry);
    canvasInputCanvases.clear();
  }

  async function renderSurfaceToInputCanvas(
    ownerNodeId: string,
    key: string,
    surface: CompositorSurface,
    encodeSrgb: boolean,
    materializeExternal: (surf: CompositorSurface) => CompositorSurface,
    signal: AbortSignal | undefined,
  ): Promise<OffscreenCanvas> {
    assertAlive("surfaceToInputCanvas-enter");
    const width = Math.max(1, surface.width | 0);
    const height = Math.max(1, surface.height | 0);
    if (!brokenCanvasSwapchain) {
      let entry = canvasInputCanvases.get(key);
      if (!entry || entry.mode !== "webgpu") {
        if (entry) disposeCanvasInputEntry(entry);
        const c = new OffscreenCanvas(width, height);
        const wgpuCtx = getWebGpuContext(c);
        if (wgpuCtx) {
          wgpuCtx.configure({
            device,
            format: presentationFormat,
            alphaMode: "premultiplied",
            usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.COPY_SRC,
          });
          entry = { mode: "webgpu", ownerNodeId, canvas: c, ctx: wgpuCtx, width, height };
          canvasInputCanvases.set(key, entry);
        }
      }
      if (entry && entry.mode === "webgpu") {
        entry.ownerNodeId = ownerNodeId;
        if (entry.width !== width || entry.height !== height) {
          entry.canvas.width = width;
          entry.canvas.height = height;
          entry.width = width;
          entry.height = height;
        }
        const dstTex = entry.ctx.getCurrentTexture();
        const dstTarget: RenderTarget = { tex: dstTex, view: dstTex.createView(), format: presentationFormat, isScreen: false };
        const r = surface.region || { x: 0, y: 0, width, height };
        if (encodeSrgb && !surface.externalSource) {
          runPackPass(dstTarget.view, presentationFormat, width, height, surfView(surface)!, [0, 0, 0, 0], 2, true);
        } else {
          clearTarget(dstTarget, [0, 0, 0, 0]);
          if (surface.externalSource) {
            drawQuad(dstTarget, r, width, height, null, r, mat4Identity(), 1, null, 0, "none", null, surface.uvRot || 0, surface.externalSource);
          } else {
            drawQuad(dstTarget, r, width, height, surfView(surface), r, mat4Identity(), 1, null, 0, "none");
          }
        }
        flushEncoder();
        return entry.canvas;
      }
    }

    // Software / brokenCanvasSwapchain fallback
    stats.canvasInputCpuReadbacks += 1;
    let owned: CompositorSurface | null = null;
    const srcSurf = surface.externalSource ? (owned = materializeExternal(surface)) : surface;
    const unpacked = acquireSurface(width, height, srcSurf.region, OFFSCREEN_FORMAT);
    const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
    const byteLength = bytesPerRow * height;
    let existing = canvasInputCanvases.get(key);
    let entry: Extract<CanvasInputEntry, { readonly mode: "2d" }>;
    if (!existing || existing.mode !== "2d") {
      if (existing) disposeCanvasInputEntry(existing);
      const c = new OffscreenCanvas(width, height);
      entry = { mode: "2d", ownerNodeId, canvas: c, ctx: c.getContext("2d", { willReadFrequently: true })!, staging: null, stagingBytes: 0, imageData: null, width: 0, height: 0 };
      canvasInputCanvases.set(key, entry);
    } else {
      entry = existing;
    }
    entry.ownerNodeId = ownerNodeId;
    if (!entry.staging || entry.stagingBytes < byteLength || entry.staging.mapState !== "unmapped") {
      if (entry.staging) { try { entry.staging.destroy(); } catch {} }
      entry.staging = device.createBuffer({
        size: byteLength,
        usage: GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.MAP_READ,
      });
      entry.stagingBytes = byteLength;
    }
    const staging = entry.staging;
    let isMapped = false;
    let mapP: Promise<void> | null = null;
    try {
      runPackPass(unpacked.view!, OFFSCREEN_FORMAT, width, height, surfView(srcSurf)!, [0, 0, 0, 0], 1, encodeSrgb);
      const enc = ensureEncoder();
      enc.copyTextureToBuffer(
        { texture: unpacked.tex as GpuTexture },
        { buffer: staging, bytesPerRow, rowsPerImage: height },
        [width, height, 1],
      );
      flushEncoder();
      mapP = staging.mapAsync(GPU_MAP_MODE.READ, 0, byteLength);
      mapP.catch(() => {});
      await host.waitForFrame(mapP, signal);
      isMapped = true;
      assertAlive("surfaceToInputCanvas-readback");
      const mapped = new Uint8Array(staging.getMappedRange(0, byteLength));
      if (entry.width !== width || entry.height !== height || !entry.imageData) {
        entry.canvas.width = width;
        entry.canvas.height = height;
        entry.width = width;
        entry.height = height;
        entry.imageData = entry.ctx.createImageData(width, height);
      }
      const pixels = entry.imageData.data;
      const tightRow = width * 4;
      if (bytesPerRow === tightRow) {
        pixels.set(mapped.subarray(0, tightRow * height));
      } else {
        for (let y = 0; y < height; y++) {
          pixels.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + tightRow), y * tightRow);
        }
      }
      entry.ctx.putImageData(entry.imageData, 0, 0);
      return entry.canvas;
    } finally {
      if (isMapped) {
        try { staging.unmap(); } catch {}
      } else if (mapP) {
        void mapP.then(() => { try { staging.unmap(); } catch {} }, () => {});
      }
      releaseSurface(unpacked);
      if (owned) releaseSurface(owned);
    }
  }

  // SwiftShader 2D readback OffscreenCanvas presentation
  let readbackCanvas: OffscreenCanvas | null = null;
  let readbackCtx: OffscreenCanvasRenderingContext2D | null = null;
  let readbackImageData: ImageData | null = null;
  let readbackBuffer: GpuBuffer | null = null;
  let readbackBufferSize = 0;
  let externalUploadTex: UploadTextureEntry | null = null;

  function ensureReadbackCanvas(w: number, h: number): OffscreenCanvas {
    if (!readbackCanvas) {
      readbackCanvas = new OffscreenCanvas(w, h);
      readbackCtx = readbackCanvas.getContext("2d", { willReadFrequently: true });
    }
    if (readbackCanvas.width !== w || readbackCanvas.height !== h) {
      readbackCanvas.width = w;
      readbackCanvas.height = h;
      readbackImageData = null;
    }
    if (!readbackImageData) {
      readbackImageData = readbackCtx!.createImageData(w, h);
    }
    return readbackCanvas;
  }

  async function presentTextureViaReadback(
    tex: BackendTexture,
    w: number,
    h: number,
    unpremultiply: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const bytesPerRow = (w * 4 + 255) & ~255;
    const needed = bytesPerRow * h;
    if (!readbackBuffer || readbackBufferSize < needed || readbackBuffer.mapState !== "unmapped") {
      if (readbackBuffer) { try { readbackBuffer.destroy(); } catch {} }
      readbackBuffer = device.createBuffer({
        size: needed,
        usage: GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.MAP_READ,
      });
      readbackBufferSize = needed;
    }
    const buf = readbackBuffer;
    flushAllPendingClears();
    const enc = ensureEncoder();
    enc.copyTextureToBuffer({ texture: tex as GpuTexture }, { buffer: buf, bytesPerRow, rowsPerImage: h }, [w, h, 1]);
    flushEncoder();
    const mapP = buf.mapAsync(GPU_MAP_MODE.READ, 0, needed);
    mapP.catch(() => {});
    let isMapped = false;
    try {
      await host.waitForFrame(mapP, signal);
      isMapped = true;
      assertAlive("presentTextureViaReadback");
      const mapped = new Uint8Array(buf.getMappedRange(0, needed));
      ensureReadbackCanvas(w, h);
      const out = readbackImageData!.data;
      const rowBytes = w * 4;
      if (!unpremultiply) {
        for (let y = 0; y < h; y++) {
          out.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + rowBytes), y * rowBytes);
        }
      } else {
        for (let y = 0; y < h; y++) {
          let sOff = y * bytesPerRow;
          let dOff = y * rowBytes;
          for (let x = 0; x < w; x++, sOff += 4, dOff += 4) {
            const a = mapped[sOff + 3]!;
            if (a === 255) {
              out[dOff] = mapped[sOff]!;
              out[dOff + 1] = mapped[sOff + 1]!;
              out[dOff + 2] = mapped[sOff + 2]!;
              out[dOff + 3] = 255;
            } else if (a === 0) {
              out[dOff] = 0;
              out[dOff + 1] = 0;
              out[dOff + 2] = 0;
              out[dOff + 3] = 0;
            } else {
              const inv = 255 / a;
              out[dOff] = Math.min(255, Math.round(mapped[sOff]! * inv));
              out[dOff + 1] = Math.min(255, Math.round(mapped[sOff + 1]! * inv));
              out[dOff + 2] = Math.min(255, Math.round(mapped[sOff + 2]! * inv));
              out[dOff + 3] = a;
            }
          }
        }
      }
      readbackCtx!.putImageData(readbackImageData!, 0, 0);
    } finally {
      if (isMapped) {
        try { buf.unmap(); } catch {}
      } else {
        void mapP.then(() => { try { buf.unmap(); } catch {} }, () => {});
      }
    }
  }

  function presentExternalSource(source: CanvasImageSource | VideoFrame, outputDensity = 1): boolean {
    assertAlive("presentExternalSource-enter");
    if (!source) return false;
    const s = source as {
      readonly displayWidth?: number;
      readonly codedWidth?: number;
      readonly videoWidth?: number;
      readonly naturalWidth?: number;
      readonly width?: number;
      readonly displayHeight?: number;
      readonly codedHeight?: number;
      readonly videoHeight?: number;
      readonly naturalHeight?: number;
      readonly height?: number;
    };
    const srcW = s.displayWidth || s.codedWidth || s.videoWidth || s.naturalWidth || s.width || 0;
    const srcH = s.displayHeight || s.codedHeight || s.videoHeight || s.naturalHeight || s.height || 0;
    if (srcW <= 0 || srcH <= 0) return false;
    const state = host.getState();
    const canvasW = state.canvas.width;
    const canvasH = state.canvas.height;
    const requestedDensity = (typeof outputDensity === "number" && Number.isFinite(outputDensity) && outputDensity > 0)
      ? Math.max(0.05, Math.min(4, outputDensity)) : 1;
    const pixelW = Math.abs(requestedDensity - 1) < 1e-6 ? canvasW : Math.max(2, Math.floor(canvasW * requestedDensity / 2) * 2);
    const pixelH = Math.abs(requestedDensity - 1) < 1e-6 ? canvasH : Math.max(2, Math.floor(canvasH * requestedDensity / 2) * 2);
    if (brokenCanvasSwapchain) {
      ensureReadbackCanvas(pixelW, pixelH);
      readbackCtx!.globalCompositeOperation = "copy";
      readbackCtx!.drawImage(source as CanvasImageSource, 0, 0, pixelW, pixelH);
      return true;
    }
    const screenTarget = acquireScreenTarget(pixelW, pixelH);
    const canvasRegion: PictureRect = { x: 0, y: 0, width: canvasW, height: canvasH };
    clearTarget(screenTarget, [0, 0, 0, 0]);
    const canImportExt = typeof VideoFrame === "function"
      && source instanceof VideoFrame
      && isOpaqueVideoSource(source);
    if (canImportExt) {
      drawQuad(screenTarget, canvasRegion, pixelW, pixelH, null, canvasRegion, mat4Identity(), 1, null, 0, "none", null, 0, source as VideoFrame);
    } else {
      if (!externalUploadTex || externalUploadTex.width !== srcW || externalUploadTex.height !== srcH) {
        if (externalUploadTex) destroyResource(externalUploadTex.tex);
        externalUploadTex = createUploadTexture(srcW, srcH);
      }
      uploadTexture(externalUploadTex, source as VideoSourceLike, { opaque: isOpaqueVideoSource(source) });
      drawQuad(screenTarget, canvasRegion, pixelW, pixelH, externalUploadTex.view, canvasRegion, mat4Identity(), 1, null, 0, "none");
      flushEncoder();
    }
    assertAlive("presentExternalSource-commit");
    return true;
  }

  function getOutputCanvas(): OffscreenCanvas {
    return brokenCanvasSwapchain && readbackCanvas ? readbackCanvas : canvas;
  }

  function isCpuReadbackOutput(): boolean {
    return Boolean(brokenCanvasSwapchain && readbackCanvas);
  }

  async function waitSubmittedWorkDone(): Promise<void> {
    flushEncoder();
    if (typeof device?.queue?.onSubmittedWorkDone === "function") {
      await device.queue.onSubmittedWorkDone();
    }
  }

  function resetRenderStats(): void {
    stats.leafRasterizations = 0;
    stats.float16Surfaces = 0;
    stats.canvasInputCpuReadbacks = 0;
    stats.temporalShutterFastDraws = 0;
    stats.temporalShutterBypassed = 0;
    stats.temporalInvariantHits = 0;
    stats.space3dFastDraws = 0;
    stats.space3dBspDraws = 0;
    stats.fusedColorTransferPasses = 0;
    stats.fusedClearPasses = 0;
    stats.directSurfaceHandoffs = 0;
    stats.builtinEvaluatorCalls = 0;
  }

  function getRenderStats(): CompositorRenderStats {
    return { ...stats };
  }

  const backend: CompositorBackend = {
    backendKind: "webgpu",
    canvas,
    presentationFormat,
    brokenCanvasSwapchain,
    brokenCopyExternalImage,
    supportsExternalVideoTexture: !brokenCopyExternalImage,
    maxTexSize,
    maxCubeSize,
    currentFrameProvisional: false,
    emptyLutView,
    empty2dView,
    resolveCorrection,
    blendU,
    matteU,
    borderU,
    shadowCompU,
    dissolveU,
    rgbTransferBuf,
    rgbTransferF32,
    rgbTransferI32,
    rgbTransferU32,
    detailBlurU,
    detailBuf,
    detailF32,
    detailU32,
    customBuiltinsU,
    poly3dU,
    stats,
    isAlive,
    assertAlive,
    destroyResource,
    flushEncoder,
    discardPendingEncoder,
    beginFrame,
    endFrame,
    getFrameSerial: () => frameSerial,
    textureLedger,
    acquireScreenTarget,
    acquireSurface,
    releaseSurface,
    clearSurfacePool,
    createUploadTexture,
    createPersistentRenderTexture,
    createDataTexture2d,
    createLut3dTexture,
    generateMipmaps,
    uploadTexture,
    clearTarget,
    flushPendingClear,
    flushAllPendingClears,
    copySurfaceToSurface,
    drawQuad,
    runFullPass,
    compileCustomShader,
    compileCustomShaderAsync,
    runCustomPass,
    drawPoly3dBatch,
    runPackPass,
    runColorSpaceConvertPass,
    runVideoNormPass,
    runExternalVideoNormPass,
    runGaussianBlurPass,
    renderSurfaceToInputCanvas,
    pruneInputCanvases,
    pruneInputCanvasesNotIn,
    clearInputCanvases,
    ensurePackSurface,
    startReadbackSlot,
    readPackedSlot,
    discardPackedSlot,
    presentExternalSource,
    presentTextureViaReadback,
    getOutputCanvas,
    isCpuReadbackOutput,
    waitSubmittedWorkDone,
    getGpuInfo(): GpuInfo {
      return {
        backend: "webgpu",
        backendReason,
        vendor,
        renderer,
        hardwareAccelerated: !isFallback,
        brokenCanvasSwapchain,
        brokenCopyExternalImage,
      };
    },
    resetRenderStats,
    getRenderStats,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      endActivePass();
      currentEncoder = null;
      clearInputCanvases();
      if (readbackBuffer) { try { readbackBuffer.destroy(); } catch {} readbackBuffer = null; readbackBufferSize = 0; }
      readbackImageData = null;
      if (externalUploadTex) { try { externalUploadTex.tex.destroy(); } catch {} externalUploadTex = null; }
      for (const s of surfaceLru) { try { surfTex(s)?.destroy(); } catch {} }
      for (const res of pendingDestroy.splice(0)) { try { res.destroy(); } catch {} }
      if (packSurf) { try { packSurf.tex.destroy(); } catch {} packSurf = null; }
      for (const slot of readbackSlots) {
        slot.mapPromise = null;
        if (slot.buf) { try { slot.buf.destroy(); } catch {} slot.buf = null; }
        slot.byteLength = 0;
      }
      for (const ch of uniformChunks) { try { ch.gpuBuf.destroy(); } catch {} }
      uniformChunks.length = 0;
      for (const ch of vertexChunks) { try { ch.gpuBuf.destroy(); } catch {} }
      vertexChunks.length = 0;
      poly3dPipeCache.clear();
      customGroup0BglCache.clear();
      try { emptyLutTex.destroy(); } catch {}
      try { empty2dTex.destroy(); } catch {}
      resolveCorrection.dispose();
      surfaceLru.length = 0;
      surfaceBuckets.clear();
      ledgerController.clear();
      fullPipeCache.clear();
      blitPipeCache.clear();
      readbackCanvas = null;
      readbackCtx = null;
      uploadScratchCanvas = null;
      uploadScratchCtx = null;
      try { ctx?.unconfigure(); } catch {}
      try { device.destroy(); } catch {}
    },
  };

  return backend;
}
