import type { PictureSamplerSpec } from "../../../../gpu-compositor.js";
import {
  GPU_BUFFER_USAGE,
  GPU_TEXTURE_USAGE,
  type GpuBuffer,
  type GpuBufferBinding,
  type GpuCommandEncoder,
  type GpuDestroyable,
  type GpuDevice,
  type GpuRenderPassEncoder,
  type GpuSampler,
  type GpuTexture,
  type GpuTextureFormat,
  type GpuTextureView,
} from "../../../webgpu-types.js";
import type {
  BackendRuntimeDeps,
  BackendTexture,
  BackendTextureFormat,
  BackendTextureView,
  CreatePersistentTextureInput,
  CreateSurfaceTextureInput,
} from "../../backend-contract.js";
import {
  estimateTextureBytes,
  type GpuTextureLedger,
  type TextureLedgerHandle,
} from "../../gpu-ledger.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  type CompositorSurface,
  type PlanarYuvFrame,
  type RenderTarget,
  type VideoSourceLike,
} from "../../types.js";

/**
 * Single tracked GPU resource allocator, command-encoder/pass state owner,
 * uniform/vertex ring buffer manager, and 3-slot YUV scratch ring
 * for the native WebGPU backend.
 *
 * All raw `device.createTexture` and `device.createBuffer` calls live exclusively here.
 * Ledger & offscreen surface pooling are owned by Layer 2 (`backend-factory.ts`).
 */

export type TrackedWebGpuBuffer = {
  readonly buf: GpuBuffer;
  readonly bytes: number;
  readonly ledger: TextureLedgerHandle;
  destroy(immediate?: boolean): void;
};

export type WebGpuBackendTexture = BackendTexture & {
  readonly raw: GpuTexture;
  readonly rawView: GpuTextureView;
  readonly rawRenderView: GpuTextureView | null;
};

type UniformChunk = {
  readonly tracked: TrackedWebGpuBuffer;
  readonly gpuBuf: GpuBuffer;
  readonly cpu: Uint8Array;
  offset: number;
  idleFrames: number;
};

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

export function wrapView(view: GpuTextureView): BackendTextureView {
  return view as unknown as BackendTextureView;
}

export function unwrapView(view: BackendTextureView): GpuTextureView {
  return view as unknown as GpuTextureView;
}

export function unwrapTexture(tex: BackendTexture): WebGpuBackendTexture {
  return tex as WebGpuBackendTexture;
}

export function extractBackendTexture(target: CompositorSurface | BackendTexture): WebGpuBackendTexture | null {
  if ("tex" in target) return target.tex ? unwrapTexture(target.tex) : null;
  return unwrapTexture(target);
}

export type WebGpuResources = {
  readonly maxTexSize: number;
  readonly maxCubeSize: number;
  readonly textureLedger: GpuTextureLedger;
  readonly linearSampler: GpuSampler;
  readonly mipSampler: GpuSampler;
  readonly nearestSampler: GpuSampler;
  readonly empty2dView: BackendTextureView;
  readonly emptyLutView: BackendTextureView;
  readonly emptyU16View: BackendTextureView;

  createSurfaceTexture(input: CreateSurfaceTextureInput): BackendTexture;
  onBeforeSurfaceRelease(surface: CompositorSurface): void;
  onBeforeSurfacePoolClear(): void;
  onDriverEndFrame(): void;
  resolveSampler(spec: PictureSamplerSpec | "linear" | "nearest" | "mip"): GpuSampler;
  allocTrackedBuffer(input: {
    readonly size: number;
    readonly usage: number;
    readonly pinned?: boolean;
    readonly evict?: () => void;
  }): TrackedWebGpuBuffer;
  createPersistentTexture(input: CreatePersistentTextureInput): BackendTexture;
  writeUniformBytes(bytes: Uint8Array): GpuBufferBinding;
  writeUniformFloats(f32: Float32Array): GpuBufferBinding;
  writeUniformData(data: Float32Array | Uint8Array): GpuBufferBinding;
  writeVertexFloats(f32: Float32Array): { readonly buffer: GpuBuffer; readonly offset: number };

  getActivePass(): {
    readonly pass: GpuRenderPassEncoder | null;
    readonly view: GpuTextureView | null;
    readonly width: number;
    readonly height: number;
  };
  setActivePass(pass: GpuRenderPassEncoder | null, view: GpuTextureView | null, width: number, height: number): void;
  endActivePass(): void;
  ensureRawEncoder(): GpuCommandEncoder;
  ensureEncoder(): GpuCommandEncoder;
  deletePendingClear(view: GpuTextureView): void;
  consumePendingClear(view: GpuTextureView): readonly [number, number, number, number] | null;
  flushPendingClearRaw(view: GpuTextureView | null | undefined): void;
  flushPendingClear(view: BackendTextureView | null | undefined): void;
  flushAllPendingClears(): void;
  clearTarget(target: RenderTarget, rgba: readonly [number, number, number, number]): void;
  flush(): void;
  discardPendingWork(): void;

  uploadPlanarYuv(yuv: PlanarYuvFrame): {
    readonly yView: BackendTextureView;
    readonly uView: BackendTextureView;
    readonly vView: BackendTextureView;
  };
  uploadImage(
    tex: BackendTexture,
    source: VideoSourceLike,
    opts?: { readonly opaque?: boolean; readonly premultiplied?: boolean },
  ): void;
  uploadFloatData(tex: BackendTexture, data: Float32Array): void;
  uploadRgba16Data(tex: BackendTexture, data: Uint16Array): void;
  uploadLut3dData(tex: BackendTexture, size: number, rgba16fData: Uint16Array): void;
  copySurface(src: CompositorSurface | BackendTexture, dst: CompositorSurface | BackendTexture): void;
  dispose(): void;
};

export function createWebGpuResources(deps: {
  readonly device: GpuDevice;
  readonly requiresCpuReadbackPresentation: boolean;
  readonly runtime: BackendRuntimeDeps;
  readonly assertAlive: (stage?: string) => void;
}): WebGpuResources {
  const { device, requiresCpuReadbackPresentation, runtime, assertAlive } = deps;
  const { textureLedger } = runtime;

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

  const UNIFORM_CHUNK_SIZE = 256 * 1024;
  const CHUNK_SHRINK_IDLE_FRAMES = 4;
  const uniformChunks: UniformChunk[] = [];
  let activeChunkIdx = 0;
  let frameMaxUniformChunkIdx = 0;
  function allocUniformChunk(): UniformChunk {
    const tracked = allocTrackedBuffer({
      size: UNIFORM_CHUNK_SIZE,
      usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
      pinned: true,
    });
    return { tracked, gpuBuf: tracked.buf, cpu: new Uint8Array(UNIFORM_CHUNK_SIZE), offset: 0, idleFrames: 0 };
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
    if (activeChunkIdx > frameMaxUniformChunkIdx) frameMaxUniformChunkIdx = activeChunkIdx;
    chunk.idleFrames = 0;
    const off = chunk.offset;
    chunk.cpu.set(bytes, off);
    chunk.offset += aligned;
    return { buffer: chunk.gpuBuf, offset: off, size: Math.max(16, Math.ceil(len / 16) * 16) };
  }

  function writeUniformFloats(f32: Float32Array): GpuBufferBinding {
    return writeUniformBytes(new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength));
  }

  function writeUniformData(data: Float32Array | Uint8Array): GpuBufferBinding {
    return data instanceof Uint8Array ? writeUniformBytes(data) : writeUniformFloats(data);
  }

  const VERTEX_CHUNK_SIZE = 256 * 1024;
  const vertexChunks: UniformChunk[] = [];
  let activeVertexChunkIdx = 0;
  let frameMaxVertexChunkIdx = 0;
  function allocVertexChunk(): UniformChunk {
    const tracked = allocTrackedBuffer({
      size: VERTEX_CHUNK_SIZE,
      usage: GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.COPY_DST,
      pinned: true,
    });
    return { tracked, gpuBuf: tracked.buf, cpu: new Uint8Array(VERTEX_CHUNK_SIZE), offset: 0, idleFrames: 0 };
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
    if (activeVertexChunkIdx > frameMaxVertexChunkIdx) frameMaxVertexChunkIdx = activeVertexChunkIdx;
    chunk.idleFrames = 0;
    const off = chunk.offset;
    chunk.cpu.set(bytes, off);
    chunk.offset += aligned;
    return { buffer: chunk.gpuBuf, offset: off };
  }

  function shrinkIdleChunks(chunks: UniformChunk[], maxUsedIdx: number): void {
    for (let i = 1; i < chunks.length; i += 1) {
      const ch = chunks[i]!;
      if (i <= maxUsedIdx) {
        ch.idleFrames = 0;
      } else {
        ch.idleFrames += 1;
      }
    }
    while (chunks.length > 1 && chunks[chunks.length - 1]!.idleFrames >= CHUNK_SHRINK_IDLE_FRAMES) {
      const removed = chunks.pop()!;
      removed.tracked.destroy(true);
    }
  }

  function onDriverEndFrame(): void {
    shrinkIdleChunks(uniformChunks, frameMaxUniformChunkIdx);
    shrinkIdleChunks(vertexChunks, frameMaxVertexChunkIdx);
    frameMaxUniformChunkIdx = 0;
    frameMaxVertexChunkIdx = 0;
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

  function deletePendingClear(view: GpuTextureView): void {
    pendingClears.delete(view);
  }

  function consumePendingClear(view: GpuTextureView): readonly [number, number, number, number] | null {
    const rgba = pendingClears.get(view);
    if (!rgba) return null;
    pendingClears.delete(view);
    runtime.onFusedClear?.();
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

  function clearTarget(target: RenderTarget, rgba: readonly [number, number, number, number]): void {
    const rawView = unwrapView(target.view);
    if (activePass && activePassView === rawView) {
      endActivePass();
    }
    pendingClears.set(rawView, [rgba[0], rgba[1], rgba[2], rgba[3]]);
  }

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

  let uploadScratchCanvas: OffscreenCanvas | null = null;
  let uploadScratchCtx: OffscreenCanvasRenderingContext2D | null = null;
  let rgbaUploadScratch: Uint8Array | null = null;

  function createSurfaceTexture(input: CreateSurfaceTextureInput): BackendTexture {
    return createTrackedTexture({
      width: input.width,
      height: input.height,
      format: input.format,
      mipLevelCount: input.mipLevelCount,
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT
        | GPU_TEXTURE_USAGE.TEXTURE_BINDING
        | GPU_TEXTURE_USAGE.COPY_SRC
        | GPU_TEXTURE_USAGE.COPY_DST,
      pinned: true,
      evict: input.evict,
    });
  }

  function onBeforeSurfaceRelease(surface: CompositorSurface): void {
    if (activePassView !== null) {
      const sv = surface.view ? unwrapView(surface.view) : null;
      const srv = surface.renderView ? unwrapView(surface.renderView) : null;
      if (activePassView === sv || (srv !== null && activePassView === srv)) {
        endActivePass();
      }
    }
    if (surface.view) pendingClears.delete(unwrapView(surface.view));
    if (surface.renderView) pendingClears.delete(unwrapView(surface.renderView));
  }

  function onBeforeSurfacePoolClear(): void {
    pendingClears.clear();
    if (uploadScratchCanvas) {
      uploadScratchCanvas.width = 0;
      uploadScratchCanvas.height = 0;
    }
  }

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

  function dispose(): void {
    endActivePass();
    currentEncoder = null;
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
    uploadScratchCanvas = null;
    uploadScratchCtx = null;
    rgbaUploadScratch = null;
  }

  return {
    maxTexSize,
    maxCubeSize,
    textureLedger,
    linearSampler,
    mipSampler,
    nearestSampler,
    empty2dView: empty2dTex.view,
    emptyLutView: emptyLutTex.view,
    emptyU16View: emptyU16Tex.view,

    createSurfaceTexture,
    onBeforeSurfaceRelease,
    onBeforeSurfacePoolClear,
    onDriverEndFrame,
    resolveSampler,
    allocTrackedBuffer,
    createPersistentTexture,
    writeUniformBytes,
    writeUniformFloats,
    writeUniformData,
    writeVertexFloats,

    getActivePass: () => ({ pass: activePass, view: activePassView, width: activePassW, height: activePassH }),
    setActivePass: (pass, view, width, height) => {
      activePass = pass;
      activePassView = view;
      activePassW = width;
      activePassH = height;
    },
    endActivePass,
    ensureRawEncoder,
    ensureEncoder,
    deletePendingClear,
    consumePendingClear,
    flushPendingClearRaw,
    flushPendingClear,
    flushAllPendingClears,
    clearTarget,
    flush,
    discardPendingWork,

    uploadPlanarYuv,
    uploadImage,
    uploadFloatData,
    uploadRgba16Data,
    uploadLut3dData,
    copySurface,
    dispose,
  };
}
