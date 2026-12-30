import type { PictureInterpretation, VideoPackedAlpha } from "@hypit/media";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import type {
  PictureAnimatedTrack,
  PictureBlendMode,
  PictureNodeOverride,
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
import type { TimeMapEvaluator } from "../time-map-eval.js";
import type {
  BackendTexture,
  BackendTextureFormat,
  BackendTextureView,
  CompositorBackendKind,
} from "./backend-contract.js";

/** Shared backend-agnostic types for the modular browser compositor. */

export const OFFSCREEN_FORMAT = "rgba8unorm" as const;
export const FLOAT16_FORMAT = "rgba16float" as const;
export type OffscreenSurfaceFormat = typeof OFFSCREEN_FORMAT | typeof FLOAT16_FORMAT;

/** Format a render target actually gets: `rgba16float` needs float16 render support, otherwise `rgba8unorm`. */
export function renderableFormat<F extends string>(format: F, hasFloat16Render: boolean): F | typeof OFFSCREEN_FORMAT {
  return format === FLOAT16_FORMAT && !hasFloat16Render ? OFFSCREEN_FORMAT : format;
}

export type YuvColorMatrix = "bt601" | "bt709" | "bt2020nc";

/** Luma weights `(kr, kb)` of a YUV matrix; `kg = 1 - kr - kb`. */
export function yuvLumaWeights(matrix: YuvColorMatrix): { readonly kr: number; readonly kb: number } {
  if (matrix === "bt601") return { kr: 0.299, kb: 0.114 };
  if (matrix === "bt2020nc") return { kr: 0.2627, kb: 0.0593 };
  return { kr: 0.2126, kb: 0.0722 };
}

export type DeviceLostError = Error & { code: string };

export function createDeviceLostError(stage?: string): DeviceLostError {
  const err = new Error("GPU device lost" + (stage ? " (" + stage + ")" : "") + ".") as DeviceLostError;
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
  /** Optional idempotent hook returning `buffer` to the planar YUV scratch pool once uploaded. */
  readonly release?: () => void;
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
  readonly interpretation: PictureProgramVideoSourceState["interpretation"] | undefined;
  readonly packedAlpha: VideoPackedAlpha | undefined;
  readonly outputLinear: boolean;
  readonly maxEdge?: number | undefined;
  /** Optional lookahead frame retention horizon (e.g. reverse block-window prefill). */
  readonly retainFrames?: number;
  /** When true, caller keeps `source` open and will invoke `flushPendingWork()` before releasing it. */
  readonly deferFlush?: boolean;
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
  readonly interpretation: PictureProgramVideoSourceState["interpretation"];
  readonly packedAlpha?: VideoPackedAlpha | undefined;
  /** Longest side kept when the frame is copied. Smaller sources are untouched. */
  readonly maxEdge?: number | undefined;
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
  readonly streamIndex: number;
  readonly interpretation: PictureProgramVideoSourceState["interpretation"];
  readonly usage: PictureProgramVideoSourceState["usage"];
  readonly sourceTime: PictureTimeMap;
  readonly sourceFrameRate?: PictureProgramVideoSourceState["sourceFrameRate"];
  readonly reconstruction?: "nearest" | "frame-blend" | "optical-flow";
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
  controls?: Readonly<Record<string, number>> | undefined;
  animatedParams?: Readonly<Record<string, PictureAnimatedTrack>> | undefined;
  readonly temporal?: PictureTemporalSemantics;
  readonly outset?: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number };
  readonly canvas?: OffscreenCanvas;
  ready: boolean;
  state?: "preparing" | "ready" | "failed";
  error?: unknown;
  readyPromise?: Promise<void>;
  activeInstant?: SampleInstant | undefined;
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
  readonly tex: BackendTexture;
  readonly view: BackendTextureView;
  readonly width: number;
  readonly height: number;
  readonly mipLevelCount?: number;
  format?: OffscreenSurfaceFormat;
  key?: string | null;
};

export type CompositorSurface = {
  readonly tex: BackendTexture | null;
  readonly view?: BackendTextureView | null;
  readonly renderView?: BackendTextureView | null;
  readonly externalSource?: VideoFrame | null;
  readonly uvRot?: number;
  readonly width: number;
  readonly height: number;
  readonly mipLevelCount?: number;
  readonly format?: OffscreenSurfaceFormat;
  readonly bytes?: number;
  region: PictureRect;
  readonly pooled: boolean;
  readonly immutable?: boolean;
  contentToken: string;
  __consumeDag?: () => void;
};

export type RenderTarget = {
  readonly tex: BackendTexture | null;
  readonly view: BackendTextureView;
  readonly format: BackendTextureFormat;
  readonly isScreen: boolean;
};

export type CompositorPolicy = {
  readonly motionBlurSamplesCap?: number;
  /** Longest side at which video frames are kept on the GPU. */
  readonly maxVideoEdge?: number;
  /** Measure motion once per frame instead of once per shutter sample. */
  readonly motionPerFrame?: boolean;
  readonly holdOnProvisional?: boolean;
  readonly nodeOverrides?: readonly PictureNodeOverride[];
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
  readonly presented: boolean;
};

export type GpuInfo = {
  readonly backend: CompositorBackendKind;
  readonly backendReason?: string;
  readonly vendor: string;
  readonly architecture: string;
  readonly renderer: string;
  readonly hardwareAccelerated: boolean;
  readonly isFallbackAdapter: boolean;
  readonly constrainedGpu?: boolean;
  readonly requiresCpuReadbackPresentation?: boolean;
  readonly reservedWebGlContextSlots: number;
  readonly activeFramebuffers?: number;
};

export type GpuLedgerStats = {
  readonly totalBytes: number;
  readonly budgetBytes: number;
  readonly peakBytes: number;
  readonly pinnedBytes: number;
  readonly availableBytes: number;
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

export type SpatialStateOverride = {
  readonly transform?: readonly number[] | null;
  readonly opacity?: number | null;
  readonly clip?: PictureRect | "reference" | null;
  readonly clipRadius?: number;
};

export type RuntimeCompositorNode = PictureCompositorNode & {
  readonly opacity?: number;
  readonly stateOverride?: SpatialStateOverride;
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

export type PictureCompositor = {
  readonly epoch: number;
  isAlive(): boolean;
  dispose(): void;
  getGpuInfo(): GpuInfo;
  getLedgerStats(): GpuLedgerStats;
  clearTables(): void;
  invalidateLeaf(nodeId: string, preserveCheckpoints?: boolean): void;
  invalidateAllLeaves(): void;
  saveCanvasCheckpoint(nodeId: string, leaf: RuntimeVisualEntry | null | undefined): void;
  precompileShaders(): Promise<void>;
  pruneLive(liveNodeIds: Set<string>, liveSourceIds: Set<string>): void;
  clearSurfacePool(releaseCachedAssets?: boolean): void;
  staticSignatureAt(frame: number): string | null;
  presentExternalSource(source: CanvasImageSource | VideoFrame, outputDensity?: number): boolean;
  flushPendingWork(): void;
  waitSubmittedWorkDone(): Promise<void>;
  getOutputCanvas(): OffscreenCanvas;
  isCpuReadbackOutput(): boolean;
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
    policy?: CompositorPolicy | null,
    outputDensity?: number,
  ): number;
  renderFrame(
    frame: number,
    signal: AbortSignal | undefined,
    outputDensity?: number,
    policy?: CompositorPolicy | null,
    presentToScreen?: boolean,
    packOutput?: PackOutputRequest | null,
    dagUseCounts?: ReadonlyMap<string, number> | null,
  ): Promise<RenderFrameResult>;
  readPackedSlot(slotIndex: 0 | 1, dst: Uint8Array, signal?: AbortSignal): Promise<number>;
  discardPackedSlot(slotIndex: 0 | 1): void;
  resetRenderStats(): void;
  getRenderStats(): CompositorRenderStats;
};
