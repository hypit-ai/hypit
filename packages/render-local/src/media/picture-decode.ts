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
  const filters: string[] = [];
  if (rotationDegrees === 90) filters.push("transpose=clock");
  else if (rotationDegrees === 180) filters.push("hflip", "vflip");
  else if (rotationDegrees === 270) filters.push("transpose=cclock");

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
      `scale=${extent.width}:${extent.height}:flags=lanczos:in_range=pc:out_color_matrix=bt709:out_range=tv`,
      "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv",
      "setsar=1",
    );
    return filters;
  }

  const scaleArgs = [
    `${extent.width}:${extent.height}`,
    "flags=lanczos",
    ...(matrix === undefined ? [] : [`in_color_matrix=${matrix}`]),
    `in_range=${inRange}`,
    "out_color_matrix=bt709",
    "out_range=tv",
  ].join(":");
  filters.push(
    `scale=${scaleArgs}`,
    "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv",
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
  readonly tagPrimaries: string;
  readonly tagTransfer: string;
  readonly tagMatrix: string;
  readonly tagRange: "tv" | "pc";
} {
  const filters: string[] = [];
  if (rotationDegrees === 90) filters.push("transpose=clock");
  else if (rotationDegrees === 180) filters.push("hflip", "vflip");
  else if (rotationDegrees === 270) filters.push("transpose=cclock");

  const isRgb = picture.colorMatrix === "rgb";
  const outMatrix: "bt601" | "bt709" | "bt2020nc" = isRgb
    ? (picture.colorPrimaries === "bt2020" ? "bt2020nc" : "bt709")
    : picture.colorMatrix;
  const outRange: "limited" | "full" = isRgb ? "limited" : picture.colorRange;
  const inRange = picture.colorRange === "full" ? "pc" : "tv";
  const tagRange: "tv" | "pc" = outRange === "full" ? "pc" : "tv";
  const scaleOutMatrix = ffmpegScaleMatrix(outMatrix) ?? "bt709";
  const scaleInMatrix = ffmpegScaleMatrix(picture.colorMatrix);

  const scaleArgs = [
    `${extent.width}:${extent.height}`,
    "flags=lanczos",
    ...(scaleInMatrix === undefined ? [] : [`in_color_matrix=${scaleInMatrix}`]),
    `in_range=${inRange}`,
    `out_color_matrix=${scaleOutMatrix}`,
    `out_range=${tagRange}`,
  ].join(":");

  const tagPrimaries = picture.colorPrimaries === "bt2020"
    ? "bt2020"
    : picture.colorPrimaries === "smpte432"
      ? "smpte432"
      : "bt709";
  const tagTransfer = picture.colorTransfer === "smpte2084"
    ? "smpte2084"
    : picture.colorTransfer === "arib-std-b67"
      ? "arib-std-b67"
      : picture.colorTransfer === "srgb"
        ? "iec61966-2-1"
        : "bt709";
  const tagMatrix = outMatrix === "bt2020nc"
    ? "bt2020nc"
    : outMatrix === "bt601"
      ? "smpte170m"
      : "bt709";

  filters.push(
    `scale=${scaleArgs}`,
    "format=yuv420p10le",
    `setparams=color_primaries=${tagPrimaries}:color_trc=${tagTransfer}:colorspace=${tagMatrix}:range=${tagRange}`,
    "setsar=1",
  );
  return { filters, outMatrix, outRange, tagPrimaries, tagTransfer, tagMatrix, tagRange };
}

/** VP8 and VP9 WebM carry alpha separately from the color bitstream. */
export function localPictureDecoderInputArgs(picture: PictureInterpretation, codec: string | undefined, stream: number): readonly string[] {
  if (picture.alphaMode === "opaque") return [];
  if (codec === "vp8") return [`-codec:${stream}`, "libvpx"];
  if (codec === "vp9") return [`-codec:${stream}`, "libvpx-vp9"];
  return [];
}
