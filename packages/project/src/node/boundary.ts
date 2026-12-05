import { access, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export const projectManifestFile = "hypit.project.json";

async function containsManifest(directory: string): Promise<boolean> {
  try {
    await access(join(directory, projectManifestFile));
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

/** The nearest directory at or above `start` that contains `hypit.project.json`, if any. */
export async function findNodeProjectBoundary(start: string): Promise<string | undefined> {
  let path = await realpath(resolve(start));
  for (;;) {
    if (await containsManifest(path)) return path;
    const parent = dirname(path);
    if (parent === path) return undefined;
    path = parent;
  }
}

/** The Project Boundary that contains `start`; fails when there is none. */
export async function resolveNodeProjectBoundary(start: string): Promise<string> {
  const root = await findNodeProjectBoundary(start);
  if (root === undefined) throw new Error(`No Hypit project contains ${start}.`);
  return root;
}

/**
 * Rejects a new Project Boundary at `directory` when an ancestor already is one.
 * `directory` may not exist yet; its nearest existing ancestor is inspected.
 */
export async function assertNodeProjectBoundaryNotNested(directory: string): Promise<void> {
  let ancestor = dirname(resolve(directory));
  for (;;) {
    const existing = await realpath(ancestor).then(() => true, () => false);
    if (existing) break;
    const parent = dirname(ancestor);
    if (parent === ancestor) return;
    ancestor = parent;
  }
  const enclosing = await findNodeProjectBoundary(ancestor);
  if (enclosing !== undefined) {
    throw new Error(`${resolve(directory)} is inside the Hypit project ${enclosing}; projects do not nest.`);
  }
}
