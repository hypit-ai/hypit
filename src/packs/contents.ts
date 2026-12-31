import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { PackContentsProjection } from "@hypit/application";
import { decodeCanvas } from "@hypit/canvas";
import { collectNleProjectComponents, flattenNleAllItems, indexNleProject, readNleProject, rootNleComposition } from "@hypit/nle";
import { componentAssets, componentOfferingTitle, loadPackComponents, type LoadedPackComponents } from "@hypit/nle/pack/node";
import { HypitError, type ProjectHost } from "@hypit/project";
import { findOwnComponents } from "./components.js";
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

export async function projectPackContents(project: ProjectHost): Promise<PackContentsProjection> {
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
  const used = new Set(filled === undefined ? [] : collectNleProjectComponents(filled));
  const documentAssets = [
    ...(filled === undefined ? [] : indexNleProject(filled).assetPaths()),
    ...(drawn === undefined ? [] : canvasMediaPaths(drawn)),
  ];
  const files = existsSync(join(root, "assets"))
    ? (await listPackFiles(join(root, "assets"), { local: true })).files.map(file => ({ ...file, path: `assets/${file.path}` }))
    : [];
  const environment = project.componentEnvironment;
  // A component that does not load is not in the environment.
  const names = (await findOwnComponents(root)).map(entry => entry.componentName).filter(name => environment.module(name) !== undefined);
  return {
    hasTimeline: filled !== undefined,
    hasCanvas: drawn !== undefined,
    components: names.map(name => ({
      component: name,
      used: used.has(name),
      offerings: environment.offerings(name).map(entry => ({
        offering: entry.id,
        title: componentOfferingTitle(environment, entry),
        ...(entry.media?.poster === undefined ? {} : { poster: `components/${name}/${entry.media.poster}` }),
        ...(entry.media?.motion === undefined ? {} : { motion: `components/${name}/${entry.media.motion}` }),
      })),
    })),
    assets: shownAssets(files, new Set([
      ...documentAssets,
      ...names.filter(name => used.has(name)).flatMap(name => componentAssets(environment, name)),
    ])),
  };
}

export async function loadDirectoryComponents(directory: string, files: readonly PackFile[]): Promise<LoadedPackComponents> {
  const assets = files.map(file => file.path).filter(path => path.startsWith("assets/"));
  const timeline = await readText(join(directory, packTimelineFile));
  return loadPackComponents({ directory, files: assets, ...(timeline === undefined ? {} : { timeline }) });
}
