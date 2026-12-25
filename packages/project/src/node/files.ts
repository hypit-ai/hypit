import { closeSync, fstatSync, openSync, readFileSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import type { ProjectFiles } from "../files.js";
import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { formatFileVersionFromStat } from "@hypit/media/asset/service/node";
import { assertProjectRelativePath } from "../document-registry.js";
import { HypitError } from "../errors.js";

/** Address of a file on the Node host, with a portable identity inside one canonical Project root. */
export type NodeProjectFile = { readonly path: string; readonly address: string };

function within(root: string, address: string, label: string): string {
  const local = relative(root, address);
  if (isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`)) {
    throw new HypitError("invalid-request", "invalid-project-path", `${label} leaves the Project Boundary.`);
  }
  return local.split(sep).join("/");
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function resolveNodeProjectFile(root: string, path: string, label = "Project file"): Promise<NodeProjectFile> {
  assertProjectRelativePath(path, label);
  let address: string;
  try {
    address = await realpath(resolve(root, path));
  } catch (cause) {
    if (missing(cause)) {
      throw new HypitError("not-found", "project-file-not-found", `${label} ${path} does not exist.`, { cause });
    }
    throw cause;
  }
  const canonical = within(root, address, label);
  if (!(await stat(address)).isFile()) {
    throw new HypitError("invalid-request", "invalid-project-path", `${label} ${path} is not a regular file.`);
  }
  return { path: canonical, address };
}

function projectFileVersion(address: string, info: BigIntStats): string {
  return formatFileVersionFromStat(info, address);
}

export function createNodeProjectFiles(root: string): ProjectFiles {
  const inspect = (path: string) => {
    assertProjectRelativePath(path);
    const address = realpathSync(resolve(root, path));
    const canonical = within(root, address, "Project file");
    const info = statSync(address, { bigint: true });
    if (!info.isFile()) throw new Error(`Project file ${path} is not a regular file.`);
    return { path: canonical, address, size: Number(info.size), version: projectFileVersion(address, info) };
  };
  return {
    resolve: inspect,
    read(path, maximumBytes) {
      const file = inspect(path);
      if (maximumBytes !== undefined && file.size > maximumBytes) throw new Error(`Project file ${path} exceeds ${maximumBytes} bytes.`);
      const descriptor = openSync(file.address, "r");
      try {
        const version = () => projectFileVersion(file.address, fstatSync(descriptor, { bigint: true }));
        const changed = () => new Error(`Project file ${path} changed while being read.`);
        if (version() !== file.version) throw changed();
        const bytes = readFileSync(descriptor);
        if (version() !== file.version || inspect(path).version !== file.version) throw changed();
        return { ...file, bytes };
      } finally {
        closeSync(descriptor);
      }
    },
    resourceVersion(address: string): string | undefined {
      try {
        const info = statSync(address, { bigint: true });
        if (!info.isFile()) return undefined;
        return projectFileVersion(address, info);
      } catch {
        return undefined;
      }
    },
  } satisfies ProjectFiles;
}

/** Resolve an output whose leaf may be new, checking each directory before creating descendants. */
export async function prepareNodeProjectFile(root: string, path: string, options: {
  readonly label?: string;
  readonly createDirectories?: boolean;
} = {}): Promise<NodeProjectFile> {
  const label = options.label ?? "Project file";
  assertProjectRelativePath(path, label);
  const target = resolve(root, path);
  let parent: string;
  if (options.createDirectories) {
    parent = root;
    for (const part of path.split("/").slice(0, -1)) {
      const directory = resolve(parent, part);
      await mkdir(directory).catch(error => {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      });
      parent = await realpath(directory);
      within(root, parent, label);
      if (!(await stat(parent)).isDirectory()) throw new Error(`${label} requires a directory at ${part}.`);
    }
  } else {
    parent = await realpath(dirname(target));
    within(root, parent, label);
  }
  const address = resolve(parent, path.split("/").at(-1)!);
  const canonical = within(root, address, label);
  const exists = await lstat(address).then(() => true, error => {
    if (missing(error)) return false;
    throw error;
  });
  return exists ? await resolveNodeProjectFile(root, canonical, label) : { path: canonical, address };
}

/** Resolve or create an output directory strictly inside one canonical Project Boundary. */
export async function prepareNodeProjectDirectory(
  root: string,
  path: string,
  label = "Project directory",
): Promise<NodeProjectFile> {
  assertProjectRelativePath(path, label);
  let current = root;
  for (const part of path.split("/")) {
    const directory = resolve(current, part);
    await mkdir(directory).catch(error => {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    });
    current = await realpath(directory);
    within(root, current, label);
    if (!(await stat(current)).isDirectory()) throw new Error(`${label} requires a directory at ${part}.`);
  }
  return { path: within(root, current, label), address: current };
}
