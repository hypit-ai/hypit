import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadPackComponents, type LoadedPackComponents } from "@hypit/nle/pack/node";
import { availableAssetPaths } from "./builtin.js";
import { packTimelineFile, type PackFile } from "./files.js";

/** Load the extracted archive in isolation, using only its saved timeline. */
export async function loadDirectoryComponents(directory: string, files: readonly PackFile[]): Promise<LoadedPackComponents> {
  const assets = await availableAssetPaths(files);
  const timeline = join(directory, packTimelineFile);
  return loadPackComponents({
    directory,
    files: [...assets],
    ...(existsSync(timeline) ? { timeline: await readFile(timeline, "utf8") } : {}),
  });
}
