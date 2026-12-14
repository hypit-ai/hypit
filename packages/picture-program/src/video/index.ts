import type { AudioProgram } from "../audio/index.js";
import type {
  CachedSubtreeReplacement,
  HtmlFrameRequest,
  HtmlRasterRequest,
  HtmlVisual,
  PictureOutputColorimetry,
} from "../index.js";
import type { MediaResource } from "@hypit/media";
import type { TemporalRange } from "@hypit/temporal/algebra";

export type HtmlVideoFormat = "mp4" | "mov-prores4444" | "webm-vp9";

export type HtmlAudioFormat = "wav-16" | "wav-24" | "mp3" | "aac" | "flac";

/** Single-owner baseline H.264 target bitrates at 1920x1080 @ 30fps (bits/sec). */
export const H264_TARGET_BITRATE_1080P30: Readonly<Record<HtmlRasterRequest["quality"], number>> = {
  draft: 6_000_000,
  standard: 14_000_000,
  high: 26_000_000,
};

export const H264_TARGET_BITRATE_MIN_BPS = 1_500_000;
export const H264_TARGET_BITRATE_MAX_BPS = 100_000_000;

/** Single-owner resolution- and frame-rate-scaled H.264 target bitrate in bits/sec. */
export function computeH264TargetBitrate(
  quality: HtmlRasterRequest["quality"],
  width: number,
  height: number,
  fps: number,
): number {
  const scaleFactor = Math.max(0.25, ((width * height) / (1920 * 1080)) * (Math.max(1, fps) / 30));
  return Math.max(
    H264_TARGET_BITRATE_MIN_BPS,
    Math.min(H264_TARGET_BITRATE_MAX_BPS, Math.round(H264_TARGET_BITRATE_1080P30[quality] * scaleFactor)),
  );
}

export type HtmlVideoDeliveryProfile = {
  readonly picture: {
    readonly width: number;
    readonly height: number;
    readonly frameRate: { readonly numerator: number; readonly denominator: number };
    readonly background: string;
    readonly quality: "draft" | "standard" | "high";
    /** Pixel alpha channel output. Defaults to "opaque". "straight" requires "mov-prores4444" or "webm-vp9". */
    readonly alpha?: "opaque" | "straight";
    /** Container and video codec. Defaults to "mp4" (H.264 + AAC). */
    readonly format?: HtmlVideoFormat;
    /** Allow lossless H.264 stream-copy pass-through on unmodified IDR-aligned spans (defaults to true for standard/high MP4). */
    readonly smartRender?: boolean;
  };
  readonly audio?: { readonly sampleRate: number; readonly channels: 1 | 2 };
};

export type HtmlAudioDeliveryProfile = {
  readonly audio: {
    readonly sampleRate: number;
    readonly channels: 1 | 2;
    readonly format: HtmlAudioFormat;
    /** Optional target bitrate in kbps for lossy formats ("mp3" | "aac"). */
    readonly bitrateKbps?: number;
  };
};

export type HtmlAudioStemsDeliveryProfile = HtmlAudioDeliveryProfile & {
  readonly stems: true;
  /** Optional subset of declared Audio Bus IDs to export; omits to export all declared Buses (including "master"). */
  readonly buses?: readonly string[];
};

export type HtmlDeliveryProfile =
  | HtmlVideoDeliveryProfile
  | HtmlAudioDeliveryProfile
  | HtmlAudioStemsDeliveryProfile;

export type HtmlVideoDeliveryCacheHint = {
  readonly scope: string;
  readonly segments: readonly {
    readonly startFrame: number;
    readonly endFrameExclusive: number;
    readonly signature: string;
  }[];
};

export type HtmlVideoDeliveryPlan = {
  readonly visual: HtmlRasterRequest;
  readonly format?: HtmlVideoFormat;
  readonly audio?: AudioProgram;
  readonly range?: TemporalRange;
  /** Optional host RenderCache scope and content-addressed segment signatures for delivery reuse. */
  readonly cache?: HtmlVideoDeliveryCacheHint;
  /** Allow lossless H.264 stream-copy pass-through on unmodified IDR-aligned spans. */
  readonly smartRender?: boolean;
};

export type HtmlAudioDeliveryPlan = {
  readonly audio: AudioProgram;
  readonly format: HtmlAudioFormat;
  readonly bitrateKbps?: number;
  readonly range?: TemporalRange;
};

export type HtmlAudioStemEntry = {
  readonly bus: string;
  readonly name: string;
  readonly program: AudioProgram;
};

export type HtmlAudioStemsDeliveryPlan = {
  readonly stems: readonly HtmlAudioStemEntry[];
  readonly format: HtmlAudioFormat;
  readonly bitrateKbps?: number;
  readonly range?: TemporalRange;
};

/** Measure independent, untransformed visual markup and declared resources; setup/render is not executed. */
export type MeasureHtmlPictures = (pictures: readonly HtmlVisual[], signal?: AbortSignal) =>
  Promise<readonly { readonly width: number; readonly height: number }[]>;

export interface HtmlPictureMeasurements {
  readonly measure: MeasureHtmlPictures;
  close(): Promise<void>;
}

export interface HtmlFrameExecutor {
  readonly measurePictures?: MeasureHtmlPictures;
  /** Keep measurement resources for an explicitly owned compilation/monitor lifetime. */
  openMeasurements?(): Promise<HtmlPictureMeasurements>;
  capture(request: HtmlFrameRequest, signal?: AbortSignal): Promise<Uint8Array>;
  captureFrames?(request: HtmlFrameRequest, signal?: AbortSignal): Promise<readonly Uint8Array[]>;
  openCapture?(request: Pick<HtmlRasterRequest, "program" | "picture">, signal?: AbortSignal): Promise<HtmlFrameCapture>;
  openSourceFrames?(program: HtmlFrameRequest["program"], signal: AbortSignal): Promise<HtmlSourceFrames>;
}

export interface HtmlFrameCapture {
  captureFrames(frames: readonly number[], signal?: AbortSignal): Promise<readonly Uint8Array[]>;
  close(): Promise<void>;
}

export interface HtmlSourceFrames {
  read(source: string, frame: number, signal?: AbortSignal): Promise<Uint8Array>;
  close(): Promise<void>;
}

export type HtmlVideoRenderer = "chromium";

export type HtmlVideoCaptureMode = "webcodecs" | "frame-buffer" | "audio-only" | "stream-copy";

export type HtmlVideoEncoder =
  | "webcodecs"
  | "stream-copy"
  | "h264_videotoolbox"
  | "h264_nvenc"
  | "h264_amf"
  | "h264_qsv"
  | "h264_vaapi"
  | "h264_mf"
  | "libx264"
  | "prores_ks"
  | "libvpx-vp9"
  | "audio-only";

export type HtmlVideoHardwareProfile = {
  readonly platform: string;
  readonly videoEncoder: HtmlVideoEncoder;
  readonly hardwareEncoder: boolean;
  readonly gpuRenderer?: string;
  readonly hardwareGpu?: boolean;
};

export type HtmlVideoRendererAvailability = { readonly renderer: HtmlVideoRenderer } & (
  | { readonly state: "available" }
  | { readonly state: "unavailable"; readonly diagnostic: string }
);

export type HtmlVideoCapabilities = {
  readonly renderers: readonly HtmlVideoRendererAvailability[];
  readonly defaultRenderer?: HtmlVideoRenderer;
  readonly hardware?: HtmlVideoHardwareProfile;
};

export type HtmlVideoExecutionTimings = {
  readonly decodeMs: number;
  readonly renderMs: number;
  readonly encodeMs: number;
  readonly tierCFrames: number;
  readonly staticReuseFrames: number;
  readonly decoderResets?: number;
  readonly decoderMode?: "hw" | "sw" | "mixed" | "none";
  readonly peakSurfaces?: number;
  readonly tierCSpawns?: number;
  readonly htmlLeafRasterizations?: number;
  readonly cachedSegmentFrames?: number;
  readonly subtreeCacheHits?: number;
  readonly passthroughFrames?: number;
  readonly parallelWorkers?: number;
};

export type HtmlVideoExecutionReport = {
  readonly renderer: HtmlVideoRenderer;
  readonly capture: HtmlVideoCaptureMode;
  readonly encoder: HtmlVideoEncoder;
  readonly codec?: string;
  readonly hardwareEncoder?: boolean;
  readonly gpuRenderer?: string;
  readonly hardwareGpu?: boolean;
  readonly throughputFps?: number;
  readonly timings?: HtmlVideoExecutionTimings;
  readonly fallbackReason?: string;
};

export type HtmlAudioStemResult = {
  readonly bus: string;
  readonly name: string;
  readonly resource: MediaResource;
};

export type HtmlVideoExecutionResult = {
  readonly resource: MediaResource;
  readonly execution: HtmlVideoExecutionReport;
  readonly stems?: readonly HtmlAudioStemResult[];
};

export type HtmlVideoExecutionProgress =
  | { readonly phase: "visual"; readonly attempt: "initial" | "retry";
      readonly completedFrames: number; readonly totalFrames: number }
  | { readonly phase: "audio"; readonly completedStems?: number; readonly totalStems?: number }
  | { readonly phase: "mux" };

export type HtmlVideoExecutionOptions = {
  readonly destination: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: HtmlVideoExecutionProgress) => void;
};

export interface HtmlVideoExecution {
  readonly renderer: HtmlVideoRenderer;
  readonly measurePictures?: MeasureHtmlPictures;
  /** Keep measurement resources for an explicitly owned compilation/monitor lifetime. */
  openMeasurements?(): Promise<HtmlPictureMeasurements>;
  execute(plan: HtmlVideoDeliveryPlan, options: HtmlVideoExecutionOptions): Promise<HtmlVideoExecutionResult>;
}

export interface HtmlVideoExecutor {
  observeCapabilities(): Promise<HtmlVideoCapabilities>;
  prepare(renderer?: HtmlVideoRenderer, signal?: AbortSignal): Promise<HtmlVideoExecution>;
  executeAudio?(plan: HtmlAudioDeliveryPlan, options: HtmlVideoExecutionOptions): Promise<HtmlVideoExecutionResult>;
  executeAudioStems?(plan: HtmlAudioStemsDeliveryPlan, options: HtmlVideoExecutionOptions): Promise<HtmlVideoExecutionResult>;
  validateAudio?(program: AudioProgram, range?: TemporalRange): void;
}

export type HtmlRenderSegmentPriority = "playhead" | "forward" | "backward";

export type HtmlRenderSegmentStatus = "clean" | "dirty" | "queued" | "rendering" | "failed";

export type HtmlRenderSegmentArtifact = {
  readonly signature: string;
  readonly resource: MediaResource;
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly quality: HtmlRasterRequest["quality"];
  readonly encoder?: HtmlVideoEncoder;
  readonly codec?: string;
  readonly colorimetry?: PictureOutputColorimetry;
  readonly hardwareEncoder?: boolean;
};

export type HtmlRenderSegmentSlice = {
  readonly signature: string;
  /** Local frame offset within the contiguous compiled span program. */
  readonly startFrame: number;
  readonly frameCount: number;
};

export type HtmlRenderSegmentJob = {
  readonly scope: string;
  readonly signature: string;
  readonly kind: "still" | "video";
  readonly priority: HtmlRenderSegmentPriority;
  readonly order: number;
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly quality: HtmlRasterRequest["quality"];
  /** Optional span identity so consecutive sequential sub-segments retain live component instances. */
  readonly spanKey?: string;
  /**
   * Optional contiguous sub-slices emitted in one unbroken rollout pass (used for long `sequential` spans
   * so stateful simulations advance continuously across slice boundaries without cold-start discontinuity).
   */
  readonly slices?: readonly HtmlRenderSegmentSlice[];
  /** Lazy program producer invoked only when the job is actually scheduled to execute. */
  readonly compileProgram: (signal: AbortSignal) => Promise<HtmlFrameRequest["program"]>;
};

export type HtmlRenderSegmentEvent = {
  readonly scope: string;
  readonly signature: string;
  readonly status: HtmlRenderSegmentStatus;
  readonly artifact?: HtmlRenderSegmentArtifact;
  readonly diagnostic?: string;
};

/**
 * Host-owned content-addressed closed-GOP MP4 segment store and preemptible idle render queue.
 * Lives under ApplicationHost / LocalRenderRuntime (never inside ProjectHost or browser main thread).
 */
export interface HtmlRenderSegmentStore {
  lookup(scope: string, signature: string): Promise<HtmlRenderSegmentArtifact | undefined>;
  /** Look up a cached straight-alpha heavy subtree artifact by content-addressed `subtreeSignature`. */
  lookupSubtree?(scope: string, subtreeSignature: string): Promise<CachedSubtreeReplacement | undefined>;
  /** Render and persist a straight-alpha heavy subtree artifact for graph-level reuse across preview and export. */
  cacheSubtree?(
    scope: string,
    program: HtmlFrameRequest["program"],
    nodeId: string,
    signal?: AbortSignal,
  ): Promise<CachedSubtreeReplacement>;
  /** Acquire the shared top-priority export lock on the host hardware gate (preempts background work). */
  beginExport?(): () => void;
  /** Render immediately for delivery (bypasses idle gate, preempts background work, writes atomically to store). */
  renderImmediate(
    job: Omit<HtmlRenderSegmentJob, "priority" | "order">,
    signal?: AbortSignal,
  ): Promise<HtmlRenderSegmentArtifact>;
  /**
   * Render a contiguous delivery span directly to an ephemeral file using the identical closed-GOP MP4
   * bitstream spec, without writing into the preview segment cache store or triggering LRU eviction.
   */
  renderToFile?(
    job: Omit<HtmlRenderSegmentJob, "priority" | "order">,
    destination: string,
    options?: {
      readonly signal?: AbortSignal;
      readonly onProgress?: (completedFrames: number) => void;
    },
  ): Promise<HtmlRenderSegmentArtifact>;
  enqueue(job: HtmlRenderSegmentJob): Promise<HtmlRenderSegmentArtifact>;
  cancel(scope: string, signature: string): void;
  cancelScope(scope: string): void;
  clearScope(scope: string): Promise<void>;
  /** Update a session's foreground busy lease so background caching yields to live playback/scrubbing/edits. */
  setForegroundBusy(
    leaseId: string,
    busy: boolean,
    cooldownMs?: number,
    options?: { readonly releaseAuxiliary?: boolean },
  ): void;
  releaseForegroundLease(leaseId: string): void;
  subscribe(listener: (event: HtmlRenderSegmentEvent) => void): () => void;
}
