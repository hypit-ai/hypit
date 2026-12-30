import { extname } from "node:path";
import { isEngineVersion, isEngineVersionSatisfied, parsePackManifest } from "@hypit/application/node";
import { classifyProjectAssetFile } from "@hypit/media";
import {
  checkPackText,
  extractedPackCardFields,
  isPackTextFilled,
  isValidRemotePackId,
  packCardAssetKinds,
  packDisplayFormat,
  packManifestFormat,
  parsePackDisplay,
  parsePackId,
  parsePackPackageName,
  type PackCardAssetKind,
  type PackFieldProblem,
} from "@hypit/project";
import type { PackFile } from "./files.js";
import { errorText } from "./problems.js";

/** How the community shows a file under `media/`, which decides its format and size. */
export type PackMediaUse = "poster" | "cover" | "motion" | "video" | "audio";

export type PackMediaReference = {
  readonly file: string;
  readonly use: PackMediaUse;
  /** Field in `display.json`. */
  readonly path: string;
};

export type CheckedPackCard = { readonly index: number; readonly id: string } & (
  | { readonly kind: "offering"; readonly package: string; readonly offering: string }
  | { readonly kind: "asset"; readonly file: string; readonly assetKind: PackCardAssetKind }
);

export type CheckedPackDisplay = {
  readonly problems: readonly PackFieldProblem[];
  readonly media: readonly PackMediaReference[];
  /** Cards that name something the Pack has. */
  readonly cards: readonly CheckedPackCard[];
};

type Report = (path: string, message: string) => void;
type Fields = Readonly<Record<string, unknown>>;

const formats: Readonly<Record<PackMediaUse, { readonly extensions: readonly string[]; readonly names: string }>> = {
  poster: { extensions: [".jpg", ".jpeg", ".png", ".webp"], names: "a JPG, PNG or WebP image" },
  cover: { extensions: [".mp4", ".webm"], names: "an MP4 or WebM video" },
  motion: { extensions: [".mp4", ".webm"], names: "an MP4 or WebM video" },
  video: { extensions: [".mp4", ".webm"], names: "an MP4 or WebM video" },
  audio: { extensions: [".mp3", ".m4a", ".aac", ".wav", ".ogg", ".opus", ".flac"], names: "an MP3, M4A, AAC, WAV, OGG, Opus or FLAC file" },
};
/** Formats in which the original of an asset card can be shown in a browser. */
export const shownAssetExtensions: ReadonlySet<string> = new Set([
  ".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif", ".mp4", ".m4v", ".webm", ".mov", ...formats.audio.extensions,
]);

const maxVideos = 3;
const maxTitleLength = 200;
const maxTitleLanguages = 40;

function isFields(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function reportUnknown(value: Fields, allowed: readonly string[], prefix: string, report: Report): void {
  for (const field of Object.keys(value)) if (!allowed.includes(field)) report(`${prefix}${field}`, "This field is unknown.");
}

const missing = "This field is missing.";

export function checkManifestDocument(raw: unknown, context: {
  /** ID the document must have, when it is known from elsewhere. */
  readonly packId?: string;
  readonly engineVersion: string;
  readonly bundledPackIds: ReadonlySet<string>;
}): readonly PackFieldProblem[] {
  if (!isFields(raw)) return [{ path: "", message: "The document must be a JSON object." }];
  const problems: PackFieldProblem[] = [];
  const report: Report = (path, message) => { problems.push({ path, message }); };
  reportUnknown(raw, ["format", "id", "title", "description", "author", "minEngineVersion"], "", report);
  if (raw.format !== packManifestFormat) report("format", `The format must be "${packManifestFormat}".`);

  const { id, author, minEngineVersion } = raw;
  if (!isPackTextFilled(id)) report("id", missing);
  else if (!isValidRemotePackId(id)) report("id", `"${id}" is not a Pack ID. It consists of a username and a short ID, such as lin.talking-captions.`);
  else if (context.bundledPackIds.has(id)) report("id", `"${id}" belongs to a Pack that comes with Hypit.`);
  else if (context.packId !== undefined && id !== context.packId) report("id", `The Pack was submitted as "${context.packId}".`);

  problems.push(...checkPackText(raw.title, "title"), ...checkPackText(raw.description, "description"));
  const titles = isFields(raw.title) ? Object.values(raw.title) : [raw.title];
  if (titles.length > maxTitleLanguages || titles.some(title => typeof title === "string" && [...title].length > maxTitleLength)) {
    report("title", `A title may have at most ${maxTitleLength} characters, in at most ${maxTitleLanguages} languages.`);
  }

  if (!isFields(author)) report("author", 'Name the author, such as { "name": "Lin", "handle": "lin" }.');
  else {
    reportUnknown(author, ["name", "handle", "url"], "author.", report);
    if (!isPackTextFilled(author.name)) report("author.name", missing);
    const namespace = typeof id === "string" ? parsePackId(id)?.namespace : undefined;
    if (!isPackTextFilled(author.handle)) report("author.handle", missing);
    else if (namespace !== undefined && author.handle !== namespace) {
      report("author.handle", `The username must be "${namespace}", the first half of the Pack ID.`);
    }
    if (author.url !== undefined && !(isPackTextFilled(author.url) && /^https?:\/\//u.test(author.url))) report("author.url", "The address must start with https://.");
  }

  if (!isPackTextFilled(minEngineVersion)) report("minEngineVersion", missing);
  else if (!isEngineVersion(minEngineVersion)) report("minEngineVersion", `"${minEngineVersion}" is not a version such as 1.0.0.`);
  else if (!isEngineVersionSatisfied(context.engineVersion, minEngineVersion)) {
    report("minEngineVersion", `Hypit ${minEngineVersion} is newer than the one that checks the Pack (${context.engineVersion}).`);
  }
  if (problems.length > 0) return problems;
  try {
    parsePackManifest(raw);
    return [];
  } catch (error) {
    return [{ path: "", message: errorText(error) }];
  }
}

/** Checks `display.json` and names the files and Offerings it refers to. */
export function checkDisplayDocument(raw: unknown, context: {
  readonly packId: string | undefined;
  readonly files: ReadonlyMap<string, PackFile>;
  /** Folder names under `components/`. */
  readonly components: ReadonlySet<string>;
  readonly hasTimeline: boolean;
  readonly restricted: boolean;
}): CheckedPackDisplay {
  const problems: PackFieldProblem[] = [];
  const media: PackMediaReference[] = [];
  const cards: CheckedPackCard[] = [];
  const result = { problems, media, cards };
  const report: Report = (path, message) => { problems.push({ path, message }); };
  if (!isFields(raw)) {
    report("", "The document must be a JSON object.");
    return result;
  }
  const { packId, files } = context;

  const refer = (value: unknown, use: PackMediaUse, path: string, required: boolean): void => {
    if (value === undefined || value === "") {
      if (required) report(path, `This needs ${formats[use].names} in media/.`);
      return;
    }
    if (typeof value !== "string" || !value.startsWith("media/")) report(path, "Name a file in media/, such as media/cover.webp.");
    else if (!files.has(value)) report(path, `${value} does not exist.`);
    else {
      // A file that is named is in use, so the wrong format is the only thing to say about it.
      media.push({ file: value, use, path });
      if (!formats[use].extensions.includes(extname(value).toLowerCase())) report(path, `${value} must be ${formats[use].names}.`);
    }
  };
  const aspect = (value: unknown, path: string): void => {
    if (value !== undefined && !(typeof value === "string" && /^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/u.test(value))) {
      report(path, 'The aspect must be written as width and height, such as "16:9".');
    }
  };

  reportUnknown(raw, ["format", "packId", "summary", "cover", "videos", "cards"], "", report);
  if (raw.format !== packDisplayFormat) report("format", `The format must be "${packDisplayFormat}".`);
  if (!isPackTextFilled(raw.packId)) report("packId", missing);
  else if (packId !== undefined && raw.packId !== packId) report("packId", `The ID must be "${packId}", as in pack.json.`);
  problems.push(...checkPackText(raw.summary, "summary"));

  if (raw.cover !== undefined && !isFields(raw.cover)) report("cover", "The cover must be a JSON object.");
  else {
    const cover: Fields = raw.cover ?? {};
    reportUnknown(cover, ["aspect", "focus", "poster", "preview"], "cover.", report);
    aspect(cover.aspect, "cover.aspect");
    if (cover.focus !== undefined && !isPackTextFilled(cover.focus)) report("cover.focus", 'The focus must be a text such as "50% 30%".');
    refer(cover.poster, "poster", "cover.poster", true);
    refer(cover.preview, "cover", "cover.preview", false);
  }

  if (raw.videos !== undefined && !Array.isArray(raw.videos)) report("videos", "The videos must be a list.");
  else {
    const videos: readonly unknown[] = raw.videos ?? [];
    if (videos.length === 0 && context.hasTimeline) report("videos", "A Pack with a timeline needs at least one video that shows it.");
    if (videos.length > maxVideos) report("videos", `At most ${maxVideos} videos are allowed.`);
    const ids = new Set<string>();
    videos.forEach((video, index) => {
      const at = `videos[${index}]`;
      if (!isFields(video)) return report(at, "A video must be a JSON object.");
      reportUnknown(video, ["id", "title", "src", "poster", "aspect"], `${at}.`, report);
      if (!isPackTextFilled(video.id)) report(`${at}.id`, missing);
      else if (ids.has(video.id)) report(`${at}.id`, `The ID "${video.id}" is repeated.`);
      else ids.add(video.id);
      if (video.title !== undefined) problems.push(...checkPackText(video.title, `${at}.title`));
      aspect(video.aspect, `${at}.aspect`);
      refer(video.src, "video", `${at}.src`, true);
      refer(video.poster, "poster", `${at}.poster`, true);
    });
  }

  if (!Array.isArray(raw.cards)) report("cards", "The cards must be a list. It may be empty when the Pack has a timeline.");
  else {
    if (raw.cards.length === 0 && !context.hasTimeline) {
      report("cards", "A Pack without a timeline needs at least one card, or it shows nothing in the editor.");
    }
    const ids = new Set<string>();
    raw.cards.forEach((card: unknown, index) => {
      const at = `cards[${index}]`;
      if (!isFields(card)) return report(at, "A card must be a JSON object.");
      const { id, kind } = card;
      if (!isPackTextFilled(id)) report(`${at}.id`, missing);
      else if (ids.has(id)) report(`${at}.id`, `The ID "${id}" is repeated.`);
      else ids.add(id);
      if (card.packId !== undefined && packId !== undefined && card.packId !== packId) report(`${at}.packId`, `The ID must be "${packId}".`);
      problems.push(...checkPackText(card.title, `${at}.title`));
      if (card.description !== undefined) problems.push(...checkPackText(card.description, `${at}.description`));
      for (const field of extractedPackCardFields) {
        if (Object.hasOwn(card, field)) report(`${at}.${field}`, "Remove this field. It is read from the files of the Pack.");
      }
      const known = ["id", "packId", "kind", "title", "description", "preview", ...extractedPackCardFields];
      const preview: Fields = isFields(card.preview) ? card.preview : {};
      if (card.preview !== undefined && !isFields(card.preview)) report(`${at}.preview`, "The preview must be a JSON object.");

      if (kind === "offering") {
        reportUnknown(card, [...known, "package", "offering"], `${at}.`, report);
        reportUnknown(preview, ["poster", "motion"], `${at}.preview.`, report);
        const component = isPackTextFilled(card.package) ? parsePackPackageName(card.package) : undefined;
        if (component === undefined || (packId !== undefined && component.packId !== packId)) {
          report(`${at}.package`, `Name a component of this Pack, such as @${packId ?? "lin.talking-captions"}/caption.`);
        } else if (!context.components.has(component.slug)) {
          report(`${at}.package`, `components/${component.slug} does not exist.`);
        } else if (isPackTextFilled(card.offering) && isPackTextFilled(id)) {
          cards.push({ index, id, kind: "offering", package: card.package as string, offering: card.offering });
        }
        if (!isPackTextFilled(card.offering)) report(`${at}.offering`, missing);
        refer(preview.poster, "poster", `${at}.preview.poster`, true);
        refer(preview.motion, "motion", `${at}.preview.motion`, false);
        return;
      }
      if (kind !== "asset") return report(`${at}.kind`, 'The kind must be "offering" or "asset".');

      reportUnknown(card, [...known, "asset", "assetKind"], `${at}.`, report);
      const { asset, assetKind } = card;
      const file = isPackTextFilled(asset) ? `assets/${asset}` : undefined;
      const found = file === undefined ? undefined : classifyProjectAssetFile(file)?.kind;
      if (file === undefined) report(`${at}.asset`, "Name a file in assets/ without that folder, such as voice.wav.");
      else if (!files.has(file)) report(`${at}.asset`, `${file} does not exist.`);
      else if (extname(file).toLowerCase() === ".svg") report(`${at}.asset`, "An SVG file cannot be a card, because it may contain scripts. Export it as PNG or WebP.");
      else if (!shownAssetExtensions.has(extname(file).toLowerCase())) {
        report(`${at}.asset`, `${file} cannot be shown in a browser. Convert it, for example to WebP, MP4 or MP3.`);
      } else if (isPackTextFilled(id)) cards.push({ index, id, kind: "asset", file, assetKind: found as PackCardAssetKind });
      if (!(packCardAssetKinds as readonly unknown[]).includes(assetKind)) {
        report(`${at}.assetKind`, `The kind must be one of ${packCardAssetKinds.join(", ")}.`);
      } else if (found !== undefined && assetKind !== found) report(`${at}.assetKind`, `${file} is of the kind "${found}".`);
      if ((found ?? assetKind) === "audio") {
        reportUnknown(preview, ["audio"], `${at}.preview.`, report);
        refer(preview.audio, "audio", `${at}.preview.audio`, context.restricted);
      } else {
        reportUnknown(preview, ["poster", "motion"], `${at}.preview.`, report);
        refer(preview.poster, "poster", `${at}.preview.poster`, false);
        refer(preview.motion, "motion", `${at}.preview.motion`, false);
        if (context.restricted && !isPackTextFilled(preview.poster) && !isPackTextFilled(preview.motion)) {
          report(`${at}.preview`, "A Pack that not everyone may install needs a preview here, which is shown instead of the original file.");
        }
      }
    });
  }
  if (problems.length > 0) return result;
  try {
    parsePackDisplay(raw, undefined, { strict: true, ...(packId === undefined ? {} : { expectedPackId: packId }) });
  } catch (error) {
    report("", errorText(error));
  }
  return result;
}
