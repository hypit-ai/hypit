import type { NlePictureExtent } from "@hypit/nle";

/** Audio is queued ahead of the playhead in bounded intervals on the edit grid. */
export const programmeAudioFrames = (fps: number): number => Math.max(1, Math.floor(4 * fps));
export const programmeAudioSampleRate = 48_000;

/** Product preview policy, independent of Component inputs and logical programme duration. */
export const programmePictureFrames = (fps: number): number => Math.max(1, Math.ceil(2 * fps));
export const programmePictureWindowLimit = 4;

export type ProgrammePictureSample = readonly [item: string, extent: NlePictureExtent];
