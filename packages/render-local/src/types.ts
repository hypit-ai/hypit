import type { HtmlFrameRequest, HtmlRasterRequest } from "@hypit/picture-program";
import type {
  HtmlRenderSegmentStore,
  HtmlVideoCaptureMode,
  HtmlVideoDeliveryCacheHint,
  HtmlVideoEncoder,
  HtmlVideoExecutionTimings,
  HtmlVideoFormat,
} from "@hypit/picture-program/video";
import type { GpuRendererInfo } from "./hardware.js";
import type { indexLocalVideoFrames } from "./media/index.js";
import type { ExportStreamHandle, ExportStreamTarget } from "./server.js";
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
  readonly gpuRenderer?: string;
  readonly hardwareGpu?: boolean;
  readonly timings?: HtmlVideoExecutionTimings;
  readonly fallbackReason?: string;
  readonly colorimetry?: import("@hypit/picture-program").PictureOutputColorimetry;
};

export type WorkerVisualExportSink = "encoded-h264" | "raw-rgba";

export type WorkerVisualExportRequest =
  | {
      readonly sink: "encoded-h264";
      readonly startFrame: number;
      readonly endFrameExclusive: number;
      readonly width: number;
      readonly height: number;
      readonly fps: number;
      readonly bitrate: number;
      readonly gopFrames: number;
      readonly uploadChunkUrl: string;
      readonly progressUrl?: string;
    }
  | {
      readonly sink: "raw-rgba";
      readonly startFrame: number;
      readonly endFrameExclusive: number;
      readonly width: number;
      readonly height: number;
      readonly fps: number;
      readonly alpha: "opaque" | "straight";
      readonly background?: string;
      readonly uploadChunkUrl: string;
      readonly progressUrl?: string;
    };

export type WorkerVisualExportResult = {
  readonly sink: WorkerVisualExportSink;
  readonly encodedFrames: number;
  readonly codec?: string;
  readonly hardwareEncoder: boolean;
  readonly bytesWritten: number;
  readonly colorimetry?: import("@hypit/picture-program").PictureOutputColorimetry;
  readonly timings?: HtmlVideoExecutionTimings;
  readonly encoderFallback?: string;
};

export type LocalHtmlRenderOptions = {
  readonly ffmpegPath?: string;
  readonly ffprobePath?: string;
  /** Optional host-owned LRU directory for lossless container remuxes (MKV/TS/FLV -> faststart MP4). */
  readonly remuxCacheRoot?: string;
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
  readonly maxDecodedSourceBytes?: number;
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
  readonly state: import("@hypit/picture-program").HtmlProgramState;
  readonly directory: string;
  readonly document: string;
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
  readonly tierCSpawns?: () => number;
  /** Flush the latest in-memory HtmlProgram state to `index.html` before opening sibling tabs. */
  readonly syncDocument?: () => Promise<void>;
};

export type HtmlFrameCaptureWorker = {
  /** Apply a versioned program update at a frame boundary, preserving unaffected instances. */
  readonly update: (update: import("@hypit/picture-program").HtmlProgramUpdate) => Promise<void>;
  readonly capture: (frame: number, transparent: boolean, signal?: AbortSignal) => Promise<Uint8Array>;
  /** Unified browser visual export supporting `encoded-h264` (WebCodecs) and `raw-rgba` (GPU pack + async staging readback). */
  readonly exportVisualRange: (
    request: WorkerVisualExportRequest,
    signal?: AbortSignal,
  ) => Promise<WorkerVisualExportResult>;
  /** Optional fast sibling page opened inside the same warm browser process for parallel chunk export. */
  readonly openSibling?: (input: {
    readonly url: string;
    readonly width: number;
    readonly height: number;
    readonly selection: readonly { readonly startFrame: number; readonly endFrameExclusive: number }[];
    readonly signal?: AbortSignal;
  }) => Promise<HtmlFrameCaptureWorker>;
  readonly gpuInfo?: GpuRendererInfo;
  readonly measure?: (elements: readonly string[]) => Promise<unknown>;
  readonly close: () => Promise<void>;
};

export type HtmlCaptureBackend = {
  readonly id: string;
  readonly mode: "frame-buffer";
  createWorker(
    request: HtmlRasterRequest | HtmlFrameRequest,
    staged: StagedHtmlProgram,
    options: LocalHtmlRenderOptions,
  ): Promise<HtmlFrameCaptureWorker>;
};
