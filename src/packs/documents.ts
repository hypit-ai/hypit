import { extname } from "node:path";
import {
  checkPackText,
  isPackTextFilled,
  isValidRemotePackId,
  maxPackTags,
  packCategories,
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

export type ListingMediaRef = {
  /** Relative path in the local listing staging directory (e.g. `listing/cover.webp`). */
  readonly file: string;
  readonly use: ListingMediaUse;
  /** Field path in the listing object (e.g. `cover.poster`, `videos[0].src`). */
  readonly field: string;
};

export type CheckedPackListing = {
  readonly problems: readonly PackFieldProblem[];
  readonly media: readonly ListingMediaRef[];
};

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

const maxVideos = 3;
const maxTitleLength = 200;
const maxSummaryLength = 1000;
const maxPromptLength = 4000;
const maxLanguages = 40;

function isFields(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function reportUnknown(value: Fields, allowed: readonly string[], prefix: string, report: Report): void {
  for (const field of Object.keys(value)) if (!allowed.includes(field)) report(`${prefix}${field}`, "This field is unknown.");
}

function checkTextBounds(raw: unknown, field: string, maxLength: number, report: Report): void {
  const texts = isFields(raw) ? Object.values(raw) : [raw];
  if (texts.length > maxLanguages || texts.some(text => typeof text === "string" && [...text].length > maxLength)) {
    report(field, `This text may have at most ${maxLength} characters per language, in at most ${maxLanguages} languages.`);
  }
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

  problems.push(...checkPackText(raw.title, "title"));
  checkTextBounds(raw.title, "title", maxTitleLength, report);

  problems.push(...checkPackText(raw.summary, "summary"));
  checkTextBounds(raw.summary, "summary", maxSummaryLength, report);

  if (raw.description !== undefined) {
    problems.push(...checkPackText(raw.description, "description"));
    checkTextBounds(raw.description, "description", maxPromptLength, report);
  }

  problems.push(...checkPackText(raw.prompt, "prompt"));
  checkTextBounds(raw.prompt, "prompt", maxPromptLength, report);

  if (!isFields(author)) report("author", 'Name the author, such as { "name": "Lin", "handle": "lin" }.');
  else {
    reportUnknown(author, ["name", "handle", "url"], "author.", report);
    if (!isPackTextFilled(author.name)) report("author.name", missing);
    if (author.handle !== undefined && !isPackTextFilled(author.handle)) report("author.handle", "This text is empty.");
    if (author.url !== undefined && !(isPackTextFilled(author.url) && /^https?:\/\//u.test(author.url))) report("author.url", "The address must start with https://.");
  }

  if (problems.length > 0) return problems;
  try {
    parsePackManifest(raw);
    return [];
  } catch (error) {
    return [{ path: "", message: errorText(error) }];
  }
}

/** Validates external storefront listing metadata against locally staged listing media files. */
export function checkListingDocument(raw: unknown, context: {
  readonly hasTimeline: boolean;
  readonly listingFiles: ReadonlyMap<string, { readonly address: string; readonly bytes: number }>;
}): CheckedPackListing {
  const problems: PackFieldProblem[] = [];
  const media: ListingMediaRef[] = [];
  const result = { problems, media };
  const report: Report = (path, message) => { problems.push({ path, message }); };
  if (!isFields(raw)) {
    report("", "The storefront listing must be a JSON object.");
    return result;
  }

  const refer = (value: unknown, use: ListingMediaUse, field: string, required: boolean): void => {
    const rule = listingMediaRules[use];
    if (value === undefined || value === "") {
      if (required) report(field, `This needs ${rule.names}.`);
      return;
    }
    if (typeof value !== "string" || !value.startsWith("listing/")) {
      report(field, "Choose a cover or video file.");
      return;
    }
    if (!context.listingFiles.has(value)) {
      report(field, `${value} does not exist.`);
      return;
    }
    media.push({ file: value, use, field });
    if (!rule.extensions.includes(extname(value).toLowerCase())) {
      report(field, `${value} must be ${rule.names}.`);
    }
  };

  const aspect = (value: unknown, field: string): void => {
    if (value !== undefined && value !== "" && !(typeof value === "string" && /^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/u.test(value))) {
      report(field, 'The aspect must be written as width and height, such as "16:9".');
    }
  };

  reportUnknown(raw, ["category", "tags", "cover", "videos"], "", report);
  if (raw.category !== undefined && raw.category !== "" && !(packCategories as readonly unknown[]).includes(raw.category)) {
    report("category", `Choose one of ${packCategories.join(", ")}.`);
  }
  if (raw.tags !== undefined) {
    if (!Array.isArray(raw.tags)) {
      report("tags", "Tags must be a list of tag IDs.");
    } else {
      const tags = raw.tags;
      if (tags.length > maxPackTags) report("tags", `At most ${maxPackTags} tags are allowed.`);
      tags.forEach((tag, index) => {
        if (typeof tag !== "string" || !packTagPattern.test(tag)) report(`tags[${index}]`, "This is not a tag ID.");
        else if (tags.indexOf(tag) !== index) report(`tags[${index}]`, `The tag "${tag}" is repeated.`);
      });
    }
  }

  if (raw.cover !== undefined && !isFields(raw.cover)) report("cover", "The cover must be a JSON object.");
  else {
    const cover: Fields = raw.cover ?? {};
    reportUnknown(cover, ["aspect", "focus", "poster", "preview"], "cover.", report);
    aspect(cover.aspect, "cover.aspect");
    if (cover.focus !== undefined && cover.focus !== "" && !isPackTextFilled(cover.focus)) {
      report("cover.focus", 'The focus must be a text such as "50% 30%".');
    }
    refer(cover.poster, "cover-poster", "cover.poster", true);
    refer(cover.preview, "cover-preview", "cover.preview", false);
  }

  if (raw.videos !== undefined && !Array.isArray(raw.videos)) report("videos", "The videos must be a list.");
  else {
    const videos: readonly unknown[] = raw.videos ?? [];
    if (videos.length === 0 && context.hasTimeline) report("videos", "A Pack with a timeline needs at least one finished video.");
    if (videos.length > maxVideos) report("videos", `At most ${maxVideos} videos are allowed.`);
    const ids = new Set<string>();
    videos.forEach((video, index) => {
      const at = `videos[${index}]`;
      if (!isFields(video)) return report(at, "A video must be a JSON object.");
      reportUnknown(video, ["id", "title", "src", "poster", "aspect"], `${at}.`, report);
      if (!isPackTextFilled(video.id)) report(`${at}.id`, missing);
      else if (ids.has(video.id)) report(`${at}.id`, `The ID "${video.id}" is repeated.`);
      else ids.add(video.id);
      if (video.title !== undefined) {
        problems.push(...checkPackText(video.title, `${at}.title`));
        checkTextBounds(video.title, `${at}.title`, maxTitleLength, report);
      }
      aspect(video.aspect, `${at}.aspect`);
      refer(video.src, "video", `${at}.src`, true);
      refer(video.poster, "video-poster", `${at}.poster`, false);
    });
  }

  return result;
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
