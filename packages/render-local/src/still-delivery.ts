import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { computeContactSheetGeometry, type PictureRasterRequest } from "@hypit/picture-program";
import {
  videoDeliveryFormatSpec,
  type PictureStillFrameMetadata,
  type PictureVideoContactSheetSpec,
  type PictureVideoEncoder,
} from "@hypit/picture-program/video";
import { withStagedPictureProgram } from "./staged-program.js";
import {
  NoRenderClientError,
  type LocalPictureRenderOptions,
  type PictureFrameCaptureWorker,
  type PictureWorkerBackend,
  type StagedPictureProgram,
} from "./types.js";

/**
 * In-Worker PNG/JPEG discrete still and paginated contact-sheet delivery runner
 * extracted from `render.ts`.
 */

export type RenderedStillOutput = {
  readonly path: string;
  readonly mediaType: string;
  readonly size: number;
  readonly width: number;
  readonly height: number;
  readonly frame?: number;
  readonly seconds?: number;
  readonly page?: number;
  readonly pages?: number;
  readonly frames?: readonly PictureStillFrameMetadata[];
};

export async function renderPictureStillDeliveryLocally(input: {
  readonly backend: PictureWorkerBackend;
  readonly request: PictureRasterRequest;
  readonly format: "png" | "jpg";
  readonly tempDir: string;
  readonly stillFrames?: readonly PictureStillFrameMetadata[];
  readonly sheet?: PictureVideoContactSheetSpec;
  readonly options?: LocalPictureRenderOptions;
}): Promise<readonly RenderedStillOutput[]> {
  const exportFrames = input.request.frames;
  const range = input.request.range ?? { startFrame: 0, endFrameExclusive: input.request.program.frameCount };
  const totalFrames = exportFrames !== undefined ? exportFrames.length : range.endFrameExclusive - range.startFrame;
  if (totalFrames <= 0) throw new Error("Still-image delivery frame range is empty.");
  const baseOptions: LocalPictureRenderOptions = { ...input.options };
  const controller = new AbortController();
  const signal = baseOptions.signal === undefined
    ? controller.signal
    : AbortSignal.any([controller.signal, baseOptions.signal]);
  signal.throwIfAborted();

  const effectiveRequest = input.request;
  const { width, height, background } = effectiveRequest.program.canvas;
  const formatSpec = videoDeliveryFormatSpec(input.format);
  const ext = formatSpec.extension;
  const mediaType = formatSpec.mediaType;
  const formatEncoder: PictureVideoEncoder = formatSpec.defaultEncoder;
  const quality = effectiveRequest.quality === "draft" ? 0.78 : effectiveRequest.quality === "high" ? 0.95 : 0.90;
  const sheet = input.sheet;
  const geometry = sheet === undefined
    ? undefined
    : computeContactSheetGeometry({
        columns: sheet.columns,
        rows: sheet.rows,
        cellWidth: width,
        cellHeight: height,
        labels: sheet.labels !== false,
      });
  const perPage = sheet === undefined ? 1 : sheet.columns * sheet.rows;
  const outputCount = sheet === undefined ? totalFrames : Math.ceil(totalFrames / perPage);
  const outputWidth = geometry?.sheetWidth ?? width;
  const outputHeight = geometry?.sheetHeight ?? height;

  const runOnWorker = async (worker: PictureFrameCaptureWorker, stage: StagedPictureProgram) => {
    if (worker.gpuInfo !== undefined) baseOptions.onGpuObserved?.(worker.gpuInfo);
    const token = randomUUID();
    const stream = stage.registerStillStream(
      token,
      { dir: input.tempDir, ext, singleFile: outputCount === 1 },
      baseOptions.onProgress,
    );
    try {
      const summary = await worker.exportStills({
        format: input.format,
        quality,
        startFrame: range.startFrame,
        endFrameExclusive: range.endFrameExclusive,
        ...(exportFrames === undefined ? {} : { frames: exportFrames }),
        width,
        height,
        alpha: effectiveRequest.picture.alpha,
        ...(background === undefined ? {} : { background }),
        uploadStillUrl: stream.uploadStillUrl,
        progressUrl: stream.progressUrl,
        ...(input.stillFrames === undefined ? {} : { stillFrames: input.stillFrames }),
        ...(sheet === undefined ? {} : { sheet }),
      }, signal);
      await stream.close();
      signal.throwIfAborted();
      if (summary.encodedOutputs !== outputCount) {
        throw new Error(`Still-image Worker produced ${summary.encodedOutputs} of ${outputCount} expected output(s).`);
      }
      const gpuInfo = worker.gpuInfo;
      const timings = summary.timings;
      baseOptions.onExecutionDetail?.({
        capture: "frame-buffer",
        encoder: formatEncoder,
        codec: formatSpec.defaultCodec,
        hardwareEncoder: false,
        ...(timings === undefined ? {} : { timings }),
        ...(gpuInfo === undefined ? {} : {
          ...(gpuInfo.backend === undefined ? {} : { gpuBackend: gpuInfo.backend }),
          ...(gpuInfo.backendReason === undefined ? {} : { gpuBackendReason: gpuInfo.backendReason }),
          gpuRenderer: gpuInfo.renderer,
          hardwareGpu: gpuInfo.hardwareAccelerated,
        }),
      });
    } catch (error) {
      stream.abort();
      if (signal.aborted) {
        if (!(error instanceof Error && error.message.includes("DevTools connection closed"))) {
          signal.throwIfAborted();
        }
        throw error;
      }
      throw error;
    }
  };

  if (input.backend.clientProfile() === undefined) {
    throw new NoRenderClientError();
  }
  const canUseWarmWorker = baseOptions.warmWorker !== undefined
    && (input.backend === baseOptions.warmWorker.backend || input.backend.id === baseOptions.warmWorker.backend.id);
  if (canUseWarmWorker) {
    await baseOptions.warmWorker!.run(
      effectiveRequest.program,
      signal,
      async ({ worker, stage }) => {
        await runOnWorker(worker, stage);
      },
      baseOptions.targetClientId === undefined ? undefined : { targetClientId: baseOptions.targetClientId },
    );
  } else {
    const stillSelection = exportFrames !== undefined
      ? exportFrames.map(frame => ({ startFrame: frame, endFrameExclusive: frame + 1 }))
      : [range];
    await withStagedPictureProgram(effectiveRequest.program, stillSelection, baseOptions, async (files) => {
      const worker = await input.backend.createWorker({ ...effectiveRequest, range }, files, { ...baseOptions, signal });
      try {
        await runOnWorker(worker, files);
      } finally {
        await worker.close().catch(() => undefined);
      }
    });
  }

  const outputs: RenderedStillOutput[] = [];
  for (let i = 0; i < outputCount; i += 1) {
    const tempPath = outputCount === 1
      ? join(input.tempDir, `out${ext}`)
      : join(input.tempDir, `out-${String(i + 1).padStart(6, "0")}${ext}`);
    const info = await stat(tempPath);
    if (sheet !== undefined) {
      const startIdx = i * perPage;
      const pageFrames = input.stillFrames?.slice(startIdx, Math.min(totalFrames, startIdx + perPage));
      outputs.push({
        path: tempPath,
        mediaType,
        size: info.size,
        width: outputWidth,
        height: outputHeight,
        page: i + 1,
        pages: outputCount,
        ...(pageFrames === undefined ? {} : { frames: pageFrames }),
      });
    } else {
      const meta = input.stillFrames?.[i];
      outputs.push({
        path: tempPath,
        mediaType,
        size: info.size,
        width: outputWidth,
        height: outputHeight,
        ...(meta === undefined ? {} : { frame: meta.frame, seconds: meta.seconds }),
      });
    }
  }
  return outputs;
}
