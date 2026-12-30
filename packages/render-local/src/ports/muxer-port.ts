import { constants } from "node:fs";
import { copyFile, link, rename, rm } from "node:fs/promises";
import { concatMediaSegmentsLosslessly, extractPassthroughMp4Segment } from "../execution-plan.js";
import { buildFfmpegAudioMuxArgs } from "../media/audio-mux-args.js";
import type { MediaToolchain } from "./media-port.js";

export { buildFfmpegAudioMuxArgs };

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

export type ContainerMuxer = {
  extractPassthroughSegment(
    input: Omit<Parameters<typeof extractPassthroughMp4Segment>[0], "ffmpegPath">,
  ): Promise<void>;
  concatSegmentsLosslessly(
    input: Omit<Parameters<typeof concatMediaSegmentsLosslessly>[0], "ffmpegPath">,
  ): Promise<void>;
};

export function createLocalContainerMuxer(input: { readonly media: MediaToolchain }): ContainerMuxer {
  const { media } = input;
  return {
    extractPassthroughSegment: (req) => extractPassthroughMp4Segment({ ...req, ffmpegPath: media.paths.ffmpegPath }),
    concatSegmentsLosslessly: (req) => concatMediaSegmentsLosslessly({ ...req, ffmpegPath: media.paths.ffmpegPath }),
  };
}
