import { mkdir, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import {
  defaultMediaSelection, interpretMedia, mediaProxyExtent, pictureNeedsColorSpaceTransform, selectMediaStreams,
  type MediaInterpretation, type MediaProxyGeneration,
} from "@hypit/media";
import { computeCanonicalVideoTiming } from "@hypit/picture-program";
import { buildLocalH264EncoderArgs, probeLocalVideoEncoder } from "../hardware.js";
import { inspectMediaFileFromContainerIndex } from "./inspection.js";
import { localPicturePreserve10BitFilters, localPictureProxyFilters } from "./picture-decode.js";
import { runBoundedMediaProcess } from "./process.js";
import { resolveLocalMediaToolchain, type LocalMediaToolchainOptions } from "./toolchain.js";

const ffmpegPrefix = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y"];

/**
 * Encode one opaque closed-GOP preview proxy at the profile's displayed extent and interpret the result.
 * - 8-bit SDR BT.709 sources encode to hardware-accelerated (or libx264) H.264.
 * - High-bit-depth, HDR (PQ/HLG), Log, or wide-gamut sources encode to 10-bit VP9 Profile 2 (`yuv420p10le`,
 *   with `libsvtav1` fallback) preserving source primaries, transfer, and scene-linear `> 1.0` headroom
 *   without destructive SDR `.cube` LUT baking.
 * Writes atomically via a temporary file so preemption never leaves a corrupt proxy on disk.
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
    throw new Error("Opaque media proxy cannot represent a video with an alpha channel.");
  }
  const extent = mediaProxyExtent(picture, generation.profile);
  const sourcePicture = picture.interpretation.picture;
  const preserve10Bit = sourcePicture.bitDepth > 8 || pictureNeedsColorSpaceTransform(sourcePicture);
  const preservePlan = preserve10Bit
    ? localPicturePreserve10BitFilters(sourcePicture, extent, picture.interpretation.rotationDegrees)
    : undefined;
  const rate = picture.averageFrameRate;
  const canonicalTimescale = rate === undefined ? undefined : computeCanonicalVideoTiming(rate).timescale;
  const timescaleArgs = canonicalTimescale === undefined ? [] : ["-video_track_timescale", String(canonicalTimescale)];

  await mkdir(dirname(generation.address), { recursive: true });
  const tempAddress = `${generation.address}.tmp-${process.pid}-${Date.now()}.mp4`;

  const encode10Bit = async (encoder: "libvpx-vp9" | "libsvtav1") => {
    const plan = preservePlan!;
    const codecArgs = encoder === "libvpx-vp9"
      ? [
          "-c:v", "libvpx-vp9", "-profile:v", "2", "-pix_fmt", "yuv420p10le",
          "-deadline", "realtime", "-cpu-used", "6", "-row-mt", "1", "-tile-columns", "2",
          "-lag-in-frames", "0", "-auto-alt-ref", "0",
          "-crf", "16", "-b:v", "0", "-g", "15",
        ]
      : [
          "-c:v", "libsvtav1", "-pix_fmt", "yuv420p10le",
          "-preset", "8", "-crf", "22", "-g", "15",
          "-svtav1-params", "enable-overlays=0:lookahead=0",
        ];
    await runBoundedMediaProcess({
      executable: tools.ffmpegPath,
      argv: [
        ...ffmpegPrefix,
        "-noautorotate",
        "-i", generation.media.resource.address,
        "-map", `0:${picture.streamIndex}`,
        "-vf", plan.filters.join(","),
        "-fps_mode", "passthrough",
        ...codecArgs,
        ...timescaleArgs,
        "-colorspace", plan.tagMatrix,
        "-color_primaries", plan.tagPrimaries,
        "-color_trc", plan.tagTransfer,
        "-color_range", plan.tagRange,
        "-an", "-sn", "-dn", "-map_metadata", "-1",
        "-movflags", "+faststart",
        tempAddress,
      ],
      timeoutMs: 30 * 60_000,
      maxStdoutBytes: 1024 * 1024,
      ...(generation.signal === undefined ? {} : { signal: generation.signal }),
    });
  };

  const encode8BitSdr = async (encoder: Awaited<ReturnType<typeof probeLocalVideoEncoder>>["encoder"]) => {
    const vfPrefix = localPictureProxyFilters(sourcePicture, extent, picture.interpretation.rotationDegrees).join(",");
    const built = buildLocalH264EncoderArgs({
      encoder,
      quality: "standard",
      width: extent.width,
      height: extent.height,
      fps: rate === undefined ? 30 : rate.numerator / rate.denominator,
      ...(rate === undefined ? {} : { frameRate: rate }),
      gopFrames: 15,
      vfPrefix,
    });
    await runBoundedMediaProcess({
      executable: tools.ffmpegPath,
      argv: [
        ...ffmpegPrefix,
        ...built.inputArgs,
        "-noautorotate",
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
    if (preserve10Bit) {
      try {
        await encode10Bit("libvpx-vp9");
      } catch (error) {
        if (generation.signal?.aborted) throw error;
        await rm(tempAddress, { force: true }).catch(() => undefined);
        await encode10Bit("libsvtav1");
      }
    } else {
      const probed = await probeLocalVideoEncoder(tools.ffmpegPath);
      try {
        await encode8BitSdr(probed.encoder);
      } catch (error) {
        if (generation.signal?.aborted || !probed.hardware) throw error;
        await rm(tempAddress, { force: true }).catch(() => undefined);
        await encode8BitSdr("libx264");
      }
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
