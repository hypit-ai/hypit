import { existsSync } from "node:fs";
import { join } from "node:path";
import { discoverProjectComponents, type DiscoveredProjectComponent } from "@hypit/project/node";
import { dehydratePack } from "./builtin.js";
import { listPackFiles } from "./files.js";

/** Show the same component selection as directory publication. */
export async function findOwnComponents(directory: string): Promise<readonly DiscoveredProjectComponent[]> {
  const root = join(directory, "components");
  if (!existsSync(root)) return [];
  const found = await discoverProjectComponents(root);
  const { files } = await listPackFiles(root, { local: true });
  const selected = await dehydratePack(directory, files.map(file => ({ ...file, path: `components/${file.path}` })));
  return found.filter(({ relativePath }) => selected.some(file => file.path === relativePath || file.path.startsWith(`${relativePath}/`)));
}
