import type { VideoDepthEncodingMetadata } from "@hypit/execution/model";

/**
 * Compatibility fallback for legacy HypiHub catalogue entries whose upstream cards are split
 * per mode or do not yet declare `uploads.person_reference` / `depth_encoding` on the card itself.
 *
 * All future HypiHub models follow 1:1 `capability.id === card.id` and require zero entries here.
 */
export const legacySplitModeCards: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "fishaudio/s2.1": {
    voice: "fishaudio/s2.1-pro-free",
    design: "fishaudio/voice-design-1",
    clone: "fishaudio/voice-clone",
  },
  "noiz/noiz-speech": {
    voice: "noiz/noiz-tts",
    design: "noiz/noiz-voice-design",
    clone: "noiz/noiz-voice-clone",
  },
  "noiz/noiz-yue2": {
    text: "noiz/noiz-yue2-music",
    cover: "noiz/noiz-yue2-cover",
  },
  "openai/gpt-image-2.5-flare": {
    text: "openai/gpt-image-2.5-flare-text-to-image",
    edit: "openai/gpt-image-2.5-flare-image-to-image",
  },
  "openai/gpt-image-2.5-sunburst": {
    text: "openai/gpt-image-2.5-sunburst-text-to-image",
    edit: "openai/gpt-image-2.5-sunburst-image-to-image",
  },
  "xiaomi/mimo-v2.5-tts": {
    design: "xiaomi/mimo-v2.5-tts-voicedesign",
    clone: "xiaomi/mimo-v2.5-tts-voiceclone",
  },
};

export const legacyPersonReferenceModels: ReadonlySet<string> = new Set([
  "bytedance/seedance-2",
  "bytedance/seedance-2-fast",
  "bytedance/seedance-2-mini",
  "bytedance/seedance-2.5",
  "bytedance/seedance-2.5-flash",
]);

/** Empirically verified depth-video encodings for upstream cards that omit `depth_encoding` metadata. */
export const legacyDepthEncodings: Readonly<Record<string, VideoDepthEncodingMetadata>> = {
  "lucataco/depth-anything-video": {
    pixelEncoding: "colormap",
    colormap: "inferno",
    metric: "inverse-depth",
    normalization: "per-clip",
  },
};
