import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { VideoPackedAlpha } from "@hypit/media";
import {
  computeCanonicalVideoTiming,
  DEFAULT_PICTURE_OUTPUT_COLORIMETRY,
  type PictureOutputColorimetry,
  type PictureRasterRequest,
} from "@hypit/picture-program";
import { computeH264TargetBitrate } from "@hypit/picture-program/video";
import type {
  PictureFrameCaptureWorker,
  StagedPictureProgram,
  WorkerVisualExportResult,
} from "./types.js";

const execFileAsync = promisify(execFile);

/**
 * Losslessly mux a raw Annex-B H.264 stream from WebCodecs into a faststart MP4 container
 * with exact rational CFR timestamps and VUI tags matching the encoder's observed colorimetry
 * (~20-50ms, zero re-encoding).
 */
export async function remuxAnnexBToMp4(input: {
  readonly h264Path: string;
  readonly audioPath?: string;
  readonly destination: string;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly colorimetry?: PictureOutputColorimetry;
  readonly ffmpegPath: string;
  readonly faststart?: boolean;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const { numerator, denominator } = input.frameRate;
  const timing = computeCanonicalVideoTiming(input.frameRate);
  const colorimetry = input.colorimetry ?? DEFAULT_PICTURE_OUTPUT_COLORIMETRY;
  const primariesTag = "bt709";
  const primariesCode = 1;
  const transferTag = colorimetry.transfer === "srgb" ? "iec61966-2-1" : "bt709";
  const transferCode = colorimetry.transfer === "srgb" ? 13 : 1;
  const matrixTag = colorimetry.matrix === "bt601" ? "smpte170m" : "bt709";
  const matrixCode = colorimetry.matrix === "bt601" ? 6 : 1;
  const rangeTag = colorimetry.range === "full" ? "pc" : "tv";
  const fullRangeFlag = colorimetry.range === "full" ? 1 : 0;
  const faststart = input.faststart ?? true;
  const audioArgs = input.audioPath === undefined
    ? ["-an"]
    : ["-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac"];
  const baseArgs = [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
    "-fflags", "+genpts",
    "-r", `${numerator}/${denominator}`,
    "-i", input.h264Path,
    ...(input.audioPath === undefined ? [] : ["-i", input.audioPath]),
    ...audioArgs,
    "-c:v", "copy",
    "-video_track_timescale", String(timing.timescale),
    "-colorspace", matrixTag,
    "-color_primaries", primariesTag,
    "-color_trc", transferTag,
    "-color_range", rangeTag,
    ...(faststart ? ["-movflags", "+faststart"] : []),
  ];
  const settsExpr = `setts=pts=N:dts=N:duration=1:time_base=${denominator}/${numerator}`;
  const withVui = [
    ...baseArgs,
    "-bsf:v",
    `h264_metadata=colour_primaries=${primariesCode}:transfer_characteristics=${transferCode}:matrix_coefficients=${matrixCode}:video_full_range_flag=${fullRangeFlag},${settsExpr}`,
    input.destination,
  ];
  const withoutVui = [
    ...baseArgs,
    "-bsf:v",
    settsExpr,
    input.destination,
  ];
  try {
    await execFileAsync(input.ffmpegPath, withVui, {
      timeout: 120_000,
      windowsHide: true,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  } catch (error) {
    if (input.signal?.aborted) throw error;
    await rm(input.destination, { force: true }).catch(() => undefined);
    await execFileAsync(input.ffmpegPath, withoutVui, {
      timeout: 120_000,
      windowsHide: true,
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
  readonly gopFrames: number;
  readonly packedAlpha?: VideoPackedAlpha;
  readonly destination: string;
  readonly h264Path?: string;
  readonly keepRawH264?: boolean;
  readonly ffmpegPath?: string;
  readonly faststart?: boolean;
  readonly audioPathPromise?: Promise<string | undefined>;
  readonly onAudioMuxed?: () => void;
  readonly onProgress?: (progress: { readonly completedFrames: number; readonly totalFrames: number }) => void;
  readonly validateSummary?: (summary: WorkerVisualExportResult) => void;
  readonly signal: AbortSignal;
};

export type EncodeWebCodecsH264ChunkResult = {
  readonly summary: WorkerVisualExportResult;
  readonly bitrate: number;
  readonly outputPath: string;
};

/**
 * Single-owner WebCodecs H.264 encode + Annex-B remux executor shared across
 * foreground video delivery (`render.ts`) and background segment/subtree prerendering (`segment-store.ts`).
 */
export async function encodeWebCodecsH264Chunk(
  input: EncodeWebCodecsH264ChunkInput,
): Promise<EncodeWebCodecsH264ChunkResult> {
  const fps = input.frameRate.numerator / input.frameRate.denominator;
  const bitrate = input.bitrate ?? computeH264TargetBitrate(input.quality, input.width, input.height, fps);
  const token = randomUUID();
  const keepRawH264 = input.keepRawH264 === true;
  const h264Path = input.h264Path ?? join(input.staged.directory, `export-${token}.h264`);
  const stream = input.staged.registerExportStream(token, { kind: "file", path: h264Path }, input.onProgress);

  try {
    const summary = await input.worker.exportVisualRange({
      sink: "encoded-h264",
      startFrame: input.startFrame,
      endFrameExclusive: input.endFrameExclusive,
      width: input.width,
      height: input.height,
      fps,
      frameRate: input.frameRate,
      bitrate,
      gopFrames: input.gopFrames,
      ...(input.packedAlpha === undefined ? {} : { packedAlpha: input.packedAlpha }),
      uploadChunkUrl: stream.uploadChunkUrl,
      progressUrl: stream.progressUrl,
    }, input.signal);
    await stream.close();
    input.signal.throwIfAborted();
    input.validateSummary?.(summary);

    if (!keepRawH264) {
      const audioPath = input.audioPathPromise === undefined ? undefined : await input.audioPathPromise;
      input.signal.throwIfAborted();
      await remuxAnnexBToMp4({
        h264Path,
        destination: input.destination,
        frameRate: input.frameRate,
        ...(summary.colorimetry === undefined ? {} : { colorimetry: summary.colorimetry }),
        ffmpegPath: input.ffmpegPath ?? "ffmpeg",
        ...(audioPath === undefined ? {} : { audioPath }),
        ...(input.faststart === undefined ? {} : { faststart: input.faststart }),
        signal: input.signal,
      });
      if (audioPath !== undefined) input.onAudioMuxed?.();
    }

    return {
      summary,
      bitrate,
      outputPath: keepRawH264 ? h264Path : input.destination,
    };
  } catch (error) {
    stream.abort();
    await rm(h264Path, { force: true }).catch(() => undefined);
    if (!keepRawH264) await rm(input.destination, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    if (!keepRawH264) await rm(h264Path, { force: true }).catch(() => undefined);
  }
}
