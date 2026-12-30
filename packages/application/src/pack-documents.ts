import { isValidLocaleTag, type LocalizedText } from "@hypit/project";
import { packCategories, type PackCategory } from "./packs.js";

/*
 * What a submission says about a Pack beside its contents: `display.json`, `community.json`, and the facts that are
 * read from its files. A component card is made from an Offering, so authors write only cards for assets.
 */

export const packDisplayFormat = "hypit.pack-display.v1" as const;
export const packCommunityFormat = "hypit.community.v1" as const;

export const maxPackTags = 5 as const;
/** A tag ID. Its names in each language are kept by the community. */
export const packTagPattern = /^[a-z0-9][a-z0-9-]{0,28}[a-z0-9]$/u;

/** Kinds of assets that can be shown as a card. */
export const packCardAssetKinds = ["video", "image", "audio"] as const;
export type PackCardAssetKind = typeof packCardAssetKinds[number];

type PackAssetCardBase = {
  readonly id: string;
  readonly packId: string;
  readonly title: LocalizedText;
  readonly description?: LocalizedText;
  readonly kind: "asset";
  /** Relative to `assets/`. */
  readonly asset: string;
};

/** A card for a file under `assets/`. The preview is shown in place of the original. */
export type PackAssetCard =
  | PackAssetCardBase & { readonly assetKind: "video" | "image"; readonly preview?: { readonly poster?: string; readonly motion?: string } }
  | PackAssetCardBase & { readonly assetKind: "audio"; readonly preview?: { readonly audio?: string } };

/** Categories of Offerings, decided by what the component does. */
export type PackOfferingCategory = "audio" | "text" | "component" | "effect" | "transition";

/** One preset of a component in a Pack. Covers are paths in the Pack. */
export type PackOffering = {
  readonly component: string;
  readonly offering: string;
  readonly category: PackOfferingCategory;
  readonly title: LocalizedText;
  readonly description?: LocalizedText;
  readonly poster?: string;
  readonly motion?: string;
};

/** Facts about one card that are extracted from the files of the Pack. */
export type PackCardContents = {
  readonly category?: PackOfferingCategory;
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
  readonly cards: Readonly<Record<string, PackCardContents>>;
};

/** One rule a submission directory breaks. `path` locates it in the file, for example `cards[0].preview.poster`. */
export type PackProblem = {
  readonly file: string;
  readonly path: string;
  readonly message: string;
};

/** What only the community shows (`community.json`, `hypit.community.v1`). */
export type PackCommunity = {
  readonly format: typeof packCommunityFormat;
  readonly category: PackCategory;
  /** Put into the prompt box when someone chooses to use the Pack. */
  readonly prompt: LocalizedText;
  readonly tags: readonly string[];
};

/** One rule a document breaks. `path` locates the field, for example `cards[0].title`. */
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

const communityFields = new Set(["format", "category", "prompt", "tags"]);

/** Every rule a community document (`community.json`, `hypit.community.v1`) breaks. */
export function checkPackCommunity(raw: unknown): readonly PackFieldProblem[] {
  if (!isPlainObject(raw)) return [{ path: "", message: "The document must be a JSON object." }];
  const { format, category, prompt, tags } = raw;
  const problems: PackFieldProblem[] = Object.keys(raw)
    .filter(field => !communityFields.has(field))
    .map(field => ({ path: field, message: "This field is unknown." }));
  if (format !== packCommunityFormat) problems.push({ path: "format", message: `The format must be "${packCommunityFormat}".` });
  if (!(packCategories as readonly unknown[]).includes(category)) {
    problems.push({ path: "category", message: `Choose one of ${packCategories.join(", ")}.` });
  }
  problems.push(...checkPackText(prompt, "prompt"));
  if (tags === undefined) return problems;
  if (!Array.isArray(tags)) return [...problems, { path: "tags", message: "Tags must be a list of tag IDs." }];
  if (tags.length > maxPackTags) problems.push({ path: "tags", message: `At most ${maxPackTags} tags are allowed.` });
  tags.forEach((tag, index) => {
    if (typeof tag !== "string" || !packTagPattern.test(tag)) problems.push({ path: `tags[${index}]`, message: "This is not a tag ID." });
    else if (tags.indexOf(tag) !== index) problems.push({ path: `tags[${index}]`, message: `The tag "${tag}" is repeated.` });
  });
  return problems;
}
