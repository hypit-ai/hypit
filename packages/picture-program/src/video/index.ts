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

export const HTML_VIDEO_FORMATS = [
  "mp4",
  "mp4-hevc",
  "mov-prores422hq",
  "mov-prores4444",
  "webm-vp9",
  "gif",
  "webp",
  "png",
  "jpg",
] as const;

export type HtmlVideoFormat = (typeof HTML_VIDEO_FORMATS)[number];

export const HTML_AUDIO_FORMATS = ["wav-16", "wav-24", "mp3", "aac", "flac"] as const;

export type HtmlAudioFormat = (typeof HTML_AUDIO_FORMATS)[number];

export type VideoDeliveryFormatKind = "video" | "animated-image" | "still-image";

export type VideoDeliveryFormatSpec = {
  readonly format: HtmlVideoFormat;
  readonly kind: VideoDeliveryFormatKind;
  readonly extension: ".mp4" | ".mov" | ".webm" | ".gif" | ".webp" | ".png" | ".jpg";
  readonly mediaType:
    | "video/mp4"
    | "video/quicktime"
    | "video/webm"
    | "image/gif"
    | "image/webp"
    | "image/png"
    | "image/jpeg";
  readonly supportsAlpha: boolean;
  readonly supportsAudio: boolean;
  /** True when the format supports lossless multi-worker chunk splicing over the dual-sink scheduler. */
  readonly supportsParallel: boolean;
  readonly audioFormat?: "wav-16" | "wav-24";
  readonly audioCodec?: "aac" | "pcm_s24le" | "libopus";
  readonly faststart?: boolean;
};

/** Single finite discrete delivery format registry shared across NLE, render-local and CLI. */
export const VIDEO_DELIVERY_FORMAT_SPECS: Readonly<Record<HtmlVideoFormat, VideoDeliveryFormatSpec>> = {
  mp4: {
    format: "mp4",
    kind: "video",
    extension: ".mp4",
    mediaType: "video/mp4",
    supportsAlpha: false,
    supportsAudio: true,
    supportsParallel: true,
    audioFormat: "wav-16",
    audioCodec: "aac",
    faststart: true,
  },
  "mp4-hevc": {
    format: "mp4-hevc",
    kind: "video",
    extension: ".mp4",
    mediaType: "video/mp4",
    supportsAlpha: false,
    supportsAudio: true,
    supportsParallel: false,
    audioFormat: "wav-16",
    audioCodec: "aac",
    faststart: true,
  },
  "mov-prores422hq": {
    format: "mov-prores422hq",
    kind: "video",
    extension: ".mov",
    mediaType: "video/quicktime",
    supportsAlpha: false,
    supportsAudio: true,
    supportsParallel: true,
    audioFormat: "wav-24",
    audioCodec: "pcm_s24le",
    faststart: true,
  },
  "mov-prores4444": {
    format: "mov-prores4444",
    kind: "video",
    extension: ".mov",
    mediaType: "video/quicktime",
    supportsAlpha: true,
    supportsAudio: true,
    supportsParallel: true,
    audioFormat: "wav-24",
    audioCodec: "pcm_s24le",
    faststart: true,
  },
  "webm-vp9": {
    format: "webm-vp9",
    kind: "video",
    extension: ".webm",
    mediaType: "video/webm",
    supportsAlpha: true,
    supportsAudio: true,
    supportsParallel: true,
    audioFormat: "wav-16",
    audioCodec: "libopus",
    faststart: false,
  },
  gif: {
    format: "gif",
    kind: "animated-image",
    extension: ".gif",
    mediaType: "image/gif",
    supportsAlpha: true,
    supportsAudio: false,
    supportsParallel: false,
    faststart: false,
  },
  webp: {
    format: "webp",
    kind: "animated-image",
    extension: ".webp",
    mediaType: "image/webp",
    supportsAlpha: true,
    supportsAudio: false,
    supportsParallel: false,
    faststart: false,
  },
  png: {
    format: "png",
    kind: "still-image",
    extension: ".png",
    mediaType: "image/png",
    supportsAlpha: true,
    supportsAudio: false,
    supportsParallel: false,
    faststart: false,
  },
  jpg: {
    format: "jpg",
    kind: "still-image",
    extension: ".jpg",
    mediaType: "image/jpeg",
    supportsAlpha: false,
    supportsAudio: false,
    supportsParallel: false,
    faststart: false,
  },
};

export function videoDeliveryFormatSpec(format: HtmlVideoFormat = "mp4"): VideoDeliveryFormatSpec {
  const spec = VIDEO_DELIVERY_FORMAT_SPECS[format];
  if (spec === undefined) {
    throw new Error(`Unsupported delivery format "${String(format)}".`);
  }
  return spec;
}

export type HtmlVideoDeliveryProfile = {
  readonly picture: {
    readonly width: number;
    readonly height: number;
    readonly frameRate: { readonly numerator: number; readonly denominator: number };
    readonly background: string;
    readonly quality: "draft" | "standard" | "high";
    /** Pixel alpha channel output. Defaults to "opaque". "straight" requires an alpha-capable format. */
    readonly alpha?: "opaque" | "straight";
    /** Container and video/image codec. Defaults to "mp4" (H.264 + AAC). */
    readonly format?: HtmlVideoFormat;
    /** Loop count for animated image formats ("gif" | "webp"). 0 = infinite (default), 1 = play once, N = loop N times. */
    readonly loop?: number;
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
  /** Optional loop count for animated image formats ("gif" | "webp"). Defaults to 0 (infinite). */
  readonly loop?: number;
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
  | "hevc_videotoolbox"
  | "hevc_nvenc"
  | "hevc_amf"
  | "hevc_qsv"
  | "hevc_vaapi"
  | "hevc_mf"
  | "libx265"
  | "prores_ks"
  | "libvpx-vp9"
  | "gif"
  | "libwebp_anim"
  | "png"
  | "mjpeg"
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
  readonly float16Surfaces?: number;
  readonly canvasInputCpuReadbacks?: number;
  readonly peakWebGlCanvasContexts?: number;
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
  setForegroundBusy(leaseId: string, busy: boolean, cooldownMs?: number): void;
  releaseForegroundLease(leaseId: string): void;
  /** True when the host render worker has observed a software fallback GPU adapter (WARP / SwiftShader). */
  isSoftwareGpu?(): boolean;
  subscribe(listener: (event: HtmlRenderSegmentEvent) => void): () => void;
}
