import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
  defaultMediaSelection, interpretMedia, mediaProxyExtent, pictureNeedsColorSpaceTransform, selectMediaStreams,
  type MediaInterpretation, type MediaProxyGeneration,
} from "@hypit/media";
import type { BackgroundPause } from "../hardware-gate.js";
import { inspectMediaFileFromContainerIndex } from "./inspection.js";
import { localPicturePreserve10BitFilters } from "./picture-decode.js";
import { resolveLocalMediaToolchain, type LocalMediaToolchainOptions } from "./toolchain.js";
import { opaquePictureAttempts, transcodePicture } from "./transcode.js";

/** Encode one opaque closed-GOP preview proxy and interpret the result. */
export async function generateLocalMediaProxy(
  generation: MediaProxyGeneration,
  options: LocalMediaToolchainOptions & { readonly pause?: BackgroundPause } = {},
): Promise<MediaInterpretation> {
  const tools = resolveLocalMediaToolchain(options);
  const picture = generation.media.interpretation.picture;
  if (picture === undefined || picture.kind !== "signal") {
    throw new Error("Media proxy generation requires a moving picture.");
  }
  if (picture.interpretation.picture.alphaMode !== "opaque") {
    throw new Error("Opaque media proxy cannot represent a video with an alpha channel.");
  }
  const extent = mediaProxyExtent(picture);
  const sourcePicture = picture.interpretation.picture;
  const preservePlan = sourcePicture.bitDepth > 8 || pictureNeedsColorSpaceTransform(sourcePicture)
    ? localPicturePreserve10BitFilters(sourcePicture, extent, picture.interpretation.rotationDegrees)
    : undefined;
  await mkdir(dirname(generation.address), { recursive: true });
  await transcodePicture({
    sourcePath: generation.media.resource.address,
    streamIndex: picture.streamIndex,
    destination: generation.address,
    attempts: await opaquePictureAttempts({
      interpretation: picture.interpretation,
      extent,
      frameRate: picture.averageFrameRate,
      streamIndex: picture.streamIndex,
      use: "preview",
      ffmpegPath: tools.ffmpegPath,
    }),
    tools,
    signal: generation.signal,
    ...(options.pause === undefined ? {} : { pause: options.pause }),
  });

  const inspection = await inspectMediaFileFromContainerIndex(generation.address, {
    ffprobePath: tools.ffprobePath,
    ...(generation.signal === undefined ? {} : { signal: generation.signal }),
  });
  const selection = selectMediaStreams(inspection, defaultMediaSelection(inspection, "video/mp4"));
  const interpreted = interpretMedia({ mediaType: "video/mp4", inspection, selection });
  if (preservePlan !== undefined && interpreted.picture?.kind === "signal") {
    // Camera Log transfers (apple-log, s-log3, d-log-m, c-log3) and wide camera gamuts have no ISO-BMFF
    // `colr` code points; carry forward the authoritative source colorimetry with the 10-bit proxy matrix/range.
    return {
      ...interpreted,
      picture: {
        ...interpreted.picture,
        interpretation: {
          ...interpreted.picture.interpretation,
          picture: {
            colorPrimaries: sourcePicture.colorPrimaries,
            colorTransfer: sourcePicture.colorTransfer,
            colorMatrix: preservePlan.outMatrix,
            colorRange: preservePlan.outRange,
            bitDepth: 10,
            alphaMode: "opaque",
          },
        },
      },
    };
  }
  return interpreted;
}
