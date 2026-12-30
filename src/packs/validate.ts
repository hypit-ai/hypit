import { readFile, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { resolvePackComponentEntry, resolveInsideDirectory, sha256File, packArchiveLimits, type BundledPackSpec } from "@hypit/application/node";
import { bindingValues, decodeCanvas, type CanvasDocument } from "@hypit/canvas";
import { parseProjectAssetOverrides, projectAssetOverridesFile } from "@hypit/media/asset";
import {
  collectNleProjectPackageSymbols,
  flattenNleAllItems,
  flattenNleAllTracks,
  indexNleProject,
  nleProjectDuration,
  readNleProject,
  rootNleComposition,
  type NleProject,
} from "@hypit/nle";
import type { LoadedPackComponents } from "@hypit/nle/pack/node";
import {
  checkPackCommunity,
  isValidPackComponentSlug,
  isValidRemotePackId,
  packComponentBrowserEntryCandidates,
  parsePackPackageName,
  type PackCardContents,
  type PackContentsFacts,
  type PackFieldProblem,
  type PackProjectFacts,
} from "@hypit/project";
import { fingerprintComponent, readComponentCode, readComponentImports } from "@hypit/project/node";
import type { LocalMediaToolchain } from "@hypit/render-local/media";
import { bundledPackageNames } from "./bundled.js";
import {
  checkDisplayDocument,
  checkManifestDocument,
  type CheckedPackCard,
  type CheckedPackDisplay,
  type PackMediaReference,
  type PackMediaUse,
} from "./documents.js";
import {
  classifyPackFile,
  isPackMediaKind,
  isPortablePackPath,
  packCanvasFile,
  packComponentOf,
  packDocumentFiles,
  packSkillFile,
  packTimelineFile,
  type PackFile,
  type PackFileKind,
} from "./files.js";
import { readPackMedia, readPackWaveform, type PackMediaFacts } from "./media.js";
import { errorText, PackProblemList } from "./problems.js";
import { decodePackText, findInstructionNotices, findPrivateText, isSvgText, type PackTextNotice } from "./text.js";

type PackFingerprint = { readonly kind: "component" | "asset"; readonly name: string; readonly sha256: string };

/** What was read from a Pack. The admin page shows `notices`, and `fingerprints` find copies of restricted content. */
export type ExtractedPackContents = PackContentsFacts & {
  readonly fingerprints: readonly PackFingerprint[];
  readonly notices: readonly PackTextNotice[];
};

export type PackInspection = {
  /** ID in `pack.json`, or the one it was submitted as. Undefined when neither is valid. */
  readonly packId: string | undefined;
  readonly problems: PackProblemList;
  /** The three documents as they are, or null when they are not JSON. */
  readonly manifest: unknown;
  readonly display: unknown;
  readonly community: unknown;
  readonly contents: ExtractedPackContents;
  readonly cards: readonly CheckedPackCard[];
  /** Files under `media/` that the display document uses. */
  readonly media: readonly PackMediaReference[];
};

export type InspectPackInput = {
  readonly directory: string;
  readonly files: readonly PackFile[];
  /** ID the Pack was submitted as. */
  readonly packId?: string;
  /** Not everyone may install the Pack, so its original assets are never shown. */
  readonly restricted: boolean;
  readonly engineVersion: string;
  readonly bundledPacks: readonly BundledPackSpec[];
  readonly tools: LocalMediaToolchain;
  readonly signal?: AbortSignal;
};

const maxTextBytes = 16 * 1024 * 1024;
/** Limit of the community for each of the three documents. */
const maxDocumentBytes = 512 * 1024;
const concurrency = 8;
const maxNotices = 500;

/** The lines a person has to read, those of the components first. A shortened list says so. */
function shownNotices(code: readonly PackTextNotice[], instructions: readonly PackTextNotice[]): readonly PackTextNotice[] {
  const all = [...code, ...instructions];
  if (all.length <= maxNotices) return all;
  const last = all[maxNotices - 1]!;
  return [...all.slice(0, maxNotices - 1), { ...last, text: `${all.length - maxNotices + 1} more lines are not listed here.` }];
}

const useLimits: Readonly<Record<PackMediaUse, { readonly bytes?: number; readonly seconds?: number }>> = {
  poster: { bytes: 1024 * 1024 },
  cover: { bytes: 5 * 1024 * 1024 },
  motion: { bytes: 5 * 1024 * 1024, seconds: 10 },
  video: {},
  audio: {},
};

/** Modules that only compute. The others reach files, the network or other processes, which a person has to look at. */
const harmlessModules = new Set([
  "assert", "buffer", "constants", "crypto", "events", "path", "perf_hooks", "querystring", "stream", "string_decoder", "timers", "url", "util", "zlib",
]);

export async function mapLimit<Item, Result>(
  items: readonly Item[],
  limit: number,
  run: (item: Item) => Promise<Result>,
): Promise<readonly Result[]> {
  const results = new Array<Result>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (let index = next++; index < items.length; index = next++) results[index] = await run(items[index]!);
  }));
  return results;
}

function megabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const atLine = (line: number) => (line === 0 ? "" : `line ${line}`);

/** Line in which a text names something in quotes, or 0. */
function lineOf(text: string, part: string): number {
  const quoted = ['"', "'", "`"].map(quote => text.indexOf(`${quote}${part}${quote}`)).filter(index => index >= 0);
  return quoted.length === 0 ? 0 : text.slice(0, Math.min(...quoted)).split("\n").length;
}

const isSvg = (path: string) => /\.svg$/iu.test(path);

/** What the parts of an inspection share. */
type Scope = {
  readonly input: InspectPackInput;
  /** Real path of the directory. */
  readonly directory: string;
  readonly problems: PackProblemList;
  readonly files: ReadonlyMap<string, PackFile>;
  /** Without the files that are not allowed. */
  readonly kinds: ReadonlyMap<string, PackFileKind>;
  /** Code, and the text files beside the folders. */
  readonly texts: ReadonlyMap<string, string>;
  /** Lines of components that import more than a harmless module. */
  readonly imports: PackTextNotice[];
};

function classifyFiles(input: InspectPackInput, problems: PackProblemList): ReadonlyMap<string, PackFileKind> {
  const { files } = input;
  const total = files.reduce((sum, file) => sum + file.bytes, 0);
  if (files.length > packArchiveLimits.files) problems.add("", "", `The Pack has ${files.length} files, at most ${packArchiveLimits.files} are allowed.`);
  if (total > packArchiveLimits.bytes) problems.add("", "", `The Pack has ${megabytes(total)}, at most ${megabytes(packArchiveLimits.bytes)} are allowed.`);
  const folded = new Map<string, string>();
  const kinds = new Map<string, PackFileKind>();
  for (const { path } of files) {
    const same = folded.get(path.toLowerCase());
    if (same !== undefined) problems.add(path, "", `The name differs from ${same} only in upper and lower case. Rename one of them.`);
    folded.set(path.toLowerCase(), path);
    if (!isPortablePackPath(path)) {
      problems.add(path, "", 'The name does not work everywhere. Avoid < > : " | ? * # % and \\, control characters, decomposed accents, a space at the start, a dot or a space at the end, and very long paths.');
    }
    const classified = classifyPackFile(path);
    if ("refused" in classified) problems.add(path, "", classified.refused);
    else kinds.set(path, classified.kind);
  }
  return kinds;
}

async function readTexts(input: InspectPackInput, kinds: ReadonlyMap<string, PackFileKind>, problems: PackProblemList): Promise<{
  readonly texts: ReadonlyMap<string, string>;
  readonly notices: PackTextNotice[];
}> {
  const texts = new Map<string, string>();
  const notices: PackTextNotice[] = [];
  for (const { path, address, bytes } of input.files) {
    const kind = kinds.get(path);
    const svg = kind === "image" && isSvg(path);
    if (kind !== "text" && kind !== "code" && !svg) continue;
    input.signal?.throwIfAborted();
    if (bytes > maxTextBytes) {
      problems.add(path, "", `The file has ${megabytes(bytes)}, at most ${megabytes(maxTextBytes)} are allowed for text.`);
      continue;
    }
    const raw = await readFile(address);
    const text = decodePackText(raw);
    if (text === undefined || (svg && !isSvgText(text))) {
      problems.add(path, "", svg ? "The file is not an SVG image." : "The file is not UTF-8 text. Only text, images, videos, audio and fonts are allowed here.");
      continue;
    }
    if (!path.includes("/") && path.endsWith(".json") && bytes >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
      problems.add(path, "", "The file starts with a byte order mark (BOM), which not every program can read. Save it as UTF-8 without one.");
    }
    for (const { line, message } of findPrivateText(text)) problems.add(path, `line ${line}`, message);
    if (path === packSkillFile || path.startsWith("agents/") || path.startsWith("references/")) {
      for (const notice of findInstructionNotices(path, text)) notices.push(notice);
    }
    if (kind === "code" || !path.includes("/")) texts.set(path, text);
  }
  return { texts, notices };
}

/** Reads one document that lies beside the folders. A missing one is not a problem here. */
function readDocument<Value>({ texts, problems }: Scope, file: string, read: (text: string) => Value): Value | undefined {
  const text = texts.get(file);
  if (text === undefined) return undefined;
  try {
    return read(text);
  } catch (error) {
    problems.add(file, "", errorText(error));
    return undefined;
  }
}

function parseJson(text: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`The file is not valid JSON. ${errorText(error)}`);
  }
  // The database of the community cannot store this character.
  if (/(?<!\\)(?:\\\\)*\\u0000/u.test(text)) throw new Error("The file contains the character U+0000. Remove it.");
  return value;
}

/** Reports a component that the Pack neither contains nor gets from Hypit. */
type CheckPackageName = (name: string, file: string, path: string) => void;

function packageNameCheck({ input, problems }: Scope, packId: string | undefined, components: ReadonlySet<string>): CheckPackageName {
  const bundledPackIds = new Set(input.bundledPacks.map(pack => pack.manifest.id));
  const bundledPackages = bundledPackageNames(input.bundledPacks);
  const rebuild = "Build the Pack again with `hypit pack build`, which copies it.";
  return (name, file, path) => {
    if (bundledPackages.has(name)) return;
    const parsed = parsePackPackageName(name);
    if (parsed === undefined) {
      problems.add(file, path, name.startsWith("local/")
        ? `"${name}" exists only in the project where it was made. ${rebuild}`
        : `"${name}" comes from an npm package, which a Pack cannot use. Move its code into components/.`);
    } else if (parsed.packId === packId || packId === undefined) {
      if (!components.has(parsed.slug)) problems.add(file, path, `"${name}" is used, but components/${parsed.slug} is not in the Pack.`);
    } else {
      problems.add(file, path, bundledPackIds.has(parsed.packId)
        ? `"${name}" is not one of the components that come with Hypit.`
        : `"${name}" belongs to another Pack. ${rebuild}`);
    }
  };
}

type PackComponent = {
  readonly name: string;
  readonly entry: string;
  /** Undefined for a component that is a single file. */
  readonly folder: string | undefined;
  readonly code: readonly string[];
};

function findComponents({ directory, files, kinds, texts, problems }: Scope): {
  /** Every name under `components/`, also of components with problems. */
  readonly names: ReadonlySet<string>;
  readonly components: readonly PackComponent[];
} {
  const byName = new Map<string, string[]>();
  for (const path of files.keys()) {
    const name = packComponentOf(path);
    if (name !== undefined) byName.set(name, [...(byName.get(name) ?? []), path]);
  }
  const components: PackComponent[] = [];
  for (const [name, paths] of byName) {
    const single = paths.filter(path => path.split("/").length === 2);
    const folder = single.length < paths.length ? `components/${name}` : undefined;
    const at = folder ?? single[0]!;
    if (!isValidPackComponentSlug(name)) {
      problems.add(at, "", "The name of a component consists of lower case letters, digits, dots, hyphens and underscores.");
      continue;
    }
    if (single.length + (folder === undefined ? 0 : 1) > 1) {
      problems.add(at, "", `There are several components with the name "${name}".`);
      continue;
    }
    const entry = folder === undefined ? join(directory, single[0]!) : resolvePackComponentEntry(join(directory, folder));
    if (entry === undefined) {
      problems.add(at, "", "The component has no entry file. It needs hypit.ts, hypit.js, index.ts or index.js.");
      continue;
    }
    components.push({ name, entry, folder, code: paths.filter(path => texts.has(path) && kinds.get(path) === "code") });
  }
  return { names: new Set(byName.keys()), components };
}

/** Rules for the code of a component that can be checked without running it. */
async function checkComponentCode(scope: Scope, component: PackComponent, checkPackageName: CheckPackageName): Promise<void> {
  const { directory, files, texts, problems, imports } = scope;
  const { folder, code } = component;
  const imported = new Map<string, Set<string>>();
  for (const { file, specifier, kind } of await readComponentImports({
    root: directory, directory: folder === undefined ? undefined : join(directory, folder), files: code,
  })) {
    const line = lineOf(texts.get(file) ?? "", specifier);
    const refuse = (message: string) => problems.add(file, atLine(line), message);
    switch (kind) {
      case "sdk":
        break;
      case "builtin":
        if (!harmlessModules.has(specifier.replace(/^node:/u, "").split("/")[0]!)) imports.push({ file, line, text: `import "${specifier}"` });
        break;
      case "package": {
        const name = specifier.split("/").slice(0, 2).join("/");
        const isComponent = parsePackPackageName(name) !== undefined;
        if (isComponent) imported.set(file, (imported.get(file) ?? new Set()).add(name));
        refuse(specifier.startsWith("@hypit/")
          ? `The component imports "${specifier}". Of Hypit it may only use @hypit/sdk.`
          : `The component imports the ${isComponent ? "component" : "npm package"} "${specifier}". Copy the code it needs into the component.`);
        break;
      }
      case "outside":
        refuse(`The component imports "${specifier}", which is outside its folder. Move the file into the component.`);
        break;
      case "url":
        refuse(`The component imports code from "${specifier}". Copy the code into the component.`);
        break;
    }
  }
  for (const file of code) {
    const text = texts.get(file)!;
    const facts = await readComponentCode(file, text);
    if (facts === undefined) continue;
    for (const api of facts.pageApis) {
      problems.add(file, atLine(text.split("\n").findIndex(entry => entry.includes(api)) + 1),
        `The component uses "${api}" of a web page. Components draw in a Worker, which does not have it.`);
    }
    for (const asset of facts.defaultAssets) {
      if (!files.has(`assets/${asset}`)) problems.add(file, atLine(lineOf(text, asset)), `The default asset assets/${asset} is not in the Pack.`);
    }
    for (const used of facts.packages) {
      if (!imported.get(file)?.has(used)) checkPackageName(used, file, atLine(lineOf(text, used)));
    }
  }
}

async function fingerprintComponents(directory: string, packId: string, components: readonly PackComponent[]): Promise<readonly PackFingerprint[]> {
  const fingerprints: PackFingerprint[] = [];
  const slugs = components.map(component => component.name);
  for (const { name, entry, folder } of components) {
    const browserEntry = folder === undefined ? undefined : packComponentBrowserEntryCandidates
      .map(path => resolveInsideDirectory(join(directory, folder), path))
      .find(path => path !== undefined);
    const sha256 = await fingerprintComponent({ entry, ...(browserEntry === undefined ? {} : { browserEntry }), packId, slugs });
    if (sha256 !== undefined) fingerprints.push({ kind: "component", name, sha256 });
  }
  return fingerprints;
}

/** Media that a canvas uses. Results of past generations do not count, because a Pack does not contain them. */
export function canvasMediaPaths(canvas: CanvasDocument): readonly string[] {
  return [...new Set(canvas.nodes.flatMap(node => ("recipe" in node
    ? Object.values(node.recipe.inputs).flatMap(bindingValues).flatMap(value => ("media" in value ? [value.media.path] : []))
    : [node.media.path])))];
}

function timelineFacts(timeline: NleProject): Omit<PackProjectFacts, "canvasNodeCount"> {
  const root = rootNleComposition(timeline);
  const { ticks, timeBase } = nleProjectDuration(timeline);
  return {
    width: root.picture.canvas.width,
    height: root.picture.canvas.height,
    durationSeconds: Math.round(Number(ticks) * timeBase.numerator / timeBase.denominator * 1000) / 1000,
    trackCount: flattenNleAllTracks(root).length,
  };
}

/** Checks the timeline, the canvas and the asset overrides, and says what kind of project they make. */
function checkProjectDocuments(scope: Scope, checkPackageName: CheckPackageName): PackProjectFacts | null {
  const { files, problems } = scope;
  const requireAssets = (paths: Iterable<string>, file: string) => {
    for (const path of paths) if (!files.has(path)) problems.add(file, "", `${path} is used, but it is not in the Pack.`);
  };
  const timeline = readDocument(scope, packTimelineFile, text => {
    const project = readNleProject(text);
    return { project, facts: timelineFacts(project) };
  });
  if (timeline !== undefined) {
    const { project } = timeline;
    for (const name of new Set(collectNleProjectPackageSymbols(project).map(symbol => symbol.package))) checkPackageName(name, packTimelineFile, "");
    requireAssets(indexNleProject(project).assetPaths(), packTimelineFile);
    if (flattenNleAllItems(rootNleComposition(project)).length === 0) problems.add(packTimelineFile, "", "The timeline is empty.");
  }
  const canvas = readDocument(scope, packCanvasFile, decodeCanvas);
  if (canvas !== undefined) {
    requireAssets(canvasMediaPaths(canvas), packCanvasFile);
    if (Object.keys(canvas.results).length > 0) problems.add(packCanvasFile, "results", "The canvas still has generation results. `hypit pack build` removes them.");
  }
  const overrides = readDocument(scope, projectAssetOverridesFile, parseProjectAssetOverrides);
  if (overrides !== undefined) requireAssets(Object.keys(overrides.overrides), projectAssetOverridesFile);
  if (timeline === undefined && canvas === undefined) return null;
  return {
    ...(timeline?.facts ?? { width: null, height: null, durationSeconds: null, trackCount: null }),
    canvasNodeCount: canvas?.nodes.length ?? null,
  };
}

/** Opens every image, video and audio file, and checks those that the community shows for their size and length. */
async function openMedia({ input, kinds, problems }: Scope, references: readonly PackMediaReference[]): Promise<ReadonlyMap<string, PackMediaFacts>> {
  const { signal, tools } = input;
  const media = input.files.flatMap(file => {
    const kind = kinds.get(file.path);
    return isPackMediaKind(kind) && !isSvg(file.path) ? [{ ...file, kind }] : [];
  });
  const read = await mapLimit(media, concurrency, async ({ address, kind }) => {
    signal?.throwIfAborted();
    return await readPackMedia(address, kind, tools, signal);
  });
  const opened = new Map<string, PackMediaFacts>();
  for (const [index, { path, kind }] of media.entries()) {
    const facts = read[index];
    if (facts === undefined) problems.add(path, "", `The file cannot be opened as ${kind === "image" ? "an image" : kind === "video" ? "a video" : "audio"}.`);
    else opened.set(path, facts);
  }
  const sizes = new Map(media.map(({ path, bytes }) => [path, bytes]));
  for (const { file, use } of references) {
    const facts = opened.get(file);
    if (facts === undefined) continue;
    if (kinds.get(file) === "video" && !facts.picture) problems.add(file, "", "The video has no picture.");
    const limit = useLimits[use];
    const bytes = sizes.get(file)!;
    if (limit.bytes !== undefined && bytes > limit.bytes) {
      problems.add(file, "", `The file has ${megabytes(bytes)}. A preview may have at most ${megabytes(limit.bytes)}.`);
    }
    if (limit.seconds !== undefined && facts.durationSeconds !== undefined && facts.durationSeconds > limit.seconds + 0.05) {
      problems.add(file, "", `The video lasts ${facts.durationSeconds.toFixed(1)} seconds. A preview may last at most ${limit.seconds}.`);
    }
  }
  return opened;
}

/** SHA-256 of the images, videos and sounds in `assets/`. Fonts and LUTs are shared by many Packs, so they say nothing. */
async function fingerprintAssets({ input, kinds }: Scope): Promise<readonly PackFingerprint[]> {
  const assets = input.files.filter(({ path }) => path.startsWith("assets/") && isPackMediaKind(kinds.get(path)));
  return await mapLimit(assets, concurrency, async ({ path, address }) => {
    input.signal?.throwIfAborted();
    return { kind: "asset" as const, name: path.slice("assets/".length), sha256: await sha256File(address) };
  });
}

/** The previews of a restricted Pack are public, so none of them may be a file that only its users get. */
async function checkRestrictedPreviews(scope: Scope, display: CheckedPackDisplay): Promise<void> {
  const { input, files, problems } = scope;
  const originals = new Map((await mapLimit(input.files.filter(({ path }) => path.startsWith("assets/")), concurrency, async ({ path, address }) => (
    [await sha256File(address), path] as const))));
  for (const card of display.cards.filter(entry => entry.kind === "asset")) {
    for (const { file, path } of display.media.filter(entry => entry.path.startsWith(`cards[${card.index}].preview.`))) {
      const original = originals.get(await sha256File(files.get(file)!.address));
      if (original !== undefined) {
        problems.add(packDocumentFiles.display, path, `${file} is the same file as ${original}. Everyone can see a preview, so make a shorter or smaller one.`);
      }
    }
  }
}

/** Length and waveform of the files that cards show. The category of an Offering is known once the components run. */
async function readCardFacts(
  { input, files, problems }: Scope,
  cards: readonly CheckedPackCard[],
  opened: ReadonlyMap<string, PackMediaFacts>,
): Promise<Readonly<Record<string, PackCardContents>>> {
  const known: Record<string, PackCardContents> = {};
  for (const card of cards) {
    known[card.id] = {};
    const facts = card.kind === "asset" ? opened.get(card.file) : undefined;
    if (card.kind !== "asset" || facts === undefined) continue;
    if (card.assetKind === "video" && !facts.picture) problems.add(card.file, "", "The video has no picture.");
    const durationSeconds = facts.durationSeconds === undefined ? undefined : Math.round(facts.durationSeconds * 1000) / 1000;
    const waveform = card.assetKind !== "audio" || durationSeconds === undefined
      ? undefined
      : await readPackWaveform(files.get(card.file)!.address, durationSeconds, input.tools, input.signal);
    if (card.assetKind === "audio" && waveform === undefined) problems.add(card.file, "", "The audio cannot be read to its end.");
    known[card.id] = {
      ...(card.assetKind === "audio" ? { category: "audio" as const } : {}),
      ...(durationSeconds === undefined ? {} : { durationSeconds }),
      ...(waveform === undefined ? {} : { waveform }),
    };
  }
  return known;
}

/**
 * Checks everything about a Pack that can be read without running its code, and extracts what the community and the
 * editor show about it. The local command and the server use this function, so both report the same problems.
 */
export async function inspectPack(input: InspectPackInput): Promise<PackInspection> {
  const problems = new PackProblemList();
  const kinds = classifyFiles(input, problems);
  const { texts, notices } = await readTexts(input, kinds, problems);
  const files = new Map(input.files.map(file => [file.path, file]));
  const directory = await realpath(input.directory);
  const scope: Scope = { input, directory, problems, files, kinds, texts, imports: [] };

  for (const file of Object.values(packDocumentFiles)) {
    const bytes = files.get(file)?.bytes;
    if (bytes === undefined) problems.add(file, "", "The file is missing.");
    else if (bytes > maxDocumentBytes) problems.add(file, "", "The file may have at most 512 KB.");
  }
  const [manifest, display, community] = [packDocumentFiles.manifest, packDocumentFiles.display, packDocumentFiles.community]
    .map(file => readDocument(scope, file, parseJson));
  const writtenId = (manifest as { readonly id?: unknown } | null | undefined)?.id;
  const packId = input.packId ?? (typeof writtenId === "string" && isValidRemotePackId(writtenId) ? writtenId : undefined);
  const report = (file: string, found: readonly PackFieldProblem[]) => { for (const { path, message } of found) problems.add(file, path, message); };
  if (manifest !== undefined) {
    report(packDocumentFiles.manifest, checkManifestDocument(manifest, {
      ...(packId === undefined ? {} : { packId }),
      engineVersion: input.engineVersion,
      bundledPackIds: new Set(input.bundledPacks.map(pack => pack.manifest.id)),
    }));
  }
  if (community !== undefined) report(packDocumentFiles.community, checkPackCommunity(community));

  const { names, components } = findComponents(scope);
  const checkPackageName = packageNameCheck(scope, packId, new Set(components.map(component => component.name)));
  for (const component of components) {
    input.signal?.throwIfAborted();
    await checkComponentCode(scope, component, checkPackageName);
  }
  const project = checkProjectDocuments(scope, checkPackageName);
  const hasTimeline = files.has(packTimelineFile);
  if (names.size === 0 && !hasTimeline && ![...kinds].some(([path, kind]) => path.startsWith("assets/") && kind !== "text")) {
    problems.add("", "", "The Pack needs a timeline, a component or an asset.");
  }

  const shown: CheckedPackDisplay = display === undefined
    ? { problems: [], media: [], cards: [] }
    : checkDisplayDocument(display, { packId, files, components: names, hasTimeline, restricted: input.restricted });
  report(packDocumentFiles.display, shown.problems);
  if (display !== undefined) {
    const used = new Set(shown.media.map(entry => entry.file));
    for (const path of kinds.keys()) {
      if (path.startsWith("media/") && !used.has(path)) problems.add(path, "", "display.json does not use this file. Remove it.");
    }
  }
  const opened = await openMedia(scope, shown.media);
  if (input.restricted) await checkRestrictedPreviews(scope, shown);
  const cards = await readCardFacts(scope, shown.cards, opened);

  return {
    packId,
    problems,
    manifest: manifest ?? null,
    display: display ?? null,
    community: community ?? null,
    contents: {
      hasTimeline,
      hasComponents: components.length > 0,
      hasSkill: files.has(packSkillFile),
      hasAgentFiles: [...files.keys()].some(path => path.startsWith("agents/") || path.startsWith("references/")),
      project,
      cards,
      fingerprints: [
        ...(packId === undefined ? [] : await fingerprintComponents(directory, packId, components)),
        ...await fingerprintAssets(scope),
      ],
      notices: shownNotices(scope.imports, notices),
    },
    cards: shown.cards,
    media: shown.media,
  };
}

/**
 * Adds what is known once the components have run: errors of the compiler, cards that show no Offering, and the
 * category of each card. On the server HypiHub combines the two results.
 */
export function addLoadedComponents(inspection: PackInspection, loaded: LoadedPackComponents): ExtractedPackContents {
  const { problems, contents, cards } = inspection;
  const reported = problems.list();
  for (const problem of loaded.problems) {
    // The compiler repeats an import that was refused already.
    const unresolved = /^Could not resolve "([^"]+)"/u.exec(problem.message)?.[1];
    if (unresolved !== undefined && reported.some(entry => entry.file === problem.file && entry.message.includes(`"${unresolved}"`))) continue;
    problems.add(problem.file, problem.path, problem.message);
  }
  const categories = new Map(loaded.offerings.map(entry => [`${entry.package}#${entry.offering}`, entry.category]));
  const broken = new Set(loaded.problems.map(problem => packComponentOf(problem.file) ?? basename(problem.file)));
  const known: Record<string, PackCardContents> = { ...contents.cards };
  for (const card of cards) {
    if (card.kind !== "offering") continue;
    const category = categories.get(`${card.package}#${card.offering}`);
    if (category !== undefined) known[card.id] = { category };
    else if (!broken.has(parsePackPackageName(card.package)!.slug)) {
      problems.add(packDocumentFiles.display, `cards[${card.index}].offering`, `${card.package} has no Offering "${card.offering}".`);
    }
  }
  return { ...contents, cards: known };
}
