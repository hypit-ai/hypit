import { readFile, realpath } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import {
  checkPackCommunity,
  isValidRemotePackId,
  type PackCardContents,
  type PackContentsFacts,
  type PackFieldProblem,
  type PackOffering,
  type PackProjectFacts,
} from "@hypit/application";
import { packArchiveLimits, packOriginFile, parsePackOrigin, sha256File } from "@hypit/application/node";
import { bindingValues, decodeCanvas, type CanvasDocument } from "@hypit/canvas";
import { parseProjectAssetOverrides, projectAssetOverridesFile } from "@hypit/media/asset";
import {
  collectNleProjectComponents,
  flattenNleAllItems,
  flattenNleAllTracks,
  indexNleProject,
  nleProjectDuration,
  readNleProject,
  rootNleComposition,
  type NleProject,
} from "@hypit/nle";
import { builtinComponents, builtinFolders, isUnchangedBuiltin, type LoadedPackComponents } from "@hypit/nle/pack/node";
import {
  discoverProjectComponents,
  fingerprintComponent,
  readComponentCode,
  readComponentImports,
  type DiscoveredProjectComponent,
} from "@hypit/project/node";
import type { LocalMediaToolchain } from "@hypit/render-local/media";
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
  offeringCoverKind,
  packCanvasFile,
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
  /** Files that the community shows: those that the display document names and the covers of the Offerings. */
  readonly media: readonly PackMediaReference[];
};

export type InspectPackInput = {
  readonly directory: string;
  readonly files: readonly PackFile[];
  /** ID the Pack was submitted as. */
  readonly packId?: string;
  /** Not everyone may download the Pack, so its original assets are never shown. */
  readonly restricted: boolean;
  readonly engineVersion: string;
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

/** A component of the Pack that is not an unchanged copy of one that comes with Hypit. */
type PackComponent = DiscoveredProjectComponent & {
  /** Folder in the Pack, such as `components/caption`. */
  readonly folder: string;
  readonly code: readonly string[];
};

/** Finds the components and reports everything that keeps a project from finding them. */
async function findComponents({ directory, files, kinds, texts, problems }: Scope): Promise<{
  /** Every component in the Pack, unchanged copies included. */
  readonly names: ReadonlySet<string>;
  readonly components: readonly PackComponent[];
}> {
  const root = join(directory, "components");
  const diagnostics: Parameters<typeof discoverProjectComponents>[1] = [];
  const found = await discoverProjectComponents(root, diagnostics);
  for (const { path, message } of diagnostics) problems.add(path, "", message);
  const [shipped, folders] = await Promise.all([builtinComponents(), builtinFolders()]);
  const components: PackComponent[] = [];
  for (const component of found) {
    const { componentName: name, relativePath: folder } = component;
    if (component.sourceKind === "file") {
      problems.add(folder, "", `A component of a Pack is a folder. Move the code to components/${name}/index${extname(folder)}, or build the Pack again with \`hypit pack build\`.`);
      continue;
    }
    // A new project gets the components of Hypit too, which would not be found inside or below this one.
    const above = [...shipped.keys()].find(entry => name.startsWith(`${entry}/`));
    if (folders.has(name) || above !== undefined) {
      problems.add(folder, "", `The component cannot be ${above === undefined ? `in the place of the folder ${name}/` : `inside "${above}"`}, which comes with Hypit. Give it another path.`);
      continue;
    }
    if (await isUnchangedBuiltin(component)) continue;
    components.push({ ...component, folder, code: [...files.keys()].filter(path => path.startsWith(`${folder}/`) && texts.has(path) && kinds.get(path) === "code") });
  }
  return { names: new Set(found.map(component => component.componentName)), components };
}

/** Rules for the code of a component that can be checked without running it. */
async function checkComponentCode({ directory, files, texts, problems, imports }: Scope, { folder, code }: PackComponent): Promise<void> {
  for (const { file, specifier, kind } of await readComponentImports({ root: directory, directory: join(directory, folder), files: code })) {
    const line = lineOf(texts.get(file) ?? "", specifier);
    const refuse = (message: string) => problems.add(file, atLine(line), message);
    switch (kind) {
      case "sdk":
        break;
      case "builtin":
        if (!harmlessModules.has(specifier.replace(/^node:/u, "").split("/")[0]!)) imports.push({ file, line, text: `import "${specifier}"` });
        break;
      case "package":
        refuse(specifier.startsWith("@hypit/")
          ? `The component imports "${specifier}". Of Hypit it may only use @hypit/sdk.`
          : `The component imports the npm package "${specifier}". Copy the code it needs into the component.`);
        break;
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
  }
}

/** The covers of the Offerings, which the community shows. Files that no Offering uses are reported. */
async function findCovers({ files, problems }: Scope, components: readonly PackComponent[]): Promise<readonly PackMediaReference[]> {
  const covers: PackMediaReference[] = [];
  for (const { folder } of components) {
    const inside = [...files.keys()].filter(path => path.startsWith(`${folder}/offerings/`) && path.split("/").length === folder.split("/").length + 2);
    const names = new Set<string>();
    for (const path of inside.filter(entry => entry.endsWith(".json"))) {
      names.add(path.slice(0, -".json".length));
      // Whether the document is right shows when the component is loaded.
      const preset = await readFile(files.get(path)!.address, "utf8").then(text => JSON.parse(text) as unknown).catch(() => undefined);
      for (const field of ["poster", "motion"]) {
        const named = (preset as Readonly<Record<string, unknown>> | null | undefined)?.[field];
        if (typeof named === "string") names.add(`${folder}/offerings/${named}`);
      }
    }
    for (const file of inside) {
      const use = offeringCoverKind(file);
      if (use === undefined) continue;
      if (names.has(file) || names.has(file.slice(0, -extname(file).length))) covers.push({ file, use, path: "" });
      else problems.add(file, "", `No Offering uses this file. Name it like an Offering, or add ${basename(file, extname(file))}.json.`);
    }
  }
  return covers;
}

let shippedFingerprints: Promise<ReadonlySet<string>> | undefined;

/** Fingerprints of the components that come with Hypit. Everybody has them, so finding them in two Packs says nothing. */
function builtinFingerprints(): Promise<ReadonlySet<string>> {
  shippedFingerprints ??= builtinComponents().then(async shipped => new Set((await mapLimit([...shipped.values()], concurrency, fingerprint))
    .flatMap(entry => entry ?? [])));
  return shippedFingerprints;
}

function fingerprint({ entryFile, browserEntryFile }: DiscoveredProjectComponent): Promise<string | undefined> {
  return fingerprintComponent({ entry: entryFile, ...(browserEntryFile === undefined ? {} : { browserEntry: browserEntryFile }) });
}

async function fingerprintComponents(components: readonly PackComponent[]): Promise<readonly PackFingerprint[]> {
  if (components.length === 0) return [];
  const common = await builtinFingerprints();
  const hashes = await mapLimit(components, concurrency, fingerprint);
  return components.flatMap(({ componentName: name }, index): readonly PackFingerprint[] => {
    const sha256 = hashes[index];
    return sha256 === undefined || common.has(sha256) ? [] : [{ kind: "component", name, sha256 }];
  });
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
async function checkProjectDocuments(scope: Scope, components: ReadonlySet<string>): Promise<PackProjectFacts | null> {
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
    const shipped = await builtinComponents();
    for (const name of collectNleProjectComponents(project)) {
      if (!components.has(name) && !shipped.has(name)) problems.add(packTimelineFile, "", `"${name}" is used, but components/${name} is not in the Pack.`);
    }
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
async function checkRestrictedPreviews(scope: Scope, previews: readonly PackMediaReference[]): Promise<void> {
  const { input, files, problems } = scope;
  const originals = new Map((await mapLimit(input.files.filter(({ path }) => path.startsWith("assets/")), concurrency, async ({ path, address }) => (
    [await sha256File(address), path] as const))));
  for (const { file, path } of previews) {
    const original = originals.get(await sha256File(files.get(file)!.address));
    if (original !== undefined) {
      problems.add(path === "" ? file : packDocumentFiles.display, path, `${file} is the same file as ${original}. Everyone can see a preview, so make a shorter or smaller one.`);
    }
  }
}

/** Length and waveform of the assets that cards show. */
async function readCardFacts(
  { input, files, problems }: Scope,
  cards: readonly CheckedPackCard[],
  opened: ReadonlyMap<string, PackMediaFacts>,
): Promise<Readonly<Record<string, PackCardContents>>> {
  const known: Record<string, PackCardContents> = {};
  for (const card of cards) {
    known[card.id] = {};
    const facts = opened.get(card.file);
    if (facts === undefined) continue;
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
    }));
  }
  if (community !== undefined) report(packDocumentFiles.community, checkPackCommunity(community));

  const { names, components } = await findComponents(scope);
  for (const component of components) {
    input.signal?.throwIfAborted();
    await checkComponentCode(scope, component);
    const origin = `${component.folder}/${packOriginFile}`;
    if (files.has(origin) && parsePackOrigin(await readFile(files.get(origin)!.address, "utf8")) === undefined) {
      problems.add(origin, "", "Hypit writes this file itself, and this is not one it wrote. Remove it.");
    }
  }
  const covers = await findCovers(scope, components);
  const project = await checkProjectDocuments(scope, names);
  const hasTimeline = files.has(packTimelineFile);
  if (names.size === 0 && !hasTimeline && ![...kinds].some(([path, kind]) => path.startsWith("assets/") && kind !== "text")) {
    problems.add("", "", "The Pack needs a timeline, a component or an asset.");
  }

  const shown: CheckedPackDisplay = display === undefined
    ? { problems: [], media: [], cards: [] }
    : checkDisplayDocument(display, { packId, files, hasTimeline, restricted: input.restricted });
  report(packDocumentFiles.display, shown.problems);
  if (display !== undefined) {
    const used = new Set(shown.media.map(entry => entry.file));
    for (const path of kinds.keys()) {
      if (path.startsWith("media/") && !used.has(path)) problems.add(path, "", "display.json does not use this file. Remove it.");
    }
  }
  const media = [...shown.media, ...covers];
  const opened = await openMedia(scope, media);
  if (input.restricted) await checkRestrictedPreviews(scope, media.filter(({ path }) => path === "" || path.startsWith("cards[")));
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
        ...await fingerprintComponents(components),
        ...await fingerprintAssets(scope),
      ],
      notices: shownNotices(scope.imports, notices),
    },
    cards: shown.cards,
    media,
  };
}

/** ID of the card that the community makes from an Offering. */
export function offeringCardId({ component, offering }: Pick<PackOffering, "component" | "offering">): string {
  return `${component}#${offering}`;
}

/**
 * Adds what is known once the components have run: errors of the compiler, and the category of each Offering that the
 * community shows. On the server HypiHub combines the two results.
 */
export function addLoadedComponents(inspection: PackInspection, loaded: LoadedPackComponents): ExtractedPackContents {
  const { problems, contents } = inspection;
  const reported = problems.list();
  for (const problem of loaded.problems) {
    // The compiler repeats an import that was refused already.
    const unresolved = /^Could not resolve "([^"]+)"/u.exec(problem.message)?.[1];
    if (unresolved !== undefined && reported.some(entry => entry.file === problem.file && entry.message.includes(`"${unresolved}"`))) continue;
    // A missing file may already be known from the code.
    const missing = /assets\/\S+(?=, which is not in the Pack)/u.exec(problem.message)?.[0];
    if (missing !== undefined && reported.some(entry => entry.file.startsWith(`${problem.file}/`) && entry.message.includes(missing))) continue;
    problems.add(problem.file, problem.path, problem.message);
  }
  return {
    ...contents,
    cards: {
      ...contents.cards,
      ...Object.fromEntries(loaded.offerings.filter(entry => entry.poster !== undefined).map(entry => [offeringCardId(entry), { category: entry.category }])),
    },
  };
}
