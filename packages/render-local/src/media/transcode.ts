import { rm } from "node:fs/promises";
import { availableParallelism } from "node:os";
import type { PictureInterpretation, VideoPictureInterpretation } from "@hypit/media";
import { pictureNeedsColorSpaceTransform } from "@hypit/media";
import type { PictureRasterRequest } from "@hypit/picture-program";
import type { BackgroundPause } from "../hardware-gate.js";
import { buildLocalH264EncoderArgs, probeLocalVideoEncoder } from "../hardware.js";
import {
  build10BitPreserveCodecArgs,
  buildFfmpegColorimetrySpec,
  localPicturePreserve10BitFilters,
  localPictureProxyFilters,
} from "./picture-decode.js";
import { runBoundedMediaProcess, runMediaProcessLines } from "./process.js";

/** Version of the arguments below. Files written by another version are rebuilt. */
export const PICTURE_TRANSCODE_RECIPE = "picture-transcode-5";

const TRANSCODE_TIMEOUT_MS = 30 * 60_000;
const TRANSCODE_GOP_FRAMES = 15;

/** One way to encode the same picture. Attempts run in order until one keeps every frame time. */
export type PictureTranscodeAttempt = {
  readonly inputArgs: readonly string[];
  readonly outputArgs: readonly string[];
};

export type PictureTranscodeTools = { readonly ffmpegPath: string; readonly ffprobePath: string };

type FrameTimes = {
  /** Presentation times in stream ticks, ascending, starting from zero. */
  readonly ticks: readonly bigint[];
  readonly numerator: bigint;
  readonly denominator: bigint;
};

async function readFrameTimes(
  address: string,
  streamIndex: number,
  ffprobePath: string,
  signal: AbortSignal | undefined,
): Promise<FrameTimes> {
  const raw: bigint[] = [];
  let timeBase: readonly [string, string] | undefined;
  await runMediaProcessLines({
    executable: ffprobePath,
    argv: [
      "-v", "error", "-select_streams", String(streamIndex),
      "-show_entries", "stream=time_base:packet=pts,flags", "-of", "compact=p=0:nk=0", address,
    ],
    timeoutMs: 5 * 60_000,
    maxLineBytes: 4_096,
    onLine: (line) => {
      const base = /time_base=(\d+)\/(\d+)/u.exec(line);
      if (base !== null) {
        timeBase = [base[1]!, base[2]!];
        return;
      }
      const packet = /pts=(-?\d+)\|flags=(\S+)/u.exec(line);
      // Packets marked `D` precede an edit list's start and are never displayed.
      if (packet !== null && !packet[2]!.includes("D")) raw.push(BigInt(packet[1]!));
    },
    ...(signal === undefined ? {} : { signal }),
  });
  if (timeBase === undefined || raw.length === 0) throw new Error(`No timed video frames were found in ${address}.`);
  raw.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const first = raw[0]!;
  return { ticks: raw.map(value => value - first), numerator: BigInt(timeBase[0]), denominator: BigInt(timeBase[1]) };
}

/** Every derived frame must exist at its source time, within one tick of the source clock. */
function assertSameFrameTimes(source: FrameTimes, derived: FrameTimes): void {
  if (source.ticks.length !== derived.ticks.length) {
    throw new Error(`The encoded video has ${derived.ticks.length} frames instead of ${source.ticks.length}.`);
  }
  const tolerance = source.numerator * derived.denominator;
  for (let index = 0; index < source.ticks.length; index += 1) {
    const expected = source.ticks[index]! * source.numerator * derived.denominator;
    const actual = derived.ticks[index]! * derived.numerator * source.denominator;
    const difference = expected > actual ? expected - actual : actual - expected;
    if (difference > tolerance) {
      const micros = Number(difference * 1_000_000n / (source.denominator * derived.denominator));
      throw new Error(`Encoded frame ${index} moved by ${micros} microseconds.`);
    }
  }
}

/** Encode one picture stream at its source clock and confirm every frame keeps its time. */
export async function transcodePicture(input: {
  readonly sourcePath: string;
  readonly streamIndex: number;
  readonly destination: string;
  readonly attempts: readonly PictureTranscodeAttempt[];
  readonly tools: PictureTranscodeTools;
  readonly signal?: AbortSignal;
  /** Present for background work: lowers the priority and stops the process while the host is busy. */
  readonly pause?: BackgroundPause;
}): Promise<void> {
  const { sourcePath, streamIndex, destination, tools, signal } = input;
  const source = await readFrameTimes(sourcePath, streamIndex, tools.ffprobePath, signal);
  let failure: unknown;
  for (const attempt of input.attempts) {
    signal?.throwIfAborted();
    try {
      await runBoundedMediaProcess({
        executable: tools.ffmpegPath,
        argv: [
          "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
          ...attempt.inputArgs,
          // The filters rotate the picture, so the output must not carry the source's rotation as well.
          "-noautorotate", "-display_rotation", "0",
          "-i", sourcePath,
          ...attempt.outputArgs,
          "-fps_mode", "passthrough",
          "-enc_time_base", `${source.numerator}:${source.denominator}`,
          "-video_track_timescale", String(source.denominator),
          "-an", "-sn", "-dn", "-map_metadata", "-1",
          "-movflags", "+faststart",
          "-f", "mp4", destination,
        ],
        timeoutMs: TRANSCODE_TIMEOUT_MS,
        maxStdoutBytes: 1024 * 1024,
        ...(signal === undefined ? {} : { signal }),
        ...(input.pause === undefined ? {} : { pause: input.pause }),
      });
      assertSameFrameTimes(source, await readFrameTimes(destination, 0, tools.ffprobePath, signal));
      return;
    } catch (error) {
      await rm(destination, { force: true }).catch(() => undefined);
      if (signal?.aborted) throw error;
      failure = error;
    }
  }
  throw failure ?? new Error("No encoder is available for this video.");
}

/** VideoToolbox can keep decoded frames on the GPU while scaling and rotating them. */
function videoToolboxFilters(
  picture: PictureInterpretation,
  extent: { readonly width: number; readonly height: number },
  rotationDegrees: VideoPictureInterpretation["rotationDegrees"],
): readonly string[] {
  const rotated = rotationDegrees === 90 || rotationDegrees === 270;
  const width = rotated ? extent.height : extent.width;
  const height = rotated ? extent.width : extent.height;
  const direction = rotationDegrees === 90 ? "clock" : rotationDegrees === 180 ? "reversal" : "cclock";
  return [
    "setpts=PTS-STARTPTS",
    `scale_vt=w=${width}:h=${height}`,
    ...(rotationDegrees === 0 ? [] : [`transpose_vt=dir=${direction}`]),
    "setsar=1",
  ];
}

const VIDEOTOOLBOX_FRAMES = ["-hwaccel", "videotoolbox", "-hwaccel_output_format", "videotoolbox_vld"] as const;

/** Any hardware decoder the platform offers; FFmpeg decodes in software when none accepts the stream. */
const HARDWARE_DECODE = ["-hwaccel", "auto"] as const;

/** Leave half of the machine to the editor when a background encode has to use the CPU. */
function softwareLimits(background: boolean): { readonly input: readonly string[]; readonly output: readonly string[] } {
  if (!background) return { input: [], output: [] };
  const threads = String(Math.max(1, Math.floor(availableParallelism() / 2)));
  return { input: ["-threads", threads], output: ["-threads", threads, "-filter_threads", threads] };
}

/**
 * Encodings of one opaque picture at `extent`, fastest first.
 * `preview` favours speed on the GPU; `master` replaces a source the browser cannot decode and
 * favours picture quality.
 */
export async function opaquePictureAttempts(input: {
  readonly interpretation: VideoPictureInterpretation;
  readonly extent: { readonly width: number; readonly height: number };
  readonly frameRate: { readonly numerator: number; readonly denominator: number } | undefined;
  readonly streamIndex: number;
  readonly use: "preview" | "master";
  readonly ffmpegPath: string;
}): Promise<readonly PictureTranscodeAttempt[]> {
  const { interpretation, extent, use, ffmpegPath } = input;
  const { picture, rotationDegrees } = interpretation;
  const preview = use === "preview";
  const limits = softwareLimits(preview);
  const map = ["-map", `0:${input.streamIndex}`];
  const onVideoToolbox = process.platform === "darwin";

  if (picture.bitDepth > 8 || pictureNeedsColorSpaceTransform(picture)) {
    const plan = localPicturePreserve10BitFilters(picture, extent, rotationDegrees);
    const codecs = [
      build10BitPreserveCodecArgs("libvpx-vp9", preview ? 16 : 8, TRANSCODE_GOP_FRAMES),
      build10BitPreserveCodecArgs("libsvtav1", preview ? 22 : 14, TRANSCODE_GOP_FRAMES),
    ];
    const cpu = codecs.map((codec): PictureTranscodeAttempt => ({
      inputArgs: [...HARDWARE_DECODE, ...limits.input],
      outputArgs: [...map, "-vf", ["setpts=PTS-STARTPTS", ...plan.filters].join(","), ...codec, ...limits.output,
        ...plan.colorimetry.ffmpegColorArgs],
    }));
    if (!preview || !onVideoToolbox || picture.colorMatrix === "rgb") return cpu;
    return [{
      inputArgs: [...VIDEOTOOLBOX_FRAMES],
      outputArgs: [...map, "-vf", [...videoToolboxFilters(picture, extent, rotationDegrees), "hwdownload", "format=p010le",
        "format=yuv420p10le", plan.colorimetry.setparamsFilter].join(","), ...codecs[0]!, ...limits.output,
      ...plan.colorimetry.ffmpegColorArgs],
    }, ...cpu];
  }

  const filters = ["setpts=PTS-STARTPTS", ...localPictureProxyFilters(picture, extent, rotationDegrees)].join(",");
  const probed = await probeLocalVideoEncoder(ffmpegPath);
  const h264 = (encoder: typeof probed.encoder, vfPrefix: string, onGpu = false) => buildLocalH264EncoderArgs({
    encoder,
    quality: preview ? "standard" : "high",
    width: extent.width,
    height: extent.height,
    fps: input.frameRate === undefined ? 30 : input.frameRate.numerator / input.frameRate.denominator,
    gopFrames: TRANSCODE_GOP_FRAMES,
    vfPrefix,
    ...(onGpu ? { gpuFrames: true } : {}),
  });
  const onHardwareEncoder = (): PictureTranscodeAttempt => {
    const built = h264(probed.encoder, filters);
    return { inputArgs: [...built.inputArgs, ...HARDWARE_DECODE], outputArgs: [...map, ...built.outputArgs] };
  };
  const color = buildFfmpegColorimetrySpec();
  const inSoftware: PictureTranscodeAttempt = {
    inputArgs: [...HARDWARE_DECODE, ...limits.input],
    outputArgs: preview
      ? [...map, ...h264("libx264", filters).outputArgs, ...limits.output]
      : [...map, "-vf", filters, "-c:v", "libx264", "-preset", "veryfast", "-crf", "14",
          "-g", String(TRANSCODE_GOP_FRAMES), "-bf", "0", "-pix_fmt", "yuv420p",
          ...color.ffmpegColorArgs, "-x264-params", color.x264ColorParams],
  };
  if (!preview) return probed.hardware ? [inSoftware, onHardwareEncoder()] : [inSoftware];
  if (!probed.hardware) return [inSoftware];
  // Scaling on the GPU keeps the source matrix and range, so only standard BT.709 video may skip the CPU filter.
  const standard = picture.colorMatrix === "bt709" && picture.colorRange === "limited";
  if (!onVideoToolbox || !standard) return [onHardwareEncoder(), inSoftware];
  return [{
    inputArgs: [...VIDEOTOOLBOX_FRAMES],
    outputArgs: [...map, ...h264("h264_videotoolbox", videoToolboxFilters(picture, extent, rotationDegrees).join(","), true).outputArgs],
  }, onHardwareEncoder(), inSoftware];
}
