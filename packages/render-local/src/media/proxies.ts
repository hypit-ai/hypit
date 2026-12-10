import { mkdir, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import {
  defaultMediaSelection, interpretMedia, mediaProxyExtent, selectMediaStreams,
  type MediaInterpretation, type MediaProxyGeneration,
} from "@hypit/media";
import { buildLocalH264EncoderArgs, probeLocalVideoEncoder } from "../hardware.js";
import { inspectMediaFileFromContainerIndex } from "./inspection.js";
import { runBoundedMediaProcess } from "./process.js";
import { resolveLocalMediaToolchain, type LocalMediaToolchainOptions } from "./toolchain.js";

const ffmpegPrefix = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y"];

/**
 * Encode one opaque closed-GOP H.264 proxy at the profile's displayed extent and interpret the result.
 * Uses the probed platform hardware H.264 encoder when available (falling back cleanly to libx264),
 * writes atomically via a temporary file so preemption never leaves a corrupt proxy on disk.
 */
export async function generateLocalMediaProxy(
  generation: MediaProxyGeneration,
  options: LocalMediaToolchainOptions = {},
): Promise<MediaInterpretation> {
  const tools = resolveLocalMediaToolchain(options);
  const picture = generation.media.interpretation.picture;
  if (picture === undefined || picture.kind !== "signal") {
    throw new Error("Media proxy generation requires a moving picture.");
  }
  if (picture.interpretation.picture.alphaMode !== "opaque") {
    throw new Error("Opaque H.264 media proxy cannot represent a video with an alpha channel.");
  }
  const extent = mediaProxyExtent(picture, generation.profile);
  const sourcePicture = picture.interpretation.picture;
  const scaleArgs = [
    `${extent.width}:${extent.height}`,
    "flags=lanczos",
    ...(sourcePicture.colorMatrix === "rgb" ? [] : [`in_color_matrix=${sourcePicture.colorMatrix}`]),
    `in_range=${sourcePicture.colorRange === "full" ? "pc" : "tv"}`,
    "out_color_matrix=bt709",
    "out_range=tv",
  ].join(":");
  const vfPrefix = `scale=${scaleArgs},setsar=1`;
  const probed = await probeLocalVideoEncoder(tools.ffmpegPath);
  await mkdir(dirname(generation.address), { recursive: true });
  const tempAddress = `${generation.address}.tmp-${process.pid}-${Date.now()}.mp4`;

  const encodeWith = async (encoder: typeof probed.encoder) => {
    const built = buildLocalH264EncoderArgs({
      encoder,
      quality: "standard",
      width: extent.width,
      height: extent.height,
      fps: 30,
      gopFrames: 15,
      vfPrefix,
    });
    await runBoundedMediaProcess({
      executable: tools.ffmpegPath,
      argv: [
        ...ffmpegPrefix,
        ...built.inputArgs,
        "-i", generation.media.resource.address,
        "-map", `0:${picture.streamIndex}`,
        "-fps_mode", "passthrough",
        ...built.outputArgs,
        "-an", "-map_metadata", "-1",
        tempAddress,
      ],
      timeoutMs: 30 * 60_000,
      maxStdoutBytes: 1024 * 1024,
      ...(generation.signal === undefined ? {} : { signal: generation.signal }),
    });
  };

  try {
    try {
      await encodeWith(probed.encoder);
    } catch (error) {
      if (generation.signal?.aborted || !probed.hardware) throw error;
      await rm(tempAddress, { force: true }).catch(() => undefined);
      await encodeWith("libx264");
    }
    generation.signal?.throwIfAborted();
    await rename(tempAddress, generation.address);
  } catch (error) {
    await rm(tempAddress, { force: true }).catch(() => undefined);
    throw error;
  }

  const inspection = await inspectMediaFileFromContainerIndex(generation.address, {
    ffprobePath: tools.ffprobePath,
    ...(generation.signal === undefined ? {} : { signal: generation.signal }),
  });
  const selection = selectMediaStreams(inspection, defaultMediaSelection(inspection, "video/mp4"));
  return interpretMedia({ mediaType: "video/mp4", inspection, selection });
}
