import type { HtmlFrameRequest, HtmlRasterRequest, RenderedVisual } from "@hypit/picture-program";
import type { indexLocalVideoFrames } from "./media/index.js";

export type HtmlRenderProgress = {
  readonly completedFrames: number;
  readonly totalFrames: number;
};

export type HtmlSourceFrameIndexReader = (
  input: Parameters<typeof indexLocalVideoFrames>[0], sourceVersion?: string,
) => ReturnType<typeof indexLocalVideoFrames>;

export type LocalHtmlRenderOptions = {
  readonly ffmpegPath?: string;
  readonly ffprobePath?: string;
  readonly workers?: number | "auto";
  readonly maxWorkers?: number;
  readonly maxPendingFrameBytes?: number;
  readonly maxDecodedSourceBytes?: number;
  readonly maxPreviewFrameBytes?: number;
  readonly previewOperationTimeoutMs?: number;
  readonly indexVideoFrames?: HtmlSourceFrameIndexReader;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: HtmlRenderProgress) => void;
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
};

export type HtmlFrameCaptureWorker = {
  /** Apply a versioned program update at a frame boundary, preserving unaffected instances. */
  readonly update: (update: import("@hypit/picture-program").HtmlProgramUpdate) => Promise<void>;
  readonly capture: (frame: number, transparent: boolean, signal?: AbortSignal) => Promise<Uint8Array>;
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
