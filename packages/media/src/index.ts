export * from "./types.js";
export * from "./media-types.js";
export * from "./picture.js";
export * from "./color-transform.js";
export * from "./validation.js";
export * from "./selection.js";
export * from "./interpretation.js";
export * from "./proxy.js";
export * from "./rendition.js";
export { selectMediaSourceWindow, type MediaSourceWindow } from "./source-window.js";

import { verifyMediaInspection, verifyMediaInterpretation } from "./validation.js";
import type { MediaInspection, MediaInterpretation } from "./types.js";

export function sealMediaInspection(value: MediaInspection): MediaInspection {
  verifyMediaInspection(value);
  return structuredClone(value);
}

export function sealMediaInterpretation(value: MediaInterpretation): MediaInterpretation {
  verifyMediaInterpretation(value);
  return structuredClone(value);
}
export {
  filmstripSamplesPerBlock, isPicturePreviewRate, isWaveformPreviewResolution, mediaPreviewSampleRate, picturePreviewRates, waveformPeaksPerBlock, waveformPreviewResolution,
  type MediaAudioPeaks, type MediaSourcePreviewBlock, type MediaSourcePreviewRequest, type MediaStoryboardAtlas, type MediaViewRequest, type PicturePreviewRate,
} from "./views.js";
export {
  decodePreviewBlocks, encodePreviewBlocks,
  type PreviewWireBlock,
} from "./preview-wire.js";
