import {
  packCardAssetKinds,
  packCategories,
  parsePackPackageName,
  type PackCard,
  type PackDisplayVideo,
  type PackLocalizedText,
  type PackProblem,
} from "@hypit/project";
import type { PackContentsProjection, PackDisplayDraft, PackDraft } from "./api.js";

type Fields = Readonly<Record<string, unknown>>;

const fieldsOf = (value: unknown): Fields => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : {});
const listOf = (value: unknown): readonly Fields[] => (Array.isArray(value) ? value.filter(entry => Object.keys(fieldsOf(entry)).length > 0) : []);
const textOf = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : undefined);

function localizedOf(value: unknown): PackLocalizedText | undefined {
  if (typeof value === "string") return textOf(value);
  const entries = Object.entries(fieldsOf(value)).filter((entry): entry is [string, string] => textOf(entry[1]) !== undefined);
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

function textsOf(value: unknown, names: readonly string[]): Readonly<Record<string, string>> {
  const fields = fieldsOf(value);
  return Object.fromEntries(names.flatMap(name => (textOf(fields[name]) === undefined ? [] : [[name, textOf(fields[name])!]])));
}

function videoOf(video: Fields, index: number): readonly PackDisplayVideo[] {
  const src = textOf(video.src);
  const title = localizedOf(video.title);
  return src === undefined ? [] : [{
    id: textOf(video.id) ?? `video-${index + 1}`,
    src,
    ...textsOf(video, ["poster", "aspect"]),
    ...(title === undefined ? {} : { title }),
  }];
}

function cardOf(card: Fields, index: number, packId: string): readonly PackCard[] {
  const { kind, assetKind } = card;
  const names = kind === "offering" ? ["package", "offering"] : ["asset"];
  const source = textsOf(card, names);
  if ((kind !== "offering" && kind !== "asset") || names.some(name => source[name] === undefined)) return [];
  const description = localizedOf(card.description);
  const preview = textsOf(card.preview, ["poster", "motion", "audio"]);
  return [{
    id: textOf(card.id) ?? `card-${index + 1}`,
    packId,
    kind,
    ...source,
    ...(kind === "asset" ? { assetKind: packCardAssetKinds.find(entry => entry === assetKind) ?? "image" } : {}),
    title: localizedOf(card.title) ?? "",
    ...(description === undefined ? {} : { description }),
    ...(Object.keys(preview).length === 0 ? {} : { preview }),
  } as PackCard];
}

/** The fields of a draft that the form can show. People and Agents also write these files, so they may hold anything. */
export function readableDraft<Draft extends PackDraft>(draft: Draft): Draft {
  const manifest = fieldsOf(draft.manifest);
  const display = fieldsOf(draft.display);
  const community = fieldsOf(draft.community);
  return {
    ...draft,
    manifest: { ...manifest, title: localizedOf(manifest.title), description: localizedOf(manifest.description) },
    display: {
      ...display,
      summary: localizedOf(display.summary),
      cover: textsOf(display.cover, ["aspect", "focus", "poster", "preview"]),
      videos: listOf(display.videos).flatMap(videoOf),
      cards: listOf(display.cards).flatMap((card, index) => cardOf(card, index, draft.packId)),
    },
    community: {
      ...community,
      category: packCategories.find(category => category === community.category),
      prompt: localizedOf(community.prompt),
      tags: Array.isArray(community.tags) ? community.tags.filter(tag => typeof tag === "string") : [],
    },
  };
}

/** The text a form field shows. Another language's text stays out of it, so it is never edited by accident. */
export function textIn(value: PackLocalizedText | undefined, locale: string): string {
  return typeof value === "string" ? value : value?.[locale] ?? "";
}

/** Sets one language and keeps the others. Empty text removes the language. */
export function withText(value: PackLocalizedText | undefined, locale: string, text: string): PackLocalizedText | undefined {
  const { [locale]: _previous, ...others } = typeof value === "string" ? {} : value ?? {};
  const next = text.length === 0 ? others : { ...others, [locale]: text };
  return Object.keys(next).length === 0 ? undefined : next;
}

/** A draft with the text, category and tags of another one. Its pictures, videos and cards belong to its own files. */
export function withTextOf(draft: PackDraft, other: PackDraft): PackDraft {
  return {
    ...draft,
    manifest: { ...draft.manifest, title: other.manifest.title, description: other.manifest.description },
    display: { ...draft.display, summary: other.display.summary },
    community: { ...draft.community, category: other.community.category, prompt: other.community.prompt, tags: other.community.tags },
  };
}

/** `16:9` for 1920 by 1080. */
function aspectOf(width: number, height: number): string {
  const divisor = (a: number, b: number): number => (b === 0 ? a : divisor(b, a % b));
  const common = divisor(width, height);
  return `${width / common}:${height / common}`;
}

/** Something in the submission directory that a card can show. */
export type CardChoice = {
  /** Identifies the content, not the card. */
  readonly key: string;
  readonly title: PackLocalizedText;
  readonly source: { readonly kind: "offering"; readonly package: string; readonly offering: string }
    | { readonly kind: "asset"; readonly asset: string; readonly assetKind: "image" | "video" | "audio" };
};

function fileStem(path: string): string {
  return path.split("/").at(-1)!.replace(/\.[^.]+$/u, "");
}

export function cardKey(card: PackCard): string {
  return card.kind === "offering" ? `${card.package}#${card.offering}` : `assets/${card.asset}`;
}

/** Everything a card can show. A card whose content is gone stays listed, so that it can be taken out. */
export function cardChoices(contents: PackContentsProjection, cards: readonly PackCard[]): readonly CardChoice[] {
  const choices: CardChoice[] = [
    ...contents.components.flatMap(component => component.offerings.map(({ offering, title }): CardChoice => ({
      key: `${component.package}#${offering}`,
      title,
      source: { kind: "offering", package: component.package, offering },
    }))),
    ...contents.assets.map(({ path, kind }): CardChoice => ({
      key: path,
      title: fileStem(path),
      source: { kind: "asset", asset: path.replace(/^assets\//u, ""), assetKind: kind },
    })),
  ];
  const known = new Set(choices.map(choice => choice.key));
  for (const card of cards) {
    const key = cardKey(card);
    if (known.has(key)) continue;
    choices.push({
      key,
      title: card.title,
      source: card.kind === "offering"
        ? { kind: "offering", package: card.package, offering: card.offering }
        : { kind: "asset", asset: card.asset, assetKind: card.assetKind },
    });
  }
  return choices;
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "");
}

export function newCard(packId: string, choice: CardChoice, taken: readonly PackCard[]): PackCard {
  const { source, title } = choice;
  const ids = new Set(taken.map(card => card.id));
  const name = source.kind === "offering" ? source.offering : fileStem(source.asset);
  const component = source.kind === "offering" ? parsePackPackageName(source.package)?.slug : undefined;
  const base = slug(name) || slug(component ?? "") || "card";
  let id = ids.has(base) && component !== undefined ? `${slug(component)}-${base}` : base;
  for (let index = 2; ids.has(id); index += 1) id = `${base}-${index}`;
  return { id, packId, title, ...source } as PackCard;
}

/** Fields that a submission needs and that are still empty. */
export function missingFields(draft: Pick<PackDraft, "manifest" | "display" | "community" | "contents">, restricted: boolean): readonly string[] {
  const { manifest, display, community, contents } = draft;
  const cards = display.cards ?? [];
  const videos = display.videos ?? [];
  return [
    ...(manifest.title === undefined ? ["title"] : []),
    ...(display.summary === undefined ? ["summary"] : []),
    ...(manifest.description === undefined ? ["description"] : []),
    ...(community.category === undefined ? ["category"] : []),
    ...(community.prompt === undefined ? ["prompt"] : []),
    ...(display.cover?.poster === undefined ? ["cover"] : []),
    ...(contents.hasTimeline && videos.length === 0 ? ["videos"] : []),
    ...videos.flatMap(video => (video.poster === undefined ? [`video:${video.id}:poster`] : [])),
    // Without a timeline the cards are all that an installed Pack shows in the editor.
    ...(!contents.hasTimeline && cards.length === 0 ? ["cards"] : []),
    ...cards.flatMap(card => (card.title === "" || cardNeedsPreview(card, restricted) ? [`card:${card.id}`] : [])),
  ];
}

/** A component has no picture of its own. An asset does, but a restricted Pack must not publish it. */
function cardNeedsPreview(card: PackCard, restricted: boolean): boolean {
  if (card.kind === "offering") return card.preview?.poster === undefined;
  return restricted && Object.keys(card.preview ?? {}).length === 0;
}

/** The form field a problem belongs to, or undefined when no field can fix it. */
export function problemField(problem: PackProblem, display: PackDisplayDraft): string | undefined {
  const { file, path } = problem;
  const videoField = (index: number, part = "") => (display.videos?.[index] === undefined ? "videos" : `video:${display.videos[index].id}${part}`);
  const cardField = (index: number) => (display.cards?.[index] === undefined ? "cards" : `card:${display.cards[index].id}`);
  switch (file) {
    case "pack.json":
      return /^(title|description)\b/u.exec(path)?.[1];
    case "community.json":
      return /^(category|prompt|tags)\b/u.exec(path)?.[1];
    case "display.json": {
      const entry = /^(videos|cards)\[(\d+)\](?:\.(poster)\b)?/u.exec(path);
      if (entry?.[1] === "videos") return videoField(Number(entry[2]), entry[3] === undefined ? "" : ":poster");
      if (entry !== null) return cardField(Number(entry[2]));
      if (path.startsWith("cover.preview")) return "coverPreview";
      return /^(summary|cover|videos|cards)\b/u.exec(path)?.[1];
    }
  }
  if (display.cover?.poster === file) return "cover";
  if (display.cover?.preview === file) return "coverPreview";
  const video = display.videos?.findIndex(entry => entry.src === file || entry.poster === file) ?? -1;
  if (video >= 0) return videoField(video, display.videos![video]!.src === file ? "" : ":poster");
  const card = display.cards?.findIndex(entry => Object.values(entry.preview ?? {}).includes(file)) ?? -1;
  return card >= 0 ? cardField(card) : undefined;
}

/** Files under `media/` that the display document uses. Any other file there fails the check. */
export function mediaFiles(display: PackDisplayDraft): readonly string[] {
  return [
    display.cover?.poster,
    display.cover?.preview,
    ...(display.videos ?? []).flatMap(video => [video.src, video.poster]),
    ...(display.cards ?? []).flatMap(card => Object.values(card.preview ?? {}) as (string | undefined)[]),
  ].filter(path => path !== undefined);
}

/** A name no field uses yet, so that replacing one picture never changes another that shares its file. */
export function freeMediaName(stem: string, file: { readonly name?: string; readonly type: string }, display: PackDisplayDraft): string {
  const used = new Set(mediaFiles(display));
  const extension = /\.[^.]+$/u.exec(file.name ?? "")?.[0].toLowerCase() ?? `.${file.type.split("/")[1] ?? "bin"}`;
  let name = `${stem}${extension}`;
  for (let index = 2; used.has(`media/${name}`); index += 1) name = `${stem}-${index}${extension}`;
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
