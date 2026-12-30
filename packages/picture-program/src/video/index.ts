import type { AudioProgram } from "../audio/index.js";
import type {
  PictureFrameRequest,
  PictureRasterRequest,
  PictureOutputColorimetry,
} from "../index.js";
import type { MediaResource } from "@hypit/media";
import type { TemporalRange } from "@hypit/temporal/algebra";

export const PICTURE_VIDEO_FORMATS = [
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

export type PictureVideoFormat = (typeof PICTURE_VIDEO_FORMATS)[number];

export const PICTURE_AUDIO_FORMATS = ["wav-16", "wav-24", "mp3", "aac", "flac"] as const;

export type PictureAudioFormat = (typeof PICTURE_AUDIO_FORMATS)[number];

/** Single-owner baseline H.264 target bitrates at 1920x1080 @ 30fps (bits/sec). */
export const H264_TARGET_BITRATE_1080P30: Readonly<Record<PictureRasterRequest["quality"], number>> = {
  draft: 6_000_000,
  standard: 14_000_000,
  high: 26_000_000,
};

export const H264_TARGET_BITRATE_MIN_BPS = 1_500_000;
export const H264_TARGET_BITRATE_MAX_BPS = 100_000_000;

/** Single-owner resolution- and frame-rate-scaled H.264 target bitrate in bits/sec. */
export function computeH264TargetBitrate(
  quality: PictureRasterRequest["quality"],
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

export type VideoDeliveryFormatKind = "video" | "animated-image" | "still-image";
export type VideoDeliveryPrimarySink = "encoded-h264" | "raw-rgba" | "worker-still";

export type VideoDeliveryFormatSpec = {
  readonly format: PictureVideoFormat;
  readonly kind: VideoDeliveryFormatKind;
  readonly primarySink: VideoDeliveryPrimarySink;
  readonly extension: ".mp4" | ".mov" | ".webm" | ".gif" | ".webp" | ".png" | ".jpg";
  readonly mediaType:
    | "video/mp4"
    | "video/quicktime"
    | "video/webm"
    | "image/gif"
    | "image/webp"
    | "image/png"
    | "image/jpeg";
  readonly rawPackBitDepth: 8 | 16;
  readonly supportsAlpha: boolean;
  readonly supportsAudio: boolean;
  /** Whether opaque delivery can reuse cached WebCodecs MP4 segments and Smart Render passthrough. */
  readonly supportsEncodedReuse: boolean;
  /** Whether ISO-BMFF / QuickTime `-video_track_timescale` applies to this container format. */
  readonly usesCanonicalVideoTimescale: boolean;
  readonly audioFormat?: "wav-16" | "wav-24";
  readonly audioCodec?: "aac" | "pcm_s24le" | "libopus";
  readonly audioBitrateKbps?: number;
  readonly faststart?: boolean;
  /** Default encoder identity (Sink A or fixed Sink B / worker-still encoder). */
  readonly defaultEncoder: PictureVideoEncoder;
  readonly defaultCodec: string;
  /** Hardware encoder family to probe on the Host when executing over FFmpeg Sink B. */
  readonly hardwareProbeFamily?: "h264" | "hevc";
  /** Software fallback encoder when hardware encoding fails on Sink B. */
  readonly softwareFallbackEncoder?: PictureVideoEncoder;
  /** FFmpeg encoder that must be compiled into host FFmpeg for this format. */
  readonly requiredFfmpegEncoder?: string;
};

/** Single finite discrete delivery format registry shared across NLE, render-local and CLI. */
export const VIDEO_DELIVERY_FORMAT_SPECS: Readonly<Record<PictureVideoFormat, VideoDeliveryFormatSpec>> = {
  mp4: {
    format: "mp4",
    kind: "video",
    primarySink: "encoded-h264",
    extension: ".mp4",
    mediaType: "video/mp4",
    rawPackBitDepth: 8,
    supportsAlpha: false,
    supportsAudio: true,
    supportsEncodedReuse: true,
    usesCanonicalVideoTimescale: true,
    audioFormat: "wav-16",
    audioCodec: "aac",
    faststart: true,
    defaultEncoder: "webcodecs",
    defaultCodec: "h264",
    hardwareProbeFamily: "h264",
    softwareFallbackEncoder: "libx264",
  },
  "mp4-hevc": {
    format: "mp4-hevc",
    kind: "video",
    primarySink: "raw-rgba",
    extension: ".mp4",
    mediaType: "video/mp4",
    rawPackBitDepth: 16,
    supportsAlpha: false,
    supportsAudio: true,
    supportsEncodedReuse: false,
    usesCanonicalVideoTimescale: true,
    audioFormat: "wav-16",
    audioCodec: "aac",
    faststart: true,
    defaultEncoder: "libx265",
    defaultCodec: "hvc1",
    hardwareProbeFamily: "hevc",
    softwareFallbackEncoder: "libx265",
  },
  "mov-prores422hq": {
    format: "mov-prores422hq",
    kind: "video",
    primarySink: "raw-rgba",
    extension: ".mov",
    mediaType: "video/quicktime",
    rawPackBitDepth: 16,
    supportsAlpha: false,
    supportsAudio: true,
    supportsEncodedReuse: false,
    usesCanonicalVideoTimescale: true,
    audioFormat: "wav-24",
    audioCodec: "pcm_s24le",
    faststart: true,
    defaultEncoder: "prores_ks",
    defaultCodec: "prores_422_hq",
  },
  "mov-prores4444": {
    format: "mov-prores4444",
    kind: "video",
    primarySink: "raw-rgba",
    extension: ".mov",
    mediaType: "video/quicktime",
    rawPackBitDepth: 16,
    supportsAlpha: true,
    supportsAudio: true,
    supportsEncodedReuse: false,
    usesCanonicalVideoTimescale: true,
    audioFormat: "wav-24",
    audioCodec: "pcm_s24le",
    faststart: true,
    defaultEncoder: "prores_ks",
    defaultCodec: "prores_4444",
  },
  "webm-vp9": {
    format: "webm-vp9",
    kind: "video",
    primarySink: "raw-rgba",
    extension: ".webm",
    mediaType: "video/webm",
    rawPackBitDepth: 8,
    supportsAlpha: true,
    supportsAudio: true,
    supportsEncodedReuse: false,
    usesCanonicalVideoTimescale: false,
    audioFormat: "wav-16",
    audioCodec: "libopus",
    audioBitrateKbps: 192,
    faststart: false,
    defaultEncoder: "libvpx-vp9",
    defaultCodec: "vp9",
  },
  gif: {
    format: "gif",
    kind: "animated-image",
    primarySink: "raw-rgba",
    extension: ".gif",
    mediaType: "image/gif",
    rawPackBitDepth: 8,
    supportsAlpha: true,
    supportsAudio: false,
    supportsEncodedReuse: false,
    usesCanonicalVideoTimescale: false,
    faststart: false,
    defaultEncoder: "gif",
    defaultCodec: "gif",
  },
  webp: {
    format: "webp",
    kind: "animated-image",
    primarySink: "raw-rgba",
    extension: ".webp",
    mediaType: "image/webp",
    rawPackBitDepth: 8,
    supportsAlpha: true,
    supportsAudio: false,
    supportsEncodedReuse: false,
    usesCanonicalVideoTimescale: false,
    faststart: false,
    defaultEncoder: "libwebp_anim",
    defaultCodec: "webp",
    requiredFfmpegEncoder: "libwebp_anim",
  },
  png: {
    format: "png",
    kind: "still-image",
    primarySink: "worker-still",
    extension: ".png",
    mediaType: "image/png",
    rawPackBitDepth: 8,
    supportsAlpha: true,
    supportsAudio: false,
    supportsEncodedReuse: false,
    usesCanonicalVideoTimescale: false,
    faststart: false,
    defaultEncoder: "png",
    defaultCodec: "png",
  },
  jpg: {
    format: "jpg",
    kind: "still-image",
    primarySink: "worker-still",
    extension: ".jpg",
    mediaType: "image/jpeg",
    rawPackBitDepth: 8,
    supportsAlpha: false,
    supportsAudio: false,
    supportsEncodedReuse: false,
    usesCanonicalVideoTimescale: false,
    faststart: false,
    defaultEncoder: "mjpeg",
    defaultCodec: "mjpeg",
  },
};

export function videoDeliveryFormatSpec(format: PictureVideoFormat = "mp4"): VideoDeliveryFormatSpec {
  const spec = VIDEO_DELIVERY_FORMAT_SPECS[format];
  if (spec === undefined) {
    throw new Error(`Unsupported delivery format "${String(format)}".`);
  }
  return spec;
}

/** Whether a `(format, alpha)` delivery request can use Sink A (`encoded-h264`), Smart Render, and cached MP4 segments. */
export function supportsWebCodecsEncodedH264(
  format: PictureVideoFormat,
  alpha: "opaque" | "straight",
): boolean {
  const spec = videoDeliveryFormatSpec(format);
  return spec.primarySink === "encoded-h264" && spec.supportsEncodedReuse && alpha !== "straight";
}

export * from "./segment-jobs.js";
import type { PictureSegmentSpan } from "./segment-jobs.js";

export type PictureVideoContactSheetSpec = {
  readonly columns: number;
  readonly rows: number;
  /** Optional rendered cell width in pixels (defaults to profile picture width). */
  readonly cellWidth?: number;
  /** Optional rendered cell height in pixels (defaults to profile picture height). */
  readonly cellHeight?: number;
  /** Render per-cell timestamp/frame labels below each cell (defaults to true). */
  readonly labels?: boolean;
};

export type PictureStillFrameMetadata = {
  /** Zero-based frame index on the composition edit timeline. */
  readonly frame: number;
  /** Timestamp in seconds on the composition edit timeline. */
  readonly seconds: number;
};

export type PictureVideoDeliveryProfile = {
  readonly picture: {
    readonly width: number;
    readonly height: number;
    readonly frameRate: { readonly numerator: number; readonly denominator: number };
    readonly background: string;
    readonly quality: "draft" | "standard" | "high";
    /** Pixel alpha channel output. Defaults to "opaque". "straight" requires an alpha-capable format. */
    readonly alpha?: "opaque" | "straight";
    /** Container and video/image codec. Defaults to "mp4" (H.264 + AAC). */
    readonly format?: PictureVideoFormat;
    /** Loop count for animated image formats ("gif" | "webp"). 0 = infinite (default), 1 = play once, N = loop N times. */
    readonly loop?: number;
    /** Allow lossless H.264 stream-copy pass-through on unmodified IDR-aligned spans (defaults to true for standard/high MP4). */
    readonly smartRender?: boolean;
    /**
     * Discrete 0-based frame indices inside the selected range (or whole composition when range is omitted)
     * for still-image delivery ("png" | "jpg"). Must be strictly increasing non-negative integers.
     */
    readonly frames?: readonly number[];
    /** Paginated contact-sheet grid layout for still-image delivery ("png" | "jpg"). */
    readonly sheet?: PictureVideoContactSheetSpec;
  };
  readonly audio?: { readonly sampleRate: number; readonly channels: 1 | 2 };
};

export type PictureAudioDeliveryProfile = {
  readonly audio: {
    readonly sampleRate: number;
    readonly channels: 1 | 2;
    readonly format: PictureAudioFormat;
    /** Optional target bitrate in kbps for lossy formats ("mp3" | "aac"). */
    readonly bitrateKbps?: number;
  };
};

export type PictureAudioStemsDeliveryProfile = PictureAudioDeliveryProfile & {
  readonly stems: true;
  /** Optional subset of declared Audio Bus IDs to export; omits to export all declared Buses (including "master"). */
  readonly buses?: readonly string[];
};

export type PictureDeliveryProfile =
  | PictureVideoDeliveryProfile
  | PictureAudioDeliveryProfile
  | PictureAudioStemsDeliveryProfile;

export type PictureVideoDeliveryCacheHint = {
  readonly scope: string;
  /** Consecutive spans covering the whole delivery range. */
  readonly segments: readonly PictureSegmentSpan[];
};

export type PictureVideoDeliveryPlan = {
  readonly visual: PictureRasterRequest;
  readonly format?: PictureVideoFormat;
  /** Optional loop count for animated image formats ("gif" | "webp"). Defaults to 0 (infinite). */
  readonly loop?: number;
  readonly audio?: AudioProgram;
  readonly range?: TemporalRange;
  /** Optional host RenderCache scope and content-addressed segment signatures for delivery reuse. */
  readonly cache?: PictureVideoDeliveryCacheHint;
  /** Allow lossless H.264 stream-copy pass-through on unmodified IDR-aligned spans. */
  readonly smartRender?: boolean;
  /** Timeline metadata for each frame in a still-image delivery (aligned 1:1 with visual.program frames). */
  readonly stillFrames?: readonly PictureStillFrameMetadata[];
  /** Optional contact-sheet layout for still-image delivery. */
  readonly sheet?: PictureVideoContactSheetSpec;
};

export type PictureAudioDeliveryPlan = {
  readonly audio: AudioProgram;
  readonly format: PictureAudioFormat;
  readonly bitrateKbps?: number;
  readonly range?: TemporalRange;
  /** Optional host cache scope for reusing persisted audio mixdown masters during delivery. */
  readonly cache?: { readonly scope: string };
};

export type PictureAudioStemEntry = {
  readonly bus: string;
  readonly name: string;
  readonly program: AudioProgram;
};

export type PictureAudioStemsDeliveryPlan = {
  readonly stems: readonly PictureAudioStemEntry[];
  readonly format: PictureAudioFormat;
  readonly bitrateKbps?: number;
  readonly range?: TemporalRange;
  /** Optional host cache scope for reusing persisted audio mixdown masters during delivery. */
  readonly cache?: { readonly scope: string };
};

export type PictureFrameCaptureRequest = Pick<PictureRasterRequest, "program" | "picture"> & {
  /**
   * `"exclusive"` (default): acquires full GPU execution gates / hibernation lease for explicit CLI/export capture.
   * `"background"`: low-priority Studio thumbnail/preview sampling that yields to active exports via `gpuGate`
   * without acquiring an exclusive `gpu.lease` that would hibernate Studio's foreground preview.
   */
  readonly priority?: "exclusive" | "background";
};

export interface PictureFrameExecutor {
  capture(request: PictureFrameRequest, signal?: AbortSignal): Promise<Uint8Array>;
  captureFrames?(request: PictureFrameRequest, signal?: AbortSignal): Promise<readonly Uint8Array[]>;
  openCapture?(request: PictureFrameCaptureRequest, signal?: AbortSignal): Promise<PictureFrameCapture>;
}

export interface PictureFrameCapture {
  captureFrames(frames: readonly number[], signal?: AbortSignal): Promise<readonly Uint8Array[]>;
  close(): Promise<void>;
}

export type PictureVideoRenderer = "chromium";

export type PictureVideoCaptureMode = "webcodecs" | "frame-buffer" | "audio-only" | "stream-copy";

export type PictureVideoEncoder =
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

export type PictureVideoHardwareProfile = {
  readonly platform: string;
  readonly videoEncoder: PictureVideoEncoder;
  readonly hardwareEncoder: boolean;
  readonly gpuRenderer?: string;
  readonly hardwareGpu?: boolean;
  readonly host?: {
    readonly platform: string;
    readonly arch: string;
    readonly availableCores: number;
    readonly totalMemoryBytes: number;
    readonly videoEncoder: PictureVideoEncoder;
    readonly hardwareEncoder: boolean;
  };
  readonly client?: {
    readonly clientId: string;
    readonly locality: "loopback" | "remote";
    readonly platform?: string;
    readonly arch?: string;
    readonly gpuVendor?: string;
    readonly gpuRenderer?: string;
    readonly hardwareGpu?: boolean;
    readonly hardwareConcurrency?: number;
    readonly deviceMemoryGiB?: number;
    readonly supportedVideoEncoders?: readonly string[];
    readonly opfsAvailable?: boolean;
  };
};

export type PictureVideoRendererAvailability = { readonly renderer: PictureVideoRenderer } & (
  | { readonly state: "available" }
  | { readonly state: "unavailable"; readonly diagnostic: string }
);

export type PictureVideoCapabilities = {
  readonly renderers: readonly PictureVideoRendererAvailability[];
  readonly defaultRenderer?: PictureVideoRenderer;
  readonly hardware?: PictureVideoHardwareProfile;
  /** False when the active render client is remote and cannot stream uncompressed raw RGBA frames. */
  readonly supportsRawRgba?: boolean;
};

export type PictureVideoExecutionTimings = {
  readonly decodeMs: number;
  readonly renderMs: number;
  readonly encodeMs: number;
  readonly staticReuseFrames: number;
  readonly decoderResets?: number;
  readonly decoderMode?: "hw" | "sw" | "mixed" | "none";
  readonly peakSurfaces?: number;
  readonly leafRasterizations?: number;
  readonly float16Surfaces?: number;
  readonly canvasInputCpuReadbacks?: number;
  readonly peakWebGlCanvasContexts?: number;
  readonly activeFramebuffers?: number;
  readonly gpuLedgerPeakBytes?: number;
  readonly temporalShutterFastDraws?: number;
  readonly temporalShutterBypassed?: number;
  readonly temporalInvariantHits?: number;
  readonly space3dFastDraws?: number;
  readonly space3dBspDraws?: number;
  readonly fusedColorTransferPasses?: number;
  readonly fusedClearPasses?: number;
  readonly directSurfaceHandoffs?: number;
  readonly builtinEvaluatorCalls?: number;
  readonly cachedSegmentFrames?: number;
  readonly passthroughFrames?: number;
};

export type PictureVideoExecutionReport = {
  readonly renderer: PictureVideoRenderer;
  readonly capture: PictureVideoCaptureMode;
  readonly encoder: PictureVideoEncoder;
  readonly codec?: string;
  readonly hardwareEncoder?: boolean;
  readonly gpuBackend?: "webgpu" | "webgl2";
  readonly gpuBackendReason?: string;
  readonly gpuRenderer?: string;
  readonly hardwareGpu?: boolean;
  readonly throughputFps?: number;
  readonly timings?: PictureVideoExecutionTimings;
  readonly fallbackReason?: string;
  /** Stored segments rendered again because their encoding could not be joined with the rest. */
  readonly replacedSegments?: number;
};

/** What one render pass reports about how it ran. */
export type PictureVideoExecutionDetail = Omit<PictureVideoExecutionReport, "renderer" | "throughputFps" | "hardwareEncoder"> & {
  readonly frames: number;
  readonly hardwareEncoder: boolean;
};

export type PictureAudioStemResult = {
  readonly bus: string;
  readonly name: string;
  readonly resource: MediaResource;
};

export type PictureDeliveryOutputFile = {
  readonly resource: MediaResource;
  readonly width: number;
  readonly height: number;
  readonly frame?: number;
  readonly seconds?: number;
  readonly page?: number;
  readonly pages?: number;
  readonly frames?: readonly PictureStillFrameMetadata[];
};

export type PictureVideoExecutionResult = {
  readonly resource: MediaResource;
  readonly execution: PictureVideoExecutionReport;
  readonly stems?: readonly PictureAudioStemResult[];
  readonly outputs?: readonly PictureDeliveryOutputFile[];
};

export type PictureVideoExecutionProgress =
  | { readonly phase: "visual"; readonly completedFrames: number; readonly totalFrames: number }
  | { readonly phase: "audio"; readonly completedStems?: number; readonly totalStems?: number }
  | { readonly phase: "mux" };

export type PictureVideoExecutionOptions = {
  readonly destination: string;
  /** Browser tab that asked for the delivery. Absent for CLI and Agent requests. */
  readonly clientId?: string;
  readonly overwrite?: boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: PictureVideoExecutionProgress) => void;
};

export interface PictureVideoExecution {
  readonly renderer: PictureVideoRenderer;
  execute(plan: PictureVideoDeliveryPlan, options: PictureVideoExecutionOptions): Promise<PictureVideoExecutionResult>;
}

/** One MP4 piece of a delivery that the requesting browser joins itself. */
export type PictureBrowserDeliverySegment =
  /** Rendered by that browser and still in its own storage. */
  | { readonly kind: "browser"; readonly opfsKey: string; readonly frameCount: number }
  /** Copied losslessly from project Media by the Host and served from a same-origin URL. */
  | { readonly kind: "host"; readonly url: string; readonly frameCount: number };

/** Everything a remote browser needs to write the finished MP4 without uploading video. */
export type PictureBrowserDelivery = {
  readonly width: number;
  readonly height: number;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly totalFrames: number;
  readonly colorimetry?: PictureOutputColorimetry;
  /** Same-origin URL of the Host-mixed ADTS AAC audio. */
  readonly audioUrl?: string;
  readonly segments: readonly PictureBrowserDeliverySegment[];
  readonly execution: PictureVideoExecutionReport;
};

/** Keeps the Host files of one browser delivery available until the browser has read them. */
export type PictureBrowserDeliveryHandle = {
  readonly delivery: PictureBrowserDelivery;
  /** Called whenever the browser reads one of the files. */
  onActivity(listener: () => void): () => void;
  close(): Promise<void>;
};

export interface PictureVideoExecutor {
  observeCapabilities(): Promise<PictureVideoCapabilities>;
  subscribeCapabilities?(listener: () => void): () => void;
  prepare(renderer?: PictureVideoRenderer, signal?: AbortSignal): Promise<PictureVideoExecution>;
  executeAudio?(plan: PictureAudioDeliveryPlan, options: PictureVideoExecutionOptions): Promise<PictureVideoExecutionResult>;
  executeAudioStems?(plan: PictureAudioStemsDeliveryPlan, options: PictureVideoExecutionOptions): Promise<PictureVideoExecutionResult>;
  validateAudio?(program: AudioProgram, range?: TemporalRange): void;
  /** Render every missing segment in the requesting remote browser, for that browser to join. */
  executeForBrowser?(
    plan: PictureVideoDeliveryPlan,
    options: Pick<PictureVideoExecutionOptions, "signal" | "onProgress"> & { readonly clientId: string },
  ): Promise<PictureBrowserDeliveryHandle>;
}

export type PictureRenderSegmentPriority = "playhead" | "forward" | "backward";

export type PictureRenderSegmentStatus = "clean" | "dirty" | "queued" | "rendering" | "failed";

export type PictureRenderSegmentLocation =
  | { readonly kind: "host-disk"; readonly path: string }
  | { readonly kind: "client-opfs"; readonly browserId: string; readonly opfsKey: string };

export type PictureRenderSegmentArtifact = {
  readonly signature: string;
  readonly resource: MediaResource;
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly quality: PictureRasterRequest["quality"];
  /** Target video bitrate in bits/sec used when encoding this segment. */
  readonly bitrate?: number;
  /** Working compositor color space ("srgb" | "linear-srgb"). */
  readonly colorSpace?: "srgb" | "linear-srgb";
  readonly encoder?: PictureVideoEncoder;
  readonly codec?: string;
  readonly colorimetry?: PictureOutputColorimetry;
  readonly hardwareEncoder?: boolean;
  /** Host disk for renders on this machine, or the storage of the remote browser that rendered it. */
  readonly location: PictureRenderSegmentLocation;
};

export type PictureRenderSegmentSlice = {
  readonly signature: string;
  /** ProgrammeFrame start index within the compiled program. */
  readonly startFrame: number;
  readonly frameCount: number;
};

export type PictureRenderSegmentJob = {
  readonly scope: string;
  readonly signature: string;
  readonly kind: "still" | "video";
  readonly priority: PictureRenderSegmentPriority;
  readonly order: number;
  readonly width: number;
  readonly height: number;
  /** ProgrammeFrame start index when rendering a single segment without explicit slices (defaults to 0). */
  readonly startFrame?: number;
  readonly frameCount: number;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly quality: PictureRasterRequest["quality"];
  /** Optional explicit target bitrate in bits/sec (defaults to `computeH264TargetBitrate`). */
  readonly bitrate?: number;
  /** Optional span identity so consecutive sequential sub-segments retain live component instances. */
  readonly spanKey?: string;
  /**
   * Optional contiguous sub-slices emitted in one unbroken rollout pass (used for long `sequential` spans
   * so stateful simulations advance continuously across slice boundaries without cold-start discontinuity).
   */
  readonly slices?: readonly PictureRenderSegmentSlice[];
  /** Lazy program producer invoked only when the job is actually scheduled to execute. */
  readonly compileProgram: (signal: AbortSignal) => Promise<PictureFrameRequest["program"]>;
};

export type PictureRenderSegmentEvent = {
  readonly scope: string;
  readonly signature: string;
  readonly status: PictureRenderSegmentStatus;
  readonly artifact?: PictureRenderSegmentArtifact;
  readonly diagnostic?: string;
};

export type PictureRenderImmediateOptions = {
  readonly signal?: AbortSignal;
  /** Browser tab that has to render, when the request came from one. */
  readonly clientId?: string;
  /** Render again even though the segment is stored. */
  readonly replace?: boolean;
  readonly onProgress?: (completedFrames: number) => void;
  readonly onRendered?: (detail: PictureVideoExecutionDetail) => void;
};

/**
 * Host-owned content-addressed closed-GOP MP4 segment store and single-slot background prerender queue.
 * Lives under ApplicationHost / LocalRenderRuntime (never inside ProjectHost or browser main thread).
 */
export interface PictureRenderSegmentStore {
  /**
   * Find a stored segment. `reader` limits the result to what its caller can read directly: Host disk,
   * and the storage of `browserId`.
   */
  lookup(
    scope: string,
    signature: string,
    reader?: { readonly browserId?: string },
  ): Promise<PictureRenderSegmentArtifact | undefined>;
  /** Connected remote browsers that each hold their own copy of a segment. */
  browsersStoring(scope: string, signature: string): readonly string[];
  /** Copy a segment out of the browser that stores it, for the Host to join. False when the browser no longer has it. */
  copyFromBrowser(artifact: PictureRenderSegmentArtifact, destination: string, signal?: AbortSignal): Promise<boolean>;
  /** Pin a cached host-disk artifact against background LRU disk eviction until the returned release callback runs. */
  pinArtifact(artifact: PictureRenderSegmentArtifact): () => void;
  /** Render ahead of all background work and keep the result, exactly like a prerendered segment. */
  renderImmediate(
    job: Omit<PictureRenderSegmentJob, "priority" | "order">,
    options?: PictureRenderImmediateOptions,
  ): Promise<readonly PictureRenderSegmentArtifact[]>;
  /** Forget one stored segment that could not be read, so it is rendered again. */
  invalidate(scope: string, signature: string): Promise<void>;
  enqueue(job: PictureRenderSegmentJob): Promise<PictureRenderSegmentArtifact>;
  cancel(scope: string, signature: string): void;
  cancelScope(scope: string): void;
  clearScope(scope: string): Promise<void>;
  /** Subscribe to render-client topology changes (e.g. OPFS client connect/disconnect). */
  subscribeTopology?(listener: () => void): () => void;
  /** True when the host render worker has observed a software fallback GPU adapter (WARP / SwiftShader). */
  isSoftwareGpu?(): boolean;
  subscribe(listener: (event: PictureRenderSegmentEvent) => void): () => void;
}
