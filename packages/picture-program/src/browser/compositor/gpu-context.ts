import { createFatalGpuRenderError } from "../../wgsl-params.js";
import type { PictureSamplerSpec } from "../../gpu-compositor.js";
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
  wgslImageNorm16Source,
  wgslMipDownsampleSource,
  wgslPackBufferComputeSource,
  wgslPoly3dDepthSource,
  wgslPoly3dSource,
  wgslRgbTransferSource,
  wgslRgbaPackSource,
  wgslShadowCompositeSource,
  wgslVideoNorm2dSource,
  wgslVideoNormExternalSource,
  wgslVideoNormYuvSource,
} from "../../webgpu-shaders.js";
import { createCorrectionTextures, type CorrectionTextureResolver } from "../rgb-correction.js";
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
  type GpuComputePipeline,
  type GpuComputePipelineDescriptor,
  type GpuDestroyable,
  type GpuDevice,
  type GpuError,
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
  type CompositorHostDeps,
  type CompositorRenderStats,
  type CompositorSurface,
  type DecodedImage16,
  type GpuInfo,
  type OffscreenSurfaceFormat,
  type PlanarYuvFrame,
  type RenderTarget,
  type UploadTextureEntry,
  type VideoSourceLike,
} from "./types.js";
import { computeRootOutputDimensions } from "./frame-overrides.js";

/** WebGPU device, ring buffers, pipeline caches, surface pool, and core GPU pass helpers. */

/**
 * Single authoritative per-worker GPU texture cache ceiling enforced across all 7 texture pools
 * (`surfacePool`, `imageTextures`, normalized `videoFrameCache`, `canvasTextures`, `spriteAtlasCache`,
 * `pathMaskTextures`/`pathMaskFinalTextures`, and `opticalFlowCache`) via one shared `GpuTextureLedger`.
 */
export const GPU_CACHE_BUDGET_1080P_BYTES = 256 * 1024 * 1024;
export const GPU_CACHE_BUDGET_4K_BYTES = 384 * 1024 * 1024;
export const GPU_CACHE_BUDGET_4K_LINEAR_BYTES = 512 * 1024 * 1024;
const GPU_CACHE_4K_PIXEL_THRESHOLD = 2560 * 1440;

export type TextureLedgerHandle = {
  touch(retainFrames?: number): void;
  isRetained(): boolean;
  resize(bytes: number): void;
  setPinned(pinned: boolean): void;
  remove(): void;
};

export type GpuTextureLedger = {
  readonly totalBytes: number;
  readonly budgetBytes: number;
  nextAccessSeq(): number;
  register(input: {
    readonly bytes: number;
    readonly pinned?: boolean;
    readonly evict: () => void;
  }): TextureLedgerHandle;
  /** Pin an entry until `endFrame()` completes so mid-frame Burst Pass 2 cannot evict live textures. */
  pinForFrame(handle: TextureLedgerHandle | null | undefined): void;
  enforceBudget(keepHandle?: TextureLedgerHandle, endOfFrame?: boolean): void;
};

export type FullPipelineName =
  | "videoNorm2d"
  | "videoNormExt"
  | "videoNormYuv"
  | "imageNorm16"
  | "rgbaPack"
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
  packedBytes: number;
  mapPromise: Promise<void> | null;
  ledger: TextureLedgerHandle | null;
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
  const s = source as { readonly format?: string };
  if (typeof s.format === "string") return !s.format.includes("A");
  return false;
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

/** Single authoritative GPU texture byte-size estimator (replaces scattered hand-computed mip formulas). */
export function estimateTextureBytes(
  width: number,
  height: number,
  format: GpuTextureFormat,
  mipLevelCount = 1,
  depthOrArrayLayers = 1,
): number {
  let bpp: number;
  switch (format) {
    case "r8unorm":
    case "r8uint":
      bpp = 1;
      break;
    case "r16uint":
    case "r16float":
    case "rg8unorm":
    case "rg8uint":
      bpp = 2;
      break;
    case "rgba16float":
    case "rgba16uint":
    case "rg32float":
      bpp = 8;
      break;
    case "rgba32float":
      bpp = 16;
      break;
    default:
      bpp = 4;
      break;
  }
  const base = Math.max(1, width | 0) * Math.max(1, height | 0) * Math.max(1, depthOrArrayLayers | 0) * bpp;
  return mipLevelCount > 1 ? Math.ceil((base * 4) / 3) : base;
}

export type TrackedGpuTexture = {
  readonly tex: GpuTexture;
  readonly view: GpuTextureView;
  readonly renderView: GpuTextureView | null;
  readonly width: number;
  readonly height: number;
  readonly format: GpuTextureFormat;
  readonly mipLevelCount: number;
  readonly bytes: number;
  readonly ledger: TextureLedgerHandle;
  destroy(immediate?: boolean): void;
};

export type TrackedGpuBuffer = {
  readonly buf: GpuBuffer;
  readonly bytes: number;
  readonly ledger: TextureLedgerHandle;
  destroy(immediate?: boolean): void;
};

export function surfTarget(s: CompositorSurface): RenderTarget {
  return {
    tex: surfTex(s),
    view: s.renderView ?? surfView(s)!,
    format: s.format || OFFSCREEN_FORMAT,
    isScreen: false,
  };
}

export type GpuContext = {
  readonly canvas: OffscreenCanvas;
  readonly device: GpuDevice;
  readonly ctx: GpuCanvasContext | null;
  readonly presentationFormat: GpuTextureFormat;
  readonly brokenCanvasSwapchain: boolean;
  readonly brokenCopyExternalImage: boolean;
  readonly maxTexSize: number;
  readonly maxCubeSize: number;
  currentFrameProvisional: boolean;
  readonly linearSampler: GpuSampler;
  readonly mipSampler: GpuSampler;
  getSampler(spec: PictureSamplerSpec): GpuSampler;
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
  readonly poly3dDepthU: Float32Array;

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
  reportGpuError(message: string): void;
  consumeGpuError(stage: string): void;
  runValidatedGpuWork(label: string, fn: () => void): Promise<void>;
  packLutRgba16f(rgb: Float32Array): Uint16Array;
  destroyResource(res: GpuDestroyable | null | undefined): void;
  writeUniformBytes(bytes: Uint8Array): GpuBufferBinding;
  writeUniformFloats(f32: Float32Array): GpuBufferBinding;
  writeVertexFloats(f32: Float32Array): { readonly buffer: GpuBuffer; readonly offset: number };
  endActivePass(): void;
  ensureRawEncoder(): GpuCommandEncoder;
  ensureEncoder(): GpuCommandEncoder;
  flushEncoder(): void;
  discardPendingEncoder(): void;
  createPipeAsync(desc: GpuRenderPipelineDescriptor): Promise<GpuRenderPipeline>;
  createComputePipeAsync(desc: GpuComputePipelineDescriptor): Promise<GpuComputePipeline>;
  getFullPipeline(name: FullPipelineName, format?: GpuTextureFormat): GpuRenderPipeline;
  getPoly3dPipeline(targetFmt?: GpuTextureFormat, blendMode?: BlitBlendMode): GpuRenderPipeline;
  getPoly3dDepthPipeline(): GpuRenderPipeline;
  startPackedReadback(
    slotIndex: 0 | 1,
    srcView: GpuTextureView,
    width: number,
    height: number,
    bgRgba: readonly [number, number, number, number],
    alphaMode: number,
    encodeSrgb: boolean,
    displayTransform: number,
    bitDepth: 8 | 16,
    ditherStep: number,
  ): void;
  readPackedSlot(slotIndex: 0 | 1, dst: Uint8Array, signal?: AbortSignal): Promise<number>;
  discardPackedSlot(slotIndex: 0 | 1): void;
  beginFrame(): void;
  endFrame(): void;
  readonly textureLedger: GpuTextureLedger;
  allocTrackedTexture(input: {
    readonly width: number;
    readonly height: number;
    readonly format: GpuTextureFormat;
    readonly usage: number;
    readonly mipLevelCount?: number;
    readonly dimension?: "2d" | "3d";
    readonly depthOrArrayLayers?: number;
    readonly pinned?: boolean;
    readonly evict: () => void;
  }): TrackedGpuTexture;
  allocTrackedBuffer(input: {
    readonly size: number;
    readonly usage: number;
    readonly pinned?: boolean;
    readonly evict: () => void;
  }): TrackedGpuBuffer;
  acquireSurface(
    width: number,
    height: number,
    region: PictureRect,
    format?: OffscreenSurfaceFormat,
    mipmapped?: boolean,
    storage?: boolean,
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
    },
  ): void;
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
    nearest?: boolean,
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
    displayTransform?: number,
    ditherStep?: number,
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
  runVideoNormYuvPass(
    outSurf: { readonly view: GpuTextureView; readonly width: number; readonly height: number; readonly format?: OffscreenSurfaceFormat },
    yuv: PlanarYuvFrame,
    rotDeg: number,
    colorMatrix: "bt601" | "bt709" | "bt2020nc",
    fullRange: boolean,
    cst: PictureCstPlan | null,
    forceOpaque: boolean,
    outputLinear?: boolean,
    packedAlphaMode?: 0 | 1 | 2,
    halfPixelV?: number,
  ): void;
  runImageNorm16Pass(
    outSurf: { readonly view: GpuTextureView; readonly width: number; readonly height: number; readonly format?: OffscreenSurfaceFormat },
    image16: DecodedImage16,
    cst: PictureCstPlan | null,
    forceOpaque: boolean,
    outputLinear?: boolean,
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
  presentExternalSource(source: CanvasImageSource | VideoFrame, outputDensity?: number): boolean;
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

  function reportGpuError(message: string): void {
    if (pendingGpuError === null) pendingGpuError = message;
  }

  function consumeGpuError(stage: string): void {
    if (pendingGpuError !== null) {
      const message = pendingGpuError;
      pendingGpuError = null;
      throw createFatalGpuRenderError(`WebGPU uncaptured error (${stage}): ${message}`);
    }
  }

  async function runValidatedGpuWork(label: string, fn: () => void): Promise<void> {
    assertAlive(label);
    const hasScopes = typeof device.pushErrorScope === "function" && typeof device.popErrorScope === "function";
    if (!hasScopes) {
      fn();
      consumeGpuError(label);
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
    consumeGpuError(label);
  }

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
      ensureRawEncoder();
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

  // Compile built-in WGSL shader modules once
  const modBlit2d = device.createShaderModule({ label: "blit2d", code: wgslBlit2dSource });
  const modPoly3d = device.createShaderModule({ label: "poly3d", code: wgslPoly3dSource });
  const modPoly3dDepth = device.createShaderModule({ label: "poly3dDepth", code: wgslPoly3dDepthSource });
  const modBlitExt = device.createShaderModule({ label: "blitExt", code: wgslBlitExternalSource });
  const modVideoNorm2d = device.createShaderModule({ label: "videoNorm2d", code: wgslVideoNorm2dSource });
  const modVideoNormExt = device.createShaderModule({ label: "videoNormExt", code: wgslVideoNormExternalSource });
  const modVideoNormYuv = device.createShaderModule({ label: "videoNormYuv", code: wgslVideoNormYuvSource });
  const modImageNorm16 = device.createShaderModule({ label: "imageNorm16", code: wgslImageNorm16Source });
  const modRgbaPack = device.createShaderModule({ label: "rgbaPack", code: wgslRgbaPackSource });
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
  const bglVideoNormYuv = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "uint", viewDimension: "2d" } },
      { binding: 2, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "uint", viewDimension: "2d" } },
      { binding: 3, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "uint", viewDimension: "2d" } },
    ],
  });
  const bglImageNorm16 = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "uint", viewDimension: "2d" } },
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
  const bglPackBuffer = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPU_SHADER_STAGE.COMPUTE, texture: { sampleType: "unfilterable-float", viewDimension: "2d" } },
      { binding: 2, visibility: GPU_SHADER_STAGE.COMPUTE, buffer: { type: "storage" } },
    ],
  });
  const packBufferModule = device.createShaderModule({ label: "cs_pack_buffer", code: wgslPackBufferComputeSource });
  const packBufferPipe = device.createComputePipeline({
    label: "cs_pack_buffer",
    layout: device.createPipelineLayout({ bindGroupLayouts: [bglPackBuffer] }),
    compute: { module: packBufferModule, entryPoint: "cs_pack_buffer" },
  });
  const packBufferUniformBuf = new ArrayBuffer(48);
  const packBufferF32 = new Float32Array(packBufferUniformBuf);
  const packBufferU32 = new Uint32Array(packBufferUniformBuf);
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
    entries: [{ binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT | GPU_SHADER_STAGE.COMPUTE, buffer: { type: "uniform" } }],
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

  const createComputePipeAsync = typeof device.createComputePipelineAsync === "function"
    ? (desc: GpuComputePipelineDescriptor): Promise<GpuComputePipeline> => device.createComputePipelineAsync!(desc)
    : (desc: GpuComputePipelineDescriptor): Promise<GpuComputePipeline> => Promise.resolve(device.createComputePipeline(desc));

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
    videoNormYuv: { module: modVideoNormYuv, entry: "fs_video_norm_yuv", bgl: bglVideoNormYuv },
    imageNorm16: { module: modImageNorm16, entry: "fs_image_norm16", bgl: bglImageNorm16 },
    rgbaPack: { module: modRgbaPack, entry: "fs_pack", bgl: bglPack },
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
  const poly3dDepthU = new Float32Array(28);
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
        fragment: {
          module: modPoly3dDepth,
          entryPoint: "fs_poly3d_depth",
          targets: [{ format: FLOAT16_FORMAT }],
        },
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

  const nearestSampler = device.createSampler({
    magFilter: "nearest",
    minFilter: "nearest",
    mipmapFilter: "nearest",
    addressModeU: "clamp-to-edge",
    addressModeV: "clamp-to-edge",
    addressModeW: "clamp-to-edge",
  });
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
  const videoNormU = new Float32Array(36);
  const videoNormYuvU = new Float32Array(48);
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
  const customBuiltinsU = new Float32Array(20);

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

  const emptyU16Tex = device.createTexture({
    size: [1, 1, 1],
    format: "r16uint",
    usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST,
  });
  device.queue.writeTexture({ texture: emptyU16Tex }, new Uint16Array([0]), { bytesPerRow: 2, rowsPerImage: 1 }, [1, 1, 1]);
  const emptyU16View = emptyU16Tex.createView();

  // Unified single-worker GPU resource ledger covering all textures, buffers, LUTs,
  // correction curves, YUV scratch planes, readback buffers, feedback buffers, and optical flow.
  type LedgerEntry = {
    bytes: number;
    pinned: boolean;
    lastAccessSeq: number;
    lastUsedFrame: number;
    removed: boolean;
    readonly evict: () => void;
  };
  const ledgerEntries = new Set<LedgerEntry>();
  const framePinnedEntries = new Set<LedgerEntry>();
  const ledgerHandleToEntry = new WeakMap<TextureLedgerHandle, LedgerEntry>();
  let ledgerTotalBytes = 0;
  let ledgerAccessSeq = 0;
  let ledgerEvicting = false;
  let frameSerial = 0;
  let inFrame = false;

  function activeFrameSerial(): number {
    // Textures registered/touched between frames (e.g. during `prepareFrameForCapture` before
    // `beginFrame()`) belong to the upcoming frame `frameSerial + 1` so they are never evicted
    // as "stale prior-frame" entries during the very frame they were prepared for.
    return inFrame ? frameSerial : frameSerial + 1;
  }

  function currentLedgerBudgetBytes(): number {
    const st = host.getState();
    const is4k = st.canvas.width * st.canvas.height > GPU_CACHE_4K_PIXEL_THRESHOLD;
    const isLinear = st.document.compositor.workingSpace?.colorSpace === "linear-srgb";
    if (is4k) return isLinear ? GPU_CACHE_BUDGET_4K_LINEAR_BYTES : GPU_CACHE_BUDGET_4K_BYTES;
    return isLinear ? GPU_CACHE_BUDGET_4K_BYTES : GPU_CACHE_BUDGET_1080P_BYTES;
  }

  function removeLedgerEntry(entry: LedgerEntry): void {
    if (entry.removed) return;
    entry.removed = true;
    ledgerEntries.delete(entry);
    framePinnedEntries.delete(entry);
    ledgerTotalBytes = Math.max(0, ledgerTotalBytes - entry.bytes);
  }

  const textureLedger: GpuTextureLedger = {
    get totalBytes(): number {
      return ledgerTotalBytes;
    },
    get budgetBytes(): number {
      return currentLedgerBudgetBytes();
    },
    nextAccessSeq(): number {
      return ++ledgerAccessSeq;
    },
    register(input): TextureLedgerHandle {
      const entry: LedgerEntry = {
        bytes: Math.max(0, input.bytes | 0),
        pinned: Boolean(input.pinned),
        lastAccessSeq: ++ledgerAccessSeq,
        lastUsedFrame: activeFrameSerial(),
        removed: false,
        evict: input.evict,
      };
      ledgerEntries.add(entry);
      ledgerTotalBytes += entry.bytes;
      const handle: TextureLedgerHandle = {
        touch(retainFrames = 0): void {
          if (entry.removed) return;
          entry.lastAccessSeq = ++ledgerAccessSeq;
          entry.lastUsedFrame = Math.max(
            entry.lastUsedFrame,
            activeFrameSerial() + Math.max(0, retainFrames | 0),
          );
        },
        isRetained(): boolean {
          return !entry.removed && entry.lastUsedFrame >= activeFrameSerial();
        },
        resize(bytes: number): void {
          if (entry.removed) return;
          const next = Math.max(0, bytes | 0);
          ledgerTotalBytes = Math.max(0, ledgerTotalBytes - entry.bytes + next);
          entry.bytes = next;
          entry.lastAccessSeq = ++ledgerAccessSeq;
          entry.lastUsedFrame = activeFrameSerial();
        },
        setPinned(pinned: boolean): void {
          if (entry.removed) return;
          entry.pinned = pinned;
        },
        remove(): void {
          removeLedgerEntry(entry);
        },
      };
      ledgerHandleToEntry.set(handle, entry);
      return handle;
    },
    pinForFrame(handle: TextureLedgerHandle | null | undefined): void {
      if (!handle) return;
      const entry = ledgerHandleToEntry.get(handle);
      if (!entry || entry.removed) return;
      framePinnedEntries.add(entry);
    },
    enforceBudget(keepHandle?: TextureLedgerHandle, endOfFrame = false): void {
      if (ledgerEvicting) return;
      const budget = currentLedgerBudgetBytes();
      if (ledgerTotalBytes <= budget) return;
      const keepEntry = keepHandle ? ledgerHandleToEntry.get(keepHandle) : undefined;
      const protectedFloor = endOfFrame ? frameSerial : Math.max(0, activeFrameSerial() - 1);
      ledgerEvicting = true;
      try {
        while (ledgerTotalBytes > budget) {
          let victim: LedgerEntry | undefined;
          let victimSeq = Infinity;
          for (const e of ledgerEntries) {
            if (e === keepEntry || e.pinned || framePinnedEntries.has(e) || e.lastUsedFrame >= protectedFloor) continue;
            if (e.lastAccessSeq < victimSeq) {
              victimSeq = e.lastAccessSeq;
              victim = e;
            }
          }
          if (!victim) break;
          removeLedgerEntry(victim);
          try { victim.evict(); } catch {}
        }
        const burstCeiling = budget * 2;
        while (ledgerTotalBytes > burstCeiling) {
          let victim: LedgerEntry | undefined;
          let victimSeq = Infinity;
          for (const e of ledgerEntries) {
            if (e === keepEntry || e.pinned || framePinnedEntries.has(e)) continue;
            if (e.lastAccessSeq < victimSeq) {
              victimSeq = e.lastAccessSeq;
              victim = e;
            }
          }
          if (!victim) break;
          removeLedgerEntry(victim);
          try { victim.evict(); } catch {}
        }
      } finally {
        ledgerEvicting = false;
      }
    },
  };

  function allocTrackedTexture(input: {
    readonly width: number;
    readonly height: number;
    readonly format: GpuTextureFormat;
    readonly usage: number;
    readonly mipLevelCount?: number;
    readonly dimension?: "2d" | "3d";
    readonly depthOrArrayLayers?: number;
    readonly pinned?: boolean;
    readonly evict: () => void;
  }): TrackedGpuTexture {
    const w = Math.max(1, Math.min(maxTexSize, input.width | 0));
    const h = Math.max(1, Math.min(maxTexSize, input.height | 0));
    const depth = Math.max(1, (input.depthOrArrayLayers ?? 1) | 0);
    const mips = input.mipLevelCount !== undefined
      ? Math.max(1, Math.min(input.mipLevelCount | 0, computeMipLevelCount(w, h)))
      : 1;
    const tex = device.createTexture({
      size: [w, h, depth],
      ...(input.dimension !== undefined ? { dimension: input.dimension } : {}),
      format: input.format,
      ...(mips > 1 ? { mipLevelCount: mips } : {}),
      usage: input.usage,
    });
    const view = input.dimension === "3d" ? tex.createView({ dimension: "3d" }) : tex.createView();
    const renderView = mips > 1 ? tex.createView({ baseMipLevel: 0, mipLevelCount: 1 }) : null;
    const bytes = estimateTextureBytes(w, h, input.format, mips, depth);
    const ledger = textureLedger.register({
      bytes,
      ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
      evict: input.evict,
    });
    textureLedger.enforceBudget(ledger);
    let freed = false;
    return {
      tex,
      view,
      renderView,
      width: w,
      height: h,
      format: input.format,
      mipLevelCount: mips,
      bytes,
      ledger,
      destroy(immediate = false): void {
        if (freed) return;
        freed = true;
        ledger.remove();
        if (immediate) {
          try { tex.destroy(); } catch {}
        } else {
          destroyResource(tex);
        }
      },
    };
  }

  function allocTrackedBuffer(input: {
    readonly size: number;
    readonly usage: number;
    readonly pinned?: boolean;
    readonly evict: () => void;
  }): TrackedGpuBuffer {
    const size = Math.max(4, input.size | 0);
    const buf = device.createBuffer({ size, usage: input.usage });
    const ledger = textureLedger.register({
      bytes: size,
      ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
      evict: input.evict,
    });
    textureLedger.enforceBudget(ledger);
    let freed = false;
    return {
      buf,
      bytes: size,
      ledger,
      destroy(immediate = false): void {
        if (freed) return;
        freed = true;
        ledger.remove();
        if (immediate) {
          try { buf.destroy(); } catch {}
        } else {
          destroyResource(buf);
        }
      },
    };
  }

  type YuvPlaneScratch = {
    readonly tex: GpuTexture;
    readonly view: GpuTextureView;
    readonly width: number;
    readonly height: number;
    readonly format: GpuTextureFormat;
    readonly ledger: TextureLedgerHandle;
  };
  let yuvScratchY: YuvPlaneScratch | null = null;
  let yuvScratchU: YuvPlaneScratch | null = null;
  let yuvScratchV: YuvPlaneScratch | null = null;
  function ensureYuvScratchPlane(
    slotName: "y" | "u" | "v",
    current: YuvPlaneScratch | null,
    width: number,
    height: number,
    format: GpuTextureFormat,
  ): YuvPlaneScratch {
    if (current && current.width === width && current.height === height && current.format === format) {
      current.ledger.touch();
      textureLedger.pinForFrame(current.ledger);
      return current;
    }
    if (current) {
      current.ledger.remove();
      destroyResource(current.tex);
    }
    const tracked = allocTrackedTexture({
      width,
      height,
      format,
      usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST,
      evict: () => {
        if (slotName === "y" && yuvScratchY?.tex === tracked.tex) { yuvScratchY = null; destroyResource(tracked.tex); }
        else if (slotName === "u" && yuvScratchU?.tex === tracked.tex) { yuvScratchU = null; destroyResource(tracked.tex); }
        else if (slotName === "v" && yuvScratchV?.tex === tracked.tex) { yuvScratchV = null; destroyResource(tracked.tex); }
      },
    });
    textureLedger.pinForFrame(tracked.ledger);
    return { tex: tracked.tex, view: tracked.view, width: tracked.width, height: tracked.height, format, ledger: tracked.ledger };
  }
  const resolveCorrection = createCorrectionTextures(device, destroyResource, textureLedger);

  // Double-buffered Sink B readback slots (all tracked in `textureLedger`)
  let packStorageBuf: GpuBuffer | null = null;
  let packStorageBytes = 0;
  let packStorageLedger: TextureLedgerHandle | null = null;
  const readbackSlots: [ReadbackSlot, ReadbackSlot] = [
    { buf: null, byteLength: 0, packedBytes: 0, mapPromise: null, ledger: null },
    { buf: null, byteLength: 0, packedBytes: 0, mapPromise: null, ledger: null },
  ];
  function ensurePackStorageBuffer(byteLength: number): GpuBuffer {
    if (packStorageBuf && packStorageBytes >= byteLength) {
      packStorageLedger?.touch();
      textureLedger.pinForFrame(packStorageLedger);
      return packStorageBuf;
    }
    if (packStorageBuf) {
      packStorageLedger?.remove();
      packStorageLedger = null;
      try { packStorageBuf.destroy(); } catch {}
    }
    const tracked = allocTrackedBuffer({
      size: byteLength,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_SRC,
      evict: () => {
        if (packStorageBuf === tracked.buf) {
          packStorageBuf = null;
          packStorageBytes = 0;
          packStorageLedger = null;
          try { tracked.buf.destroy(); } catch {}
        }
      },
    });
    packStorageBuf = tracked.buf;
    packStorageBytes = tracked.bytes;
    packStorageLedger = tracked.ledger;
    textureLedger.pinForFrame(tracked.ledger);
    return packStorageBuf;
  }
  function detachAndDestroySlotBuffer(slot: ReadbackSlot): void {
    const stale = slot.buf;
    slot.ledger?.remove();
    slot.ledger = null;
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
  function startPackedReadback(
    slotIndex: 0 | 1,
    srcView: GpuTextureView,
    width: number,
    height: number,
    bgRgba: readonly [number, number, number, number],
    alphaMode: number,
    encodeSrgb: boolean,
    displayTransform: number,
    bitDepth: 8 | 16,
    ditherStep: number,
  ): void {
    const slot = readbackSlots[slotIndex];
    if (!slot) throw new Error("Invalid readback slot " + slotIndex);
    if (slot.mapPromise !== null || (slot.buf !== null && slot.buf.mapState !== undefined && slot.buf.mapState !== "unmapped")) {
      detachAndDestroySlotBuffer(slot);
    }
    const bytesPerPixel = bitDepth === 16 ? 8 : 4;
    const packedBytes = width * height * bytesPerPixel;
    const storageBuf = ensurePackStorageBuffer(packedBytes);
    if (!slot.buf || slot.byteLength < packedBytes) {
      if (slot.buf) detachAndDestroySlotBuffer(slot);
      const tracked = allocTrackedBuffer({
        size: packedBytes,
        usage: GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.MAP_READ,
        pinned: true,
        evict: () => {
          if (slot.buf === tracked.buf && slot.mapPromise === null) {
            slot.buf = null;
            slot.byteLength = 0;
            slot.ledger = null;
            try { tracked.buf.destroy(); } catch {}
          }
        },
      });
      slot.buf = tracked.buf;
      slot.byteLength = tracked.bytes;
      slot.ledger = tracked.ledger;
    } else {
      slot.ledger?.setPinned(true);
      slot.ledger?.touch();
    }
    textureLedger.pinForFrame(slot.ledger);
    slot.packedBytes = packedBytes;

    packBufferF32[0] = bgRgba[0];
    packBufferF32[1] = bgRgba[1];
    packBufferF32[2] = bgRgba[2];
    packBufferF32[3] = bgRgba[3];
    packBufferF32[4] = alphaMode;
    packBufferF32[5] = encodeSrgb ? 1 : 0;
    packBufferF32[6] = displayTransform;
    packBufferF32[7] = ditherStep;
    packBufferU32[8] = width >>> 0;
    packBufferU32[9] = height >>> 0;
    packBufferU32[10] = bitDepth >>> 0;
    packBufferU32[11] = 0;

    const uBinding = writeUniformBytes(new Uint8Array(packBufferUniformBuf));
    const bg = device.createBindGroup({
      layout: bglPackBuffer,
      entries: [
        { binding: 0, resource: uBinding },
        { binding: 1, resource: srcView },
        { binding: 2, resource: { buffer: storageBuf, offset: 0, size: packedBytes } },
      ],
    });
    flushPendingClear(srcView);
    flushAllPendingClears();
    const enc = ensureEncoder();
    const cpass = enc.beginComputePass({ label: "cs_pack_buffer" });
    cpass.setPipeline(packBufferPipe);
    cpass.setBindGroup(0, bg);
    cpass.dispatchWorkgroups(Math.ceil(width / 16), Math.ceil(height / 16), 1);
    cpass.end();
    enc.copyBufferToBuffer(storageBuf, 0, slot.buf, 0, packedBytes);
    flushEncoder();
    const p = slot.buf.mapAsync(GPU_MAP_MODE.READ, 0, packedBytes);
    p.catch(() => {});
    slot.mapPromise = p;
    assertAlive("startPackedReadback");
  }
  async function readPackedSlot(slotIndex: 0 | 1, dst: Uint8Array, signal?: AbortSignal): Promise<number> {
    const slot = readbackSlots[slotIndex];
    if (!slot || !slot.buf || !slot.mapPromise) throw new Error("Readback slot " + slotIndex + " has no pending readback.");
    const p = slot.mapPromise;
    const packedBytes = slot.packedBytes;
    if (dst.byteLength < packedBytes) throw new Error("Readback destination buffer too small.");
    try {
      await host.waitForFrame(p, signal);
    } catch (err) {
      detachAndDestroySlotBuffer(slot);
      throw err;
    }
    slot.mapPromise = null;
    assertAlive("readPackedSlot");
    const mapped = new Uint8Array(slot.buf.getMappedRange(0, packedBytes));
    try {
      dst.set(mapped);
      return packedBytes;
    } finally {
      slot.buf.unmap();
      slot.ledger?.setPinned(false);
    }
  }

  // Pooled offscreen GPUTexture surfaces with frame-generation retention
  // (Chromium viz::ResourcePool / Unreal FRenderTargetPool pattern) accounted in `textureLedger`
  // throughout both checked-out (in-flight) and pooled lifetimes.
  const surfaceBuckets = new Map<string, CompositorSurface[]>();
  const surfaceLru: CompositorSurface[] = [];
  const pooledSurfaceSet = new WeakSet<CompositorSurface>();
  const surfaceLastUsed = new WeakMap<CompositorSurface, number>();
  const surfaceLedgerHandles = new WeakMap<CompositorSurface, TextureLedgerHandle>();
  const maxSurfacePoolCount = 48;

  function surfaceBucketKey(
    fmt: OffscreenSurfaceFormat,
    width: number,
    height: number,
    mipLevelCount: number,
    storage: boolean,
  ): string {
    return fmt + ":" + width + "x" + height + (mipLevelCount > 1 ? ":mip" : "") + (storage ? ":st" : "");
  }

  function removePooledSurfaceAt(lruIdx: number): void {
    const old = surfaceLru.splice(lruIdx, 1)[0]!;
    pooledSurfaceSet.delete(old);
    const oldKey = surfaceBucketKey(
      old.format || OFFSCREEN_FORMAT,
      old.width,
      old.height,
      old.mipLevelCount ?? 1,
      old.storage === true,
    );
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
      pooledSurfaceSet.delete(target);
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
    // Frame GPU submission / discard has already finished; release per-frame pins before final eviction.
    framePinnedEntries.clear();
    // Prune surfaces not touched in either this frame or the previous frame immediately.
    const expiryCutoff = frameSerial - 1;
    if (expiryCutoff > 0) {
      evictStaleSurfaces(expiryCutoff, false);
    }
    evictStaleSurfaces(frameSerial, true);
    textureLedger.enforceBudget(undefined, true);
    inFrame = false;
  }

  function acquireSurface(
    width: number,
    height: number,
    region: PictureRect,
    format: OffscreenSurfaceFormat = OFFSCREEN_FORMAT,
    mipmapped = false,
    storage = false,
  ): CompositorSurface {
    assertAlive("acquireSurface");
    const w = Math.max(1, Math.min(maxTexSize, width | 0));
    const h = Math.max(1, Math.min(maxTexSize, height | 0));
    const fmt: OffscreenSurfaceFormat = format === FLOAT16_FORMAT ? FLOAT16_FORMAT : OFFSCREEN_FORMAT;
    const mipLevelCount = mipmapped ? computeMipLevelCount(w, h) : 1;
    if (fmt === FLOAT16_FORMAT) stats.float16Surfaces += 1;
    const key = surfaceBucketKey(fmt, w, h, mipLevelCount, storage);
    const bucket = surfaceBuckets.get(key);
    if (bucket && bucket.length > 0) {
      const s = bucket.pop()!;
      pooledSurfaceSet.delete(s);
      const idx = surfaceLru.indexOf(s);
      if (idx >= 0) surfaceLru.splice(idx, 1);
      const existingHandle = surfaceLedgerHandles.get(s);
      if (existingHandle) {
        existingHandle.setPinned(true);
        existingHandle.touch();
      } else {
        const createdHandle = textureLedger.register({
          bytes: s.bytes ?? 0,
          pinned: true,
          evict: () => { removePooledSurface(s); },
        });
        surfaceLedgerHandles.set(s, createdHandle);
      }
      s.region = region;
      s.contentToken = "";
      surfaceLastUsed.set(s, frameSerial);
      return s;
    }
    const tex = device.createTexture({
      size: [w, h, 1],
      format: fmt,
      ...(mipLevelCount > 1 ? { mipLevelCount } : {}),
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT
        | GPU_TEXTURE_USAGE.TEXTURE_BINDING
        | (storage ? GPU_TEXTURE_USAGE.STORAGE_BINDING : 0)
        | GPU_TEXTURE_USAGE.COPY_SRC
        | GPU_TEXTURE_USAGE.COPY_DST,
    });
    const view = tex.createView();
    const renderView = mipLevelCount > 1 ? tex.createView({ baseMipLevel: 0, mipLevelCount: 1 }) : undefined;
    const bytes = estimateTextureBytes(w, h, fmt, mipLevelCount);
    const created: CompositorSurface = {
      tex,
      view,
      ...(renderView ? { renderView } : {}),
      width: w,
      height: h,
      mipLevelCount,
      format: fmt,
      ...(storage ? { storage: true } : {}),
      bytes,
      region,
      pooled: true,
      contentToken: "",
    };
    surfaceLastUsed.set(created, frameSerial);
    const handle = textureLedger.register({
      bytes,
      pinned: true,
      evict: () => { removePooledSurface(created); },
    });
    surfaceLedgerHandles.set(created, handle);
    textureLedger.enforceBudget(handle);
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
    if (pooledSurfaceSet.has(surface)) return;
    if (surface.view) pendingClears.delete(surface.view);
    if (surface.renderView) pendingClears.delete(surface.renderView);
    const rawTex = surfTex(surface);
    if (disposed || deviceLost) {
      surfaceLedgerHandles.get(surface)?.remove();
      surfaceLedgerHandles.delete(surface);
      destroyResource(rawTex);
      return;
    }
    const fmt = surface.format || OFFSCREEN_FORMAT;
    const key = surfaceBucketKey(fmt, surface.width, surface.height, surface.mipLevelCount ?? 1, surface.storage === true);
    let bucket = surfaceBuckets.get(key);
    if (!bucket) {
      bucket = [];
      surfaceBuckets.set(key, bucket);
    }
    surfaceLastUsed.set(surface, frameSerial);
    pooledSurfaceSet.add(surface);
    bucket.push(surface);
    surfaceLru.push(surface);
    let handle = surfaceLedgerHandles.get(surface);
    if (handle) {
      handle.setPinned(false);
      handle.touch();
    } else {
      handle = textureLedger.register({
        bytes: surface.bytes ?? 0,
        evict: () => { removePooledSurface(surface); },
      });
      surfaceLedgerHandles.set(surface, handle);
    }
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
      pooledSurfaceSet.delete(s);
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
    },
  ): void {
    if (currentEncoder) flushEncoder();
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
    nearest = false,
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
      : getBlit2dBindGroup(uBinding.buffer, srcView!, nearest);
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
    displayTransform = 0,
    ditherStep = 0,
  ): void {
    packU[0] = bgRgba[0];
    packU[1] = bgRgba[1];
    packU[2] = bgRgba[2];
    packU[3] = bgRgba[3];
    packU[4] = alphaMode;
    packU[5] = encodeSrgb ? 1 : 0;
    packU[6] = displayTransform;
    packU[7] = ditherStep;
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
    out.contentToken = `${srcSurf.contentToken}|csc:${direction}:${outFmt}`;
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

  function runVideoNormYuvPass(
    outSurf: { readonly view: GpuTextureView; readonly width: number; readonly height: number; readonly format?: OffscreenSurfaceFormat },
    yuv: PlanarYuvFrame,
    rotDeg: number,
    colorMatrix: "bt601" | "bt709" | "bt2020nc",
    fullRange: boolean,
    cst: PictureCstPlan | null,
    forceOpaque: boolean,
    outputLinear = false,
    packedAlphaMode: 0 | 1 | 2 = 0,
    halfPixelV = 0,
  ): void {
    const planeY = yuv.planes[0];
    const planeU = yuv.planes[1];
    if (!planeY || !planeU) return;
    const yFmt: GpuTextureFormat = yuv.bytesPerSample === 2 ? "r16uint" : "r8uint";
    const uFmt: GpuTextureFormat = yuv.biplanar
      ? (yuv.bytesPerSample === 2 ? "rg16uint" : "rg8uint")
      : (yuv.bytesPerSample === 2 ? "r16uint" : "r8uint");
    yuvScratchY = ensureYuvScratchPlane("y", yuvScratchY, yuv.width, yuv.height, yFmt);
    yuvScratchU = ensureYuvScratchPlane("u", yuvScratchU, yuv.chromaWidth, yuv.chromaHeight, uFmt);
    device.queue.writeTexture(
      { texture: yuvScratchY.tex },
      yuv.buffer,
      { offset: planeY.offset, bytesPerRow: planeY.stride, rowsPerImage: yuv.height },
      [yuv.width, yuv.height, 1],
    );
    device.queue.writeTexture(
      { texture: yuvScratchU.tex },
      yuv.buffer,
      { offset: planeU.offset, bytesPerRow: planeU.stride, rowsPerImage: yuv.chromaHeight },
      [yuv.chromaWidth, yuv.chromaHeight, 1],
    );
    let viewV = emptyU16View;
    if (!yuv.biplanar) {
      const planeV = yuv.planes[2];
      if (!planeV) return;
      yuvScratchV = ensureYuvScratchPlane("v", yuvScratchV, yuv.chromaWidth, yuv.chromaHeight, yFmt);
      device.queue.writeTexture(
        { texture: yuvScratchV.tex },
        yuv.buffer,
        { offset: planeV.offset, bytesPerRow: planeV.stride, rowsPerImage: yuv.chromaHeight },
        [yuv.chromaWidth, yuv.chromaHeight, 1],
      );
      viewV = yuvScratchV.view;
    }

    // Identity colorRemap (authoritative ITU-R matrix + range applied directly from raw YUV planes).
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

    const uBinding = writeUniformFloats(videoNormYuvU);
    const bg = device.createBindGroup({
      layout: bglVideoNormYuv,
      entries: [
        { binding: 0, resource: uBinding },
        { binding: 1, resource: yuvScratchY.view },
        { binding: 2, resource: yuvScratchU.view },
        { binding: 3, resource: viewV },
      ],
    });
    pendingClears.delete(outSurf.view);
    const enc = ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: outSurf.view, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    pass.setViewport(0, 0, outSurf.width, outSurf.height, 0, 1);
    pass.setPipeline(getFullPipeline("videoNormYuv", outSurf.format || OFFSCREEN_FORMAT));
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
    // Flush immediately so subsequent YUV uploads cannot overwrite the shared scratch planes before GPU execution.
    flushEncoder();
  }

  function runImageNorm16Pass(
    outSurf: { readonly view: GpuTextureView; readonly width: number; readonly height: number; readonly format?: OffscreenSurfaceFormat },
    image16: DecodedImage16,
    cst: PictureCstPlan | null,
    forceOpaque: boolean,
    outputLinear = false,
  ): void {
    const rawTex = device.createTexture({
      size: [image16.width, image16.height, 1],
      format: "rgba16uint",
      usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST,
    });
    device.queue.writeTexture(
      { texture: rawTex },
      image16.data,
      { bytesPerRow: image16.width * 8, rowsPerImage: image16.height },
      [image16.width, image16.height, 1],
    );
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
    videoNormU[34] = 0;
    videoNormU[35] = 0;

    const uBinding = writeUniformFloats(videoNormU);
    const bg = device.createBindGroup({
      layout: bglImageNorm16,
      entries: [
        { binding: 0, resource: uBinding },
        { binding: 1, resource: rawTex.createView() },
      ],
    });
    pendingClears.delete(outSurf.view);
    const enc = ensureEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: outSurf.view, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    pass.setViewport(0, 0, outSurf.width, outSurf.height, 0, 1);
    pass.setPipeline(getFullPipeline("imageNorm16", outSurf.format || OFFSCREEN_FORMAT));
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
    flushEncoder();
    destroyResource(rawTex);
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
  let readbackBufferLedger: TextureLedgerHandle | null = null;
  let externalUploadTex: (UploadTextureEntry & { readonly ledger: TextureLedgerHandle }) | null = null;

  function deleteExternalUploadTex(): void {
    if (!externalUploadTex) return;
    const old = externalUploadTex;
    externalUploadTex = null;
    old.ledger.remove();
    destroyResource(old.tex);
  }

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
    tex: GpuTexture,
    w: number,
    h: number,
    unpremultiply: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const bytesPerRow = (w * 4 + 255) & ~255;
    const needed = bytesPerRow * h;
    if (!readbackBuffer || readbackBufferSize < needed || readbackBuffer.mapState !== "unmapped") {
      if (readbackBuffer) {
        readbackBufferLedger?.remove();
        readbackBufferLedger = null;
        try { readbackBuffer.destroy(); } catch {}
      }
      const tracked = allocTrackedBuffer({
        size: needed,
        usage: GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.MAP_READ,
        pinned: true,
        evict: () => {
          if (readbackBuffer === tracked.buf && tracked.buf.mapState === "unmapped") {
            readbackBuffer = null;
            readbackBufferSize = 0;
            readbackBufferLedger = null;
            try { tracked.buf.destroy(); } catch {}
          }
        },
      });
      readbackBuffer = tracked.buf;
      readbackBufferSize = tracked.bytes;
      readbackBufferLedger = tracked.ledger;
    } else {
      readbackBufferLedger?.setPinned(true);
      readbackBufferLedger?.touch();
    }
    const buf = readbackBuffer;
    const bufLedger = readbackBufferLedger;
    textureLedger.pinForFrame(bufLedger);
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
        bufLedger?.setPinned(false);
      } else {
        void mapP.then(() => {
          try { buf.unmap(); } catch {}
          bufLedger?.setPinned(false);
        }, () => {
          bufLedger?.setPinned(false);
        });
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
    const { pixelW, pixelH } = computeRootOutputDimensions(canvasW, canvasH, outputDensity);
    if (brokenCanvasSwapchain) {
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
    const canImportExt = typeof VideoFrame === "function"
      && source instanceof VideoFrame
      && isOpaqueVideoSource(source);
    if (canImportExt) {
      drawQuad(screenTarget, canvasRegion, pixelW, pixelH, null, canvasRegion, mat4Identity(), 1, null, 0, "none", null, 0, source as VideoFrame);
    } else {
      if (!externalUploadTex || externalUploadTex.width !== srcW || externalUploadTex.height !== srcH) {
        deleteExternalUploadTex();
        const uploaded = createUploadTexture(srcW, srcH);
        const ledger = textureLedger.register({
          bytes: srcW * srcH * 4,
          evict: () => deleteExternalUploadTex(),
        });
        externalUploadTex = { ...uploaded, ledger };
        textureLedger.enforceBudget(ledger);
      } else {
        externalUploadTex.ledger.touch();
      }
      externalUploadTex.ledger.touch();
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
    consumeGpuError("waitSubmittedWorkDone");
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
    brokenCanvasSwapchain,
    brokenCopyExternalImage,
    maxTexSize,
    maxCubeSize,
    currentFrameProvisional: false,
    linearSampler,
    mipSampler,
    getSampler,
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
    poly3dDepthU,
    stats,
    isAlive,
    assertAlive,
    reportGpuError,
    consumeGpuError,
    runValidatedGpuWork,
    packLutRgba16f,
    destroyResource,
    writeUniformBytes,
    writeUniformFloats,
    writeVertexFloats,
    endActivePass,
    ensureRawEncoder,
    ensureEncoder,
    flushEncoder,
    discardPendingEncoder,
    createPipeAsync,
    createComputePipeAsync,
    getFullPipeline,
    getPoly3dPipeline,
    getPoly3dDepthPipeline,
    startPackedReadback,
    readPackedSlot,
    discardPackedSlot,
    beginFrame,
    endFrame,
    textureLedger,
    allocTrackedTexture,
    allocTrackedBuffer,
    acquireSurface,
    releaseSurface,
    clearSurfacePool,
    createUploadTexture,
    generateMipmaps,
    uploadTexture,
    clearTarget,
    consumePendingClear,
    flushPendingClear,
    flushAllPendingClears,
    drawQuad,
    runPackPass,
    runColorSpaceConvertPass,
    runVideoNormPass,
    runVideoNormYuvPass,
    runImageNorm16Pass,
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
      if (readbackBuffer) { readbackBufferLedger?.remove(); readbackBufferLedger = null; try { readbackBuffer.destroy(); } catch {} readbackBuffer = null; readbackBufferSize = 0; }
      readbackImageData = null;
      if (externalUploadTex) { externalUploadTex.ledger.remove(); try { externalUploadTex.tex.destroy(); } catch {} externalUploadTex = null; }
      for (const s of surfaceLru) { pooledSurfaceSet.delete(s); surfaceLedgerHandles.get(s)?.remove(); surfaceLedgerHandles.delete(s); try { surfTex(s)?.destroy(); } catch {} }
      for (const res of pendingDestroy.splice(0)) { try { res.destroy(); } catch {} }
      if (packStorageBuf) { packStorageLedger?.remove(); packStorageLedger = null; try { packStorageBuf.destroy(); } catch {} packStorageBuf = null; packStorageBytes = 0; }
      for (const slot of readbackSlots) {
        slot.ledger?.remove();
        slot.ledger = null;
        slot.mapPromise = null;
        if (slot.buf) { try { slot.buf.destroy(); } catch {} slot.buf = null; }
        slot.byteLength = 0;
      }
      for (const ch of uniformChunks) { try { ch.gpuBuf.destroy(); } catch {} }
      uniformChunks.length = 0;
      for (const ch of vertexChunks) { try { ch.gpuBuf.destroy(); } catch {} }
      vertexChunks.length = 0;
      poly3dPipeCache.clear();
      poly3dDepthPipe = null;
      try { emptyLutTex.destroy(); } catch {}
      try { empty2dTex.destroy(); } catch {}
      try { emptyU16Tex.destroy(); } catch {}
      if (yuvScratchY) { yuvScratchY.ledger.remove(); try { yuvScratchY.tex.destroy(); } catch {} yuvScratchY = null; }
      if (yuvScratchU) { yuvScratchU.ledger.remove(); try { yuvScratchU.tex.destroy(); } catch {} yuvScratchU = null; }
      if (yuvScratchV) { yuvScratchV.ledger.remove(); try { yuvScratchV.tex.destroy(); } catch {} yuvScratchV = null; }
      resolveCorrection.dispose();
      surfaceLru.length = 0;
      surfaceBuckets.clear();
      ledgerEntries.clear();
      ledgerTotalBytes = 0;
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

  return gpuCtx;
}
