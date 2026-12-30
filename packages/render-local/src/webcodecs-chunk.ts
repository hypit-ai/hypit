import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import {
  computeCanonicalVideoTiming,
  DEFAULT_PICTURE_OUTPUT_COLORIMETRY,
  type PictureOutputColorimetry,
  type PictureRasterRequest,
} from "@hypit/picture-program";
import { computeH264TargetBitrate } from "@hypit/picture-program/video";
import { buildFfmpegColorimetrySpec } from "./media/picture-decode.js";
import { runBoundedMediaProcess } from "./media/process.js";
import type {
  PictureFrameCaptureWorker,
  StagedPictureProgram,
  WorkerVisualExportResult,
} from "./types.js";

/** Uniform 1-second closed GOPs, clamped to `[15, frameCount]`, so stored segments join without re-encoding. */
export function computeClosedGopFrames(
  frameRate: { readonly numerator: number; readonly denominator: number },
  frameCount: number,
): number {
  const fps = frameRate.numerator / frameRate.denominator;
  const target = Math.max(15, Math.round(fps));
  return Math.max(1, Math.min(Math.max(1, frameCount), target));
}

/**
 * Losslessly mux a raw Annex-B H.264 stream from WebCodecs into a faststart MP4 container
 * with exact rational CFR timestamps and VUI tags matching the encoder's observed colorimetry
 * (~20-50ms, zero re-encoding).
 */
export async function remuxAnnexBToMp4(input: {
  readonly h264Path: string;
  readonly destination: string;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly colorimetry?: PictureOutputColorimetry;
  readonly ffmpegPath: string;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const { numerator, denominator } = input.frameRate;
  const timing = computeCanonicalVideoTiming(input.frameRate);
  const color = buildFfmpegColorimetrySpec(input.colorimetry ?? DEFAULT_PICTURE_OUTPUT_COLORIMETRY);
  const baseArgs = [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
    "-fflags", "+genpts",
    "-r", `${numerator}/${denominator}`,
    "-i", input.h264Path,
    "-an",
    "-c:v", "copy",
    "-video_track_timescale", String(timing.timescale),
    ...color.ffmpegColorArgs,
    "-movflags", "+faststart",
  ];
  const settsExpr = `setts=pts=N:dts=N:duration=1:time_base=${denominator}/${numerator}`;
  const withVui = [
    ...baseArgs,
    "-bsf:v",
    `${color.h264MetadataBsf},${settsExpr}`,
    input.destination,
  ];
  const withoutVui = [
    ...baseArgs,
    "-bsf:v",
    settsExpr,
    input.destination,
  ];
  try {
    await runBoundedMediaProcess({
      executable: input.ffmpegPath,
      argv: withVui,
      timeoutMs: 120_000,
      maxStdoutBytes: 1024 * 1024,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  } catch (error) {
    if (input.signal?.aborted) throw error;
    await rm(input.destination, { force: true }).catch(() => undefined);
    await runBoundedMediaProcess({
      executable: input.ffmpegPath,
      argv: withoutVui,
      timeoutMs: 120_000,
      maxStdoutBytes: 1024 * 1024,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  }
}

export type EncodeWebCodecsH264ChunkInput = {
  readonly worker: PictureFrameCaptureWorker;
  readonly staged: StagedPictureProgram;
  readonly startFrame: number;
  readonly endFrameExclusive: number;
  readonly width: number;
  readonly height: number;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly quality: PictureRasterRequest["quality"];
  readonly bitrate?: number;
  readonly gopFrames?: number;
  /** An MP4 in the rendering browser's own storage, or a bare H.264 stream on Host disk. */
  readonly target:
    | { readonly kind: "browser"; readonly opfsKey: string }
    | { readonly kind: "file"; readonly h264Path: string };
  readonly onProgress?: (progress: { readonly completedFrames: number; readonly totalFrames: number }) => void;
  readonly pacing?: "background";
  /** Frame the next segment of the same job starts with. */
  readonly nextFrame?: number;
  readonly signal: AbortSignal;
};

/** Encode one closed-GOP H.264 segment in the browser. The segment store is its only caller. */
export async function encodeWebCodecsH264Chunk(input: EncodeWebCodecsH264ChunkInput): Promise<WorkerVisualExportResult> {
  const { target } = input;
  const frameCount = Math.max(1, input.endFrameExclusive - input.startFrame);
  const fps = input.frameRate.numerator / input.frameRate.denominator;
  const stream = input.staged.registerExportStream(
    randomUUID(),
    target.kind === "browser" ? { kind: "progress-only" } : { kind: "file", path: target.h264Path },
    input.onProgress,
  );
  try {
    const summary = await input.worker.exportVisualRange({
      sink: "encoded-h264",
      startFrame: input.startFrame,
      endFrameExclusive: input.endFrameExclusive,
      width: input.width,
      height: input.height,
      frameRate: input.frameRate,
      bitrate: input.bitrate ?? computeH264TargetBitrate(input.quality, input.width, input.height, fps),
      gopFrames: input.gopFrames ?? computeClosedGopFrames(input.frameRate, frameCount),
      destination: target.kind === "browser"
        ? { kind: "opfs", opfsKey: target.opfsKey }
        : { kind: "upload", uploadChunkUrl: stream.uploadChunkUrl },
      progressUrl: stream.progressUrl,
      ...(input.pacing === undefined ? {} : { pacing: input.pacing }),
      ...(input.nextFrame === undefined ? {} : { nextFrame: input.nextFrame }),
    }, input.signal);
    await stream.close();
    input.signal.throwIfAborted();
    return summary;
  } catch (error) {
    stream.abort();
    if (target.kind === "file") await rm(target.h264Path, { force: true }).catch(() => undefined);
    throw error;
  }
}
