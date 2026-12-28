import type { BackendCapabilities } from "../../backend-policy.js";
import type { PictureRect } from "../../picture-space.js";
import { mat4Identity, mat4Multiply, mat4Ortho, type Mat4 } from "../../space-math.js";
import { createCorrectionTextures, type CorrectionTextureResolver } from "../rgb-correction.js";
import { computeRootOutputDimensions } from "./frame-overrides.js";
import type {
  BlitBlendMode,
  CompileCustomShaderDesc,
  CompiledCustomShaderHandle,
  CreateGpuTextureDesc,
  GpuDriver,
  GpuRenderTarget,
  GpuTextureHandle,
  OpticalFlowDriver,
  PackedReadbackFinishSpec,
  PictureCstPlan,
  Poly3dDrawBatchItem,
  VideoColorRemap,
} from "./gpu-driver.js";
import {
  computeMipLevelCount,
  estimateTextureBytes,
  type GpuLedgerController,
  type GpuTextureLedger,
  type TextureLedgerHandle,
} from "./gpu-ledger.js";
import { createSurfacePool } from "./surface-pool.js";
import {
  FLOAT16_FORMAT,
  OFFSCREEN_FORMAT,
  type CompositorHostDeps,
  type CompositorRenderStats,
  type CompositorSurface,
  type DecodedImage16,
  type GpuInfo,
  type OffscreenSurfaceFormat,
  type PlanarYuvFrame,
  type RenderTarget,
  type VideoSourceLike,
} from "./types.js";

export {
  computeMipLevelCount,
  estimateTextureBytes,
  type BlitBlendMode,
  type GpuRenderTarget,
  type GpuTextureHandle,
  type GpuTextureLedger,
  type PictureCstPlan,
  type TextureLedgerHandle,
  type VideoColorRemap,
};

/**
 * Layer 2 shared backend-agnostic compositor core.
 *
 * Owns surface pooling, lazy clear fusion, uniform packing for every built-in WGSL pass,
 * perspective edge-AA math, LUT FP16 packing, color-correction textures, and frame statistics.
 * Delegates only minimal GPU primitives to the Layer 3 `GpuDriver`.
 */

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

export function surfTex(s: CompositorSurface | null | undefined): GpuTextureHandle | null {
  if (!s || !s.tex) return null;
  return s.tex;
}

export function surfTarget(s: CompositorSurface): RenderTarget {
  return {
    kind: "texture",
    tex: s.tex!,
    format: s.format || OFFSCREEN_FORMAT,
    width: s.width,
    height: s.height,
    isScreen: false,
  };
}

export type CompositorCore = {
  readonly info: GpuInfo;
  readonly capabilities: BackendCapabilities;
  readonly brokenCanvasSwapchain: boolean;
  readonly brokenCopyExternalImage: boolean;
  readonly maxTexSize: number;
  readonly maxCubeSize: number;
  readonly empty2dTex: GpuTextureHandle;
  readonly emptyLutTex: GpuTextureHandle;
  readonly resolveCorrection: CorrectionTextureResolver;
  readonly textureLedger: GpuTextureLedger;
  readonly opticalFlow: OpticalFlowDriver;
  currentFrameProvisional: boolean;

  readonly rgbTransferBuf: ArrayBuffer;
  readonly rgbTransferF32: Float32Array;
  readonly rgbTransferI32: Int32Array;
  readonly rgbTransferU32: Uint32Array;
  readonly detailBuf: ArrayBuffer;
  readonly detailF32: Float32Array;
  readonly detailU32: Uint32Array;
  readonly customBuiltinsU: Float32Array;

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
  flushEncoder(): void;
  discardPendingEncoder(): void;
  beginFrame(): void;
  endFrame(): void;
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
  createTexture(desc: CreateGpuTextureDesc): GpuTextureHandle;
  createUploadTexture(
    w: number,
    h: number,
    mipLevelCount?: number,
    opts?: { readonly pinned?: boolean; readonly evict?: () => void },
  ): GpuTextureHandle;
  uploadTextureData(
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
  ): void;
  uploadTexture(
    tex: GpuTextureHandle,
    source: VideoSourceLike,
    opts?: { readonly opaque?: boolean; readonly premultiplied?: boolean },
  ): void;
  copyTexture(src: GpuTextureHandle, dst: GpuTextureHandle): void;
  clearTexture(tex: GpuTextureHandle, rgba: readonly [number, number, number, number]): void;
  generateMipmaps(tex: GpuTextureHandle): void;
  clearTarget(target: RenderTarget, rgba: readonly [number, number, number, number]): void;
  flushPendingClear(tex: GpuTextureHandle | null | undefined): void;
  flushPendingClearForTarget(target: RenderTarget): void;
  flushAllPendingClears(): void;
  drawQuad(
    target: RenderTarget,
    targetRegion: PictureRect,
    targetW: number,
    targetH: number,
    srcTex: GpuTextureHandle | null,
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
  drawPoly3dColorBatch(
    outSurf: CompositorSurface,
    vertexFloats: Float32Array,
    vpMatrix: ArrayLike<number>,
    items: readonly Poly3dDrawBatchItem[],
    isLinear: boolean,
  ): void;
  drawPoly3dDepthBatch(
    depthSurf: CompositorSurface,
    vertexFloats: Float32Array,
    vpMatrix: ArrayLike<number>,
    camPos: readonly [number, number, number],
    near: number,
    forward: readonly [number, number, number],
    far: number,
    items: readonly Poly3dDrawBatchItem[],
  ): void;
  runPackPass(
    target: RenderTarget,
    srcTex: GpuTextureHandle,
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
    dstTex: GpuTextureHandle,
    srcTex: GpuTextureHandle,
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
    dstTex: GpuTextureHandle,
    videoFrame: VideoFrame,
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
  runVideoNormYuvPass(
    dstTex: GpuTextureHandle,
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
  runImageNorm16Pass(
    dstTex: GpuTextureHandle,
    image16: DecodedImage16,
    cst: PictureCstPlan | null,
    forceOpaque: boolean,
    outputLinear?: boolean,
    premultiplied?: boolean,
  ): void;
  runGaussianBlurPass(
    outSurf: CompositorSurface,
    srcTex: GpuTextureHandle,
    dirX: number,
    dirY: number,
    regionW: number,
    regionH: number,
    radius: number,
    density: number,
    opacity: number,
    mode: number,
  ): void;
  runBorderPass(
    outSurf: CompositorSurface,
    srcTex: GpuTextureHandle,
    region: PictureRect,
    bRef: PictureRect,
    bColor: readonly [number, number, number],
    width: number,
  ): void;
  runShadowCompPass(
    outSurf: CompositorSurface,
    srcTex: GpuTextureHandle,
    blurTex: GpuTextureHandle,
    region: PictureRect,
    sColor: readonly [number, number, number],
    shadowOpacity: number,
    ox: number,
    oy: number,
  ): void;
  runDissolvePass(
    outSurf: CompositorSurface,
    srcA: GpuTextureHandle,
    srcB: GpuTextureHandle,
    progress: number,
  ): void;
  runAlphaMixPass(
    outSurf: CompositorSurface,
    contentTex: GpuTextureHandle,
    effectTex: GpuTextureHandle,
    matteTex: GpuTextureHandle,
    mode: number,
    invert: boolean,
    opacity: number,
    hasContent: boolean,
  ): void;
  runBlendPass(
    target: RenderTarget,
    backdropTex: GpuTextureHandle,
    layerTex: GpuTextureHandle,
    blendModeIndex: number,
    opacity: number,
    isFloat16: boolean,
    isLinear: boolean,
  ): void;
  runRgbTransferPass(
    outSurf: CompositorSurface,
    srcTex: GpuTextureHandle,
    lutTex: GpuTextureHandle,
    rowsTex: GpuTextureHandle,
    boundaryTex: GpuTextureHandle,
    rangesTex: GpuTextureHandle,
    uniformBytes: Uint8Array,
  ): void;
  runDetailBlurPass(
    outSurf: CompositorSurface,
    srcTex: GpuTextureHandle,
    stepX: number,
    stepY: number,
    unclamped: boolean,
  ): void;
  runDetailPass(
    outSurf: CompositorSurface,
    gradedTex: GpuTextureHandle,
    fineTex: GpuTextureHandle,
    coarseTex: GpuTextureHandle,
    uniformBytes: Uint8Array,
  ): void;
  runOpticalFlowInterpPass(
    outSurf: CompositorSurface,
    texA: GpuTextureHandle,
    texB: GpuTextureHandle,
    flowTex: GpuTextureHandle,
    cutTex: GpuTextureHandle,
    alpha: number,
    invFlowW: number,
    invFlowH: number,
    isLinear: boolean,
  ): void;
  compileCustomShader(desc: CompileCustomShaderDesc): Promise<CompiledCustomShaderHandle>;
  runCustomFragmentPass(
    handle: CompiledCustomShaderHandle,
    outSurf: CompositorSurface,
    builtinsF32: Float32Array,
    textures: readonly GpuTextureHandle[],
    paramsBytes: Uint8Array | null,
  ): void;
  runCustomComputePass(
    handle: CompiledCustomShaderHandle,
    outSurf: CompositorSurface,
    builtinsF32: Float32Array,
    textures: readonly GpuTextureHandle[],
    paramsBytes: Uint8Array | null,
  ): void;
  prepareScreenCanvas(width: number, height: number): void;
  acquireScreenTarget(width: number, height: number): RenderTarget;
  presentTextureViaReadback(
    tex: GpuTextureHandle,
    width: number,
    height: number,
    unpremultiply: boolean,
    signal?: AbortSignal,
  ): Promise<void>;
  presentExternalSource(source: CanvasImageSource | VideoFrame, outputDensity?: number): boolean;
  renderSurfaceToInputCanvas(
    ownerNodeId: string,
    key: string,
    surface: CompositorSurface,
    encodeSrgb: boolean,
    materializeExternal: (surf: CompositorSurface) => CompositorSurface,
    signal?: AbortSignal,
  ): Promise<OffscreenCanvas>;
  pruneInputCanvases(ownerNodeId: string): void;
  pruneInputCanvasesNotIn(liveNodeIds: ReadonlySet<string>): void;
  clearInputCanvases(): void;
  startPackedReadback(slotIndex: 0 | 1, srcTex: GpuTextureHandle, spec: PackedReadbackFinishSpec): void;
  readPackedSlot(slotIndex: 0 | 1, dst: Uint8Array, signal?: AbortSignal): Promise<number>;
  discardPackedSlot(slotIndex: 0 | 1): void;
  getOutputCanvas(): OffscreenCanvas;
  isCpuReadbackOutput(): boolean;
  waitSubmittedWorkDone(): Promise<void>;
  getGpuInfo(): GpuInfo;
  resetRenderStats(): void;
  getRenderStats(): CompositorRenderStats;
  dispose(): void;
};

export function createCompositorCore(
  driver: GpuDriver,
  ledger: GpuLedgerController,
  host: CompositorHostDeps,
): CompositorCore {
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

  const surfacePool = createSurfacePool({
    driver,
    ledger,
    onFloat16Allocated: () => { stats.float16Surfaces += 1; },
    onFusedClear: () => { stats.fusedClearPasses += 1; },
  });

  const resolveCorrection = createCorrectionTextures({
    createTexture: desc => driver.createTexture(desc),
    uploadTextureData: (tex, data, layout) => driver.uploadTextureData(tex, data, layout),
    ledger: ledger.textureLedger,
  });

  // IEEE-754 float32 -> float16 converter for 3D LUT packing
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
    const rounded = (exp << 10) + ((mant + 0x00001000) >>> 13);
    return rounded >= 0x7c00 ? (sign | 0x7c00) : (sign | rounded);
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

  // Reusable scratch uniform buffers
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
  const flowInterpU = new Float32Array(4);

  let externalUploadTex: GpuTextureHandle | null = null;
  function deleteExternalUploadTex(): void {
    if (!externalUploadTex) return;
    const old = externalUploadTex;
    externalUploadTex = null;
    old.destroy();
  }

  function flushEncoder(): void {
    surfacePool.flushAllPendingClears();
    driver.flush();
  }

  function discardPendingEncoder(): void {
    surfacePool.discardPendingClears();
    driver.discardPending();
  }

  function createUploadTexture(
    w: number,
    h: number,
    mipLevelCount = 1,
    opts?: { readonly pinned?: boolean; readonly evict?: () => void },
  ): GpuTextureHandle {
    return driver.createTexture({
      width: Math.max(1, w),
      height: Math.max(1, h),
      format: OFFSCREEN_FORMAT,
      mipLevelCount,
      renderTarget: true,
      copyDst: true,
      ...(opts?.pinned !== undefined ? { pinned: opts.pinned } : {}),
      ...(opts?.evict !== undefined ? { evict: opts.evict } : {}),
    });
  }

  function fillVideoNormUniforms(
    rotDeg: number,
    colorRemap: VideoColorRemap | null,
    cst: PictureCstPlan | null,
    forceOpaque: boolean,
    undoBt709Apple: boolean,
    outputLinear: boolean,
    packedAlphaMode: number,
    halfPixelV: number,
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
  }

  function textureTarget(tex: GpuTextureHandle): RenderTarget {
    return {
      kind: "texture",
      tex,
      format: tex.format,
      width: tex.width,
      height: tex.height,
      isScreen: false,
    };
  }

  function drawQuad(
    target: RenderTarget,
    targetRegion: PictureRect,
    targetW: number,
    targetH: number,
    srcTex: GpuTextureHandle | null,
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

    if (srcTex) surfacePool.flushPendingClear(srcTex);
    const pendingClear = surfacePool.consumePendingClear(target);
    driver.drawBlitQuad(target, blitU, srcTex, {
      blendMode,
      nearest,
      externalVideoFrame: externalSource,
      pendingClear,
    });
  }

  function drawPoly3dColorBatch(
    outSurf: CompositorSurface,
    vertexFloats: Float32Array,
    vpMatrix: ArrayLike<number>,
    items: readonly Poly3dDrawBatchItem[],
    isLinear: boolean,
  ): void {
    for (let i = 0; i < items.length; i++) {
      surfacePool.flushPendingClear(items[i]!.tex);
    }
    const target = surfTarget(outSurf);
    const pendingClear = surfacePool.consumePendingClear(target);
    const fmt = outSurf.format || OFFSCREEN_FORMAT;
    const scratchByTex = new Map<GpuTextureHandle, CompositorSurface>();
    driver.drawPoly3dColorBatch(
      target,
      vertexFloats,
      vpMatrix,
      items,
      isLinear,
      pendingClear,
      () => {
        const s = surfacePool.acquireSurface(outSurf.width, outSurf.height, outSurf.region, fmt);
        scratchByTex.set(s.tex!, s);
        return s.tex!;
      },
      tex => {
        const s = scratchByTex.get(tex);
        if (s) {
          scratchByTex.delete(tex);
          surfacePool.releaseSurface(s);
        }
      },
    );
  }

  function drawPoly3dDepthBatch(
    depthSurf: CompositorSurface,
    vertexFloats: Float32Array,
    vpMatrix: ArrayLike<number>,
    camPos: readonly [number, number, number],
    near: number,
    forward: readonly [number, number, number],
    far: number,
    items: readonly Poly3dDrawBatchItem[],
  ): void {
    for (let i = 0; i < items.length; i++) {
      surfacePool.flushPendingClear(items[i]!.tex);
    }
    const target = surfTarget(depthSurf);
    const pendingClear = surfacePool.consumePendingClear(target);
    driver.drawPoly3dDepthBatch(target, vertexFloats, vpMatrix, camPos, near, forward, far, items, pendingClear);
  }

  function runPackPass(
    target: RenderTarget,
    srcTex: GpuTextureHandle,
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
    surfacePool.flushPendingClear(srcTex);
    surfacePool.discardPendingClearForTarget(target);
    driver.runBuiltinFullscreenPass("rgbaPack", target, packU, [srcTex]);
  }

  function runColorSpaceConvertPass(
    srcSurf: CompositorSurface,
    direction: "srgb-to-linear" | "linear-to-srgb",
    targetFormat?: OffscreenSurfaceFormat,
  ): CompositorSurface {
    const outFmt: OffscreenSurfaceFormat = targetFormat || (direction === "srgb-to-linear" ? FLOAT16_FORMAT : OFFSCREEN_FORMAT);
    const out = surfacePool.acquireSurface(srcSurf.width, srcSurf.height, srcSurf.region, outFmt);
    csConvertU[0] = direction === "linear-to-srgb" ? 1 : 0;
    csConvertU[1] = 0;
    csConvertU[2] = 0;
    csConvertU[3] = 0;
    const srcTex = surfTex(srcSurf)!;
    surfacePool.flushPendingClear(srcTex);
    const outTarget = surfTarget(out);
    surfacePool.discardPendingClearForTarget(outTarget);
    driver.runBuiltinFullscreenPass("colorSpaceConvert", outTarget, csConvertU, [srcTex]);
    out.contentToken = `${srcSurf.contentToken}|csc:${direction}:${outFmt}`;
    return out;
  }

  function runVideoNormPass(
    dstTex: GpuTextureHandle,
    srcTex: GpuTextureHandle,
    rotDeg: number,
    colorRemap: VideoColorRemap | null,
    cst: PictureCstPlan | null,
    forceOpaque: boolean,
    undoBt709Apple: boolean,
    outputLinear = false,
    packedAlphaMode: 0 | 1 | 2 = 0,
    halfPixelV = 0,
  ): void {
    fillVideoNormUniforms(rotDeg, colorRemap, cst, forceOpaque, undoBt709Apple, outputLinear, packedAlphaMode, halfPixelV);
    surfacePool.flushPendingClear(srcTex);
    const target = textureTarget(dstTex);
    surfacePool.discardPendingClearForTarget(target);
    driver.runBuiltinFullscreenPass("videoNorm2d", target, videoNormU, [srcTex]);
  }

  function runExternalVideoNormPass(
    dstTex: GpuTextureHandle,
    videoFrame: VideoFrame,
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
    fillVideoNormUniforms(rotDeg, colorRemap, cst, forceOpaque, undoBt709Apple, outputLinear, packedAlphaMode, halfPixelV);
    surfacePool.discardPendingClearForTarget(textureTarget(dstTex));
    driver.runExternalVideoNormPass(dstTex, videoFrame, videoNormU, deferFlush);
  }

  function runVideoNormYuvPass(
    dstTex: GpuTextureHandle,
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

    surfacePool.discardPendingClearForTarget(textureTarget(dstTex));
    driver.runPlanarYuvNormPass(dstTex, yuv, videoNormYuvU, deferFlush);
  }

  function runImageNorm16Pass(
    dstTex: GpuTextureHandle,
    image16: DecodedImage16,
    cst: PictureCstPlan | null,
    forceOpaque: boolean,
    outputLinear = false,
    premultiplied = false,
  ): void {
    fillVideoNormUniforms(0, null, cst, forceOpaque, false, outputLinear, premultiplied ? 1 : 0, 0);
    surfacePool.discardPendingClearForTarget(textureTarget(dstTex));
    driver.runImageNorm16Pass(dstTex, image16, videoNormU);
  }

  function runGaussianBlurPass(
    outSurf: CompositorSurface,
    srcTex: GpuTextureHandle,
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
    surfacePool.flushPendingClear(srcTex);
    const target = surfTarget(outSurf);
    surfacePool.discardPendingClearForTarget(target);
    driver.runBuiltinFullscreenPass("gaussianBlur", target, blurU, [srcTex]);
  }

  function runBorderPass(
    outSurf: CompositorSurface,
    srcTex: GpuTextureHandle,
    region: PictureRect,
    bRef: PictureRect,
    bColor: readonly [number, number, number],
    width: number,
  ): void {
    borderU[0] = region.x; borderU[1] = region.y; borderU[2] = region.width; borderU[3] = region.height;
    borderU[4] = bRef.x; borderU[5] = bRef.y; borderU[6] = bRef.width; borderU[7] = bRef.height;
    borderU[8] = bColor[0]; borderU[9] = bColor[1]; borderU[10] = bColor[2]; borderU[11] = width;
    borderU[12] = outSurf.width; borderU[13] = outSurf.height; borderU[14] = 0; borderU[15] = 0;
    surfacePool.flushPendingClear(srcTex);
    const target = surfTarget(outSurf);
    surfacePool.discardPendingClearForTarget(target);
    driver.runBuiltinFullscreenPass("border", target, borderU, [srcTex]);
  }

  function runShadowCompPass(
    outSurf: CompositorSurface,
    srcTex: GpuTextureHandle,
    blurTex: GpuTextureHandle,
    region: PictureRect,
    sColor: readonly [number, number, number],
    shadowOpacity: number,
    ox: number,
    oy: number,
  ): void {
    shadowCompU[0] = region.x; shadowCompU[1] = region.y; shadowCompU[2] = region.width; shadowCompU[3] = region.height;
    shadowCompU[4] = sColor[0]; shadowCompU[5] = sColor[1]; shadowCompU[6] = sColor[2]; shadowCompU[7] = shadowOpacity;
    shadowCompU[8] = ox; shadowCompU[9] = oy; shadowCompU[10] = 0; shadowCompU[11] = 0;
    surfacePool.flushPendingClear(srcTex);
    surfacePool.flushPendingClear(blurTex);
    const target = surfTarget(outSurf);
    surfacePool.discardPendingClearForTarget(target);
    driver.runBuiltinFullscreenPass("shadowComp", target, shadowCompU, [srcTex, blurTex]);
  }

  function runDissolvePass(
    outSurf: CompositorSurface,
    srcA: GpuTextureHandle,
    srcB: GpuTextureHandle,
    progress: number,
  ): void {
    dissolveU[0] = progress; dissolveU[1] = 0; dissolveU[2] = 0; dissolveU[3] = 0;
    surfacePool.flushPendingClear(srcA);
    surfacePool.flushPendingClear(srcB);
    const target = surfTarget(outSurf);
    surfacePool.discardPendingClearForTarget(target);
    driver.runBuiltinFullscreenPass("dissolve", target, dissolveU, [srcA, srcB]);
  }

  function runAlphaMixPass(
    outSurf: CompositorSurface,
    contentTex: GpuTextureHandle,
    effectTex: GpuTextureHandle,
    matteTex: GpuTextureHandle,
    mode: number,
    invert: boolean,
    opacity: number,
    hasContent: boolean,
  ): void {
    matteU[0] = mode;
    matteU[1] = invert ? 1 : 0;
    matteU[2] = opacity;
    matteU[3] = hasContent ? 1 : 0;
    surfacePool.flushPendingClear(contentTex);
    surfacePool.flushPendingClear(effectTex);
    surfacePool.flushPendingClear(matteTex);
    const target = surfTarget(outSurf);
    surfacePool.discardPendingClearForTarget(target);
    driver.runBuiltinFullscreenPass("alphaMix", target, matteU, [contentTex, effectTex, matteTex]);
  }

  function runBlendPass(
    target: RenderTarget,
    backdropTex: GpuTextureHandle,
    layerTex: GpuTextureHandle,
    blendModeIndex: number,
    opacity: number,
    isFloat16: boolean,
    isLinear: boolean,
  ): void {
    blendU[0] = blendModeIndex;
    blendU[1] = opacity;
    blendU[2] = isFloat16 ? 1 : 0;
    blendU[3] = isLinear ? 1 : 0;
    surfacePool.flushPendingClear(backdropTex);
    surfacePool.flushPendingClear(layerTex);
    surfacePool.discardPendingClearForTarget(target);
    driver.runBuiltinFullscreenPass("blend", target, blendU, [backdropTex, layerTex]);
  }

  function runRgbTransferPass(
    outSurf: CompositorSurface,
    srcTex: GpuTextureHandle,
    lutTex: GpuTextureHandle,
    rowsTex: GpuTextureHandle,
    boundaryTex: GpuTextureHandle,
    rangesTex: GpuTextureHandle,
    uniformBytes: Uint8Array,
  ): void {
    surfacePool.flushPendingClear(srcTex);
    const target = surfTarget(outSurf);
    surfacePool.discardPendingClearForTarget(target);
    driver.runBuiltinFullscreenPass("rgbTransfer", target, uniformBytes, [srcTex, lutTex, rowsTex, boundaryTex, rangesTex]);
  }

  function runDetailBlurPass(
    outSurf: CompositorSurface,
    srcTex: GpuTextureHandle,
    stepX: number,
    stepY: number,
    unclamped: boolean,
  ): void {
    detailBlurU[0] = stepX;
    detailBlurU[1] = stepY;
    detailBlurU[2] = unclamped ? 1 : 0;
    detailBlurU[3] = 0;
    surfacePool.flushPendingClear(srcTex);
    const target = surfTarget(outSurf);
    surfacePool.discardPendingClearForTarget(target);
    driver.runBuiltinFullscreenPass("detailBlur", target, detailBlurU, [srcTex]);
  }

  function runDetailPass(
    outSurf: CompositorSurface,
    gradedTex: GpuTextureHandle,
    fineTex: GpuTextureHandle,
    coarseTex: GpuTextureHandle,
    uniformBytes: Uint8Array,
  ): void {
    surfacePool.flushPendingClear(gradedTex);
    surfacePool.flushPendingClear(fineTex);
    surfacePool.flushPendingClear(coarseTex);
    const target = surfTarget(outSurf);
    surfacePool.discardPendingClearForTarget(target);
    driver.runBuiltinFullscreenPass("detail", target, uniformBytes, [gradedTex, fineTex, coarseTex]);
  }

  function runOpticalFlowInterpPass(
    outSurf: CompositorSurface,
    texA: GpuTextureHandle,
    texB: GpuTextureHandle,
    flowTex: GpuTextureHandle,
    cutTex: GpuTextureHandle,
    alpha: number,
    invFlowW: number,
    invFlowH: number,
    isLinear: boolean,
  ): void {
    flowInterpU[0] = Math.max(0, Math.min(1, alpha));
    flowInterpU[1] = invFlowW;
    flowInterpU[2] = invFlowH;
    flowInterpU[3] = isLinear ? 1 : 0;
    surfacePool.flushPendingClear(texA);
    surfacePool.flushPendingClear(texB);
    surfacePool.flushPendingClear(flowTex);
    surfacePool.flushPendingClear(cutTex);
    const target = surfTarget(outSurf);
    surfacePool.discardPendingClearForTarget(target);
    driver.runBuiltinFullscreenPass("opticalFlowInterp", target, flowInterpU, [texA, texB, flowTex, cutTex]);
  }

  function runCustomFragmentPass(
    handle: CompiledCustomShaderHandle,
    outSurf: CompositorSurface,
    builtinsF32: Float32Array,
    textures: readonly GpuTextureHandle[],
    paramsBytes: Uint8Array | null,
  ): void {
    for (let i = 0; i < textures.length; i++) surfacePool.flushPendingClear(textures[i]);
    const target = surfTarget(outSurf);
    surfacePool.discardPendingClearForTarget(target);
    driver.runCustomFragmentPass(handle, target, builtinsF32, textures, paramsBytes);
  }

  function runCustomComputePass(
    handle: CompiledCustomShaderHandle,
    outSurf: CompositorSurface,
    builtinsF32: Float32Array,
    textures: readonly GpuTextureHandle[],
    paramsBytes: Uint8Array | null,
  ): void {
    for (let i = 0; i < textures.length; i++) surfacePool.flushPendingClear(textures[i]);
    surfacePool.discardPendingClearForTarget(surfTarget(outSurf));
    driver.runCustomComputePass(handle, outSurf.tex!, builtinsF32, textures, paramsBytes);
  }

  function presentExternalSource(source: CanvasImageSource | VideoFrame, outputDensity = 1): boolean {
    driver.assertAlive("presentExternalSource-enter");
    if (!source) return false;
    const s = source as {
      readonly displayWidth?: number;
      readonly codedWidth?: number;
      readonly width?: number;
      readonly displayHeight?: number;
      readonly codedHeight?: number;
      readonly height?: number;
    };
    const srcW = s.displayWidth || s.codedWidth || s.width || 0;
    const srcH = s.displayHeight || s.codedHeight || s.height || 0;
    if (srcW <= 0 || srcH <= 0) return false;
    const state = host.getState();
    const canvasW = state.canvas.width;
    const canvasH = state.canvas.height;
    const { pixelW, pixelH } = computeRootOutputDimensions(canvasW, canvasH, outputDensity);
    if (driver.info.brokenCanvasSwapchain) {
      driver.presentExternalToReadbackCanvas(source, pixelW, pixelH);
      return true;
    }
    driver.prepareScreenCanvas(pixelW, pixelH);
    const screenTarget = driver.acquireScreenTarget(pixelW, pixelH);
    const canvasRegion: PictureRect = { x: 0, y: 0, width: canvasW, height: canvasH };
    surfacePool.clearTarget(screenTarget, [0, 0, 0, 0]);
    const canImportExt = driver.info.capabilities.zeroCopyExternalVideo
      && typeof VideoFrame === "function"
      && source instanceof VideoFrame
      && isOpaqueVideoSource(source);
    if (canImportExt) {
      drawQuad(screenTarget, canvasRegion, pixelW, pixelH, null, canvasRegion, mat4Identity(), 1, null, 0, "none", null, 0, source as VideoFrame);
    } else {
      if (!externalUploadTex || externalUploadTex.width !== srcW || externalUploadTex.height !== srcH) {
        deleteExternalUploadTex();
        externalUploadTex = createUploadTexture(srcW, srcH, 1, {
          evict: () => deleteExternalUploadTex(),
        });
      } else {
        externalUploadTex.ledger.touch();
      }
      externalUploadTex.ledger.setPinned(true);
      try {
        driver.uploadExternalImage(externalUploadTex, source as VideoSourceLike, { opaque: isOpaqueVideoSource(source) });
        drawQuad(screenTarget, canvasRegion, pixelW, pixelH, externalUploadTex, canvasRegion, mat4Identity(), 1, null, 0, "none");
        flushEncoder();
      } finally {
        externalUploadTex.ledger.setPinned(false);
      }
    }
    driver.assertAlive("presentExternalSource-commit");
    return true;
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

  function dispose(): void {
    discardPendingEncoder();
    surfacePool.dispose();
    if (externalUploadTex) {
      externalUploadTex.destroy(true);
      externalUploadTex = null;
    }
    resolveCorrection.dispose();
    driver.dispose();
  }

  return {
    info: driver.info,
    capabilities: driver.info.capabilities,
    brokenCanvasSwapchain: driver.info.brokenCanvasSwapchain,
    brokenCopyExternalImage: driver.info.brokenCopyExternalImage,
    maxTexSize: driver.maxTexSize,
    maxCubeSize: driver.maxCubeSize,
    empty2dTex: driver.empty2dTex,
    emptyLutTex: driver.emptyLutTex,
    resolveCorrection,
    textureLedger: ledger.textureLedger,
    opticalFlow: driver.opticalFlow,
    currentFrameProvisional: false,
    rgbTransferBuf,
    rgbTransferF32,
    rgbTransferI32,
    rgbTransferU32,
    detailBuf,
    detailF32,
    detailU32,
    customBuiltinsU,
    stats,
    isAlive: () => driver.isAlive(),
    assertAlive: stage => driver.assertAlive(stage),
    reportGpuError: message => driver.reportError(message),
    consumeGpuError: stage => driver.consumeError(stage),
    runValidatedGpuWork: (label, fn) => driver.runValidatedWork(label, fn),
    packLutRgba16f,
    flushEncoder,
    discardPendingEncoder,
    beginFrame: () => surfacePool.beginFrame(),
    endFrame: () => surfacePool.endFrame(),
    acquireSurface: (w, h, region, fmt, mipmapped, storage) => surfacePool.acquireSurface(w, h, region, fmt, mipmapped, storage),
    releaseSurface: s => surfacePool.releaseSurface(s),
    clearSurfacePool: () => {
      surfacePool.clearSurfacePool();
      driver.onClearSurfacePool?.();
    },
    createTexture: desc => driver.createTexture(desc),
    createUploadTexture,
    uploadTextureData: (tex, data, layout) => driver.uploadTextureData(tex, data, layout),
    uploadTexture: (tex, source, opts) => {
      surfacePool.flushAllPendingClears();
      driver.uploadExternalImage(tex, source, opts);
    },
    copyTexture: (src, dst) => {
      surfacePool.flushPendingClear(src);
      surfacePool.discardPendingClearForTarget(textureTarget(dst));
      driver.copyTexture(src, dst);
    },
    clearTexture: (tex, rgba) => {
      surfacePool.discardPendingClearForTarget(textureTarget(tex));
      driver.clearTexture(tex, rgba);
    },
    generateMipmaps: tex => {
      if (tex.mipLevelCount <= 1 || !driver.isAlive()) return;
      surfacePool.flushPendingClear(tex);
      driver.generateMipmaps(tex);
    },
    clearTarget: (target, rgba) => surfacePool.clearTarget(target, rgba),
    flushPendingClear: tex => surfacePool.flushPendingClear(tex),
    flushPendingClearForTarget: target => surfacePool.flushPendingClearForTarget(target),
    flushAllPendingClears: () => surfacePool.flushAllPendingClears(),
    drawQuad,
    drawPoly3dColorBatch,
    drawPoly3dDepthBatch,
    runPackPass,
    runColorSpaceConvertPass,
    runVideoNormPass,
    runExternalVideoNormPass,
    runVideoNormYuvPass,
    runImageNorm16Pass,
    runGaussianBlurPass,
    runBorderPass,
    runShadowCompPass,
    runDissolvePass,
    runAlphaMixPass,
    runBlendPass,
    runRgbTransferPass,
    runDetailBlurPass,
    runDetailPass,
    runOpticalFlowInterpPass,
    compileCustomShader: desc => driver.compileCustomShader(desc),
    runCustomFragmentPass,
    runCustomComputePass,
    prepareScreenCanvas: (w, h) => driver.prepareScreenCanvas(w, h),
    acquireScreenTarget: (w, h) => driver.acquireScreenTarget(w, h),
    presentTextureViaReadback: (tex, w, h, unpremultiply, signal) => {
      surfacePool.flushPendingClear(tex);
      surfacePool.flushAllPendingClears();
      return driver.presentTextureViaReadback(tex, w, h, unpremultiply, signal);
    },
    presentExternalSource,
    renderSurfaceToInputCanvas: (ownerNodeId, key, surface, encodeSrgb, materializeExternal, signal) => {
      if (surface.tex) surfacePool.flushPendingClear(surface.tex);
      return driver.renderSurfaceToInputCanvas(
        ownerNodeId,
        key,
        surface,
        encodeSrgb,
        Boolean(surface.externalSource && needsUndoBt709Apple(surface.externalSource)),
        materializeExternal,
        () => { stats.canvasInputCpuReadbacks += 1; },
        signal,
      );
    },
    pruneInputCanvases: ownerNodeId => driver.pruneInputCanvases(ownerNodeId),
    pruneInputCanvasesNotIn: liveNodeIds => driver.pruneInputCanvasesNotIn(liveNodeIds),
    clearInputCanvases: () => driver.clearInputCanvases(),
    startPackedReadback: (slotIndex, srcTex, spec) => {
      surfacePool.flushPendingClear(srcTex);
      surfacePool.flushAllPendingClears();
      driver.startPackedReadback(slotIndex, srcTex, spec);
    },
    readPackedSlot: (slotIndex, dst, signal) => driver.readPackedSlot(slotIndex, dst, signal),
    discardPackedSlot: slotIndex => driver.discardPackedSlot(slotIndex),
    getOutputCanvas: () => driver.getOutputCanvas(),
    isCpuReadbackOutput: () => driver.isCpuReadbackOutput(),
    waitSubmittedWorkDone: async () => {
      flushEncoder();
      await driver.waitSubmittedWorkDone();
    },
    getGpuInfo: () => driver.info,
    resetRenderStats,
    getRenderStats: () => ({ ...stats }),
    dispose,
  };
}
