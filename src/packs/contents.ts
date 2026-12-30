import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import type { PackContentsProjection } from "@hypit/application";
import { decodeCanvas, type CanvasDocument } from "@hypit/canvas";
import { collectNleProjectComponents, flattenNleAllItems, indexNleProject, readNleProject, rootNleComposition, type NleProject } from "@hypit/nle";
import { componentAssets, componentOfferingTitle, loadPackComponents, type LoadedPackComponents } from "@hypit/nle/pack/node";
import { HypitError, type ProjectHost } from "@hypit/project";
import { findOwnComponents, readSourceComponent, type SourceComponent } from "./components.js";
import { classifyPackFile, isPackMediaKind, listPackFiles, packCanvasFile, packTimelineFile, shownAssetExtensions, type PackFile } from "./files.js";
import { errorText } from "./problems.js";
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
  /** Components in `components/`, without those that come with Hypit and that nobody changed. */
  readonly components: ReadonlyMap<string, SourceComponent>;
  /** Components that the timeline uses, whether they exist or not. */
  readonly used: ReadonlySet<string>;
  /** Asset files the timeline and the canvas name. */
  readonly documentAssets: ReadonlySet<string>;
};

export async function readProjectPackSources(project: ProjectHost): Promise<ProjectPackSources> {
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
  const components = await Promise.all((await findOwnComponents(root)).map(readSourceComponent));
  return {
    timeline: filled,
    canvas: drawn,
    components: new Map(components.map(component => [component.name, component])),
    used: new Set(filled === undefined ? [] : collectNleProjectComponents(filled)),
    documentAssets: new Set([
      ...(filled === undefined ? [] : indexNleProject(filled).assetPaths()),
      ...(drawn === undefined ? [] : canvasMediaPaths(drawn)),
    ]),
  };
}

export async function projectPackContents(project: ProjectHost): Promise<PackContentsProjection> {
  const { root } = project.boundary;
  const sources = await readProjectPackSources(project);
  const files = existsSync(join(root, "assets"))
    ? (await listPackFiles(join(root, "assets"), { local: true })).files.map(file => ({ ...file, path: `assets/${file.path}` }))
    : [];
  const environment = project.componentEnvironment;
  // A component that does not load is not in the environment.
  const names = [...sources.components.keys()].filter(name => environment.module(name) !== undefined);
  return {
    hasTimeline: sources.timeline !== undefined,
    hasCanvas: sources.canvas !== undefined,
    components: names.map(name => ({
      component: name,
      used: sources.used.has(name),
      offerings: environment.offerings(name).map(entry => ({
        offering: entry.id,
        title: componentOfferingTitle(environment, entry),
        ...(entry.media?.poster === undefined ? {} : { poster: `components/${name}/${entry.media.poster}` }),
        ...(entry.media?.motion === undefined ? {} : { motion: `components/${name}/${entry.media.motion}` }),
      })),
    })),
    assets: shownAssets(files, new Set([
      ...sources.documentAssets,
      ...names.filter(name => sources.used.has(name)).flatMap(name => componentAssets(environment, name)).map(path => `assets/${path}`),
    ])),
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
  readonly files: readonly PackFile[];
  readonly signal?: AbortSignal;
}): Promise<LoadedPackComponents> {
  const { directory, files, signal } = input;
  const assets = files.filter(file => file.path.startsWith("assets/")).map(file => file.path.slice("assets/".length));
  const sources = files.filter(file => file.path.startsWith("components/") || file.path === packTimelineFile);
  const signature = JSON.stringify([assets, await Promise.all(sources.map(async ({ path, address, bytes }) => [path, bytes, (await stat(address)).mtimeMs]))]);
  const timeline = await readText(join(directory, packTimelineFile));
  const known = loadedDirectories.get(directory);
  loadedDirectories.delete(directory);
  const entry = known?.signature === signature
    ? known
    : { signature, loaded: loadPackComponents({ directory, files: assets, ...(timeline === undefined ? {} : { timeline }) }) };
  loadedDirectories.set(directory, entry);
  const forget = () => { if (loadedDirectories.get(directory) === entry) loadedDirectories.delete(directory); };
  entry.loaded.then(({ problems }) => { if (problems.length > 0) forget(); }, forget);
  for (const oldest of [...loadedDirectories.keys()].slice(0, -maxLoadedDirectories)) loadedDirectories.delete(oldest);
  return await untilAborted(entry.loaded, signal);
}

/** What a submission directory contains, for choosing the cards. */
export async function directoryPackContents(directory: string): Promise<PackContentsProjection> {
  const { files } = await listPackFiles(directory, { local: true });
  const read = async <Value>(file: string, parse: (text: string) => Value): Promise<Value | undefined> => {
    const text = await readText(join(directory, file));
    // The check reports a document that does not parse. Its contents can be chosen from anyway.
    try { return text === undefined ? undefined : parse(text); } catch { return undefined; }
  };
  const timeline = await read(packTimelineFile, readNleProject);
  const canvas = await read(packCanvasFile, decodeCanvas);
  const names = (await findOwnComponents(directory)).map(component => component.componentName);
  const { offerings, assets } = await loadDirectoryComponents({ directory, files });
  const used = new Set(timeline === undefined ? [] : collectNleProjectComponents(timeline));
  return {
    hasTimeline: files.some(file => file.path === packTimelineFile),
    hasCanvas: files.some(file => file.path === packCanvasFile),
    components: names.map(name => ({
      component: name,
      used: used.has(name),
      offerings: offerings.filter(entry => entry.component === name)
        .map(({ offering, title, poster, motion }) => ({
          offering,
          title,
          ...(poster === undefined ? {} : { poster }),
          ...(motion === undefined ? {} : { motion }),
        })),
    })),
    assets: shownAssets(files, new Set([
      ...(timeline === undefined ? [] : indexNleProject(timeline).assetPaths()),
      ...(canvas === undefined ? [] : canvasMediaPaths(canvas)),
      ...names.filter(name => used.has(name)).flatMap(name => assets[name] ?? []).map(path => `assets/${path}`),
    ])),
  };
}
