import type { PictureInterpretation } from "@hypit/media";

/** Prepare the accepted Picture as RGB(A) for browser compositing. */
export function localPictureDecodeFilters(
  picture: PictureInterpretation,
  size?: { readonly width: number; readonly height: number },
  outputFormat?: "rgb24" | "rgba",
): readonly string[] {
  const options = size === undefined ? [] : [`w=${size.width}`, `h=${size.height}`, "flags=lanczos"];
  if (picture.colorMatrix !== "rgb") options.push(`in_color_matrix=${picture.colorMatrix}`);
  options.push(`in_range=${picture.colorRange === "full" ? "pc" : "tv"}`, "out_range=pc");
  const format = outputFormat ?? (picture.alphaMode === "straight" ? "rgba" : "rgb24");
  return [`scale=${options.join(":")}`, `format=${format}`];
}

/** VP8 and VP9 WebM carry alpha separately from the color bitstream. */
export function localPictureDecoderInputArgs(picture: PictureInterpretation, codec: string | undefined, stream: number): readonly string[] {
  if (picture.alphaMode !== "straight") return [];
  if (codec === "vp8") return [`-codec:${stream}`, "libvpx"];
  if (codec === "vp9") return [`-codec:${stream}`, "libvpx-vp9"];
  return [];
}
