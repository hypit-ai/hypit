import type {
  PictureWorkerDiagnosticEvent,
  PictureWorkerExportRequest,
  PictureWorkerExportResult,
  PictureWorkerStillExportRequest,
  PictureWorkerStillExportResult,
} from "../worker-protocol.js";
import type { PictureCompositor } from "./compositor/index.js";

/**
 * Single Layer 2 owner of Worker single-frame still capture (`captureFrame`, owning its reusable
 * RGBA readback scratch buffer) and capture-session lifecycle wrappers for visual range & batch
 * still exports.
 */

export type WorkerStillCapturerDeps = {
  readonly getCanvas: () => { readonly width: number; readonly height: number; readonly background?: string };
  readonly assertFrame: (frame: number) => void;
  readonly getCompositor: () => PictureCompositor;
  readonly getCurrentCompositor: () => PictureCompositor | null | undefined;
  readonly markDeviceLost: (reason: string) => void;
  readonly pushDiagnostic: (
    kind: PictureWorkerDiagnosticEvent["kind"],
    detail: unknown,
    data?: Readonly<Record<string, string | number | boolean>>,
  ) => void;
  readonly setCaptureSequentialMode: (sequential: boolean) => void;
  readonly clearCapturePrefetch: () => void;
  readonly prepareFrameForCapture: (
    frame: number,
    signal: AbortSignal,
  ) => Promise<{ readonly release: () => void; readonly dagUseCounts: ReadonlyMap<string, number> }>;
  readonly renderCompositorFrameForCapture: (
    frame: number,
    signal: AbortSignal,
    density: number,
    presentToScreen: boolean | undefined,
    packOutput: {
      readonly alpha: "opaque" | "straight";
      readonly bitDepth: 8 | 16;
      readonly background?: string;
      readonly readbackSlot: 0 | 1;
    } | null,
    dagUseCounts?: ReadonlyMap<string, number>,
  ) => Promise<void>;
  readonly encodeRgbaBufferToBlob: (
    rgba: Uint8Array,
    width: number,
    height: number,
    format: "png" | "jpg",
    quality: number,
  ) => Promise<Blob>;
  readonly exportVisualRange: (
    request: PictureWorkerExportRequest,
    signal: AbortSignal,
  ) => Promise<PictureWorkerExportResult>;
  readonly exportStills: (
    request: PictureWorkerStillExportRequest,
    signal: AbortSignal,
  ) => Promise<PictureWorkerStillExportResult>;
};

export type WorkerStillCapturer = {
  captureFrame(
    frame: number,
    transparent: boolean,
    format: "png" | "jpg",
    quality: number,
    signal: AbortSignal,
  ): Promise<ArrayBuffer>;
  exportVisualRange(
    request: PictureWorkerExportRequest,
    signal: AbortSignal,
  ): Promise<PictureWorkerExportResult>;
  exportStills(
    request: PictureWorkerStillExportRequest,
    signal: AbortSignal,
  ): Promise<PictureWorkerStillExportResult>;
  releaseScratch(): void;
};

export function createWorkerStillCapturer(deps: WorkerStillCapturerDeps): WorkerStillCapturer {
  let captureRgbaScratch: Uint8Array | null = null;

  async function captureFrame(
    frame: number,
    transparent: boolean,
    format: "png" | "jpg",
    quality: number,
    signal: AbortSignal,
  ): Promise<ArrayBuffer> {
    deps.assertFrame(frame);
    let release: (() => void) | undefined;
    try {
      const preparedCapture = await deps.prepareFrameForCapture(frame, signal);
      release = preparedCapture.release;
      const canvas = deps.getCanvas();
      const alpha: "opaque" | "straight" = transparent ? "straight" : "opaque";
      const background = transparent ? undefined : canvas.background;
      await deps.renderCompositorFrameForCapture(
        frame,
        signal,
        1,
        false,
        { alpha, bitDepth: 8, ...(background !== undefined ? { background } : {}), readbackSlot: 0 },
        preparedCapture.dagUseCounts,
      );
      const { width, height } = canvas;
      const needed = width * height * 4;
      if (captureRgbaScratch === null || captureRgbaScratch.byteLength !== needed) {
        captureRgbaScratch = new Uint8Array(needed);
      }
      const comp = deps.getCompositor();
      await comp.readPackedSlot(0, captureRgbaScratch, signal);
      await comp.waitSubmittedWorkDone?.();
      signal.throwIfAborted();
      const blob = await deps.encodeRgbaBufferToBlob(captureRgbaScratch, width, height, format, quality);
      signal.throwIfAborted();
      return await blob.arrayBuffer();
    } catch (error) {
      if (error && typeof error === "object" && (error as { code?: string }).code === "GPU_DEVICE_LOST") {
        deps.markDeviceLost((error as Error).message || "captureFrame");
      }
      throw error;
    } finally {
      try { deps.getCurrentCompositor()?.discardPackedSlot?.(0); } catch {}
      release?.();
    }
  }

  async function exportVisualRange(
    request: PictureWorkerExportRequest,
    signal: AbortSignal,
  ): Promise<PictureWorkerExportResult> {
    deps.setCaptureSequentialMode(true);
    let continues = false;
    try {
      const result = await deps.exportVisualRange(request, signal);
      continues = request.sink === "encoded-h264" && request.nextFrame !== undefined;
      return result;
    } catch (error) {
      if (error && typeof error === "object" && (error as { code?: string }).code === "GPU_DEVICE_LOST") {
        deps.markDeviceLost((error as Error).message || "exportVisualRange");
      } else if (!(error instanceof Error && error.name === "AbortError")) {
        const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
        deps.pushDiagnostic(
          code === "FATAL_GPU_RENDER_ERROR" ? "gpu-error" : "render-error",
          error,
          { stage: "exportVisualRange", sink: request.sink },
        );
      }
      throw error;
    } finally {
      if (!continues) deps.clearCapturePrefetch();
      deps.setCaptureSequentialMode(false);
    }
  }

  async function exportStills(
    request: PictureWorkerStillExportRequest,
    signal: AbortSignal,
  ): Promise<PictureWorkerStillExportResult> {
    deps.setCaptureSequentialMode(true);
    try {
      return await deps.exportStills(request, signal);
    } catch (error) {
      if (error && typeof error === "object" && (error as { code?: string }).code === "GPU_DEVICE_LOST") {
        deps.markDeviceLost((error as Error).message || "exportStills");
      }
      throw error;
    } finally {
      deps.clearCapturePrefetch();
      deps.setCaptureSequentialMode(false);
    }
  }

  return {
    captureFrame,
    exportVisualRange,
    exportStills,
    releaseScratch(): void {
      captureRgbaScratch = null;
    },
  };
}
