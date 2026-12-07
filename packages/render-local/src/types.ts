import type { HtmlFrameRequest, HtmlRasterRequest, RenderedVisual } from "@hypit/picture-program";
import type { HtmlVideoCaptureMode, HtmlVideoEncoder } from "@hypit/picture-program/video";
import type { GpuRendererInfo } from "./hardware.js";
import type { indexLocalVideoFrames } from "./media/index.js";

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
  readonly hardwareEncoder: boolean;
  readonly gpuRenderer?: string;
  readonly hardwareGpu?: boolean;
  readonly fallbackReason?: string;
};

export type LocalHtmlRenderOptions = {
  readonly ffmpegPath?: string;
  readonly ffprobePath?: string;
  readonly workers?: number | "auto";
  readonly maxWorkers?: number;
  readonly maxPendingFrameBytes?: number;
  readonly maxDecodedSourceBytes?: number;
  readonly maxPreviewFrameBytes?: number;
  readonly previewOperationTimeoutMs?: number;
  /** Release the heavy Chromium/WebGL preview worker after this many ms of inactivity (0 disables). */
  readonly previewIdleTimeoutMs?: number;
  readonly sourceFormat?: "png" | "rgba";
  readonly videoEncoder?: HtmlVideoEncoder;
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
  readonly sourceFormat?: "png" | "rgba";
  /** Register an expected raw RGBA frame upload over local loopback HTTP and resolve its binary payload. */
  readonly awaitRawFrame?: (token: string, signal?: AbortSignal) => Promise<Buffer>;
};

export type HtmlFrameCaptureWorker = {
  /** Apply a versioned program update at a frame boundary, preserving unaffected instances. */
  readonly update: (update: import("@hypit/picture-program").HtmlProgramUpdate) => Promise<void>;
  readonly capture: (frame: number, transparent: boolean, signal?: AbortSignal) => Promise<Uint8Array>;
  /** Zero-PNG fast path: render into WebGL2 FBO and upload raw RGBA binary directly over local HTTP. */
  readonly captureRaw?: (
    frame: number,
    transparent: boolean,
    uploadUrl: string,
    signal?: AbortSignal,
  ) => Promise<{ readonly repeated: boolean }>;
  readonly gpuInfo?: GpuRendererInfo;
  readonly measure?: (elements: readonly string[]) => Promise<unknown>;
  readonly close: () => Promise<void>;
};

type HtmlCaptureBackendBase = { readonly id: string };

export type HtmlCaptureBackend = HtmlCaptureBackendBase & ({
  readonly mode: "frame-buffer";
  createWorker(
    request: HtmlRasterRequest | HtmlFrameRequest,
    staged: StagedHtmlProgram,
    options: LocalHtmlRenderOptions,
  ): Promise<HtmlFrameCaptureWorker>;
} | {
  readonly mode: "encoded-stream";
  readonly id: string;
  renderVisual(
    request: HtmlRasterRequest,
    staged: StagedHtmlProgram,
    destination: string,
    options: Required<Pick<LocalHtmlRenderOptions, "ffmpegPath">> & LocalHtmlRenderOptions,
  ): Promise<RenderedVisual>;
});
