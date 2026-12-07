import type { AudioProgram } from "../audio/index.js";
import type { HtmlFrameRequest, HtmlRasterRequest, HtmlVisual } from "../index.js";
import type { MediaResource } from "@hypit/media";
import type { TemporalRange } from "@hypit/temporal/algebra";

export type HtmlVideoDeliveryProfile = {
  readonly picture: {
    readonly width: number;
    readonly height: number;
    readonly frameRate: { readonly numerator: number; readonly denominator: number };
    readonly background: string;
    readonly quality: "draft" | "standard" | "high";
  };
  readonly audio?: { readonly sampleRate: number; readonly channels: 1 | 2 };
};

export type HtmlVideoDeliveryPlan = {
  readonly visual: HtmlRasterRequest;
  readonly audio?: AudioProgram;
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
  /** An interactive monitor owns this session across content revisions. */
  openPreview?(signal?: AbortSignal): Promise<HtmlPreviewSession>;
  capture(request: HtmlFrameRequest, signal?: AbortSignal): Promise<Uint8Array>;
  captureFrames?(request: HtmlFrameRequest, signal?: AbortSignal): Promise<readonly Uint8Array[]>;
  openCapture?(request: Pick<HtmlRasterRequest, "program" | "picture">, signal?: AbortSignal): Promise<HtmlFrameCapture>;
  openSourceFrames?(program: HtmlFrameRequest["program"], signal: AbortSignal): Promise<HtmlSourceFrames>;
}

export type HtmlPreviewContent = Pick<HtmlRasterRequest, "program" | "picture"> & {
  /** Strictly increasing within one open session. Content is immutable after acceptance. */
  readonly revision: number;
};

export type HtmlPreviewDemand = {
  readonly revision: number;
  /** Strictly increasing within one open session, independent of content revision. */
  readonly sequence: number;
  readonly frame: number;
};

export type HtmlPreviewFrame = HtmlPreviewDemand & { readonly bytes: Uint8Array };

export interface HtmlPreviewSession {
  /** Accept content without preparing unused frames. Supersedes outstanding demands. */
  update(content: HtmlPreviewContent): Promise<void>;
  /** Latest demand wins. Superseded/cancelled demands reject with AbortError; the session survives. */
  render(demand: HtmlPreviewDemand, signal?: AbortSignal): Promise<HtmlPreviewFrame>;
  /** Release the renderer and all session-owned resources, including work still in flight. */
  close(): Promise<void>;
}

export interface HtmlFrameCapture {
  captureFrames(frames: readonly number[], signal?: AbortSignal): Promise<readonly Uint8Array[]>;
  close(): Promise<void>;
}

export interface HtmlSourceFrames {
  read(source: string, frame: number, signal?: AbortSignal): Promise<Uint8Array>;
  close(): Promise<void>;
}

export type HtmlVideoRenderer = "chromium" | "electron";

export type HtmlVideoCaptureMode = "shared-texture" | "raw-rgba" | "frame-buffer";

export type HtmlVideoEncoder =
  | "webcodecs"
  | "h264_videotoolbox"
  | "h264_nvenc"
  | "h264_amf"
  | "h264_qsv"
  | "h264_vaapi"
  | "h264_mf"
  | "libx264";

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

export type HtmlVideoExecutionReport = {
  readonly renderer: HtmlVideoRenderer;
  readonly capture: HtmlVideoCaptureMode;
  readonly encoder: HtmlVideoEncoder;
  readonly hardwareEncoder?: boolean;
  readonly gpuRenderer?: string;
  readonly hardwareGpu?: boolean;
  readonly throughputFps?: number;
  readonly fallbackReason?: string;
};

export type HtmlVideoExecutionResult = {
  readonly resource: MediaResource;
  readonly execution: HtmlVideoExecutionReport;
};

export type HtmlVideoExecutionProgress =
  | { readonly phase: "visual"; readonly attempt: "initial" | "retry";
      readonly completedFrames: number; readonly totalFrames: number }
  | { readonly phase: "audio" }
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
  validateAudio?(program: AudioProgram, range?: TemporalRange): void;
}
