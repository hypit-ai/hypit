import { access, readdir, stat } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import type { ProjectDiscoveredDocument, ProjectDocumentKind } from "../types.js";
import { projectManifestFile } from "./boundary.js";

const ignoredDirectories = new Set([
  "node_modules",
  "media",
  "packages",
  "exports",
]);

const maxDepth = 6;
const maxDocuments = 500;

async function containsManifest(directory: string): Promise<boolean> {
  return await access(join(directory, projectManifestFile)).then(() => true, () => false);
}

async function documentTitle(address: string, kind: ProjectDocumentKind): Promise<string> {
  const title = await kind.title?.(address).catch(() => undefined);
  if (title !== undefined && title.trim().length > 0) return title.trim();
  const name = basename(address);
  return name.slice(0, name.length - kind.suffix.length) || name;
}

/** Lists the owner documents of one Project Boundary, stopping at nested boundaries. */
export async function discoverNodeProjectDocuments(
  root: string,
  kinds: readonly ProjectDocumentKind[],
): Promise<readonly Omit<ProjectDiscoveredDocument, "open">[]> {
  const results: Omit<ProjectDiscoveredDocument, "open">[] = [];
  if (kinds.length === 0) return results;

  async function walk(directory: string, depth: number): Promise<void> {
    if (depth > maxDepth || results.length >= maxDocuments) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxDocuments) return;
      const address = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || ignoredDirectories.has(entry.name)) continue;
        if (await containsManifest(address)) continue;
        await walk(address, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      const kind = kinds.find((candidate) => lower.endsWith(candidate.suffix));
      if (kind === undefined) continue;
      const info = await stat(address).catch(() => undefined);
      if (info === undefined || !info.isFile()) continue;
      results.push({
        owner: kind.owner,
        path: relative(root, address).split(sep).join("/"),
        title: await documentTitle(address, kind),
        modifiedAt: info.mtime.toISOString(),
      });
    }
  }

  await walk(root, 0);
  results.sort((left, right) => {
    const timeOrder = right.modifiedAt.localeCompare(left.modifiedAt);
    return timeOrder !== 0 ? timeOrder : left.path.localeCompare(right.path);
  });
  return results;
}
