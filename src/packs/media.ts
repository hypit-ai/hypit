import { stat } from "node:fs/promises";
import { readWaveformPeaks, runBoundedMediaProcess, runMediaProcessLines, type LocalMediaToolchain } from "@hypit/render-local/media";

export type PackMediaKind = "image" | "video" | "audio";

export type PackMediaFacts = {
  readonly picture: boolean;
  readonly sound: boolean;
  /** Absent for an image. */
  readonly durationSeconds?: number;
};

const waveformSamples = 48;

/*
 * Files come from other people, so FFmpeg opens only plain media containers. Playlists and other formats that name
 * further files or addresses are refused.
 */
const containers = [
  "aac", "aiff", "avi", "flac", "flv", "gif", "image2", "matroska", "webm", "mov", "mp4", "m4a", "3gp", "3g2", "mj2",
  "mp3", "mpeg", "mpegts", "ogg", "w64", "wav", "bmp_pipe", "exr_pipe", "gif_pipe", "jpeg_pipe", "png_pipe", "tiff_pipe", "webp_pipe",
].join(",");
const inputOptions = ["-protocol_whitelist", "file,pipe", "-format_whitelist", containers];

/** Whether FFmpeg ran and refused the file. Without FFmpeg, or when it is stopped, nothing is known about the file. */
function isFileFailure(error: unknown): boolean {
  return error instanceof Error && / exited with \d+|\bPCM peaks?\b/u.test(error.message);
}

type ProbedStream = { readonly width?: number; readonly height?: number; readonly duration?: string };

/** Decodes the first frame of one stream. Undefined when the file has no such stream or it does not decode. */
async function probe(input: {
  readonly address: string;
  readonly stream: "v" | "a";
  /** Refuse a frame that decodes only in part, as from a file that was cut off. */
  readonly complete?: boolean;
  readonly tools: LocalMediaToolchain;
  readonly signal?: AbortSignal;
}): Promise<{ readonly durationSeconds?: number } | undefined> {
  const { address, stream, complete, tools, signal } = input;
  let output: Uint8Array;
  try {
    output = await runBoundedMediaProcess({
      executable: tools.ffprobePath,
      argv: [
        "-v", "error", ...inputOptions, ...(complete === true ? ["-err_detect", "explode"] : []),
        "-select_streams", `${stream}:0`, "-read_intervals", "%+#2",
        "-show_entries", "format=duration:stream=width,height,duration:frame=media_type", "-of", "json", address,
      ],
      timeoutMs: 60_000,
      maxStdoutBytes: 1024 * 1024,
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    if (isFileFailure(error)) return undefined;
    throw error;
  }
  const { streams = [], frames = [], format } = JSON.parse(Buffer.from(output).toString("utf8")) as {
    readonly streams?: readonly ProbedStream[];
    readonly frames?: readonly unknown[];
    readonly format?: { readonly duration?: string };
  };
  const [found] = streams;
  if (found === undefined || frames.length === 0 || (stream === "v" && !(Number(found.width) > 0 && Number(found.height) > 0))) return undefined;
  const durationSeconds = Number(format?.duration ?? found.duration ?? Number.NaN);
  return Number.isFinite(durationSeconds) && durationSeconds > 0 ? { durationSeconds } : {};
}

/** End of the last packet, for files such as browser recordings that do not say how long they are. */
async function measureDuration(input: {
  readonly address: string;
  readonly stream: "v" | "a";
  readonly tools: LocalMediaToolchain;
  readonly signal?: AbortSignal;
}): Promise<number | undefined> {
  let end = 0;
  await runMediaProcessLines({
    executable: input.tools.ffprobePath,
    argv: [
      "-v", "error", ...inputOptions, "-select_streams", `${input.stream}:0`,
      "-show_entries", "packet=pts_time,duration_time", "-of", "csv=p=0", input.address,
    ],
    timeoutMs: 120_000,
    maxLineBytes: 256,
    onLine(line) {
      const [start, length] = line.split(",").map(Number);
      if (Number.isFinite(start)) end = Math.max(end, start! + (Number.isFinite(length) ? length! : 0));
    },
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  }).catch((error: unknown) => {
    if (!isFileFailure(error)) throw error;
  });
  return end > 0 ? end : undefined;
}

/** Opens a media file and decodes its beginning. Undefined when that is not possible. */
export async function readPackMedia(
  address: string,
  kind: PackMediaKind,
  tools: LocalMediaToolchain,
  signal?: AbortSignal,
): Promise<PackMediaFacts | undefined> {
  const input = { address, tools, ...(signal === undefined ? {} : { signal }) };
  // FFmpeg calls a TIFF incomplete when it has a tag that FFmpeg does not know, such as the orientation.
  const complete = kind === "image" && !/\.tiff?$/iu.test(address);
  const picture = kind === "audio" ? undefined : await probe({ ...input, stream: "v", complete });
  if (kind === "image") return picture === undefined ? undefined : { picture: true, sound: false };
  const sound = await probe({ ...input, stream: "a" });
  const main = picture ?? sound;
  if (main === undefined) return undefined;
  const durationSeconds = main.durationSeconds ?? await measureDuration({ ...input, stream: picture === undefined ? "a" : "v" });
  return {
    picture: picture !== undefined,
    sound: sound !== undefined,
    ...(durationSeconds === undefined ? {} : { durationSeconds }),
  };
}

/** Loudness along an audio file, from 0 to 1 with the loudest part at 1. Undefined when the file does not decode. */
export async function readPackWaveform(
  address: string,
  durationSeconds: number,
  tools: LocalMediaToolchain,
  signal: AbortSignal = new AbortController().signal,
): Promise<readonly number[] | undefined> {
  const sampleRate = 48_000;
  const sampleCount = Math.max(1, Math.round(durationSeconds * sampleRate));
  const measured = await readWaveformPeaks({
    executable: tools.ffmpegPath,
    signal,
    sampleRate,
    sampleCount,
    samplesPerPeak: Math.ceil(sampleCount / waveformSamples),
    argumentsForFilter: envelope => [
      "-hide_banner", "-loglevel", "error", "-nostdin", ...inputOptions, "-i", address, "-map", "0:a:0",
      "-af", `aresample=${sampleRate},apad,atrim=end_sample=${sampleCount},${envelope}`, "-f", "null", "-",
    ],
  }).catch((error: unknown) => {
    if (!isFileFailure(error)) throw error;
    return undefined;
  });
  if (measured === undefined) return undefined;
  const { peaks } = measured;
  const loudest = Math.max(...peaks);
  return loudest === 0 ? peaks : peaks.map(peak => Math.round(peak / loudest * 1000) / 1000);
}

/** A card is disposable. Unavailable WebP support must not reject valid media. */
export async function makeCardImage(source: string, target: string, tools: LocalMediaToolchain): Promise<boolean> {
  try {
    await runBoundedMediaProcess({
      executable: tools.ffmpegPath,
      argv: ["-nostdin", "-v", "error", "-y", ...inputOptions, "-i", source, "-map", "0:v:0",
        "-frames:v", "1", "-vf", "scale=640:640:force_original_aspect_ratio=decrease:force_divisible_by=2",
        "-c:v", "libwebp", "-quality", "76", "-threads", "2", target],
      timeoutMs: 15_000,
      maxStdoutBytes: 1024,
    });
    const { size } = await stat(target);
    return size > 0 && size <= 1024 * 1024;
  } catch {
    return false;
  }
}
