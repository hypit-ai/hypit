import type { PictureRect } from "../../picture-space.js";
import {
  wgslAlphaMixSource,
  wgslBlendSource,
  wgslBlit2dSource,
  wgslBlitExternalSource,
  wgslBorderSource,
  wgslColorSpaceConvertSource,
  wgslDetailBlurSource,
  wgslDetailSource,
  wgslDissolveSource,
  wgslGaussianBlurSource,
  wgslMipDownsampleSource,
  wgslNv12UvPackSource,
  wgslNv12YPackSource,
  wgslPoly3dSource,
  wgslRgbTransferSource,
  wgslRgbaPackSource,
  wgslShadowCompositeSource,
  wgslVideoNorm2dSource,
  wgslVideoNormExternalSource,
} from "../../webgpu-shaders.js";
import { createCorrectionTextures, type CorrectionTextureResolver } from "../rgb-correction.js";
import { createVideoFrameFromRgbaBuffer } from "../segment-recorder.js";
import { mat4Identity, mat4Multiply, mat4Ortho, type Mat4 } from "../../space-math.js";
import {
  GPU_BUFFER_USAGE,
  GPU_MAP_MODE,
  GPU_SHADER_STAGE,
  GPU_TEXTURE_USAGE,
  getNavigatorGpu,
  getWebGpuContext,
  type GpuBindGroup,
  type GpuBindGroupLayout,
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
  type GpuSampler,
  type GpuShaderModule,
  type GpuTexture,
  type GpuTextureFormat,
  type GpuTextureView,
} from "../webgpu-types.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  createDeviceLostError,
  isDetachedGpuVideoFrame,
  type CompositorHostDeps,
  type CompositorRenderStats,
  type CompositorSurface,
  type DetachedGpuVideoFrame,
  type GpuInfo,
  type OffscreenSurfaceFormat,
  type PlatformGpuPolicies,
  type RenderTarget,
  type UploadTextureEntry,
  type VideoSourceLike,
} from "./types.js";

/** WebGPU device, ring buffers, pipeline caches, surface pool, and core GPU pass helpers. */

export type FullPipelineName =
  | "videoNorm2d"
  | "videoNormExt"
  | "rgbaPack"
  | "nv12YPack"
  | "nv12UvPack"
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
  | "mipDownsample";

export type BlitBlendMode = "over" | "add" | "max" | "none";

export type VideoColorRemap = {
  readonly matrix: Float32Array;
  readonly offset: Float32Array;
};

export type PictureCstPlan = {
  readonly transferId: number;
  readonly gamutMatrix: Float32Array;
};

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
  format: "rgba" | "nv12";
  mapPromise: Promise<void> | null;
};

type PackSurface = {
  readonly tex: GpuTexture;
  readonly view: GpuTextureView;
  readonly width: number;
  readonly height: number;
};

type Nv12PackSurfaces = {
  readonly yTex: GpuTexture;
  readonly yView: GpuTextureView;
  readonly uvTex: GpuTexture;
  readonly uvView: GpuTextureView;
  readonly width: number;
  readonly height: number;
};

const isMacPlatform = typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent || "");

export function needsUndoBt709Apple(source: unknown): boolean {
  if (!isMacPlatform || !source || typeof source !== "object") return false;
  const s = source as { readonly format?: string; readonly colorSpace?: { readonly transfer?: string; readonly matrix?: string } };
  if (s.format !== "NV12") return false;
  const tr = s.colorSpace?.transfer;
  const mat = s.colorSpace?.matrix;
  if (mat === "smpte170m" || mat === "bt470bg") return false;
  return tr === "bt709";
}

export function isOpaqueVideoSource(source: unknown): boolean {
  if (!source || typeof source !== "object") return false;
  if (isDetachedGpuVideoFrame(source)) return source.opaque;
  const s = source as { readonly format?: string };
  if (typeof s.format === "string") return !s.format.includes("A");
  return false;
}

export function srgbToLinearScalar(c: number): number {
  const p = Math.max(0, c);
  return p <= 0.04045 ? p / 12.92 : Math.pow((p + 0.055) / 1.055, 2.4);
}

export function srgbToLinearRgb(rgb: readonly [number, number, number]): [number, number, number] {
  return [srgbToLinearScalar(rgb[0]), srgbToLinearScalar(rgb[1]), srgbToLinearScalar(rgb[2])];
}

export function srgbToLinearRgba(rgba: readonly [number, number, number, number]): [number, number, number, number] {
  return [srgbToLinearScalar(rgba[0]), srgbToLinearScalar(rgba[1]), srgbToLinearScalar(rgba[2]), rgba[3]];
}

export function surfView(s: CompositorSurface | null | undefined): GpuTextureView | null {
  if (!s) return null;
  return s.view ?? null;
}

export function surfTex(s: CompositorSurface | null | undefined): GpuTexture | null {
  if (!s || !s.tex) return null;
  return s.tex;
}

export function computeMipLevelCount(width: number, height: number): number {
  const maxDim = Math.max(width | 0, height | 0);
  if (maxDim <= 1) return 1;
  return Math.min(8, Math.floor(Math.log2(maxDim)) + 1);
}

export function surfTarget(s: CompositorSurface): RenderTarget {
  return {
    tex: surfTex(s),
    view: s.renderView ?? surfView(s)!,
    format: s.format || OFFSCREEN_FORMAT,
    isScreen: false,
  };
}

/**
 * Single authoritative owner of host-platform GPU/CPU staging policies.
 * - macOS and Linux with hardware GPU: full GPU zero-copy (`copyExternalImageToTexture` and `VideoFrame(canvas)`).
 * - Linux without hardware GPU (`isFallback`, e.g. SwiftShader/llvmpipe): CPU staging for upload & encode.
 * - Windows (any GPU): CPU staging for 2D/ImageBitmap upload and NV12 staging encode, preventing
 *   Chromium D3D12 cross-API shared-image & `D3D12VideoEncodeAccelerator` GPU Shared Memory leaks.
 */
export function resolvePlatformGpuPolicies(isFallback: boolean, forceOffscreen = false): PlatformGpuPolicies {
  const ua = typeof navigator !== "undefined" ? (navigator.userAgent || "") : "";
  const plat = typeof navigator !== "undefined"
    ? ((navigator as { readonly userAgentData?: { readonly platform?: string }; readonly platform?: string }).userAgentData?.platform ?? navigator.platform ?? "")
    : "";
  const isWindows = /windows|win32|win64/i.test(plat) || /windows/i.test(ua);
  const isLinux = /linux/i.test(plat) || /linux/i.test(ua);
  const brokenCanvasSwapchain = forceOffscreen || (isFallback && isLinux);
  const brokenCopyExternalImage = brokenCanvasSwapchain;
  return {
    brokenCanvasSwapchain,
    brokenCopyExternalImage,
    useCpuCanvasUpload: brokenCopyExternalImage || isWindows,
    useCpuVideoUpload: brokenCopyExternalImage || isWindows,
    useCpuStagingEncode: brokenCanvasSwapchain || isWindows,
  };
}

export type GpuContext = {
  readonly canvas: OffscreenCanvas;
  readonly device: GpuDevice;
  readonly ctx: GpuCanvasContext | null;
  readonly presentationFormat: GpuTextureFormat;
  readonly platformPolicies: PlatformGpuPolicies;
  readonly brokenCanvasSwapchain: boolean;
  readonly brokenCopyExternalImage: boolean;
  readonly maxTexSize: number;
  readonly maxCubeSize: number;
  currentFrameProvisional: boolean;
  readonly linearSampler: GpuSampler;
  readonly mipSampler: GpuSampler;
  readonly bglPoly3d: GpuBindGroupLayout;
  readonly bglU1Tex1Samp: GpuBindGroupLayout;
  readonly bglU1Tex2Samp: GpuBindGroupLayout;
  readonly bglU1Tex3Samp: GpuBindGroupLayout;
  readonly bglBlend: GpuBindGroupLayout;
  readonly bglRgbTransfer: GpuBindGroupLayout;
  readonly customGroup1Bgl: GpuBindGroupLayout;
  readonly emptyLutView: GpuTextureView;
  readonly empty2dView: GpuTextureView;
  readonly resolveCorrection: CorrectionTextureResolver;

  // Scratch uniform buffers
  readonly blendU: Float32Array;
  readonly matteU: Float32Array;
  readonly borderU: Float32Array;
  readonly shadowCompU: Float32Array;
  readonly dissolveU: Float32Array;
  readonly rgbTransferBuf: ArrayBuffer;
  readonly rgbTransferF32: Float32Array;
  readonly rgbTransferI32: Int32Array;
  readonly rgbTransferU32: Uint32Array;
  readonly detailBlurU: Float32Array;
  readonly detailBuf: ArrayBuffer;
  readonly detailF32: Float32Array;
  readonly detailU32: Uint32Array;
  readonly customBuiltinsU: Float32Array;
  readonly poly3dU: Float32Array;

  // Stats counters
  readonly stats: {
    leafRasterizations: number;
    float16Surfaces: number;
    canvasInputCpuReadbacks: number;
    temporalShutterFastDraws: number;
    temporalShutterBypassed: number;
    temporalInvariantHits: number;
    space3dFastDraws: number;
    space3dBspDraws: number;
    fusedColorTransferPasses: number;
    fusedClearPasses: number;
    directSurfaceHandoffs: number;
    builtinEvaluatorCalls: number;
  };

  isAlive(): boolean;
  assertAlive(stage: string): void;
  packLutRgba16f(rgb: Float32Array): Uint16Array;
  destroyResource(res: GpuDestroyable | null | undefined): void;
  writeUniformBytes(bytes: Uint8Array): GpuBufferBinding;
  writeUniformFloats(f32: Float32Array): GpuBufferBinding;
  writeVertexFloats(f32: Float32Array): { readonly buffer: GpuBuffer; readonly offset: number };
  endActivePass(): void;
  ensureRawEncoder(): GpuCommandEncoder;
  ensureEncoder(): GpuCommandEncoder;
  flushEncoder(): void;
  hasCurrentEncoder(): boolean;
  discardPendingEncoder(): void;
  createPipeAsync(desc: GpuRenderPipelineDescriptor): Promise<GpuRenderPipeline>;
  getFullPipeline(name: FullPipelineName, format?: GpuTextureFormat): GpuRenderPipeline;
  getPoly3dPipeline(targetFmt?: GpuTextureFormat, blendMode?: BlitBlendMode): GpuRenderPipeline;
  ensurePackSurface(width: number, height: number): PackSurface;
  startReadbackSlot(slotIndex: 0 | 1, srcTex: GpuTexture, width: number, height: number): void;
  startNv12ReadbackSlot(slotIndex: 0 | 1, width: number, height: number): void;
  readPackedSlot(slotIndex: 0 | 1, dst: Uint8Array, signal?: AbortSignal): Promise<number>;
  readPackedSlotToVideoFrame(
    slotIndex: 0 | 1,
    timestamp: number,
    duration: number,
    convertToI420: boolean,
    signal?: AbortSignal,
  ): Promise<VideoFrame>;
  discardPackedSlot(slotIndex: 0 | 1): void;
  beginFrame(): void;
  endFrame(): void;
  acquireSurface(
    width: number,
    height: number,
    region: PictureRect,
    format?: OffscreenSurfaceFormat,
    mipmapped?: boolean,
  ): CompositorSurface;
  releaseSurface(surface: CompositorSurface | null | undefined): void;
  clearSurfacePool(): void;
  createUploadTexture(w: number, h: number, mipLevelCount?: number): UploadTextureEntry;
  generateMipmaps(
    tex: GpuTexture,
    width: number,
    height: number,
    format: OffscreenSurfaceFormat,
    mipLevelCount: number,
    baseRenderView?: GpuTextureView,
  ): void;
  uploadTexture(
    entry: { readonly tex: GpuTexture; readonly width: number; readonly height: number },
    source: VideoSourceLike,
    opts?: {
      readonly opaque?: boolean;
      readonly premultiplied?: boolean;
      readonly ctx2d?: OffscreenCanvasRenderingContext2D | null;
    },
  ): void;
  detachVideoFrame(frame: VideoFrame): DetachedGpuVideoFrame | null;
  clearTarget(target: RenderTarget, rgba: readonly [number, number, number, number]): void;
  consumePendingClear(view: GpuTextureView): readonly [number, number, number, number] | null;
  flushPendingClear(view: GpuTextureView | null | undefined): void;
  flushAllPendingClears(): void;
  drawQuad(
    target: RenderTarget,
    targetRegion: PictureRect,
    targetW: number,
    targetH: number,
    srcView: GpuTextureView | null,
    quadRect: PictureRect,
    worldMatrix: Mat4,
    opacity: number,
    clipRect: PictureRect | null,
    clipRadius?: number,
    blendMode?: BlitBlendMode,
    uvRect?: readonly [number, number, number, number] | null,
    uvRot?: number,
    externalSource?: VideoFrame | null,
  ): void;
  runPackPass(
    dstView: GpuTextureView,
    dstFormat: GpuTextureFormat,
    dstW: number,
    dstH: number,
    srcView: GpuTextureView,
    bgRgba: readonly [number, number, number, number],
    alphaMode: number,
    encodeSrgb: boolean,
  ): void;
  runNv12PackPasses(
    width: number,
    height: number,
    srcView: GpuTextureView,
    bgRgba: readonly [number, number, number, number],
    encodeSrgb: boolean,
  ): void;
  runColorSpaceConvertPass(
    srcSurf: CompositorSurface,
    direction: "srgb-to-linear" | "linear-to-srgb",
    targetFormat?: OffscreenSurfaceFormat,
  ): CompositorSurface;
  runVideoNormPass(
    outSurf: { readonly view: GpuTextureView; readonly width: number; readonly height: number; readonly format?: OffscreenSurfaceFormat },
    srcRes: GpuTextureView | GpuExternalTexture,
    isExternal: boolean,
    rotDeg: number,
    colorRemap: VideoColorRemap | null,
    cst: PictureCstPlan | null,
    forceOpaque: boolean,
    undoBt709Apple: boolean,
    outputLinear?: boolean,
    packedAlphaMode?: 0 | 1 | 2,
    halfPixelV?: number,
  ): void;
  runGaussianBlurPass(
    outSurf: CompositorSurface,
    srcView: GpuTextureView,
    dirX: number,
    dirY: number,
    regionW: number,
    regionH: number,
    radius: number,
    density: number,
    opacity: number,
    mode: number,
  ): void;
  presentExternalSource(source: CanvasImageSource | VideoFrame | DetachedGpuVideoFrame, outputDensity?: number): boolean;
  presentTextureViaReadback(tex: GpuTexture, w: number, h: number, unpremultiply: boolean, signal?: AbortSignal): Promise<void>;
  getOutputCanvas(): OffscreenCanvas;
  isCpuReadbackOutput(): boolean;
  waitSubmittedWorkDone(): Promise<void>;
  getGpuInfo(): GpuInfo;
  resetRenderStats(): void;
  getRenderStats(): CompositorRenderStats;
  dispose(): void;
};

export async function createGpuContext(
  canvas: OffscreenCanvas,
  onDeviceLost: ((reason: string) => void) | null,
  host: CompositorHostDeps,
): Promise<GpuContext> {
  const gpu = getNavigatorGpu();
  if (!gpu) {
    throw new Error("WebGPU (navigator.gpu) is unavailable in this browser context (requires a Secure Context and WebGPU-capable browser).");
  }
  let adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
  let usedFallbackRequest = false;
  if (!adapter) {
    adapter = await gpu.requestAdapter({ forceFallbackAdapter: true });
    usedFallbackRequest = true;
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
  const platformPolicies = resolvePlatformGpuPolicies(isFallback, forceOffscreen);
  const { brokenCanvasSwapchain, brokenCopyExternalImage, useCpuCanvasUpload, useCpuVideoUpload } = platformPolicies;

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

  const f32Tmp = new Float32Array(1);
  const u32Tmp = new Uint32Array(f32Tmp.buffer);
  function floatToHalf(val: number): number {
    f32Tmp[0] = val;
    const x = u32Tmp[0]!;
    const sign = (x >>> 16) & 0x8000;
    const exp = ((x >>> 23) & 0xff) - 112;
    const mant = x & 0x007fffff;
    if (exp <= 0) {
      if (exp < -10) return sign;
      const m = (mant | 0x00800000) >>> (1 - exp);
      return sign | ((m + 0x00001000) >>> 13);
    }
    if (exp >= 31) return sign | 0x7c00;
    return sign | (exp << 10) | ((mant + 0x00001000) >>> 13);
  }
  function packLutRgba16f(rgb: Float32Array): Uint16Array {
    const texels = (rgb.length / 3) | 0;
    const out = new Uint16Array(texels * 4);
    const oneHalf = 0x3c00;
    for (let i = 0, s = 0, d = 0; i < texels; i++, s += 3, d += 4) {
      out[d] = floatToHalf(rgb[s]!);
      out[d + 1] = floatToHalf(rgb[s + 1]!);
      out[d + 2] = floatToHalf(rgb[s + 2]!);
      out[d + 3] = oneHalf;
    }
    return out;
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

  function destroyResource(res: GpuDestroyable | null | undefined): void {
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
  function flushPendingClear(view: GpuTextureView | null | undefined): void {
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
    drainPendingDetachedRecycle();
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
      drainPendingDetachedRecycle();
      for (const res of pendingDestroy.splice(0)) { try { res.destroy(); } catch {} }
    }
  }

  // Compile built-in WGSL shader modules once
  const modBlit2d = device.createShaderModule({ label: "blit2d", code: wgslBlit2dSource });
  const modPoly3d = device.createShaderModule({ label: "poly3d", code: wgslPoly3dSource });
  const modBlitExt = device.createShaderModule({ label: "blitExt", code: wgslBlitExternalSource });
  const modVideoNorm2d = device.createShaderModule({ label: "videoNorm2d", code: wgslVideoNorm2dSource });
  const modVideoNormExt = device.createShaderModule({ label: "videoNormExt", code: wgslVideoNormExternalSource });
  const modRgbaPack = device.createShaderModule({ label: "rgbaPack", code: wgslRgbaPackSource });
  const modNv12YPack = device.createShaderModule({ label: "nv12YPack", code: wgslNv12YPackSource });
  const modNv12UvPack = device.createShaderModule({ label: "nv12UvPack", code: wgslNv12UvPackSource });
  const modColorSpaceConvert = device.createShaderModule({ label: "colorSpaceConvert", code: wgslColorSpaceConvertSource });
  const modBlend = device.createShaderModule({ label: "blend", code: wgslBlendSource });
  const modAlphaMix = device.createShaderModule({ label: "alphaMix", code: wgslAlphaMixSource });
  const modGaussianBlur = device.createShaderModule({ label: "gaussianBlur", code: wgslGaussianBlurSource });
  const modBorder = device.createShaderModule({ label: "border", code: wgslBorderSource });
  const modShadowComp = device.createShaderModule({ label: "shadowComp", code: wgslShadowCompositeSource });
  const modDissolve = device.createShaderModule({ label: "dissolve", code: wgslDissolveSource });
  const modRgbTransfer = device.createShaderModule({ label: "rgbTransfer", code: wgslRgbTransferSource });
  const modDetailBlur = device.createShaderModule({ label: "detailBlur", code: wgslDetailBlurSource });
  const modDetail = device.createShaderModule({ label: "detail", code: wgslDetailSource });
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

  const fullPipeSpecs: Record<FullPipelineName, { readonly module: GpuShaderModule; readonly entry: string; readonly bgl: GpuBindGroupLayout }> = {
    videoNorm2d: { module: modVideoNorm2d, entry: "fs_video_norm", bgl: bglU1Tex1Samp },
    videoNormExt: { module: modVideoNormExt, entry: "fs_video_norm", bgl: bglU1ExtSamp },
    rgbaPack: { module: modRgbaPack, entry: "fs_pack", bgl: bglPack },
    nv12YPack: { module: modNv12YPack, entry: "fs_nv12_y", bgl: bglPack },
    nv12UvPack: { module: modNv12UvPack, entry: "fs_nv12_uv", bgl: bglPack },
    colorSpaceConvert: { module: modColorSpaceConvert, entry: "fs_cs_convert", bgl: bglU1Tex1Samp },
    blend: { module: modBlend, entry: "fs_blend", bgl: bglBlend },
    alphaMix: { module: modAlphaMix, entry: "fs_alpha_mix", bgl: bglU1Tex3Samp },
    gaussianBlur: { module: modGaussianBlur, entry: "fs_blur", bgl: bglU1Tex1Samp },
    border: { module: modBorder, entry: "fs_border", bgl: bglU1Tex1Samp },
    shadowComp: { module: modShadowComp, entry: "fs_shadow_comp", bgl: bglU1Tex2Samp },
    dissolve: { module: modDissolve, entry: "fs_dissolve", bgl: bglU1Tex2Samp },
    rgbTransfer: { module: modRgbTransfer, entry: "fs_rgb_transfer", bgl: bglRgbTransfer },
    detailBlur: { module: modDetailBlur, entry: "fs_detail_blur", bgl: bglU1Tex1Samp },
    detail: { module: modDetail, entry: "fs_detail", bgl: bglU1Tex3Samp },
    mipDownsample: { module: modMipDownsample, entry: "fs_mip_downsample", bgl: bglMipDownsample },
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
          entryPoint: "vs_poly3d",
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
          entryPoint: "fs_poly3d",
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
  const resolveCorrection = createCorrectionTextures(device, destroyResource);

  // Double-buffered Sink B readback slots
  let packSurf: PackSurface | null = null;
  let nv12PackSurf: Nv12PackSurfaces | null = null;
  const readbackSlots: [ReadbackSlot, ReadbackSlot] = [
    { buf: null, byteLength: 0, bytesPerRow: 0, width: 0, height: 0, format: "rgba", mapPromise: null },
    { buf: null, byteLength: 0, bytesPerRow: 0, width: 0, height: 0, format: "rgba", mapPromise: null },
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
    packSurf = { tex, view: tex.createView(), width, height };
    return packSurf;
  }
  function ensureNv12PackSurfaces(width: number, height: number): Nv12PackSurfaces {
    if (nv12PackSurf && nv12PackSurf.width === width && nv12PackSurf.height === height) return nv12PackSurf;
    if (nv12PackSurf) {
      destroyResource(nv12PackSurf.yTex);
      destroyResource(nv12PackSurf.uvTex);
      nv12PackSurf = null;
    }
    const cw = Math.max(1, width >> 1);
    const ch = Math.max(1, height >> 1);
    const yTex = device.createTexture({
      size: [width, height, 1],
      format: "r8unorm",
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.COPY_SRC,
    });
    const uvTex = device.createTexture({
      size: [cw, ch, 1],
      format: "rg8unorm",
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.COPY_SRC,
    });
    nv12PackSurf = { yTex, yView: yTex.createView(), uvTex, uvView: uvTex.createView(), width, height };
    return nv12PackSurf;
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
      // Destroying the GPUBuffer synchronously aborts any in-flight `mapAsync` and prevents the
      // next readback on this slot from reusing a buffer still in `pending` or `mapped` state.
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
  function startReadbackSlot(slotIndex: 0 | 1, srcTex: GpuTexture, width: number, height: number): void {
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
    slot.format = "rgba";
    flushAllPendingClears();
    const enc = ensureEncoder();
    enc.copyTextureToBuffer(
      { texture: srcTex },
      { buffer: slot.buf, bytesPerRow, rowsPerImage: height },
      [width, height, 1],
    );
    flushEncoder();
    const p = slot.buf.mapAsync(GPU_MAP_MODE.READ, 0, byteLength);
    p.catch(() => {});
    slot.mapPromise = p;
    assertAlive("startReadbackSlot");
  }
  function startNv12ReadbackSlot(slotIndex: 0 | 1, width: number, height: number): void {
    const slot = readbackSlots[slotIndex];
    if (!slot) throw new Error("Invalid readback slot " + slotIndex);
    if (!nv12PackSurf || nv12PackSurf.width !== width || nv12PackSurf.height !== height) {
      throw new Error("NV12 pack surfaces not prepared for " + width + "x" + height);
    }
    if (slot.mapPromise !== null || (slot.buf !== null && slot.buf.mapState !== undefined && slot.buf.mapState !== "unmapped")) {
      detachAndDestroySlotBuffer(slot);
    }
    const cw = Math.max(1, width >> 1);
    const ch = Math.max(1, height >> 1);
    // Both Y (width * 1 byte/px) and UV (cw * 2 bytes/px = width bytes/row) share identical 256B-aligned stride.
    const bytesPerRow = Math.ceil(width / 256) * 256;
    const yByteLength = bytesPerRow * height;
    const byteLength = yByteLength + bytesPerRow * ch;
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
    slot.format = "nv12";
    flushAllPendingClears();
    const enc = ensureEncoder();
    enc.copyTextureToBuffer(
      { texture: nv12PackSurf.yTex },
      { buffer: slot.buf, offset: 0, bytesPerRow, rowsPerImage: height },
      [width, height, 1],
    );
    enc.copyTextureToBuffer(
      { texture: nv12PackSurf.uvTex },
      { buffer: slot.buf, offset: yByteLength, bytesPerRow, rowsPerImage: ch },
      [cw, ch, 1],
    );
    flushEncoder();
    const p = slot.buf.mapAsync(GPU_MAP_MODE.READ, 0, byteLength);
    p.catch(() => {});
    slot.mapPromise = p;
    assertAlive("startNv12ReadbackSlot");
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

  let packTightScratch: Uint8Array | null = null;
  const packI420Scratch: { i420?: Uint8Array } = {};
  async function readPackedSlotToVideoFrame(
    slotIndex: 0 | 1,
    timestamp: number,
    duration: number,
    convertToI420: boolean,
    signal?: AbortSignal,
  ): Promise<VideoFrame> {
    const slot = readbackSlots[slotIndex];
    if (!slot || !slot.buf || !slot.mapPromise) throw new Error("Readback slot " + slotIndex + " has no pending readback.");
    const p = slot.mapPromise;
    const width = slot.width;
    const height = slot.height;
    const bytesPerRow = slot.bytesPerRow;
    const slotFormat = slot.format;
    const ch = Math.max(1, height >> 1);
    const needed = slotFormat === "nv12" ? bytesPerRow * (height + ch) : bytesPerRow * height;
    try {
      await host.waitForFrame(p, signal);
    } catch (err) {
      detachAndDestroySlotBuffer(slot);
      throw err;
    }
    slot.mapPromise = null;
    assertAlive("readPackedSlotToVideoFrame");
    const mapped = new Uint8Array(slot.buf.getMappedRange(0, needed));
    try {
      if (slotFormat === "nv12") {
        const yByteLength = bytesPerRow * height;
        if (!convertToI420) {
          return new VideoFrame(mapped, {
            format: "NV12",
            codedWidth: width,
            codedHeight: height,
            layout: [
              { offset: 0, stride: bytesPerRow },
              { offset: yByteLength, stride: bytesPerRow },
            ],
            timestamp,
            duration,
            colorSpace: { primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: false },
          });
        }
        const cw = Math.max(1, width >> 1);
        const ySize = width * height;
        const uSize = cw * ch;
        const total = ySize + uSize * 2;
        if (!packI420Scratch.i420 || packI420Scratch.i420.byteLength !== total) {
          packI420Scratch.i420 = new Uint8Array(total);
        }
        const i420 = packI420Scratch.i420;
        for (let y = 0; y < height; y++) {
          i420.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + width), y * width);
        }
        for (let y = 0; y < ch; y++) {
          const uvRow = yByteLength + y * bytesPerRow;
          const dstRow = y * cw;
          for (let x = 0; x < cw; x++) {
            i420[ySize + dstRow + x] = mapped[uvRow + x * 2]!;
            i420[ySize + uSize + dstRow + x] = mapped[uvRow + x * 2 + 1]!;
          }
        }
        return new VideoFrame(i420, {
          format: "I420",
          codedWidth: width,
          codedHeight: height,
          timestamp,
          duration,
          colorSpace: { primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: false },
        });
      }
      const tightRow = width * 4;
      const tightTotal = tightRow * height;
      let src: Uint8Array;
      if (bytesPerRow === tightRow) {
        src = mapped.subarray(0, tightTotal);
      } else {
        if (!packTightScratch || packTightScratch.byteLength !== tightTotal) {
          packTightScratch = new Uint8Array(tightTotal);
        }
        for (let y = 0; y < height; y++) {
          packTightScratch.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + tightRow), y * tightRow);
        }
        src = packTightScratch;
      }
      return createVideoFrameFromRgbaBuffer(src, width, height, timestamp, duration, convertToI420, packI420Scratch);
    } finally {
      slot.buf.unmap();
    }
  }

  // Pooled offscreen GPUTexture surfaces with frame-generation retention
  // (Chromium viz::ResourcePool / Unreal FRenderTargetPool pattern):
  // - Surfaces used in the current frame (`lastUsedFrame === frameSerial`) are never evicted
  //   mid-frame, preventing Belady cyclic thrashing when a heavy frame's working set exceeds
  //   the steady-state soft cap.
  // - At `endFrame()`, surfaces unused for > 1 frame are pruned immediately so VRAM drops back
  //   as soon as the timeline leaves a heavy scene.
  const surfaceBuckets = new Map<string, CompositorSurface[]>();
  const surfaceLru: CompositorSurface[] = [];
  const surfaceLastUsed = new WeakMap<CompositorSurface, number>();
  let surfacePoolBytes = 0;
  const maxSurfacePoolBytes = 256 * 1024 * 1024;
  const maxSurfacePoolCount = 48;
  let frameSerial = 0;

  type DetachedTexEntry = {
    readonly key: string;
    readonly tex: GpuTexture;
    readonly view: GpuTextureView;
    lastUsedFrame: number;
  };
  const detachedTexBuckets = new Map<string, DetachedTexEntry[]>();
  const detachedTexLru: DetachedTexEntry[] = [];
  const pendingDetachedRecycle: DetachedTexEntry[] = [];
  const maxDetachedPoolCount = 16;

  function recycleDetachedEntry(entry: DetachedTexEntry): void {
    if (disposed || deviceLost) {
      try { entry.tex.destroy(); } catch {}
      return;
    }
    entry.lastUsedFrame = frameSerial;
    let bucket = detachedTexBuckets.get(entry.key);
    if (!bucket) {
      bucket = [];
      detachedTexBuckets.set(entry.key, bucket);
    }
    bucket.push(entry);
    detachedTexLru.push(entry);
    while (detachedTexLru.length > maxDetachedPoolCount) {
      const old = detachedTexLru.shift()!;
      const ob = detachedTexBuckets.get(old.key);
      if (ob) {
        const idx = ob.indexOf(old);
        if (idx >= 0) ob.splice(idx, 1);
      }
      try { old.tex.destroy(); } catch {}
    }
  }

  function drainPendingDetachedRecycle(): void {
    if (pendingDetachedRecycle.length === 0) return;
    const list = pendingDetachedRecycle.splice(0);
    for (const entry of list) recycleDetachedEntry(entry);
  }

  function removePooledSurfaceAt(lruIdx: number): void {
    const old = surfaceLru.splice(lruIdx, 1)[0]!;
    const oldMipSuffix = (old.mipLevelCount ?? 1) > 1 ? ":mip" : "";
    const oldKey = (old.format || OFFSCREEN_FORMAT) + ":" + old.width + "x" + old.height + oldMipSuffix;
    const ob = surfaceBuckets.get(oldKey);
    if (ob) {
      const idx = ob.indexOf(old);
      if (idx >= 0) ob.splice(idx, 1);
    }
    surfacePoolBytes -= old.bytes ?? 0;
    destroyResource(surfTex(old));
  }

  function evictStaleSurfaces(olderThanFrame: number, onlyWhileOverBudget: boolean): void {
    let i = 0;
    while (i < surfaceLru.length) {
      if (onlyWhileOverBudget && surfacePoolBytes <= maxSurfacePoolBytes && surfaceLru.length <= maxSurfacePoolCount) {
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
  }

  function endFrame(): void {
    // Prune surfaces not touched in either this frame or the previous frame immediately.
    const expiryCutoff = frameSerial - 1;
    if (expiryCutoff > 0) {
      evictStaleSurfaces(expiryCutoff, false);
      let j = 0;
      while (j < detachedTexLru.length) {
        const entry = detachedTexLru[j]!;
        if (entry.lastUsedFrame < expiryCutoff) {
          detachedTexLru.splice(j, 1);
          const ob = detachedTexBuckets.get(entry.key);
          if (ob) {
            const idx = ob.indexOf(entry);
            if (idx >= 0) ob.splice(idx, 1);
          }
          try { entry.tex.destroy(); } catch {}
        } else {
          j += 1;
        }
      }
    }
    // If still above steady-state budget, evict any surface not used in the just-completed frame.
    evictStaleSurfaces(frameSerial, true);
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
      surfacePoolBytes -= s.bytes ?? 0;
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
    if (surface.view) pendingClears.delete(surface.view);
    if (surface.renderView) pendingClears.delete(surface.renderView);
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
    surfacePoolBytes += surface.bytes ?? 0;
    if (surfacePoolBytes > maxSurfacePoolBytes || surfaceLru.length > maxSurfacePoolCount) {
      evictStaleSurfaces(frameSerial - 1, true);
      // Hard burst ceiling (2x soft budget) so multi-subframe motion-blur bursts with unique
      // per-subframe sizes cannot balloon mid-frame VRAM before `endFrame()` runs.
      const burstMaxBytes = maxSurfacePoolBytes * 2;
      const burstMaxCount = maxSurfacePoolCount * 2;
      while ((surfacePoolBytes > burstMaxBytes || surfaceLru.length > burstMaxCount) && surfaceLru.length > 0) {
        removePooledSurfaceAt(0);
      }
    }
  }

  function clearSurfacePool(): void {
    pendingClears.clear();
    for (const s of surfaceLru) destroyResource(surfTex(s));
    surfaceLru.length = 0;
    surfaceBuckets.clear();
    surfacePoolBytes = 0;
    for (const entry of detachedTexLru) destroyResource(entry.tex);
    detachedTexLru.length = 0;
    detachedTexBuckets.clear();
    for (const entry of pendingDetachedRecycle.splice(0)) destroyResource(entry.tex);
    if (uploadScratchCanvas) {
      uploadScratchCanvas.width = 0;
      uploadScratchCanvas.height = 0;
    }
    if (detachScratchCanvas) {
      detachScratchCanvas.width = 0;
      detachScratchCanvas.height = 0;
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

  function generateMipmaps(
    tex: GpuTexture,
    width: number,
    height: number,
    format: OffscreenSurfaceFormat,
    mipLevelCount: number,
    baseRenderView?: GpuTextureView,
  ): void {
    if (mipLevelCount <= 1 || !isAlive()) return;
    if (baseRenderView) flushPendingClear(baseRenderView);
    const enc = ensureEncoder();
    const pipe = getFullPipeline("mipDownsample", format);
    let prevView = baseRenderView ?? tex.createView({ baseMipLevel: 0, mipLevelCount: 1 });
    let mw = width;
    let mh = height;
    for (let level = 1; level < mipLevelCount; level++) {
      mw = Math.max(1, mw >> 1);
      mh = Math.max(1, mh >> 1);
      const dstView = tex.createView({ baseMipLevel: level, mipLevelCount: 1 });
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
    entry: { readonly tex: GpuTexture; readonly width: number; readonly height: number },
    source: VideoSourceLike,
    opts?: {
      readonly opaque?: boolean;
      readonly premultiplied?: boolean;
      readonly ctx2d?: OffscreenCanvasRenderingContext2D | null;
    },
  ): void {
    if (currentEncoder) flushEncoder();
    const opaque = opts?.opaque === true;
    const premultiplied = opts?.premultiplied === true;
    const src2d = opts?.ctx2d ?? null;
    if (useCpuCanvasUpload && src2d && src2d.canvas.width === entry.width && src2d.canvas.height === entry.height) {
      let imgData: ImageData;
      try {
        imgData = src2d.getImageData(0, 0, entry.width, entry.height);
      } catch (error) {
        if (error && typeof error === "object" && "name" in error && (error as { name: string }).name === "SecurityError") {
          throw new Error('Canvas visual was tainted by a cross-origin image; use context.input(name) or context.loadImage(id).', { cause: error });
        }
        throw error;
      }
      uploadRgbaToTexture(
        entry,
        { width: entry.width, height: entry.height, pixels: new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength) },
        { opaque, premultiplied },
      );
      return;
    }
    const imgSource = source as CanvasImageSource;
    const isImageBitmap = typeof ImageBitmap !== "undefined" && source instanceof ImageBitmap;
    const isVideoFrame = typeof VideoFrame !== "undefined" && source instanceof VideoFrame;
    // When `useCpuCanvasUpload` / `useCpuVideoUpload` is enabled (Windows D3D12 leak mitigation or
    // Linux software fallback), upload `ImageBitmap` / `VideoFrame` via a CPU-backed
    // (`willReadFrequently: true`) 2D staging canvas + `writeTexture` instead of
    // `copyExternalImageToTexture`. On macOS and Linux HW GPU, stay GPU zero-copy.
    if (brokenCopyExternalImage || (useCpuCanvasUpload && isImageBitmap) || (useCpuVideoUpload && isVideoFrame)) {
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
        entry,
        { width: w, height: h, pixels: new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength) },
        { opaque, premultiplied },
      );
      return;
    }
    try {
      device.queue.copyExternalImageToTexture(
        { source: imgSource, flipY: false },
        { texture: entry.tex, premultipliedAlpha: !opaque && !premultiplied },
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
    if (activePass && activePassView === target.view) {
      endActivePass();
    }
    pendingClears.set(target.view, [rgba[0], rgba[1], rgba[2], rgba[3]]);
  }

  function drawQuad(
    target: RenderTarget,
    targetRegion: PictureRect,
    targetW: number,
    targetH: number,
    srcView: GpuTextureView | null,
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
      : getBlit2dBindGroup(uBinding.buffer, srcView!);
    const pendingClear = consumePendingClear(target.view);
    if (pendingClear || !activePass || activePassView !== target.view) {
      endActivePass();
      const enc = ensureRawEncoder();
      activePass = enc.beginRenderPass({
        colorAttachments: [{
          view: target.view,
          ...(pendingClear
            ? { clearValue: { r: pendingClear[0], g: pendingClear[1], b: pendingClear[2], a: pendingClear[3] }, loadOp: "clear" as const }
            : { loadOp: "load" as const }),
          storeOp: "store",
        }],
      });
      activePassView = target.view;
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

  function runPackPass(
    dstView: GpuTextureView,
    dstFormat: GpuTextureFormat,
    dstW: number,
    dstH: number,
    srcView: GpuTextureView,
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
        { binding: 1, resource: srcView },
      ],
    });
    flushPendingClear(srcView);
    pendingClears.delete(dstView);
    const enc = ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: dstView, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    pass.setViewport(0, 0, dstW, dstH, 0, 1);
    pass.setPipeline(getFullPipeline("rgbaPack", dstFormat || OFFSCREEN_FORMAT));
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
  }

  function runNv12PackPasses(
    width: number,
    height: number,
    srcView: GpuTextureView,
    bgRgba: readonly [number, number, number, number],
    encodeSrgb: boolean,
  ): void {
    const surfaces = ensureNv12PackSurfaces(width, height);
    const cw = Math.max(1, width >> 1);
    const ch = Math.max(1, height >> 1);
    packU[0] = bgRgba[0];
    packU[1] = bgRgba[1];
    packU[2] = bgRgba[2];
    packU[3] = bgRgba[3];
    packU[4] = 0;
    packU[5] = encodeSrgb ? 1 : 0;
    packU[6] = 0;
    packU[7] = 0;
    const uBinding = writeUniformFloats(packU);
    const bg = device.createBindGroup({
      layout: bglPack,
      entries: [
        { binding: 0, resource: uBinding },
        { binding: 1, resource: srcView },
      ],
    });
    flushPendingClear(srcView);
    const enc = ensureEncoder();
    const yPass = enc.beginRenderPass({
      colorAttachments: [{ view: surfaces.yView, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    yPass.setViewport(0, 0, width, height, 0, 1);
    yPass.setPipeline(getFullPipeline("nv12YPack", "r8unorm"));
    yPass.setBindGroup(0, bg);
    yPass.draw(3);
    yPass.end();
    const uvPass = enc.beginRenderPass({
      colorAttachments: [{ view: surfaces.uvView, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    uvPass.setViewport(0, 0, cw, ch, 0, 1);
    uvPass.setPipeline(getFullPipeline("nv12UvPack", "rg8unorm"));
    uvPass.setBindGroup(0, bg);
    uvPass.draw(3);
    uvPass.end();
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
        { binding: 2, resource: surfView(srcSurf)! },
      ],
    });
    flushPendingClear(surfView(srcSurf));
    const enc = ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: out.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    pass.setViewport(0, 0, out.width, out.height, 0, 1);
    pass.setPipeline(getFullPipeline("colorSpaceConvert", outFmt));
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
    return out;
  }

  function runVideoNormPass(
    outSurf: { readonly view: GpuTextureView; readonly width: number; readonly height: number; readonly format?: OffscreenSurfaceFormat },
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
    if (!isExternal) flushPendingClear(srcRes as GpuTextureView);
    pendingClears.delete(outSurf.view);
    const enc = ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: outSurf.view, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    pass.setViewport(0, 0, outSurf.width, outSurf.height, 0, 1);
    pass.setPipeline(getFullPipeline(isExternal ? "videoNormExt" : "videoNorm2d", outSurf.format || OFFSCREEN_FORMAT));
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
    if (isExternal) flushEncoder();
  }

  function runGaussianBlurPass(
    outSurf: CompositorSurface,
    srcView: GpuTextureView,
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
        { binding: 2, resource: srcView },
      ],
    });
    flushPendingClear(srcView);
    pendingClears.delete(outSurf.view!);
    const enc = ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: outSurf.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    pass.setViewport(0, 0, outSurf.width, outSurf.height, 0, 1);
    pass.setPipeline(getFullPipeline("gaussianBlur", outSurf.format));
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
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
      packTightScratch = null;
      delete packI420Scratch.i420;
    }
    if (!readbackImageData) {
      readbackImageData = readbackCtx!.createImageData(w, h);
    }
    return readbackCanvas;
  }

  async function presentTextureViaReadback(
    tex: GpuTexture,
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
    enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow, rowsPerImage: h }, [w, h, 1]);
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

  function presentExternalSource(source: CanvasImageSource | VideoFrame | DetachedGpuVideoFrame, outputDensity = 1): boolean {
    assertAlive("presentExternalSource-enter");
    if (!source) return false;
    const detached = isDetachedGpuVideoFrame(source);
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
    const srcW = detached ? source.width : (s.displayWidth || s.codedWidth || s.videoWidth || s.naturalWidth || s.width || 0);
    const srcH = detached ? source.height : (s.displayHeight || s.codedHeight || s.videoHeight || s.naturalHeight || s.height || 0);
    if (srcW <= 0 || srcH <= 0) return false;
    const state = host.getState();
    const canvasW = state.canvas.width;
    const canvasH = state.canvas.height;
    const requestedDensity = (typeof outputDensity === "number" && Number.isFinite(outputDensity) && outputDensity > 0)
      ? Math.max(0.05, Math.min(4, outputDensity)) : 1;
    const pixelW = Math.abs(requestedDensity - 1) < 1e-6 ? canvasW : Math.max(2, Math.floor(canvasW * requestedDensity / 2) * 2);
    const pixelH = Math.abs(requestedDensity - 1) < 1e-6 ? canvasH : Math.max(2, Math.floor(canvasH * requestedDensity / 2) * 2);
    if (brokenCanvasSwapchain) {
      if (detached) return false;
      ensureReadbackCanvas(pixelW, pixelH);
      readbackCtx!.globalCompositeOperation = "copy";
      readbackCtx!.drawImage(source as CanvasImageSource, 0, 0, pixelW, pixelH);
      return true;
    }
    if (canvas.width !== pixelW) canvas.width = pixelW;
    if (canvas.height !== pixelH) canvas.height = pixelH;
    const screenTex = ctx!.getCurrentTexture();
    const screenTarget: RenderTarget = { tex: screenTex, view: screenTex.createView(), format: presentationFormat, isScreen: true };
    const canvasRegion: PictureRect = { x: 0, y: 0, width: canvasW, height: canvasH };
    clearTarget(screenTarget, [0, 0, 0, 0]);
    if (detached) {
      drawQuad(screenTarget, canvasRegion, pixelW, pixelH, source.view, canvasRegion, mat4Identity(), 1, null, 0, "none");
      flushEncoder();
    } else {
      const canImportExt = !useCpuVideoUpload
        && typeof VideoFrame === "function"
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
    }
    assertAlive("presentExternalSource-commit");
    return true;
  }

  const detachNormU = new Float32Array(36);
  let detachUniformBuf: GpuBuffer | null = null;
  let detachScratchCanvas: OffscreenCanvas | null = null;
  let detachScratchCtx: OffscreenCanvasRenderingContext2D | null = null;

  function detachVideoFrame(frame: VideoFrame): DetachedGpuVideoFrame | null {
    if (!isAlive()) return null;
    const w = Math.min(maxTexSize, frame.visibleRect?.width || frame.codedWidth || frame.displayWidth || 0);
    const h = Math.min(maxTexSize, frame.visibleRect?.height || frame.codedHeight || frame.displayHeight || 0);
    if (w <= 0 || h <= 0) return null;

    const opaque = isOpaqueVideoSource(frame);
    const rawFmt = typeof frame.format === "string" ? frame.format : "";
    const transfer: string | null = frame.colorSpace?.transfer ?? null;
    // `NV12` is 8-bit 4:2:0 (12 bits per pixel, NOT 12-bit per channel); match only true 10/12-bit formats.
    const highPrecision = /(?:P10|P12|P010|P012|P210|P410)/i.test(rawFmt)
      || transfer === "pq"
      || transfer === "hlg";
    const fmt: OffscreenSurfaceFormat = highPrecision ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const bpp = fmt === FLOAT16_FORMAT ? 8 : 4;
    const detachKey = fmt + ":" + w + "x" + h;
    let pooledEntry: DetachedTexEntry | undefined;
    const detachBucket = detachedTexBuckets.get(detachKey);
    if (detachBucket && detachBucket.length > 0) {
      pooledEntry = detachBucket.pop()!;
      const idx = detachedTexLru.indexOf(pooledEntry);
      if (idx >= 0) detachedTexLru.splice(idx, 1);
    }
    const tex = pooledEntry
      ? pooledEntry.tex
      : device.createTexture({
          size: [w, h, 1],
          format: fmt,
          usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST,
        });
    const view = pooledEntry ? pooledEntry.view : tex.createView();
    try {
      // `detachVideoFrame` runs asynchronously from `VideoDecoder.output()` callbacks (including
      // during `startCapturePrefetch` while `renderFrame` is mid-frame across `await` points).
      // Use a self-contained command encoder and dedicated uniform buffer so it NEVER touches,
      // flushes, or destroys resources belonging to the compositor's active `currentEncoder`.
      if (!useCpuVideoUpload && opaque) {
        if (!detachUniformBuf) {
          detachUniformBuf = device.createBuffer({
            size: 144,
            usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
          });
        }
        detachNormU.fill(0);
        detachNormU[0] = 1; detachNormU[5] = 1; detachNormU[10] = 1;
        detachNormU[16] = 1; detachNormU[21] = 1; detachNormU[26] = 1;
        detachNormU[31] = 1; // forceOpaque
        detachNormU[32] = needsUndoBt709Apple(frame) ? 1 : 0;
        device.queue.writeBuffer(detachUniformBuf, 0, detachNormU);
        const ext = device.importExternalTexture({ source: frame });
        const bg = device.createBindGroup({
          layout: bglU1ExtSamp,
          entries: [
            { binding: 0, resource: { buffer: detachUniformBuf, offset: 0, size: 144 } },
            { binding: 1, resource: linearSampler },
            { binding: 2, resource: ext },
          ],
        });
        const enc = device.createCommandEncoder();
        const pass = enc.beginRenderPass({
          colorAttachments: [{ view, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
        });
        pass.setViewport(0, 0, w, h, 0, 1);
        pass.setPipeline(getFullPipeline("videoNormExt", fmt));
        pass.setBindGroup(0, bg);
        pass.draw(3);
        pass.end();
        device.queue.submit([enc.finish()]);
      } else if (!useCpuVideoUpload) {
        device.queue.copyExternalImageToTexture(
          { source: frame as unknown as CanvasImageSource, flipY: false },
          { texture: tex, premultipliedAlpha: !opaque },
          [w, h],
        );
      } else {
        if (!detachScratchCanvas) {
          detachScratchCanvas = new OffscreenCanvas(w, h);
          detachScratchCtx = detachScratchCanvas.getContext("2d", { willReadFrequently: true });
        }
        if (detachScratchCanvas.width !== w) detachScratchCanvas.width = w;
        if (detachScratchCanvas.height !== h) detachScratchCanvas.height = h;
        detachScratchCtx!.globalCompositeOperation = "copy";
        detachScratchCtx!.drawImage(frame as unknown as CanvasImageSource, 0, 0, w, h);
        const imgData = detachScratchCtx!.getImageData(0, 0, w, h);
        uploadRgbaToTexture(
          { tex },
          { width: w, height: h, pixels: new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength) },
          { opaque, premultiplied: false },
        );
      }
    } catch {
      destroyResource(tex);
      return null;
    }

    const cs = frame.colorSpace;
    const colorSpace: VideoColorSpaceInit | undefined = cs
      ? {
          ...(cs.primaries != null ? { primaries: cs.primaries } : {}),
          ...(cs.transfer != null ? { transfer: cs.transfer } : {}),
          ...(cs.matrix != null ? { matrix: cs.matrix } : {}),
          ...(cs.fullRange != null ? { fullRange: cs.fullRange } : {}),
        }
      : undefined;

    let refCount = 1;
    const recycleEntry: DetachedTexEntry = { key: detachKey, tex, view, lastUsedFrame: frameSerial };
    const detached: DetachedGpuVideoFrame = {
      kind: "gpu-texture",
      texture: tex,
      view,
      format: fmt,
      width: w,
      height: h,
      timestamp: frame.timestamp,
      byteSize: w * h * bpp,
      opaque,
      colorSpace,
      retain(): DetachedGpuVideoFrame {
        if (refCount <= 0) {
          throw new Error("Cannot retain closed DetachedGpuVideoFrame.");
        }
        refCount += 1;
        return detached;
      },
      close(): void {
        if (refCount <= 0) return;
        refCount -= 1;
        if (refCount === 0) {
          if (disposed || deviceLost) {
            destroyResource(tex);
          } else if (currentEncoder !== null) {
            pendingDetachedRecycle.push(recycleEntry);
          } else {
            recycleDetachedEntry(recycleEntry);
          }
        }
      },
    };
    return detached;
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

  const gpuCtx: GpuContext = {
    canvas,
    device,
    ctx,
    presentationFormat,
    platformPolicies,
    brokenCanvasSwapchain,
    brokenCopyExternalImage,
    maxTexSize,
    maxCubeSize,
    currentFrameProvisional: false,
    linearSampler,
    mipSampler,
    bglPoly3d,
    bglU1Tex1Samp,
    bglU1Tex2Samp,
    bglU1Tex3Samp,
    bglBlend,
    bglRgbTransfer,
    customGroup1Bgl,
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
    packLutRgba16f,
    destroyResource,
    writeUniformBytes,
    writeUniformFloats,
    writeVertexFloats,
    endActivePass,
    ensureRawEncoder,
    ensureEncoder,
    flushEncoder,
    hasCurrentEncoder: () => currentEncoder !== null,
    discardPendingEncoder,
    createPipeAsync,
    getFullPipeline,
    getPoly3dPipeline,
    ensurePackSurface,
    startReadbackSlot,
    startNv12ReadbackSlot,
    readPackedSlot,
    readPackedSlotToVideoFrame,
    discardPackedSlot,
    beginFrame,
    endFrame,
    acquireSurface,
    releaseSurface,
    clearSurfacePool,
    createUploadTexture,
    generateMipmaps,
    uploadTexture,
    detachVideoFrame,
    clearTarget,
    consumePendingClear,
    flushPendingClear,
    flushAllPendingClears,
    drawQuad,
    runPackPass,
    runNv12PackPasses,
    runColorSpaceConvertPass,
    runVideoNormPass,
    runGaussianBlurPass,
    presentExternalSource,
    presentTextureViaReadback,
    getOutputCanvas,
    isCpuReadbackOutput,
    waitSubmittedWorkDone,
    getGpuInfo(): GpuInfo {
      return {
        backend: "webgpu",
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
      if (readbackBuffer) { try { readbackBuffer.destroy(); } catch {} readbackBuffer = null; readbackBufferSize = 0; }
      readbackImageData = null;
      packTightScratch = null;
      delete packI420Scratch.i420;
      if (externalUploadTex) { try { externalUploadTex.tex.destroy(); } catch {} externalUploadTex = null; }
      for (const s of surfaceLru) { try { surfTex(s)?.destroy(); } catch {} }
      for (const entry of detachedTexLru) { try { entry.tex.destroy(); } catch {} }
      detachedTexLru.length = 0;
      detachedTexBuckets.clear();
      for (const entry of pendingDetachedRecycle.splice(0)) { try { entry.tex.destroy(); } catch {} }
      for (const res of pendingDestroy.splice(0)) { try { res.destroy(); } catch {} }
      if (packSurf) { try { packSurf.tex.destroy(); } catch {} packSurf = null; }
      if (nv12PackSurf) {
        try { nv12PackSurf.yTex.destroy(); } catch {}
        try { nv12PackSurf.uvTex.destroy(); } catch {}
        nv12PackSurf = null;
      }
      for (const slot of readbackSlots) {
        slot.mapPromise = null;
        if (slot.buf) { try { slot.buf.destroy(); } catch {} slot.buf = null; }
        slot.byteLength = 0;
      }
      for (const ch of uniformChunks) { try { ch.gpuBuf.destroy(); } catch {} }
      uniformChunks.length = 0;
      if (detachUniformBuf) { try { detachUniformBuf.destroy(); } catch {} detachUniformBuf = null; }
      for (const ch of vertexChunks) { try { ch.gpuBuf.destroy(); } catch {} }
      vertexChunks.length = 0;
      poly3dPipeCache.clear();
      try { emptyLutTex.destroy(); } catch {}
      try { empty2dTex.destroy(); } catch {}
      resolveCorrection.dispose();
      surfaceLru.length = 0;
      surfaceBuckets.clear();
      fullPipeCache.clear();
      blitPipeCache.clear();
      readbackCanvas = null;
      readbackCtx = null;
      uploadScratchCanvas = null;
      uploadScratchCtx = null;
      detachScratchCanvas = null;
      detachScratchCtx = null;
      try { ctx?.unconfigure(); } catch {}
      try { device.destroy(); } catch {}
    },
  };

  return gpuCtx;
}
