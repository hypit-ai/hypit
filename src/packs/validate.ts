import { readFile, realpath } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import {
  isValidRemotePackId,
  packManifestFile,
  packSkillFile,
  type PackContentsFacts,
  type PackTextNotice,
  type PackFieldProblem,
  type PackInspectAsset,
  type PackProjectFacts,
} from "@hypit/application";
import { packArchiveLimits } from "@hypit/application/node";
import { canvasNodeMedia, canvasNodeOutputs, canvasWires, decodeCanvas, type CanvasDocument } from "@hypit/canvas";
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
import { builtinComponents, builtinFolders } from "@hypit/nle/pack/node";
import { projectCanvasFile, projectTimelineFile, type ProjectComponentDiagnostic } from "@hypit/project";
import {
  discoverProjectComponents,
  readComponentOfferings,
  readComponentCode,
  readComponentImports,
  type DiscoveredProjectComponent,
} from "@hypit/project/node";
import type { LocalMediaToolchain } from "@hypit/render-local/media";
import { availableAssetPaths } from "./builtin.js";
import { checkManifestDocument, checkOfferingText } from "./documents.js";
import {
  classifyPackFile,
  isPackMediaKind,
  isPackTextFile,
  isPortablePackPath,
  isShownAsset,
  offeringCoverKind,
  type PackFile,
  type PackFileKind,
} from "./files.js";
import { readPackMedia, type PackMediaFacts } from "./media.js";
import { errorText, maxMessageLength, maxProblems, PackProblemList } from "./problems.js";
import { decodePackText, findInstructionNotices, findPrivateText, isSvgText } from "./text.js";

export type PackInspection = {
  /** ID in `pack.json`, or the one it was submitted as. Undefined when neither is valid. */
  readonly packId: string | undefined;
  readonly problems: PackProblemList;
  /** `pack.json` as parsed JSON, or null when missing/unparseable. */
  readonly manifest: unknown;
  readonly contents: PackContentsFacts;
  readonly covers: readonly OfferingCoverRef[];
  readonly components: readonly DiscoveredProjectComponent[];
  readonly assetCount: number;
  readonly warnings: readonly string[];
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

const isAgentDoc = (path: string) =>
  /^(?:agents|references)\/|(?:^|\/)(?:SKILL|AGENTS|CLAUDE|GEMINI)\.md$/iu.test(path);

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
  readonly warn: (file: string, message: string) => void;
  readonly files: ReadonlyMap<string, PackFile>;
  readonly assets: ReadonlySet<string>;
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
  const kinds = new Map<string, PackFileKind>();
  for (const { path } of files) {
    if (!isPortablePackPath(path)) {
      problems.add(path, "", 'The name does not work everywhere. Avoid < > : " | ? * # % and \\, control characters, decomposed accents, a space at the start, a dot or a space at the end, and very long paths.');
    }
    const classified = classifyPackFile(path);
    if ("refused" in classified) problems.add(path, "", classified.refused);
    else kinds.set(path, classified.kind);
  }
  return kinds;
}

async function readTexts(input: InspectPackInput, kinds: ReadonlyMap<string, PackFileKind>, problems: PackProblemList, warn: Scope["warn"]): Promise<{
  readonly texts: ReadonlyMap<string, string>;
  readonly notices: PackTextNotice[];
}> {
  const texts = new Map<string, string>();
  const notices: PackTextNotice[] = [];
  for (const { path, address, bytes } of input.files) {
    const kind = kinds.get(path);
    if (kind === undefined || !isPackTextFile(path, kind)) continue;
    const svg = kind === "image";
    input.signal?.throwIfAborted();
    if (bytes > maxTextBytes) {
      problems.add(path, "", `The file has ${megabytes(bytes)}, at most ${megabytes(maxTextBytes)} are allowed for text.`);
      continue;
    }
    const raw = await readFile(address);
    const text = decodePackText(raw);
    if (text === undefined || (svg && !isSvgText(text))) {
      problems.add(path, "", svg ? "The file is not an SVG image." : "The file is not UTF-8 text.");
      continue;
    }
    if (!path.includes("/") && path.endsWith(".json") && bytes >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
      problems.add(path, "", "The file starts with a byte order mark (BOM), which not every program can read. Save it as UTF-8 without one.");
    }
    const privateText = findPrivateText(text);
    for (const { line, message, personalPath } of privateText) {
      if (personalPath) warn(path, `Line ${line}. ${message}`);
      else problems.add(path, `line ${line}`, message);
    }
    // Do not copy a detected credential into excerpts, parsed documents or diagnostics.
    if (privateText.some(issue => !issue.personalPath)) continue;
    if (isAgentDoc(path)) {
      for (const notice of findInstructionNotices(path, text)) notices.push(notice);
    }
    if (kind === "code" || !path.includes("/") || isOfferingJson(path)) texts.set(path, text);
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

/** A component supplied in the archive. */
type PackComponent = DiscoveredProjectComponent & {
  readonly code: readonly string[];
};

/** Finds the components and reports everything that keeps a project from finding them. */
async function findComponents({ directory, files, kinds, texts, problems }: Scope): Promise<{
  /** Component names present in the archive. */
  readonly names: ReadonlySet<string>;
  readonly components: readonly PackComponent[];
}> {
  const root = join(directory, "components");
  const diagnostics: ProjectComponentDiagnostic[] = [];
  const found = await discoverProjectComponents(root, diagnostics);
  for (const { path, message } of diagnostics) problems.add(path, "", message);
  const [shipped, folders] = await Promise.all([builtinComponents(), builtinFolders()]);
  const components: PackComponent[] = [];
  for (const component of found) {
    const { componentName: name, relativePath } = component;
    // A new project gets the components of Hypit too, which would not be found inside or below this one.
    const above = [...shipped.keys()].find(entry => name.startsWith(`${entry}/`));
    if (folders.has(name) || above !== undefined) {
      problems.add(relativePath, "", `The component cannot be ${above === undefined ? `in the place of the folder ${name}/` : `inside "${above}"`}, which comes with Hypit. Give it another path.`);
      continue;
    }
    const code = component.sourceKind === "file" ? [relativePath]
      : [...files.keys()].filter(path => path.startsWith(`${relativePath}/`) && kinds.get(path) === "code");
    components.push({ ...component, code: code.filter(path => texts.has(path)) });
  }
  return { names: new Set(found.map(component => component.componentName)), components };
}

/** Rules for the code of a component that can be checked without running it. */
async function checkComponentCode({ directory, assets, texts, problems, imports, warn }: Scope, { componentDirReal, code }: PackComponent): Promise<void> {
  for (const { file, specifier, kind } of await readComponentImports({ root: directory, directory: componentDirReal, files: code })) {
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
        refuse(`The component imports "${specifier}" from outside its source. Put related files together in a component folder.`);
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
      if (!assets.has(asset)) warn(file, `The default asset ${asset} is not in the Pack.`);
    }
  }
}

type OfferingCoverRef = { readonly file: string; readonly use: "poster" | "motion" };

const isOfferingJson = (path: string) => /^components\/(?:[^/]+\/)+offerings\/[^/]+\.json$/u.test(path);

/** Use Project's document reader even when the component itself must not run. */
async function findCovers({ files, texts, assets, problems, warn }: Scope, components: readonly PackComponent[]): Promise<readonly OfferingCoverRef[]> {
  const selected = new Map<string, OfferingCoverRef>();
  for (const { relativePath, componentName, componentDirReal } of components) {
    if (!componentDirReal) continue;
    const prefix = `${relativePath}/offerings/`;
    const diagnostics: ProjectComponentDiagnostic[] = [];
    const offerings = await readComponentOfferings({ componentName, componentDirReal, documents: texts, diagnostics });
    for (const diagnostic of diagnostics) {
      if (diagnostic.code === "missing-offering-media") warn(diagnostic.path, diagnostic.message);
      else problems.add(diagnostic.path, "", diagnostic.message);
    }
    for (const offering of offerings) {
      if (offering.synthetic) continue;
      const { id, media, assets: slots } = offering;
      checkOfferingText(offering, (field, message) => problems.add(`${prefix}${id}.json`, field, message));
      for (const asset of Object.values(slots ?? {})) {
        if (!assets.has(asset)) warn(`${prefix}${id}.json`, `The asset ${asset} is not in the Pack.`);
      }
      for (const use of ["poster", "motion"] as const) {
        const name = media?.[use];
        if (!name) continue;
        const file = `${relativePath}/${name}`;
        if (files.has(file) && offeringCoverKind(file) === use) selected.set(file, { file, use });
      }
    }
  }
  for (const file of files.keys()) {
    if (offeringCoverKind(file) && !selected.has(file)) warn(file, "No Offering uses this file. It will be included in the archive without a preview.");
  }
  return [...selected.values()];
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

function checkCanvas({ assets, problems, warn }: Scope, canvas: CanvasDocument): void {
  const nodes = new Map(canvas.nodes.map(node => [node.id, node]));
  for (const node of canvas.nodes) {
    const result = Object.hasOwn(canvas.results, node.id) ? canvas.results[node.id] : undefined;
    // The Canvas reader requires every selected invocation to be in pending.
    if (result?.pending?.length) {
      problems.add(projectCanvasFile, `results.${node.id}.pending`,
        "Opening this Canvas would track a pending invocation. Finish or detach it before sharing.");
    }
    if (result?.lastFailure) warn(projectCanvasFile, `Node ${node.id} includes a failure message. Review it for private information.`);
    for (const { path } of canvasNodeMedia(canvas, node)) {
      if (!assets.has(path)) warn(projectCanvasFile, `Node ${node.id} references missing media ${path}.`);
    }
  }
  for (const { source, target, input } of canvasWires(canvas)) {
    const upstream = nodes.get(source.node)!;
    const label = `Input ${target}.${input}`;
    if (!canvasNodeOutputs(upstream).includes(source.output)) {
      warn(projectCanvasFile, `${label} refers to output ${source.output}, which node ${source.node} does not provide.`);
    } else if ("recipe" in upstream && !canvas.results[source.node]?.current) {
      warn(projectCanvasFile, `${label} needs a selected result from ${source.node} before it can run.`);
    }
  }
}

/** Checks the timeline, the canvas and `assets.json`, returning project facts and parsed asset metadata. */
async function checkProjectDocuments(scope: Scope, components: ReadonlySet<string>): Promise<{
  readonly project: PackProjectFacts | null;
  readonly assetMetadata: Readonly<Record<string, ProjectAssetMetadata>> | undefined;
}> {
  const { assets, problems, warn } = scope;
  const timeline = readDocument(scope, projectTimelineFile, text => {
    const project = readNleProject(text);
    return { project, facts: timelineFacts(project) };
  });
  if (timeline !== undefined) {
    const { project } = timeline;
    const shipped = await builtinComponents();
    for (const name of collectNleProjectComponents(project)) {
      if (!components.has(name) && !shipped.has(name)) problems.add(projectTimelineFile, "", `"${name}" is used, but components/${name} is not in the Pack.`);
    }
    for (const path of indexNleProject(project).assetPaths()) {
      if (!assets.has(path)) warn(projectTimelineFile, `Add ${path} before rendering.`);
    }
    if (flattenNleAllItems(rootNleComposition(project)).length === 0) warn(projectTimelineFile, "The timeline is empty.");
  }
  const canvas = readDocument(scope, projectCanvasFile, decodeCanvas);
  if (canvas !== undefined) checkCanvas(scope, canvas);
  const assetDoc = readDocument(scope, projectAssetOverridesFile, parseProjectAssetOverrides);
  if (assetDoc !== undefined) {
    for (const path of new Set([...Object.keys(assetDoc.overrides), ...Object.keys(assetDoc.metadata ?? {})])) {
      if (!assets.has(path)) warn(projectAssetOverridesFile, `No asset for ${path} in this Pack.`);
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
    return isPackMediaKind(kind) && !isPackTextFile(file.path, kind) ? [{ ...file, kind }] : [];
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

/** Extracts the media the community can preview. */
function extractShowableAssets(
  { input, kinds, warn }: Scope,
  opened: ReadonlyMap<string, PackMediaFacts>,
  assetMetadata: Readonly<Record<string, ProjectAssetMetadata>> | undefined,
): readonly PackInspectAsset[] {
  const candidates = input.files.flatMap(file => {
    const kind = kinds.get(file.path);
    if (!isShownAsset(file.path, kind)) return [];
    const facts = opened.get(file.path);
    if (facts === undefined) return [];
    if (kind === "video" && !facts.picture) {
      warn(file.path, "No video picture was found. This file has no community preview.");
      return [];
    }
    return [{ file, kind, facts }];
  });
  return candidates.map(({ file, kind, facts }) => {
    input.signal?.throwIfAborted();
    const durationSeconds = kind === "image" || facts.durationSeconds === undefined
      ? undefined
      : Math.round(facts.durationSeconds * 1000) / 1000;
    const title = assetMetadata?.[file.path]?.title ?? assetTitleFromPath(file.path);
    return {
      path: file.path,
      kind,
      title,
      bytes: file.bytes,
      ...(durationSeconds === undefined ? {} : { durationSeconds }),
    };
  });
}

/** Static inspection of the archive. Never import or evaluate submitted code here. */
export async function inspectPack(input: InspectPackInput): Promise<PackInspection> {
  const problems = new PackProblemList();
  const kinds = classifyFiles(input, problems);
  const warnings = new Set<string>();
  const warn = (file: string, message: string) => {
    if (warnings.size < maxProblems - 1) warnings.add(`${file}: ${message}`.slice(0, maxMessageLength).replace(/\p{Cc}/gu, " "));
    else warnings.add("Further warnings omitted.");
  };
  const { texts, notices } = await readTexts(input, kinds, problems, warn);
  const files = new Map(input.files.map(file => [file.path, file]));
  const directory = await realpath(input.directory);
  const scope: Scope = { input, directory, problems, warn, files, assets: await availableAssetPaths(input.files), kinds, texts, imports: [] };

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
  const hasTimeline = files.has(projectTimelineFile);
  if (files.size === 1 && files.has(packManifestFile)) {
    problems.add("", "", "Include at least one file besides pack.json.");
  }

  const opened = await openMedia(scope, covers);
  const assets = extractShowableAssets(scope, opened, assetMetadata);
  const totalBytes = input.files.reduce((sum, file) => sum + file.bytes, 0);

  return {
    packId,
    problems,
    warnings: [...warnings],
    manifest: manifest ?? null,
    covers,
    components,
    assetCount: [...kinds].filter(([path, kind]) => path.startsWith("assets/") && kind !== "text").length,
    contents: {
      hasTimeline,
      hasComponents: components.length > 0,
      hasSkill: files.has(packSkillFile),
      hasAgentFiles: [...files.keys()].some(path => path !== packSkillFile && isAgentDoc(path)),
      project,
      files: input.files.length,
      bytes: totalBytes,
      components: components.length,
      assets,
      notices: shownNotices(scope.imports, notices),
    },
  };
}
