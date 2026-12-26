import { evenDimension } from "@hypit/media";
import type { NlePictureExtent } from "../index.js";

/** Audio is queued ahead of the playhead in bounded intervals on the edit grid. */
export const programmeAudioFrames = (fps: number): number => Math.max(1, Math.floor(4 * fps));
export const programmeAudioSampleRate = 48_000;

/** Product preview policy: 15-second continuous windows avoid frequent boundary resets while keeping compilation bounded. */
export const programmePictureFrames = (fps: number): number => Math.max(1, Math.ceil(15 * fps));
export const programmePictureWindowLimit = 8;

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

/**
 * Single-owner resolution policy for background prerendering & segment caching (Option A):
 * explicit `full`/`half`/`quarter` drives prerender resolution directly; `auto` anchors
 * prerendering to `full` so multi-tab sessions never race over shared project cache state
 * and transient playback downsteps never cancel full-resolution prerendering.
 */
export function resolvePrerenderTier(preference: NleStudioPreviewPreference): NleStudioPreviewTier {
  return preference === "half" || preference === "quarter" ? preference : "full";
}

/**
 * Ordered list of prerender tiers whose cached segments satisfy `targetTier`
 * (highest resolution first: `full > half > quarter`). A higher-resolution cached
 * segment always satisfies a lower-resolution preview without redundant re-rendering.
 */
export function satisfyingPrerenderTiers(targetTier: NleStudioPreviewTier): readonly NleStudioPreviewTier[] {
  const index = nleStudioPreviewTiers.indexOf(targetTier);
  return index < 0 ? ["full"] : nleStudioPreviewTiers.slice(0, index + 1);
}

/**
 * Single-owner even-pixel canvas scaling shared by preview rendering, segment planning,
 * and foreground capture so output dimensions are pixel-identical across all paths.
 */
export function previewCanvasDimensions(
  source: { readonly width: number; readonly height: number },
  tier: NleStudioPreviewTier = "full",
): { readonly width: number; readonly height: number } {
  const maxWidth = evenDimension(source.width, { rounding: "floor" });
  const maxHeight = evenDimension(source.height, { rounding: "floor" });
  const boundedScale = Math.min(1, Math.max(0, nleStudioPreviewTierScale[tier]));
  return {
    width: Math.min(maxWidth, evenDimension(source.width * boundedScale, { rounding: "floor" })),
    height: Math.min(maxHeight, evenDimension(source.height * boundedScale, { rounding: "floor" })),
  };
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
