import type {
  HtmlFrameRequest,
  HtmlProgramState,
  HtmlProgramUpdate,
  HtmlRasterRequest,
  PictureWorkerExportRequest,
  PictureWorkerExportResult,
  PictureWorkerStillExportRequest,
  PictureWorkerStillExportResult,
} from "@hypit/picture-program";
import type {
  HtmlRenderSegmentStore,
  HtmlVideoCaptureMode,
  HtmlVideoDeliveryCacheHint,
  HtmlVideoEncoder,
  HtmlVideoExecutionTimings,
  HtmlVideoFormat,
} from "@hypit/picture-program/video";
import type { GpuRendererInfo, RenderClientProfile } from "./hardware.js";
import type { indexLocalVideoFrames } from "./media/index.js";
import type {
  ExportStreamHandle,
  ExportStreamTarget,
  RenderStageRegistry,
  StillStreamHandle,
  StillStreamTarget,
} from "./server.js";
import type { LocalWarmRenderWorker } from "./warm-worker.js";

export type HtmlRenderProgress = {
  readonly completedFrames: number;
  readonly totalFrames: number;
};

export type HtmlSourceFrameIndexReader = (
  input: Parameters<typeof indexLocalVideoFrames>[0], sourceVersion?: string,
) => ReturnType<typeof indexLocalVideoFrames>;

export type HtmlVisualExecutionTelemetry = {
  readonly capture: HtmlVideoCaptureMode;
  readonly encoder: HtmlVideoEncoder;
  readonly codec?: string;
  readonly hardwareEncoder: boolean;
  readonly latencyMode?: "quality" | "realtime";
  readonly gpuRenderer?: string;
  readonly hardwareGpu?: boolean;
  readonly timings?: HtmlVideoExecutionTimings;
  readonly fallbackReason?: string;
  readonly colorimetry?: import("@hypit/picture-program").PictureOutputColorimetry;
};

export type WorkerVisualExportSink = "encoded-h264" | "raw-rgba";
export type WorkerVisualExportRequest = PictureWorkerExportRequest;
export type WorkerVisualExportResult = PictureWorkerExportResult;
export type WorkerStillExportRequest = PictureWorkerStillExportRequest;
export type WorkerStillExportResult = PictureWorkerStillExportResult;

export type LocalHtmlRenderOptions = {
  readonly ffmpegPath?: string;
  readonly ffprobePath?: string;
  /** Optional host-owned LRU directory for lossless container remuxes (MKV/TS/FLV -> faststart MP4). */
  readonly remuxCacheRoot?: string;
  /** Optional shared same-origin RenderStage registry mounted on ApplicationHost (`/__render-stage/:stageId/*`). */
  readonly stageRegistry?: RenderStageRegistry;
  /** Optional host-owned warm Chromium/WebGPU/WebCodecs worker shared across segment caching and exports. */
  readonly warmWorker?: LocalWarmRenderWorker;
  /** Optional host-owned RenderCache store for segment and subtree reuse during delivery. */
  readonly segmentStore?: HtmlRenderSegmentStore;
  /** Optional delivery cache hint (scope + segment signatures) supplied by NLE compilation. */
  readonly cache?: HtmlVideoDeliveryCacheHint;
  /** Allow lossless H.264 stream-copy pass-through on unmodified IDR-aligned spans (defaults to true for standard/high MP4). */
  readonly smartRender?: boolean;
  /** Parallel visual export workers ("auto" respects hardware encoder session budgets; 1 disables splitting). */
  readonly parallelExportWorkers?: number | "auto";
  readonly workers?: number | "auto";
  readonly maxWorkers?: number;
  readonly maxPendingFrameBytes?: number;
  readonly maxPreviewFrameBytes?: number;
  readonly previewOperationTimeoutMs?: number;
  /** Release the heavy Chromium/WebGPU preview worker after this many ms of inactivity (0 disables). */
  readonly previewIdleTimeoutMs?: number;
  readonly videoEncoder?: HtmlVideoEncoder;
  readonly format?: HtmlVideoFormat;
  /** Optional loop count for animated image formats ("gif" | "webp"). Defaults to 0 (infinite). */
  readonly loop?: number;
  /** Optional rendered audio WAV path promise for single-pass MP4 muxing. */
  readonly audioPathPromise?: Promise<string | undefined>;
  /** Invoked when visual delivery already muxed `audioPathPromise` into `destination`. */
  readonly onAudioMuxed?: () => void;
  readonly indexVideoFrames?: HtmlSourceFrameIndexReader;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: HtmlRenderProgress) => void;
  readonly onGpuObserved?: (info: GpuRendererInfo) => void;
  readonly onExecutionDetail?: (detail: HtmlVisualExecutionTelemetry) => void;
};

export type StagedHtmlFiles = {
  readonly state: HtmlProgramState;
  readonly directory: string;
  /** Absolute staged path keyed by the closed invocation-local resource address. */
  readonly artifactPaths: ReadonlyMap<string, string>;
  /** Explicit Programme URL paths served from live local resources by reusable capture pages. */
  readonly referencedArtifacts?: ReadonlyMap<string, string>;
  readonly videoVersions?: ReadonlyMap<string, string>;
};

export type StagedHtmlProgram = StagedHtmlFiles & {
  readonly url: string;
  readonly registerExportStream: (
    token: string,
    target: ExportStreamTarget,
    onProgress?: (progress: HtmlRenderProgress) => void,
  ) => ExportStreamHandle;
  readonly registerStillStream: (
    token: string,
    target: StillStreamTarget,
    onProgress?: (progress: HtmlRenderProgress) => void,
  ) => StillStreamHandle;
};

export type HtmlFrameCaptureWorker = {
  /** Apply a versioned program update at a frame boundary, preserving unaffected instances. */
  readonly update: (update: HtmlProgramUpdate) => Promise<void>;
  readonly capture: (frame: number, transparent: boolean, signal?: AbortSignal) => Promise<Uint8Array>;
  /** Unified browser visual export supporting `encoded-h264` (WebCodecs) and `raw-rgba` (GPU pack + async staging readback). */
  readonly exportVisualRange: (
    request: WorkerVisualExportRequest,
    signal?: AbortSignal,
  ) => Promise<WorkerVisualExportResult>;
  /** In-Worker PNG/JPEG discrete still and paginated contact-sheet delivery. */
  readonly exportStills: (
    request: WorkerStillExportRequest,
    signal?: AbortSignal,
  ) => Promise<WorkerStillExportResult>;
  /** Optional fast sibling page opened inside the same warm browser process for parallel chunk export. */
  readonly openSibling?: (input: {
    readonly url: string;
    readonly width: number;
    readonly height: number;
    readonly selection: readonly { readonly startFrame: number; readonly endFrameExclusive: number }[];
    readonly signal?: AbortSignal;
  }) => Promise<HtmlFrameCaptureWorker>;
  readonly gpuInfo?: GpuRendererInfo;
  readonly close: () => Promise<void>;
};

export const NO_RENDER_CLIENT_CONNECTED_CODE = "NO_RENDER_CLIENT_CONNECTED" as const;

export class NoRenderClientError extends Error {
  readonly code = NO_RENDER_CLIENT_CONNECTED_CODE;

  constructor(
    message = "NO_RENDER_CLIENT_CONNECTED: Local browser backend is disabled and no remote render client is connected.",
  ) {
    super(message);
    this.name = "NoRenderClientError";
  }
}

export const REMOTE_RAW_RGBA_DISALLOWED_CODE = "REMOTE_RAW_RGBA_DISALLOWED" as const;

export class RemoteRawRgbaDisallowedError extends Error {
  readonly code = REMOTE_RAW_RGBA_DISALLOWED_CODE;

  constructor(
    message = "REMOTE_RAW_RGBA_DISALLOWED: Raw uncompressed RGBA streaming is disabled on remote render clients.",
  ) {
    super(message);
    this.name = "RemoteRawRgbaDisallowedError";
  }
}

export type PictureWorkerBackendAvailability =
  | { readonly available: true }
  | { readonly available: false; readonly diagnostic: string; readonly code?: string };

/**
 * Transport-agnostic GPU picture worker backend (local loopback headless Chromium,
 * remote browser WebSocket bridge, or a dynamic composite router over both).
 */
export type PictureWorkerBackend = {
  readonly id: string;
  readonly locality: "loopback" | "remote";
  observeAvailability(): Promise<PictureWorkerBackendAvailability>;
  clientProfile(): RenderClientProfile | undefined;
  createWorker(
    request: HtmlRasterRequest | HtmlFrameRequest,
    staged: StagedHtmlProgram,
    options: LocalHtmlRenderOptions,
  ): Promise<HtmlFrameCaptureWorker>;
  /** Optional check whether a specific remote render client ID is currently connected. */
  isClientConnected?(clientId: string): boolean;
  /** Optional on-demand upload of a cached OPFS file from a connected browser client to Host disk. */
  uploadOpfsToFile?(input: {
    readonly clientId: string;
    readonly opfsKey: string;
    readonly destinationPath: string;
    readonly stageRegistry: RenderStageRegistry;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly bytesWritten: number }>;
  /** Optional best-effort eviction of OPFS cached entries on connected browser client(s). */
  deleteOpfs?(input: {
    readonly clientId?: string;
    readonly opfsKey?: string;
    readonly scopePrefix?: string;
  }): void;
  onTopologyChanged?(listener: () => void): () => void;
  close?(): Promise<void>;
};
