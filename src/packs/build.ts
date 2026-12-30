import { constants, existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { readPackAssetOrigins, sha256File } from "@hypit/application/node";
import { encodeCanvas, type CanvasDocument } from "@hypit/canvas";
import {
  parseProjectAssetOverrides,
  projectAssetOverridesFile,
  serializeProjectAssetOverrides,
  type ProjectAssetOverridesDocument,
} from "@hypit/media/asset";
import { serializeNleProject, type NleProject } from "@hypit/nle";
import { builtinComponents, componentAssets } from "@hypit/nle/pack/node";
import { HypitError, type ProjectHost } from "@hypit/project";
import { readComponentCode, readComponentImports, resolveNodeProjectFile } from "@hypit/project/node";
import { isComponentCode, type SourceComponent } from "./components.js";
import { readProjectPackSources } from "./contents.js";
import { classifyPackFile, listPackFiles, offeringCoverExtensions, packCanvasFile, packDocumentFiles, packTimelineFile } from "./files.js";
import { errorText } from "./problems.js";

/** What a build replaces in a submission directory. Everything else there belongs to the author. */
export const generatedPackEntries = [packTimelineFile, packCanvasFile, projectAssetOverridesFile, "components", "assets", "scripts"] as const;

/** Content of the Pack that was downloaded with another one. */
export type AdoptedPackContent = { readonly kind: "component" | "asset"; readonly name: string; readonly packId: string };

export type PackFilesInput = {
  readonly project: ProjectHost;
  readonly packId: string;
  /** New directory to write to. */
  readonly target: string;
  /** The submission directory as it was built before. Covers that the author added there are kept. */
  readonly previous?: string;
  readonly only?: readonly string[];
  readonly include?: readonly string[];
  readonly signal?: AbortSignal;
  readonly onProgress?: (fraction: number) => void;
};

const licenseName = /^(?:.*[-_. ])?(?:licen[cs]e|ofl|copying|notice)(?:\.txt|\.md)?$/iu;

function refuse(problems: readonly string[]): never {
  throw new HypitError("precondition", "pack-build-refused", problems.length === 1
    ? problems[0]!
    : `The Pack cannot be built yet:\n${problems.map(problem => `- ${problem}`).join("\n")}`);
}

function shownPath(root: string, component: SourceComponent): string {
  return relative(root, component.address).split(sep).join("/");
}

async function checkImports(component: SourceComponent, shownAs: string): Promise<readonly string[]> {
  const root = dirname(component.address);
  const folder = basename(component.address);
  const shown = (file: string) => shownAs + file.slice(folder.length);
  const imports = await readComponentImports({
    root,
    directory: component.isFolder ? component.address : undefined,
    files: component.files.filter(file => isComponentCode(file.path)).map(file => (component.isFolder ? `${folder}/${file.path}` : folder)),
  });
  return imports.flatMap(({ file, specifier, kind }) => {
    switch (kind) {
      case "sdk":
      case "builtin": return [];
      case "package": return [specifier.startsWith("@hypit/")
        ? `${shown(file)} imports "${specifier}". Of Hypit a component may only use @hypit/sdk.`
        : `${shown(file)} imports the npm package "${specifier}". Copy the code it needs into the component.`];
      case "outside": return [component.isFolder
        ? `${shown(file)} imports "${specifier}", which is outside the folder of the component. Move the file into it.`
        : `${shown(file)} imports "${specifier}". Make the component a folder with index${extname(file)} and move both files into it.`];
      case "url": return [`${shown(file)} imports code from "${specifier}". Copy the code into the component.`];
    }
  });
}

async function copy(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });
  // Where the file system can, the copy shares its blocks with the original.
  await copyFile(from, to, constants.COPYFILE_FICLONE);
}

/** What goes into the Pack. */
type Selection = {
  readonly timeline: NleProject | undefined;
  readonly canvas: CanvasDocument | undefined;
  readonly components: readonly SourceComponent[];
  /** Addresses of the assets by their path, which starts with `assets/`. */
  readonly assets: ReadonlyMap<string, string>;
};

/** Decides what the Pack contains, and refuses at once everything that it cannot contain. */
async function selectContent({ project, only, include = [] }: PackFilesInput): Promise<Selection> {
  const { root } = project.boundary;
  const sources = await readProjectPackSources(project);
  const whole = only === undefined;
  const timeline = whole ? sources.timeline : undefined;
  const canvas = whole ? sources.canvas : undefined;
  const chosen = [...(only ?? []), ...include];
  if (timeline === undefined && canvas === undefined && chosen.length === 0) {
    refuse(["The project has an empty timeline and no canvas. Choose components or assets to pack."]);
  }

  const problems: string[] = [];
  const shipped = await builtinComponents();
  const broken = new Map((project.components?.diagnostics() ?? []).map(entry => [entry.component, entry.message]));
  const selected = new Set(whole ? sources.used : []);
  for (const name of chosen.filter(entry => !entry.startsWith("assets/"))) {
    if (sources.components.has(name)) selected.add(name);
    else if (shipped.has(name)) problems.push(`"${name}" comes with Hypit and is unchanged in the project, so every project has it already.`);
    else problems.push(`The project has no component "${name}". It has ${[...sources.components.keys()].join(", ") || "no components of its own"}.`);
  }
  for (const name of selected) {
    if (broken.has(name)) problems.push(`${name} does not load: ${broken.get(name)}`);
    else if (!sources.components.has(name) && !shipped.has(name)) problems.push(`The timeline uses "${name}", which is not in components/.`);
  }

  const components = [...selected].flatMap(name => sources.components.get(name) ?? []);
  const wanted = new Map<string, string>();
  for (const path of whole ? sources.documentAssets : []) wanted.set(path, `${path} is used, but it is not in the project.`);
  for (const path of chosen.filter(entry => entry.startsWith("assets/"))) wanted.set(path, `The project has no file ${path}.`);
  for (const component of components) {
    if (broken.has(component.name)) continue;
    problems.push(...await checkImports(component, shownPath(root, component)));
    const named = await Promise.all(component.files.filter(file => isComponentCode(file.path))
      .map(async ({ path, address }) => (await readComponentCode(path, await readFile(address, "utf8")))?.defaultAssets ?? []));
    for (const asset of [...componentAssets(project.componentEnvironment, component.name), ...named.flat()]) {
      const path = `assets/${asset}`;
      if (!wanted.has(path)) wanted.set(path, `"${component.name}" uses ${path}, which is not in the project.`);
    }
  }
  const assets = new Map<string, string>();
  for (const [path, missing] of wanted) {
    const address = (await resolveNodeProjectFile(root, path, "Asset").catch(() => undefined))?.address;
    if (address === undefined) problems.push(missing);
    else assets.set(path, address);
  }
  if (problems.length > 0) refuse(problems);

  // The license of a font or an image lies beside it.
  const folders = new Map([...assets].map(([path, address]) => [dirname(address), dirname(path)]));
  for (const [from, to] of folders) {
    for (const entry of await readdir(from, { withFileTypes: true })) {
      const path = `${to}/${entry.name}`;
      if (entry.isFile() && licenseName.test(entry.name) && "kind" in classifyPackFile(path)) assets.set(path, join(from, entry.name));
    }
  }
  return { timeline, canvas, components, assets };
}

const stem = (file: string) => basename(file, extname(file));

/** Takes covers over that the author added to the submission directory and that the project does not have. */
async function keepCovers(folder: string, previous: string): Promise<void> {
  const list = async (directory: string) => existsSync(directory) ? await readdir(directory) : [];
  const [before, now] = [join(previous, "offerings"), join(folder, "offerings")];
  const files = await list(now);
  const presets = files.filter(file => extname(file) === ".json");
  // Without any Offering file a component has one Offering with this ID.
  const ids = presets.length === 0 ? ["default"] : presets.map(stem);
  for (const file of await list(before)) {
    const id = stem(file);
    if (!ids.includes(id)) continue;
    for (const [kind, extensions] of Object.entries(offeringCoverExtensions)) {
      const isCover = (name: string) => stem(name) === id && (extensions as readonly string[]).includes(extname(name).toLowerCase());
      if (!isCover(file) || files.some(isCover)) continue;
      const preset = join(now, `${id}.json`);
      if (existsSync(preset) && Object.hasOwn(JSON.parse(await readFile(preset, "utf8")) as object, kind)) continue;
      await copy(join(before, file), join(now, file));
      const kept = join(before, `${id}.json`);
      if (!existsSync(preset) && existsSync(kept)) await copy(kept, preset);
    }
  }
}

async function writeComponents({ target, previous }: PackFilesInput, components: readonly SourceComponent[]): Promise<void> {
  for (const { name, isFolder, files } of components) {
    const folder = join(target, "components", name);
    for (const { path, address } of files) await copy(address, join(folder, isFolder ? path : `index${extname(path)}`));
    if (previous !== undefined) await keepCovers(folder, join(previous, "components", name));
  }
}

/** Writes the timeline, the canvas and the asset overrides. */
async function writeDocuments({ project, target }: PackFilesInput, { timeline, canvas, assets }: Selection): Promise<void> {
  if (timeline !== undefined) await writeFile(join(target, packTimelineFile), serializeNleProject(timeline), "utf8");
  if (canvas !== undefined) await writeFile(join(target, packCanvasFile), encodeCanvas({ ...canvas, results: {} }), "utf8");
  const address = join(project.boundary.root, projectAssetOverridesFile);
  if (!existsSync(address)) return;
  let document: ProjectAssetOverridesDocument;
  try {
    document = parseProjectAssetOverrides(await readFile(address, "utf8"));
  } catch (error) {
    refuse([`${projectAssetOverridesFile} of the project cannot be read. ${errorText(error)}`]);
  }
  const overrides = Object.fromEntries(Object.entries(document.overrides).filter(([path]) => assets.has(path)));
  if (Object.keys(overrides).length > 0) {
    await writeFile(join(target, projectAssetOverridesFile), serializeProjectAssetOverrides({ ...document, overrides }), "utf8");
  }
}

/** ID of the Pack that a project was made from, as its `pack.json` says. */
async function sourcePackId(root: string): Promise<unknown> {
  const text = await readFile(join(root, packDocumentFiles.manifest), "utf8").catch(() => "{}");
  try {
    return (JSON.parse(text) as { readonly id?: unknown } | null)?.id;
  } catch {
    return undefined;
  }
}

/**
 * Copies what a Pack consists of from a project into a new directory: its timeline and canvas with the components and
 * assets they use, or only selected ones. Everything keeps its path, so the documents stay as they are.
 */
export async function writePackFiles(input: PackFilesInput): Promise<{
  readonly adopted: readonly AdoptedPackContent[];
  /** The Pack that the project with this timeline was made from. */
  readonly timelineOrigin: string | undefined;
  readonly warnings: readonly string[];
}> {
  const { project: { boundary: { root } }, target, packId, signal, onProgress } = input;
  const selection = await selectContent(input);
  const { assets, components, timeline } = selection;
  const origins = await readPackAssetOrigins(root);
  signal?.throwIfAborted();
  onProgress?.(0.1);

  const adopted: AdoptedPackContent[] = components.flatMap(({ name, origin }) => (
    origin === undefined ? [] : [{ kind: "component" as const, name, packId: origin }]));
  for (const [index, [path, address]] of [...assets].entries()) {
    signal?.throwIfAborted();
    if (origins?.assets.has(await sha256File(address)) === true) adopted.push({ kind: "asset", name: path.slice("assets/".length), packId: origins.pack });
    await copy(address, join(target, path));
    onProgress?.(0.1 + 0.7 * (index + 1) / assets.size);
  }
  await writeComponents(input, components);
  await writeDocuments(input, selection);

  const warnings: string[] = [];
  const scripts = join(root, "scripts");
  if (input.only === undefined && existsSync(scripts)) {
    const source = await sourcePackId(root);
    if (typeof source === "string" && source !== packId) {
      warnings.push(`The Pack goes without scripts/, because the project was made from ${source}. Put scripts of your own into the directory of the Pack.`);
    } else {
      for (const { path, address } of (await listPackFiles(scripts, { local: true })).files) await copy(address, join(target, "scripts", path));
    }
  }
  onProgress?.(0.9);
  return { adopted, timelineOrigin: timeline === undefined ? undefined : origins?.pack, warnings };
}
