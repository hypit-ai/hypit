import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { copyFile, cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  assertPackComponentSlug,
  assertRemotePackId,
  packComponentAdoptedPath,
  packComponentBrowserEntryCandidates,
  packComponentEntryCandidates,
  packComponentPackageName,
} from "@hypit/project";
import { componentCodeExtensions } from "@hypit/project/node";
import { replacePath, stagedPath } from "./replace.js";

export { packComponentBrowserEntryCandidates, packComponentEntryCandidates };

const codeExtensions = [".tsx", ".ts", ".mjs", ".js"] as const;

/**
 * Folder in a bundled component package with the files of the Pack itself: `display.json`,
 * `contents.json` and `media/`. They belong at the Pack root, never inside the component.
 */
export const bundledPackFilesFolder = "pack";

export function isBundledPackFilesFolder(componentRoot: string, path: string): boolean {
  return relative(componentRoot, path) === bundledPackFilesFolder && existsSync(join(path, "display.json"));
}

export function resolveInsideDirectory(dirReal: string, relPath: string): string | undefined {
  const candidate = resolve(dirReal, relPath);
  if (!existsSync(candidate)) return undefined;
  const real = realpathSync(candidate);
  const rel = relative(dirReal, real);
  if (rel === "" || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return undefined;
  return real;
}

/**
 * Resolve the runnable Hypit entry file inside a Pack component directory.
 * `package.json` is completely optional; when present, `exports["./hypit"]` is respected first.
 */
export function resolvePackComponentEntry(
  dirPath: string,
  pkgJson?: Readonly<Record<string, unknown>>,
): string | undefined {
  if (!existsSync(dirPath)) return undefined;
  const dirReal = realpathSync(dirPath);
  let parsedPkg = pkgJson;
  if (parsedPkg === undefined) {
    const pkgJsonPath = join(dirReal, "package.json");
    if (existsSync(pkgJsonPath)) {
      try {
        const raw = JSON.parse(statSync(pkgJsonPath).isFile() ? readFileSync(pkgJsonPath, "utf8") : "{}") as unknown;
        if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
          parsedPkg = raw as Readonly<Record<string, unknown>>;
        }
      } catch {
        // Fall through to conventional entry filenames.
      }
    }
  }
  const exportsField = parsedPkg?.exports;
  if (exportsField !== null && typeof exportsField === "object" && !Array.isArray(exportsField)) {
    const hypitExport = (exportsField as Readonly<Record<string, unknown>>)["./hypit"];
    if (typeof hypitExport === "string") {
      const found = resolveInsideDirectory(dirReal, hypitExport);
      if (found !== undefined) return found;
    } else if (hypitExport !== null && typeof hypitExport === "object" && !Array.isArray(hypitExport)) {
      const record = hypitExport as Readonly<Record<string, unknown>>;
      for (const key of ["hypit-source", "default", "import"]) {
        const value = record[key];
        if (typeof value === "string") {
          const found = resolveInsideDirectory(dirReal, value);
          if (found !== undefined) return found;
        }
      }
    }
  }
  for (const rel of packComponentEntryCandidates) {
    const found = resolveInsideDirectory(dirReal, rel);
    if (found !== undefined) return found;
  }
  return undefined;
}

function shouldCopyPackComponentPath(sourceRoot: string, sourcePath: string): boolean {
  if (sourcePath === sourceRoot) return true;
  if (isBundledPackFilesFolder(sourceRoot, sourcePath)) return false;
  const name = basename(sourcePath);
  if (
    name === "node_modules"
    || name === ".git"
    || name === ".DS_Store"
    || name === ".turbo"
    || name === "previews"
    || name === "test"
    || name === "tests"
    || name === "tsconfig.json"
    || (name.startsWith("tsconfig.") && name.endsWith(".json"))
    || name.endsWith(".tsbuildinfo")
  ) {
    return false;
  }
  return true;
}

/** The files of a component that are copied with it, relative to its folder and in a fixed order. */
export async function listPackComponentFiles(source: string): Promise<readonly string[]> {
  const files: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (!shouldCopyPackComponentPath(source, path)) continue;
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) files.push(relative(source, path).split(sep).join("/"));
    }
  };
  await walk(source);
  return files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Licenses, type declarations and source maps. The component behaves the same with others or without them. */
const describesComponent = /(?:\.(?:map|d\.[cm]?ts)|(?:^|\/)(?:licen[cs]e|notice)(?:[-_][^/.]*)?)$/iu;
/** Text for people, unless the code imports it. */
const documentFile = /\.(?:md|txt)$/iu;

/** What `package.json` says about loading the component. The version of a bundled one changes with every Hypit. */
function loadingFacts(text: string): string {
  try {
    const { exports, imports, browser, type, sideEffects } = JSON.parse(text) as Readonly<Record<string, unknown>>;
    return JSON.stringify({ exports, imports, browser, type, sideEffects });
  } catch {
    return text;
  }
}

/** SHA-256 of what decides how a component behaves. */
async function hashPackComponent(source: string): Promise<string> {
  const hash = createHash("sha256");
  if ((await stat(source)).isFile()) return hash.update(extname(source)).update(await readFile(source)).digest("hex");
  const files = (await listPackComponentFiles(source)).filter(file => !describesComponent.test(file));
  const code = files.some(file => documentFile.test(file))
    ? await Promise.all(files.filter(file => (codeExtensions as readonly string[]).includes(extname(file))).map(file => readFile(join(source, file), "utf8")))
    : [];
  for (const file of files) {
    if (documentFile.test(file) && !code.some(text => text.includes(basename(file)))) continue;
    const bytes = await readFile(join(source, file));
    const content = file === "package.json" ? Buffer.from(loadingFacts(bytes.toString("utf8"))) : bytes;
    hash.update(`${file}\0${content.length}\0`).update(content);
  }
  return hash.digest("hex");
}

/**
 * Beside the components of a Pack in a project: for each one, the state of the Pack's component that it was copied
 * from or last compared with. Editing the copy does not change it, so only a new version of the Pack asks again.
 */
const copiedFromFile = ".copied-from.json";

async function readCopiedFrom(packParent: string): Promise<Readonly<Record<string, unknown>>> {
  try {
    const value = JSON.parse(await readFile(join(packParent, copiedFromFile), "utf8")) as unknown;
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : {};
  } catch {
    return {};
  }
}

async function writeCopiedFrom(packParent: string, slug: string, hash: string): Promise<void> {
  const current = await readCopiedFrom(packParent);
  if (current[slug] === hash) return;
  const next = Object.fromEntries(Object.entries({ ...current, [slug]: hash }).sort(([a], [b]) => a.localeCompare(b)));
  await writeFile(join(packParent, copiedFromFile), `${JSON.stringify(next, null, 2)}\n`, "utf8");
}

/** The copy of a component in a project, which may be a folder or a single file whatever the Pack has now. */
function findProjectCopy(packParent: string, slug: string): string | undefined {
  return [slug, ...codeExtensions.map(extension => `${slug}${extension}`)]
    .map(name => join(packParent, name))
    .find(path => existsSync(path));
}

export type CopyPackComponentIntoProjectRequest = {
  readonly projectRoot: string;
  readonly packId: string;
  readonly slug: string;
  /** Source component directory or single `.ts`/`.tsx`/`.js`/`.mjs` file inside the Pack. */
  readonly sourcePath: string;
  /** Replace a copy the project already has. It is kept by default. */
  readonly replace?: boolean;
};

export type CopyPackComponentIntoProjectResult = {
  readonly package: string;
  readonly adoptedPath: string;
  readonly reused: boolean;
};

function packParentIn(projectRoot: string, packId: string): string {
  return join(projectRoot, "components", "packs", packId);
}

/**
 * How the copy of a Pack component in a project relates to the component in the Pack. `settled` is a copy that differs
 * although the Pack has not changed since it was made, because someone edited it or chose to keep it. `different`
 * comes from another version of the Pack.
 */
export type PackComponentState = "absent" | "same" | "settled" | "different";

export async function comparePackComponent(
  request: Omit<CopyPackComponentIntoProjectRequest, "replace">,
): Promise<PackComponentState> {
  const packParent = packParentIn(request.projectRoot, request.packId);
  const copy = findProjectCopy(packParent, request.slug);
  if (copy === undefined) return "absent";
  const offered = await hashPackComponent(realpathSync(resolve(request.sourcePath)));
  if (await hashPackComponent(copy) === offered) return "same";
  return (await readCopiedFrom(packParent))[request.slug] === offered ? "settled" : "different";
}

/** Which of the given components the code of a component names, for example because it shows one of their Offerings. */
export async function findNamedPackComponents(source: string, names: readonly string[]): Promise<ReadonlySet<string>> {
  const files = (await stat(source)).isDirectory() ? (await listPackComponentFiles(source)).map(file => join(source, file)) : [source];
  const found = new Set<string>();
  for (const file of files) {
    if (!componentCodeExtensions.has(extname(file)) && extname(file) !== ".json") continue;
    const text = await readFile(file, "utf8");
    for (const name of names) if (text.includes(name)) found.add(name);
  }
  return found;
}

/** Copy a Pack component (directory or single file) by value into `<projectRoot>/components/packs/<packId>/<slug>`. */
export async function copyPackComponentIntoProject(
  request: CopyPackComponentIntoProjectRequest,
): Promise<CopyPackComponentIntoProjectResult> {
  assertRemotePackId(request.packId, "Pack id");
  assertPackComponentSlug(request.slug, "Pack component slug");
  const packageName = packComponentPackageName(request.packId, request.slug);
  const sourceReal = realpathSync(resolve(request.sourcePath));
  const sourceInfo = await stat(sourceReal);
  const packParent = packParentIn(request.projectRoot, request.packId);

  const isSingleFile = sourceInfo.isFile();
  if (!isSingleFile && !sourceInfo.isDirectory()) {
    throw new Error(`Pack component source ${request.sourcePath} must be a file or directory.`);
  }
  const fileExt = isSingleFile ? extname(sourceReal) : "";
  if (isSingleFile && !(codeExtensions as readonly string[]).includes(fileExt)) {
    throw new Error(`Unsupported single-file Pack component extension "${fileExt}" at ${request.sourcePath}.`);
  }
  if (!isSingleFile && resolvePackComponentEntry(sourceReal) === undefined) {
    throw new Error(`Pack component ${packageName} (${request.sourcePath}) has no loadable Hypit entry.`);
  }

  const existing = findProjectCopy(packParent, request.slug);
  const offered = await hashPackComponent(sourceReal);
  if (existing !== undefined && (request.replace !== true || await hashPackComponent(existing) === offered)) {
    await writeCopiedFrom(packParent, request.slug, offered);
    return {
      package: packageName,
      adoptedPath: relative(request.projectRoot, existing).split(sep).join("/"),
      reused: true,
    };
  }

  const targetName = isSingleFile ? `${request.slug}${fileExt}` : request.slug;
  const targetPath = join(packParent, targetName);
  await mkdir(packParent, { recursive: true });
  const next = stagedPath(targetPath, "next");
  try {
    if (isSingleFile) await copyFile(sourceReal, next);
    else await cp(sourceReal, next, { recursive: true, filter: src => shouldCopyPackComponentPath(sourceReal, src) });
    await replacePath(next, targetPath);
  } finally {
    await rm(next, { recursive: true, force: true }).catch(() => undefined);
  }
  // The copy may have been a folder and is a file now, or the other way round.
  if (existing !== undefined && existing !== targetPath) await rm(existing, { recursive: true, force: true });
  await writeCopiedFrom(packParent, request.slug, offered);
  return { package: packageName, adoptedPath: packComponentAdoptedPath(request.packId, request.slug, fileExt), reused: false };
}
