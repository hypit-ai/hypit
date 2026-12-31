import { extname } from "node:path";
import {
  checkPackText,
  isPackTextFilled,
  isValidRemotePackId,
  maxPackTags,
  packManifestFormat,
  packTagPattern,
  type PackFieldProblem,
  type PackProblem,
} from "@hypit/application";
import { parsePackManifest } from "@hypit/application/node";
import type { LocalMediaToolchain } from "@hypit/render-local/media";
import { readPackMedia } from "./media.js";
import { errorText } from "./problems.js";

export type ListingMediaUse = "cover-poster" | "cover-preview" | "video" | "video-poster";

type Report = (path: string, message: string) => void;
type Fields = Readonly<Record<string, unknown>>;

export const listingMediaRules: Readonly<Record<ListingMediaUse, {
  readonly kind: "image" | "video";
  readonly extensions: readonly string[];
  readonly names: string;
  readonly maxBytes: number;
}>> = {
  "cover-poster": { kind: "image", extensions: [".jpg", ".jpeg", ".png", ".webp"], names: "a JPG, PNG or WebP image", maxBytes: 1024 * 1024 },
  "cover-preview": { kind: "video", extensions: [".mp4", ".webm"], names: "an MP4 or WebM video", maxBytes: 5 * 1024 * 1024 },
  video: { kind: "video", extensions: [".mp4", ".webm"], names: "an MP4 or WebM video", maxBytes: 500 * 1024 * 1024 },
  "video-poster": { kind: "image", extensions: [".jpg", ".jpeg", ".png", ".webp"], names: "a JPG, PNG or WebP image", maxBytes: 1024 * 1024 },
};

// HypiHub stores localized titles and listing text with limits per Unicode code point.
const maxLanguages = 40;
const titleRule = { length: 200, multiline: false };
const summaryRule = { length: 1000, multiline: false };
const longTextRule = { length: 4000, multiline: true };
const offeringDescriptionRule = { ...summaryRule, multiline: true };

function isFields(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function reportUnknown(value: Fields, allowed: readonly string[], prefix: string, report: Report): void {
  for (const field of Object.keys(value)) if (!allowed.includes(field)) report(`${prefix}${field}`, "This field is unknown.");
}

function checkTextBounds(raw: unknown, field: string, rule: { length: number; multiline: boolean }, report: Report): void {
  if (raw === undefined) return;
  const entries = isFields(raw) ? Object.entries(raw) : [[undefined, raw] as const];
  if (!entries.length) report(field, "Provide text in at least one language.");
  if (entries.length > maxLanguages) report(field, `Use at most ${maxLanguages} languages.`);
  for (const [locale, text] of entries) {
    const path = locale === undefined ? field : `${field}.${locale}`;
    if (locale !== undefined && (!locale || Buffer.byteLength(locale) > 32 || /\p{Cc}/u.test(locale))) {
      report(field, "Language keys must be non-empty, at most 32 bytes and free of control characters.");
    }
    if (!isPackTextFilled(text)) {
      report(path, "This text is empty.");
      continue;
    }
    if ([...text].length > rule.length) report(path, `Use at most ${rule.length} characters per language.`);
    if (/\p{Cc}/u.test(rule.multiline ? text.replace(/[\n\t]/gu, "") : text)) {
      report(path, rule.multiline ? "Only line feeds and tabs are allowed as control characters." : "Use a single line without control characters.");
    }
  }
}

/** Project documents and loaded components can both supply the text of an Offering. */
export function checkOfferingText(offering: { readonly title: unknown; readonly description?: unknown }, report: Report): void {
  checkTextBounds(offering.title, "title", titleRule, report);
  if (offering.description !== undefined) checkTextBounds(offering.description, "description", offeringDescriptionRule, report);
}

const missing = "This field is missing.";

/** Validates `pack.json` (`hypit.pack.v1`): the single metadata document inside a Pack. */
export function checkManifestDocument(raw: unknown, context: {
  /** ID the document must have, when it is known from elsewhere. */
  readonly packId?: string;
} = {}): readonly PackFieldProblem[] {
  if (!isFields(raw)) return [{ path: "", message: "The document must be a JSON object." }];
  const problems: PackFieldProblem[] = [];
  const report: Report = (path, message) => { problems.push({ path, message }); };
  reportUnknown(raw, ["format", "id", "title", "summary", "description", "author", "prompt"], "", report);
  if (raw.format !== packManifestFormat) report("format", `The format must be "${packManifestFormat}".`);

  const { id, author } = raw;
  if (!isPackTextFilled(id)) report("id", missing);
  else if (!isValidRemotePackId(id)) report("id", `"${id}" is not a Pack ID. It consists of a username and a short ID, such as lin.talking-captions.`);
  else if (context.packId !== undefined && id !== context.packId) report("id", `The Pack was submitted as "${context.packId}".`);

  for (const [field, rule] of Object.entries({ title: titleRule, summary: summaryRule, description: longTextRule, prompt: longTextRule })) {
    const value = raw[field];
    if (value === undefined && field !== "title") continue;
    const issues = checkPackText(value, field);
    if (issues.length) problems.push(...issues);
    else checkTextBounds(value, field, rule, report);
  }

  if (!isFields(author)) report("author", 'Name the author, such as { "name": "Lin", "handle": "lin" }.');
  else {
    reportUnknown(author, ["name", "handle", "url"], "author.", report);
    if (!isPackTextFilled(author.name)) report("author.name", missing);
    if (author.handle !== undefined && !isPackTextFilled(author.handle)) report("author.handle", "This text is empty.");
    if (author.url !== undefined && !(isPackTextFilled(author.url) && /^https?:\/\//u.test(author.url))) report("author.url", "The address must start with http:// or https://.");
  }

  if (problems.length > 0) return problems;
  try {
    parsePackManifest(raw);
    return [];
  } catch (error) {
    return [{ path: "", message: errorText(error) }];
  }
}

/** Local checks only. The community owns the set of available tags. */
export function checkPackTags(tags: readonly string[]): PackProblem[] {
  const problems: PackProblem[] = [];
  const report = (path: string, message: string) => problems.push({ file: "listing", path, message });
  if (tags.length > maxPackTags) report("tags", `At most ${maxPackTags} tags are allowed.`);
  tags.forEach((tag, index) => {
    if (!packTagPattern.test(tag)) report(`tags[${index}]`, "This is not a tag ID.");
    else if (tags.indexOf(tag) !== index) report(`tags[${index}]`, `The tag "${tag}" is repeated.`);
  });
  return problems;
}

function megabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Verifies one external listing media file (extension, size limit, and FFmpeg picture decode). */
export async function checkListingMediaFile(input: {
  readonly file: string;
  readonly use: ListingMediaUse;
  readonly field: string;
  readonly address: string;
  readonly bytes: number;
  readonly tools: LocalMediaToolchain;
  readonly signal?: AbortSignal;
}): Promise<readonly PackProblem[]> {
  const { file, use, field, address, bytes, tools, signal } = input;
  const rule = listingMediaRules[use];
  const problems: PackProblem[] = [];
  const ext = extname(file).toLowerCase();
  if (!rule.extensions.includes(ext)) {
    problems.push({ file: "listing", path: field, message: `${file} must be ${rule.names}.` });
    return problems;
  }
  if (bytes < 1 || bytes > rule.maxBytes) {
    problems.push({
      file: "listing",
      path: field,
      message: `The file has ${megabytes(bytes)}. At most ${megabytes(rule.maxBytes)} is allowed.`,
    });
  }
  const facts = await readPackMedia(address, rule.kind, tools, signal);
  if (facts === undefined) {
    problems.push({
      file: "listing",
      path: field,
      message: `The file cannot be opened as ${rule.kind === "image" ? "an image" : "a video"}.`,
    });
  } else if (rule.kind === "video" && !facts.picture) {
    problems.push({ file: "listing", path: field, message: "The video has no picture." });
  }
  return problems;
}
