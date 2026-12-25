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
import type { PictureTimeMap } from "../../time-map.js";
import type { SampleInstant } from "../../temporal-footprint.js";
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

export type VideoSourceLike =
  | VideoFrame
  | OffscreenCanvas
  | ImageBitmap;

export type PlanarYuvFrame = {
  readonly format:
    | "I420P10" | "I420P12"
    | "I422P10" | "I422P12"
    | "I444P10" | "I444P12"
    | "P010"
    | "I420" | "I422" | "I444" | "NV12";
  readonly bitDepth: 8 | 10 | 12;
  readonly bitShift: 0 | 6;
  readonly biplanar: boolean;
  readonly width: number;
  readonly height: number;
  readonly chromaWidth: number;
  readonly chromaHeight: number;
  readonly bytesPerSample: 1 | 2;
  readonly buffer: Uint8Array;
  readonly planes: readonly { readonly offset: number; readonly stride: number }[];
};

export type DecodedImage16 = {
  readonly width: number;
  readonly height: number;
  readonly data: Uint16Array;
};

export type LoadedImageSource =
  | { readonly kind: "bitmap"; readonly bitmap: ImageBitmap; readonly url: string }
  | { readonly kind: "rgba16"; readonly image16: DecodedImage16; readonly url: string };

export type CachedVideoFrameHandle = {
  readonly key: string;
  readonly release: () => void;
};

export type BakeVideoFrameInput = {
  readonly key: string;
  readonly url: string;
  readonly source: VideoSourceLike | null;
  readonly planarYuv?: PlanarYuvFrame | null;
  readonly origin: "coded" | "normalized";
  readonly interpretation: PictureProgramVideoSourceState["interpretation"] | undefined;
  readonly packedAlpha: VideoPackedAlpha | undefined;
  readonly outputLinear: boolean;
  /** Optional lookahead frame retention horizon (e.g. reverse block-window prefill). */
  readonly retainFrames?: number;
};

export type VideoFrameSlot = {
  readonly progFrameKey: string;
  readonly shutterHostKey: string | null;
  readonly outputLinear: boolean;
  readonly source: VideoSourceLike | null;
  readonly secondarySource?: VideoSourceLike | null;
  readonly planarYuv?: PlanarYuvFrame | null;
  readonly secondaryPlanarYuv?: PlanarYuvFrame | null;
  readonly gpuCacheKey?: string | null;
  readonly secondaryGpuCacheKey?: string | null;
  readonly blendAlpha?: number;
  readonly origin: "coded" | "normalized";
  readonly interpretation: PictureProgramVideoSourceState["interpretation"];
  readonly packedAlpha?: VideoPackedAlpha | undefined;
  readonly contentToken: string;
  readonly primaryToken?: string;
  readonly secondaryToken?: string;
};

/** Exact canonical slot key isolating ProgrammeFrame rational, linear working space, and shutter host context. */
export function videoSlotKey(
  progFrameKey: string,
  outputLinear: boolean,
  shutterHostKey: string | null = null,
): string {
  return `${progFrameKey}|${outputLinear ? 1 : 0}|${shutterHostKey ?? ""}`;
}

export type RuntimeVideoEntry = {
  readonly id: string;
  readonly url: string;
  readonly transport: PictureProgramVideoSourceState["transport"];
  readonly streamIndex: number;
  readonly presentationStart: ExactTemporalValue;
  readonly interpretation: PictureProgramVideoSourceState["interpretation"];
  readonly usage: PictureProgramVideoSourceState["usage"];
  readonly sourceTime: PictureTimeMap;
  readonly sourceFrameRate?: PictureProgramVideoSourceState["sourceFrameRate"];
  readonly reconstruction?: "sided" | "nearest" | "frame-blend" | "optical-flow";
  readonly packedAlpha?: VideoPackedAlpha | undefined;
  currentFrameSubframeVarying: boolean;
  resolvedSlots: Map<string, VideoFrameSlot> | null;
};

export function lookupVideoFrameSlot(
  entry: RuntimeVideoEntry,
  instant: SampleInstant,
  outputLinear: boolean,
): VideoFrameSlot | null {
  const slots = entry.resolvedSlots;
  if (!slots) return null;
  const hostKey = instant.shutterHost?.key ?? null;
  return slots.get(videoSlotKey(instant.key, outputLinear, hostKey)) ?? null;
}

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
  ready: boolean;
  state?: "preparing" | "ready" | "failed";
  error?: unknown;
  readyPromise?: Promise<void>;
  currentFrame?: number;
  activeInstant?: SampleInstant | undefined;
  currentInputs?: Map<string, CanvasImageSource> | null;
  lastTimeSec?: number;
  lastProgFrame?: number;
  lastFullHistoryValid?: boolean;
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
  readonly storage?: boolean;
  readonly bytes?: number;
  region: PictureRect;
  readonly pooled: boolean;
  readonly immutable?: boolean;
  contentToken: string;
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
  | {
      readonly node: string;
      readonly kind: "shader";
      readonly uniforms?: Readonly<Record<string, PictureUniformValue>>;
      readonly outset?: PictureOutset | null;
      readonly inputMargin?: PictureOutset | null;
    };

export type CompositorPolicy = {
  readonly motionBlurSamplesCap?: number;
  readonly holdOnProvisional?: boolean;
  readonly nodeOverrides?: readonly CompositorNodeOverride[];
};

export type PackOutputRequest = {
  readonly alpha: "opaque" | "straight";
  readonly bitDepth: 8 | 16;
  readonly background?: string;
  readonly readbackSlot: 0 | 1;
};

export type RenderFrameResult = {
  readonly hit: "miss" | "hold";
  readonly provisional: boolean;
  readonly cached: boolean;
  readonly presented: boolean;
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
  readonly opacity?: number;
  readonly stateOverride?: Partial<PictureSpatialEvaluation>;
  readonly transferOverride?: RgbTransferOverride;
  readonly uniformsOverride?: Readonly<Record<string, PictureUniformValue>>;
};

export type CompositorHostDeps = {
  readonly getState: () => PictureProgramState;
  readonly getRgbTransfers: () => readonly RgbTransferEntry[];
  readonly getLutTables: () => LutTableEntry[];
  readonly getVideosById: () => Map<string, RuntimeVideoEntry>;
  readonly getRendersById: () => Map<string, RuntimeVisualEntry>;
  readonly getImageBitmap: (nodeId: string, node: { readonly url: string; readonly picture?: PictureInterpretation }) => LoadedImageSource | null;
  readonly getFontCatalogKey: () => string;
  readonly waitForFrame: <T>(promise: Promise<T>, signal?: AbortSignal) => Promise<T>;
  readonly grainFrameAt: (progFrame: number) => number;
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
  "getGpuInfo" | "renderFrame" | "readPackedSlot" | "discardPackedSlot" | "getRenderStats" | "clearSurfacePool"
> & {
  readonly epoch: number;
  getGpuInfo(): GpuInfo;
  acquireCachedVideoFrame(key: string): CachedVideoFrameHandle | null;
  bakeVideoFrameToCache(input: BakeVideoFrameInput): CachedVideoFrameHandle | null;
  releaseCachedVideoFramesForUrl(url: string): void;
  clearVideoFrameCache(): void;
  getFeedbackPrerollStart(
    nodeId: string,
    targetFrame: number,
    prerollFrames: number,
    clipOriginFrame: number,
    policy?: CompositorPolicy | null,
    outputDensity?: number,
  ): number;
  getCanvasLeafPrerollStart(
    nodeId: string,
    targetFrame: number,
    prerollFrames: number,
    clipOriginFrame: number,
  ): number;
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
  discardPackedSlot(slotIndex: 0 | 1): void;
  getRenderStats(): CompositorRenderStats;
};
