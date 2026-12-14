import type { AudioProgram } from "../audio/index.js";
import type {
  CachedSubtreeReplacement,
  HtmlFrameRequest,
  HtmlRasterRequest,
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

export type HtmlVideoContactSheetSpec = {
  readonly columns: number;
  readonly rows: number;
  /** Optional rendered cell width in pixels (defaults to profile picture width). */
  readonly cellWidth?: number;
  /** Optional rendered cell height in pixels (defaults to profile picture height). */
  readonly cellHeight?: number;
  /** Render per-cell timestamp/frame labels below each cell (defaults to true). */
  readonly labels?: boolean;
};

export type HtmlStillFrameMetadata = {
  /** Zero-based frame index on the composition edit timeline. */
  readonly frame: number;
  /** Timestamp in seconds on the composition edit timeline. */
  readonly seconds: number;
};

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
    /**
     * Discrete 0-based frame indices inside the selected range (or whole composition when range is omitted)
     * for still-image delivery ("png" | "jpg"). Must be strictly increasing non-negative integers.
     */
    readonly frames?: readonly number[];
    /** Paginated contact-sheet grid layout for still-image delivery ("png" | "jpg"). */
    readonly sheet?: HtmlVideoContactSheetSpec;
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
  /** Timeline metadata for each frame in a still-image delivery (aligned 1:1 with visual.program frames). */
  readonly stillFrames?: readonly HtmlStillFrameMetadata[];
  /** Optional contact-sheet layout for still-image delivery. */
  readonly sheet?: HtmlVideoContactSheetSpec;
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

export interface HtmlFrameExecutor {
  capture(request: HtmlFrameRequest, signal?: AbortSignal): Promise<Uint8Array>;
  captureFrames?(request: HtmlFrameRequest, signal?: AbortSignal): Promise<readonly Uint8Array[]>;
  openCapture?(request: Pick<HtmlRasterRequest, "program" | "picture">, signal?: AbortSignal): Promise<HtmlFrameCapture>;
}

export interface HtmlFrameCapture {
  captureFrames(frames: readonly number[], signal?: AbortSignal): Promise<readonly Uint8Array[]>;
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
  readonly host?: {
    readonly platform: string;
    readonly arch: string;
    readonly availableCores: number;
    readonly totalMemoryBytes: number;
    readonly videoEncoder: HtmlVideoEncoder;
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

export type HtmlVideoRendererAvailability = { readonly renderer: HtmlVideoRenderer } & (
  | { readonly state: "available" }
  | { readonly state: "unavailable"; readonly diagnostic: string }
);

export type HtmlVideoCapabilities = {
  readonly renderers: readonly HtmlVideoRendererAvailability[];
  readonly defaultRenderer?: HtmlVideoRenderer;
  readonly hardware?: HtmlVideoHardwareProfile;
  /** False when the active render client is remote and cannot stream uncompressed raw RGBA frames. */
  readonly supportsRawRgba?: boolean;
};

export type HtmlVideoExecutionTimings = {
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

export type HtmlDeliveryOutputFile = {
  readonly resource: MediaResource;
  readonly width: number;
  readonly height: number;
  readonly frame?: number;
  readonly seconds?: number;
  readonly page?: number;
  readonly pages?: number;
  readonly frames?: readonly HtmlStillFrameMetadata[];
};

export type HtmlVideoExecutionResult = {
  readonly resource: MediaResource;
  readonly execution: HtmlVideoExecutionReport;
  readonly stems?: readonly HtmlAudioStemResult[];
  readonly outputs?: readonly HtmlDeliveryOutputFile[];
};

export type HtmlVideoExecutionProgress =
  | { readonly phase: "visual"; readonly attempt: "initial" | "retry";
      readonly completedFrames: number; readonly totalFrames: number }
  | { readonly phase: "audio"; readonly completedStems?: number; readonly totalStems?: number }
  | { readonly phase: "mux" };

export type HtmlVideoExecutionOptions = {
  readonly destination: string;
  readonly overwrite?: boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: HtmlVideoExecutionProgress) => void;
};

export interface HtmlVideoExecution {
  readonly renderer: HtmlVideoRenderer;
  execute(plan: HtmlVideoDeliveryPlan, options: HtmlVideoExecutionOptions): Promise<HtmlVideoExecutionResult>;
}

export type HtmlClientDownloadSegment =
  | {
      readonly kind: "client-opfs";
      readonly startFrame: number;
      readonly endFrameExclusive: number;
      readonly signature: string;
      readonly clientId: string;
      readonly opfsKey: string;
    }
  | {
      readonly kind: "host-mp4";
      readonly startFrame: number;
      readonly endFrameExclusive: number;
      /** Same-origin `/__render-stage/:stageId/...` URL serving a closed-GOP MP4 segment or passthrough clip. */
      readonly url: string;
    }
  | {
      readonly kind: "gpu-render";
      readonly startFrame: number;
      readonly endFrameExclusive: number;
      readonly sequential: boolean;
    };

export type HtmlClientDownloadPlan = {
  readonly sessionId: string;
  /** Same-origin `/__render-stage/:stageId/` path (present whenever GPU rendering is required). */
  readonly stagePath?: string;
  /** Same-origin `/__render-stage/:stageId/...` URL to Host-rendered ADTS AAC audio stream (~1 MB/min). */
  readonly audioUrl?: string;
  readonly width: number;
  readonly height: number;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly totalFrames: number;
  readonly quality: HtmlRasterRequest["quality"];
  readonly bitrate: number;
  readonly gopFrames: number;
  readonly colorimetry?: PictureOutputColorimetry;
  readonly segments: readonly HtmlClientDownloadSegment[];
  readonly cachedOpfsFrames: number;
  readonly passthroughFrames: number;
  readonly gpuFrames: number;
};

export type HtmlClientDownloadSession = {
  readonly plan: HtmlClientDownloadPlan;
  close(): Promise<void>;
};

export interface HtmlVideoExecutor {
  observeCapabilities(): Promise<HtmlVideoCapabilities>;
  subscribeCapabilities?(listener: () => void): () => void;
  prepare(renderer?: HtmlVideoRenderer, signal?: AbortSignal): Promise<HtmlVideoExecution>;
  executeAudio?(plan: HtmlAudioDeliveryPlan, options: HtmlVideoExecutionOptions): Promise<HtmlVideoExecutionResult>;
  executeAudioStems?(plan: HtmlAudioStemsDeliveryPlan, options: HtmlVideoExecutionOptions): Promise<HtmlVideoExecutionResult>;
  validateAudio?(program: AudioProgram, range?: TemporalRange): void;
  /**
   * Prepare a browser-local zero-video-upload MP4 download session sharing the identical Stage 3
   * `ExecutionPlan` and Host `AudioExecutor` AAC stream over a same-origin mounted `RenderStage`.
   */
  prepareClientDownload?(
    plan: HtmlVideoDeliveryPlan,
    options?: { readonly clientId?: string; readonly signal?: AbortSignal },
  ): Promise<HtmlClientDownloadSession>;
}

export type HtmlRenderSegmentPriority = "playhead" | "forward" | "backward";

export type HtmlRenderSegmentStatus = "clean" | "dirty" | "queued" | "rendering" | "failed";

export type HtmlRenderSegmentLocation =
  | { readonly kind: "host-disk"; readonly path: string }
  | { readonly kind: "client-opfs"; readonly clientId: string; readonly opfsKey: string };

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
  /** Explicit physical storage location (`host-disk` vs `client-opfs(clientId)`). */
  readonly location?: HtmlRenderSegmentLocation;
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

export type HtmlRenderSubtreeJob = {
  readonly scope: string;
  readonly subtreeSignature: string;
  readonly priority: HtmlRenderSegmentPriority;
  readonly order: number;
  /** Lazy program & node producer invoked only when the idle subtree job actually runs. */
  readonly compileSubtree: (signal: AbortSignal) => Promise<{
    readonly program: HtmlFrameRequest["program"];
    readonly nodeId: string;
  }>;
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
export type HtmlRenderForegroundPressure = "interactive" | "sustained";

export interface HtmlRenderSegmentStore {
  lookup(scope: string, signature: string): Promise<HtmlRenderSegmentArtifact | undefined>;
  /**
   * Ensure a cached segment stored in a connected browser's OPFS is materialized onto host disk
   * (e.g. for Host/CLI FFmpeg delivery) without re-rendering on the GPU. Returns `undefined` if
   * the segment is unavailable or the owning client is disconnected.
   */
  materializeToHostDisk?(
    scope: string,
    signature: string,
    signal?: AbortSignal,
  ): Promise<HtmlRenderSegmentArtifact | undefined>;
  /** Look up a cached straight-alpha heavy subtree artifact by content-addressed `subtreeSignature`. */
  lookupSubtree?(
    scope: string,
    subtreeSignature: string,
    options?: { readonly targetClientId?: string; readonly requireHostDisk?: boolean },
  ): Promise<CachedSubtreeReplacement | undefined>;
  /** Render and persist a straight-alpha heavy subtree artifact for graph-level reuse across preview and export. */
  cacheSubtree?(
    scope: string,
    program: HtmlFrameRequest["program"],
    nodeId: string,
    signal?: AbortSignal,
  ): Promise<CachedSubtreeReplacement>;
  /** Enqueue a preemptible background idle render for a heavy closed subtree candidate. */
  enqueueSubtree?(job: HtmlRenderSubtreeJob): Promise<CachedSubtreeReplacement>;
  /** Cancel a queued or in-flight background subtree cache job. */
  cancelSubtree?(scope: string, subtreeSignature: string): void;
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
    pressure?: HtmlRenderForegroundPressure,
  ): void;
  releaseForegroundLease(leaseId: string): void;
  /** True when the host render worker has observed a software fallback GPU adapter (WARP / SwiftShader). */
  isSoftwareGpu?(): boolean;
  subscribe(listener: (event: HtmlRenderSegmentEvent) => void): () => void;
}
