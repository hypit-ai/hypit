import { constants, lstatSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { packManifestFile } from "@hypit/application";
import { sha256File } from "@hypit/application/node";
import { builtinComponents, builtinPackDirectory } from "@hypit/nle/pack/node";
import { discoverProjectComponents } from "@hypit/project/node";
import { listPackFiles, type PackFile } from "./files.js";

/** A component directory moves as one unit. All other files move independently. */
async function readBase(directory: string) {
  const components = await builtinComponents();
  const folders = new Set([...components.values()].map(component => component.relativePath));
  const { files, problems } = await listPackFiles(directory, { local: true, workspaceRoot: true });
  if (problems.length) throw new Error(`Invalid bundled Pack file: ${problems[0]!.file}`);
  return { directory: resolve(directory), folders, units: groupFiles(files, folders) };
}

function groupFiles(files: readonly PackFile[], folders: ReadonlySet<string>) {
  const units = new Map<string, PackFile[]>();
  for (const file of files) {
    if (file.path === packManifestFile) continue;
    const unit = componentFolder(file.path, folders) ?? file.path;
    const group = units.get(unit) ?? [];
    group.push(file);
    units.set(unit, group);
  }
  return units;
}

function componentFolder(path: string, folders: ReadonlySet<string>): string | undefined {
  for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
    const folder = path.slice(0, i);
    if (folders.has(folder)) return folder;
  }
  return undefined;
}

let bundled: ReturnType<typeof readBase> | undefined;

function basePack() {
  if (builtinPackDirectory) return bundled ??= readBase(builtinPackDirectory);
}

/** Asset references can resolve to the base without making those files part of the listing. */
export async function availableAssetPaths(files: readonly PackFile[]): Promise<ReadonlySet<string>> {
  const base = await basePack();
  const paths = new Set(files.filter(file => file.path.startsWith("assets/")).map(file => file.path));
  if (base) {
    for (const path of base.units.keys()) if (path.startsWith("assets/")) paths.add(path);
  }
  return paths;
}

/** Never descend through a link or replace a project file with a folder. */
async function ensureParent(root: string, path: string): Promise<boolean> {
  let parent = root;
  for (const name of path.split("/").slice(0, -1)) {
    parent = join(parent, name);
    const info = lstatSync(parent, { throwIfNoEntry: false });
    if (!info) await mkdir(parent);
    else if (!info.isDirectory()) return false;
  }
  return true;
}

/** Project initialization only. Existing entries, including partial component folders, always win. */
export async function hydrateProject(root: string): Promise<void> {
  const base = await basePack();
  if (!base) return;
  const components = join(root, "components");
  const existing = lstatSync(components, { throwIfNoEntry: false })?.isDirectory()
    ? await discoverProjectComponents(components) : [];
  const occupied = new Set(existing.map(component => `components/${component.componentName}`));
  for (const [path, files] of base.units) {
    if (occupied.has(path) || componentFolder(path, occupied)) continue;
    const dest = join(root, path);
    if (!await ensureParent(root, path) || lstatSync(dest, { throwIfNoEntry: false })) continue;
    if (!base.folders.has(path)) {
      await copyFile(files[0]!.address, dest, constants.COPYFILE_EXCL);
      continue;
    }
    // A failed copy must not leave an incomplete component that shadows the base on retry.
    const stage = await mkdtemp(join(dirname(dest), ".hydrate-"));
    try {
      for (const file of files) {
        const target = join(stage, file.path.slice(path.length + 1));
        await mkdir(dirname(target), { recursive: true });
        await copyFile(file.address, target, constants.COPYFILE_EXCL);
      }
      await rename(stage, dest);
    } finally {
      await rm(stage, { force: true, recursive: true });
    }
  }
}

async function matchesBase(files: readonly PackFile[], originals: readonly PackFile[]): Promise<boolean> {
  if (files.length !== originals.length) return false;
  for (const [index, file] of files.entries()) {
    const original = originals[index]!;
    if (file.path !== original.path || file.bytes !== original.bytes) return false;
    try {
      const [left, right] = await Promise.all([sha256File(file.address), sha256File(original.address)]);
      if (left !== right) return false;
    } catch {
      // A comparison failure cannot justify leaving anything out of an upload.
      return false;
    }
  }
  return true;
}

/** Select archive entries without modifying the project or its base. Both lists use Pack path order. */
export async function dehydratePack(root: string, files: readonly PackFile[]): Promise<readonly PackFile[]> {
  const base = await basePack();
  if (!base || resolve(root) === base.directory) return files;
  const omitted = new Set<PackFile>();
  for (const [unit, entries] of groupFiles(files, base.folders)) {
    const originals = base.units.get(unit);
    if (originals && await matchesBase(entries, originals)) {
      for (const entry of entries) omitted.add(entry);
    }
  }
  return files.filter(file => !omitted.has(file));
}
