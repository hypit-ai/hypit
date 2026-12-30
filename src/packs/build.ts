import { constants, existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { resolvePackComponentEntry, sha256File, type BundledPackSpec } from "@hypit/application/node";
import { encodeCanvas, rewriteCanvasAssetPaths, type CanvasDocument } from "@hypit/canvas";
import {
  parseProjectAssetOverrides,
  projectAssetOverridesFile,
  serializeProjectAssetOverrides,
  type ProjectAssetOverridesDocument,
} from "@hypit/media/asset";
import { rewriteNleAssetPaths, rewriteNlePackages, sealNleProject, serializeNleProject, type NleProject } from "@hypit/nle";
import {
  HypitError,
  isValidPackComponentSlug,
  packComponentBrowserEntryCandidates,
  packComponentPackageName,
  parsePackPackageName,
  type ProjectHost,
} from "@hypit/project";
import { componentCodeExtensions, readComponentCode, readComponentImports, resolveNodeProjectFile } from "@hypit/project/node";
import { bundledPackageNames } from "./bundled.js";
import { componentUses, type SourceComponent } from "./components.js";
import { componentDefaultAssets, defaultAssetCandidates, loadDirectoryComponents, readProjectPackSources } from "./contents.js";
import { classifyPackFile, isPortablePackPath, listPackFiles, packCanvasFile, packTimelineFile } from "./files.js";
import { errorText } from "./problems.js";
import { followComponents, replaceMentions } from "./references.js";

/** What a build replaces in a submission directory. Everything else there belongs to the author. */
export const generatedPackEntries = [packTimelineFile, packCanvasFile, projectAssetOverridesFile, "components", "assets", "scripts"] as const;

/** Content that came from another Pack, under the name it has there. */
export type AdoptedPackContent = { readonly kind: "component" | "asset"; readonly name: string; readonly packId: string };

/** What the installed Pack of a component has for one of its default assets. */
export type InstalledAsset = {
  /** Undefined when this version of the Pack does not have the file. */
  readonly address: string | undefined;
  /** The project has the component from another version of the Pack, for which the file may have been different. */
  readonly isOtherVersion: boolean;
};

export type PackFilesInput = {
  readonly project: ProjectHost;
  readonly packId: string;
  /** New directory to write to. */
  readonly target: string;
  readonly only?: readonly string[];
  readonly include?: readonly string[];
  readonly bundledPacks: readonly BundledPackSpec[];
  /** Folder names that components got in an earlier build, by their name in the project. */
  readonly previousNames: ReadonlyMap<string, string>;
  /**
   * Looks for a default asset in the installed Pack, because a project has only those of the Offerings it uses.
   * Undefined when the Pack is not installed.
   */
  readonly installedAsset: (component: string, asset: string) => Promise<InstalledAsset | undefined>;
  readonly signal?: AbortSignal;
  readonly onProgress?: (fraction: number) => void;
};

const licenseName = /^(?:.*[-_. ])?(?:licen[cs]e|ofl|copying|notice)(?:\.txt|\.md)?$/iu;

/** The files of a project's own component that load it, which are found in another order inside a Pack. */
const projectEntries = ["index.tsx", "index.ts", "index.mjs", "index.js"];
const projectBrowserEntries = ["scene.tsx", "scene.ts", "scene.mjs", "scene.js", "client.tsx", "client.ts", "client.mjs", "client.js"];

function refuse(problems: readonly string[]): never {
  throw new HypitError("precondition", "pack-build-refused", problems.length === 1
    ? problems[0]!
    : `The Pack cannot be built yet:\n${problems.map(problem => `- ${problem}`).join("\n")}`);
}

function refuseIfAny(problems: readonly string[]): void {
  if (problems.length > 0) refuse(problems);
}

/** A name that means the same file on every system. */
function portablePath(path: string): string {
  const normal = path.normalize("NFC");
  if (isPortablePackPath(normal)) return normal;
  return normal.split("/").map(name => {
    const plain = name.replace(/[<>:"|?*#%\\\u0000-\u001f\u007f]/gu, "-").replace(/^\s+|[. ]+$/gu, "");
    return isPortablePackPath(plain) ? plain : `_${plain}`;
  }).join("/");
}

/** Puts files together in one `assets/` folder. The same file is stored once, and another one with its name gets a number. */
class AssetFolder {
  readonly #entries = new Map<string, { readonly path: string; readonly address: string }>();
  readonly #hashes = new Map<string, Promise<string>>();
  readonly #reserved: ReadonlySet<string>;

  /** `reserved` are names that code asks for. No other file gets one of them together with a number. */
  constructor(reserved: Iterable<string>) {
    this.#reserved = new Set([...reserved].map(path => portablePath(path).toLowerCase()));
  }

  async isSame(a: string, b: string): Promise<boolean> {
    const hash = (address: string) => {
      const known = this.#hashes.get(address) ?? sha256File(address);
      this.#hashes.set(address, known);
      return known;
    };
    return a === b || await hash(a) === await hash(b);
  }

  /** Adds a file and returns its path in the folder. */
  async add(wanted: string, address: string): Promise<string> {
    const path = portablePath(wanted);
    const folder = path.slice(0, path.lastIndexOf("/") + 1);
    const extension = extname(path);
    const stem = path.slice(folder.length, path.length - extension.length);
    for (let number = 1; ; number += 1) {
      // A file such as LICENSE is recognized by the end of its name.
      const candidate = number === 1 ? path : extension === "" ? `${folder}${number}-${stem}` : `${folder}${stem}-${number}${extension}`;
      if (number > 1 && this.#reserved.has(candidate.toLowerCase())) continue;
      const taken = this.#entries.get(candidate.toLowerCase());
      if (taken === undefined) this.#entries.set(candidate.toLowerCase(), { path: candidate, address });
      else if (!await this.isSame(taken.address, address)) continue;
      return taken?.path ?? candidate;
    }
  }

  entries(): readonly { readonly path: string; readonly address: string }[] {
    return [...this.#entries.values()];
  }
}

/** Gives every component a folder name of its own: what it was called before, then the Pack's own, the project's own and those of others. */
function nameComponents(names: Iterable<string>, packId: string, previous: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  const rank = (name: string) => {
    if (previous.has(name)) return 0;
    if (parsePackPackageName(name)?.packId === packId) return 1;
    return name.startsWith("local/") ? 2 : 3;
  };
  const taken = new Set<string>();
  return new Map([...names].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1)).map(name => {
    const wanted = previous.get(name) ?? name.slice(name.lastIndexOf("/") + 1);
    const short = wanted.slice(0, 60).replace(/-+$/u, "");
    const base = isValidPackComponentSlug(`${short}-2`) ? short : "component";
    let slug = isValidPackComponentSlug(wanted) ? wanted : base;
    for (let number = 2; taken.has(slug); number += 1) slug = `${base}-${number}`;
    taken.add(slug);
    return [name, slug];
  }));
}

/** Full names in the Pack by the names in the project. */
function packNames(packId: string, slugs: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  return new Map([...slugs].map(([name, slug]) => [name, packComponentPackageName(packId, slug)]));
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
    files: component.files.filter(file => componentCodeExtensions.has(extname(file.path)))
      .map(file => (component.isFolder ? `${folder}/${file.path}` : folder)),
  });
  return imports.flatMap(({ file, specifier, kind }) => {
    switch (kind) {
      case "sdk":
      case "builtin": return [];
      case "package": return [specifier.startsWith("@hypit/")
        ? `${shown(file)} imports "${specifier}". Of Hypit a component may only use @hypit/sdk.`
        : `${shown(file)} imports the ${parsePackPackageName(specifier.split("/").slice(0, 2).join("/")) === undefined ? "npm package" : "component"} "${specifier}". Copy the code it needs into the component.`];
      case "outside": return [`${shown(file)} imports "${specifier}", which is outside the folder of the component. Move the file into it.`];
      case "url": return [`${shown(file)} imports code from "${specifier}". Copy the code into the component.`];
    }
  });
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** Changes the names in the code of a component to those of the new Pack. */
function renameInFile(input: {
  readonly path: string;
  readonly text: string;
  readonly component: string;
  readonly packId: string;
  readonly names: ReadonlyMap<string, string>;
  /** Default assets that got another name, relative to `assets/`. */
  readonly assets: ReadonlyMap<string, string>;
}): string {
  let text = replaceMentions(input.text, input.names);
  const isCode = componentCodeExtensions.has(extname(input.path));
  if (!isCode && extname(input.path) !== ".json") return text;
  // Some components put their package name together from the ID of their Pack.
  const source = parsePackPackageName(input.component)?.packId;
  if (isCode && source !== undefined && source !== input.packId) {
    text = text.replace(new RegExp(`(?<![A-Za-z0-9.-])${escapeRegExp(source)}(?![A-Za-z0-9-])`, "gu"), input.packId);
  }
  for (const [from, to] of input.assets) {
    text = text.replace(new RegExp(`(["'\`])${escapeRegExp(from)}\\1`, "gu"), (_match, quote: string) => `${quote}${to}${quote}`);
  }
  return text;
}

async function copy(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });
  // Where the file system can, the copy shares its blocks with the original.
  await copyFile(from, to, constants.COPYFILE_FICLONE);
}

/** What goes into the Pack, still with the names of the project. */
type Selection = {
  readonly timeline: NleProject | undefined;
  readonly canvas: CanvasDocument | undefined;
  readonly components: readonly SourceComponent[];
  /** Default assets of each component, relative to `assets/`. */
  readonly defaultAssets: ReadonlyMap<string, ReadonlySet<string>>;
  /** Files of the project that the documents use or the author chose. */
  readonly assets: ReadonlySet<string>;
  /** Components of the bundled Packs that the timeline or a component uses. The Pack does not contain them. */
  readonly bundled: ReadonlySet<string>;
};

async function assetAddress(project: ProjectHost, path: string): Promise<string | undefined> {
  return (await resolveNodeProjectFile(project.boundary.root, path, "Asset").catch(() => undefined))?.address;
}

/** Decides what the Pack contains, and refuses at once everything that it cannot contain. */
async function selectContent({ project, only, include = [], bundledPacks }: PackFilesInput): Promise<Selection> {
  const { root } = project.boundary;
  const sources = await readProjectPackSources(project, bundledPacks);
  const whole = only === undefined;
  const timeline = whole ? sources.timeline : undefined;
  const canvas = whole ? sources.canvas : undefined;
  const chosen = [...(only ?? []), ...include];
  if (timeline === undefined && canvas === undefined && chosen.length === 0) {
    refuse(["The project has an empty timeline and no canvas. Choose components or assets to pack."]);
  }

  const problems: string[] = [];
  const available = [...sources.components.keys()];
  const chosenAssets = chosen.filter(name => name.startsWith("assets/"));
  const chosenComponents = chosen.filter(name => !name.startsWith("assets/"));
  for (const name of chosenComponents) {
    if (!sources.components.has(name)) problems.push(`The project has no component "${name}". It has ${available.join(", ") || "none"}.`);
  }
  for (const path of chosenAssets) if (await assetAddress(project, path) === undefined) problems.push(`The project has no file ${path}.`);
  for (const path of whole ? sources.documentAssets : []) {
    if (await assetAddress(project, path) === undefined) problems.push(`${path} is used, but it is not in the project.`);
  }

  const used = followComponents(
    [...(whole ? sources.used : []), ...chosenComponents.filter(name => sources.components.has(name))],
    name => (sources.components.has(name) ? componentUses(sources.components.get(name)!, available) : []),
  );
  const broken = new Map((project.components?.diagnostics() ?? []).map(entry => [entry.package, entry.message]));
  for (const name of [...used].filter(name => !sources.components.has(name))) {
    if (broken.has(name)) problems.push(`${name} does not load: ${broken.get(name)}`);
    else if (project.packages.packages().includes(name)) {
      problems.push(`The timeline uses "${name}" from an npm package. Copy its code into components/ and use that component instead.`);
    } else problems.push(`The timeline uses "${name}", which is not in components/.`);
  }

  const components = [...used].flatMap(name => sources.components.get(name) ?? []);
  const bundled = bundledPackageNames(bundledPacks);
  const usedBundled = new Set(whole ? sources.usedBundled : []);
  const defaultAssets = new Map<string, ReadonlySet<string>>();
  for (const component of components) {
    problems.push(...await checkImports(component, shownPath(root, component)));
    const facts = await Promise.all(component.files.map(async ({ path, text }) => (
      text !== undefined && componentCodeExtensions.has(extname(path)) ? await readComponentCode(path, text) : undefined)));
    defaultAssets.set(component.package, new Set([
      ...componentDefaultAssets(project.packages, component.package),
      ...facts.flatMap(entry => entry?.defaultAssets ?? []),
    ]));
    for (const name of new Set(facts.flatMap(entry => entry?.packages ?? []))) {
      if (bundled.has(name)) usedBundled.add(name);
      if (name === component.package || bundled.has(name) || sources.components.has(name)) continue;
      const pack = parsePackPackageName(name);
      problems.push(`"${component.package}" uses "${name}", which is not in the project.`
        + (pack === undefined ? "" : ` Add it with \`hypit pack adopt ${pack.packId} --component ${pack.slug}\`.`));
    }
  }
  if (problems.length > 0) refuse(problems);
  return {
    timeline, canvas, components, defaultAssets, bundled: usedBundled, assets: new Set([...(whole ? sources.documentAssets : []), ...chosenAssets]),
  };
}

type CollectedAssets = {
  /** Files by their path below `assets/` of the Pack. */
  readonly files: readonly { readonly path: string; readonly address: string }[];
  /** Path in the project to path in the Pack, both with `assets/`. */
  readonly moved: ReadonlyMap<string, string>;
  /** Default assets that got another name, by component and relative to `assets/`. */
  readonly renamedDefaults: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly warnings: readonly string[];
};

/** Finds a file for every asset and a name for it in the one `assets/` folder of the Pack. */
async function collectAssets({ project, installedAsset }: PackFilesInput, selection: Selection): Promise<CollectedAssets> {
  const folder = new AssetFolder([...selection.defaultAssets.values()].flatMap(assets => [...assets]));
  const moved = new Map<string, string>();
  const renamedDefaults = new Map<string, Map<string, string>>();
  const problems: string[] = [];
  const warnings: string[] = [];
  // Defaults come first, because the code that names them would have to change with their names.
  for (const { package: component } of selection.components) {
    const source = parsePackPackageName(component);
    const adopt = source === undefined ? "" : `hypit pack adopt ${source.packId} --component ${source.slug}`;
    const renamed = new Map<string, string>();
    const missing: string[] = [];
    let isMixed = false;
    for (const asset of selection.defaultAssets.get(component)!) {
      const candidates = defaultAssetCandidates(component, asset);
      let path = candidates[0]!;
      let address = await assetAddress(project, path);
      if (address === undefined && source !== undefined) {
        // A project that was made from a Pack has the assets of the Pack in assets/, where the author may have replaced
        // them. An own file with the same name that nothing uses is not meant for the Pack.
        const shared = candidates.at(-1)!;
        const own = await assetAddress(project, shared);
        const installed = await installedAsset(component, asset);
        const isOwn = own !== undefined && (selection.assets.has(shared) || installed?.address === undefined);
        address = isOwn ? own : installed?.address;
        if (isOwn) {
          path = shared;
          if (!selection.assets.has(shared)) warnings.push(`"${component}" needs ${shared}, so the Pack contains this file of the project.`);
          else if (installed?.address !== undefined && !await folder.isSame(own, installed.address)) {
            warnings.push(`"${component}" shows ${shared} of the project by default. The installed ${source.packId} has another file with this name. To use that one, run \`${adopt}\` and build again.`);
          }
        } else if (address !== undefined) isMixed ||= installed!.isOtherVersion;
        else if (installed !== undefined) {
          problems.push(`"${component}" needs ${path}, which is neither in the project nor in the installed ${source.packId}. Put the file there, or replace the component with the installed one: \`${adopt} --existing replace\`.`);
          continue;
        }
      }
      if (address === undefined) {
        missing.push(path);
        continue;
      }
      const name = await folder.add(asset, address);
      moved.set(path, `assets/${name}`);
      if (name !== asset) renamed.set(asset, name);
    }
    if (isMixed) warnings.push(`"${component}" is from another version of ${source!.packId} than the installed one. The default assets that the project does not have come from the installed version.`);
    if (missing.length > 0) {
      problems.push(`"${component}" needs ${missing.length === 1 ? `${missing[0]}, which is` : `${missing.length} files that are`} not in the project`
        + `${missing.length === 1 ? "" : `, for example ${missing[0]}`}${source === undefined ? "" : `. Install ${source.packId} to take ${missing.length === 1 ? "it" : "them"} from there`}.`);
    }
    renamedDefaults.set(component, renamed);
  }
  if (problems.length > 0) refuse(problems);
  for (const path of selection.assets) {
    const name = await folder.add(path.replace(/^assets\/(?:packs\/[^/]+\/)?/u, ""), (await assetAddress(project, path))!);
    moved.set(path, `assets/${name}`);
  }

  // The license of a font or an image lies beside it.
  const folders = new Map(folder.entries().map(({ path, address }) => [dirname(address), dirname(path)]));
  for (const [from, to] of folders) {
    for (const entry of await readdir(from, { withFileTypes: true })) {
      const path = to === "." ? entry.name : `${to}/${entry.name}`;
      if (entry.isFile() && licenseName.test(entry.name) && "kind" in classifyPackFile(`assets/${path}`)) await folder.add(path, join(from, entry.name));
    }
  }
  return { files: folder.entries(), moved, renamedDefaults, warnings };
}

async function writeComponents(
  { project, packId, target }: PackFilesInput,
  components: readonly SourceComponent[],
  slugs: ReadonlyMap<string, string>,
  renamedDefaults: CollectedAssets["renamedDefaults"],
): Promise<void> {
  const names = packNames(packId, slugs);
  for (const component of components) {
    const slug = slugs.get(component.package)!;
    const folder = join(target, "components", component.isFolder ? slug : "");
    for (const { path, address, text } of component.files) {
      const to = join(folder, component.isFolder ? path : `${slug}${extname(path)}`);
      if (text === undefined) await copy(address, to);
      else {
        await mkdir(dirname(to), { recursive: true });
        await writeFile(to, renameInFile({
          path, text, component: component.package, packId, names, assets: renamedDefaults.get(component.package)!,
        }), "utf8");
      }
    }
    if (component.isFolder && component.package.startsWith("local/")) await keepEntry(component, folder, shownPath(project.boundary.root, component));
  }
}

/**
 * Refuses components that put the name of a renamed default asset together themselves. They would show the file of
 * another component, which has that name now.
 */
async function assertRenamedDefaults(
  { packId, target, bundledPacks }: PackFilesInput,
  slugs: ReadonlyMap<string, string>,
  renamedDefaults: CollectedAssets["renamedDefaults"],
): Promise<void> {
  if ([...renamedDefaults.values()].every(renamed => renamed.size === 0)) return;
  const { files } = await listPackFiles(target, { local: false });
  const { defaultAssets } = await loadDirectoryComponents({ directory: target, packId, files, bundledPacks });
  const names = packNames(packId, slugs);
  refuseIfAny([...renamedDefaults].flatMap(([component, renamed]) => [...renamed.keys()]
    .filter(asset => defaultAssets[names.get(component)!]?.includes(asset) === true)
    .map(asset => `"${component}" and another component both have a default asset ${asset}, and the code of "${component}" puts this name together. `
      + `Change the name in this code and put the file with the new name into ${dirname(defaultAssetCandidates(component, asset)[0]!)}/.`)));
}

/** Writes the timeline, the canvas and the asset overrides with the names of the Pack. */
async function writeDocuments(
  { project, packId, target }: PackFilesInput,
  { timeline, canvas }: Selection,
  slugs: ReadonlyMap<string, string>,
  moved: ReadonlyMap<string, string>,
): Promise<void> {
  if (timeline !== undefined) {
    const renamed = rewriteNleAssetPaths(rewriteNlePackages(timeline, packNames(packId, slugs)), moved).project;
    await writeFile(join(target, packTimelineFile), serializeNleProject(sealNleProject(renamed)), "utf8");
  }
  if (canvas !== undefined) {
    await writeFile(join(target, packCanvasFile), encodeCanvas(rewriteCanvasAssetPaths({ ...canvas, results: {} }, moved).document), "utf8");
  }
  const address = join(project.boundary.root, projectAssetOverridesFile);
  if (!existsSync(address)) return;
  let document: ProjectAssetOverridesDocument;
  try {
    document = parseProjectAssetOverrides(await readFile(address, "utf8"));
  } catch (error) {
    refuse([`${projectAssetOverridesFile} of the project cannot be read. ${errorText(error)}`]);
  }
  const overrides = Object.fromEntries(Object.entries(document.overrides).flatMap(([path, patch]) => {
    const to = moved.get(path);
    return to === undefined ? [] : [[to, patch]];
  }));
  if (Object.keys(overrides).length > 0) {
    await writeFile(join(target, projectAssetOverridesFile), serializeProjectAssetOverrides({ ...document, overrides }), "utf8");
  }
}

/**
 * Copies what a Pack consists of from a project into a new directory: its timeline and canvas with the components and
 * assets they use, or only selected ones. Everything gets a name of the new Pack, so that the Pack needs no other.
 */
export async function writePackFiles(input: PackFilesInput): Promise<{
  /** Folder name of each component by its name in the project. */
  readonly names: ReadonlyMap<string, string>;
  readonly adopted: readonly AdoptedPackContent[];
  /** Components of the bundled Packs that the Pack uses. */
  readonly bundled: ReadonlySet<string>;
  readonly warnings: readonly string[];
}> {
  const { target, packId, signal, onProgress } = input;
  const scripts = join(input.project.boundary.root, "scripts");
  const selection = await selectContent(input);
  signal?.throwIfAborted();
  onProgress?.(0.1);
  const slugs = nameComponents(selection.components.map(component => component.package), packId, input.previousNames);
  const { files, moved, renamedDefaults, warnings } = await collectAssets(input, selection);

  for (const [index, { path, address }] of files.entries()) {
    signal?.throwIfAborted();
    await copy(address, join(target, "assets", path));
    onProgress?.(0.1 + 0.7 * (index + 1) / files.length);
  }
  await writeComponents(input, selection.components, slugs, renamedDefaults);
  await writeDocuments(input, selection, slugs, moved);
  if (input.only === undefined && existsSync(scripts)) {
    for (const { path, address } of (await listPackFiles(scripts, { local: true })).files) await copy(address, join(target, "scripts", path));
  }
  await assertRenamedDefaults(input, slugs, renamedDefaults);
  onProgress?.(0.9);

  const adopted = [
    ...selection.components.flatMap(({ package: name }): readonly AdoptedPackContent[] => {
      const source = parsePackPackageName(name);
      return source === undefined ? [] : [{ kind: "component", name: source.slug, packId: source.packId }];
    }),
    ...[...moved.keys()].flatMap((path): readonly AdoptedPackContent[] => {
      const [, source, name] = /^assets\/packs\/([^/]+)\/(.+)$/u.exec(path) ?? [];
      return source === undefined ? [] : [{ kind: "asset", name: name!, packId: source }];
    }),
  ];
  return { names: slugs, adopted, bundled: selection.bundled, warnings };
}

function readObject(text: string): Readonly<Record<string, unknown>> {
  try {
    const value = JSON.parse(text) as unknown;
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : {};
  } catch {
    return {};
  }
}

/** A project loads its own components from `index.*`. Where a Pack would choose another file, `package.json` names the entry. */
async function keepEntry(component: SourceComponent, folder: string, shownAs: string): Promise<void> {
  const has = (path: string) => component.files.some(file => file.path === path);
  const entry = projectEntries.find(has);
  const inPack = resolvePackComponentEntry(folder);
  if (entry !== undefined && (inPack === undefined || relative(folder, inPack).split(sep).join("/") !== entry)) {
    const address = join(folder, "package.json");
    const manifest = existsSync(address) ? readObject(await readFile(address, "utf8")) : {};
    const others = readObject(JSON.stringify(manifest.exports ?? {}));
    await writeFile(address, `${JSON.stringify({ ...manifest, exports: { ...others, "./hypit": `./${entry}` } }, null, 2)}\n`, "utf8");
  }
  const browserEntry = projectBrowserEntries.find(has);
  const browserEntryInPack = packComponentBrowserEntryCandidates.find(has);
  if (browserEntry !== browserEntryInPack) {
    refuse([`${shownAs}/${browserEntryInPack} would be taken for the scene of the component. Rename it.`]);
  }
}
