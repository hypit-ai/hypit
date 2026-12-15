import type { PictureProgramState, PictureProgramUpdate, PictureProgramVideoSourceOverride } from "./program.js";
import type { PictureFrameRate, PictureFrameSpan, PictureOutputColorimetry } from "./types.js";
import type { PictureNodeOverride } from "./gpu-compositor.js";
import type { StillFrameMetadataLike } from "./contact-sheet.js";
import type { PictureRenderSegmentArtifact, PictureRenderSegmentCaptureTicket } from "./video/index.js";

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
  /** Backend-issued read-only ticket for opportunistic zero-drop live segment capture. */
  readonly captureTicket?: PictureRenderSegmentCaptureTicket;
  readonly captureMode?: "render-locked" | "realtime";
  /** Authoritative global timeline frame corresponding to this present call. */
  readonly captureGlobalFrame?: number;
};

export type PictureWorkerExportRequest =
  | {
      readonly sink: "encoded-h264";
      readonly startFrame: number;
      readonly endFrameExclusive: number;
      readonly width: number;
      readonly height: number;
      readonly fps: number;
      readonly frameRate?: PictureFrameRate;
      readonly bitrate: number;
      readonly gopFrames: number;
      /** HTTP upload endpoint for streaming Annex-B chunks to Host (omit when writing directly to OPFS or inline MP4). */
      readonly uploadChunkUrl?: string;
      /** Write a faststart BT.709 MP4 directly into browser OPFS under this key with zero video upload. */
      readonly opfsKey?: string;
      /** Return the muxed faststart BT.709 MP4 inline as a transferable ArrayBuffer (for client local-download). */
      readonly returnInlineMp4?: boolean;
      readonly progressUrl?: string;
      /** True only for Host-dispatched idle background prerender jobs that browser foreground activity may locally cancel with zero WS RTT. */
      readonly preemptible?: boolean;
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
      readonly preemptible?: boolean;
    };

export type PictureWorkerStillExportRequest = {
  readonly format: "png" | "jpg";
  readonly quality: number;
  readonly startFrame: number;
  readonly endFrameExclusive: number;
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
  /** Set when `encoded-h264` was invoked with `returnInlineMp4: true` (local client-side muxing). */
  readonly inlineMp4?: ArrayBuffer;
};

export type PictureWorkerStillExportResult = {
  readonly encodedOutputs: number;
  readonly bytesWritten: number;
  readonly timings: PictureWorkerTimings;
};

export type PictureWorkerDeviceStateEvent = {
  readonly state: "idle" | "ready" | "recovering" | "failed";
  readonly epoch: number;
  readonly recovered?: boolean;
  readonly silent?: boolean;
  readonly gpuBusy?: boolean;
  readonly reason?: string;
  readonly message?: string;
  readonly hardwareGpu?: boolean;
};

export type PictureWorkerRpcRequest =
  | { readonly id: number; readonly kind: "init"; readonly state: PictureProgramState; readonly baseUrl: string; readonly mode?: "interactive" | "headless"; readonly canvas?: unknown; readonly maxActiveDecoders?: number }
  | { readonly id: number; readonly kind: "prepare"; readonly selection?: readonly PictureFrameSpan[] }
  | { readonly id: number; readonly kind: "update"; readonly update: PictureProgramUpdate; readonly baseUrl?: string }
  | { readonly id: number; readonly kind: "ensureGpuReady" }
  | { readonly id: number; readonly kind: "getGpuInfo" }
  | { readonly id: number; readonly kind: "getDeviceState" }
  | { readonly id: number; readonly kind: "recoverDevice" }
  | { readonly id: number; readonly kind: "warmFrame"; readonly frame: number; readonly options?: PictureWorkerPresentOptions }
  | { readonly id: number; readonly kind: "seekFrame"; readonly frame: number; readonly options?: PictureWorkerPresentOptions }
  | { readonly id: number; readonly kind: "playFrame"; readonly frame: number; readonly options?: PictureWorkerPresentOptions }
  | { readonly id: number; readonly kind: "prefetchSegment"; readonly signature: string; readonly url: string }
  | { readonly id: number; readonly kind: "presentSegmentFrame"; readonly signature: string; readonly url: string; readonly localFrame: number }
  | { readonly id: number; readonly kind: "clearSegmentDecoders" }
  | { readonly id: number; readonly kind: "setMaxActiveDecoders"; readonly maxActiveDecoders: number }
  | { readonly id: number; readonly kind: "captureFrame"; readonly frame: number; readonly transparent: boolean; readonly format?: "png" | "jpg"; readonly quality?: number }
  | { readonly id: number; readonly kind: "exportVisualRange"; readonly request: PictureWorkerExportRequest }
  | { readonly id: number; readonly kind: "exportStills"; readonly request: PictureWorkerStillExportRequest }
  | { readonly id: number; readonly kind: "cancel"; readonly targetId?: number }
  | { readonly id: number; readonly kind: "dispose" };

export type PictureWorkerRpcMessage =
  | { readonly kind: "result"; readonly id: number; readonly value: unknown }
  | { readonly kind: "error"; readonly id: number; readonly message: string; readonly name?: string; readonly code?: string }
  | { readonly kind: "device-state"; readonly detail: PictureWorkerDeviceStateEvent }
  | {
      readonly kind: "segment-capture-done";
      readonly ticketId: string;
      readonly bytesWritten: number;
      readonly codec: string;
      readonly hardwareEncoder: boolean;
      readonly colorimetry?: PictureOutputColorimetry;
    };

// ---------------------------------------------------------------------------
// Host <-> Remote Browser Render Worker Bridge Wire Protocol (`/api/render-worker`)
// ---------------------------------------------------------------------------

export const RENDER_WORKER_BRIDGE_PROTOCOL_VERSION = 1 as const;

export type RemoteRenderClientProfileWire = {
  readonly clientId: string;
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

export type RemoteWorkerGpuInfoWire = {
  readonly vendor: string;
  readonly renderer: string;
  readonly hardwareAccelerated: boolean;
};

export type RenderWorkerBytesWire = {
  readonly __hypitKind: "bytes-base64";
  readonly base64: string;
};

export type RenderWorkerForegroundPressure = "interactive" | "sustained";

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
      readonly type: "pong";
      readonly timestamp?: number;
    }
  | {
      readonly type: "segment.capture-done";
      readonly ticketId: string;
      readonly bytesWritten: number;
      readonly codec: string;
      readonly hardwareEncoder: boolean;
      readonly colorimetry?: PictureOutputColorimetry;
    }
  | {
      readonly type: "foreground";
      readonly leaseId: string;
      readonly release: true;
    }
  | {
      readonly type: "foreground";
      readonly leaseId: string;
      readonly release?: false;
      readonly busy: boolean;
      readonly pressure?: RenderWorkerForegroundPressure;
      readonly cooldownMs?: number;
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
      readonly type: "opfs.inventory";
      readonly segments: readonly OpfsSegmentMetaWire[];
    };

/** Messages sent from Host (`RemoteBrowserBridge`) to Browser (`StudioRenderWorkerHost`). */
export type RenderWorkerHostMessage =
  | {
      readonly type: "welcome";
      readonly protocolVersion: typeof RENDER_WORKER_BRIDGE_PROTOCOL_VERSION;
      readonly clientId: string;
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
    };
