import { packCategories, type PackProblem } from "@hypit/application/projection";
import type { LocalizedText } from "@hypit/project";
import type { PackDraft, PackListingDraft, PackVideo } from "./api.js";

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

/** A draft with the text, category and tags of another one. Its pictures and videos belong to its own listing. */
export function withTextOf(draft: PackDraft, other: PackDraft): PackDraft {
  return {
    ...draft,
    manifest: {
      ...draft.manifest,
      title: other.manifest.title,
      summary: other.manifest.summary,
      description: other.manifest.description,
      prompt: other.manifest.prompt,
    },
    listing: {
      ...draft.listing,
      category: other.listing.category,
      tags: other.listing.tags,
    },
  };
}

/** `16:9` for 1920 by 1080. */
function aspectOf(width: number, height: number): string {
  const divisor = (a: number, b: number): number => (b === 0 ? a : divisor(b, a % b));
  const common = divisor(width, height);
  return `${width / common}:${height / common}`;
}

/** The form field for the covers of an Offering. */
export function offeringField(component: string, offering: string): string {
  return `offering:${component}#${offering}`;
}

/** A draft in which an Offering has another cover. */
export function withCover(
  draft: PackDraft,
  target: { readonly component: string; readonly offering: string },
  cover: { readonly poster?: string; readonly motion?: string },
): PackDraft {
  return {
    ...draft,
    contents: {
      ...draft.contents,
      components: draft.contents.components.map(entry => (entry.component !== target.component ? entry : {
        ...entry,
        offerings: entry.offerings.map(offering => (offering.offering === target.offering ? { ...offering, ...cover } : offering)),
      })),
    },
  };
}

/** Fields that a submission needs and that are still empty. Category and tags are optional suggestions. */
export function missingFields(draft: Pick<PackDraft, "manifest" | "listing" | "contents">): readonly string[] {
  const { manifest, listing, contents } = draft;
  const videos = listing.videos ?? [];
  return [
    ...(manifest.title === undefined ? ["title"] : []),
    ...(manifest.summary === undefined ? ["summary"] : []),
    ...(manifest.prompt === undefined ? ["prompt"] : []),
    ...(listing.cover?.poster === undefined ? ["cover"] : []),
    ...(contents.hasTimeline && videos.length === 0 ? ["videos"] : []),
  ];
}

/** The form field a problem belongs to, or undefined when no field can fix it. */
export function problemField(problem: PackProblem, listing: PackListingDraft): string | undefined {
  const { file, path } = problem;
  const videoField = (index: number, part = "") => (listing.videos?.[index] === undefined ? "videos" : `video:${listing.videos[index].id}${part}`);
  switch (file) {
    case "pack.json":
      return /^(title|summary|description|prompt)\b/u.exec(path)?.[1];
    case "listing": {
      const entry = /^videos\[(\d+)\](?:\.(poster)\b)?/u.exec(path);
      if (entry !== null) return videoField(Number(entry[1]), entry[2] === undefined ? "" : ":poster");
      if (path.startsWith("cover.preview")) return "coverPreview";
      return /^(category|tags|cover|videos)\b/u.exec(path)?.[1];
    }
  }
  const offering = /^components\/(.+)\/offerings\/([^/]+)\.[^./]+$/u.exec(file);
  if (offering !== null) return offeringField(offering[1]!, offering[2]!);
  if (listing.cover?.poster === file) return "cover";
  if (listing.cover?.preview === file) return "coverPreview";
  const video = listing.videos?.findIndex(entry => entry.src === file || entry.poster === file) ?? -1;
  return video >= 0 ? videoField(video, listing.videos![video]!.src === file ? "" : ":poster") : undefined;
}

/** External listing media files currently referenced by the listing draft. */
export function mediaFiles(listing: PackListingDraft): readonly string[] {
  return [
    listing.cover?.poster,
    listing.cover?.preview,
    ...(listing.videos ?? []).flatMap(video => [video.src, video.poster]),
  ].filter(path => path !== undefined);
}

/** A name no field uses yet, so that replacing one picture never changes another that shares its file. */
export function freeMediaName(stem: string, file: { readonly name?: string; readonly type: string }, listing: PackListingDraft): string {
  const used = new Set(mediaFiles(listing));
  const extension = /\.[^.]+$/u.exec(file.name ?? "")?.[0].toLowerCase() ?? `.${file.type.split("/")[1] ?? "bin"}`;
  let name = `${stem}${extension}`;
  for (let index = 2; used.has(`listing/${name}`); index += 1) name = `${stem}-${index}${extension}`;
  return name;
}

export async function imageAspect(file: Blob): Promise<string | undefined> {
  const bitmap = await createImageBitmap(file).catch(() => undefined);
  if (bitmap === undefined) return undefined;
  const aspect = aspectOf(bitmap.width, bitmap.height);
  bitmap.close();
  return aspect;
}

/** Shape of a video this browser can play, and an early frame to use as its cover image. */
export async function readVideo(file: Blob): Promise<{ readonly aspect: string; readonly frame: Blob | undefined } | undefined> {
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  const next = (event: string) => new Promise<void>((resolve, reject) => {
    video.addEventListener(event, () => resolve(), { once: true });
    video.addEventListener("error", () => reject(new Error("The video cannot be decoded.")), { once: true });
  });
  try {
    video.muted = true;
    video.preload = "auto";
    const loaded = next("loadeddata");
    video.src = url;
    await loaded;
    const sought = next("seeked");
    video.currentTime = Math.min(1, video.duration / 2);
    await sought;
    const { videoWidth: width, videoHeight: height } = video;
    // Large enough for the details page, small enough for the size limit of cover images.
    const scale = Math.min(1, 1_280 / Math.max(width, height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    canvas.getContext("2d")!.drawImage(video, 0, 0, canvas.width, canvas.height);
    const frame = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/webp", .85));
    return { aspect: aspectOf(width, height), frame: frame ?? undefined };
  } catch {
    return undefined;
  } finally {
    video.removeAttribute("src");
    URL.revokeObjectURL(url);
  }
}
