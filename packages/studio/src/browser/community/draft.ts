import { packCategories, type PackProblem } from "@hypit/application/projection";
import type { LocalizedText } from "@hypit/project";
import type { PackDraft, PackVideo } from "./api.js";

type Fields = Readonly<Record<string, unknown>>;

const fieldsOf = (value: unknown): Fields => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : {});
const listOf = (value: unknown): readonly Fields[] => (Array.isArray(value) ? value.filter(entry => Object.keys(fieldsOf(entry)).length > 0) : []);
const textOf = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : undefined);

function localizedOf(value: unknown): LocalizedText | undefined {
  if (typeof value === "string") return textOf(value);
  const entries = Object.entries(fieldsOf(value)).filter((entry): entry is [string, string] => textOf(entry[1]) !== undefined);
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

function textsOf(value: unknown, names: readonly string[]): Readonly<Record<string, string>> {
  const fields = fieldsOf(value);
  return Object.fromEntries(names.flatMap(name => (textOf(fields[name]) === undefined ? [] : [[name, textOf(fields[name])!]])));
}

function videoOf(video: Fields, index: number): readonly PackVideo[] {
  const src = textOf(video.src);
  const title = localizedOf(video.title);
  return src === undefined ? [] : [{
    id: textOf(video.id) ?? `video-${index + 1}`,
    src,
    ...textsOf(video, ["poster", "aspect"]),
    ...(title === undefined ? {} : { title }),
  }];
}

/** The fields of a draft that the form can show. People and Agents also write `pack.json`, so it may hold anything. */
export function readableDraft<Draft extends PackDraft>(draft: Draft): Draft {
  const manifest = fieldsOf(draft.manifest);
  const listing = fieldsOf(draft.listing);
  return {
    ...draft,
    manifest: {
      ...manifest,
      title: localizedOf(manifest.title),
      summary: localizedOf(manifest.summary),
      description: localizedOf(manifest.description),
      prompt: localizedOf(manifest.prompt),
    },
    listing: {
      ...listing,
      category: packCategories.find(category => category === listing.category),
      tags: Array.isArray(listing.tags) ? listing.tags.filter(tag => typeof tag === "string") : [],
      cover: textsOf(listing.cover, ["aspect", "focus", "poster", "preview"]),
      videos: listOf(listing.videos).flatMap(videoOf),
    },
  };
}

/** The text a form field shows. Another language's text stays out of it, so it is never edited by accident. */
export function textIn(value: LocalizedText | undefined, locale: string): string {
  return typeof value === "string" ? value : value?.[locale] ?? "";
}

/** Sets one language and keeps the others. Empty text removes the language. */
export function withText(value: LocalizedText | undefined, locale: string, text: string): LocalizedText | undefined {
  const { [locale]: _previous, ...others } = typeof value === "string" ? {} : value ?? {};
  const next = text.length === 0 ? others : { ...others, [locale]: text };
  return Object.keys(next).length === 0 ? undefined : next;
}

/** A draft with the text, category and tags of another one. Its cover and its video belong to its own listing. */
export function withTextOf(draft: PackDraft, other: PackDraft): PackDraft {
  return {
    ...draft,
    manifest: { ...draft.manifest, title: other.manifest.title, summary: other.manifest.summary },
    listing: { ...draft.listing, category: other.listing.category, tags: other.listing.tags },
  };
}

/** `16:9` for 1920 by 1080. */
function aspectOf(width: number, height: number): string {
  const divisor = (a: number, b: number): number => (b === 0 ? a : divisor(b, a % b));
  const common = divisor(width, height);
  return `${width / common}:${height / common}`;
}

/** Fields that a submission needs and that are still empty. */
export function missingFields({ manifest, listing, contents }: Pick<PackDraft, "manifest" | "listing" | "contents">): readonly string[] {
  return [
    ...(manifest.title === undefined ? ["title"] : []),
    ...(manifest.summary === undefined ? ["summary"] : []),
    ...(listing.category === undefined ? ["category"] : []),
    ...(!contents.hasTimeline && listing.cover?.poster === undefined ? ["cover"] : []),
  ];
}

/** The form field a problem belongs to, or undefined when no field can fix it. */
export function problemField({ file, path }: PackProblem, hasTimeline: boolean): string | undefined {
  if (file === "pack.json") return /^(title|summary)\b/u.exec(path)?.[1];
  if (file !== "listing") return undefined;
  const own = /^(category|tags)\b/u.exec(path);
  if (own !== null) return own[1];
  return /^(cover|videos)\b/u.test(path) ? hasTimeline ? "video" : "cover" : undefined;
}

export async function imageAspect(file: Blob): Promise<string | undefined> {
  const bitmap = await createImageBitmap(file).catch(() => undefined);
  if (bitmap === undefined) return undefined;
  const aspect = aspectOf(bitmap.width, bitmap.height);
  bitmap.close();
  return aspect;
}
