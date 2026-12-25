import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  generateColorSpaceTransformCube,
  pictureColorTransformKey,
  pictureNeedsColorSpaceTransform,
  type PictureColorMatrix,
  type PictureColorPrimaries,
  type PictureColorTransfer,
  type PictureInterpretation,
} from "@hypit/media";

const cstCubeCache = new Map<string, string>();

export type FfmpegColorimetryInput = {
  readonly primaries?: PictureColorPrimaries;
  readonly transfer?: PictureColorTransfer;
  readonly matrix?: PictureColorMatrix;
  readonly range?: "limited" | "full";
};

export type FfmpegColorimetrySpec = {
  readonly scaleMatrix: "bt601" | "bt709" | "bt2020";
  readonly tagPrimaries: "bt709" | "smpte432" | "bt2020";
  readonly tagTransfer: "bt709" | "iec61966-2-1" | "smpte2084" | "arib-std-b67";
  readonly tagMatrix: "bt709" | "smpte170m" | "bt2020nc";
  readonly tagRange: "tv" | "pc";
  readonly vuiCodes: {
    readonly primaries: number;
    readonly transfer: number;
    readonly matrix: number;
    readonly fullRange: 0 | 1;
  };
  readonly setparamsFilter: string;
  readonly rgbToYuvFilter: string;
  readonly ffmpegColorArgs: readonly string[];
  readonly x264ColorParams: string;
  readonly x265ColorParams: string;
  readonly h264MetadataBsf: string;
};

/**
 * Single authoritative FFmpeg colorimetry filter/tag/VUI builder shared across Stage 4 encoders,
 * WebCodecs Annex-B remuxers, Tier A transcoders, and proxy generators.
 * Defaults to BT.709 limited-range SDR when unspecified; parameterizes HDR/P3/sRGB/full-range cleanly.
 */
export function buildFfmpegColorimetrySpec(input: FfmpegColorimetryInput = {}): FfmpegColorimetrySpec {
  const primaries = input.primaries ?? "bt709";
  const transfer = input.transfer ?? "bt709";
  const matrix = input.matrix ?? (primaries === "bt2020" ? "bt2020nc" : "bt709");
  const range = input.range ?? "limited";

  const tagPrimaries: FfmpegColorimetrySpec["tagPrimaries"] = primaries === "bt2020"
    ? "bt2020"
    : primaries === "smpte432"
      ? "smpte432"
      : "bt709";
  const primariesCode = tagPrimaries === "bt2020" ? 9 : tagPrimaries === "smpte432" ? 12 : 1;

  const tagTransfer: FfmpegColorimetrySpec["tagTransfer"] = transfer === "smpte2084"
    ? "smpte2084"
    : transfer === "arib-std-b67"
      ? "arib-std-b67"
      : transfer === "srgb"
        ? "iec61966-2-1"
        : "bt709";
  const transferCode = tagTransfer === "smpte2084"
    ? 16
    : tagTransfer === "arib-std-b67"
      ? 18
      : tagTransfer === "iec61966-2-1"
        ? 13
        : 1;

  const scaleMatrix: FfmpegColorimetrySpec["scaleMatrix"] = matrix === "bt2020nc"
    ? "bt2020"
    : matrix === "bt601"
      ? "bt601"
      : "bt709";
  const tagMatrix: FfmpegColorimetrySpec["tagMatrix"] = matrix === "bt2020nc"
    ? "bt2020nc"
    : matrix === "bt601"
      ? "smpte170m"
      : "bt709";
  const matrixCode = tagMatrix === "bt2020nc" ? 9 : tagMatrix === "smpte170m" ? 6 : 1;

  const tagRange: "tv" | "pc" = range === "full" ? "pc" : "tv";
  const fullRange: 0 | 1 = range === "full" ? 1 : 0;

  const setparamsFilter = `setparams=color_primaries=${tagPrimaries}:color_trc=${tagTransfer}:colorspace=${tagMatrix}:range=${tagRange}`;
  const rgbToYuvFilter = `scale=in_range=pc:out_range=${tagRange}:out_color_matrix=${scaleMatrix},${setparamsFilter}`;
  const ffmpegColorArgs = [
    "-colorspace", tagMatrix,
    "-color_primaries", tagPrimaries,
    "-color_trc", tagTransfer,
    "-color_range", tagRange,
  ] as const;

  const x264ColorPrim = tagPrimaries === "bt2020" ? "bt2020" : tagPrimaries === "smpte432" ? "smpte432" : "bt709";
  const x264Transfer = tagTransfer === "iec61966-2-1" ? "iec61966-2-1" : tagTransfer;
  const x264ColorParams = `colorprim=${x264ColorPrim}:transfer=${x264Transfer}:colormatrix=${tagMatrix}:fullrange=${fullRange === 1 ? "on" : "off"}`;
  const x265ColorParams = `colorprim=${x264ColorPrim}:transfer=${x264Transfer}:colormatrix=${tagMatrix}:range=${range === "full" ? "full" : "limited"}`;
  const h264MetadataBsf = `h264_metadata=colour_primaries=${primariesCode}:transfer_characteristics=${transferCode}:matrix_coefficients=${matrixCode}:video_full_range_flag=${fullRange}`;

  return {
    scaleMatrix,
    tagPrimaries,
    tagTransfer,
    tagMatrix,
    tagRange,
    vuiCodes: { primaries: primariesCode, transfer: transferCode, matrix: matrixCode, fullRange },
    setparamsFilter,
    rgbToYuvFilter,
    ffmpegColorArgs,
    x264ColorParams,
    x265ColorParams,
    h264MetadataBsf,
  };
}

/** Single authoritative FFmpeg display-rotation filter sequence (`0 | 90 | 180 | 270` degrees). */
export function localPictureRotationFilters(rotationDegrees: 0 | 90 | 180 | 270): readonly string[] {
  if (rotationDegrees === 90) return ["transpose=clock"];
  if (rotationDegrees === 180) return ["hflip", "vflip"];
  if (rotationDegrees === 270) return ["transpose=cclock"];
  return [];
}

function ffmpegScaleMatrix(matrix: PictureColorMatrix): string | undefined {
  if (matrix === "rgb") return undefined;
  if (matrix === "bt2020nc") return "bt2020";
  return matrix;
}

function escapeFfmpegFilterPath(filePath: string): string {
  return filePath
    .replaceAll("\\", "\\\\")
    .replaceAll(":", "\\:")
    .replaceAll("'", "\\'")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]")
    .replaceAll(",", "\\,")
    .replaceAll(";", "\\;");
}

/** Lazily materialize and cache a deterministic 33x33x33 `.cube` file matching `@hypit/media` CST math identically. */
export function ensureLocalCstCubeFile(
  primaries: PictureColorPrimaries,
  transfer: PictureColorTransfer,
): string {
  const key = pictureColorTransformKey(primaries, transfer);
  const cached = cstCubeCache.get(key);
  if (cached !== undefined && existsSync(cached)) return cached;
  const dir = join(tmpdir(), "hypit-cst-luts");
  mkdirSync(dir, { recursive: true });
  const destination = join(dir, `${key}.cube`);
  if (!existsSync(destination)) {
    const temp = join(dir, `.${key}.${process.pid}.${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, generateColorSpaceTransformCube(primaries, transfer, 33), "utf8");
      renameSync(temp, destination);
    } catch (error) {
      rmSync(temp, { force: true });
      if (!existsSync(destination)) throw error;
    }
  }
  cstCubeCache.set(key, destination);
  return destination;
}

export type LocalPictureDecodeOptions = {
  /** `"preserve"` keeps premultiplied alpha bytes intact for direct WebGPU upload; `"straight"` unpremultiplies (e.g. for PNG output). */
  readonly alphaOutput?: "preserve" | "straight";
};

/** Prepare the accepted Picture as SDR BT.709 RGB(A) for browser compositing or still-frame output. */
export function localPictureDecodeFilters(
  picture: PictureInterpretation,
  size?: { readonly width: number; readonly height: number },
  outputFormat?: "rgb24" | "rgba",
  options?: LocalPictureDecodeOptions,
): readonly string[] {
  const hasAlpha = picture.alphaMode !== "opaque";
  const format = outputFormat ?? (hasAlpha ? "rgba" : "rgb24");
  const matrix = ffmpegScaleMatrix(picture.colorMatrix);
  const inRange = picture.colorRange === "full" ? "pc" : "tv";
  const needsCst = pictureNeedsColorSpaceTransform(picture);
  const wantStraight = options?.alphaOutput === "straight";

  if (!needsCst) {
    const scaleOptions = size === undefined ? [] : [`w=${size.width}`, `h=${size.height}`, "flags=lanczos"];
    if (matrix !== undefined) scaleOptions.push(`in_color_matrix=${matrix}`);
    scaleOptions.push(`in_range=${inRange}`, "out_range=pc");
    const filters = [`scale=${scaleOptions.join(":")}`];
    if (picture.alphaMode === "premultiplied" && wantStraight) {
      filters.push("format=gbrap16le", "setparams=alpha_mode=premultiplied", "unpremultiply=inplace=1");
    }
    filters.push(`format=${format}`);
    return filters;
  }

  const cubePath = escapeFfmpegFilterPath(ensureLocalCstCubeFile(picture.colorPrimaries, picture.colorTransfer));
  const decodeScale = [
    ...(matrix === undefined ? [] : [`in_color_matrix=${matrix}`]),
    `in_range=${inRange}`,
    "out_range=pc",
  ].join(":");
  const filters: string[] = [`scale=${decodeScale}`];
  if (picture.alphaMode === "premultiplied") {
    filters.push("format=gbrap16le", "setparams=alpha_mode=premultiplied", "unpremultiply=inplace=1", "format=rgba64le");
  } else {
    filters.push(hasAlpha ? "format=rgba64le" : "format=rgb48le");
  }
  filters.push(`lut3d=file='${cubePath}':interp=tetrahedral`);
  if (picture.alphaMode === "premultiplied" && !wantStraight) {
    filters.push("format=gbrap16le", "premultiply=inplace=1");
  }
  if (size !== undefined) {
    filters.push(`scale=w=${size.width}:h=${size.height}:flags=lanczos`);
  }
  filters.push(
    `format=${format}`,
    "setparams=color_primaries=bt709:color_trc=iec61966-2-1:colorspace=gbr:range=pc",
  );
  return filters;
}

/** Build deterministic FFmpeg filter chain converting any opaque moving source into a normalized SDR BT.709 proxy. */
export function localPictureProxyFilters(
  picture: PictureInterpretation,
  extent: { readonly width: number; readonly height: number },
  rotationDegrees: 0 | 90 | 180 | 270,
): readonly string[] {
  const filters: string[] = [...localPictureRotationFilters(rotationDegrees)];
  const sdr = buildFfmpegColorimetrySpec();

  const matrix = ffmpegScaleMatrix(picture.colorMatrix);
  const inRange = picture.colorRange === "full" ? "pc" : "tv";
  if (pictureNeedsColorSpaceTransform(picture)) {
    const cubePath = escapeFfmpegFilterPath(ensureLocalCstCubeFile(picture.colorPrimaries, picture.colorTransfer));
    const decodeScale = [
      ...(matrix === undefined ? [] : [`in_color_matrix=${matrix}`]),
      `in_range=${inRange}`,
      "out_range=pc",
    ].join(":");
    filters.push(
      `scale=${decodeScale}`,
      "format=rgb48le",
      `lut3d=file='${cubePath}':interp=tetrahedral`,
      `scale=${extent.width}:${extent.height}:flags=lanczos:in_range=pc:out_color_matrix=${sdr.scaleMatrix}:out_range=${sdr.tagRange}`,
      sdr.setparamsFilter,
      "setsar=1",
    );
    return filters;
  }

  const scaleArgs = [
    `${extent.width}:${extent.height}`,
    "flags=lanczos",
    ...(matrix === undefined ? [] : [`in_color_matrix=${matrix}`]),
    `in_range=${inRange}`,
    `out_color_matrix=${sdr.scaleMatrix}`,
    `out_range=${sdr.tagRange}`,
  ].join(":");
  filters.push(
    `scale=${scaleArgs}`,
    sdr.setparamsFilter,
    "setsar=1",
  );
  return filters;
}

/**
 * Build deterministic FFmpeg filter chain converting a high-bit-depth / HDR / Log moving source
 * into a 10-bit 4:2:0 (`yuv420p10le`) Tier A mezzanine WITHOUT destructive SDR `.cube` LUT baking.
 */
export function localPicturePreserve10BitFilters(
  picture: PictureInterpretation,
  extent: { readonly width: number; readonly height: number },
  rotationDegrees: 0 | 90 | 180 | 270,
): {
  readonly filters: readonly string[];
  readonly outMatrix: "bt601" | "bt709" | "bt2020nc";
  readonly outRange: "limited" | "full";
  readonly colorimetry: FfmpegColorimetrySpec;
} {
  const filters: string[] = [...localPictureRotationFilters(rotationDegrees)];

  const isRgb = picture.colorMatrix === "rgb";
  const outMatrix: "bt601" | "bt709" | "bt2020nc" = isRgb
    ? (picture.colorPrimaries === "bt2020" ? "bt2020nc" : "bt709")
    : picture.colorMatrix;
  const outRange: "limited" | "full" = isRgb ? "limited" : picture.colorRange;
  const inRange = picture.colorRange === "full" ? "pc" : "tv";
  const colorimetry = buildFfmpegColorimetrySpec({
    primaries: picture.colorPrimaries,
    transfer: picture.colorTransfer,
    matrix: outMatrix,
    range: outRange,
  });
  const scaleInMatrix = ffmpegScaleMatrix(picture.colorMatrix);

  const scaleArgs = [
    `${extent.width}:${extent.height}`,
    "flags=lanczos",
    ...(scaleInMatrix === undefined ? [] : [`in_color_matrix=${scaleInMatrix}`]),
    `in_range=${inRange}`,
    `out_color_matrix=${colorimetry.scaleMatrix}`,
    `out_range=${colorimetry.tagRange}`,
  ].join(":");

  filters.push(
    `scale=${scaleArgs}`,
    "format=yuv420p10le",
    colorimetry.setparamsFilter,
    "setsar=1",
  );
  return { filters, outMatrix, outRange, colorimetry };
}

/** VP8 and VP9 WebM carry alpha separately from the color bitstream. */
export function localPictureDecoderInputArgs(picture: PictureInterpretation, codec: string | undefined, stream: number): readonly string[] {
  if (picture.alphaMode === "opaque") return [];
  if (codec === "vp8") return [`-codec:${stream}`, "libvpx"];
  if (codec === "vp9") return [`-codec:${stream}`, "libvpx-vp9"];
  return [];
}
