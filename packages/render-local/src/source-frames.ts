import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, stat, unlink, utimes } from "node:fs/promises";
import { join } from "node:path";
import {
  evenDimension,
  isIsoBmffVideoContainer,
  isRemuxableVideoContainer,
  pictureNeedsColorSpaceTransform,
  videoPictureDisplayExtent,
  type MediaResource,
  type VideoPackedAlpha,
  type VideoPictureInterpretation,
} from "@hypit/media";
import type { ProjectMediaRemuxResult } from "@hypit/media/asset/service";
import { tryReadFileVersion } from "@hypit/media/asset/service/node";
import { exactTemporalZero, type ExactTemporalValue } from "@hypit/temporal/algebra";
import { RefCountedSingleFlight } from "./single-flight.js";
import {
  build10BitPreserveCodecArgs,
  buildFfmpegColorimetrySpec,
  ffmpegScaleMatrix,
  localPictureDecodeFilters,
  localPictureDecoderInputArgs,
  localPicturePreserve10BitFilters,
  localPictureRotationFilters,
  probeLocalVideoStreamSummary,
  runBoundedMediaProcess,
  type LocalVideoStreamSummary,
} from "./media/index.js";
import {
  opaquePictureAttempts,
  PICTURE_TRANSCODE_RECIPE,
  transcodePicture,
  type PictureTranscodeAttempt,
} from "./media/transcode.js";

// Chromium ships software decoders for H.264/VP9/AV1 on all platforms, whereas HEVC relies on
// OS/GPU hardware decoders (always present via VideoToolbox on macOS, frequently absent on Linux
// VMs and Windows machines without the Microsoft HEVC Video Extension).
// For 10/12-bit planar YUV access without destructive OS HDR tone-mapping, Chromium software
// WebCodecs (`libvpx` / `dav1d`) decodes VP9 Profile 2 and AV1 10-bit directly to `I420P10`/`I420P12`.
const WEBCODECS_UNIVERSAL_MP4_CODECS = new Set(["h264", "vp9", "av1"]);
const WEBCODECS_PLANAR_10BIT_CODECS = new Set(["vp9", "av1"]);
const WEBCODECS_8BIT_PIX_FMTS = new Set(["yuv420p", "yuvj420p", "nv12"]);
const WEBCODECS_10BIT_PIX_FMTS = new Set([
  "yuv420p10le", "yuv422p10le", "yuv444p10le",
  "yuv420p12le", "yuv422p12le", "yuv444p12le",
  "p010le",
]);

function isHighBitDepthPixFmt(pixFmt: string | undefined): boolean {
  return pixFmt !== undefined && /(?:10|12|16|p010|p210|p410|gbrp1|xyz12)/u.test(pixFmt);
}

type VideoIngestionRoute = "direct" | "remux" | "transcode-10bit-preserve" | "transcode-8bit-sdr";

function classifyVideoIngestion(input: {
  readonly sourcePath: string;
  readonly mediaType?: string;
  readonly interpretation?: VideoPictureInterpretation;
  readonly probe: LocalVideoStreamSummary;
  readonly allowHevcDirect: boolean;
}): VideoIngestionRoute {
  const { interpretation, probe, allowHevcDirect } = input;
  const hasAlpha = interpretation !== undefined && interpretation.picture.alphaMode !== "opaque";
  const isHdrTransfer = interpretation !== undefined
    && (interpretation.picture.colorTransfer === "smpte2084" || interpretation.picture.colorTransfer === "arib-std-b67");
  const isHighBitDepth = (interpretation !== undefined && interpretation.picture.bitDepth > 8)
    || isHighBitDepthPixFmt(probe.pixFmt);

  const canDirect10BitPlanar = !hasAlpha
    && probe.codec !== undefined
    && WEBCODECS_PLANAR_10BIT_CODECS.has(probe.codec)
    && probe.pixFmt !== undefined
    && WEBCODECS_10BIT_PIX_FMTS.has(probe.pixFmt);

  const canDirect8Bit = !hasAlpha
    && !isHighBitDepth
    && !isHdrTransfer
    && probe.codec !== undefined
    && (WEBCODECS_UNIVERSAL_MP4_CODECS.has(probe.codec) || (allowHevcDirect && probe.codec === "hevc"))
    && (probe.pixFmt === undefined || WEBCODECS_8BIT_PIX_FMTS.has(probe.pixFmt));

  if (canDirect8Bit || canDirect10BitPlanar) {
    if (isIsoBmffVideoContainer(input.sourcePath, input.mediaType)) return "direct";
    if (isRemuxableVideoContainer(input.sourcePath, input.mediaType)) return "remux";
  }

  const preserve10Bit = isHighBitDepth
    || isHdrTransfer
    || (interpretation !== undefined && pictureNeedsColorSpaceTransform(interpretation.picture));
  return preserve10Bit ? "transcode-10bit-preserve" : "transcode-8bit-sdr";
}

const tierAPreparationFlights = new RefCountedSingleFlight<TierAVideoPrepared | undefined>();

export type TierAVideoPrepared = {
  readonly path: string;
  readonly origin: "remux" | "transcode";
  readonly presentationStart: ExactTemporalValue;
  readonly interpretation?: VideoPictureInterpretation;
  readonly packedAlpha?: VideoPackedAlpha;
};

export async function localVideoSourceVersion(address: string): Promise<string | undefined> {
  return await tryReadFileVersion(address, { includeAddress: true, requireFile: false });
}

function normalizedDisplayExtent(interpretation: VideoPictureInterpretation): { readonly width: number; readonly height: number } {
  const { widthPx, heightPx } = videoPictureDisplayExtent(interpretation);
  return { width: evenDimension(widthPx), height: evenDimension(heightPx) };
}

function normalizedTierAInterpretation(
  extent: { readonly width: number; readonly height: number },
  alphaMode: VideoPictureInterpretation["picture"]["alphaMode"],
): VideoPictureInterpretation {
  return {
    codedWidth: extent.width,
    codedHeight: extent.height,
    sampleAspectRatio: { numerator: 1, denominator: 1 },
    rotationDegrees: 0,
    picture: {
      colorPrimaries: "bt709",
      colorTransfer: "bt709",
      colorMatrix: "bt709",
      colorRange: "limited",
      bitDepth: 8,
      alphaMode,
    },
  };
}

async function remuxVideoSourcePrepared(input: {
  readonly sourcePath: string;
  readonly mediaType?: string;
  readonly streamIndex: number;
  readonly destinationPath: string;
  readonly cacheDir?: string;
  readonly onCacheWrite?: () => void;
  readonly ffmpegPath: string;
  readonly ffprobePath?: string;
  readonly signal?: AbortSignal;
}): Promise<TierAVideoPrepared | undefined> {
  if (!isRemuxableVideoContainer(input.sourcePath, input.mediaType)) return undefined;

  let finalPath = input.destinationPath;
  if (input.cacheDir !== undefined && input.cacheDir.trim().length > 0) {
    const version = await localVideoSourceVersion(input.sourcePath);
    if (version !== undefined) {
      const key = createHash("sha256").update(`remux-v4\u0000${version}\u0000${input.streamIndex}`).digest("hex").slice(0, 32);
      finalPath = join(input.cacheDir, `${key}.mp4`);
      const existing = await stat(finalPath).catch(() => undefined);
      if (existing !== undefined && existing.isFile() && existing.size > 0) {
        const now = new Date();
        void utimes(finalPath, now, now).catch(() => undefined);
        const remuxVersion = await localVideoSourceVersion(finalPath);
        const remuxProbe = await probeLocalVideoStreamSummary({
          sourcePath: finalPath,
          streamIndex: 0,
          ...(remuxVersion === undefined ? {} : { sourceVersion: remuxVersion }),
          ...(input.ffprobePath === undefined ? {} : { ffprobePath: input.ffprobePath }),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
        return { path: finalPath, origin: "remux", presentationStart: remuxProbe.presentationStart ?? exactTemporalZero() };
      }
    }
  }

  const runRemux = async (flightSignal?: AbortSignal): Promise<TierAVideoPrepared | undefined> => {
    const targetDir = finalPath === input.destinationPath ? undefined : input.cacheDir!;
    if (targetDir !== undefined) await mkdir(targetDir, { recursive: true });
    const tempPath = targetDir === undefined
      ? finalPath
      : join(targetDir, `.${randomUUID()}.remux.tmp.mp4`);
    try {
      const remuxBaseArgs = [
        "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
        "-i", input.sourcePath,
        "-map", `0:${input.streamIndex}`,
        "-c:v", "copy", "-an", "-sn", "-dn",
      ];
      try {
        await runBoundedMediaProcess({
          executable: input.ffmpegPath,
          argv: [
            ...remuxBaseArgs,
            "-bsf:v", "setts=pts=PTS-STARTPTS:dts=DTS-STARTPTS",
            "-movflags", "+faststart",
            tempPath,
          ],
          timeoutMs: 30_000,
          maxStdoutBytes: 1024 * 1024,
          ...(flightSignal === undefined ? {} : { signal: flightSignal }),
        });
      } catch (primaryErr) {
        if (flightSignal?.aborted) throw primaryErr;
        await unlink(tempPath).catch(() => undefined);
        await runBoundedMediaProcess({
          executable: input.ffmpegPath,
          argv: [
            ...remuxBaseArgs,
            "-avoid_negative_ts", "make_zero",
            "-movflags", "+faststart",
            tempPath,
          ],
          timeoutMs: 30_000,
          maxStdoutBytes: 1024 * 1024,
          ...(flightSignal === undefined ? {} : { signal: flightSignal }),
        });
      }
      if (tempPath !== finalPath) {
        await rename(tempPath, finalPath);
        input.onCacheWrite?.();
      }
      const info = await stat(finalPath).catch(() => undefined);
      if (info === undefined || !info.isFile() || info.size <= 0) {
        await unlink(finalPath).catch(() => undefined);
        return undefined;
      }
      const remuxVersion = await localVideoSourceVersion(finalPath);
      const remuxProbe = await probeLocalVideoStreamSummary({
        sourcePath: finalPath,
        streamIndex: 0,
        ...(remuxVersion === undefined ? {} : { sourceVersion: remuxVersion }),
        ...(input.ffprobePath === undefined ? {} : { ffprobePath: input.ffprobePath }),
        ...(flightSignal === undefined ? {} : { signal: flightSignal }),
      });
      return { path: finalPath, origin: "remux", presentationStart: remuxProbe.presentationStart ?? exactTemporalZero() };
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      if (flightSignal?.aborted) throw error;
      return undefined;
    }
  };

  if (finalPath !== input.destinationPath) {
    return await tierAPreparationFlights.run(finalPath, (flightSignal) => runRemux(flightSignal), input.signal);
  }
  return await runRemux(input.signal);
}

/**
 * Tier B lossless container remux: when a source video is in a non-MP4 container (e.g. MKV/TS/FLV/WebM)
 * carrying a WebCodecs-compatible stream, remux `-c:v copy` into a faststart MP4 in ~30ms.
 */
export async function maybeRemuxVideoSourceToMp4(input: Parameters<typeof remuxVideoSourcePrepared>[0]): Promise<string | undefined> {
  return (await remuxVideoSourcePrepared(input))?.path;
}

function normalizedTierA10BitInterpretation(
  extent: { readonly width: number; readonly height: number },
  source: VideoPictureInterpretation["picture"],
  outMatrix: "bt601" | "bt709" | "bt2020nc",
  outRange: "limited" | "full",
): VideoPictureInterpretation {
  return {
    codedWidth: extent.width,
    codedHeight: extent.height,
    sampleAspectRatio: { numerator: 1, denominator: 1 },
    rotationDegrees: 0,
    picture: {
      colorPrimaries: source.colorPrimaries,
      colorTransfer: source.colorTransfer,
      colorMatrix: outMatrix,
      colorRange: outRange,
      bitDepth: 10,
      alphaMode: source.alphaMode,
    },
  };
}

/** Encode straight alpha as one opaque frame: colour in the top half, alpha in the bottom half. */
function stackedAlphaAttempts(input: {
  readonly interpretation: VideoPictureInterpretation;
  readonly extent: { readonly width: number; readonly height: number };
  readonly preservePlan: ReturnType<typeof localPicturePreserve10BitFilters> | undefined;
  readonly streamIndex: number;
  readonly codec: string | undefined;
}): readonly PictureTranscodeAttempt[] {
  const { interpretation, extent, preservePlan, streamIndex } = input;
  const { picture } = interpretation;
  const inputArgs = localPictureDecoderInputArgs(picture, input.codec, streamIndex);
  const rotation = localPictureRotationFilters(interpretation.rotationDegrees).map(filter => `${filter},`).join("");
  const color = preservePlan?.colorimetry ?? buildFfmpegColorimetrySpec();
  const size = `${extent.width}:${extent.height}`;
  if (preservePlan === undefined) {
    const decode = rotation + localPictureDecodeFilters(picture, extent, "rgba", { alphaOutput: "preserve" }).join(",");
    const toYuv = `scale=in_range=pc:out_color_matrix=${color.scaleMatrix}:out_range=${color.tagRange},format=yuv420p`;
    return [{
      inputArgs,
      outputArgs: [
        "-filter_complex", [
          `[0:${streamIndex}]setpts=PTS-STARTPTS,${decode},split[c][a]`,
          `[c]format=rgb24,${toYuv}[top]`,
          `[a]alphaextract,${toYuv}[bot]`,
          `[top][bot]vstack=inputs=2,${color.setparamsFilter},setsar=1[out]`,
        ].join(";"),
        "-map", "[out]",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "10",
        "-g", "15", "-bf", "0", "-pix_fmt", "yuv420p",
        ...color.ffmpegColorArgs,
        "-x264-params", color.x264ColorParams,
      ],
    }];
  }
  const inRange = picture.colorRange === "full" ? "pc" : "tv";
  const inMatrix = ffmpegScaleMatrix(picture.colorMatrix);
  const colorScale = [
    size, "flags=lanczos",
    ...(inMatrix === undefined ? [] : [`in_color_matrix=${inMatrix}`]),
    `in_range=${inRange}`, `out_color_matrix=${color.scaleMatrix}`, `out_range=${color.tagRange}`,
  ].join(":");
  const filterComplex = [
    `[0:${streamIndex}]setpts=PTS-STARTPTS,${rotation}split[c][a]`,
    `[c]scale=${colorScale},format=yuv420p10le[top]`,
    `[a]alphaextract,scale=${size}:flags=lanczos:in_range=pc:out_color_matrix=${color.scaleMatrix}:out_range=${color.tagRange},format=yuv420p10le[bot]`,
    `[top][bot]vstack=inputs=2,${color.setparamsFilter},setsar=1[out]`,
  ].join(";");
  return [build10BitPreserveCodecArgs("libvpx-vp9", 8), build10BitPreserveCodecArgs("libsvtav1", 14)].map(codec => ({
    inputArgs,
    outputArgs: ["-filter_complex", filterComplex, "-map", "[out]", ...codec, ...color.ffmpegColorArgs],
  }));
}

/**
 * Guarantee every video source entering Stage 3 is a WebCodecs-decodable ISO-BMFF MP4:
 * 1. Native 8-bit SDR/Log H.264/HEVC/VP9/AV1 or planar 10/12-bit VP9/AV1 in MP4/MOV -> `undefined` (zero work).
 * 2. Same native codecs in MKV/TS/FLV/WebM -> instant lossless `-c:v copy` remux.
 * 3. Any high-bit-depth / HDR (PQ/HLG) / Log / wide-gamut source requiring transcode (ProRes 422 HQ/4444,
 *    10-bit HEVC Main10, DNxHR, 4:2:2 10-bit, etc.) -> cached 10-bit VP9 Profile 2 (`yuv420p10le`) closed-GOP
 *    MP4 preserving exact source colorimetry and `> 1.0` HDR/Log dynamic range without SDR LUT baking.
 * 4. Legacy 8-bit SDR codecs (MPEG-4, MJPEG, VP8) or 8-bit alpha -> cached BT.709 8-bit closed-GOP H.264 MP4.
 */
export async function ensureTierAVideoMp4(input: {
  readonly sourcePath: string;
  readonly mediaType?: string;
  readonly streamIndex: number;
  readonly interpretation?: VideoPictureInterpretation;
  readonly destinationPath: string;
  readonly cacheDir?: string;
  readonly onCacheWrite?: () => void;
  readonly allowHevcDirect?: boolean;
  readonly ffmpegPath: string;
  readonly ffprobePath?: string;
  readonly signal?: AbortSignal;
}): Promise<TierAVideoPrepared | undefined> {
  input.signal?.throwIfAborted();
  const ffprobePath = input.ffprobePath ?? "ffprobe";
  const version = await localVideoSourceVersion(input.sourcePath);
  const interpretation = input.interpretation;
  const hasAlpha = interpretation !== undefined && interpretation.picture.alphaMode !== "opaque";

  const probe = await probeLocalVideoStreamSummary({
    sourcePath: input.sourcePath,
    streamIndex: input.streamIndex,
    ...(version === undefined ? {} : { sourceVersion: version }),
    ffprobePath,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });

  const allowHevcDirect = input.allowHevcDirect ?? (process.platform === "darwin");
  const route = classifyVideoIngestion({
    sourcePath: input.sourcePath,
    ...(input.mediaType === undefined ? {} : { mediaType: input.mediaType }),
    ...(interpretation === undefined ? {} : { interpretation }),
    probe,
    allowHevcDirect,
  });

  if (route === "direct") {
    return undefined;
  }

  if (route === "remux") {
    const remuxed = await remuxVideoSourcePrepared({
      sourcePath: input.sourcePath,
      ...(input.mediaType === undefined ? {} : { mediaType: input.mediaType }),
      streamIndex: input.streamIndex,
      destinationPath: input.destinationPath,
      ...(input.cacheDir === undefined ? {} : { cacheDir: input.cacheDir }),
      ...(input.onCacheWrite === undefined ? {} : { onCacheWrite: input.onCacheWrite }),
      ffmpegPath: input.ffmpegPath,
      ffprobePath,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    if (remuxed !== undefined) {
      return remuxed;
    }
  }

  const preserve10Bit = route === "transcode-10bit-preserve";
  const alphaMode = interpretation?.picture.alphaMode ?? "opaque";
  const packedAlpha: VideoPackedAlpha | undefined = hasAlpha ? "vertical-stack" : undefined;
  const extent = interpretation === undefined ? undefined : normalizedDisplayExtent(interpretation);
  const preservePlan = preserve10Bit && interpretation !== undefined && extent !== undefined
    ? localPicturePreserve10BitFilters(interpretation.picture, extent, interpretation.rotationDegrees)
    : undefined;
  const outInterp = extent === undefined
    ? undefined
    : preservePlan !== undefined && interpretation !== undefined
      ? normalizedTierA10BitInterpretation(extent, interpretation.picture, preservePlan.outMatrix, preservePlan.outRange)
      : normalizedTierAInterpretation(extent, alphaMode);

  let finalPath = input.destinationPath;
  const useCacheDir = input.cacheDir !== undefined && input.cacheDir.trim().length > 0 && version !== undefined;
  if (useCacheDir) {
    const key = createHash("sha256").update(JSON.stringify([
      PICTURE_TRANSCODE_RECIPE,
      route,
      version,
      input.streamIndex,
      interpretation ?? null,
    ])).digest("hex").slice(0, 32);
    finalPath = join(input.cacheDir!, `${key}.tier-a.mp4`);
    const existing = await stat(finalPath).catch(() => undefined);
    if (existing !== undefined && existing.isFile() && existing.size > 0) {
      const now = new Date();
      void utimes(finalPath, now, now).catch(() => undefined);
      return {
        path: finalPath,
        origin: "transcode",
        presentationStart: exactTemporalZero(),
        ...(outInterp === undefined ? {} : { interpretation: outInterp }),
        ...(packedAlpha === undefined ? {} : { packedAlpha }),
      };
    }
  }

  const masterAttempts = async (): Promise<readonly PictureTranscodeAttempt[]> => {
    if (interpretation === undefined || extent === undefined) {
      throw new Error(`Video ${input.sourcePath} has no picture interpretation to transcode with.`);
    }
    if (!hasAlpha) {
      return await opaquePictureAttempts({
        interpretation,
        extent,
        frameRate: probe.avgFrameRate,
        streamIndex: input.streamIndex,
        use: "master",
        ffmpegPath: input.ffmpegPath,
      });
    }
    return stackedAlphaAttempts({
      interpretation, extent, preservePlan, streamIndex: input.streamIndex, codec: probe.codec,
    });
  };

  const runTranscode = async (flightSignal?: AbortSignal): Promise<TierAVideoPrepared> => {
    const targetDir = useCacheDir ? input.cacheDir! : undefined;
    if (targetDir !== undefined) await mkdir(targetDir, { recursive: true });
    const tempPath = targetDir === undefined
      ? finalPath
      : join(targetDir, `.${randomUUID()}.tier-a.tmp.mp4`);

    try {
      await transcodePicture({
        sourcePath: input.sourcePath,
        streamIndex: input.streamIndex,
        destination: tempPath,
        attempts: await masterAttempts(),
        tools: { ffmpegPath: input.ffmpegPath, ffprobePath },
        ...(flightSignal === undefined ? {} : { signal: flightSignal }),
      });
      if (tempPath !== finalPath) {
        await rename(tempPath, finalPath);
        input.onCacheWrite?.();
      }
      const info = await stat(finalPath);
      if (!info.isFile() || info.size <= 0) {
        throw new Error(`Tier A transcode produced an empty MP4 for ${input.sourcePath}.`);
      }
      return {
        path: finalPath,
        origin: "transcode",
        presentationStart: exactTemporalZero(),
        ...(outInterp === undefined ? {} : { interpretation: outInterp }),
        ...(packedAlpha === undefined ? {} : { packedAlpha }),
      };
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  };

  if (useCacheDir) {
    return (await tierAPreparationFlights.run(finalPath, (flightSignal) => runTranscode(flightSignal), input.signal))!;
  }
  return await runTranscode(input.signal);
}

/** Resolve one cached Tier A MP4 (lossless remux or normalized transcode) for ProjectAssetService renditions. */
export async function remuxVideoResourceToMp4(input: {
  readonly source: MediaResource;
  readonly streamIndex: number;
  readonly interpretation?: VideoPictureInterpretation;
  readonly cacheDir: string;
  readonly onCacheWrite?: () => void;
  readonly allowHevcDirect?: boolean;
  readonly ffmpegPath: string;
  readonly ffprobePath?: string;
  readonly signal?: AbortSignal;
}): Promise<ProjectMediaRemuxResult | undefined> {
  const fallbackTarget = join(input.cacheDir, `.${randomUUID()}.tier-a.mp4`);
  const prepared = await ensureTierAVideoMp4({
    sourcePath: input.source.address,
    mediaType: input.source.mediaType,
    streamIndex: input.streamIndex,
    ...(input.interpretation === undefined ? {} : { interpretation: input.interpretation }),
    destinationPath: fallbackTarget,
    cacheDir: input.cacheDir,
    ...(input.onCacheWrite === undefined ? {} : { onCacheWrite: input.onCacheWrite }),
    ...(input.allowHevcDirect === undefined ? {} : { allowHevcDirect: input.allowHevcDirect }),
    ffmpegPath: input.ffmpegPath,
    ...(input.ffprobePath === undefined ? {} : { ffprobePath: input.ffprobePath }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  if (prepared === undefined) return undefined;
  const info = await stat(prepared.path).catch(() => undefined);
  if (info === undefined || !info.isFile() || info.size <= 0) return undefined;
  return {
    resource: { address: prepared.path, mediaType: "video/mp4", size: info.size },
    origin: prepared.origin,
    presentationStart: prepared.presentationStart,
    ...(prepared.interpretation === undefined ? {} : { interpretation: prepared.interpretation }),
    ...(prepared.packedAlpha === undefined ? {} : { packedAlpha: prepared.packedAlpha }),
  };
}
