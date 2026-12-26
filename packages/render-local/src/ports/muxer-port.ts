import { constants } from "node:fs";
import { copyFile, link, rename, rm, stat } from "node:fs/promises";
import type { MediaResource } from "@hypit/media";
import type { RenderedVisual } from "@hypit/picture-program";
import type { RenderedAudio } from "@hypit/picture-program/audio";
import { videoDeliveryFormatSpec, type PictureVideoFormat } from "@hypit/picture-program/video";
import { concatMediaSegmentsLosslessly, extractPassthroughMp4Segment } from "../execution-plan.js";
import { runBoundedMediaProcess } from "../media/process.js";
import { remuxAnnexBToMp4 } from "../render.js";
import type { MediaToolchain } from "./media-port.js";

/** Port 3: Host FFmpeg lossless container muxing & atomic delivery publishing (zero browser/GPU). */

export async function publishDeliveryFile(source: string, destination: string, overwrite = false): Promise<void> {
  if (overwrite) {
    try {
      await rename(source, destination);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EXDEV") throw error;
      await copyFile(source, destination);
      await rm(source, { force: true }).catch(() => undefined);
    }
    return;
  }
  try {
    await link(source, destination);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error)
      || (error.code !== "ENOTSUP" && error.code !== "EOPNOTSUPP" && error.code !== "EPERM")) throw error;
    // Some portable drives do not support hard links. Still publish without replacing another file.
    await copyFile(source, destination, constants.COPYFILE_EXCL);
  }
}

/**
 * Single FFmpeg audio-mux argument builder driven strictly by `VideoDeliveryFormatSpec`
 * (`supportsAudio`, `audioCodec`, `audioBitrateKbps`). Shared by `muxLocalVideo`,
 * `concatMediaSegmentsLosslessly`, and WebCodecs chunk muxing.
 */
export function buildFfmpegAudioMuxArgs(
  spec: ReturnType<typeof videoDeliveryFormatSpec>,
  audioPath: string | undefined,
): { readonly inputArgs: readonly string[]; readonly outputArgs: readonly string[] } {
  if (audioPath === undefined || !spec.supportsAudio) {
    return { inputArgs: [], outputArgs: ["-an"] };
  }
  const codec = spec.audioCodec ?? "aac";
  const bitrateArgs = spec.audioBitrateKbps === undefined ? [] : ["-b:a", `${spec.audioBitrateKbps}k`];
  return {
    inputArgs: ["-i", audioPath],
    outputArgs: ["-map", "1:a:0", "-c:a", codec, ...bitrateArgs],
  };
}

export async function muxLocalVideo(input: {
  readonly visual: RenderedVisual;
  readonly audio?: RenderedAudio;
  readonly format?: PictureVideoFormat;
  readonly destination: string;
  readonly ffmpegPath?: string;
  readonly signal?: AbortSignal;
}): Promise<MediaResource> {
  const spec = videoDeliveryFormatSpec(input.format ?? "mp4");
  const audioMux = buildFfmpegAudioMuxArgs(spec, input.audio?.resource.address);
  const containerArgs = spec.faststart ? ["-movflags", "+faststart"] : [];
  await runBoundedMediaProcess({
    executable: input.ffmpegPath ?? "ffmpeg",
    argv: [
      "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
      "-i", input.visual.resource.address,
      ...audioMux.inputArgs,
      "-map", "0:v:0",
      ...audioMux.outputArgs,
      "-c:v", "copy",
      ...containerArgs,
      input.destination,
    ],
    timeoutMs: 600_000,
    maxStdoutBytes: 1024 * 1024,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  const information = await stat(input.destination);
  return { address: input.destination, mediaType: spec.mediaType, size: information.size };
}

export type ContainerMuxer = {
  remuxAnnexBToMp4(input: Omit<Parameters<typeof remuxAnnexBToMp4>[0], "ffmpegPath">): Promise<void>;
  extractPassthroughSegment(
    input: Omit<Parameters<typeof extractPassthroughMp4Segment>[0], "ffmpegPath">,
  ): Promise<void>;
  concatSegmentsLosslessly(
    input: Omit<Parameters<typeof concatMediaSegmentsLosslessly>[0], "ffmpegPath">,
  ): Promise<void>;
  muxVideoAudio(input: Omit<Parameters<typeof muxLocalVideo>[0], "ffmpegPath">): ReturnType<typeof muxLocalVideo>;
};

export function createLocalContainerMuxer(input: { readonly media: MediaToolchain }): ContainerMuxer {
  const { media } = input;
  return {
    remuxAnnexBToMp4: (req) => remuxAnnexBToMp4({ ...req, ffmpegPath: media.paths.ffmpegPath }),
    extractPassthroughSegment: (req) => extractPassthroughMp4Segment({ ...req, ffmpegPath: media.paths.ffmpegPath }),
    concatSegmentsLosslessly: (req) => concatMediaSegmentsLosslessly({ ...req, ffmpegPath: media.paths.ffmpegPath }),
    muxVideoAudio: (req) => muxLocalVideo({ ...req, ffmpegPath: media.paths.ffmpegPath }),
  };
}
