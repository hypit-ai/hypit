import type {
  CompositorBackendKind,
  CompositorBackendPreference,
  OpfsSegmentMetaWire,
  PictureFrameRequest,
  PictureProgramState,
  PictureProgramUpdate,
  PictureRasterRequest,
  PictureWorkerExportRequest,
  PictureWorkerExportResult,
  PictureWorkerStillExportRequest,
  PictureWorkerStillExportResult,
} from "@hypit/picture-program";
import type {
  PictureRenderSegmentStore,
  PictureVideoCaptureMode,
  PictureVideoDeliveryCacheHint,
  PictureVideoEncoder,
  PictureVideoExecutionTimings,
  PictureVideoFormat,
} from "@hypit/picture-program/video";
import type { GpuRendererInfo, RenderClientProfile } from "./hardware.js";
import type { ContainerMuxer } from "./ports.js";
import type {
  ExportStreamHandle,
  ExportStreamTarget,
  RenderStageRegistry,
  StillStreamHandle,
  StillStreamTarget,
} from "./server.js";
import type { LocalWarmRenderWorker } from "./warm-worker.js";

export type PictureRenderProgress = {
  readonly completedFrames: number;
  readonly totalFrames: number;
};

export type PictureVisualExecutionTelemetry = {
  readonly capture: PictureVideoCaptureMode;
  readonly encoder: PictureVideoEncoder;
  readonly codec?: string;
  readonly hardwareEncoder: boolean;
  readonly latencyMode?: "quality" | "realtime";
  readonly gpuBackend?: CompositorBackendKind;
  readonly gpuBackendReason?: string;
  readonly gpuRenderer?: string;
  readonly hardwareGpu?: boolean;
  readonly timings?: PictureVideoExecutionTimings;
  readonly fallbackReason?: string;
  readonly colorimetry?: import("@hypit/picture-program").PictureOutputColorimetry;
};

export type WorkerVisualExportSink = "encoded-h264" | "raw-rgba";
export type WorkerVisualExportRequest = PictureWorkerExportRequest;
export type WorkerVisualExportResult = PictureWorkerExportResult;
export type WorkerStillExportRequest = PictureWorkerStillExportRequest;
export type WorkerStillExportResult = PictureWorkerStillExportResult;

export type LocalPictureRenderOptions = {
  readonly ffmpegPath?: string;
  readonly ffprobePath?: string;
  /** Optional host-owned LRU directory for lossless container remuxes (MKV/TS/FLV -> faststart MP4). */
  readonly remuxCacheRoot?: string;
  /** Optional callback notifying the host-wide disk cache quota manager after committing a remux/Tier A cache file. */
  readonly onRemuxWrite?: () => void;
  /** Optional shared same-origin RenderStage registry mounted on ApplicationHost (`/__render-stage/:stageId/*`). */
  readonly stageRegistry?: RenderStageRegistry;
  /** Optional explicit compositor backend preference (`"auto"` | `"webgpu"` | `"webgl2"`). */
  readonly preferredBackend?: CompositorBackendPreference;
  /** Optional host-owned warm Chromium/WebGPU/WebCodecs worker shared across segment caching and exports. */
  readonly warmWorker?: LocalWarmRenderWorker;
  /** Optional host-owned RenderCache store for closed-GOP segment reuse during delivery. */
  readonly segmentStore?: PictureRenderSegmentStore;
  /** Optional delivery cache hint (scope + segment signatures) supplied by NLE compilation. */
  readonly cache?: PictureVideoDeliveryCacheHint;
  /** Allow lossless H.264 stream-copy pass-through on unmodified IDR-aligned spans (defaults to true for standard/high MP4). */
  readonly smartRender?: boolean;
  /** Whether the executing WebCodecs client supports direct 8-bit HEVC decoding (defaults to client profile platform). */
  readonly allowHevcDirect?: boolean;
  /** Optional pinned render client ID matching the GPU gate reservation acquired for this export/render. */
  readonly targetClientId?: string;
  readonly videoEncoder?: PictureVideoEncoder;
  readonly format?: PictureVideoFormat;
  /** Optional loop count for animated image formats ("gif" | "webp"). Defaults to 0 (infinite). */
  readonly loop?: number;
  /** Optional rendered audio WAV path promise for single-pass MP4 muxing. */
  readonly audioPathPromise?: Promise<string | undefined>;
  /** Invoked when visual delivery already muxed `audioPathPromise` into `destination`. */
  readonly onAudioMuxed?: () => void;
  /** Optional Stage 4 ContainerMuxer port (remux/extract/concat/mux) injected by LocalRenderRuntime. */
  readonly muxer?: ContainerMuxer;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: PictureRenderProgress) => void;
  readonly onGpuObserved?: (info: GpuRendererInfo) => void;
  readonly onExecutionDetail?: (detail: PictureVisualExecutionTelemetry) => void;
};

export type StagedPictureFiles = {
  readonly state: PictureProgramState;
  readonly directory: string;
  /** Explicit Programme URL paths served from live local resources by reusable capture pages. */
  readonly referencedArtifacts: ReadonlyMap<string, string>;
};

export type StagedPictureProgram = StagedPictureFiles & {
  readonly url: string;
  readonly registerExportStream: (
    token: string,
    target: ExportStreamTarget,
    onProgress?: (progress: PictureRenderProgress) => void,
  ) => ExportStreamHandle;
  readonly registerStillStream: (
    token: string,
    target: StillStreamTarget,
    onProgress?: (progress: PictureRenderProgress) => void,
  ) => StillStreamHandle;
};

export type PictureFrameCaptureFormatOptions = {
  readonly format?: "png" | "jpg";
  readonly quality?: number;
};

export type PictureFrameCaptureWorker = {
  /** Apply a versioned program update at a frame boundary, preserving unaffected instances. */
  readonly update: (update: PictureProgramUpdate) => Promise<void>;
  readonly capture: (
    frame: number,
    transparent: boolean,
    signal?: AbortSignal,
    options?: PictureFrameCaptureFormatOptions,
  ) => Promise<Uint8Array>;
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

export type GpuHibernationLeaseRequest = {
  /** `"loopback"` covers every co-located loopback client on this host; `"client"` targets one remote client ID. */
  readonly scope: "loopback" | "client";
  readonly targetClientId?: string;
  /** Client ID hosting the high-priority export worker (exempts its active bridge worker from pause). */
  readonly executingClientId?: string;
  readonly reason: string;
  readonly signal?: AbortSignal;
};

/**
 * Transport-agnostic GPU picture worker backend (local loopback headless Chromium,
 * remote browser WebSocket bridge, or a dynamic composite router over both).
 */
export type PictureWorkerBackend = {
  readonly id: string;
  /** Physical co-location of the active execution client (`"loopback"` = same machine as Host). */
  readonly locality: "loopback" | "remote";
  /** Whether workers opened on the currently active backend support uncompressed `raw-rgba` streaming. */
  readonly activeSupportsRawRgba?: boolean;
  observeAvailability(): Promise<PictureWorkerBackendAvailability>;
  clientProfile(): RenderClientProfile | undefined;
  /** Optional profile lookup for a specific connected client ID (multi-client / W6 locality checks). */
  clientProfileFor?(clientId: string): RenderClientProfile | undefined;
  /**
   * Optional capability resolver returning a loopback backend capable of streaming
   * uncompressed `raw-rgba` frames (HEVC, ProRes, VP9, GIF/WebP, straight alpha, and
   * H.264 raw-rgba fallback).
   * - Loopback backends return themselves.
   * - Remote WebSocket bridges return `undefined`.
   * - Composite routers resolve to their configured loopback backend (if any) without
   *   perturbing default remote-browser routing for WebCodecs / OPFS preview & MP4.
   */
  resolveRawRgbaBackend?(): PictureWorkerBackend | undefined;
  createWorker(
    request: PictureRasterRequest | PictureFrameRequest,
    staged: StagedPictureProgram,
    options: LocalPictureRenderOptions,
  ): Promise<PictureFrameCaptureWorker>;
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
  /** Optional best-effort persistence of OPFS segment metadata sidecars for cross-reload recovery. */
  writeOpfsMeta?(input: {
    readonly clientId: string;
    readonly opfsKey: string;
    readonly meta: OpfsSegmentMetaWire;
  }): void;
  /**
   * Acquire a physical-GPU hibernation lease over connected browser clients sharing the executing GPU.
   * Resolves once targeted clients acknowledge hibernation (or timeout) and returns an idempotent release fn.
   */
  acquireGpuHibernationLease?(request: GpuHibernationLeaseRequest): Promise<() => void>;
  onTopologyChanged?(listener: () => void): () => void;
  close?(): Promise<void>;
};

/** Resolve the single loopback backend capable of uncompressed `raw-rgba` delivery, if any. */
export function resolveRawRgbaPictureBackend(
  backend: PictureWorkerBackend | undefined,
): PictureWorkerBackend | undefined {
  if (backend === undefined) return undefined;
  if (backend.resolveRawRgbaBackend !== undefined) return backend.resolveRawRgbaBackend();
  return backend.locality === "loopback" ? backend : undefined;
}

/** Return true iff workers opened directly on `backend`'s currently active route accept `raw-rgba`. */
export function activeBackendSupportsRawRgba(
  backend: PictureWorkerBackend | undefined,
): boolean {
  if (backend === undefined) return false;
  if (backend.activeSupportsRawRgba !== undefined) return backend.activeSupportsRawRgba;
  return resolveRawRgbaPictureBackend(backend) === backend;
}
