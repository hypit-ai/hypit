import type { BuiltinFullPipelineName } from "../../builtin-pipeline-specs.js";
import type { PictureSamplerSpec } from "../../gpu-compositor.js";
import type { WgslParamsLayout } from "../../wgsl-params.js";
import type { GpuTextureFormat, TextureLedgerHandle } from "./gpu-ledger.js";
import type {
  CompositorSurface,
  DecodedImage16,
  GpuInfo,
  OffscreenSurfaceFormat,
  PlanarYuvFrame,
  VideoSourceLike,
} from "./types.js";

/**
 * Layer 3 minimal thin GPU driver contract isolating shared compositor logic
 * from concrete backend implementations (`backends/webgpu`, `backends/webgl2`).
 *
 * ZERO WebGPU or WebGL concrete API types may appear in this file.
 */

export type BlitBlendMode = "over" | "add" | "max" | "none";

export type VideoColorRemap = {
  readonly matrix: Float32Array;
  readonly offset: Float32Array;
};

export type PictureCstPlan = {
  readonly transferId: number;
  readonly gamutMatrix: Float32Array;
};

export type GpuTextureHandle = {
  readonly width: number;
  readonly height: number;
  readonly depthOrArrayLayers: number;
  readonly dimension: "2d" | "3d";
  readonly format: GpuTextureFormat;
  readonly mipLevelCount: number;
  readonly storage: boolean;
  readonly bytes: number;
  readonly ledger: TextureLedgerHandle;
  destroy(immediate?: boolean): void;
};

export type CreateGpuTextureDesc = {
  readonly width: number;
  readonly height: number;
  readonly depthOrArrayLayers?: number;
  readonly dimension?: "2d" | "3d";
  readonly format: GpuTextureFormat;
  readonly mipLevelCount?: number;
  readonly renderTarget?: boolean;
  readonly storage?: boolean;
  readonly copySrc?: boolean;
  readonly copyDst?: boolean;
  /** Hint for WebGL 2 non-filtering textures (e.g. `r32float`/`rgba32float` lookup tables). Defaults to true for float/unorm formats. */
  readonly filterable?: boolean;
  readonly pinned?: boolean;
  readonly evict?: () => void;
};

export type GpuRenderTarget =
  | {
      readonly kind: "texture";
      readonly tex: GpuTextureHandle;
      readonly format: GpuTextureFormat;
      readonly width: number;
      readonly height: number;
      readonly isScreen: false;
    }
  | {
      readonly kind: "screen";
      readonly tex: GpuTextureHandle | null;
      readonly format: GpuTextureFormat;
      readonly width: number;
      readonly height: number;
      readonly isScreen: true;
    };

export type CompiledCustomShaderHandle = {
  readonly kind: "fragment" | "compute";
  readonly sortedNames: readonly string[];
  readonly sortedSamplerNames: readonly string[];
  readonly samplerSpecs: readonly PictureSamplerSpec[];
  readonly workgroupSize?: readonly [number, number];
  readonly usesSpatialVelocity: boolean;
  readonly layout: WgslParamsLayout | null;
  readonly scratchBuf: ArrayBuffer | null;
  validatedRun: boolean;
};

export type CompileCustomShaderDesc = {
  readonly kind: "fragment" | "compute";
  readonly label: string;
  readonly failurePrefix: string;
  readonly code: string;
  readonly headerLineCount: number;
  readonly sortedNames: readonly string[];
  readonly sortedSamplerNames: readonly string[];
  readonly samplerSpecs: readonly PictureSamplerSpec[];
  readonly workgroupSize?: readonly [number, number];
  readonly usesSpatialVelocity: boolean;
  readonly layout: WgslParamsLayout | null;
  readonly format: OffscreenSurfaceFormat;
};

export type Poly3dDrawBatchItem = {
  readonly firstVert: number;
  readonly vertCount: number;
  readonly tex: GpuTextureHandle;
  readonly opacity: number;
  readonly edgeAa: boolean;
  readonly blendModeIndex: number;
};

export type OpticalFlowKernelKind =
  | "feat"
  | "pyrDown"
  | "coarse"
  | "median"
  | "refine"
  | "smooth"
  | "cutMetric"
  | "cutCombine"
  | "velCombine"
  | "velTileMax"
  | "velNeighborMax";

export type OpticalFlowDriver = {
  precompile(formats?: readonly OffscreenSurfaceFormat[]): Promise<void>;
  beginBatch(label?: string): void;
  flushBatch(): void;
  dispatch(
    kernel: OpticalFlowKernelKind,
    dst: GpuTextureHandle,
    uniforms: Float32Array,
    inputs: readonly GpuTextureHandle[],
    extra?: { readonly workgroupsX?: number; readonly workgroupsY?: number; readonly tileSize?: number },
  ): void;
};

export type PackedReadbackFinishSpec = {
  readonly width: number;
  readonly height: number;
  readonly bgRgba: readonly [number, number, number, number];
  readonly alphaMode: number;
  readonly encodeSrgb: boolean;
  readonly displayTransform: number;
  readonly bitDepth: 8 | 16;
  readonly ditherStep: number;
};

export type RootScreenFinishSpec = {
  readonly rootIsLinear: boolean;
  readonly bgRgba: readonly [number, number, number, number];
  readonly workingBgRgba: readonly [number, number, number, number];
  readonly alphaMode: "opaque" | "straight";
  readonly displayTransform: number;
  readonly ditherStep8: number;
};

export type GpuDriver = {
  readonly info: GpuInfo;
  readonly maxTexSize: number;
  readonly maxCubeSize: number;
  readonly empty2dTex: GpuTextureHandle;
  readonly emptyLutTex: GpuTextureHandle;
  readonly opticalFlow: OpticalFlowDriver;

  // 1. Lifecycle, synchronization & error contract
  isAlive(): boolean;
  assertAlive(stage: string): void;
  reportError(message: string): void;
  consumeError(stage: string): void;
  runValidatedWork(label: string, fn: () => void): Promise<void>;
  flush(): void;
  discardPending(): void;
  waitSubmittedWorkDone(): Promise<void>;
  dispose(): void;

  // 2. Opaque texture & upload primitives (all tracked in shared GpuTextureLedger)
  createTexture(desc: CreateGpuTextureDesc): GpuTextureHandle;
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
  uploadExternalImage(
    tex: GpuTextureHandle,
    source: VideoSourceLike,
    opts?: { readonly opaque?: boolean; readonly premultiplied?: boolean },
  ): void;
  copyTexture(src: GpuTextureHandle, dst: GpuTextureHandle): void;
  clearTexture(tex: GpuTextureHandle, rgba: readonly [number, number, number, number]): void;
  clearScreenTarget(target: GpuRenderTarget, rgba: readonly [number, number, number, number]): void;
  generateMipmaps(tex: GpuTextureHandle): void;

  // 3. Universal drawing & custom shader primitives
  runBuiltinFullscreenPass(
    name: BuiltinFullPipelineName,
    target: GpuRenderTarget,
    uniformBytes: Uint8Array | Float32Array | null,
    textures: readonly GpuTextureHandle[],
  ): void;
  drawBlitQuad(
    target: GpuRenderTarget,
    uniformFloats: Float32Array,
    srcTex: GpuTextureHandle | null,
    opts: {
      readonly blendMode: BlitBlendMode;
      readonly nearest: boolean;
      readonly externalVideoFrame: VideoFrame | null;
      readonly pendingClear: readonly [number, number, number, number] | null;
    },
  ): void;
  drawPoly3dColorBatch(
    target: GpuRenderTarget,
    vertexFloats: Float32Array,
    vpMatrix: ArrayLike<number>,
    items: readonly Poly3dDrawBatchItem[],
    isLinear: boolean,
    pendingClear: readonly [number, number, number, number] | null,
    acquireScratchSurface: () => GpuTextureHandle,
    releaseScratchSurface: (tex: GpuTextureHandle) => void,
  ): void;
  drawPoly3dDepthBatch(
    target: GpuRenderTarget,
    vertexFloats: Float32Array,
    vpMatrix: ArrayLike<number>,
    camPos: readonly [number, number, number],
    near: number,
    forward: readonly [number, number, number],
    far: number,
    items: readonly Poly3dDrawBatchItem[],
    pendingClear: readonly [number, number, number, number] | null,
  ): void;
  compileCustomShader(desc: CompileCustomShaderDesc): Promise<CompiledCustomShaderHandle>;
  runCustomFragmentPass(
    handle: CompiledCustomShaderHandle,
    target: GpuRenderTarget,
    builtinsF32: Float32Array,
    textures: readonly GpuTextureHandle[],
    paramsBytes: Uint8Array | null,
  ): void;
  runCustomComputePass(
    handle: CompiledCustomShaderHandle,
    dstTex: GpuTextureHandle,
    builtinsF32: Float32Array,
    textures: readonly GpuTextureHandle[],
    paramsBytes: Uint8Array | null,
  ): void;

  // 4. Video / integer plane ingestion fast paths
  runExternalVideoNormPass(
    dstTex: GpuTextureHandle,
    videoFrame: VideoFrame,
    uniformFloats: Float32Array,
    deferFlush: boolean,
  ): void;
  runPlanarYuvNormPass(
    dstTex: GpuTextureHandle,
    yuv: PlanarYuvFrame,
    uniformFloats: Float32Array,
    deferFlush: boolean,
  ): void;
  runImageNorm16Pass(
    dstTex: GpuTextureHandle,
    image16: DecodedImage16,
    uniformFloats: Float32Array,
  ): void;

  // 5. Screen presentation, canvas-leaf input handoff, and double-buffered readback
  prepareScreenCanvas(width: number, height: number): void;
  acquireScreenTarget(width: number, height: number): GpuRenderTarget;
  presentTextureViaReadback(
    tex: GpuTextureHandle,
    width: number,
    height: number,
    unpremultiply: boolean,
    signal?: AbortSignal,
  ): Promise<void>;
  presentExternalToReadbackCanvas(source: CanvasImageSource | VideoFrame, width: number, height: number): void;
  renderSurfaceToInputCanvas(
    ownerNodeId: string,
    key: string,
    surface: CompositorSurface,
    encodeSrgb: boolean,
    undoBt709Apple: boolean,
    materializeExternal: (surf: CompositorSurface) => CompositorSurface,
    onCpuReadback: () => void,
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
  /** Notify driver before a texture is returned to the pool or cleared so active render passes referencing it end cleanly. */
  notifyTextureReleasing?(tex: GpuTextureHandle): void;
  /** Optional driver hook when `clearSurfacePool()` runs (e.g. shrink scratch upload canvas). */
  onClearSurfacePool?(): void;
};
