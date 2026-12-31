import { readFile, realpath } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import {
  isValidRemotePackId,
  type PackAssetKind,
  type PackContentsFacts,
  type PackFieldProblem,
  type PackInspectAsset,
  type PackProjectFacts,
} from "@hypit/application";
import { packArchiveLimits, sha256File } from "@hypit/application/node";
import { bindingValues, decodeCanvas, type CanvasDocument } from "@hypit/canvas";
import {
  parseProjectAssetOverrides,
  projectAssetOverridesFile,
  type ProjectAssetMetadata,
} from "@hypit/media/asset";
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
import { checkManifestDocument } from "./documents.js";
import {
  classifyPackFile,
  isPackMediaKind,
  isPortablePackPath,
  offeringCoverKind,
  packCanvasFile,
  packManifestFile,
  packSkillFile,
  packTimelineFile,
  shownAssetExtensions,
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
  /** `pack.json` as parsed JSON, or null when missing/unparseable. */
  readonly manifest: unknown;
  readonly contents: ExtractedPackContents;
};

export type InspectPackInput = {
  readonly directory: string;
  readonly files: readonly PackFile[];
  /** ID the Pack was submitted as. */
  readonly packId?: string;
  readonly tools: LocalMediaToolchain;
  readonly signal?: AbortSignal;
};

const maxTextBytes = 16 * 1024 * 1024;
/** Limit of the community for `pack.json`. */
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

const offeringCoverLimits: Readonly<Record<"poster" | "motion", { readonly bytes: number; readonly seconds?: number }>> = {
  poster: { bytes: 1024 * 1024 },
  motion: { bytes: 5 * 1024 * 1024, seconds: 10 },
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
const isAgentDoc = (path: string) =>
  /^(?:agents|references)\//u.test(path) || /(?:^|\/)(?:SKILL|AGENTS|CLAUDE|GEMINI)\.md$/iu.test(path);

/** Human-readable display title derived from a filename under `assets/`. */
function assetTitleFromPath(relPath: string): string {
  const stem = basename(relPath, extname(relPath));
  const cleaned = stem.replace(/[_-]+/gu, " ").replace(/\s+/gu, " ").trim();
  return cleaned.length > 0 ? cleaned.slice(0, 160) : basename(relPath).slice(0, 160);
}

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
    if (isAgentDoc(path)) {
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
      problems.add(folder, "", `A component of a Pack is a folder. Move the code to components/${name}/index${extname(folder)}.`);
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
      if (!files.has(asset)) problems.add(file, atLine(lineOf(text, asset)), `The default asset ${asset} is not in the Pack.`);
    }
  }
}

type OfferingCoverRef = { readonly file: string; readonly use: "poster" | "motion" };

/** The covers of the Offerings, which the community shows. Files that no Offering uses are reported. */
async function findCovers({ files, problems }: Scope, components: readonly PackComponent[]): Promise<readonly OfferingCoverRef[]> {
  const covers: OfferingCoverRef[] = [];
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
      if (names.has(file) || names.has(file.slice(0, -extname(file).length))) covers.push({ file, use });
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

/** Checks the timeline, the canvas and `assets.json`, returning project facts and parsed asset metadata. */
async function checkProjectDocuments(scope: Scope, components: ReadonlySet<string>): Promise<{
  readonly project: PackProjectFacts | null;
  readonly assetMetadata: Readonly<Record<string, ProjectAssetMetadata>> | undefined;
}> {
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
    if (Object.keys(canvas.results).length > 0) problems.add(packCanvasFile, "results", "The canvas still has generation results. Omit the results from the distribution copy.");
  }
  const assetDoc = readDocument(scope, projectAssetOverridesFile, parseProjectAssetOverrides);
  if (assetDoc !== undefined) {
    for (const path of Object.keys(assetDoc.overrides)) {
      if (!path.startsWith("assets/") || !files.has(path)) {
        problems.add(projectAssetOverridesFile, "", `${path} is used, but it is not an asset in the Pack.`);
      }
    }
    if (assetDoc.metadata !== undefined) {
      for (const path of Object.keys(assetDoc.metadata)) {
        if (!path.startsWith("assets/") || !files.has(path)) {
          problems.add(projectAssetOverridesFile, `metadata.${path}`, `${path} is named in metadata, but it is not an asset in the Pack.`);
        }
      }
    }
  }
  const project = timeline === undefined && canvas === undefined
    ? null
    : {
      ...(timeline?.facts ?? { width: null, height: null, durationSeconds: null, trackCount: null }),
      canvasNodeCount: canvas?.nodes.length ?? null,
    };
  return { project, assetMetadata: assetDoc?.metadata };
}

/** Opens every image, video and audio file inside the Pack, and enforces Offering cover limits. */
async function openMedia({ input, kinds, problems }: Scope, covers: readonly OfferingCoverRef[]): Promise<ReadonlyMap<string, PackMediaFacts>> {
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
  for (const { file, use } of covers) {
    const facts = opened.get(file);
    if (facts === undefined) continue;
    if (kinds.get(file) === "video" && !facts.picture) problems.add(file, "", "The video has no picture.");
    const limit = offeringCoverLimits[use];
    const bytes = sizes.get(file)!;
    if (bytes > limit.bytes) {
      problems.add(file, "", `The file has ${megabytes(bytes)}. An Offering preview may have at most ${megabytes(limit.bytes)}.`);
    }
    if (limit.seconds !== undefined && facts.durationSeconds !== undefined && facts.durationSeconds > limit.seconds + 0.05) {
      problems.add(file, "", `The video lasts ${facts.durationSeconds.toFixed(1)} seconds. An Offering preview may last at most ${limit.seconds}.`);
    }
  }
  return opened;
}

/** Extracts showable images, videos and sounds under `assets/` (excluding SVG, fonts, LUTs) for PackDetail display. */
async function extractShowableAssets(
  { input, kinds }: Scope,
  opened: ReadonlyMap<string, PackMediaFacts>,
  assetMetadata: Readonly<Record<string, ProjectAssetMetadata>> | undefined,
): Promise<readonly PackInspectAsset[]> {
  const candidates = input.files.flatMap(file => {
    if (!file.path.startsWith("assets/")) return [];
    const kind = kinds.get(file.path);
    if (!isPackMediaKind(kind) || !shownAssetExtensions.has(extname(file.path).toLowerCase())) return [];
    const facts = opened.get(file.path);
    if (facts === undefined) return [];
    if (kind === "video" && !facts.picture) return [];
    return [{ file, kind: kind as PackAssetKind, facts }];
  });
  return await mapLimit(candidates, concurrency, async ({ file, kind, facts }) => {
    input.signal?.throwIfAborted();
    const durationSeconds = kind === "image" || facts.durationSeconds === undefined
      ? undefined
      : Math.round(facts.durationSeconds * 1000) / 1000;
    const waveform = kind === "audio" && durationSeconds !== undefined
      ? await readPackWaveform(file.address, durationSeconds, input.tools, input.signal)
      : undefined;
    const title = assetMetadata?.[file.path]?.title ?? assetTitleFromPath(file.path);
    return {
      path: file.path,
      kind,
      title,
      bytes: file.bytes,
      ...(durationSeconds === undefined ? {} : { durationSeconds }),
      ...(waveform === undefined || waveform.length === 0 ? {} : { waveform }),
    };
  });
}

/** SHA-256 of the images, videos and sounds in `assets/`. Fonts and LUTs are shared by many Packs, so they say nothing. */
async function fingerprintAssets({ input, kinds }: Scope): Promise<readonly PackFingerprint[]> {
  const assets = input.files.filter(({ path }) => path.startsWith("assets/") && isPackMediaKind(kinds.get(path)));
  return await mapLimit(assets, concurrency, async ({ path, address }) => {
    input.signal?.throwIfAborted();
    return { kind: "asset" as const, name: path.slice("assets/".length), sha256: await sha256File(address) };
  });
}

/**
 * Checks everything about a pure Pack that can be read without running its code, and extracts what the community
 * shows about it (`manifest`, `contents.assets`, `contents.project`, `fingerprints`, `notices`).
 */
export async function inspectPack(input: InspectPackInput): Promise<PackInspection> {
  const problems = new PackProblemList();
  const kinds = classifyFiles(input, problems);
  const { texts, notices } = await readTexts(input, kinds, problems);
  const files = new Map(input.files.map(file => [file.path, file]));
  const directory = await realpath(input.directory);
  const scope: Scope = { input, directory, problems, files, kinds, texts, imports: [] };

  const manifestBytes = files.get(packManifestFile)?.bytes;
  if (manifestBytes === undefined) problems.add(packManifestFile, "", "The file is missing.");
  else if (manifestBytes > maxDocumentBytes) problems.add(packManifestFile, "", "The file may have at most 512 KB.");

  const manifest = readDocument(scope, packManifestFile, parseJson);
  const writtenId = (manifest as { readonly id?: unknown } | null | undefined)?.id;
  const packId = input.packId ?? (typeof writtenId === "string" && isValidRemotePackId(writtenId) ? writtenId : undefined);
  const report = (file: string, found: readonly PackFieldProblem[]) => { for (const { path, message } of found) problems.add(file, path, message); };
  if (manifest !== undefined) {
    report(packManifestFile, checkManifestDocument(manifest, packId === undefined ? {} : { packId }));
  }

  const { names, components } = await findComponents(scope);
  for (const component of components) {
    input.signal?.throwIfAborted();
    await checkComponentCode(scope, component);
  }
  const covers = await findCovers(scope, components);
  const { project, assetMetadata } = await checkProjectDocuments(scope, names);
  const hasTimeline = files.has(packTimelineFile);
  if (names.size === 0 && !hasTimeline && !texts.get(packSkillFile)?.trim() && ![...kinds].some(([path, kind]) => path.startsWith("assets/") && kind !== "text")) {
    problems.add("", "", "Include a timeline, a component, an asset or non-empty SKILL.md.");
  }

  const opened = await openMedia(scope, covers);
  const assets = await extractShowableAssets(scope, opened, assetMetadata);
  const totalBytes = input.files.reduce((sum, file) => sum + file.bytes, 0);

  return {
    packId,
    problems,
    manifest: manifest ?? null,
    contents: {
      hasTimeline,
      hasComponents: components.length > 0,
      hasSkill: files.has(packSkillFile),
      hasAgentFiles: [...files.keys()].some(path => path.startsWith("agents/") || path.startsWith("references/")),
      project,
      files: input.files.length,
      bytes: totalBytes,
      components: components.length,
      assets,
      fingerprints: [
        ...await fingerprintComponents(components),
        ...await fingerprintAssets(scope),
      ],
      notices: shownNotices(scope.imports, notices),
    },
  };
}

/**
 * Adds what is known once the components have run: compiler errors and the extracted `offerings`.
 * On the server HypiHub combines the `inspect` and `load` results.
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
    offerings: loaded.offerings,
  };
}
