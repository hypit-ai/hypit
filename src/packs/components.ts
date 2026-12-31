import { readFile } from "node:fs/promises";
import { loadPackComponents, type LoadedPackComponents } from "@hypit/nle/pack/node";
import { projectTimelineFile } from "@hypit/project";
import { availableAssetPaths } from "./builtin.js";
import type { PackFile } from "./files.js";

/** Load the extracted archive in isolation, using only its saved timeline. */
export async function loadDirectoryComponents(directory: string, files: readonly PackFile[]): Promise<LoadedPackComponents> {
  const assets = await availableAssetPaths(files);
  const timeline = files.find(file => file.path === projectTimelineFile);
  return loadPackComponents({
    directory,
    files: [...assets],
    ...(timeline ? { timeline: await readFile(timeline.address, "utf8") } : {}),
  });
}
