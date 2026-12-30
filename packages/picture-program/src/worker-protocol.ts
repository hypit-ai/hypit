import type { PictureProgramState, PictureProgramUpdate, PictureProgramVideoSourceOverride } from "./program.js";
import type { PictureFrameRate, PictureFrameSpan, PictureOutputColorimetry } from "./types.js";
import type { CompositorBackendKind, CompositorBackendPreference, HostGpuDriverInfo } from "./backend-policy.js";
import type { PictureNodeOverride } from "./gpu-compositor.js";
import type { StillFrameMetadataLike } from "./contact-sheet.js";
import type { PictureRenderSegmentArtifact } from "./video/index.js";

/**
 * Unified Stage 2 -> Stage 3 Dedicated Web Worker RPC contract shared identically by
 * Studio live preview, local headless Chromium workers, and future remote Web Workers.
 */

export type PictureWorkerPresentOptions = {
  readonly density?: number;
  readonly lookAhead?: number;
  readonly draft?: boolean;
  readonly policyMode?: string;
  readonly nodeOverrides?: readonly PictureNodeOverride[];
  readonly sourceRenditions?: Readonly<Record<string, PictureProgramVideoSourceOverride>>;
};

/** Mutually exclusive destination for `encoded-h264` export output. */
export type PictureWorkerEncodedH264Destination =
  | {
      readonly kind: "upload";
      /** HTTP upload endpoint for streaming Annex-B chunks to Host. */
      readonly uploadChunkUrl: string;
    }
  | {
      readonly kind: "opfs";
      /** Write a faststart BT.709 MP4 directly into browser OPFS under this key with zero video upload. */
      readonly opfsKey: string;
    };

export type PictureWorkerExportRequest =
  | {
      readonly sink: "encoded-h264";
      readonly startFrame: number;
      readonly endFrameExclusive: number;
      readonly width: number;
      readonly height: number;
      readonly frameRate: PictureFrameRate;
      readonly bitrate: number;
      readonly gopFrames: number;
      readonly destination: PictureWorkerEncodedH264Destination;
      readonly progressUrl?: string;
      /** Optional pacing profile: `"background"` yields GPU queue depth to 1 and honors worker `setPaused` gates. */
      readonly pacing?: "background";
      /** Frame the next request starts with. Its video is decoded while this one finishes. */
      readonly nextFrame?: number;
    }
  | {
      readonly sink: "raw-rgba";
      readonly startFrame: number;
      readonly endFrameExclusive: number;
      readonly width: number;
      readonly height: number;
      readonly frameRate: PictureFrameRate;
      readonly alpha: "opaque" | "straight";
      /** Packed output channel precision for Sink B readback: 8-bit `rgba` (4 B/px) or 16-bit `rgba64le` (8 B/px). */
      readonly bitDepth: 8 | 16;
      readonly background?: string;
      readonly uploadChunkUrl: string;
      readonly progressUrl?: string;
      readonly pacing?: "background";
    };

export type PictureWorkerStillExportRequest = {
  readonly format: "png" | "jpg";
  readonly quality: number;
  readonly startFrame: number;
  readonly endFrameExclusive: number;
  /** Optional explicit slot ordinals within the compiled programme to export (used when temporal support frames were expanded). */
  readonly frames?: readonly number[];
  readonly width: number;
  readonly height: number;
  readonly alpha: "opaque" | "straight";
  readonly background?: string;
  readonly uploadStillUrl: string;
  readonly progressUrl?: string;
  readonly stillFrames?: readonly StillFrameMetadataLike[];
  readonly sheet?: {
    readonly columns: number;
    readonly rows: number;
    readonly labels?: boolean;
  };
};

export type PictureWorkerTimings = {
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
};

export type PictureWorkerExportResult = {
  readonly sink: "encoded-h264" | "raw-rgba";
  readonly encodedFrames: number;
  readonly codec?: string;
  readonly hardwareEncoder: boolean;
  readonly latencyMode?: "quality" | "realtime";
  readonly bytesWritten: number;
  readonly timings: PictureWorkerTimings;
  readonly colorimetry?: PictureOutputColorimetry;
  readonly encoderFallback?: string;
  /** Set when `encoded-h264` wrote a faststart MP4 directly into browser OPFS. */
  readonly opfsKey?: string;
};

export type PictureWorkerStillExportResult = {
  readonly encodedOutputs: number;
  readonly bytesWritten: number;
  readonly timings: PictureWorkerTimings;
};

export type PictureWorkerDeviceFailureKind =
  | "secure-context"
  | "adapter-unavailable"
  | "device-lost"
  | "unknown";

export type PictureWorkerDeviceStateEvent = {
  readonly state: "idle" | "ready" | "recovering" | "failed";
  readonly epoch: number;
  readonly silent?: boolean;
  readonly gpuBusy?: boolean;
  readonly reason?: string;
  readonly failureKind?: PictureWorkerDeviceFailureKind;
  readonly message?: string;
  readonly gpuBackend?: CompositorBackendKind;
  readonly gpuBackendReason?: string;
  readonly hardwareGpu?: boolean;
  readonly gpuVendor?: string;
  readonly gpuArchitecture?: string;
  readonly gpuRenderer?: string;
  readonly isFallbackAdapter?: boolean;
};

export type PictureWorkerDiagnosticEvent = {
  readonly at: string;
  readonly kind:
    | "device-ready"
    | "device-lost"
    | "device-failed"
    | "gpu-error"
    | "decoder-stall"
    | "decoder-reset"
    | "decoder-fallback-sw"
    | "render-error";
  readonly detail?: string;
  readonly data?: Readonly<Record<string, string | number | boolean>>;
};

export type PictureWorkerDiagnosticsSnapshot = {
  readonly mode: "interactive" | "headless";
  readonly deviceState: "idle" | "ready" | "recovering" | "failed";
  readonly epoch: number;
  readonly gpu: {
    readonly backend: CompositorBackendKind;
    readonly backendReason?: string;
    readonly vendor: string;
    readonly architecture: string;
    readonly renderer: string;
    readonly hardwareAccelerated: boolean;
    readonly isFallbackAdapter: boolean;
  } | null;
  readonly ledger: {
    readonly totalBytes: number;
    readonly budgetBytes: number;
    readonly peakBytes: number;
  } | null;
  readonly videoPool: {
    readonly maxActiveDecoders: number;
    readonly activeDecoders: number;
    readonly l1Frames: number;
    readonly peakL1Frames: number;
    readonly peakInFlightSurfaces: number;
    readonly decoderResets: number;
    readonly decoderMode: "hw" | "sw" | "mixed" | "none";
  };
  readonly canvasLeaves: {
    readonly activeCount: number;
    readonly peakWebGlContexts: number;
  };
  readonly recentEvents: readonly PictureWorkerDiagnosticEvent[];
};

export type PictureWorkerRpcRequest =
  | {
      readonly id: number;
      readonly kind: "init";
      readonly state: PictureProgramState;
      readonly baseUrl: string;
      readonly mode?: "interactive" | "headless";
      readonly canvas?: unknown;
      readonly preferredBackend?: CompositorBackendPreference;
      readonly hostGpuDriverInfo?: HostGpuDriverInfo | null;
    }
  | { readonly id: number; readonly kind: "prepare"; readonly selection?: readonly PictureFrameSpan[] }
  | { readonly id: number; readonly kind: "update"; readonly update: PictureProgramUpdate; readonly baseUrl?: string }
  | { readonly id: number; readonly kind: "ensureGpuReady" }
  | { readonly id: number; readonly kind: "getGpuInfo" }
  | { readonly id: number; readonly kind: "getDeviceState" }
  | { readonly id: number; readonly kind: "getDiagnostics" }
  | { readonly id: number; readonly kind: "warmFrame"; readonly frame: number; readonly options?: PictureWorkerPresentOptions }
  | { readonly id: number; readonly kind: "seekFrame"; readonly frame: number; readonly options?: PictureWorkerPresentOptions }
  | { readonly id: number; readonly kind: "playFrame"; readonly frame: number; readonly options?: PictureWorkerPresentOptions }
  | { readonly id: number; readonly kind: "prefetchSegment"; readonly signature: string; readonly url: string }
  | { readonly id: number; readonly kind: "presentSegmentFrame"; readonly signature: string; readonly url: string; readonly localFrame: number }
  | { readonly id: number; readonly kind: "captureFrame"; readonly frame: number; readonly transparent: boolean; readonly format?: "png" | "jpg"; readonly quality?: number }
  | { readonly id: number; readonly kind: "exportVisualRange"; readonly request: PictureWorkerExportRequest }
  | { readonly id: number; readonly kind: "exportStills"; readonly request: PictureWorkerStillExportRequest }
  | { readonly id: number; readonly kind: "setPaused"; readonly paused: boolean }
  | { readonly id: number; readonly kind: "hibernate" }
  | { readonly id: number; readonly kind: "cancel"; readonly targetId?: number }
  | { readonly id: number; readonly kind: "dispose" };

export type PictureWorkerRpcMessage =
  | { readonly kind: "result"; readonly id: number; readonly value: unknown }
  | { readonly kind: "error"; readonly id: number; readonly message: string; readonly name?: string; readonly code?: string }
  | { readonly kind: "device-state"; readonly detail: PictureWorkerDeviceStateEvent };

// ---------------------------------------------------------------------------
// Host <-> Remote Browser Render Worker Bridge Wire Protocol (`/api/render-worker`)
// ---------------------------------------------------------------------------

export const RENDER_WORKER_BRIDGE_PROTOCOL_VERSION = 2 as const;

/**
 * Capability truth stage for a browser render client profile:
 * - `"probed"`: main-thread WebGL 2 / pre-WebGPU policy estimate before any Worker initialized a GPU backend.
 * - `"verified"`: authoritative `GpuInfo` observed from a live Dedicated Worker after `createCompositorBackend()`.
 */
export type GpuCapabilityStage = "probed" | "verified";

export type RemoteRenderClientProfileWire = {
  /** One browser tab. */
  readonly clientId: string;
  /** One browser profile. Its tabs share the same storage. */
  readonly browserId: string;
  readonly visible: boolean;
  readonly focused: boolean;
  readonly capabilityStage?: GpuCapabilityStage;
  readonly platform?: string;
  readonly arch?: string;
  readonly gpuBackend?: CompositorBackendKind;
  readonly gpuBackendReason?: string;
  readonly hasWebGl2?: boolean;
  readonly gpuVendor?: string;
  readonly gpuArchitecture?: string;
  readonly gpuRenderer?: string;
  readonly hardwareGpu?: boolean;
  readonly isFallbackAdapter?: boolean;
  readonly hardwareConcurrency?: number;
  readonly deviceMemoryGiB?: number;
  readonly supportedVideoEncoders?: readonly string[];
  readonly supportedVideoDecoders?: readonly string[];
  readonly opfsAvailable?: boolean;
};

export type RemoteWorkerGpuInfoWire = {
  readonly backend?: CompositorBackendKind;
  readonly backendReason?: string;
  readonly vendor: string;
  readonly architecture?: string;
  readonly renderer: string;
  readonly hardwareAccelerated: boolean;
  readonly isFallbackAdapter?: boolean;
};

export type RenderWorkerBytesWire = {
  readonly __hypitKind: "bytes-base64";
  readonly base64: string;
};

/** Persisted OPFS segment metadata sidecar synced from browser to Host on `/api/render-worker` reconnect. */
export type OpfsSegmentMetaWire = {
  readonly scope: string;
  readonly signature: string;
  readonly opfsKey: string;
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly quality: PictureRenderSegmentArtifact["quality"];
  readonly bitrate: number;
  readonly colorSpace: "srgb" | "linear-srgb";
  readonly bytesWritten: number;
  readonly codec?: string;
  readonly colorimetry?: PictureOutputColorimetry;
  readonly hardwareEncoder: boolean;
};

/** Messages sent from Browser (`StudioRenderWorkerHost`) to Host (`RemoteBrowserBridge`). */
export type RenderWorkerClientMessage =
  | {
      readonly type: "hello";
      readonly protocolVersion: typeof RENDER_WORKER_BRIDGE_PROTOCOL_VERSION;
      readonly profile: RemoteRenderClientProfileWire;
    }
  | {
      readonly type: "client.profile.update";
      readonly profile: RemoteRenderClientProfileWire;
    }
  | {
      readonly type: "pong";
      readonly timestamp?: number;
    }
  | {
      readonly type: "worker.opened";
      readonly requestId: string;
      readonly workerId: string;
      readonly gpuInfo?: RemoteWorkerGpuInfoWire;
    }
  | {
      readonly type: "worker.result";
      readonly requestId: string;
      readonly workerId: string;
      readonly value: unknown;
    }
  | {
      readonly type: "worker.error";
      readonly requestId: string;
      readonly workerId?: string;
      readonly message: string;
      readonly name?: string;
      readonly code?: string;
    }
  | {
      readonly type: "worker.closed";
      readonly workerId: string;
      readonly reason?: string;
      readonly code?: string;
    }
  | {
      readonly type: "opfs.result";
      readonly requestId: string;
      readonly value: unknown;
    }
  | {
      readonly type: "opfs.error";
      readonly requestId: string;
      readonly message: string;
      readonly code?: string;
    }
  | {
      /** Segments a remote browser stores, in batches. An empty batch ends the report. */
      readonly type: "opfs.inventory";
      readonly segments: readonly OpfsSegmentMetaWire[];
    }
  | {
      /** The browser removed these files to stay within its storage budget. */
      readonly type: "opfs.evicted";
      readonly opfsKeys: readonly string[];
    }
  | {
      readonly type: "gpu.lease.ack";
      readonly requestId: string;
    };

/** Messages sent from Host (`RemoteBrowserBridge`) to Browser (`StudioRenderWorkerHost`). */
export type RenderWorkerHostMessage =
  | {
      readonly type: "welcome";
      readonly protocolVersion: typeof RENDER_WORKER_BRIDGE_PROTOCOL_VERSION;
      readonly clientId: string;
      /** Whether this tab runs on the Host's own machine. */
      readonly locality: "loopback" | "remote";
    }
  | {
      readonly type: "ping";
      readonly timestamp: number;
    }
  | {
      readonly type: "worker.open";
      readonly requestId: string;
      readonly workerId: string;
      /** Same-origin relative path to the mounted RenderStage (e.g. `/__render-stage/<id>/`). */
      readonly stagePath: string;
      readonly width: number;
      readonly height: number;
      readonly selection: readonly PictureFrameSpan[];
    }
  | {
      readonly type: "worker.call";
      readonly requestId: string;
      readonly workerId: string;
      readonly kind: "update" | "captureFrame" | "exportVisualRange" | "exportStills";
      readonly payload: Record<string, unknown>;
    }
  | {
      readonly type: "worker.cancel";
      readonly workerId: string;
      readonly requestId?: string;
    }
  | {
      readonly type: "worker.close";
      readonly workerId: string;
      /** Terminate without waiting for the worker to finish. */
      readonly immediate?: boolean;
    }
  | {
      readonly type: "opfs.upload";
      readonly requestId: string;
      readonly opfsKey: string;
      /** Same-origin `/__render-stage/:stageId/__hypit_export/chunk/:token` upload endpoint. */
      readonly uploadUrl: string;
    }
  | {
      readonly type: "opfs.delete";
      readonly opfsKey?: string;
      readonly scopePrefix?: string;
    }
  | {
      readonly type: "opfs.meta";
      readonly opfsKey: string;
      readonly meta: OpfsSegmentMetaWire;
    }
  | {
      readonly type: "gpu.lease";
      readonly requestId?: string;
      readonly active: boolean;
      readonly reason?: string;
      /** True when the high-priority job executes on a worker hosted by this client (hibernate preview & idle workers only). */
      readonly runningOnClient?: boolean;
    };
