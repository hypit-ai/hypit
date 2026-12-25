import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, rename, stat, unlink, utimes } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  isIsoBmffVideoContainer,
  isRemuxableVideoContainer,
  pictureNeedsColorSpaceTransform,
  type MediaResource,
  type VideoPackedAlpha,
  type VideoPictureInterpretation,
} from "@hypit/media";
import type { ProjectMediaRemuxResult } from "@hypit/media/asset/service";
import { computeCanonicalVideoTiming, type PictureFrameRate } from "@hypit/picture-program";
import { exactTemporalZero, type ExactTemporalValue } from "@hypit/temporal/algebra";
import { buildLocalH264EncoderArgs, probeLocalVideoEncoder } from "./hardware.js";
import {
  indexLocalVideoFrames,
  localPictureDecodeFilters,
  localPictureDecoderInputArgs,
  localPicturePreserve10BitFilters,
  localPictureProxyFilters,
  type LocalVideoFrameIndex,
} from "./media/index.js";
import type { PictureSourceFrameIndexReader } from "./types.js";

const maximumCachedVideos = 16;
const maximumCachedTimestamps = 1_000_000;
const maximumCachedStreamProbes = 256;
const DEFAULT_REMUX_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB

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
  readonly probe: VideoStreamProbeInfo;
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

const execFileAsync = promisify(execFile);

type VideoStreamProbeInfo = {
  readonly codec?: string;
  readonly pixFmt?: string;
  readonly avgFrameRate?: PictureFrameRate;
};

const streamProbeCache = new Map<string, VideoStreamProbeInfo>();
const inFlightTierAPreparations = new Map<string, Promise<TierAVideoPrepared | undefined>>();

export type TierAVideoPrepared = {
  readonly path: string;
  readonly origin: "remux" | "transcode";
  readonly presentationStart: ExactTemporalValue;
  readonly interpretation?: VideoPictureInterpretation;
  readonly packedAlpha?: VideoPackedAlpha;
};

export async function localVideoSourceVersion(address: string): Promise<string | undefined> {
  const file = await stat(address, { bigint: true }).catch(() => undefined);
  return file === undefined ? undefined : JSON.stringify([
    address, String(file.dev), String(file.ino), String(file.size), String(file.mtimeNs), String(file.ctimeNs),
  ]);
}

/** Reuse completed indexes of unchanged videos across renders by one local Executor. */
export function createPictureSourceFrameIndexReader(): PictureSourceFrameIndexReader {
  const cache = new Map<string, LocalVideoFrameIndex>();
  let timestamps = 0;
  return async (input, sourceVersion) => {
    input.signal?.throwIfAborted();
    if (sourceVersion === undefined) return await indexLocalVideoFrames(input);
    const key = JSON.stringify([input.ffprobePath, input.stream, sourceVersion]);
    const cached = cache.get(key);
    if (cached !== undefined) {
      cache.delete(key);
      cache.set(key, cached);
      return cached;
    }
    const indexed = await indexLocalVideoFrames(input);
    if (indexed.timestamps.length > maximumCachedTimestamps || cache.has(key)) return indexed;
    while (cache.size >= maximumCachedVideos || timestamps + indexed.timestamps.length > maximumCachedTimestamps) {
      const oldest = cache.entries().next().value!;
      cache.delete(oldest[0]);
      timestamps -= oldest[1].timestamps.length;
    }
    cache.set(key, indexed);
    timestamps += indexed.timestamps.length;
    return indexed;
  };
}

async function probeVideoStreamInfo(input: {
  readonly sourcePath: string;
  readonly streamIndex: number;
  readonly sourceVersion?: string;
  readonly ffprobePath: string;
  readonly signal?: AbortSignal;
}): Promise<VideoStreamProbeInfo> {
  const cacheKey = input.sourceVersion === undefined
    ? undefined
    : `${input.ffprobePath}\u0000${input.sourceVersion}\u0000${input.streamIndex}`;
  if (cacheKey !== undefined) {
    const hit = streamProbeCache.get(cacheKey);
    if (hit !== undefined) {
      streamProbeCache.delete(cacheKey);
      streamProbeCache.set(cacheKey, hit);
      return hit;
    }
  }
  try {
    const { stdout } = await execFileAsync(input.ffprobePath, [
      "-v", "error",
      "-select_streams", String(input.streamIndex),
      "-show_entries", "stream=codec_name,pix_fmt,avg_frame_rate",
      "-of", "json",
      input.sourcePath,
    ], {
      timeout: 15_000,
      windowsHide: true,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    const parsed = JSON.parse(stdout) as {
      readonly streams?: readonly { readonly codec_name?: unknown; readonly pix_fmt?: unknown; readonly avg_frame_rate?: unknown }[];
    };
    const stream = parsed.streams?.[0];
    const afrMatch = typeof stream?.avg_frame_rate === "string"
      ? /^([1-9]\d*)\/([1-9]\d*)$/u.exec(stream.avg_frame_rate)
      : null;
    const avgFrameRate: PictureFrameRate | undefined = afrMatch !== null
      && Number.isSafeInteger(Number(afrMatch[1])) && Number.isSafeInteger(Number(afrMatch[2]))
      ? { numerator: Number(afrMatch[1]), denominator: Number(afrMatch[2]) }
      : undefined;
    const info: VideoStreamProbeInfo = {
      ...(typeof stream?.codec_name === "string" && stream.codec_name.length > 0 ? { codec: stream.codec_name.toLowerCase() } : {}),
      ...(typeof stream?.pix_fmt === "string" && stream.pix_fmt.length > 0 ? { pixFmt: stream.pix_fmt.toLowerCase() } : {}),
      ...(avgFrameRate === undefined ? {} : { avgFrameRate }),
    };
    if (cacheKey !== undefined) {
      streamProbeCache.set(cacheKey, info);
      while (streamProbeCache.size > maximumCachedStreamProbes) {
        const oldest = streamProbeCache.keys().next().value;
        if (oldest === undefined) break;
        streamProbeCache.delete(oldest);
      }
    }
    return info;
  } catch (error) {
    if (input.signal?.aborted) throw error;
    return {};
  }
}

async function enforceRemuxCacheQuota(cacheDir: string, maxBytes = DEFAULT_REMUX_CACHE_MAX_BYTES): Promise<void> {
  try {
    const names = await readdir(cacheDir);
    const entries: { readonly path: string; readonly size: number; readonly mtimeMs: number }[] = [];
    let total = 0;
    for (const name of names) {
      if (!name.endsWith(".mp4") || name.startsWith(".")) continue;
      const fullPath = join(cacheDir, name);
      const info = await stat(fullPath).catch(() => undefined);
      if (info === undefined || !info.isFile()) continue;
      total += info.size;
      entries.push({ path: fullPath, size: info.size, mtimeMs: info.mtimeMs });
    }
    if (total <= maxBytes) return;
    const target = Math.floor(maxBytes * 0.85);
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of entries) {
      if (total <= target) break;
      await unlink(entry.path).catch(() => undefined);
      total -= entry.size;
    }
  } catch {
    // Ignore transient cache eviction errors.
  }
}

function normalizedDisplayExtent(interpretation: VideoPictureInterpretation): { readonly width: number; readonly height: number } {
  const sar = interpretation.sampleAspectRatio;
  const sarRatio = sar.numerator > 0 && sar.denominator > 0 ? sar.numerator / sar.denominator : 1;
  const rotated = interpretation.rotationDegrees === 90 || interpretation.rotationDegrees === 270;
  const rawW = rotated ? interpretation.codedHeight : interpretation.codedWidth * sarRatio;
  const rawH = rotated ? interpretation.codedWidth * sarRatio : interpretation.codedHeight;
  const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);
  return { width: even(rawW), height: even(rawH) };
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

/**
 * Tier B lossless container remux: when a source video is in a non-MP4 container (e.g. MKV/TS/FLV/WebM)
 * carrying a WebCodecs-compatible stream, remux `-c:v copy` into a faststart MP4 in ~30ms.
 */
export async function maybeRemuxVideoSourceToMp4(input: {
  readonly sourcePath: string;
  readonly mediaType?: string;
  readonly streamIndex: number;
  readonly destinationPath: string;
  readonly cacheDir?: string;
  readonly onCacheWrite?: () => void;
  readonly ffmpegPath: string;
  readonly signal?: AbortSignal;
}): Promise<string | undefined> {
  if (!isRemuxableVideoContainer(input.sourcePath, input.mediaType)) return undefined;

  let finalPath = input.destinationPath;
  if (input.cacheDir !== undefined && input.cacheDir.trim().length > 0) {
    const version = await localVideoSourceVersion(input.sourcePath);
    if (version !== undefined) {
      const key = createHash("sha256").update(`remux-v2\u0000${version}\u0000${input.streamIndex}`).digest("hex").slice(0, 32);
      finalPath = join(input.cacheDir, `${key}.mp4`);
      const existing = await stat(finalPath).catch(() => undefined);
      if (existing !== undefined && existing.isFile() && existing.size > 0) {
        const now = new Date();
        void utimes(finalPath, now, now).catch(() => undefined);
        return finalPath;
      }
      const pending = inFlightTierAPreparations.get(finalPath);
      if (pending !== undefined) return (await pending)?.path;
    }
  }

  const runRemux = async (): Promise<TierAVideoPrepared | undefined> => {
    const targetDir = finalPath === input.destinationPath ? undefined : input.cacheDir!;
    if (targetDir !== undefined) await mkdir(targetDir, { recursive: true });
    const tempPath = targetDir === undefined
      ? finalPath
      : join(targetDir, `.${randomUUID()}.remux.tmp.mp4`);
    try {
      await execFileAsync(input.ffmpegPath, [
        "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
        "-i", input.sourcePath,
        "-map", `0:${input.streamIndex}`,
        "-c:v", "copy", "-an", "-sn", "-dn",
        "-avoid_negative_ts", "make_zero",
        "-movflags", "+faststart",
        tempPath,
      ], {
        timeout: 30_000,
        windowsHide: true,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      if (tempPath !== finalPath) {
        await rename(tempPath, finalPath);
        if (input.onCacheWrite !== undefined) input.onCacheWrite();
        else void enforceRemuxCacheQuota(targetDir!);
      }
      const info = await stat(finalPath).catch(() => undefined);
      if (info === undefined || !info.isFile() || info.size <= 0) {
        await unlink(finalPath).catch(() => undefined);
        return undefined;
      }
      return { path: finalPath, origin: "remux", presentationStart: exactTemporalZero() };
    } catch {
      await unlink(tempPath).catch(() => undefined);
      return undefined;
    }
  };

  if (finalPath !== input.destinationPath) {
    const task = runRemux().finally(() => {
      if (inFlightTierAPreparations.get(finalPath) === task) inFlightTierAPreparations.delete(finalPath);
    });
    inFlightTierAPreparations.set(finalPath, task);
    return (await task)?.path;
  }
  return (await runRemux())?.path;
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

  const probe = await probeVideoStreamInfo({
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
    const remuxed = await maybeRemuxVideoSourceToMp4({
      sourcePath: input.sourcePath,
      ...(input.mediaType === undefined ? {} : { mediaType: input.mediaType }),
      streamIndex: input.streamIndex,
      destinationPath: input.destinationPath,
      ...(input.cacheDir === undefined ? {} : { cacheDir: input.cacheDir }),
      ...(input.onCacheWrite === undefined ? {} : { onCacheWrite: input.onCacheWrite }),
      ffmpegPath: input.ffmpegPath,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    if (remuxed !== undefined) {
      return { path: remuxed, origin: "remux", presentationStart: exactTemporalZero() };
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
  const canonicalTimescale = probe.avgFrameRate === undefined
    ? undefined
    : computeCanonicalVideoTiming(probe.avgFrameRate).timescale;
  const timescaleArgs = canonicalTimescale === undefined
    ? []
    : ["-video_track_timescale", String(canonicalTimescale)];

  let finalPath = input.destinationPath;
  const useCacheDir = input.cacheDir !== undefined && input.cacheDir.trim().length > 0 && version !== undefined;
  if (useCacheDir) {
    const key = createHash("sha256").update(JSON.stringify([
      "tier-a-v3",
      route,
      version,
      input.streamIndex,
      interpretation ?? null,
      canonicalTimescale ?? null,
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
    const pending = inFlightTierAPreparations.get(finalPath);
    if (pending !== undefined) return await pending;
  }

  const runTranscode = async (): Promise<TierAVideoPrepared> => {
    const targetDir = useCacheDir ? input.cacheDir! : undefined;
    if (targetDir !== undefined) await mkdir(targetDir, { recursive: true });
    const tempPath = targetDir === undefined
      ? finalPath
      : join(targetDir, `.${randomUUID()}.tier-a.tmp.mp4`);

    const decoderInputArgs = interpretation === undefined
      ? []
      : localPictureDecoderInputArgs(interpretation.picture, probe.codec, input.streamIndex);

    const build10BitEncodeArgs = (encoder: "libvpx-vp9" | "libsvtav1"): string[] => {
      const codecArgs = encoder === "libvpx-vp9"
        ? [
            "-c:v", "libvpx-vp9", "-profile:v", "2", "-pix_fmt", "yuv420p10le",
            "-deadline", "realtime", "-cpu-used", "6", "-row-mt", "1", "-tile-columns", "2",
            "-lag-in-frames", "0", "-auto-alt-ref", "0",
            "-crf", "8", "-b:v", "0", "-g", "15",
          ]
        : [
            "-c:v", "libsvtav1", "-pix_fmt", "yuv420p10le",
            "-preset", "8", "-crf", "14", "-g", "15",
            "-svtav1-params", "enable-overlays=0:lookahead=0",
          ];
      const tagPrimaries = preservePlan?.tagPrimaries ?? "bt709";
      const tagTransfer = preservePlan?.tagTransfer ?? "bt709";
      const tagMatrix = preservePlan?.tagMatrix ?? "bt709";
      const tagRange = preservePlan?.tagRange ?? "tv";

      if (hasAlpha && interpretation !== undefined && extent !== undefined && preservePlan !== undefined) {
        const rotation = interpretation.rotationDegrees === 0 ? ""
          : interpretation.rotationDegrees === 90 ? "transpose=clock,"
            : interpretation.rotationDegrees === 180 ? "hflip,vflip,"
              : "transpose=cclock,";
        const inRange = interpretation.picture.colorRange === "full" ? "pc" : "tv";
        const inMatrix = interpretation.picture.colorMatrix === "rgb"
          ? undefined
          : (interpretation.picture.colorMatrix === "bt2020nc" ? "bt2020" : interpretation.picture.colorMatrix);
        const outScaleMatrix = preservePlan.outMatrix === "bt2020nc" ? "bt2020" : preservePlan.outMatrix;
        const colorScale = [
          `${extent.width}:${extent.height}`,
          "flags=lanczos",
          ...(inMatrix === undefined ? [] : [`in_color_matrix=${inMatrix}`]),
          `in_range=${inRange}`,
          `out_color_matrix=${outScaleMatrix}`,
          `out_range=${tagRange}`,
        ].join(":");
        const filterComplex = [
          `[0:${input.streamIndex}]${rotation}split[c][a]`,
          `[c]scale=${colorScale},format=yuv420p10le[top]`,
          `[a]alphaextract,scale=${extent.width}:${extent.height}:flags=lanczos:in_range=pc:out_color_matrix=${outScaleMatrix}:out_range=${tagRange},format=yuv420p10le[bot]`,
          `[top][bot]vstack=inputs=2,setparams=color_primaries=${tagPrimaries}:color_trc=${tagTransfer}:colorspace=${tagMatrix}:range=${tagRange},setsar=1[out]`,
        ].join(";");
        return [
          "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
          ...decoderInputArgs,
          "-noautorotate",
          "-i", input.sourcePath,
          "-filter_complex", filterComplex,
          "-map", "[out]",
          "-fps_mode", "passthrough",
          ...codecArgs,
          ...timescaleArgs,
          "-colorspace", tagMatrix, "-color_primaries", tagPrimaries, "-color_trc", tagTransfer, "-color_range", tagRange,
          "-an", "-sn", "-dn", "-map_metadata", "-1",
          "-movflags", "+faststart",
          tempPath,
        ];
      }

      const vf = preservePlan !== undefined
        ? preservePlan.filters.join(",")
        : "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p10le,setsar=1";
      return [
        "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
        ...decoderInputArgs,
        "-noautorotate",
        "-i", input.sourcePath,
        "-map", `0:${input.streamIndex}`,
        "-vf", vf,
        "-fps_mode", "passthrough",
        ...codecArgs,
        ...timescaleArgs,
        "-colorspace", tagMatrix, "-color_primaries", tagPrimaries, "-color_trc", tagTransfer, "-color_range", tagRange,
        "-an", "-sn", "-dn", "-map_metadata", "-1",
        "-movflags", "+faststart",
        tempPath,
      ];
    };

    const build8BitEncodeArgs = (): string[] => {
      if (hasAlpha && interpretation !== undefined && extent !== undefined) {
        const rotation = interpretation.rotationDegrees === 0 ? ""
          : interpretation.rotationDegrees === 90 ? "transpose=clock,"
            : interpretation.rotationDegrees === 180 ? "hflip,vflip,"
              : "transpose=cclock,";
        const decodeChain = rotation + localPictureDecodeFilters(
          interpretation.picture,
          extent,
          "rgba",
          { alphaOutput: "preserve" },
        ).join(",");
        const filterComplex = [
          `[0:${input.streamIndex}]${decodeChain},split[c][a]`,
          `[c]format=rgb24,scale=in_range=pc:out_color_matrix=bt709:out_range=tv,format=yuv420p[top]`,
          `[a]alphaextract,scale=in_range=pc:out_color_matrix=bt709:out_range=tv,format=yuv420p[bot]`,
          `[top][bot]vstack=inputs=2,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,setsar=1[out]`,
        ].join(";");
        return [
          "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
          ...decoderInputArgs,
          "-noautorotate",
          "-i", input.sourcePath,
          "-filter_complex", filterComplex,
          "-map", "[out]",
          "-fps_mode", "passthrough",
          "-c:v", "libx264", "-preset", "veryfast", "-crf", "10",
          "-g", "15", "-bf", "0", "-pix_fmt", "yuv420p",
          ...timescaleArgs,
          "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
          "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off",
          "-an", "-sn", "-dn", "-map_metadata", "-1",
          "-movflags", "+faststart",
          tempPath,
        ];
      }

      const vf = interpretation !== undefined && extent !== undefined
        ? localPictureProxyFilters(interpretation.picture, extent, interpretation.rotationDegrees).join(",")
        : "scale=trunc(iw/2)*2:trunc(ih/2)*2:out_color_matrix=bt709:out_range=tv,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,setsar=1";
      return [
        "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
        ...decoderInputArgs,
        "-noautorotate",
        "-i", input.sourcePath,
        "-map", `0:${input.streamIndex}`,
        "-vf", vf,
        "-fps_mode", "passthrough",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "14",
        "-g", "15", "-bf", "0", "-pix_fmt", "yuv420p",
        ...timescaleArgs,
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
        "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off",
        "-an", "-sn", "-dn", "-map_metadata", "-1",
        "-movflags", "+faststart",
        tempPath,
      ];
    };

    const runFfmpeg = async (argv: readonly string[]): Promise<void> => {
      await execFileAsync(input.ffmpegPath, [...argv], {
        timeout: 10 * 60_000,
        windowsHide: true,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
    };

    try {
      if (preserve10Bit) {
        try {
          await runFfmpeg(build10BitEncodeArgs("libvpx-vp9"));
        } catch (primaryErr) {
          if (input.signal?.aborted) throw primaryErr;
          await unlink(tempPath).catch(() => undefined);
          await runFfmpeg(build10BitEncodeArgs("libsvtav1"));
        }
      } else {
        try {
          await runFfmpeg(build8BitEncodeArgs());
        } catch (primaryErr) {
          if (input.signal?.aborted) throw primaryErr;
          // Fallback when host FFmpeg lacks libx264 (e.g. hardware-only build).
          await unlink(tempPath).catch(() => undefined);
          const probed = await probeLocalVideoEncoder(input.ffmpegPath);
          if (probed.encoder === "libx264") throw primaryErr;
          const w = extent?.width ?? 1280;
          const h = (extent?.height ?? 720) * (hasAlpha ? 2 : 1);
          const built = buildLocalH264EncoderArgs({
            encoder: probed.encoder,
            quality: "high",
            width: w,
            height: h,
            fps: probe.avgFrameRate === undefined ? 30 : probe.avgFrameRate.numerator / probe.avgFrameRate.denominator,
            ...(probe.avgFrameRate === undefined ? {} : { frameRate: probe.avgFrameRate }),
            gopFrames: 15,
            ...(hasAlpha ? {} : {
              vfPrefix: interpretation !== undefined && extent !== undefined
                ? localPictureProxyFilters(interpretation.picture, extent, interpretation.rotationDegrees).join(",")
                : "scale=trunc(iw/2)*2:trunc(ih/2)*2:out_color_matrix=bt709:out_range=tv,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,setsar=1",
            }),
          });
          if (hasAlpha) throw primaryErr;
          await runFfmpeg([
            "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
            ...built.inputArgs,
            ...decoderInputArgs,
            "-noautorotate",
            "-i", input.sourcePath,
            "-map", `0:${input.streamIndex}`,
            "-fps_mode", "passthrough",
            ...built.outputArgs,
            "-an", "-sn", "-dn", "-map_metadata", "-1",
            tempPath,
          ]);
        }
      }
      if (tempPath !== finalPath) {
        await rename(tempPath, finalPath);
        if (input.onCacheWrite !== undefined) input.onCacheWrite();
        else void enforceRemuxCacheQuota(targetDir!);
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
    const task = runTranscode().finally(() => {
      if (inFlightTierAPreparations.get(finalPath) === task) inFlightTierAPreparations.delete(finalPath);
    });
    inFlightTierAPreparations.set(finalPath, task);
    return await task;
  }
  return await runTranscode();
}

/** Resolve one cached Tier A MP4 (lossless remux or normalized transcode) for ProjectAssetService renditions. */
export async function remuxVideoResourceToMp4(input: {
  readonly source: MediaResource;
  readonly streamIndex: number;
  readonly interpretation?: VideoPictureInterpretation;
  readonly cacheDir: string;
  readonly onCacheWrite?: () => void;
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
