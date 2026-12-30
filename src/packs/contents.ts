import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import type { PackContentsProjection } from "@hypit/application";
import { scanPackComponents, type BundledPackSpec } from "@hypit/application/node";
import { decodeCanvas, type CanvasDocument } from "@hypit/canvas";
import { collectNleProjectPackageSymbols, flattenNleAllItems, indexNleProject, readNleProject, rootNleComposition, type NleProject } from "@hypit/nle";
import { loadPackComponents, packageOfferingTitle, type LoadedPackComponents } from "@hypit/nle/pack/node";
import { extractNleAdoptedPackageDependencies } from "@hypit/nle/session/node";
import {
  HypitError,
  parsePackPackageName,
  type PackLocalizedText,
  type ProjectHost,
  type ProjectPackageEnvironment,
} from "@hypit/project";
import { bundledPackageNames } from "./bundled.js";
import { componentUses, readSourceComponent, type SourceComponent } from "./components.js";
import { shownAssetExtensions } from "./documents.js";
import { classifyPackFile, isPackMediaKind, listPackFiles, packCanvasFile, packTimelineFile, type PackFile } from "./files.js";
import { errorText } from "./problems.js";
import { followComponents } from "./references.js";
import { canvasMediaPaths } from "./validate.js";

/** The images, videos and sounds in `assets/` that a card can show. */
function shownAssets(files: readonly PackFile[], used: ReadonlySet<string>): PackContentsProjection["assets"] {
  return files.flatMap(({ path, bytes }) => {
    const classified = path.startsWith("assets/") ? classifyPackFile(path) : undefined;
    const kind = classified !== undefined && "kind" in classified ? classified.kind : undefined;
    return isPackMediaKind(kind) && shownAssetExtensions.has(extname(path).toLowerCase())
      ? [{ path, kind, bytes, used: used.has(path) }]
      : [];
  });
}

async function readText(address: string): Promise<string | undefined> {
  return existsSync(address) ? await readFile(address, "utf8") : undefined;
}

/** What a project contains, as far as a Pack can take it over. */
export type ProjectPackSources = {
  /** Undefined without a timeline or with an empty one. */
  readonly timeline: NleProject | undefined;
  readonly canvas: CanvasDocument | undefined;
  /** Components in `components/` that load. Those of the bundled Packs are left out, because every Hypit has them. */
  readonly components: ReadonlyMap<string, SourceComponent>;
  /** Components that the timeline uses, directly or through others, whether they exist or not. */
  readonly used: ReadonlySet<string>;
  /** Components of the bundled Packs that the timeline uses. */
  readonly usedBundled: ReadonlySet<string>;
  /** Asset files the timeline and the canvas name. */
  readonly documentAssets: ReadonlySet<string>;
};

export async function readProjectPackSources(project: ProjectHost, bundledPacks: readonly BundledPackSpec[]): Promise<ProjectPackSources> {
  const { root } = project.boundary;
  const read = async <Value>(file: string, parse: (text: string) => Value): Promise<Value | undefined> => {
    const text = await readText(join(root, file));
    if (text === undefined) return undefined;
    try {
      return parse(text);
    } catch (cause) {
      throw new HypitError("precondition", "project-document-invalid", `${file} of the project cannot be read. ${errorText(cause)}`, { cause });
    }
  };
  const timeline = await read(packTimelineFile, readNleProject);
  const canvas = await read(packCanvasFile, decodeCanvas);
  const filled = timeline !== undefined && flattenNleAllItems(rootNleComposition(timeline)).length > 0 ? timeline : undefined;
  const drawn = canvas !== undefined && canvas.nodes.length > 0 ? canvas : undefined;

  const bundled = bundledPackageNames(bundledPacks);
  const components = new Map<string, SourceComponent>();
  for (const record of project.components?.localComponents() ?? []) {
    if (!bundled.has(record.package)) components.set(record.package, await readSourceComponent(record.package, join(root, record.path)));
  }
  const names = [...components.keys()];
  const symbols = filled === undefined ? [] : collectNleProjectPackageSymbols(filled).map(symbol => symbol.package);
  return {
    timeline: filled,
    canvas: drawn,
    components,
    used: followComponents(symbols.filter(name => !bundled.has(name)), name => (components.has(name) ? componentUses(components.get(name)!, names) : [])),
    usedBundled: new Set(symbols.filter(name => bundled.has(name))),
    documentAssets: new Set([
      ...(filled === undefined ? [] : indexNleProject(filled).assetPaths()),
      ...(drawn === undefined ? [] : canvasMediaPaths(drawn)),
    ]),
  };
}

/** Default assets of a component, relative to `assets/`. */
export function componentDefaultAssets(environment: ProjectPackageEnvironment, packageName: string): readonly string[] {
  return extractNleAdoptedPackageDependencies({
    environment, packageName, ownerPackId: parsePackPackageName(packageName)?.packId ?? "", allowedDependencyPackIds: new Set(),
  }).companionAssets;
}

/** Where a project keeps a default asset of a component. One that was adopted from a Pack has its assets in a folder of their own. */
export function defaultAssetCandidates(packageName: string, asset: string): readonly string[] {
  const packId = parsePackPackageName(packageName)?.packId;
  return [...(packId === undefined ? [] : [`assets/packs/${packId}/${asset}`]), `assets/${asset}`];
}

export async function projectPackContents(project: ProjectHost, bundledPacks: readonly BundledPackSpec[]): Promise<PackContentsProjection> {
  const { root } = project.boundary;
  const sources = await readProjectPackSources(project, bundledPacks);
  const files = existsSync(join(root, "assets"))
    ? (await listPackFiles(join(root, "assets"), { local: true })).files.map(file => ({ ...file, path: `assets/${file.path}` }))
    : [];
  const existing = new Set(files.map(file => file.path));
  const environment = project.packages;
  const usedAssets = new Set([
    ...sources.documentAssets,
    ...[...sources.used].filter(name => sources.components.has(name)).flatMap(name => componentDefaultAssets(environment, name)
      .flatMap(asset => defaultAssetCandidates(name, asset).filter(path => existing.has(path)).slice(0, 1))),
  ]);
  return {
    hasTimeline: sources.timeline !== undefined,
    hasCanvas: sources.canvas !== undefined,
    components: [...sources.components.keys()].map(name => ({
      package: name,
      used: sources.used.has(name),
      offerings: environment.catalog().filter(entry => entry.package === name)
        .map(entry => ({ offering: entry.id, title: packageOfferingTitle(environment, entry) })),
    })),
    assets: shownAssets(files, usedAssets),
  };
}

const maxLoadedDirectories = 8;
const loadedDirectories = new Map<string, { readonly signature: string; readonly loaded: Promise<LoadedPackComponents> }>();

/** Stops waiting when the signal aborts. The work goes on for others who wait for it. */
function untilAborted<Result>(result: Promise<Result>, signal: AbortSignal | undefined): Promise<Result> {
  if (signal === undefined) return result;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason as Error);
    signal.addEventListener("abort", stop, { once: true });
    void result.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/**
 * Loads the components of a submission directory. A result without problems is kept until one of their files or the
 * timeline changes. Problems may have come from this computer, so they are looked for again.
 */
export async function loadDirectoryComponents(input: {
  readonly directory: string;
  readonly packId: string;
  readonly files: readonly PackFile[];
  readonly bundledPacks: readonly BundledPackSpec[];
  readonly signal?: AbortSignal;
}): Promise<LoadedPackComponents> {
  const { directory, packId, files, bundledPacks, signal } = input;
  const assets = files.filter(file => file.path.startsWith("assets/")).map(file => file.path.slice("assets/".length));
  const sources = files.filter(file => file.path.startsWith("components/") || file.path === packTimelineFile);
  const signature = JSON.stringify([packId, assets, await Promise.all(sources.map(async ({ path, address, bytes }) => [path, bytes, (await stat(address)).mtimeMs]))]);
  const timeline = await readText(join(directory, packTimelineFile));
  const known = loadedDirectories.get(directory);
  loadedDirectories.delete(directory);
  const entry = known?.signature === signature
    ? known
    : { signature, loaded: loadPackComponents({ directory, packId, assets, bundledPacks, ...(timeline === undefined ? {} : { timeline }) }) };
  loadedDirectories.set(directory, entry);
  const forget = () => { if (loadedDirectories.get(directory) === entry) loadedDirectories.delete(directory); };
  entry.loaded.then(({ problems }) => { if (problems.length > 0) forget(); }, forget);
  for (const oldest of [...loadedDirectories.keys()].slice(0, -maxLoadedDirectories)) loadedDirectories.delete(oldest);
  return await untilAborted(entry.loaded, signal);
}

/** What a submission directory contains, for choosing the cards. */
export async function directoryPackContents(directory: string, packId: string, bundledPacks: readonly BundledPackSpec[]): Promise<PackContentsProjection> {
  const { files } = await listPackFiles(directory, { local: true });
  const read = async <Value>(file: string, parse: (text: string) => Value): Promise<Value | undefined> => {
    const text = await readText(join(directory, file));
    // The check reports a document that does not parse. Its contents can be chosen from anyway.
    try { return text === undefined ? undefined : parse(text); } catch { return undefined; }
  };
  const timeline = await read(packTimelineFile, readNleProject);
  const canvas = await read(packCanvasFile, decodeCanvas);
  const components = new Map<string, SourceComponent>();
  for (const { package: name, path } of await scanPackComponents(packId, directory)) components.set(name, await readSourceComponent(name, join(directory, path)));
  const names = [...components.keys()];
  const { offerings, defaultAssets } = await loadDirectoryComponents({ directory, packId, files, bundledPacks });
  const used = followComponents(
    timeline === undefined ? [] : collectNleProjectPackageSymbols(timeline).map(symbol => symbol.package),
    name => (components.has(name) ? componentUses(components.get(name)!, names) : []),
  );
  return {
    hasTimeline: files.some(file => file.path === packTimelineFile),
    hasCanvas: files.some(file => file.path === packCanvasFile),
    components: names.map(name => ({
      package: name,
      used: used.has(name),
      offerings: offerings.filter(entry => entry.package === name).map(({ offering, title }): { offering: string; title: PackLocalizedText } => ({ offering, title })),
    })),
    assets: shownAssets(files, new Set([
      ...(timeline === undefined ? [] : indexNleProject(timeline).assetPaths()),
      ...(canvas === undefined ? [] : canvasMediaPaths(canvas)),
      ...[...used].flatMap(name => defaultAssets[name] ?? []).map(path => `assets/${path}`),
    ])),
  };
}
