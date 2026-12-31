import type { VideoImporter } from "./video-import.js";
import type {
  CompositorBackendKind,
  CompositorBackendPreference,
  HostGpuDriverInfo,
} from "../../backend-policy.js";
import type { PictureRect } from "../../picture-space.js";
import type { Mat4 } from "../../space-math.js";
import type { GpuTextureLedger, LedgerTextureFormat, TextureLedgerHandle } from "./gpu-ledger.js";
import type { SamplerRequest } from "./sampler-cache.js";
import type {
  CompositorSurface,
  DecodedImage16,
  GpuInfo,
  OffscreenSurfaceFormat,
  PlanarYuvFrame,
  RenderTarget,
  VideoSourceLike,
} from "./types.js";
import type { YuvPlaneViews } from "./yuv-scratch.js";

/**
 * Single authoritative thin hardware-primitive contract (`CompositorBackend`) shared by
 * `backends/webgpu/` and `backends/webgl2/`.
 *
 * Architectural invariant:
 * - Zero WebGPU / WebGL imports.
 * - Zero high-level business passes (no `runRgbTransferPass`, `runGaussianBlurPass`, `runDetailPass`, etc.).
 * - All business logic, WGSL shaders, and pass orchestration live ONCE in backend-agnostic upper modules.
 */

export type { CompositorBackendKind, CompositorBackendPreference, HostGpuDriverInfo };

export type BackendTextureFormat = LedgerTextureFormat;
export type BlitBlendMode = "over" | "add" | "max" | "none";
/** `drawQuad` source filter; `mip` is trilinear with anisotropy. */
export type BlitFilter = "mip" | "linear" | "nearest";

export type VideoColorRemap = {
  readonly matrix: Float32Array;
  readonly offset: Float32Array;
};

export type PictureCstPlan = {
  readonly transferId: number;
  readonly gamutMatrix: Float32Array;
};

/** Opaque backend texture handle (implemented by WebGPU or WebGL 2). */
export type BackendTexture = {
  readonly __brand?: "BackendTexture";
  readonly width: number;
  readonly height: number;
  readonly format: BackendTextureFormat;
  readonly mipLevelCount: number;
  readonly bytes: number;
  readonly view: BackendTextureView;
  readonly renderView: BackendTextureView | null;
  readonly ledger: TextureLedgerHandle;
  destroy(immediate?: boolean): void;
};

/** Opaque backend texture view handle. */
export type BackendTextureView = {
  readonly __brand?: "BackendTextureView";
};

/** Opaque compiled fullscreen fragment shader program. */
export type BackendFragmentProgram = {
  readonly __brand?: "BackendFragmentProgram";
  readonly label: string;
  readonly format: BackendTextureFormat;
  destroy?(): void;
};

/** Opaque compiled 3D polygon vertex+fragment shader program. */
export type BackendPoly3dProgram = {
  readonly __brand?: "BackendPoly3dProgram";
  readonly label: string;
  readonly format: BackendTextureFormat;
  destroy?(): void;
};

export type FragmentTextureBindingSpec = {
  readonly binding: number;
  readonly sampleType?: "float" | "unfilterable-float" | "uint";
  readonly dimension?: "2d" | "3d";
};

export type FragmentSamplerBindingSpec = {
  readonly binding: number;
  readonly spec: SamplerRequest;
};

export type FragmentProgramSpec = {
  readonly label: string;
  readonly wgsl: string;
  readonly vsEntry?: string;
  readonly fsEntry: string;
  readonly format: BackendTextureFormat;
  /** Optional WebGPU-only companion shader using `texture_external` for zero-copy VideoFrame binding. */
  readonly externalWgsl?: string;
  readonly externalTextureBinding?: number;
  readonly hasUniform0?: boolean;
  readonly hasUniform1?: boolean;
  readonly textures: readonly FragmentTextureBindingSpec[];
  readonly samplers?: readonly FragmentSamplerBindingSpec[];
  readonly blend?: BlitBlendMode;
  readonly headerLineCount?: number;
};

export type Poly3dProgramSpec = {
  readonly label: string;
  readonly wgsl: string;
  readonly vsEntry: string;
  readonly fsEntry: string;
  readonly format: BackendTextureFormat;
  readonly vertexStrideFloats: number;
  readonly attributes: readonly {
    readonly shaderLocation: number;
    readonly offsetFloats: number;
    readonly format: "float32x2" | "float32x3" | "float32x4";
  }[];
  readonly blend: BlitBlendMode;
};

export type FragmentTextureBindingValue =
  | { readonly binding: number; readonly view: BackendTextureView }
  | { readonly binding: number; readonly externalVideo: VideoFrame };

export type RunFragmentPassInput = {
  readonly program: BackendFragmentProgram;
  readonly target: RenderTarget;
  readonly width: number;
  readonly height: number;
  readonly uniforms0?: Float32Array | Uint8Array | null;
  readonly uniforms1?: Float32Array | Uint8Array | null;
  readonly textures: readonly FragmentTextureBindingValue[];
  readonly clear?: readonly [number, number, number, number] | null;
  readonly consumePendingClear?: boolean;
  /** When true, caller keeps any `externalVideo` VideoFrame open until `flush()` is called. */
  readonly deferFlush?: boolean;
};

export type Poly3dDrawCall = {
  readonly firstVert: number;
  readonly vertCount: number;
  readonly uniforms: Float32Array;
  readonly texture: BackendTextureView;
};

export type DrawPoly3dInput = {
  readonly program: BackendPoly3dProgram;
  readonly target: RenderTarget;
  readonly width: number;
  readonly height: number;
  readonly vertices: Float32Array;
  readonly items: readonly Poly3dDrawCall[];
  readonly clear?: readonly [number, number, number, number] | null;
  readonly consumePendingClear?: boolean;
};

export type CreatePersistentTextureInput = {
  readonly width: number;
  readonly height: number;
  readonly format: BackendTextureFormat;
  readonly mipLevelCount?: number;
  readonly dimension?: "2d" | "3d";
  readonly depthOrArrayLayers?: number;
  readonly renderable?: boolean;
  readonly pinned?: boolean;
  readonly evict?: () => void;
};

export type PackedReadbackParams = {
  readonly width: number;
  readonly height: number;
  readonly bgRgba: readonly [number, number, number, number];
  readonly alphaMode: number;
  readonly encodeSrgb: boolean;
  readonly displayTransform: number;
  readonly bitDepth: 8 | 16;
  readonly ditherStep: number;
};

export type PresentSurfaceOptions = {
  readonly width: number;
  readonly height: number;
  readonly region: PictureRect;
  readonly bgRgba: readonly [number, number, number, number];
  readonly workingBgRgba: readonly [number, number, number, number];
  readonly rootIsLinear: boolean;
  readonly straightAlpha: boolean;
  readonly displayTransform: number;
  readonly ditherStep8: number;
  readonly signal?: AbortSignal;
};

export type MutableCompositorRenderStats = {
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

/** Narrow runtime hooks provided by Layer 2 compositor into `backend-factory.ts`. */
export type CompositorBackendRuntimeHooks = {
  readonly getBudgetCanvasSpec: () => { readonly width: number; readonly height: number; readonly linear: boolean };
  readonly waitForAbortable: <T>(promise: Promise<T>, signal?: AbortSignal) => Promise<T>;
  readonly onFusedClear?: () => void;
  readonly onFloat16Surface?: () => void;
};

/** Narrow runtime hooks injected into Layer 4 drivers (includes Layer 2-owned `GpuTextureLedger`). */
export type BackendRuntimeDeps = CompositorBackendRuntimeHooks & {
  readonly textureLedger: GpuTextureLedger;
};

export type CreateSurfaceTextureInput = {
  readonly width: number;
  readonly height: number;
  readonly format: OffscreenSurfaceFormat;
  readonly mipLevelCount: number;
  readonly evict: () => void;
};

/** Opaque per-canvas GPU presentation target for zero-readback canvas-leaf input handoff. */
export type DirectCanvasTarget = {
  acquireTarget(width: number, height: number): RenderTarget;
  dispose(): void;
};

export type CompositorBackend = {
  readonly kind: CompositorBackendKind;
  readonly presentationFormat: BackendTextureFormat;
  readonly maxTexSize: number;
  readonly maxCubeSize: number;
  readonly hasFloat16Render: boolean;
  readonly requiresCpuReadbackPresentation: boolean;
  readonly textureLedger: GpuTextureLedger;
  readonly empty2dView: BackendTextureView;
  readonly emptyLutView: BackendTextureView;
  readonly emptyU16View: BackendTextureView;

  // 1. Lifecycle, frame & diagnostics
  isAlive(): boolean;
  assertAlive(stage?: string): void;
  needsExternalVideoBt709AppleUndo(source: VideoFrame): boolean;
  reportGpuError(message: string): void;
  consumeGpuError(stage?: string): void;
  runValidatedGpuWork<T>(label: string, fn: () => T): Promise<T>;
  beginFrame(rootWidth?: number, rootHeight?: number, linear?: boolean): void;
  endFrame(): void;
  flush(): void;
  discardPendingWork(): void;
  waitSubmittedWorkDone(): Promise<void>;
  getGpuInfo(): GpuInfo;
  dispose(): void;

  // 2. Surfaces, persistent textures & uploads
  acquireSurface(
    width: number,
    height: number,
    region: PictureRect,
    format?: OffscreenSurfaceFormat,
    mipmapped?: boolean,
  ): CompositorSurface;
  releaseSurface(surface: CompositorSurface): void;
  clearSurfacePool(): void;
  createPersistentTexture(input: CreatePersistentTextureInput): BackendTexture;
  uploadImage(
    tex: BackendTexture,
    source: VideoSourceLike,
    opts?: { readonly opaque?: boolean; readonly premultiplied?: boolean },
  ): void;
  importVideo: VideoImporter["importVideo"];
  releaseImportedVideo: VideoImporter["releaseImportedVideo"];
  uploadFloatData(tex: BackendTexture, data: Float32Array): void;
  uploadRgba16Data(tex: BackendTexture, data: Uint16Array): void;
  uploadLut3dData(tex: BackendTexture, size: number, rgba16fData: Uint16Array): void;
  uploadPlanarYuv(yuv: PlanarYuvFrame): YuvPlaneViews;
  generateMipmaps(target: CompositorSurface | BackendTexture): void;
  copySurface(src: CompositorSurface | BackendTexture, dst: CompositorSurface | BackendTexture): void;
  clearTarget(target: RenderTarget, rgba: readonly [number, number, number, number]): void;
  flushPendingClear(view: BackendTextureView | null | undefined): void;

  // 3. Compilation & drawing primitives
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
    /** Ignored for `externalSource`, which is always sampled linearly. */
    filter?: BlitFilter,
  ): void;

  // 4. Screen targets, RGBA8 readback primitive & Sink B packed readback
  acquireScreenTarget(pixelW: number, pixelH: number): RenderTarget | null;
  commitScreenPresentation(): void;
  createDirectCanvasTarget(canvas: OffscreenCanvas, width: number, height: number): DirectCanvasTarget | null;
  readSurfaceRgba8(surface: CompositorSurface, dst: Uint8ClampedArray, signal?: AbortSignal): Promise<void>;
  startPackedReadback(slotIndex: 0 | 1, srcView: BackendTextureView, params: PackedReadbackParams): void;
  readPackedSlot(slotIndex: 0 | 1, dst: Uint8Array, signal?: AbortSignal): Promise<number>;
  discardPackedSlot(slotIndex: 0 | 1): void;
};

/**
 * Raw Layer 4 hardware driver contract implemented by `backends/webgpu/` and `backends/webgl2/`.
 * Layer 2 (`backend-factory.ts`) owns `GpuTextureLedger` and `SurfacePool` and wraps this driver
 * into a complete `CompositorBackend`.
 */
export type CompositorBackendDriver = Omit<
  CompositorBackend,
  "textureLedger" | "beginFrame" | "endFrame" | "acquireSurface" | "releaseSurface" | "clearSurfacePool"
  | "importVideo" | "releaseImportedVideo"
> & {
  /** Shaders can sample a decoded frame directly. Read only by the video importer. */
  readonly bindsVideoFrames: boolean;
  /**
   * Reuse or allocate a persistent RGBA8 texture sized for this backend's upload API
   * (`visibleRect` storage pixels on WebGL 2, display-scaled pixels on WebGPU) and upload `source`.
   */
  uploadVideoToTexture(
    existing: BackendTexture | undefined,
    source: VideoSourceLike,
    opts: { readonly opaque: boolean; readonly premultiplied: boolean; readonly evict: () => void },
  ): BackendTexture;
  createSurfaceTexture(input: CreateSurfaceTextureInput): BackendTexture;
  onBeforeSurfaceRelease?(surface: CompositorSurface): void;
  onBeforeSurfacePoolClear?(): void;
  onDriverEndFrame?(): void;
};

export function isOpaqueVideoSource(source: unknown): boolean {
  if (!source || typeof source !== "object") return false;
  const s = source as { readonly format?: string };
  if (typeof s.format === "string") return !s.format.includes("A");
  return false;
}

export function surfView(s: CompositorSurface | null | undefined): BackendTextureView | null {
  if (!s) return null;
  return s.view ?? null;
}

export function surfTex(s: CompositorSurface | null | undefined): BackendTexture | null {
  if (!s || !s.tex) return null;
  return s.tex;
}

export function surfTarget(s: CompositorSurface): RenderTarget {
  const view = s.renderView ?? s.view;
  if (!view) throw new Error("Surface has no renderable texture view.");
  return {
    tex: s.tex,
    view,
    format: s.format ?? "rgba8unorm",
    isScreen: false,
  };
}

export function texTarget(t: BackendTexture): RenderTarget {
  return {
    tex: t,
    view: t.renderView ?? t.view,
    format: t.format,
    isScreen: false,
  };
}

/** Convert IEEE-754 float32 to IEEE-754 float16 (round-to-nearest-even) for `rgba16float` 3D LUT upload. */
const F32_SCRATCH = new Float32Array(1);
const U32_SCRATCH = new Uint32Array(F32_SCRATCH.buffer);

function float32ToFloat16(value: number): number {
  F32_SCRATCH[0] = value;
  const bits = U32_SCRATCH[0]!;
  const sign = (bits >>> 16) & 0x8000;
  let exp = ((bits >>> 23) & 0xff) - 127 + 15;
  let mant = bits & 0x007fffff;
  if (exp <= 0) {
    if (exp < -10) return sign;
    mant = (mant | 0x00800000) >>> (1 - exp);
    if ((mant & 0x00001000) !== 0) mant += 0x00002000;
    return sign | (mant >>> 13);
  }
  if (exp >= 31) {
    return sign | 0x7c00 | (mant !== 0 ? 0x0200 : 0);
  }
  if ((mant & 0x00001000) !== 0) {
    mant += 0x00002000;
    if ((mant & 0x00800000) !== 0) {
      mant = 0;
      exp += 1;
      if (exp >= 31) return sign | 0x7c00;
    }
  }
  return sign | (exp << 10) | (mant >>> 13);
}

/** Pack RGB Float32 3D LUT `[size^3 * 3]` into `rgba16float` `Uint16Array` `[size^3 * 4]`. */
export function packLutRgba16f(rgb: Float32Array, size: number): Uint16Array {
  const count = size * size * size;
  const out = new Uint16Array(count * 4);
  const oneHalf = 0x3c00;
  for (let i = 0; i < count; i++) {
    const si = i * 3;
    const di = i * 4;
    out[di] = float32ToFloat16(rgb[si]!);
    out[di + 1] = float32ToFloat16(rgb[si + 1]!);
    out[di + 2] = float32ToFloat16(rgb[si + 2]!);
    out[di + 3] = oneHalf;
  }
  return out;
}

export type { DecodedImage16 };
