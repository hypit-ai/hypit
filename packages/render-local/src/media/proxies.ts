import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
  defaultMediaSelection, interpretMedia, mediaProxyExtent, selectMediaStreams,
  type MediaInterpretation, type MediaProxyGeneration,
} from "@hypit/media";
import { inspectMediaFileFromContainerIndex } from "./inspection.js";
import { runBoundedMediaProcess } from "./process.js";
import { resolveLocalMediaToolchain, type LocalMediaToolchainOptions } from "./toolchain.js";

const ffmpegPrefix = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y"];

/**
 * Encode one opaque H.264 proxy at the profile's displayed extent and interpret the result.
 * The accepted source keeps its own interpretation; this file is a rebuildable derived rendition.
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
  await mkdir(dirname(generation.address), { recursive: true });
  await runBoundedMediaProcess({
    executable: tools.ffmpegPath,
    argv: [
      ...ffmpegPrefix,
      "-i", generation.media.resource.address,
      "-map", `0:${picture.streamIndex}`,
      "-vf", `scale=${scaleArgs},setsar=1,format=yuv420p`,
      "-fps_mode", "passthrough",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-profile:v", "high", "-pix_fmt", "yuv420p",
      "-g", "15", "-keyint_min", "15", "-sc_threshold", "0", "-bf", "0",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off",
      "-an", "-map_metadata", "-1", "-movflags", "+faststart",
      generation.address,
    ],
    timeoutMs: 30 * 60_000,
    maxStdoutBytes: 1024 * 1024,
    ...(generation.signal === undefined ? {} : { signal: generation.signal }),
  });
  const inspection = await inspectMediaFileFromContainerIndex(generation.address, {
    ffprobePath: tools.ffprobePath,
    ...(generation.signal === undefined ? {} : { signal: generation.signal }),
  });
  const selection = selectMediaStreams(inspection, defaultMediaSelection(inspection, "video/mp4"));
  return interpretMedia({ mediaType: "video/mp4", inspection, selection });
}
