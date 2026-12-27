import type { PictureRect } from "../../picture-space.js";
import type { Mat4 } from "../../space-math.js";
import type { WgslParamsLayout } from "../../wgsl-params.js";
import type { CorrectionTextureResolver } from "../rgb-correction.js";
import type {
  CompositorRenderStats,
  CompositorSurface,
  GpuInfo,
  OffscreenSurfaceFormat,
  RenderTarget,
  UploadTextureEntry,
  VideoSourceLike,
} from "./types.js";

/**
 * Single-owner backend contract isolating backend-agnostic compositor orchestration
 * from concrete GPU backends (`backends/webgpu`, `backends/webgl2`).
 *
 * ZERO WebGPU or WebGL concrete API types may appear in this file.
 */

export type CompositorBackendKind = "webgpu" | "webgl2";
export type CompositorBackendPreference = "auto" | CompositorBackendKind;

export type HostGpuDriverInfo = {
  readonly vendor?: string;
  readonly renderer?: string;
  readonly driverVersion?: string;
};

export type BackendTextureFormat =
  | "rgba8unorm"
  | "bgra8unorm"
  | "rgba16float"
  | "r32float"
  | "rgba32float"
  | string;

export type BackendResource = {
  destroy(): void;
};

export type BackendTexture = BackendResource & {
  readonly __brandBackendTexture?: true;
};

export type BackendTextureView = object;

export type BackendCustomPipeline = {
  readonly sortedNames: readonly string[];
  readonly layout: WgslParamsLayout | null;
  readonly scratchBuf: ArrayBuffer | null;
};

export type BackendLut3d = {
  readonly tex: BackendTexture;
  readonly view: BackendTextureView;
};

export type BackendPersistentTexture = {
  readonly tex: BackendTexture;
  readonly view: BackendTextureView;
  readonly renderView: BackendTextureView;
  readonly width: number;
  readonly height: number;
  readonly format: OffscreenSurfaceFormat;
  readonly mipLevelCount: number;
};

export type CustomShaderPrep = {
  readonly label: string;
  readonly code: string;
  readonly sortedNames: readonly string[];
  readonly layout: WgslParamsLayout | null;
  readonly format: OffscreenSurfaceFormat;
};

export type Poly3dDrawItem = {
  readonly firstVert: number;
  readonly vertCount: number;
  readonly surfView: BackendTextureView;
  readonly opacity: number;
  readonly edgeAa: boolean;
  readonly blendModeIndex: number; // 0 = normal, >0 = non-normal BLEND_MODES index
};

export const GPU_CACHE_BUDGET_1080P_BYTES = 256 * 1024 * 1024;
export const GPU_CACHE_BUDGET_4K_BYTES = 384 * 1024 * 1024;
export const GPU_CACHE_BUDGET_4K_LINEAR_BYTES = 512 * 1024 * 1024;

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
  enforceBudget(keepHandle?: TextureLedgerHandle, endOfFrame?: boolean): void;
};

export type FullPipelineName =
  | "videoNorm2d"
  | "videoNormExt"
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

export type PackSurface = {
  readonly tex: BackendTexture;
  readonly view: BackendTextureView;
  readonly width: number;
  readonly height: number;
};

// ---------------------------------------------------------------------------
// Backend-agnostic color, video-source, and surface helpers
// ---------------------------------------------------------------------------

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

export function surfView(s: CompositorSurface | null | undefined): BackendTextureView | null {
  if (!s) return null;
  return s.view ?? null;
}

export function surfTex(s: CompositorSurface | null | undefined): BackendTexture | null {
  if (!s) return null;
  return s.tex ?? null;
}

export function computeMipLevelCount(width: number, height: number): number {
  const maxDim = Math.max(width | 0, height | 0);
  if (maxDim <= 1) return 1;
  return Math.min(8, Math.floor(Math.log2(maxDim)) + 1);
}

export function surfTarget(s: CompositorSurface): RenderTarget {
  return {
    tex: s.tex,
    view: (s.renderView ?? s.view)!,
    format: s.format || "rgba8unorm",
    isScreen: false,
  };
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

export function packLutRgba16f(rgb: Float32Array): Uint16Array {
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

export type CompositorBackend = {
  readonly backendKind: CompositorBackendKind;
  readonly canvas: OffscreenCanvas;
  readonly presentationFormat: BackendTextureFormat;
  readonly brokenCanvasSwapchain: boolean;
  readonly brokenCopyExternalImage: boolean;
  readonly supportsExternalVideoTexture: boolean;
  readonly maxTexSize: number;
  readonly maxCubeSize: number;
  currentFrameProvisional: boolean;
  readonly emptyLutView: BackendTextureView;
  readonly empty2dView: BackendTextureView;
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
  destroyResource(res: BackendResource | null | undefined): void;
  flushEncoder(): void;
  discardPendingEncoder(): void;
  beginFrame(): void;
  endFrame(): void;
  getFrameSerial(): number;
  readonly textureLedger: GpuTextureLedger;

  acquireScreenTarget(width: number, height: number): RenderTarget;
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
  createPersistentRenderTexture(
    width: number,
    height: number,
    format: OffscreenSurfaceFormat,
    mipLevelCount?: number,
  ): BackendPersistentTexture;
  createDataTexture2d(
    width: number,
    height: number,
    format: BackendTextureFormat,
    data: Float32Array | null,
    bytesPerRow: number,
  ): { readonly tex: BackendTexture; readonly view: BackendTextureView };
  createLut3dTexture(size: number, rgb: Float32Array): BackendLut3d;
  generateMipmaps(
    tex: BackendTexture,
    width: number,
    height: number,
    format: OffscreenSurfaceFormat,
    mipLevelCount: number,
    baseRenderView?: BackendTextureView,
  ): void;
  uploadTexture(
    entry: { readonly tex: BackendTexture; readonly width: number; readonly height: number },
    source: VideoSourceLike,
    opts?: {
      readonly opaque?: boolean;
      readonly premultiplied?: boolean;
    },
  ): void;
  clearTarget(target: RenderTarget, rgba: readonly [number, number, number, number]): void;
  flushPendingClear(view: BackendTextureView | null | undefined): void;
  flushAllPendingClears(): void;
  copySurfaceToSurface(srcTex: BackendTexture, dstTex: BackendTexture, width: number, height: number): void;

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
  ): void;

  runFullPass(
    name: FullPipelineName,
    target: { readonly view: BackendTextureView; readonly width: number; readonly height: number; readonly format?: BackendTextureFormat },
    uniformBytes: Uint8Array | Float32Array,
    textures: readonly BackendTextureView[],
  ): void;

  compileCustomShader(prep: CustomShaderPrep): BackendCustomPipeline;
  compileCustomShaderAsync(prep: CustomShaderPrep): Promise<BackendCustomPipeline>;
  runCustomPass(
    pipeline: BackendCustomPipeline,
    target: { readonly view: BackendTextureView; readonly width: number; readonly height: number; readonly format: OffscreenSurfaceFormat },
    builtinsF32: Float32Array,
    textures: readonly BackendTextureView[],
    paramsBytes: Uint8Array | null,
  ): void;

  drawPoly3dBatch(
    outSurf: CompositorSurface,
    width: number,
    height: number,
    format: OffscreenSurfaceFormat,
    vertexFloats: Float32Array,
    vpMatrix: ArrayLike<number>,
    items: readonly Poly3dDrawItem[],
  ): void;

  runPackPass(
    dstView: BackendTextureView,
    dstFormat: BackendTextureFormat,
    dstW: number,
    dstH: number,
    srcView: BackendTextureView,
    bgRgba: readonly [number, number, number, number],
    alphaMode: number,
    encodeSrgb: boolean,
  ): void;
  runColorSpaceConvertPass(
    srcSurf: CompositorSurface,
    direction: "srgb-to-linear" | "linear-to-srgb",
    targetFormat?: OffscreenSurfaceFormat,
  ): CompositorSurface;
  runVideoNormPass(
    outSurf: { readonly view: BackendTextureView; readonly width: number; readonly height: number; readonly format?: OffscreenSurfaceFormat },
    srcView: BackendTextureView,
    rotDeg: number,
    colorRemap: VideoColorRemap | null,
    cst: PictureCstPlan | null,
    forceOpaque: boolean,
    undoBt709Apple: boolean,
    outputLinear?: boolean,
    packedAlphaMode?: 0 | 1 | 2,
    halfPixelV?: number,
  ): void;
  runExternalVideoNormPass(
    outSurf: { readonly view: BackendTextureView; readonly width: number; readonly height: number; readonly format?: OffscreenSurfaceFormat },
    source: VideoFrame,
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

  renderSurfaceToInputCanvas(
    ownerNodeId: string,
    key: string,
    surface: CompositorSurface,
    encodeSrgb: boolean,
    materializeExternal: (surf: CompositorSurface) => CompositorSurface,
    signal: AbortSignal | undefined,
  ): Promise<OffscreenCanvas>;
  pruneInputCanvases(ownerNodeId: string): void;
  pruneInputCanvasesNotIn(liveNodeIds: ReadonlySet<string>): void;
  clearInputCanvases(): void;

  ensurePackSurface(width: number, height: number): PackSurface;
  startReadbackSlot(slotIndex: 0 | 1, srcTex: BackendTexture, width: number, height: number): void;
  readPackedSlot(slotIndex: 0 | 1, dst: Uint8Array, signal?: AbortSignal): Promise<number>;
  discardPackedSlot(slotIndex: 0 | 1): void;

  presentExternalSource(source: CanvasImageSource | VideoFrame, outputDensity?: number): boolean;
  presentTextureViaReadback(tex: BackendTexture, w: number, h: number, unpremultiply: boolean, signal?: AbortSignal): Promise<void>;
  getOutputCanvas(): OffscreenCanvas;
  isCpuReadbackOutput(): boolean;
  waitSubmittedWorkDone(): Promise<void>;
  getGpuInfo(): GpuInfo;
  resetRenderStats(): void;
  getRenderStats(): CompositorRenderStats;
  dispose(): void;
};

/** Backwards-compatible type alias within compositor orchestration modules. */
export type GpuContext = CompositorBackend;
