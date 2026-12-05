import type { NlePictureExtent } from "../index.js";

/** Audio is queued ahead of the playhead in bounded intervals on the edit grid. */
export const programmeAudioFrames = (fps: number): number => Math.max(1, Math.floor(4 * fps));
export const programmeAudioSampleRate = 48_000;

/** Product preview policy: 15-second continuous windows avoid frequent boundary resets while keeping compilation bounded. */
export const programmePictureFrames = (fps: number): number => Math.max(1, Math.ceil(15 * fps));
export const programmePictureWindowLimit = 8;

export type ProgrammeCacheCoverage = {
  readonly exact: readonly (readonly [number, number])[];
  readonly approx: readonly (readonly [number, number])[];
  readonly bytes: number;
  readonly count: number;
};

/** Monitor output tier. It is a Studio preference, never a Project fact, and delivery always uses the full resolution. */
export type NleStudioPreviewTier = "full" | "half" | "quarter";
export const nleStudioPreviewTiers: readonly NleStudioPreviewTier[] = ["full", "half", "quarter"];
export const nleStudioPreviewTierScale: Readonly<Record<NleStudioPreviewTier, number>> = {
  full: 1,
  half: 0.5,
  quarter: 0.25,
};

export function isNleStudioPreviewTier(value: unknown): value is NleStudioPreviewTier {
  return value === "full" || value === "half" || value === "quarter";
}

/** What the browser remembers about monitor quality. Automatic measurement never leaves the browser. */
export type NleStudioPreviewPreference = "auto" | NleStudioPreviewTier;
export const nleStudioPreviewPreferences: readonly NleStudioPreviewPreference[] = ["auto", ...nleStudioPreviewTiers];

export function isNleStudioPreviewPreference(value: unknown): value is NleStudioPreviewPreference {
  return value === "auto" || isNleStudioPreviewTier(value);
}

/** A concrete tier is the effective value until automatic measurement starts. */
export function previewTierFor(preference: NleStudioPreviewPreference): NleStudioPreviewTier {
  return preference === "auto" ? "half" : preference;
}

export function previewTierBelow(tier: NleStudioPreviewTier): NleStudioPreviewTier | undefined {
  const index = nleStudioPreviewTiers.indexOf(tier);
  return index < nleStudioPreviewTiers.length - 1 ? nleStudioPreviewTiers[index + 1] : undefined;
}

export function previewTierAbove(tier: NleStudioPreviewTier): NleStudioPreviewTier | undefined {
  const index = nleStudioPreviewTiers.indexOf(tier);
  return index > 0 ? nleStudioPreviewTiers[index - 1] : undefined;
}

export type ProgrammePictureSample = readonly [item: string, extent: NlePictureExtent];
