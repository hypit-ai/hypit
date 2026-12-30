import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { packOriginFile } from "@hypit/application/node";
import { discoverProjectComponents, type DiscoveredProjectComponent } from "@hypit/project/node";
import { builtinComponentsDirectory } from "../node/builtin-components.js";

/*
 * The components that every new project gets. They are ordinary files there, so a Pack brings one along only when its
 * author has changed it.
 */

let shipped: Promise<ReadonlyMap<string, DiscoveredProjectComponent>> | undefined;

/** The components that come with Hypit, by their path below `components/`. */
export function builtinComponents(): Promise<ReadonlyMap<string, DiscoveredProjectComponent>> {
  shipped ??= discoverProjectComponents(builtinComponentsDirectory())
    .then(found => new Map(found.map(component => [component.componentName, component])));
  return shipped;
}

/** Files of a component by their name in it. What systems and downloads add does not belong to it. */
async function sourceFiles(component: DiscoveredProjectComponent): Promise<ReadonlyMap<string, string>> {
  if (component.sourceKind === "file") return new Map([[basename(component.sourcePath), component.sourcePath]]);
  const entries = await readdir(component.sourcePath, { recursive: true, withFileTypes: true });
  return new Map(entries.filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
    .map(address => [relative(component.sourcePath, address).split(sep).join("/"), address] as const)
    .filter(([path]) => path !== packOriginFile && !path.split("/").some(name => name.startsWith("."))));
}

/** Whether a component is an unchanged copy of the one that comes with Hypit. */
export async function isUnchangedBuiltin(component: DiscoveredProjectComponent): Promise<boolean> {
  const original = (await builtinComponents()).get(component.componentName);
  if (original === undefined) return false;
  const [files, originals] = await Promise.all([sourceFiles(component), sourceFiles(original)]);
  if (files.size !== originals.size) return false;
  const same = await Promise.all([...files].map(async ([path, address]) => {
    const from = originals.get(path);
    return from !== undefined && (await readFile(address)).equals(await readFile(from));
  }));
  return same.every(Boolean);
}

/** The folders that hold the components that come with Hypit, such as `effects`. No other component can have such a path. */
export async function builtinFolders(): Promise<ReadonlySet<string>> {
  const folders = new Set<string>();
  for (const name of (await builtinComponents()).keys()) {
    for (let folder = dirname(name); folder !== "."; folder = dirname(folder)) folders.add(folder);
  }
  return folders;
}
