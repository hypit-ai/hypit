import type { PictureInterpretation, VideoPackedAlpha } from "@hypit/media";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import type {
  PictureAnimatedTrack,
  PictureBlendMode,
  PictureOutset,
  PictureSpatialEvaluation,
  PictureUniformValue,
  PictureCompositorNode,
} from "../../gpu-compositor.js";
import type { PictureRect } from "../../picture-space.js";
import type { PictureProgramState, PictureProgramVideoSourceState } from "../../program.js";
import type { PictureLinearRgbTransfer, PictureDetail, PictureRgbCorrection } from "../../rgb-transfer.js";
import type { PictureTemporalSemantics } from "../../types.js";
import type { PictureCompositorHandle } from "../display-surface.js";
import type { TimeMapEvaluator } from "../time-map-eval.js";
import type { GpuTexture, GpuTextureFormat, GpuTextureView } from "../webgpu-types.js";

/** Shared types for the modular WebGPU browser compositor. */

export const OFFSCREEN_FORMAT = "rgba8unorm" as const;
export const FLOAT16_FORMAT = "rgba16float" as const;
export type OffscreenSurfaceFormat = typeof OFFSCREEN_FORMAT | typeof FLOAT16_FORMAT;

export type DeviceLostError = Error & { code: string };

export function createDeviceLostError(stage?: string): DeviceLostError {
  const err = new Error("WebGPU device lost" + (stage ? " (" + stage + ")" : "") + ".") as DeviceLostError;
  err.code = "GPU_DEVICE_LOST";
  return err;
}

/**
 * Ref-counted standalone WebGPU texture detached from a hardware VideoDecoder's DPB pool.
 * Allows multi-frame video caches (reverse playback, echo, frame-blend) to retain decoded frames
 * in general VRAM under an explicit byte budget without pinning hardware decoder output surfaces.
 */
export type DetachedGpuVideoFrame = {
  readonly kind: "gpu-texture";
  readonly texture: GpuTexture;
  readonly view: GpuTextureView;
  readonly format: OffscreenSurfaceFormat;
  readonly width: number;
  readonly height: number;
  readonly timestamp: number;
  readonly byteSize: number;
  readonly opaque: boolean;
  readonly colorSpace: VideoColorSpaceInit | undefined;
  retain(): DetachedGpuVideoFrame;
  close(): void;
};

export function isDetachedGpuVideoFrame(value: unknown): value is DetachedGpuVideoFrame {
  return value !== null
    && typeof value === "object"
    && (value as { readonly kind?: unknown }).kind === "gpu-texture";
}

export type VideoSourceLike =
  | VideoFrame
  | OffscreenCanvas
  | ImageBitmap
  | DetachedGpuVideoFrame;

export type VideoFrameSlot = {
  readonly source: VideoSourceLike | null;
  readonly secondarySource?: VideoSourceLike | null;
  readonly blendAlpha?: number;
  readonly origin: "coded" | "normalized";
  readonly interpretation?: PictureProgramVideoSourceState["interpretation"];
  readonly packedAlpha?: VideoPackedAlpha | undefined;
};

export type RuntimeVideoEntry = {
  readonly id: string;
  readonly url: string;
  readonly transport: PictureProgramVideoSourceState["transport"];
  readonly streamIndex: number;
  readonly presentationStart: ExactTemporalValue;
  readonly interpretation: PictureProgramVideoSourceState["interpretation"];
  readonly frames: PictureProgramVideoSourceState["frames"];
  readonly reconstruction?: "sided" | "nearest" | "frame-blend";
  readonly packedAlpha?: VideoPackedAlpha | undefined;
  currentFrameSource: VideoSourceLike | null;
  currentSecondarySource: VideoSourceLike | null;
  currentBlendAlpha: number;
  currentFrameOrigin: "coded" | "normalized";
  activeInterpretation: PictureProgramVideoSourceState["interpretation"] | undefined;
  activePackedAlpha: VideoPackedAlpha | undefined;
  frameSources: Map<number, VideoFrameSlot> | null;
};

export type SpriteTransformSpec = {
  readonly tx?: number;
  readonly ty?: number;
  readonly sx?: number;
  readonly sy?: number;
  readonly rotateDeg?: number;
  readonly skewXDeg?: number;
  readonly skewYDeg?: number;
  readonly originX?: number;
  readonly originY?: number;
};

export type SpriteCommand = SpriteTransformSpec & {
  readonly id: string;
  readonly opacity?: number;
  readonly clipInset?: readonly [number, number, number, number];
};

export type SpriteDrawResult =
  | readonly SpriteCommand[]
  | {
      readonly sprites?: readonly SpriteCommand[];
      readonly opacity?: number;
      readonly transform?: SpriteTransformSpec;
    };

export type SpriteAtlasItem = {
  readonly id: string;
  readonly rect: PictureRect;
  readonly pad?: Partial<PictureOutset>;
  readonly paint: (ctx: OffscreenCanvasRenderingContext2D, density: number) => void;
};

export type SpriteAtlasPlan = {
  readonly key: string;
  readonly items: readonly SpriteAtlasItem[];
};

export type RuntimeVisualEntry = {
  readonly id: string;
  readonly sourceTime?: number;
  readonly controls?: Readonly<Record<string, number>>;
  readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>>;
  readonly temporal?: PictureTemporalSemantics;
  readonly outset?: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number };
  readonly canvas?: OffscreenCanvas;
  canvas2dContext?: OffscreenCanvasRenderingContext2D | null;
  ready: boolean;
  state?: "preparing" | "ready" | "failed";
  error?: unknown;
  readyPromise?: Promise<void>;
  currentFrame?: number;
  currentInputs?: Map<string, CanvasImageSource> | null;
  lastTimeSec?: number;
  atlas?: () => SpriteAtlasPlan | null;
  draw?: (time: ExactTemporalValue, ctx: CanvasLeafRenderContext) => SpriteDrawResult | null;
  render?: (time: ExactTemporalValue, density: number, ctx: CanvasLeafRenderContext) => boolean | void;
  seek?: (time: ExactTemporalValue) => void;
  captureState?: () => unknown;
  restoreState?: (snapshot: unknown) => void;
};

export type CanvasLeafRenderContext = {
  readonly frame: number;
  readonly density: number;
  readonly outset: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number };
  readonly input: (name: string) => CanvasImageSource | null;
  readonly param: <T = unknown>(name: string, fallback?: T) => T;
  readonly paramTangent: (name: string) => readonly number[] | null;
};

export type LutTableEntry = {
  readonly size: number;
  readonly minimum: readonly [number, number, number];
  readonly maximum: readonly [number, number, number];
  rgb: string | Float32Array;
};

export type RgbTransferEntry = PictureProgramState["document"]["transfers"][number];

export type RgbTransferOverride = {
  readonly linear?: PictureLinearRgbTransfer | null;
  readonly correction?: PictureRgbCorrection | null;
  readonly detail?: PictureDetail | null;
  readonly lutAmount?: number;
};

export type UploadTextureEntry = {
  readonly tex: GpuTexture;
  readonly view: GpuTextureView;
  readonly width: number;
  readonly height: number;
  readonly mipLevelCount?: number;
  format?: OffscreenSurfaceFormat;
  key?: string | null;
};

export type CompositorSurface = {
  readonly tex: GpuTexture | null;
  readonly view?: GpuTextureView | null;
  readonly renderView?: GpuTextureView | null;
  readonly externalSource?: VideoFrame | null;
  readonly uvRot?: number;
  readonly width: number;
  readonly height: number;
  readonly mipLevelCount?: number;
  readonly format?: OffscreenSurfaceFormat;
  readonly bytes?: number;
  region: PictureRect;
  readonly pooled: boolean;
  __consumeDag?: () => void;
};

export type RenderTarget = {
  readonly tex: GpuTexture | null;
  readonly view: GpuTextureView;
  readonly format: GpuTextureFormat;
  readonly isScreen: boolean;
};

export type CompositorNodeOverride =
  | { readonly node: string; readonly kind: "remap"; readonly matrix?: readonly number[]; readonly opacity?: number }
  | { readonly node: string; readonly kind: "crop"; readonly rect: PictureRect }
  | {
      readonly node: string;
      readonly kind: "spatial";
      readonly transform?: readonly number[];
      readonly opacity?: number;
      readonly clip?: PictureRect | "reference" | null;
      readonly clipRadius?: number;
    }
  | { readonly node: string; readonly kind: "box"; readonly opacity?: number; readonly blendMode?: PictureBlendMode }
  | {
      readonly node: string;
      readonly kind: "rgb-transfer";
      readonly linear?: PictureLinearRgbTransfer | null;
      readonly correction?: PictureRgbCorrection | null;
      readonly detail?: PictureDetail | null;
      readonly lutAmount?: number;
    }
  | { readonly node: string; readonly kind: "blur"; readonly radius: number }
  | { readonly node: string; readonly kind: "border"; readonly color?: readonly [number, number, number]; readonly width?: number }
  | {
      readonly node: string;
      readonly kind: "shadow";
      readonly color?: readonly [number, number, number];
      readonly opacity?: number;
      readonly offset?: readonly [number, number];
      readonly blur?: number;
      readonly outset?: PictureOutset;
    }
  | { readonly node: string; readonly kind: "shader"; readonly uniforms?: Readonly<Record<string, PictureUniformValue>> };

export type CompositorPolicy = {
  readonly motionBlurSamplesCap?: number;
  readonly holdOnProvisional?: boolean;
  readonly nodeOverrides?: readonly CompositorNodeOverride[];
};

export type PackOutputRequest = {
  readonly alpha: "opaque" | "straight";
  readonly background?: string;
  readonly readbackSlot: 0 | 1;
  readonly format?: "rgba" | "nv12";
};

export type RenderFrameResult = {
  readonly hit: "miss" | "hold";
  readonly provisional: boolean;
  readonly cached: boolean;
  readonly presented: boolean;
};

export type PlatformGpuPolicies = {
  /** Software fallback on Linux (SwiftShader/llvmpipe) lacks a working WebGPU canvas swapchain. */
  readonly brokenCanvasSwapchain: boolean;
  /** Software fallback where GPU-to-GPU `copyExternalImageToTexture` is unreliable (Linux no-GPU). */
  readonly brokenCopyExternalImage: boolean;
  /**
   * Route 2D/WebGL `OffscreenCanvas`, `ImageBitmap` texture uploads, and `surfaceToInputCanvas`
   * bridges through CPU-backed (`willReadFrequently: true`) staging instead of WebGPU cross-API
   * shared images (`copyExternalImageToTexture` / WebGPU swapchain canvas -> 2D/WebGL `drawImage`).
   * Enabled on Windows (eliminates Chromium D3D12 cross-API shared-image leaks, including
   * +337.5 MB/200f on WebGPU->2D and +8.4 MB/ctx on WebGL2<->WebGPU) and Linux software-fallback
   * (`brokenCopyExternalImage`); disabled on macOS and Linux HW GPU (zero-copy).
   */
  readonly useCpuCanvasUpload: boolean;
  /**
   * Route `VideoFrame` uploads (`detachVideoFrame`, `materializeVideoSample`, `uploadTexture`,
   * `presentExternalSource`) through a CPU-backed 2D staging canvas + `device.queue.writeTexture`
   * instead of `device.importExternalTexture` / `device.queue.copyExternalImageToTexture`.
   * Enabled on Windows (eliminates Chromium D3D12 `importExternalTexture` +8.44 MiB shared-image
   * leaks that survive `VideoFrame.close()`, `VideoDecoder.close()`, and `worker.terminate()`) and
   * Linux software-fallback (`brokenCopyExternalImage`); disabled on macOS and Linux HW GPU (zero-copy).
   */
  readonly useCpuVideoUpload: boolean;
  /**
   * Route `VideoEncoder` input through GPU-packed BT.709 limited-range NV12 staging readback -> CPU `VideoFrame`.
   * Enabled on Windows (avoids Chromium `D3D12VideoEncodeAccelerator` GPU Shared Memory leaks) and Linux
   * software-fallback (`brokenCanvasSwapchain`); disabled on macOS and Linux HW GPU (zero-copy `VideoFrame(canvas)`).
   */
  readonly useCpuStagingEncode: boolean;
};

export type GpuInfo = {
  readonly backend: "webgpu";
  readonly vendor: string;
  readonly renderer: string;
  readonly hardwareAccelerated: boolean;
  readonly brokenCanvasSwapchain: boolean;
  readonly brokenCopyExternalImage: boolean;
};

export type CompositorRenderStats = {
  readonly leafRasterizations: number;
  readonly float16Surfaces: number;
  readonly canvasInputCpuReadbacks: number;
  readonly temporalShutterFastDraws: number;
  readonly temporalShutterBypassed: number;
  readonly temporalInvariantHits: number;
  readonly space3dFastDraws: number;
  readonly space3dBspDraws: number;
  readonly fusedColorTransferPasses: number;
  readonly fusedClearPasses: number;
  readonly directSurfaceHandoffs: number;
  readonly builtinEvaluatorCalls: number;
};

export type RuntimeCompositorNode = PictureCompositorNode & {
  __currentFrame?: number;
  readonly opacity?: number;
  readonly stateOverride?: Partial<PictureSpatialEvaluation>;
  readonly transferOverride?: RgbTransferOverride;
  readonly uniformsOverride?: Readonly<Record<string, PictureUniformValue>>;
};

export type CompositorHostDeps = {
  readonly getState: () => PictureProgramState;
  readonly getOutputFrames: () => readonly number[] | null;
  readonly getRgbTransfers: () => readonly RgbTransferEntry[];
  readonly getLutTables: () => LutTableEntry[];
  readonly getVideosById: () => Map<string, RuntimeVideoEntry>;
  readonly getRendersById: () => Map<string, RuntimeVisualEntry>;
  readonly getImageBitmap: (nodeId: string, node: { readonly url: string; readonly picture?: PictureInterpretation }) => { readonly bitmap: ImageBitmap; readonly url: string } | null;
  readonly getFontCatalogKey: () => string;
  readonly waitForFrame: <T>(promise: Promise<T>, signal?: AbortSignal) => Promise<T>;
  readonly programmeFrameAt: (index: number) => number;
  readonly nearestSlot: (programmeFrame: number) => number;
  readonly grainFrameAt: (index: number) => number;
  readonly timeEval: TimeMapEvaluator;
  readonly readTime: (value: ExactTemporalValue) => ExactTemporalValue;
  readonly seconds: (value: ExactTemporalValue) => number;
  readonly formatComponentError: (
    entry: { readonly id?: string } | undefined,
    stage: "setup" | "prepare" | "render",
    error: unknown,
    frame?: number,
  ) => unknown;
};

export type PictureCompositor = Omit<
  PictureCompositorHandle,
  "platformPolicies" | "getGpuInfo" | "renderFrame" | "readPackedSlot" | "readPackedSlotToVideoFrame" | "discardPackedSlot" | "getRenderStats" | "detachVideoFrame" | "clearSurfacePool"
> & {
  readonly epoch: number;
  readonly platformPolicies: PlatformGpuPolicies;
  getGpuInfo(): GpuInfo;
  detachVideoFrame(frame: VideoFrame): DetachedGpuVideoFrame | null;
  clearSurfacePool(releaseCachedAssets?: boolean): void;
  renderFrame(
    frame: number,
    signal: AbortSignal | undefined,
    outputDensity?: number,
    policy?: CompositorPolicy | null,
    presentToScreen?: boolean,
    overrideTargetSurf?: CompositorSurface | null,
    overrideBgRgba?: readonly [number, number, number, number] | null,
    packOutput?: PackOutputRequest | null,
  ): Promise<RenderFrameResult>;
  readPackedSlot(slotIndex: 0 | 1, dst: Uint8Array, signal?: AbortSignal): Promise<number>;
  readPackedSlotToVideoFrame(
    slotIndex: 0 | 1,
    timestamp: number,
    duration: number,
    convertToI420: boolean,
    signal?: AbortSignal,
  ): Promise<VideoFrame>;
  discardPackedSlot(slotIndex: 0 | 1): void;
  getRenderStats(): CompositorRenderStats;
};
