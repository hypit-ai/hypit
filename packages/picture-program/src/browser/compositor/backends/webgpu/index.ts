import {
  detectWorkerPlatform,
  isConstrainedGpuDevice,
  isSoftwareGpuText,
  type BackendCapabilities,
} from "../../../../backend-policy.js";
import {
  BUILTIN_BLIT_2D_PIPELINE,
  BUILTIN_FULL_PIPELINE_BY_NAME,
  BUILTIN_FULL_PIPELINE_SPECS,
  BUILTIN_POLY_3D_DEPTH_PIPELINE,
  BUILTIN_POLY_3D_PIPELINE,
  type BuiltinFullPipelineName,
  type BuiltinFullPipelineSpec,
} from "../../../../builtin-pipeline-specs.js";
import type { PictureSamplerSpec } from "../../../../gpu-compositor.js";
import {
  wgslBlitExternalSource,
  wgslVideoNormExternalSource,
} from "../../../../webgpu-shaders.js";
import { createFatalGpuRenderError } from "../../../../wgsl-params.js";
import {
  GPU_BUFFER_USAGE,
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
  type GpuCommandEncoder,
  type GpuCompilationMessage,
  type GpuComputePipeline,
  type GpuComputePipelineDescriptor,
  type GpuDestroyable,
  type GpuDevice,
  type GpuError,
  type GpuRenderPassEncoder,
  type GpuRenderPipeline,
  type GpuRenderPipelineDescriptor,
  type GpuSampler,
  type GpuShaderModule,
  type GpuTexture,
  type GpuTextureFormat,
  type GpuTextureView,
} from "../../../webgpu-types.js";
import type {
  BlitBlendMode,
  CompileCustomShaderDesc,
  CompiledCustomShaderHandle,
  CreateGpuTextureDesc,
  GpuDriver,
  GpuRenderTarget,
  GpuTextureHandle,
  Poly3dDrawBatchItem,
} from "../../gpu-driver.js";
import {
  estimateTextureBytes,
  type GpuLedgerController,
} from "../../gpu-ledger.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  createDeviceLostError,
  type CompositorHostDeps,
  type DecodedImage16,
  type GpuInfo,
  type OffscreenSurfaceFormat,
  type PlanarYuvFrame,
  type VideoSourceLike,
} from "../../types.js";
import { createWebGpuOpticalFlowDriver } from "./optical-flow.js";
import { createWebGpuReadbackController, type WebGpuTrackedBuffer } from "./readback.js";
import { asWebGpuTex, type WebGpuCustomShaderHandle, type WebGpuTextureHandle } from "./types.js";

/**
 * Layer 4 isolated WebGPU thin `GpuDriver` implementation.
 *
 * All GPU vendor/driver routing and constrained-GPU classification live in `backend-policy.ts`;
 * all surface pooling, pending clears, and uniform packing live in Layer 2 `compositor-core.ts`.
 */

type RingChunk = {
  readonly tracked: WebGpuTrackedBuffer;
  readonly gpuBuf: GpuBuffer;
  readonly cpu: Uint8Array;
  offset: number;
};

type WebGpuScreenTarget = GpuRenderTarget & {
  readonly kind: "screen";
  readonly _screenView: GpuTextureView;
};

const WEBGPU_CAPABILITIES: BackendCapabilities = Object.freeze({
  compute: true,
  floatRenderTarget: true,
  floatBlend: true,
  integerTexture: true,
  readback16Bit: true,
  zeroCopyExternalVideo: true,
});

export type CreateWebGpuDriverInput = {
  readonly canvas: OffscreenCanvas;
  readonly onDeviceLost: ((reason: string) => void) | null;
  readonly host: CompositorHostDeps;
  readonly ledger: GpuLedgerController;
  readonly backendReason: string;
  readonly preacquiredAdapter?: GpuAdapter | null;
  readonly usedFallbackRequest?: boolean;
};

export async function createWebGpuDriver(input: CreateWebGpuDriverInput): Promise<GpuDriver> {
  const { canvas, onDeviceLost, host, ledger, backendReason } = input;
  const { textureLedger } = ledger;
  const gpu = getNavigatorGpu();
  if (!gpu) {
    throw new Error("WebGPU (navigator.gpu) is unavailable in this browser context (requires a Secure Context and WebGPU-capable browser).");
  }

  let adapter = input.preacquiredAdapter ?? null;
  let usedFallbackRequest = Boolean(input.usedFallbackRequest);
  if (!adapter) {
    adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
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
  const isFallback = Boolean(usedFallbackRequest || adapter.isFallbackAdapter || isSoftwareGpuText(desc));
  const vendor = adapterInfo.vendor || "";
  const architecture = adapterInfo.architecture || "";
  const renderer = adapterInfo.description || adapterInfo.device || adapterInfo.architecture || adapterInfo.vendor || "WebGPU";
  const platform = detectWorkerPlatform();
  const deviceMemoryGiB = typeof navigator !== "undefined"
    ? (navigator as { readonly deviceMemory?: number }).deviceMemory
    : undefined;
  const constrainedGpu = isConstrainedGpuDevice({
    platform,
    rendererText: desc,
    isFallback,
    ...(deviceMemoryGiB === undefined ? {} : { deviceMemoryGiB }),
  });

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
  const brokenCanvasSwapchain = forceOffscreen || (isFallback && platform === "linux");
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

  const info: GpuInfo = {
    backend: "webgpu",
    backendReason,
    vendor,
    architecture,
    renderer,
    hardwareAccelerated: !isFallback,
    isFallbackAdapter: isFallback,
    constrainedGpu,
    brokenCanvasSwapchain,
    brokenCopyExternalImage,
    capabilities: WEBGPU_CAPABILITIES,
  };

  let disposed = false;
  let deviceLost = false;
  let pendingGpuError: string | null = null;
  if (typeof device.addEventListener === "function") {
    device.addEventListener("uncapturederror", event => {
      try {
        const err = event?.error as { readonly message?: string } | undefined;
        const message = err?.message || String(err || event);
        if (pendingGpuError === null) pendingGpuError = message;
        console.error("[hypit:webgpu] uncaptured error:", message);
      } catch {}
    });
  }
  void device.lost.then(lostInfo => {
    deviceLost = true;
    if (!disposed && typeof onDeviceLost === "function") {
      onDeviceLost(lostInfo?.message || lostInfo?.reason || "device-lost");
    }
  });

  function isAlive(): boolean {
    return !disposed && !deviceLost;
  }
  function assertAlive(stage: string): void {
    if (!isAlive()) throw createDeviceLostError(stage);
  }
  function reportError(message: string): void {
    if (pendingGpuError === null) pendingGpuError = message;
  }
  function consumeError(stage: string): void {
    if (pendingGpuError !== null) {
      const message = pendingGpuError;
      pendingGpuError = null;
      throw createFatalGpuRenderError(`WebGPU uncaptured error (${stage}): ${message}`);
    }
  }
  async function runValidatedWork(label: string, fn: () => void): Promise<void> {
    assertAlive(label);
    const hasScopes = typeof device.pushErrorScope === "function" && typeof device.popErrorScope === "function";
    if (!hasScopes) {
      fn();
      consumeError(label);
      return;
    }
    device.pushErrorScope!("validation");
    let scopePromise: Promise<GpuError | null>;
    try {
      fn();
    } finally {
      scopePromise = device.popErrorScope!();
    }
    const err = await scopePromise;
    if (err !== null) {
      throw createFatalGpuRenderError(`WebGPU validation error (${label}): ${err.message}`);
    }
    consumeError(label);
  }

  const maxTexSize = Math.min(8192, device.limits?.maxTextureDimension2D || 4096);
  const maxCubeSize = Math.min(256, device.limits?.maxTextureDimension3D || 64);
  const uniformAlign = Math.max(256, device.limits?.minUniformBufferOffsetAlignment || 256);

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
  const nearestSampler = device.createSampler({
    magFilter: "nearest",
    minFilter: "nearest",
    mipmapFilter: "nearest",
    addressModeU: "clamp-to-edge",
    addressModeV: "clamp-to-edge",
    addressModeW: "clamp-to-edge",
  });
  const customSamplerCache = new Map<string, GpuSampler>();
  function getSampler(spec: PictureSamplerSpec): GpuSampler {
    const rawU = spec.addressModeU ?? spec.addressMode ?? "clamp-to-edge";
    const rawV = spec.addressModeV ?? spec.addressMode ?? "clamp-to-edge";
    const addressModeU = rawU === "transparent-border" ? "clamp-to-edge" : rawU;
    const addressModeV = rawV === "transparent-border" ? "clamp-to-edge" : rawV;
    const filter = spec.filter ?? "linear";
    if (addressModeU === "clamp-to-edge" && addressModeV === "clamp-to-edge") {
      if (filter === "linear") return linearSampler;
      if (filter === "mipmap-linear") return mipSampler;
      if (filter === "nearest") return nearestSampler;
    }
    const key = `${addressModeU}|${addressModeV}|${filter}`;
    let sampler = customSamplerCache.get(key);
    if (!sampler) {
      sampler = device.createSampler(
        filter === "nearest"
          ? { magFilter: "nearest", minFilter: "nearest", mipmapFilter: "nearest", addressModeU, addressModeV, addressModeW: "clamp-to-edge" }
          : filter === "mipmap-linear"
            ? { magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU, addressModeV, addressModeW: "clamp-to-edge", maxAnisotropy: 8 }
            : { magFilter: "linear", minFilter: "linear", addressModeU, addressModeV, addressModeW: "clamp-to-edge" },
      );
      customSamplerCache.set(key, sampler);
    }
    return sampler;
  }

  const pendingDestroy: GpuDestroyable[] = [];
  let currentEncoder: GpuCommandEncoder | null = null;
  let activePass: GpuRenderPassEncoder | null = null;
  let activePassView: GpuTextureView | null = null;
  let activePassW = -1;
  let activePassH = -1;

  function destroyResource(res: GpuDestroyable | null | undefined): void {
    if (!res) return;
    if (currentEncoder) pendingDestroy.push(res);
    else { try { res.destroy(); } catch {} }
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

  const noopEvict = (): void => {};

  function allocTrackedBuffer(bufDesc: {
    readonly size: number;
    readonly usage: number;
    readonly pinned?: boolean;
    readonly evict?: () => void;
  }): WebGpuTrackedBuffer {
    const bytes = Math.max(4, Math.ceil(bufDesc.size / 4) * 4);
    const buf = device.createBuffer({ size: bytes, usage: bufDesc.usage });
    let destroyed = false;
    const handle = textureLedger.register({
      bytes,
      ...(bufDesc.pinned !== undefined ? { pinned: bufDesc.pinned } : {}),
      evict: bufDesc.evict ?? noopEvict,
    });
    return {
      buf,
      bytes,
      ledger: handle,
      destroy(immediate = false): void {
        if (destroyed) return;
        destroyed = true;
        handle.remove();
        if (immediate) { try { buf.destroy(); } catch {} }
        else destroyResource(buf);
      },
    };
  }

  function createTexture(descTex: CreateGpuTextureDesc): WebGpuTextureHandle {
    const dimension = descTex.dimension ?? "2d";
    const width = Math.max(1, Math.min(maxTexSize, descTex.width | 0));
    const height = Math.max(1, Math.min(maxTexSize, descTex.height | 0));
    const depthOrArrayLayers = Math.max(1, (descTex.depthOrArrayLayers ?? 1) | 0);
    const mipLevelCount = Math.max(1, (descTex.mipLevelCount ?? 1) | 0);
    let usage = GPU_TEXTURE_USAGE.TEXTURE_BINDING;
    if (descTex.renderTarget) usage |= GPU_TEXTURE_USAGE.RENDER_ATTACHMENT;
    if (descTex.storage) usage |= GPU_TEXTURE_USAGE.STORAGE_BINDING;
    if (descTex.copySrc) usage |= GPU_TEXTURE_USAGE.COPY_SRC;
    if (descTex.copyDst) usage |= GPU_TEXTURE_USAGE.COPY_DST;
    const raw = device.createTexture({
      size: [width, height, depthOrArrayLayers],
      ...(dimension === "3d" ? { dimension: "3d" as const } : {}),
      format: descTex.format,
      ...(mipLevelCount > 1 ? { mipLevelCount } : {}),
      usage,
    });
    const view = raw.createView();
    const renderView = mipLevelCount > 1 ? raw.createView({ baseMipLevel: 0, mipLevelCount: 1 }) : view;
    const bytes = estimateTextureBytes(width, height, descTex.format, mipLevelCount, depthOrArrayLayers);
    let destroyed = false;
    const ledgerHandle = textureLedger.register({
      bytes,
      ...(descTex.pinned !== undefined ? { pinned: descTex.pinned } : {}),
      evict: descTex.evict ?? noopEvict,
    });
    return {
      raw,
      view,
      renderView,
      width,
      height,
      depthOrArrayLayers,
      dimension,
      format: descTex.format,
      mipLevelCount,
      storage: descTex.storage === true,
      bytes,
      ledger: ledgerHandle,
      destroy(immediate = false): void {
        if (destroyed) return;
        destroyed = true;
        ledgerHandle.remove();
        if (immediate) { try { raw.destroy(); } catch {} }
        else destroyResource(raw);
      },
    };
  }

  // Uniform & vertex ring chunks
  const UNIFORM_CHUNK_SIZE = 256 * 1024;
  const uniformChunks: RingChunk[] = [];
  let activeChunkIdx = 0;
  function allocUniformChunk(): RingChunk {
    const tracked = allocTrackedBuffer({
      size: UNIFORM_CHUNK_SIZE,
      usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
      pinned: true,
    });
    return { tracked, gpuBuf: tracked.buf, cpu: new Uint8Array(UNIFORM_CHUNK_SIZE), offset: 0 };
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
  const vertexChunks: RingChunk[] = [];
  let activeVertexChunkIdx = 0;
  function allocVertexChunk(): RingChunk {
    const tracked = allocTrackedBuffer({
      size: VERTEX_CHUNK_SIZE,
      usage: GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.COPY_DST,
      pinned: true,
    });
    return { tracked, gpuBuf: tracked.buf, cpu: new Uint8Array(VERTEX_CHUNK_SIZE), offset: 0 };
  }
  function writeVertexFloats(f32: Float32Array): { readonly buffer: GpuBuffer; readonly offset: number } {
    const bytes = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
    const len = bytes.byteLength;
    const aligned = Math.ceil(Math.max(4, len) / 4) * 4;
    if (aligned > VERTEX_CHUNK_SIZE) {
      ensureRawEncoder();
      const tracked = allocTrackedBuffer({ size: aligned, usage: GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.COPY_DST, pinned: true });
      device.queue.writeBuffer(tracked.buf, 0, bytes);
      tracked.destroy();
      return { buffer: tracked.buf, offset: 0 };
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

  // YUV scratch ring (3 slots)
  type YuvScratchSlot = {
    y: WebGpuTextureHandle | null;
    u: WebGpuTextureHandle | null;
    v: WebGpuTextureHandle | null;
  };
  const YUV_SCRATCH_RING_SIZE = 3;
  const yuvScratchRing: YuvScratchSlot[] = Array.from({ length: YUV_SCRATCH_RING_SIZE }, () => ({
    y: null,
    u: null,
    v: null,
  }));
  let yuvScratchNextSlot = 0;

  function flush(): void {
    opticalFlow.flushBatch();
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
    yuvScratchNextSlot = 0;
    if (pendingDestroy.length > 0) {
      const list = pendingDestroy.splice(0);
      for (const res of list) { try { res.destroy(); } catch {} }
    }
  }

  function discardPending(): void {
    opticalFlow.flushBatch();
    endActivePass();
    yuvScratchNextSlot = 0;
    if (currentEncoder) {
      currentEncoder = null;
      for (let i = 0; i <= activeChunkIdx && i < uniformChunks.length; i++) uniformChunks[i]!.offset = 0;
      activeChunkIdx = 0;
      for (let i = 0; i <= activeVertexChunkIdx && i < vertexChunks.length; i++) vertexChunks[i]!.offset = 0;
      activeVertexChunkIdx = 0;
      for (const res of pendingDestroy.splice(0)) { try { res.destroy(); } catch {} }
    }
  }

  // Pipeline & BindGroupLayout derivation from `BUILTIN_FULL_PIPELINE_SPECS`
  const createPipeAsync = typeof device.createRenderPipelineAsync === "function"
    ? (d: GpuRenderPipelineDescriptor): Promise<GpuRenderPipeline> => device.createRenderPipelineAsync!(d)
    : (d: GpuRenderPipelineDescriptor): Promise<GpuRenderPipeline> => Promise.resolve(device.createRenderPipeline(d));
  const createComputePipeAsync = typeof device.createComputePipelineAsync === "function"
    ? (d: GpuComputePipelineDescriptor): Promise<GpuComputePipeline> => device.createComputePipelineAsync!(d)
    : (d: GpuComputePipelineDescriptor): Promise<GpuComputePipeline> => Promise.resolve(device.createComputePipeline(d));

  async function createValidatedShaderModule(sInput: {
    readonly label: string;
    readonly code: string;
    readonly failurePrefix: string;
    readonly formatErrors?: (messages: readonly GpuCompilationMessage[]) => string;
  }): Promise<GpuShaderModule> {
    const hasScopes = typeof device.pushErrorScope === "function" && typeof device.popErrorScope === "function";
    let module!: GpuShaderModule;
    let scopePromise: Promise<GpuError | null> = Promise.resolve(null);
    if (hasScopes) device.pushErrorScope!("validation");
    try {
      module = device.createShaderModule({ label: sInput.label, code: sInput.code });
    } finally {
      if (hasScopes) scopePromise = device.popErrorScope!();
    }
    const [scopeError, compInfo] = await Promise.all([
      scopePromise,
      typeof module.getCompilationInfo === "function" ? module.getCompilationInfo() : Promise.resolve(null),
    ]);
    const errors = compInfo?.messages?.filter(m => m.type === "error") ?? [];
    if (errors.length > 0) {
      if (sInput.formatErrors) {
        throw createFatalGpuRenderError(sInput.formatErrors(errors));
      }
      const detail = errors
        .map(e => `${e.lineNum > 0 ? `L${e.lineNum}:${e.linePos} ` : ""}${e.message}`)
        .join("; ");
      throw createFatalGpuRenderError(`${sInput.failurePrefix} failed WGSL compilation: ${detail}`);
    }
    if (scopeError !== null) {
      throw createFatalGpuRenderError(`${sInput.failurePrefix} validation failed: ${scopeError.message}`);
    }
    return module;
  }

  async function createValidatedPipeline<T>(pInput: {
    readonly failurePrefix: string;
    readonly create: () => Promise<T>;
  }): Promise<T> {
    const hasScopes = typeof device.pushErrorScope === "function" && typeof device.popErrorScope === "function";
    let pipePromise!: Promise<T>;
    let scopePromise: Promise<GpuError | null> = Promise.resolve(null);
    if (hasScopes) device.pushErrorScope!("validation");
    try {
      pipePromise = pInput.create();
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
      throw createFatalGpuRenderError(`${pInput.failurePrefix} creation failed: ${msg}`, { cause: reason });
    }
    if (scopeSettled.status === "fulfilled" && scopeSettled.value !== null) {
      throw createFatalGpuRenderError(`${pInput.failurePrefix} validation failed: ${scopeSettled.value.message}`);
    }
    return pipeSettled.value;
  }

  const builtinBglCache = new Map<string, GpuBindGroupLayout>();
  function getBuiltinFullBgl(spec: BuiltinFullPipelineSpec): GpuBindGroupLayout {
    const sig = `${spec.hasUniform ? 1 : 0}|${spec.hasSampler ? 1 : 0}|${spec.firstTextureBinding}|${spec.textures.join(",")}`;
    let bgl = builtinBglCache.get(sig);
    if (!bgl) {
      const entries: GpuBindGroupLayoutEntry[] = [];
      if (spec.hasUniform) {
        entries.push({ binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } });
      }
      if (spec.hasSampler) {
        entries.push({ binding: spec.hasUniform ? 1 : 0, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } });
      }
      for (let i = 0; i < spec.textures.length; i++) {
        const kind = spec.textures[i]!;
        const sampleType = kind === "uint-2d" ? "uint" : kind === "unfilterable-2d" ? "unfilterable-float" : "float";
        const viewDimension = kind === "float-3d" ? "3d" : "2d";
        entries.push({
          binding: spec.firstTextureBinding + i,
          visibility: GPU_SHADER_STAGE.FRAGMENT,
          texture: { sampleType, viewDimension },
        });
      }
      bgl = device.createBindGroupLayout({ entries });
      builtinBglCache.set(sig, bgl);
    }
    return bgl;
  }

  const fullModules = new Map<BuiltinFullPipelineName, GpuShaderModule>();
  const fullBgls = new Map<BuiltinFullPipelineName, GpuBindGroupLayout>();
  for (const spec of BUILTIN_FULL_PIPELINE_SPECS) {
    fullModules.set(spec.name, device.createShaderModule({ label: spec.name, code: spec.wgsl }));
    fullBgls.set(spec.name, getBuiltinFullBgl(spec));
  }

  const modBlit2d = device.createShaderModule({ label: "blit2d", code: BUILTIN_BLIT_2D_PIPELINE.wgsl });
  const modBlitExt = device.createShaderModule({ label: "blitExt", code: wgslBlitExternalSource });
  const modVideoNormExt = device.createShaderModule({ label: "videoNormExt", code: wgslVideoNormExternalSource });
  const modPoly3d = device.createShaderModule({ label: "poly3d", code: BUILTIN_POLY_3D_PIPELINE.wgsl });
  const modPoly3dDepth = device.createShaderModule({ label: "poly3dDepth", code: BUILTIN_POLY_3D_DEPTH_PIPELINE.wgsl });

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
  const bglVideoNormExt = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } },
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
  const customGroup1Bgl = device.createBindGroupLayout({
    entries: [{ binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT | GPU_SHADER_STAGE.COMPUTE, buffer: { type: "uniform" } }],
  });
  const customGroup0BglCache = new Map<string, GpuBindGroupLayout>();
  function getCustomFragmentBgl0(texCount: number, extraSamplerCount: number): GpuBindGroupLayout {
    const key = `f:${texCount}:${extraSamplerCount}`;
    let bgl = customGroup0BglCache.get(key);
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
      bgl = device.createBindGroupLayout({ entries });
      customGroup0BglCache.set(key, bgl);
    }
    return bgl;
  }
  function getCustomComputeBgl0(texCount: number, extraSamplerCount: number, fmt: OffscreenSurfaceFormat): GpuBindGroupLayout {
    const key = `c:${fmt}:${texCount}:${extraSamplerCount}`;
    let bgl = customGroup0BglCache.get(key);
    if (!bgl) {
      const entries: GpuBindGroupLayoutEntry[] = [
        { binding: 0, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPU_SHADER_STAGE.COMPUTE, sampler: { type: "filtering" } },
        { binding: 2, visibility: GPU_SHADER_STAGE.COMPUTE, storageTexture: { access: "write-only", format: fmt, viewDimension: "2d" } },
      ];
      for (let i = 0; i < texCount; i++) {
        entries.push({ binding: 3 + i, visibility: GPU_SHADER_STAGE.COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } });
      }
      for (let s = 0; s < extraSamplerCount; s++) {
        entries.push({ binding: 3 + texCount + s, visibility: GPU_SHADER_STAGE.COMPUTE, sampler: { type: "filtering" } });
      }
      bgl = device.createBindGroupLayout({ entries });
      customGroup0BglCache.set(key, bgl);
    }
    return bgl;
  }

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

  const fullPipeCache = new Map<string, GpuRenderPipeline>();
  function getFullPipeline(name: BuiltinFullPipelineName, format: GpuTextureFormat = OFFSCREEN_FORMAT): GpuRenderPipeline {
    const fmt = format || OFFSCREEN_FORMAT;
    const key = name + ":" + fmt;
    let pipe = fullPipeCache.get(key);
    if (!pipe) {
      const spec = BUILTIN_FULL_PIPELINE_BY_NAME[name];
      pipe = device.createRenderPipeline(makeFullPipelineDesc(key, fullModules.get(name)!, spec.fsEntry, fullBgls.get(name)!, fmt));
      fullPipeCache.set(key, pipe);
    }
    return pipe;
  }

  const videoNormExtPipeCache = new Map<string, GpuRenderPipeline>();
  function getVideoNormExtPipeline(format: GpuTextureFormat = OFFSCREEN_FORMAT): GpuRenderPipeline {
    const fmt = format || OFFSCREEN_FORMAT;
    let pipe = videoNormExtPipeCache.get(fmt);
    if (!pipe) {
      pipe = device.createRenderPipeline(makeFullPipelineDesc("videoNormExt:" + fmt, modVideoNormExt, "fs_video_norm", bglVideoNormExt, fmt));
      videoNormExtPipeCache.set(fmt, pipe);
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
  let poly3dDepthPipe: GpuRenderPipeline | null = null;
  function getPoly3dDepthPipeline(): GpuRenderPipeline {
    if (!poly3dDepthPipe) {
      poly3dDepthPipe = device.createRenderPipeline({
        label: "poly3d:depth:rgba16float",
        layout: plPoly3d,
        vertex: {
          module: modPoly3dDepth,
          entryPoint: "vs_poly3d_depth",
          buffers: [{
            arrayStride: 20,
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x3" },
              { shaderLocation: 1, offset: 12, format: "float32x2" },
            ],
          }],
        },
        fragment: { module: modPoly3dDepth, entryPoint: "fs_poly3d_depth", targets: [{ format: FLOAT16_FORMAT }] },
        primitive: { topology: "triangle-list", cullMode: "none" },
      });
    }
    return poly3dDepthPipe;
  }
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
          entryPoint: "vs_poly3d",
          buffers: [{
            arrayStride: 20,
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x3" },
              { shaderLocation: 1, offset: 12, format: "float32x2" },
            ],
          }],
        },
        fragment: { module: modPoly3d, entryPoint: "fs_poly3d", targets: [{ format: fmt, ...(blend ? { blend } : {}) }] },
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
        fragment: { module, entryPoint: "fs_blit", targets: [{ format: targetFmt, ...(blend ? { blend } : {}) }] },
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

  // Startup parallel precompilation
  const startupFullSpecs = BUILTIN_FULL_PIPELINE_SPECS.filter(s => s.precompileOnStartup);
  const hotBlitSpecs = [
    makeBlitPipelineDesc(false, OFFSCREEN_FORMAT, "over"),
    makeBlitPipelineDesc(false, OFFSCREEN_FORMAT, "none"),
    makeBlitPipelineDesc(true, OFFSCREEN_FORMAT, "over"),
    ...(presentationFormat !== OFFSCREEN_FORMAT ? [
      makeBlitPipelineDesc(false, presentationFormat, "over"),
      makeBlitPipelineDesc(true, presentationFormat, "none"),
    ] : []),
  ];
  const compiledStartup = await Promise.all([
    ...startupFullSpecs.map(spec =>
      createPipeAsync(makeFullPipelineDesc(spec.name + ":" + OFFSCREEN_FORMAT, fullModules.get(spec.name)!, spec.fsEntry, fullBgls.get(spec.name)!, OFFSCREEN_FORMAT)),
    ),
    createPipeAsync(makeFullPipelineDesc("videoNormExt:" + OFFSCREEN_FORMAT, modVideoNormExt, "fs_video_norm", bglVideoNormExt, OFFSCREEN_FORMAT)),
    ...hotBlitSpecs.map(s => createPipeAsync(s.desc)),
  ]);
  for (let i = 0; i < startupFullSpecs.length; i++) {
    fullPipeCache.set(startupFullSpecs[i]!.name + ":" + OFFSCREEN_FORMAT, compiledStartup[i]!);
  }
  videoNormExtPipeCache.set(OFFSCREEN_FORMAT, compiledStartup[startupFullSpecs.length]!);
  for (let i = 0; i < hotBlitSpecs.length; i++) {
    blitPipeCache.set(hotBlitSpecs[i]!.key, compiledStartup[startupFullSpecs.length + 1 + i]!);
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
          { binding: 1, resource: nearest ? nearestSampler : mipSampler },
          { binding: 2, resource: srcView },
        ],
      });
      byBuf.set(buf, bg);
    }
    return bg;
  }

  // Empty sentinel textures (pinned in shared ledger)
  const emptyLutTex = createTexture({
    width: 1,
    height: 1,
    depthOrArrayLayers: 1,
    dimension: "3d",
    format: "rgba16float",
    copyDst: true,
    pinned: true,
  });
  device.queue.writeTexture({ texture: emptyLutTex.raw }, new Uint16Array([0, 0, 0, 0x3c00]), { bytesPerRow: 8, rowsPerImage: 1 }, [1, 1, 1]);

  const empty2dTex = createTexture({
    width: 1,
    height: 1,
    format: OFFSCREEN_FORMAT,
    copyDst: true,
    pinned: true,
  });
  device.queue.writeTexture({ texture: empty2dTex.raw }, new Uint8Array([0, 0, 0, 0]), { bytesPerRow: 4, rowsPerImage: 1 }, [1, 1, 1]);

  const emptyU16Tex = createTexture({
    width: 1,
    height: 1,
    format: "r16uint",
    copyDst: true,
    pinned: true,
  });
  device.queue.writeTexture({ texture: emptyU16Tex.raw }, new Uint16Array([0]), { bytesPerRow: 2, rowsPerImage: 1 }, [1, 1, 1]);

  function ensureYuvScratchPlane(
    slot: YuvScratchSlot,
    plane: "y" | "u" | "v",
    width: number,
    height: number,
    format: GpuTextureFormat,
  ): WebGpuTextureHandle {
    const current = slot[plane];
    if (current && current.width === width && current.height === height && current.format === format) {
      current.ledger.touch();
      textureLedger.pinForFrame(current.ledger);
      return current;
    }
    if (current) {
      current.destroy();
      slot[plane] = null;
    }
    const created = createTexture({
      width,
      height,
      format,
      copyDst: true,
      evict: () => {
        if (slot[plane] === created) {
          slot[plane] = null;
          created.destroy();
        }
      },
    });
    textureLedger.pinForFrame(created.ledger);
    slot[plane] = created;
    return created;
  }

  function resolveTargetView(target: GpuRenderTarget): GpuTextureView {
    if (target.kind === "texture") return asWebGpuTex(target.tex).renderView;
    return (target as WebGpuScreenTarget)._screenView;
  }

  function uploadTextureData(
    tex: GpuTextureHandle,
    data: ArrayBufferView,
    layout: {
      readonly offset?: number;
      readonly bytesPerRow: number;
      readonly rowsPerImage: number;
      readonly width?: number;
      readonly height?: number;
      readonly depthOrArrayLayers?: number;
    },
  ): void {
    const wt = asWebGpuTex(tex);
    const w = layout.width ?? wt.width;
    const h = layout.height ?? wt.height;
    const d = layout.depthOrArrayLayers ?? wt.depthOrArrayLayers;
    device.queue.writeTexture(
      { texture: wt.raw },
      data,
      {
        ...(layout.offset !== undefined ? { offset: layout.offset } : {}),
        bytesPerRow: layout.bytesPerRow,
        rowsPerImage: layout.rowsPerImage,
      },
      [w, h, d],
    );
  }

  let rgbaUploadScratch: Uint8Array | null = null;
  let uploadScratchCanvas: OffscreenCanvas | null = null;
  let uploadScratchCtx: OffscreenCanvasRenderingContext2D | null = null;

  function uploadExternalImage(
    tex: GpuTextureHandle,
    source: VideoSourceLike,
    opts?: { readonly opaque?: boolean; readonly premultiplied?: boolean },
  ): void {
    if (currentEncoder) flush();
    const wt = asWebGpuTex(tex);
    const opaque = opts?.opaque === true;
    const premultiplied = opts?.premultiplied === true;
    const imgSource = source as CanvasImageSource;
    if (brokenCopyExternalImage) {
      const w = wt.width;
      const h = wt.height;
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
          throw new Error("Canvas visual was tainted by a cross-origin image; use context.input(name) or context.loadImage(id).", { cause: error });
        }
        throw error;
      }
      const raw = new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength);
      const rowBytes = w * 4;
      if (opaque || premultiplied) {
        device.queue.writeTexture({ texture: wt.raw }, raw, { bytesPerRow: rowBytes, rowsPerImage: h }, [w, h, 1]);
        return;
      }
      const needed = rowBytes * h;
      if (!rgbaUploadScratch || rgbaUploadScratch.byteLength < needed) rgbaUploadScratch = new Uint8Array(needed);
      const dst = rgbaUploadScratch;
      for (let i = 0; i < needed; i += 4) {
        const a = raw[i + 3]!;
        if (a === 255) {
          dst[i] = raw[i]!; dst[i + 1] = raw[i + 1]!; dst[i + 2] = raw[i + 2]!; dst[i + 3] = 255;
        } else if (a === 0) {
          dst[i] = 0; dst[i + 1] = 0; dst[i + 2] = 0; dst[i + 3] = 0;
        } else {
          const f = a / 255;
          dst[i] = Math.round(raw[i]! * f); dst[i + 1] = Math.round(raw[i + 1]! * f); dst[i + 2] = Math.round(raw[i + 2]! * f); dst[i + 3] = a;
        }
      }
      device.queue.writeTexture({ texture: wt.raw }, dst.subarray(0, needed), { bytesPerRow: rowBytes, rowsPerImage: h }, [w, h, 1]);
      return;
    }
    try {
      device.queue.copyExternalImageToTexture(
        { source: imgSource, flipY: false },
        { texture: wt.raw, premultipliedAlpha: !opaque && !premultiplied },
        [wt.width, wt.height],
      );
    } catch (error) {
      if (error && typeof error === "object" && "name" in error && (error as { name: string }).name === "SecurityError") {
        throw new Error("Canvas visual was tainted by a cross-origin image; use context.input(name) or context.loadImage(id).", { cause: error });
      }
      throw error;
    }
  }

  function copyTexture(src: GpuTextureHandle, dst: GpuTextureHandle): void {
    const enc = ensureEncoder();
    enc.copyTextureToTexture({ texture: asWebGpuTex(src).raw }, { texture: asWebGpuTex(dst).raw }, [dst.width, dst.height, 1]);
  }

  function clearView(view: GpuTextureView, rgba: readonly [number, number, number, number]): void {
    endActivePass();
    const enc = ensureRawEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view, clearValue: { r: rgba[0], g: rgba[1], b: rgba[2], a: rgba[3] }, loadOp: "clear", storeOp: "store" }],
    });
    pass.end();
  }

  function clearTexture(tex: GpuTextureHandle, rgba: readonly [number, number, number, number]): void {
    clearView(asWebGpuTex(tex).renderView, rgba);
  }

  function clearScreenTarget(target: GpuRenderTarget, rgba: readonly [number, number, number, number]): void {
    clearView(resolveTargetView(target), rgba);
  }

  function generateMipmaps(tex: GpuTextureHandle): void {
    const wt = asWebGpuTex(tex);
    if (wt.mipLevelCount <= 1 || !isAlive()) return;
    const enc = ensureEncoder();
    const pipe = getFullPipeline("mipDownsample", wt.format);
    const bglMip = fullBgls.get("mipDownsample")!;
    let prevView = wt.renderView;
    let mw = wt.width;
    let mh = wt.height;
    for (let level = 1; level < wt.mipLevelCount; level++) {
      mw = Math.max(1, mw >> 1);
      mh = Math.max(1, mh >> 1);
      const dstView = wt.raw.createView({ baseMipLevel: level, mipLevelCount: 1 });
      const bg = device.createBindGroup({
        layout: bglMip,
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

  function runBuiltinFullscreenPass(
    name: BuiltinFullPipelineName,
    target: GpuRenderTarget,
    uniformBytes: Uint8Array | Float32Array | null,
    textures: readonly GpuTextureHandle[],
  ): void {
    const spec = BUILTIN_FULL_PIPELINE_BY_NAME[name];
    const bgl = fullBgls.get(name)!;
    const entries: GpuBindGroupEntry[] = [];
    if (spec.hasUniform) {
      const uBinding = uniformBytes instanceof Float32Array
        ? writeUniformFloats(uniformBytes)
        : writeUniformBytes(uniformBytes!);
      entries.push({ binding: 0, resource: uBinding });
    }
    if (spec.hasSampler) {
      entries.push({ binding: spec.hasUniform ? 1 : 0, resource: linearSampler });
    }
    for (let i = 0; i < textures.length; i++) {
      entries.push({ binding: spec.firstTextureBinding + i, resource: asWebGpuTex(textures[i]!).view });
    }
    const bg = device.createBindGroup({ layout: bgl, entries });
    const enc = ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: resolveTargetView(target), loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    pass.setViewport(0, 0, target.width, target.height, 0, 1);
    pass.setPipeline(getFullPipeline(name, target.format));
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
  }

  function drawBlitQuad(
    target: GpuRenderTarget,
    uniformFloats: Float32Array,
    srcTex: GpuTextureHandle | null,
    opts: {
      readonly blendMode: BlitBlendMode;
      readonly nearest: boolean;
      readonly externalVideoFrame: VideoFrame | null;
      readonly pendingClear: readonly [number, number, number, number] | null;
    },
  ): void {
    const isExternal = opts.externalVideoFrame !== null;
    const uBinding = writeUniformFloats(uniformFloats);
    const pipe = getBlitPipeline(isExternal, target.format, opts.blendMode);
    const bg = isExternal
      ? device.createBindGroup({
          layout: bglBlitExt,
          entries: [
            { binding: 0, resource: uBinding },
            { binding: 1, resource: linearSampler },
            { binding: 2, resource: device.importExternalTexture({ source: opts.externalVideoFrame }) },
          ],
        })
      : getBlit2dBindGroup(uBinding.buffer, asWebGpuTex(srcTex!).view, opts.nearest);
    const targetView = resolveTargetView(target);
    const pendingClear = opts.pendingClear;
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
    if (activePassW !== target.width || activePassH !== target.height) {
      activePass.setViewport(0, 0, target.width, target.height, 0, 1);
      activePassW = target.width;
      activePassH = target.height;
    }
    activePass.setPipeline(pipe);
    if (isExternal) {
      activePass.setBindGroup(0, bg);
    } else {
      activePass.setBindGroup(0, bg, [uBinding.offset]);
    }
    activePass.draw(6);
    if (isExternal) flush();
  }

  const poly3dU = new Float32Array(20);
  const poly3dDepthU = new Float32Array(28);
  const polyBlendU = new Float32Array(4);

  function drawPoly3dColorBatch(
    target: GpuRenderTarget,
    vertexFloats: Float32Array,
    vpMatrix: ArrayLike<number>,
    items: readonly Poly3dDrawBatchItem[],
    isLinear: boolean,
    pendingClear: readonly [number, number, number, number] | null,
    acquireScratchSurface: () => GpuTextureHandle,
    releaseScratchSurface: (tex: GpuTextureHandle) => void,
  ): void {
    let remainingClear = pendingClear;
    if (items.length === 0) {
      if (remainingClear) clearView(resolveTargetView(target), remainingClear);
      return;
    }
    const vBinding = writeVertexFloats(vertexFloats);
    for (let i = 0; i < 16; i++) poly3dU[i] = vpMatrix[i]!;
    const outView = resolveTargetView(target);
    const outFmt = target.format;

    let pass: GpuRenderPassEncoder | null = null;
    const openNormalPass = (): GpuRenderPassEncoder => {
      if (pass) return pass;
      const clearNow = remainingClear;
      remainingClear = null;
      const enc = ensureEncoder();
      pass = enc.beginRenderPass({
        colorAttachments: [{
          view: outView,
          ...(clearNow
            ? { clearValue: { r: clearNow[0], g: clearNow[1], b: clearNow[2], a: clearNow[3] }, loadOp: "clear" as const }
            : { loadOp: "load" as const }),
          storeOp: "store",
        }],
      });
      pass.setViewport(0, 0, target.width, target.height, 0, 1);
      pass.setPipeline(getPoly3dPipeline(outFmt, "over"));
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
      const itemView = asWebGpuTex(item.tex).view;
      if (item.blendModeIndex < 0) {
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
            { binding: 2, resource: itemView },
          ],
        });
        const rp = openNormalPass();
        rp.setBindGroup(0, bg);
        rp.draw(item.vertCount, 1, item.firstVert, 0);
      } else {
        closeNormalPass();
        if (remainingClear) {
          clearView(outView, remainingClear);
          remainingClear = null;
        }
        const layerTex = acquireScratchSurface();
        const backdropTex = acquireScratchSurface();
        try {
          const layerWgpu = asWebGpuTex(layerTex);
          const backdropWgpu = asWebGpuTex(backdropTex);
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
              { binding: 2, resource: itemView },
            ],
          });
          const lp = enc.beginRenderPass({
            colorAttachments: [{ view: layerWgpu.renderView, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
          });
          lp.setViewport(0, 0, target.width, target.height, 0, 1);
          lp.setPipeline(getPoly3dPipeline(outFmt, "none"));
          lp.setVertexBuffer(0, vBinding.buffer, vBinding.offset);
          lp.setBindGroup(0, bgPoly);
          lp.draw(item.vertCount, 1, item.firstVert, 0);
          lp.end();

          enc.copyTextureToTexture(
            { texture: asWebGpuTex(target.tex!).raw },
            { texture: backdropWgpu.raw },
            [target.width, target.height, 1],
          );
          polyBlendU[0] = item.blendModeIndex;
          polyBlendU[1] = item.opacity;
          polyBlendU[2] = outFmt === FLOAT16_FORMAT ? 1 : 0;
          polyBlendU[3] = isLinear ? 1 : 0;
          const bBinding = writeUniformFloats(polyBlendU);
          const bgBlend = device.createBindGroup({
            layout: fullBgls.get("blend")!,
            entries: [
              { binding: 0, resource: bBinding },
              { binding: 1, resource: backdropWgpu.view },
              { binding: 2, resource: layerWgpu.view },
            ],
          });
          const bp = enc.beginRenderPass({
            colorAttachments: [{ view: outView, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
          });
          bp.setViewport(0, 0, target.width, target.height, 0, 1);
          bp.setPipeline(getFullPipeline("blend", outFmt));
          bp.setBindGroup(0, bgBlend);
          bp.draw(3);
          bp.end();
        } finally {
          releaseScratchSurface(layerTex);
          releaseScratchSurface(backdropTex);
        }
      }
    }
    closeNormalPass();
  }

  function drawPoly3dDepthBatch(
    target: GpuRenderTarget,
    vertexFloats: Float32Array,
    vpMatrix: ArrayLike<number>,
    camPos: readonly [number, number, number],
    near: number,
    forward: readonly [number, number, number],
    far: number,
    items: readonly Poly3dDrawBatchItem[],
    pendingClear: readonly [number, number, number, number] | null,
  ): void {
    const outView = resolveTargetView(target);
    if (items.length === 0) {
      if (pendingClear) clearView(outView, pendingClear);
      return;
    }
    const vBinding = writeVertexFloats(vertexFloats);
    const enc = ensureEncoder();
    const dp = enc.beginRenderPass({
      colorAttachments: [{
        view: outView,
        ...(pendingClear
          ? { clearValue: { r: pendingClear[0], g: pendingClear[1], b: pendingClear[2], a: pendingClear[3] }, loadOp: "clear" as const }
          : { loadOp: "load" as const }),
        storeOp: "store",
      }],
    });
    dp.setViewport(0, 0, target.width, target.height, 0, 1);
    dp.setPipeline(getPoly3dDepthPipeline());
    dp.setVertexBuffer(0, vBinding.buffer, vBinding.offset);
    for (let i = 0; i < 16; i++) poly3dDepthU[i] = vpMatrix[i]!;
    poly3dDepthU[16] = camPos[0];
    poly3dDepthU[17] = camPos[1];
    poly3dDepthU[18] = camPos[2];
    poly3dDepthU[19] = near;
    poly3dDepthU[20] = forward[0];
    poly3dDepthU[21] = forward[1];
    poly3dDepthU[22] = forward[2];
    poly3dDepthU[23] = far;
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      poly3dDepthU[24] = item.opacity;
      poly3dDepthU[25] = item.edgeAa ? 1 : 0;
      poly3dDepthU[26] = 0;
      poly3dDepthU[27] = 0;
      const uBinding = writeUniformFloats(poly3dDepthU);
      const bgDepth = device.createBindGroup({
        layout: bglPoly3d,
        entries: [
          { binding: 0, resource: uBinding },
          { binding: 1, resource: mipSampler },
          { binding: 2, resource: asWebGpuTex(item.tex).view },
        ],
      });
      dp.setBindGroup(0, bgDepth);
      dp.draw(item.vertCount, 1, item.firstVert, 0);
    }
    dp.end();
  }

  function formatWgslCompilationMessages(
    messages: readonly GpuCompilationMessage[],
    headerLineCount: number,
    label: string,
  ): string {
    const lines = messages.map(msg => {
      if (msg.lineNum > headerLineCount) {
        return `  line ${msg.lineNum - headerLineCount}:${msg.linePos}: ${msg.message}`;
      }
      if (msg.lineNum > 0) {
        return `  header line ${msg.lineNum}:${msg.linePos}: ${msg.message}`;
      }
      return `  ${msg.message}`;
    });
    return `${label} WGSL shader compilation failed:\n${lines.join("\n")}`;
  }

  async function compileCustomShader(cDesc: CompileCustomShaderDesc): Promise<CompiledCustomShaderHandle> {
    assertAlive(`compile-${cDesc.kind}-shader:${cDesc.label}`);
    const module = await createValidatedShaderModule({
      label: cDesc.label,
      code: cDesc.code,
      failurePrefix: `${cDesc.failurePrefix} WebGPU ${cDesc.kind} shader`,
      formatErrors: errs => formatWgslCompilationMessages(errs, cDesc.headerLineCount, cDesc.failurePrefix),
    });
    if (cDesc.kind === "compute") {
      const bgl0 = getCustomComputeBgl0(cDesc.sortedNames.length, cDesc.sortedSamplerNames.length, cDesc.format);
      const bgls = cDesc.layout ? [bgl0, customGroup1Bgl] : [bgl0];
      const computePipeline = await createValidatedPipeline({
        failurePrefix: `${cDesc.failurePrefix} WebGPU compute pipeline`,
        create: () => createComputePipeAsync({
          label: `${cDesc.label}:${cDesc.format}`,
          layout: device.createPipelineLayout({ bindGroupLayouts: bgls }),
          compute: { module, entryPoint: "main" },
        }),
      });
      assertAlive(`compile-compute-shader-complete:${cDesc.label}`);
      const handle: WebGpuCustomShaderHandle = {
        kind: "compute",
        bgl0,
        computePipeline,
        sortedNames: cDesc.sortedNames,
        sortedSamplerNames: cDesc.sortedSamplerNames,
        samplerSpecs: cDesc.samplerSpecs,
        ...(cDesc.workgroupSize !== undefined ? { workgroupSize: cDesc.workgroupSize } : {}),
        usesSpatialVelocity: cDesc.usesSpatialVelocity,
        layout: cDesc.layout,
        scratchBuf: cDesc.layout ? new ArrayBuffer(cDesc.layout.byteLength) : null,
        validatedRun: false,
      };
      return handle;
    }

    const bgl0 = getCustomFragmentBgl0(cDesc.sortedNames.length, cDesc.sortedSamplerNames.length);
    const bgls = cDesc.layout ? [bgl0, customGroup1Bgl] : [bgl0];
    const renderPipeline = await createValidatedPipeline({
      failurePrefix: `${cDesc.failurePrefix} WebGPU render pipeline`,
      create: () => createPipeAsync({
        label: `${cDesc.label}:${cDesc.format}`,
        layout: device.createPipelineLayout({ bindGroupLayouts: bgls }),
        vertex: { module, entryPoint: "vs_full" },
        fragment: { module, entryPoint: "main", targets: [{ format: cDesc.format }] },
        primitive: { topology: "triangle-list", cullMode: "none" },
      }),
    });
    assertAlive(`compile-shader-complete:${cDesc.label}`);
    const handle: WebGpuCustomShaderHandle = {
      kind: "fragment",
      bgl0,
      renderPipeline,
      sortedNames: cDesc.sortedNames,
      sortedSamplerNames: cDesc.sortedSamplerNames,
      samplerSpecs: cDesc.samplerSpecs,
      usesSpatialVelocity: cDesc.usesSpatialVelocity,
      layout: cDesc.layout,
      scratchBuf: cDesc.layout ? new ArrayBuffer(cDesc.layout.byteLength) : null,
      validatedRun: false,
    };
    return handle;
  }

  function runCustomFragmentPass(
    handle: CompiledCustomShaderHandle,
    target: GpuRenderTarget,
    builtinsF32: Float32Array,
    textures: readonly GpuTextureHandle[],
    paramsBytes: Uint8Array | null,
  ): void {
    const h = handle as WebGpuCustomShaderHandle;
    const bBinding = writeUniformFloats(builtinsF32);
    const bg0Entries: GpuBindGroupEntry[] = [
      { binding: 0, resource: bBinding },
      { binding: 1, resource: linearSampler },
    ];
    for (let i = 0; i < textures.length; i++) {
      bg0Entries.push({ binding: 2 + i, resource: asWebGpuTex(textures[i]!).view });
    }
    for (let s = 0; s < h.samplerSpecs.length; s++) {
      bg0Entries.push({ binding: 2 + textures.length + s, resource: getSampler(h.samplerSpecs[s]!) });
    }
    const bg0 = device.createBindGroup({ layout: h.bgl0, entries: bg0Entries });
    const bg1 = paramsBytes !== null
      ? device.createBindGroup({ layout: customGroup1Bgl, entries: [{ binding: 0, resource: writeUniformBytes(paramsBytes) }] })
      : null;
    const enc = ensureEncoder();
    const rPass = enc.beginRenderPass({
      colorAttachments: [{ view: resolveTargetView(target), loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    rPass.setViewport(0, 0, target.width, target.height, 0, 1);
    rPass.setPipeline(h.renderPipeline!);
    rPass.setBindGroup(0, bg0);
    if (bg1) rPass.setBindGroup(1, bg1);
    rPass.draw(3);
    rPass.end();
  }

  function runCustomComputePass(
    handle: CompiledCustomShaderHandle,
    dstTex: GpuTextureHandle,
    builtinsF32: Float32Array,
    textures: readonly GpuTextureHandle[],
    paramsBytes: Uint8Array | null,
  ): void {
    const h = handle as WebGpuCustomShaderHandle;
    const bBinding = writeUniformFloats(builtinsF32);
    const bg0Entries: GpuBindGroupEntry[] = [
      { binding: 0, resource: bBinding },
      { binding: 1, resource: linearSampler },
      { binding: 2, resource: asWebGpuTex(dstTex).renderView },
    ];
    for (let i = 0; i < textures.length; i++) {
      bg0Entries.push({ binding: 3 + i, resource: asWebGpuTex(textures[i]!).view });
    }
    for (let s = 0; s < h.samplerSpecs.length; s++) {
      bg0Entries.push({ binding: 3 + textures.length + s, resource: getSampler(h.samplerSpecs[s]!) });
    }
    const bg0 = device.createBindGroup({ layout: h.bgl0, entries: bg0Entries });
    const bg1 = paramsBytes !== null
      ? device.createBindGroup({ layout: customGroup1Bgl, entries: [{ binding: 0, resource: writeUniformBytes(paramsBytes) }] })
      : null;
    const enc = ensureEncoder();
    const cPass = enc.beginComputePass();
    cPass.setPipeline(h.computePipeline!);
    cPass.setBindGroup(0, bg0);
    if (bg1) cPass.setBindGroup(1, bg1);
    const [wx, wy] = h.workgroupSize ?? [8, 8];
    cPass.dispatchWorkgroups(Math.ceil(dstTex.width / wx), Math.ceil(dstTex.height / wy), 1);
    cPass.end();
  }

  function runExternalVideoNormPass(
    dstTex: GpuTextureHandle,
    videoFrame: VideoFrame,
    uniformFloats: Float32Array,
    deferFlush: boolean,
  ): void {
    const dst = asWebGpuTex(dstTex);
    const ext = device.importExternalTexture({ source: videoFrame });
    const uBinding = writeUniformFloats(uniformFloats);
    const bg = device.createBindGroup({
      layout: bglVideoNormExt,
      entries: [
        { binding: 0, resource: uBinding },
        { binding: 1, resource: linearSampler },
        { binding: 2, resource: ext },
      ],
    });
    const enc = ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: dst.renderView, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    pass.setViewport(0, 0, dst.width, dst.height, 0, 1);
    pass.setPipeline(getVideoNormExtPipeline(dst.format));
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
    if (!deferFlush) flush();
  }

  function runPlanarYuvNormPass(
    dstTex: GpuTextureHandle,
    yuv: PlanarYuvFrame,
    uniformFloats: Float32Array,
    _deferFlush: boolean,
  ): void {
    const planeY = yuv.planes[0];
    const planeU = yuv.planes[1];
    if (!planeY || !planeU) return;
    const yFmt: GpuTextureFormat = yuv.bytesPerSample === 2 ? "r16uint" : "r8uint";
    const uFmt: GpuTextureFormat = yuv.biplanar
      ? (yuv.bytesPerSample === 2 ? "rg16uint" : "rg8uint")
      : (yuv.bytesPerSample === 2 ? "r16uint" : "r8uint");
    if (yuvScratchNextSlot >= YUV_SCRATCH_RING_SIZE) flush();
    const scratchSlot = yuvScratchRing[yuvScratchNextSlot]!;
    yuvScratchNextSlot += 1;
    const planeTexY = ensureYuvScratchPlane(scratchSlot, "y", yuv.width, yuv.height, yFmt);
    const planeTexU = ensureYuvScratchPlane(scratchSlot, "u", yuv.chromaWidth, yuv.chromaHeight, uFmt);
    device.queue.writeTexture(
      { texture: planeTexY.raw },
      yuv.buffer,
      { offset: planeY.offset, bytesPerRow: planeY.stride, rowsPerImage: yuv.height },
      [yuv.width, yuv.height, 1],
    );
    device.queue.writeTexture(
      { texture: planeTexU.raw },
      yuv.buffer,
      { offset: planeU.offset, bytesPerRow: planeU.stride, rowsPerImage: yuv.chromaHeight },
      [yuv.chromaWidth, yuv.chromaHeight, 1],
    );
    let texV: WebGpuTextureHandle = emptyU16Tex;
    if (!yuv.biplanar) {
      const planeV = yuv.planes[2];
      if (!planeV) return;
      texV = ensureYuvScratchPlane(scratchSlot, "v", yuv.chromaWidth, yuv.chromaHeight, yFmt);
      device.queue.writeTexture(
        { texture: texV.raw },
        yuv.buffer,
        { offset: planeV.offset, bytesPerRow: planeV.stride, rowsPerImage: yuv.chromaHeight },
        [yuv.chromaWidth, yuv.chromaHeight, 1],
      );
    }
    const target: GpuRenderTarget = {
      kind: "texture",
      tex: dstTex,
      format: dstTex.format,
      width: dstTex.width,
      height: dstTex.height,
      isScreen: false,
    };
    runBuiltinFullscreenPass("videoNormYuv", target, uniformFloats, [planeTexY, planeTexU, texV]);
  }

  function runImageNorm16Pass(
    dstTex: GpuTextureHandle,
    image16: DecodedImage16,
    uniformFloats: Float32Array,
  ): void {
    const rawTracked = createTexture({
      width: image16.width,
      height: image16.height,
      format: "rgba16uint",
      copyDst: true,
      pinned: true,
    });
    try {
      device.queue.writeTexture(
        { texture: rawTracked.raw },
        image16.data,
        { bytesPerRow: image16.width * 8, rowsPerImage: image16.height },
        [image16.width, image16.height, 1],
      );
      const target: GpuRenderTarget = {
        kind: "texture",
        tex: dstTex,
        format: dstTex.format,
        width: dstTex.width,
        height: dstTex.height,
        isScreen: false,
      };
      runBuiltinFullscreenPass("imageNorm16", target, uniformFloats, [rawTracked]);
      flush();
    } finally {
      rawTracked.destroy();
    }
  }

  const opticalFlow = createWebGpuOpticalFlowDriver({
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
    precompileInterp: async formats => {
      const spec = BUILTIN_FULL_PIPELINE_BY_NAME.opticalFlowInterp;
      const mod = fullModules.get("opticalFlowInterp")!;
      const bgl = fullBgls.get("opticalFlowInterp")!;
      const tasks: Promise<void>[] = [];
      for (const fmt of formats) {
        const key = "opticalFlowInterp:" + fmt;
        if (!fullPipeCache.has(key)) {
          tasks.push(
            createValidatedPipeline({
              failurePrefix: `Built-in optical-flow pipeline '${key}'`,
              create: () => createPipeAsync(makeFullPipelineDesc(key, mod, spec.fsEntry, bgl, fmt)),
            }).then(pipe => { fullPipeCache.set(key, pipe); }),
          );
        }
      }
      if (tasks.length > 0) await Promise.all(tasks);
    },
  });

  const inputCanvasPackU = new Float32Array(8);
  const inputCanvasBlitU = new Float32Array(36);
  const readback = createWebGpuReadbackController({
    device,
    canvas,
    presentationFormat,
    brokenCanvasSwapchain,
    host,
    textureLedger,
    allocTrackedBuffer,
    allocScratchRgba8: (w, h) => createTexture({ width: w, height: h, format: OFFSCREEN_FORMAT, renderTarget: true, copySrc: true, pinned: true }),
    writeUniformBytes,
    ensureEncoder,
    flush,
    runPackToView: (dstView, dstFormat, dstW, dstH, srcView, alphaMode, encodeSrgb) => {
      inputCanvasPackU[0] = 0; inputCanvasPackU[1] = 0; inputCanvasPackU[2] = 0; inputCanvasPackU[3] = 0;
      inputCanvasPackU[4] = alphaMode;
      inputCanvasPackU[5] = encodeSrgb ? 1 : 0;
      inputCanvasPackU[6] = 0;
      inputCanvasPackU[7] = 0;
      const uBinding = writeUniformFloats(inputCanvasPackU);
      const bg = device.createBindGroup({
        layout: fullBgls.get("rgbaPack")!,
        entries: [
          { binding: 0, resource: uBinding },
          { binding: 1, resource: srcView },
        ],
      });
      const enc = ensureEncoder();
      const pass = enc.beginRenderPass({
        colorAttachments: [{ view: dstView, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
      });
      pass.setViewport(0, 0, dstW, dstH, 0, 1);
      pass.setPipeline(getFullPipeline("rgbaPack", dstFormat));
      pass.setBindGroup(0, bg);
      pass.draw(3);
      pass.end();
    },
    blitSurfaceToView: (dstView, dstFormat, dstW, dstH, srcTex, uvRot, externalVideoFrame, undoBt709Apple) => {
      // Identity NDC ortho mapping [0..1] quad directly to full clip [-1..1]
      inputCanvasBlitU.fill(0);
      inputCanvasBlitU[0] = 2; inputCanvasBlitU[5] = -2; inputCanvasBlitU[10] = 1;
      inputCanvasBlitU[12] = -1; inputCanvasBlitU[13] = 1; inputCanvasBlitU[15] = 1;
      inputCanvasBlitU[18] = 1; inputCanvasBlitU[19] = 1;
      inputCanvasBlitU[22] = 1; inputCanvasBlitU[23] = 1;
      inputCanvasBlitU[28] = 1;
      inputCanvasBlitU[29] = uvRot;
      inputCanvasBlitU[31] = undoBt709Apple ? 1 : 0;
      const isExternal = externalVideoFrame !== null;
      const uBinding = writeUniformFloats(inputCanvasBlitU);
      const pipe = getBlitPipeline(isExternal, dstFormat, "none");
      const bg = isExternal
        ? device.createBindGroup({
            layout: bglBlitExt,
            entries: [
              { binding: 0, resource: uBinding },
              { binding: 1, resource: linearSampler },
              { binding: 2, resource: device.importExternalTexture({ source: externalVideoFrame }) },
            ],
          })
        : getBlit2dBindGroup(uBinding.buffer, srcTex!.view, false);
      const enc = ensureEncoder();
      const pass = enc.beginRenderPass({
        colorAttachments: [{ view: dstView, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
      });
      pass.setViewport(0, 0, dstW, dstH, 0, 1);
      pass.setPipeline(pipe);
      if (isExternal) pass.setBindGroup(0, bg);
      else pass.setBindGroup(0, bg, [uBinding.offset]);
      pass.draw(6);
      pass.end();
    },
    assertAlive,
  });

  function prepareScreenCanvas(width: number, height: number): void {
    if (brokenCanvasSwapchain) return;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
  }

  function acquireScreenTarget(width: number, height: number): GpuRenderTarget {
    prepareScreenCanvas(width, height);
    const screenTex = ctx!.getCurrentTexture();
    const target: WebGpuScreenTarget = {
      kind: "screen",
      tex: null,
      format: presentationFormat,
      width,
      height,
      isScreen: true,
      _screenView: screenTex.createView(),
    };
    return target;
  }

  async function waitSubmittedWorkDone(): Promise<void> {
    flush();
    if (typeof device?.queue?.onSubmittedWorkDone === "function") {
      await device.queue.onSubmittedWorkDone();
    }
    consumeError("waitSubmittedWorkDone");
  }

  function notifyTextureReleasing(tex: GpuTextureHandle): void {
    const wt = asWebGpuTex(tex);
    if (activePassView !== null && (activePassView === wt.view || activePassView === wt.renderView)) {
      endActivePass();
    }
  }

  function onClearSurfacePool(): void {
    if (uploadScratchCanvas) {
      uploadScratchCanvas.width = 0;
      uploadScratchCanvas.height = 0;
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    discardPending();
    opticalFlow.dispose();
    readback.dispose();
    for (const slot of yuvScratchRing) {
      slot.y?.destroy(true); slot.y = null;
      slot.u?.destroy(true); slot.u = null;
      slot.v?.destroy(true); slot.v = null;
    }
    for (const ch of uniformChunks) ch.tracked.destroy(true);
    uniformChunks.length = 0;
    for (const ch of vertexChunks) ch.tracked.destroy(true);
    vertexChunks.length = 0;
    emptyLutTex.destroy(true);
    empty2dTex.destroy(true);
    emptyU16Tex.destroy(true);
    uploadScratchCanvas = null;
    uploadScratchCtx = null;
    rgbaUploadScratch = null;
    try { ctx?.unconfigure(); } catch {}
    try { device.destroy(); } catch {}
  }

  return {
    info,
    maxTexSize,
    maxCubeSize,
    empty2dTex,
    emptyLutTex,
    opticalFlow,
    isAlive,
    assertAlive,
    reportError,
    consumeError,
    runValidatedWork,
    flush,
    discardPending,
    waitSubmittedWorkDone,
    dispose,
    createTexture,
    uploadTextureData,
    uploadExternalImage,
    copyTexture,
    clearTexture,
    clearScreenTarget,
    generateMipmaps,
    runBuiltinFullscreenPass,
    drawBlitQuad,
    drawPoly3dColorBatch,
    drawPoly3dDepthBatch,
    compileCustomShader,
    runCustomFragmentPass,
    runCustomComputePass,
    runExternalVideoNormPass,
    runPlanarYuvNormPass,
    runImageNorm16Pass,
    prepareScreenCanvas,
    acquireScreenTarget,
    presentTextureViaReadback: readback.presentTextureViaReadback,
    presentExternalToReadbackCanvas: readback.presentExternalToReadbackCanvas,
    renderSurfaceToInputCanvas: readback.renderSurfaceToInputCanvas,
    pruneInputCanvases: readback.pruneInputCanvases,
    pruneInputCanvasesNotIn: readback.pruneInputCanvasesNotIn,
    clearInputCanvases: readback.clearInputCanvases,
    startPackedReadback: readback.startPackedReadback,
    readPackedSlot: readback.readPackedSlot,
    discardPackedSlot: readback.discardPackedSlot,
    getOutputCanvas: readback.getOutputCanvas,
    isCpuReadbackOutput: readback.isCpuReadbackOutput,
    notifyTextureReleasing,
    onClearSurfacePool,
  };
}
