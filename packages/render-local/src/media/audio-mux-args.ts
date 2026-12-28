import type { videoDeliveryFormatSpec } from "@hypit/picture-program/video";

/**
 * Single FFmpeg audio-mux argument builder driven strictly by `VideoDeliveryFormatSpec`
 * (`supportsAudio`, `audioCodec`, `audioBitrateKbps`). Shared by `muxLocalVideo`,
 * `concatMediaSegmentsLosslessly`, and WebCodecs chunk muxing without circular imports.
 */
export function buildFfmpegAudioMuxArgs(
  spec: ReturnType<typeof videoDeliveryFormatSpec>,
  audioPath: string | undefined,
): { readonly inputArgs: readonly string[]; readonly outputArgs: readonly string[] } {
  if (audioPath === undefined || !spec.supportsAudio) {
    return { inputArgs: [], outputArgs: ["-an"] };
  }
  const codec = spec.audioCodec ?? "aac";
  const bitrateArgs = spec.audioBitrateKbps === undefined ? [] : ["-b:a", `${spec.audioBitrateKbps}k`];
  return {
    inputArgs: ["-i", audioPath],
    outputArgs: ["-map", "1:a:0", "-c:a", codec, ...bitrateArgs],
  };
}
