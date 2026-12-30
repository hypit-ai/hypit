import { isValidLocaleTag, type LocalizedText } from "@hypit/project";
import type { PackCategory } from "./packs.js";

/*
 * Shared Pack inspection, Offering, Asset, and external storefront listing types.
 * A Pack carries only `pack.json` inside its archive; storefront cover, demo videos,
 * and platform shelf metadata (category, tags) live outside the Pack in `listing`.
 */

export const maxPackTags = 5 as const;
/** A tag ID. Its names in each language are kept by the community. */
export const packTagPattern = /^[a-z0-9][a-z0-9-]{0,28}[a-z0-9]$/u;

export const packOfferingKinds = ["component", "process", "transition"] as const;
export type PackOfferingKind = typeof packOfferingKinds[number];
export type PackOfferingMedium = "picture" | "audio";

/** One Offering extracted from `components/<component>/offerings/`. Covers are paths in the Pack. */
export type PackOffering = {
  readonly component: string;
  readonly offering: string;
  readonly kind: PackOfferingKind;
  readonly medium?: PackOfferingMedium;
  readonly title: LocalizedText;
  readonly description?: LocalizedText;
  readonly poster?: string;
  readonly motion?: string;
};

export const packAssetKinds = ["image", "video", "audio"] as const;
export type PackAssetKind = typeof packAssetKinds[number];

/** One showable image, video or audio file extracted from `assets/`. */
export type PackInspectAsset = {
  readonly path: string;
  readonly kind: PackAssetKind;
  readonly title: LocalizedText;
  readonly bytes: number;
  readonly durationSeconds?: number;
  /** Normalized [0, 1] peak samples of an audio asset. */
  readonly waveform?: readonly number[];
};

/** Facts about the project inside a Pack. The timeline facts are `null` without a timeline, the node count without a canvas. */
export type PackProjectFacts = {
  readonly width: number | null;
  readonly height: number | null;
  readonly durationSeconds: number | null;
  readonly trackCount: number | null;
  readonly canvasNodeCount: number | null;
};

/** What a Pack contains, extracted from its files. */
export type PackContentsFacts = {
  readonly hasTimeline: boolean;
  readonly hasComponents: boolean;
  readonly hasSkill: boolean;
  /** Whether it has files for Agents under `agents/` or `references/`. */
  readonly hasAgentFiles: boolean;
  readonly project: PackProjectFacts | null;
  readonly files: number;
  readonly bytes: number;
  readonly components: number;
  readonly offerings?: readonly PackOffering[];
  readonly assets: readonly PackInspectAsset[];
};

/** One rule a submission breaks. `path` locates it in the file, for example `videos[0].src`. */
export type PackProblem = {
  readonly file: string;
  readonly path: string;
  readonly message: string;
};

/** Storefront cover configuration (files live outside the Pack in the external listing store). */
export type PackListingCover = {
  readonly aspect?: string;
  readonly focus?: string;
  readonly poster?: string;
  readonly preview?: string;
};

/** Storefront showcase video configuration (files live outside the Pack). */
export type PackListingVideo = {
  readonly id: string;
  readonly title?: LocalizedText;
  readonly src: string;
  readonly poster?: string;
  readonly aspect?: string;
};

/** External storefront listing metadata (never packed inside the Pack archive). */
export type PackListing = {
  readonly category?: PackCategory;
  readonly tags?: readonly string[];
  readonly cover?: PackListingCover;
  readonly videos?: readonly PackListingVideo[];
};

/** One rule a document breaks. `path` locates the field, for example `title`. */
export type PackFieldProblem = { readonly path: string; readonly message: string };

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Whether a text shows anything. Spaces and control characters do not. */
export function isPackTextFilled(value: unknown): value is string {
  return typeof value === "string" && /[^\s\p{Cc}]/u.test(value);
}

/** What is wrong with a text that is shown in one or more languages. */
export function checkPackText(raw: unknown, path: string): readonly PackFieldProblem[] {
  if (raw === undefined || raw === null || raw === "") return [{ path, message: "This text is missing." }];
  if (typeof raw === "string") return isPackTextFilled(raw) ? [] : [{ path, message: "This text is empty." }];
  if (!isPlainObject(raw)) return [{ path, message: 'Write a text for at least one language, such as { "en": "..." }.' }];
  const entries = Object.entries(raw);
  if (entries.length === 0) return [{ path, message: "Write this text in at least one language." }];
  return entries.flatMap(([locale, text]) => [
    ...(isValidLocaleTag(locale) ? [] : [{ path: `${path}.${locale}`, message: `"${locale}" is not a language tag such as en or zh-CN.` }]),
    ...(isPackTextFilled(text) ? [] : [{ path: `${path}.${locale}`, message: "This text is empty." }]),
  ]);
}
