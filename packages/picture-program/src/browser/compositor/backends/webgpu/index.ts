import type { PictureSamplerSpec } from "../../../../gpu-compositor.js";
import type { PictureRect } from "../../../../picture-space.js";
import { mat4Identity, type Mat4 } from "../../../../space-math.js";
import {
  wgslBlit2dSource,
  wgslBlitExternalSource,
  wgslMipDownsampleSource,
  wgslRgbaPackSource,
  wgslVideoNormExternalSource,
} from "../../../../builtin-shaders.js";
import { createFatalGpuRenderError } from "../../../../wgsl-params.js";
import {
  GPU_BUFFER_USAGE,
  GPU_MAP_MODE,
  GPU_SHADER_STAGE,
  GPU_TEXTURE_USAGE,
  getNavigatorGpu,
  getWebGpuContext,
  type GpuAdapter,
  type GpuBindGroup,
  type GpuBindGroupLayout,
  type GpuBindGroupLayoutEntry,
  type GpuBlendState,
  type GpuBuffer,
  type GpuBufferBinding,
  type GpuCanvasContext,
  type GpuCommandEncoder,
  type GpuCompilationMessage,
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
import {
  surfTarget,
  type BackendFragmentProgram,
  type BackendPoly3dProgram,
  type BackendTexture,
  type BackendTextureFormat,
  type BackendTextureView,
  type BlitBlendMode,
  type CompositorBackend,
  type CreatePersistentTextureInput,
  type DrawPoly3dInput,
  type FragmentProgramSpec,
  type FragmentSamplerBindingSpec,
  type MutableCompositorRenderStats,
  type Poly3dProgramSpec,
  type PresentSurfaceOptions,
  type RunFragmentPassInput,
} from "../../backend-contract.js";
import {
  classifyGpuProfile,
  computeGpuCacheBudgetBytes,
  detectDeviceMemoryGiB,
  detectWorkerPlatform,
} from "../../../../backend-policy.js";
import {
  createTextureLedgerController,
  estimateTextureBytes,
  type TextureLedgerHandle,
} from "../../gpu-ledger.js";
import {
  createCompositorRenderStats,
  packBlitQuadUniforms,
  packExternalMaterializeUniforms,
  packInternalPackUniforms,
  resetCompositorRenderStats,
} from "../../quad-geometry.js";
import { createSurfacePool } from "../../surface-pool.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  createDeviceLostError,
  type CompositorHostDeps,
  type CompositorRenderStats,
  type CompositorSurface,
  type GpuInfo,
  type OffscreenSurfaceFormat,
  type PlanarYuvFrame,
  type RenderTarget,
  type VideoSourceLike,
} from "../../types.js";
import { createWebGpuReadbackController, type TrackedWebGpuBuffer } from "./readback.js";

/**
 * Thin native WebGPU implementation of `CompositorBackend`.
 *
 * Architectural invariants:
 * - Zero business passes (all passes, uniform packing, and WGSL live in upper modules).
 * - Zero duplicated platform / GPU-classification / budget rules (delegated to `backend-policy.ts`).
 * - Shares `createTextureLedgerController` (`gpu-ledger.ts`).
 * - Preserves every R4.8 optimization (uniform/vertex ring buffers, active render-pass batching,
 *   3-slot `yuvScratchRing`, `importExternalTexture` zero-copy, `deferFlush`, Sink B `cs_pack_buffer`).
 */

export type CreateWebGpuBackendOptions = {
  readonly adapter?: GpuAdapter;
  readonly usedFallbackRequest?: boolean;
  readonly backendReason?: string;
};

type WebGpuBackendTexture = BackendTexture & {
  readonly raw: GpuTexture;
  readonly rawView: GpuTextureView;
  readonly rawRenderView: GpuTextureView | null;
};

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

type UniformChunk = {
  readonly tracked: TrackedWebGpuBuffer;
  readonly gpuBuf: GpuBuffer;
  readonly cpu: Uint8Array;
  offset: number;
};

type CanvasInputEntry =
  | {
      readonly mode: "webgpu";
      ownerNodeId: string;
      readonly canvas: OffscreenCanvas;
      readonly ctx: GpuCanvasContext;
      width: number;
      height: number;
      readonly ledger: TextureLedgerHandle;
    }
  | {
      readonly mode: "2d";
      ownerNodeId: string;
      readonly canvas: OffscreenCanvas;
      readonly ctx: OffscreenCanvasRenderingContext2D;
      staging: TrackedWebGpuBuffer | null;
      imageData: ImageData | null;
      width: number;
      height: number;
    };

function wrapView(view: GpuTextureView): BackendTextureView {
  return view as unknown as BackendTextureView;
}

function unwrapView(view: BackendTextureView): GpuTextureView {
  return view as unknown as GpuTextureView;
}

function unwrapTexture(tex: BackendTexture): WebGpuBackendTexture {
  return tex as WebGpuBackendTexture;
}

function formatCustomWgslErrors(label: string, headerLineCount: number, messages: readonly GpuCompilationMessage[]): string {
  const details = messages.map(m => {
    const userLine = m.lineNum > headerLineCount ? m.lineNum - headerLineCount : m.lineNum;
    return `${userLine > 0 ? `line ${userLine}:${m.linePos} ` : ""}${m.message}`;
  });
  return `${label}: WGSL shader compilation failed (${details.join("; ")})`;
}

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

  let adapter = options?.adapter ?? null;
  let usedFallbackRequest = options?.usedFallbackRequest === true;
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
  const vendor = adapterInfo.vendor || "";
  const architecture = adapterInfo.architecture || "";
  const renderer = adapterInfo.description || adapterInfo.device || adapterInfo.architecture || adapterInfo.vendor || "WebGPU";
  const platform = detectWorkerPlatform();
  const profile = classifyGpuProfile({
    platform,
    vendor,
    architecture,
    renderer,
    ...(adapterInfo.description ? { description: adapterInfo.description } : {}),
    explicitFallback: Boolean(usedFallbackRequest || adapter.isFallbackAdapter),
    deviceMemoryGiB: detectDeviceMemoryGiB(),
  });
  const { isFallbackAdapter, hardwareAccelerated, constrainedGpu, requiresCpuReadbackPresentation } = profile;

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

  const presentationFormat: GpuTextureFormat = typeof gpu.getPreferredCanvasFormat === "function"
    ? gpu.getPreferredCanvasFormat()
    : "bgra8unorm";
  // Defer binding `canvas.getContext("webgpu")` until startup pipelines compile so any WebGPU
  // initialization failure leaves `canvas` unbound for clean WebGL 2 fallback in `auto` mode.
  let ctx: GpuCanvasContext | null = null;
  try {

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
  void device.lost.then(info => {
    deviceLost = true;
    if (!disposed && typeof onDeviceLost === "function") {
      onDeviceLost(info?.message || info?.reason || "device-lost");
    }
  });

  function isAlive(): boolean {
    return !disposed && !deviceLost;
  }
  function assertAlive(stage?: string): void {
    if (!isAlive()) throw createDeviceLostError(stage);
  }
  function reportGpuError(message: string): void {
    if (pendingGpuError === null) pendingGpuError = message;
  }
  function consumeGpuError(stage = "webgpu"): void {
    if (pendingGpuError !== null) {
      const message = pendingGpuError;
      pendingGpuError = null;
      throw createFatalGpuRenderError(`WebGPU uncaptured error (${stage}): ${message}`);
    }
  }
  async function runValidatedGpuWork<T>(label: string, fn: () => T): Promise<T> {
    assertAlive(label);
    const hasScopes = typeof device.pushErrorScope === "function" && typeof device.popErrorScope === "function";
    if (!hasScopes) {
      const result = fn();
      consumeGpuError(label);
      return result;
    }
    device.pushErrorScope!("validation");
    let result!: T;
    let scopePromise: Promise<GpuError | null>;
    try {
      result = fn();
    } finally {
      scopePromise = device.popErrorScope!();
    }
    const err = await scopePromise;
    if (err !== null) {
      throw createFatalGpuRenderError(`WebGPU validation error (${label}): ${err.message}`);
    }
    consumeGpuError(label);
    return result;
  }

  const maxTexSize = Math.min(8192, device.limits?.maxTextureDimension2D || 4096);
  const maxCubeSize = Math.min(256, device.limits?.maxTextureDimension3D || 64);
  const uniformAlign = Math.max(256, device.limits?.minUniformBufferOffsetAlignment || 256);

  const stats: MutableCompositorRenderStats = createCompositorRenderStats();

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
  function resolveSampler(spec: PictureSamplerSpec | "linear" | "nearest" | "mip"): GpuSampler {
    if (spec === "linear") return linearSampler;
    if (spec === "nearest") return nearestSampler;
    if (spec === "mip") return mipSampler;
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
          ? {
              magFilter: "nearest",
              minFilter: "nearest",
              mipmapFilter: "nearest",
              addressModeU,
              addressModeV,
              addressModeW: "clamp-to-edge",
            }
          : filter === "mipmap-linear"
            ? {
                magFilter: "linear",
                minFilter: "linear",
                mipmapFilter: "linear",
                addressModeU,
                addressModeV,
                addressModeW: "clamp-to-edge",
                maxAnisotropy: 8,
              }
            : {
                magFilter: "linear",
                minFilter: "linear",
                addressModeU,
                addressModeV,
                addressModeW: "clamp-to-edge",
              },
      );
      customSamplerCache.set(key, sampler);
    }
    return sampler;
  }

  const pendingDestroy: GpuDestroyable[] = [];
  const pendingClears = new Map<GpuTextureView, readonly [number, number, number, number]>();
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

  const ledgerCtrl = createTextureLedgerController({
    getBudgetBytes: () => {
      const st = host.getState();
      return computeGpuCacheBudgetBytes({
        width: st.canvas.width,
        height: st.canvas.height,
        linear: st.document.compositor.workingSpace?.colorSpace === "linear-srgb",
        constrainedGpu,
      });
    },
  });
  const { textureLedger } = ledgerCtrl;

  function allocTrackedBuffer(input: {
    readonly size: number;
    readonly usage: number;
    readonly pinned?: boolean;
    readonly evict?: () => void;
  }): TrackedWebGpuBuffer {
    const size = Math.max(4, (Math.ceil(input.size / 4) * 4) | 0);
    const buf = device.createBuffer({ size, usage: input.usage });
    let destroyed = false;
    let ledger!: TextureLedgerHandle;
    const destroy = (immediate = false): void => {
      if (destroyed) return;
      destroyed = true;
      ledger.remove();
      if (immediate) { try { buf.destroy(); } catch {} }
      else destroyResource(buf);
    };
    ledger = textureLedger.register({
      bytes: size,
      pinned: input.pinned === true,
      evict: () => {
        if (input.evict) input.evict();
        else destroy();
      },
    });
    textureLedger.enforceBudget(ledger);
    return { buf, bytes: size, ledger, destroy };
  }

  function createTrackedTexture(input: {
    readonly width: number;
    readonly height: number;
    readonly format: BackendTextureFormat;
    readonly usage: number;
    readonly mipLevelCount?: number;
    readonly dimension?: "2d" | "3d";
    readonly depthOrArrayLayers?: number;
    readonly pinned?: boolean;
    readonly evict?: () => void;
  }): WebGpuBackendTexture {
    const dimension = input.dimension ?? "2d";
    const w = Math.max(1, Math.min(maxTexSize, input.width | 0));
    const h = Math.max(1, Math.min(maxTexSize, input.height | 0));
    const depth = Math.max(1, (input.depthOrArrayLayers ?? 1) | 0);
    const mipLevelCount = dimension === "3d" ? 1 : Math.max(1, (input.mipLevelCount ?? 1) | 0);
    const raw = device.createTexture({
      size: [w, h, depth],
      ...(dimension === "3d" ? { dimension: "3d" as const } : {}),
      format: input.format as GpuTextureFormat,
      mipLevelCount,
      usage: input.usage,
    });
    const rawView = raw.createView();
    const rawRenderView = mipLevelCount > 1
      ? raw.createView({ baseMipLevel: 0, mipLevelCount: 1 })
      : null;
    const bytes = estimateTextureBytes(w, h, input.format, mipLevelCount, depth);
    let destroyed = false;
    let ledger!: TextureLedgerHandle;
    const destroy = (immediate = false): void => {
      if (destroyed) return;
      destroyed = true;
      ledger.remove();
      if (immediate) { try { raw.destroy(); } catch {} }
      else destroyResource(raw);
    };
    ledger = textureLedger.register({
      bytes,
      pinned: input.pinned === true,
      evict: () => {
        if (input.evict) input.evict();
        else destroy();
      },
    });
    textureLedger.enforceBudget(ledger);
    return {
      raw,
      rawView,
      rawRenderView,
      width: w,
      height: h,
      format: input.format,
      mipLevelCount,
      bytes,
      view: wrapView(rawView),
      renderView: rawRenderView ? wrapView(rawRenderView) : null,
      ledger,
      destroy,
    };
  }

  function createPersistentTexture(input: CreatePersistentTextureInput): BackendTexture {
    // WebGPU `copyExternalImageToTexture` requires `RENDER_ATTACHMENT | COPY_DST` on 2D color targets.
    const needsColorAttach = input.renderable === true
      || ((input.dimension ?? "2d") === "2d" && (input.format === OFFSCREEN_FORMAT || input.format === FLOAT16_FORMAT));
    const usage = GPU_TEXTURE_USAGE.TEXTURE_BINDING
      | GPU_TEXTURE_USAGE.COPY_DST
      | (needsColorAttach ? (GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.COPY_SRC) : 0);
    return createTrackedTexture({
      width: input.width,
      height: input.height,
      format: input.format,
      usage,
      ...(input.mipLevelCount !== undefined ? { mipLevelCount: input.mipLevelCount } : {}),
      ...(input.dimension !== undefined ? { dimension: input.dimension } : {}),
      ...(input.depthOrArrayLayers !== undefined ? { depthOrArrayLayers: input.depthOrArrayLayers } : {}),
      ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
      ...(input.evict !== undefined ? { evict: input.evict } : {}),
    });
  }

  function createUploadTexture(
    w: number,
    h: number,
    mipLevelCount = 1,
    opts?: { readonly pinned?: boolean; readonly evict?: () => void },
  ): BackendTexture {
    return createTrackedTexture({
      width: Math.max(1, w),
      height: Math.max(1, h),
      format: OFFSCREEN_FORMAT,
      mipLevelCount,
      usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST | GPU_TEXTURE_USAGE.RENDER_ATTACHMENT,
      ...(opts?.pinned !== undefined ? { pinned: opts.pinned } : {}),
      ...(opts?.evict !== undefined ? { evict: opts.evict } : {}),
    });
  }

  const UNIFORM_CHUNK_SIZE = 256 * 1024;
  const uniformChunks: UniformChunk[] = [];
  let activeChunkIdx = 0;
  function allocUniformChunk(): UniformChunk {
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
  function writeUniformData(data: Float32Array | Uint8Array): GpuBufferBinding {
    return data instanceof Uint8Array
      ? writeUniformBytes(data)
      : writeUniformFloats(data);
  }

  const VERTEX_CHUNK_SIZE = 256 * 1024;
  const vertexChunks: UniformChunk[] = [];
  let activeVertexChunkIdx = 0;
  function allocVertexChunk(): UniformChunk {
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
  function flushPendingClearRaw(view: GpuTextureView | null | undefined): void {
    if (!view || pendingClears.size === 0) return;
    const rgba = pendingClears.get(view);
    if (!rgba) return;
    pendingClears.delete(view);
    endActivePass();
    const enc = ensureRawEncoder();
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
  function flushPendingClear(view: BackendTextureView | null | undefined): void {
    if (view) flushPendingClearRaw(unwrapView(view));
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

  // 3-slot YUV scratch ring (preserves R4.8 optimization)
  type YuvPlaneScratch = {
    readonly tex: WebGpuBackendTexture;
    readonly width: number;
    readonly height: number;
    readonly format: BackendTextureFormat;
  };
  type YuvScratchSlot = {
    y: YuvPlaneScratch | null;
    u: YuvPlaneScratch | null;
    v: YuvPlaneScratch | null;
  };
  const YUV_SCRATCH_RING_SIZE = 3;
  const yuvScratchRing: YuvScratchSlot[] = Array.from({ length: YUV_SCRATCH_RING_SIZE }, () => ({
    y: null,
    u: null,
    v: null,
  }));
  let yuvScratchNextSlot = 0;

  function flush(): void {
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
    yuvScratchNextSlot = 0;
    if (pendingDestroy.length > 0) {
      const list = pendingDestroy.splice(0);
      for (const res of list) { try { res.destroy(); } catch {} }
    }
  }

  function discardPendingWork(): void {
    pendingClears.clear();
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

  // Internal hardware primitives: blit2d/blitExt, mipDownsample, rgbaPack, external video materialize
  const modBlit2d = device.createShaderModule({ label: "blit2d", code: wgslBlit2dSource });
  const modBlitExt = device.createShaderModule({ label: "blitExt", code: wgslBlitExternalSource });
  const modMipDownsample = device.createShaderModule({ label: "mipDownsample", code: wgslMipDownsampleSource });
  const modRgbaPack = device.createShaderModule({ label: "rgbaPack", code: wgslRgbaPackSource });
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
  const bglMipDownsample = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
      { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
    ],
  });
  const bglPack = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "unfilterable-float", viewDimension: "2d" } },
    ],
  });
  const bglU1ExtSamp = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
      { binding: 2, visibility: GPU_SHADER_STAGE.FRAGMENT, externalTexture: {} },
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
  const plPack = device.createPipelineLayout({ bindGroupLayouts: [bglPack] });
  const plVideoNormExt = device.createPipelineLayout({ bindGroupLayouts: [bglU1ExtSamp] });
  const plPoly3d = device.createPipelineLayout({ bindGroupLayouts: [bglPoly3d] });

  const createPipeAsync = typeof device.createRenderPipelineAsync === "function"
    ? (desc: GpuRenderPipelineDescriptor): Promise<GpuRenderPipeline> => device.createRenderPipelineAsync!(desc)
    : (desc: GpuRenderPipelineDescriptor): Promise<GpuRenderPipeline> => Promise.resolve(device.createRenderPipeline(desc));

  const blitPipeCache = new Map<string, GpuRenderPipeline>();
  const mipPipeCache = new Map<string, GpuRenderPipeline>();
  const packPipeCache = new Map<string, GpuRenderPipeline>();
  let videoNormExtPipe8: GpuRenderPipeline | null = null;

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
  function getPackPipeline(fmt: GpuTextureFormat): GpuRenderPipeline {
    let pipe = packPipeCache.get(fmt);
    if (!pipe) {
      pipe = device.createRenderPipeline({
        label: "rgbaPack:" + fmt,
        layout: plPack,
        vertex: { module: modRgbaPack, entryPoint: "vs_full" },
        fragment: { module: modRgbaPack, entryPoint: "fs_pack", targets: [{ format: fmt }] },
        primitive: { topology: "triangle-list", cullMode: "none" },
      });
      packPipeCache.set(fmt, pipe);
    }
    return pipe;
  }

  // Warm hot blit & pack pipelines in parallel at startup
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
    createPipeAsync({
      label: "rgbaPack:" + presentationFormat,
      layout: plPack,
      vertex: { module: modRgbaPack, entryPoint: "vs_full" },
      fragment: { module: modRgbaPack, entryPoint: "fs_pack", targets: [{ format: presentationFormat }] },
      primitive: { topology: "triangle-list", cullMode: "none" },
    }),
  ]);
  for (let i = 0; i < hotBlitSpecs.length; i++) {
    blitPipeCache.set(hotBlitSpecs[i]!.key, warmPipes[i]!);
  }
  mipPipeCache.set(OFFSCREEN_FORMAT, warmPipes[hotBlitSpecs.length]!);
  packPipeCache.set(presentationFormat, warmPipes[hotBlitSpecs.length + 1]!);

  // Generic Fragment & Poly3d program compilation primitives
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
        flushPendingClearRaw(unwrapView(tb.view));
      }
    }
    const useExternal = hasExternal && prog.externalPipeline !== null && prog.externalBgl0 !== null;
    const entries: { readonly binding: number; readonly resource: unknown }[] = [];
    if (prog.spec.hasUniform0) {
      const uData = input.uniforms0 ?? new Float32Array(4);
      entries.push({ binding: 0, resource: writeUniformData(uData) });
    }
    for (const s of prog.samplers) {
      entries.push({ binding: s.binding, resource: resolveSampler(s.spec) });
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
        entries: [{ binding: 0, resource: writeUniformData(u1Data) }],
      });
    }
    const dstView = unwrapView(input.target.view);
    let loadOp: "clear" | "load" = "load";
    let clearRgba: readonly [number, number, number, number] | null = null;
    if (input.clear) {
      pendingClears.delete(dstView);
      loadOp = "clear";
      clearRgba = input.clear;
    } else if (input.consumePendingClear) {
      const pending = consumePendingClear(dstView);
      if (pending) {
        loadOp = "clear";
        clearRgba = pending;
      }
    } else {
      flushPendingClearRaw(dstView);
    }
    const enc = ensureEncoder();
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
    if (hasExternal && !input.deferFlush) flush();
  }

  function drawPoly3d(input: DrawPoly3dInput): void {
    const prog = input.program as WebGpuPoly3dProgram;
    if (input.items.length === 0) return;
    for (const item of input.items) {
      flushPendingClearRaw(unwrapView(item.texture));
    }
    const vBuf = writeVertexFloats(input.vertices);
    const dstView = unwrapView(input.target.view);
    let loadOp: "clear" | "load" = "load";
    let clearRgba: readonly [number, number, number, number] | null = null;
    if (input.clear) {
      pendingClears.delete(dstView);
      loadOp = "clear";
      clearRgba = input.clear;
    } else if (input.consumePendingClear) {
      const pending = consumePendingClear(dstView);
      if (pending) {
        loadOp = "clear";
        clearRgba = pending;
      }
    } else {
      flushPendingClearRaw(dstView);
    }
    const enc = ensureEncoder();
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
      const uBinding = writeUniformFloats(item.uniforms);
      const bg = device.createBindGroup({
        layout: prog.bgl0,
        entries: [
          { binding: 0, resource: uBinding },
          { binding: 1, resource: mipSampler },
          { binding: 2, resource: unwrapView(item.texture) },
        ],
      });
      pass.setBindGroup(0, bg);
      pass.draw(item.vertCount, 1, item.firstVert, 0);
    }
    pass.end();
  }

  // Blit bind group cache (dynamic uniform offset)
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

  const blitU = new Float32Array(36);
  const packU = new Float32Array(8);
  const extMatU = new Float32Array(36);

  // Empty fallback textures
  const emptyLutTex = createTrackedTexture({
    width: 1,
    height: 1,
    depthOrArrayLayers: 1,
    dimension: "3d",
    format: "rgba16float",
    usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST,
    pinned: true,
  });
  device.queue.writeTexture({ texture: emptyLutTex.raw }, new Uint16Array([0, 0, 0, 0x3c00]), { bytesPerRow: 8, rowsPerImage: 1 }, [1, 1, 1]);

  const empty2dTex = createTrackedTexture({
    width: 1,
    height: 1,
    format: OFFSCREEN_FORMAT,
    usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST,
    pinned: true,
  });
  device.queue.writeTexture({ texture: empty2dTex.raw }, new Uint8Array([0, 0, 0, 0]), { bytesPerRow: 4, rowsPerImage: 1 }, [1, 1, 1]);

  const emptyU16Tex = createTrackedTexture({
    width: 1,
    height: 1,
    format: "r16uint",
    usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST,
    pinned: true,
  });
  device.queue.writeTexture({ texture: emptyU16Tex.raw }, new Uint16Array([0]), { bytesPerRow: 2, rowsPerImage: 1 }, [1, 1, 1]);

  function ensureYuvScratchPlane(
    slot: YuvScratchSlot,
    plane: "y" | "u" | "v",
    width: number,
    height: number,
    format: BackendTextureFormat,
  ): YuvPlaneScratch {
    const current = slot[plane];
    if (current && current.width === width && current.height === height && current.format === format) {
      current.tex.ledger.touch();
      textureLedger.pinForFrame(current.tex.ledger);
      return current;
    }
    if (current) {
      current.tex.destroy();
      slot[plane] = null;
    }
    const createdTex = createTrackedTexture({
      width,
      height,
      format,
      usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST,
      evict: () => {
        if (slot[plane]?.tex === createdTex) {
          slot[plane] = null;
          createdTex.destroy();
        }
      },
    });
    textureLedger.pinForFrame(createdTex.ledger);
    const created: YuvPlaneScratch = { tex: createdTex, width, height, format };
    slot[plane] = created;
    return created;
  }

  function uploadPlanarYuv(yuv: PlanarYuvFrame): {
    readonly yView: BackendTextureView;
    readonly uView: BackendTextureView;
    readonly vView: BackendTextureView;
  } {
    const planeY = yuv.planes[0];
    const planeU = yuv.planes[1];
    if (!planeY || !planeU) {
      return { yView: emptyU16Tex.view, uView: emptyU16Tex.view, vView: emptyU16Tex.view };
    }
    const yFmt: BackendTextureFormat = yuv.bytesPerSample === 2 ? "r16uint" : "r8uint";
    const uFmt: BackendTextureFormat = yuv.biplanar
      ? (yuv.bytesPerSample === 2 ? "rg16uint" : "rg8uint")
      : (yuv.bytesPerSample === 2 ? "r16uint" : "r8uint");
    if (yuvScratchNextSlot >= YUV_SCRATCH_RING_SIZE) {
      flush();
    }
    const scratchSlot = yuvScratchRing[yuvScratchNextSlot]!;
    yuvScratchNextSlot += 1;
    const planeTexY = ensureYuvScratchPlane(scratchSlot, "y", yuv.width, yuv.height, yFmt);
    const planeTexU = ensureYuvScratchPlane(scratchSlot, "u", yuv.chromaWidth, yuv.chromaHeight, uFmt);
    device.queue.writeTexture(
      { texture: planeTexY.tex.raw },
      yuv.buffer,
      { offset: planeY.offset, bytesPerRow: planeY.stride, rowsPerImage: yuv.height },
      [yuv.width, yuv.height, 1],
    );
    device.queue.writeTexture(
      { texture: planeTexU.tex.raw },
      yuv.buffer,
      { offset: planeU.offset, bytesPerRow: planeU.stride, rowsPerImage: yuv.chromaHeight },
      [yuv.chromaWidth, yuv.chromaHeight, 1],
    );
    let vView = emptyU16Tex.view;
    if (!yuv.biplanar) {
      const planeV = yuv.planes[2];
      if (planeV) {
        const planeTexV = ensureYuvScratchPlane(scratchSlot, "v", yuv.chromaWidth, yuv.chromaHeight, yFmt);
        device.queue.writeTexture(
          { texture: planeTexV.tex.raw },
          yuv.buffer,
          { offset: planeV.offset, bytesPerRow: planeV.stride, rowsPerImage: yuv.chromaHeight },
          [yuv.chromaWidth, yuv.chromaHeight, 1],
        );
        vView = planeTexV.tex.view;
      }
    }
    return { yView: planeTexY.tex.view, uView: planeTexU.tex.view, vView };
  }

  // Pooled offscreen surfaces
  let uploadScratchCanvas: OffscreenCanvas | null = null;
  let uploadScratchCtx: OffscreenCanvasRenderingContext2D | null = null;
  let rgbaUploadScratch: Uint8Array | null = null;

  const surfacePool = createSurfacePool({
    maxTexSize,
    hasFloat16Render: true,
    textureLedger,
    ledgerCtrl,
    stats,
    isAlive,
    assertAlive,
    createSurfaceTexture: ({ width, height, format, mipLevelCount, evict }) =>
      createTrackedTexture({
        width,
        height,
        format,
        mipLevelCount,
        usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT
          | GPU_TEXTURE_USAGE.TEXTURE_BINDING
          | GPU_TEXTURE_USAGE.COPY_SRC
          | GPU_TEXTURE_USAGE.COPY_DST,
        pinned: true,
        evict,
      }),
    onBeforeRelease: surface => {
      if (activePassView !== null) {
        const sv = surface.view ? unwrapView(surface.view) : null;
        const srv = surface.renderView ? unwrapView(surface.renderView) : null;
        if (activePassView === sv || (srv !== null && activePassView === srv)) {
          endActivePass();
        }
      }
      if (surface.view) pendingClears.delete(unwrapView(surface.view));
      if (surface.renderView) pendingClears.delete(unwrapView(surface.renderView));
    },
    onBeforeClear: () => {
      pendingClears.clear();
      if (uploadScratchCanvas) {
        uploadScratchCanvas.width = 0;
        uploadScratchCanvas.height = 0;
      }
    },
  });
  const { acquireSurface, releaseSurface, clearSurfacePool, beginFrame, endFrame } = surfacePool;

  function uploadRgbaToTexture(
    raw: GpuTexture,
    src: { readonly width: number; readonly height: number; readonly pixels: Uint8Array },
    opts?: { readonly opaque?: boolean; readonly premultiplied?: boolean },
  ): void {
    const w = src.width;
    const h = src.height;
    const pixels = src.pixels;
    const skipPremul = opts?.opaque === true || opts?.premultiplied === true;
    const rowBytes = w * 4;
    if (skipPremul) {
      device.queue.writeTexture({ texture: raw }, pixels, { bytesPerRow: rowBytes, rowsPerImage: h }, [w, h, 1]);
      return;
    }
    const needed = rowBytes * h;
    if (!rgbaUploadScratch || rgbaUploadScratch.byteLength < needed) {
      rgbaUploadScratch = new Uint8Array(needed);
    }
    const dst = rgbaUploadScratch;
    for (let i = 0; i < needed; i += 4) {
      const a = pixels[i + 3]!;
      if (a === 255) {
        dst[i] = pixels[i]!;
        dst[i + 1] = pixels[i + 1]!;
        dst[i + 2] = pixels[i + 2]!;
        dst[i + 3] = 255;
      } else if (a === 0) {
        dst[i] = 0;
        dst[i + 1] = 0;
        dst[i + 2] = 0;
        dst[i + 3] = 0;
      } else {
        const f = a / 255;
        dst[i] = Math.round(pixels[i]! * f);
        dst[i + 1] = Math.round(pixels[i + 1]! * f);
        dst[i + 2] = Math.round(pixels[i + 2]! * f);
        dst[i + 3] = a;
      }
    }
    device.queue.writeTexture({ texture: raw }, dst.subarray(0, needed), { bytesPerRow: rowBytes, rowsPerImage: h }, [w, h, 1]);
  }

  function uploadImage(
    tex: BackendTexture,
    source: VideoSourceLike,
    opts?: { readonly opaque?: boolean; readonly premultiplied?: boolean },
  ): void {
    if (currentEncoder) flush();
    const rawTex = unwrapTexture(tex);
    const opaque = opts?.opaque === true;
    const premultiplied = opts?.premultiplied === true;
    const imgSource = source as CanvasImageSource;
    if (requiresCpuReadbackPresentation) {
      const w = tex.width;
      const h = tex.height;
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
        rawTex.raw,
        { width: w, height: h, pixels: new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength) },
        { opaque, premultiplied },
      );
      return;
    }
    try {
      device.queue.copyExternalImageToTexture(
        { source: imgSource, flipY: false },
        { texture: rawTex.raw, premultipliedAlpha: !opaque && !premultiplied },
        [tex.width, tex.height],
      );
    } catch (error) {
      if (error && typeof error === "object" && "name" in error && (error as { name: string }).name === "SecurityError") {
        throw new Error('Canvas visual was tainted by a cross-origin image; use context.input(name) or context.loadImage(id).', { cause: error });
      }
      throw error;
    }
  }

  function uploadFloatData(tex: BackendTexture, data: Float32Array): void {
    const rawTex = unwrapTexture(tex);
    const bpp = tex.format === "rgba32float" ? 16 : tex.format === "rg32float" ? 8 : 4;
    device.queue.writeTexture(
      { texture: rawTex.raw },
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      { bytesPerRow: tex.width * bpp, rowsPerImage: tex.height },
      [tex.width, tex.height, 1],
    );
  }

  function uploadRgba16Data(tex: BackendTexture, data: Uint16Array): void {
    const rawTex = unwrapTexture(tex);
    device.queue.writeTexture(
      { texture: rawTex.raw },
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      { bytesPerRow: tex.width * 8, rowsPerImage: tex.height },
      [tex.width, tex.height, 1],
    );
  }

  function uploadLut3dData(tex: BackendTexture, size: number, rgba16fData: Uint16Array): void {
    const rawTex = unwrapTexture(tex);
    device.queue.writeTexture(
      { texture: rawTex.raw },
      new Uint8Array(rgba16fData.buffer, rgba16fData.byteOffset, rgba16fData.byteLength),
      { bytesPerRow: size * 8, rowsPerImage: size },
      [size, size, size],
    );
  }

  function extractBackendTexture(target: CompositorSurface | BackendTexture): WebGpuBackendTexture | null {
    if ("tex" in target) return target.tex ? unwrapTexture(target.tex) : null;
    return unwrapTexture(target);
  }

  function generateMipmaps(target: CompositorSurface | BackendTexture): void {
    const bt = extractBackendTexture(target);
    if (!bt || bt.mipLevelCount <= 1 || !isAlive()) return;
    if (bt.rawRenderView) flushPendingClearRaw(bt.rawRenderView);
    const enc = ensureEncoder();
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

  function copySurface(src: CompositorSurface | BackendTexture, dst: CompositorSurface | BackendTexture): void {
    const srcBt = extractBackendTexture(src);
    const dstBt = extractBackendTexture(dst);
    if (!srcBt || !dstBt) return;
    flushPendingClearRaw(srcBt.rawRenderView ?? srcBt.rawView);
    pendingClears.delete(dstBt.rawView);
    if (dstBt.rawRenderView) pendingClears.delete(dstBt.rawRenderView);
    const enc = ensureEncoder();
    enc.copyTextureToTexture(
      { texture: srcBt.raw },
      { texture: dstBt.raw },
      [Math.min(srcBt.width, dstBt.width), Math.min(srcBt.height, dstBt.height), 1],
    );
  }

  function clearTarget(target: RenderTarget, rgba: readonly [number, number, number, number]): void {
    const rawView = unwrapView(target.view);
    if (activePass && activePassView === rawView) {
      endActivePass();
    }
    pendingClears.set(rawView, [rgba[0], rgba[1], rgba[2], rgba[3]]);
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
      externalSource,
      backendKind: "webgpu",
      platform,
    });

    const rawSrcView = srcView ? unwrapView(srcView) : null;
    if (rawSrcView) flushPendingClearRaw(rawSrcView);
    const uBinding = writeUniformFloats(blitU);
    const pipe = getBlitPipeline(isExternal, target.format as GpuTextureFormat, blendMode);
    const bg = isExternal
      ? device.createBindGroup({
          layout: bglBlitExt,
          entries: [
            { binding: 0, resource: uBinding },
            { binding: 1, resource: linearSampler },
            { binding: 2, resource: device.importExternalTexture({ source: externalSource }) },
          ],
        })
      : getBlit2dBindGroup(uBinding.buffer, rawSrcView!, nearest);
    const dstView = unwrapView(target.view);
    const pendingClear = consumePendingClear(dstView);
    if (pendingClear || !activePass || activePassView !== dstView) {
      endActivePass();
      const enc = ensureRawEncoder();
      activePass = enc.beginRenderPass({
        colorAttachments: [{
          view: dstView,
          ...(pendingClear
            ? { clearValue: { r: pendingClear[0], g: pendingClear[1], b: pendingClear[2], a: pendingClear[3] }, loadOp: "clear" as const }
            : { loadOp: "load" as const }),
          storeOp: "store",
        }],
      });
      activePassView = dstView;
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
    if (isExternal) flush();
  }

  function runInternalPackPass(
    dstView: GpuTextureView,
    dstFormat: GpuTextureFormat,
    dstW: number,
    dstH: number,
    srcView: GpuTextureView,
    bgRgba: readonly [number, number, number, number],
    alphaMode: number,
    encodeSrgb: boolean,
    displayTransform = 0,
    ditherStep = 0,
  ): void {
    packInternalPackUniforms(packU, bgRgba, alphaMode, encodeSrgb, displayTransform, ditherStep);
    const uBinding = writeUniformFloats(packU);
    const bg = device.createBindGroup({
      layout: bglPack,
      entries: [
        { binding: 0, resource: uBinding },
        { binding: 1, resource: srcView },
      ],
    });
    flushPendingClearRaw(srcView);
    pendingClears.delete(dstView);
    const enc = ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: dstView, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    pass.setViewport(0, 0, dstW, dstH, 0, 1);
    pass.setPipeline(getPackPipeline(dstFormat || OFFSCREEN_FORMAT));
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
  }

  const readback = createWebGpuReadbackController({
    device,
    canvas,
    getCtx: () => ctx,
    presentationFormat,
    requiresCpuReadbackPresentation,
    host,
    textureLedger,
    allocTrackedBuffer,
    createUploadTexture,
    uploadImage,
    unwrapView,
    wrapScreenView: wrapView,
    writeUniformBytes,
    ensureEncoder,
    flushEncoder: flush,
    flushPendingClear,
    flushAllPendingClears,
    clearTarget,
    drawQuad,
    assertAlive,
  });

  function acquireScreenTarget(pixelW: number, pixelH: number): RenderTarget | null {
    if (requiresCpuReadbackPresentation || !ctx) return null;
    if (canvas.width !== pixelW) canvas.width = pixelW;
    if (canvas.height !== pixelH) canvas.height = pixelH;
    const screenTex = ctx.getCurrentTexture();
    return {
      tex: null,
      view: wrapView(screenTex.createView()),
      format: presentationFormat,
      isScreen: true,
    };
  }

  async function presentSurface(surf: CompositorSurface, opts: PresentSurfaceOptions): Promise<void> {
    const { width, height, region, bgRgba, workingBgRgba, rootIsLinear, straightAlpha, displayTransform, ditherStep8, signal } = opts;
    const finishToTarget = (destTarget: RenderTarget, destFormat: GpuTextureFormat): void => {
      if (rootIsLinear) {
        runInternalPackPass(
          unwrapView(destTarget.view),
          destFormat,
          width,
          height,
          unwrapView(surf.view!),
          workingBgRgba,
          straightAlpha ? 2 : 0,
          true,
          displayTransform,
          ditherStep8,
        );
      } else {
        clearTarget(destTarget, bgRgba);
        drawQuad(destTarget, region, width, height, surf.view!, region, mat4Identity(), 1, null, 0);
      }
    };
    if (requiresCpuReadbackPresentation) {
      const presentSurf = acquireSurface(width, height, region);
      try {
        finishToTarget(surfTarget(presentSurf), OFFSCREEN_FORMAT);
        await readback.presentTextureViaReadback(unwrapTexture(presentSurf.tex!).raw, width, height, straightAlpha, signal);
      } finally {
        releaseSurface(presentSurf);
      }
      return;
    }
    const screenTarget = acquireScreenTarget(width, height)!;
    finishToTarget(screenTarget, presentationFormat);
  }

  // Canvas-input materialization (for canvas-leaf `context.input(name)`)
  const canvasInputCanvases = new Map<string, CanvasInputEntry>();

  function disposeCanvasInputEntry(entry: CanvasInputEntry): void {
    if (entry.mode === "webgpu") {
      entry.ledger.remove();
      try { entry.ctx.unconfigure(); } catch {}
    } else if (entry.staging) {
      entry.staging.destroy(true);
      entry.staging = null;
    }
    entry.canvas.width = 0;
    entry.canvas.height = 0;
  }

  function invalidateCanvasInputs(ownerNodeId?: string): void {
    if (ownerNodeId === undefined) {
      for (const entry of canvasInputCanvases.values()) disposeCanvasInputEntry(entry);
      canvasInputCanvases.clear();
      return;
    }
    for (const [k, entry] of [...canvasInputCanvases]) {
      if (entry.ownerNodeId !== ownerNodeId) continue;
      canvasInputCanvases.delete(k);
      disposeCanvasInputEntry(entry);
    }
  }

  function materializeExternalToSurface8(surf: CompositorSurface): CompositorSurface {
    const out = acquireSurface(surf.width, surf.height, surf.region, OFFSCREEN_FORMAT, false);
    if (!videoNormExtPipe8) {
      videoNormExtPipe8 = device.createRenderPipeline({
        label: "videoNormExt:rgba8unorm",
        layout: plVideoNormExt,
        vertex: { module: modVideoNormExt, entryPoint: "vs_full" },
        fragment: { module: modVideoNormExt, entryPoint: "fs_video_norm", targets: [{ format: OFFSCREEN_FORMAT }] },
        primitive: { topology: "triangle-list", cullMode: "none" },
      });
    }
    packExternalMaterializeUniforms(extMatU, surf.uvRot, surf.externalSource, "webgpu", platform);
    const uBinding = writeUniformFloats(extMatU);
    const bg = device.createBindGroup({
      layout: bglU1ExtSamp,
      entries: [
        { binding: 0, resource: uBinding },
        { binding: 1, resource: linearSampler },
        { binding: 2, resource: device.importExternalTexture({ source: surf.externalSource! }) },
      ],
    });
    const enc = ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: unwrapView(out.view!), loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    pass.setViewport(0, 0, out.width, out.height, 0, 1);
    pass.setPipeline(videoNormExtPipe8);
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
    flush();
    return out;
  }

  async function materializeSurfaceToCanvas(
    key: string,
    ownerNodeId: string,
    surface: CompositorSurface,
    encodeSrgb: boolean,
    signal?: AbortSignal,
  ): Promise<OffscreenCanvas> {
    const width = Math.max(1, surface.width);
    const height = Math.max(1, surface.height);

    if (!requiresCpuReadbackPresentation) {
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
          const ledger = textureLedger.register({
            bytes: width * height * 4,
            evict: () => {
              const cur = canvasInputCanvases.get(key);
              if (cur && cur === entry) {
                canvasInputCanvases.delete(key);
                disposeCanvasInputEntry(cur);
              }
            },
          });
          entry = { mode: "webgpu", ownerNodeId, canvas: c, ctx: wgpuCtx, width, height, ledger };
          canvasInputCanvases.set(key, entry);
          textureLedger.enforceBudget(ledger);
        }
      }
      if (entry && entry.mode === "webgpu") {
        entry.ownerNodeId = ownerNodeId;
        if (entry.width !== width || entry.height !== height) {
          entry.canvas.width = width;
          entry.canvas.height = height;
          entry.width = width;
          entry.height = height;
          entry.ledger.resize(width * height * 4);
        } else {
          entry.ledger.touch();
        }
        textureLedger.pinForFrame(entry.ledger);
        const dstTex = entry.ctx.getCurrentTexture();
        const dstView = dstTex.createView();
        const dstTarget: RenderTarget = { tex: null, view: wrapView(dstView), format: presentationFormat, isScreen: false };
        const r = surface.region || { x: 0, y: 0, width, height };
        if (encodeSrgb && !surface.externalSource) {
          runInternalPackPass(dstView, presentationFormat, width, height, unwrapView(surface.view!), [0, 0, 0, 0], 2, true);
        } else {
          clearTarget(dstTarget, [0, 0, 0, 0]);
          if (surface.externalSource) {
            drawQuad(dstTarget, r, width, height, null, r, mat4Identity(), 1, null, 0, "none", null, surface.uvRot || 0, surface.externalSource);
          } else {
            drawQuad(dstTarget, r, width, height, surface.view!, r, mat4Identity(), 1, null, 0, "none");
          }
        }
        flush();
        return entry.canvas;
      }
    }

    // Software / CPU readback presentation fallback
    stats.canvasInputCpuReadbacks += 1;
    let owned: CompositorSurface | null = null;
    const srcSurf = surface.externalSource ? (owned = materializeExternalToSurface8(surface)) : surface;
    const unpacked = acquireSurface(width, height, srcSurf.region, OFFSCREEN_FORMAT);
    const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
    const byteLength = bytesPerRow * height;
    let existing = canvasInputCanvases.get(key);
    let entry: Extract<CanvasInputEntry, { readonly mode: "2d" }>;
    if (!existing || existing.mode !== "2d") {
      if (existing) disposeCanvasInputEntry(existing);
      const c = new OffscreenCanvas(width, height);
      entry = { mode: "2d", ownerNodeId, canvas: c, ctx: c.getContext("2d", { willReadFrequently: true })!, staging: null, imageData: null, width: 0, height: 0 };
      canvasInputCanvases.set(key, entry);
    } else {
      entry = existing;
    }
    entry.ownerNodeId = ownerNodeId;
    if (!entry.staging || entry.staging.bytes < byteLength || entry.staging.buf.mapState !== "unmapped") {
      if (entry.staging) entry.staging.destroy(true);
      entry.staging = allocTrackedBuffer({
        size: byteLength,
        usage: GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.MAP_READ,
        pinned: true,
        evict: () => {
          const cur = canvasInputCanvases.get(key);
          if (cur === entry && (cur.mode !== "2d" || !cur.staging || cur.staging.buf.mapState === "unmapped")) {
            canvasInputCanvases.delete(key);
            disposeCanvasInputEntry(cur);
          }
        },
      });
    } else {
      entry.staging.ledger.setPinned(true);
      entry.staging.ledger.touch();
    }
    const stagingTracked = entry.staging;
    textureLedger.pinForFrame(stagingTracked.ledger);
    const staging = stagingTracked.buf;
    let isMapped = false;
    let mapP: Promise<void> | null = null;
    try {
      runInternalPackPass(unwrapView(unpacked.view!), OFFSCREEN_FORMAT, width, height, unwrapView(srcSurf.view!), [0, 0, 0, 0], 1, encodeSrgb);
      const enc = ensureEncoder();
      enc.copyTextureToBuffer(
        { texture: unwrapTexture(unpacked.tex!).raw },
        { buffer: staging, bytesPerRow, rowsPerImage: height },
        [width, height, 1],
      );
      flush();
      mapP = staging.mapAsync(GPU_MAP_MODE.READ, 0, byteLength);
      mapP.catch(() => {});
      await host.waitForFrame(mapP, signal);
      isMapped = true;
      assertAlive("materializeSurfaceToCanvas-readback");
      const mapped = new Uint8Array(staging.getMappedRange(0, byteLength));
      if (entry.width !== width || entry.height !== height || !entry.imageData) {
        entry.canvas.width = width;
        entry.canvas.height = height;
        entry.width = width;
        entry.height = height;
        entry.imageData = entry.ctx.createImageData(width, height);
      }
      const out = entry.imageData.data;
      const rowBytes = width * 4;
      for (let y = 0; y < height; y++) {
        out.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + rowBytes), y * rowBytes);
      }
      entry.ctx.putImageData(entry.imageData, 0, 0);
      return entry.canvas;
    } finally {
      if (isMapped) {
        try { staging.unmap(); } catch {}
        stagingTracked.ledger.setPinned(false);
      } else if (mapP) {
        void mapP.then(() => {
          try { staging.unmap(); } catch {}
          stagingTracked.ledger.setPinned(false);
        }, () => {
          stagingTracked.ledger.setPinned(false);
        });
      } else {
        stagingTracked.ledger.setPinned(false);
      }
      releaseSurface(unpacked);
      if (owned) releaseSurface(owned);
    }
  }

  async function waitSubmittedWorkDone(): Promise<void> {
    flush();
    if (typeof device?.queue?.onSubmittedWorkDone === "function") {
      await device.queue.onSubmittedWorkDone();
    }
    consumeGpuError("waitSubmittedWorkDone");
  }

  function resetRenderStats(): void {
    resetCompositorRenderStats(stats);
  }

  function getRenderStats(): CompositorRenderStats {
    return { ...stats };
  }

  function getGpuInfo(): GpuInfo {
    return {
      backend: "webgpu",
      ...(options?.backendReason ? { backendReason: options.backendReason } : {}),
      vendor,
      architecture,
      renderer,
      hardwareAccelerated,
      isFallbackAdapter,
      constrainedGpu,
      requiresCpuReadbackPresentation,
    };
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    endActivePass();
    currentEncoder = null;
    invalidateCanvasInputs();
    readback.dispose();
    surfacePool.dispose();
    for (const res of pendingDestroy.splice(0)) { try { res.destroy(); } catch {} }
    for (const ch of uniformChunks) ch.tracked.destroy(true);
    uniformChunks.length = 0;
    for (const ch of vertexChunks) ch.tracked.destroy(true);
    vertexChunks.length = 0;
    emptyLutTex.destroy(true);
    empty2dTex.destroy(true);
    emptyU16Tex.destroy(true);
    for (const slot of yuvScratchRing) {
      if (slot.y) { slot.y.tex.destroy(true); slot.y = null; }
      if (slot.u) { slot.u.tex.destroy(true); slot.u = null; }
      if (slot.v) { slot.v.tex.destroy(true); slot.v = null; }
    }
    yuvScratchNextSlot = 0;
    ledgerCtrl.clearAllLedgerState();
    blitPipeCache.clear();
    mipPipeCache.clear();
    packPipeCache.clear();
    videoNormExtPipe8 = null;
    uploadScratchCanvas = null;
    uploadScratchCtx = null;
    try { ctx?.unconfigure(); } catch {}
    try { device.destroy(); } catch {}
  }

  const backend: CompositorBackend = {
    kind: "webgpu",
    presentationFormat,
    maxTexSize,
    maxCubeSize,
    hasFloat16Render: true,
    canRenderDirectToScreen: !requiresCpuReadbackPresentation,
    textureLedger,
    empty2dView: empty2dTex.view,
    emptyLutView: emptyLutTex.view,
    emptyU16View: emptyU16Tex.view,
    stats,
    currentFrameProvisional: false,

    isAlive,
    assertAlive,
    reportGpuError,
    consumeGpuError,
    runValidatedGpuWork,
    beginFrame,
    endFrame,
    flush,
    discardPendingWork,
    waitSubmittedWorkDone,
    getGpuInfo,
    resetRenderStats,
    getRenderStats,
    dispose,

    acquireSurface,
    releaseSurface,
    clearSurfacePool,
    createPersistentTexture,
    uploadImage,
    uploadFloatData,
    uploadRgba16Data,
    uploadLut3dData,
    uploadPlanarYuv,
    generateMipmaps,
    copySurface,
    clearTarget,
    flushPendingClear,

    compileFragmentProgram,
    compileFragmentProgramAsync,
    compileFragmentProgramsAsync,
    compilePoly3dProgram,
    compilePoly3dProgramAsync,
    runFragmentPass,
    drawPoly3d,
    drawQuad,

    acquireScreenTarget,
    presentSurface,
    presentExternalSource: readback.presentExternalSource,
    materializeSurfaceToCanvas,
    invalidateCanvasInputs,
    getOutputCanvas: readback.getOutputCanvas,
    isCpuReadbackOutput: readback.isCpuReadbackOutput,
    startPackedReadback: readback.startPackedReadback,
    readPackedSlot: readback.readPackedSlot,
    discardPackedSlot: readback.discardPackedSlot,
  };

  if (!requiresCpuReadbackPresentation) {
    ctx = getWebGpuContext(canvas);
    if (!ctx) {
      throw new Error("Failed to acquire WebGPU canvas context.");
    }
    ctx.configure({
      device,
      format: presentationFormat,
      alphaMode: "premultiplied",
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.COPY_SRC,
    });
  }

  return backend;
  } catch (err) {
    try { ctx?.unconfigure(); } catch {}
    try { device.destroy(); } catch {}
    throw err;
  }
}
