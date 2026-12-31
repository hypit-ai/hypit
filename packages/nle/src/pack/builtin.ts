import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverProjectComponents, type DiscoveredProjectComponent } from "@hypit/project/node";

/** The same location relative to src/pack and dist/pack. */
const directory = fileURLToPath(new URL("../../builtin/", import.meta.url));
export const builtinPackDirectory = existsSync(join(directory, "pack.json")) ? directory : undefined;

let shipped: Promise<ReadonlyMap<string, DiscoveredProjectComponent>> | undefined;

/** The components that come with Hypit, by their path below `components/`. */
export async function builtinComponents(): Promise<ReadonlyMap<string, DiscoveredProjectComponent>> {
  if (!builtinPackDirectory) return new Map();
  shipped ??= discoverProjectComponents(join(builtinPackDirectory, "components"))
    .then(found => new Map(found.map(component => [component.componentName, component])));
  return shipped;
}

/** The folders that hold the components that come with Hypit, such as `effects`. No other component can have such a path. */
export async function builtinFolders(): Promise<ReadonlySet<string>> {
  const folders = new Set<string>();
  for (const name of (await builtinComponents()).keys()) {
    for (let folder = dirname(name); folder !== "."; folder = dirname(folder)) folders.add(folder);
  }
  return folders;
}
