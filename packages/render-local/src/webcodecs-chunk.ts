import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  computeCanonicalVideoTiming,
  DEFAULT_PICTURE_OUTPUT_COLORIMETRY,
  type PictureOutputColorimetry,
  type PictureRasterRequest,
} from "@hypit/picture-program";
import { computeH264TargetBitrate, videoDeliveryFormatSpec } from "@hypit/picture-program/video";
import { buildFfmpegAudioMuxArgs } from "./media/audio-mux-args.js";
import { buildFfmpegColorimetrySpec } from "./media/picture-decode.js";
import { runBoundedMediaProcess } from "./media/process.js";
import type {
  PictureFrameCaptureWorker,
  StagedPictureProgram,
  WorkerVisualExportResult,
} from "./types.js";

/**
 * Single authoritative closed-GOP keyframe cadence shared across foreground delivery (`render.ts`),
 * background segment prerendering (`segment-store.ts`), and client-download plans (`ports.ts`).
 * Produces uniform 1-second closed GOPs (clamped to `[15, frameCount]` when `frameCount >= 15`)
 * so cached prerendered segments and freshly rendered GPU gaps splice with zero heterogeneous GOPs.
 */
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
  const color = buildFfmpegColorimetrySpec(input.colorimetry ?? DEFAULT_PICTURE_OUTPUT_COLORIMETRY);
  const faststart = input.faststart ?? true;
  const mp4Spec = videoDeliveryFormatSpec("mp4");
  const audioMux = buildFfmpegAudioMuxArgs(mp4Spec, input.audioPath);
  const audioArgs = audioMux.inputArgs.length > 0
    ? ["-map", "0:v:0", ...audioMux.outputArgs]
    : ["-an"];
  const baseArgs = [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
    "-fflags", "+genpts",
    "-r", `${numerator}/${denominator}`,
    "-i", input.h264Path,
    ...audioMux.inputArgs,
    ...audioArgs,
    "-c:v", "copy",
    "-video_track_timescale", String(timing.timescale),
    ...color.ffmpegColorArgs,
    ...(faststart ? ["-movflags", "+faststart"] : []),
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
  /** Host-disk target MP4 path (required when `opfsKey` is omitted). */
  readonly destination?: string;
  /** Browser OPFS key for zero-upload closed-GOP MP4 segment storage. */
  readonly opfsKey?: string;
  readonly h264Path?: string;
  readonly keepRawH264?: boolean;
  readonly ffmpegPath?: string;
  readonly faststart?: boolean;
  readonly audioPathPromise?: Promise<string | undefined>;
  readonly onAudioMuxed?: () => void;
  readonly onProgress?: (progress: { readonly completedFrames: number; readonly totalFrames: number }) => void;
  readonly pacing?: "background";
  readonly signal: AbortSignal;
};

export type EncodeWebCodecsH264ChunkResult = {
  readonly summary: WorkerVisualExportResult;
  readonly bitrate: number;
  readonly outputPath: string;
};

/**
 * Single-owner closed-GOP WebCodecs H.264 segment encode primitive shared across
 * foreground video delivery (`render.ts`) and background segment prerendering (`segment-store.ts`),
 * supporting host-disk MP4, raw Annex-B, and zero-upload browser `client-opfs` targets uniformly.
 */
export async function encodeWebCodecsH264Chunk(
  input: EncodeWebCodecsH264ChunkInput,
): Promise<EncodeWebCodecsH264ChunkResult> {
  const frameCount = Math.max(1, input.endFrameExclusive - input.startFrame);
  const fps = input.frameRate.numerator / input.frameRate.denominator;
  const bitrate = input.bitrate ?? computeH264TargetBitrate(input.quality, input.width, input.height, fps);
  const gopFrames = input.gopFrames ?? computeClosedGopFrames(input.frameRate, frameCount);
  const token = randomUUID();

  if (input.opfsKey !== undefined) {
    const progressStream = input.staged.registerExportStream(
      token,
      { kind: "progress-only" },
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
        bitrate,
        gopFrames,
        destination: { kind: "opfs", opfsKey: input.opfsKey },
        progressUrl: progressStream.progressUrl,
        ...(input.pacing === undefined ? {} : { pacing: input.pacing }),
      }, input.signal);
      await progressStream.close();
      input.signal.throwIfAborted();
      return {
        summary,
        bitrate,
        outputPath: `hypit-opfs://${input.opfsKey}`,
      };
    } catch (error) {
      progressStream.abort();
      throw error;
    }
  }

  const keepRawH264 = input.keepRawH264 === true;
  if (!keepRawH264 && input.destination === undefined) {
    throw new Error("encodeWebCodecsH264Chunk requires either destination, keepRawH264, or opfsKey.");
  }
  const h264Path = input.h264Path ?? join(input.staged.directory, `export-${token}.h264`);
  const stream = input.staged.registerExportStream(token, { kind: "file", path: h264Path }, input.onProgress);

  try {
    const summary = await input.worker.exportVisualRange({
      sink: "encoded-h264",
      startFrame: input.startFrame,
      endFrameExclusive: input.endFrameExclusive,
      width: input.width,
      height: input.height,
      frameRate: input.frameRate,
      bitrate,
      gopFrames,
      destination: { kind: "upload", uploadChunkUrl: stream.uploadChunkUrl },
      progressUrl: stream.progressUrl,
      ...(input.pacing === undefined ? {} : { pacing: input.pacing }),
    }, input.signal);
    await stream.close();
    input.signal.throwIfAborted();

    if (!keepRawH264) {
      const destination = input.destination!;
      const audioPath = input.audioPathPromise === undefined ? undefined : await input.audioPathPromise;
      input.signal.throwIfAborted();
      await remuxAnnexBToMp4({
        h264Path,
        destination,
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
      outputPath: keepRawH264 ? h264Path : input.destination!,
    };
  } catch (error) {
    stream.abort();
    await rm(h264Path, { force: true }).catch(() => undefined);
    if (!keepRawH264 && input.destination !== undefined) {
      await rm(input.destination, { force: true }).catch(() => undefined);
    }
    throw error;
  } finally {
    if (!keepRawH264) await rm(h264Path, { force: true }).catch(() => undefined);
  }
}
