import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { copyFile, cp, mkdir, rename, rm, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  assertPackComponentSlug,
  assertPackId,
  packComponentPackageName,
} from "../../packs.js";

export const packComponentEntryCandidates = [
  "src/hypit.tsx",
  "src/hypit.ts",
  "hypit.tsx",
  "hypit.ts",
  "dist/hypit.js",
  "dist/hypit.mjs",
  "hypit.js",
  "hypit.mjs",
  "index.tsx",
  "index.ts",
  "index.mjs",
  "index.js",
] as const;

export const packComponentBrowserEntryCandidates = [
  "src/scene.tsx",
  "src/scene.ts",
  "scene.tsx",
  "scene.ts",
  "scene.mjs",
  "scene.js",
  "src/client.tsx",
  "src/client.ts",
  "dist/client.mjs",
  "dist/client.js",
  "client.tsx",
  "client.ts",
  "client.mjs",
  "client.js",
] as const;

const codeExtensions = [".tsx", ".ts", ".mjs", ".js"] as const;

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

async function copyDirectoryAtomic(sourceDir: string, targetDir: string, parentDir: string, label: string): Promise<void> {
  await mkdir(parentDir, { recursive: true });
  const tmpDir = join(parentDir, `.${label}.${randomUUID()}.tmp`);
  try {
    await cp(sourceDir, tmpDir, {
      recursive: true,
      filter: src => shouldCopyPackComponentPath(sourceDir, src),
    });
    await rm(targetDir, { recursive: true, force: true });
    await rename(tmpDir, targetDir);
  } catch (error) {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export type CopyPackComponentIntoProjectRequest = {
  readonly projectRoot: string;
  readonly packId: string;
  readonly slug: string;
  /** Source component directory or single `.ts`/`.tsx`/`.js`/`.mjs` file inside the Pack. */
  readonly sourcePath: string;
  /** Optional sibling `_shared/` directory inside `<pack>/components/_shared/`. */
  readonly sharedDir?: string;
  readonly overwrite?: boolean;
};

export type CopyPackComponentIntoProjectResult = {
  readonly package: string;
  readonly adoptedPath: string;
  readonly reused: boolean;
};

/**
 * Copy a Pack component (directory or single file) into `<projectRoot>/components/packs/<packId>/<slug>`.
 * If target already exists and `overwrite !== true`, reuses the existing local copy without touching it.
 */
export async function copyPackComponentIntoProject(
  request: CopyPackComponentIntoProjectRequest,
): Promise<CopyPackComponentIntoProjectResult> {
  assertPackId(request.packId, "Pack id");
  assertPackComponentSlug(request.slug, "Pack component slug");
  const packageName = packComponentPackageName(request.packId, request.slug);
  const sourceReal = realpathSync(resolve(request.sourcePath));
  const sourceInfo = await stat(sourceReal);
  const packParent = join(request.projectRoot, "components", "packs", request.packId);

  const isSingleFile = sourceInfo.isFile();
  if (!isSingleFile && !sourceInfo.isDirectory()) {
    throw new Error(`Pack component source ${request.sourcePath} must be a file or directory.`);
  }
  const fileExt = isSingleFile ? extname(sourceReal) : "";
  if (isSingleFile && !(codeExtensions as readonly string[]).includes(fileExt)) {
    throw new Error(`Unsupported single-file Pack component extension "${fileExt}" at ${request.sourcePath}.`);
  }

  const targetName = isSingleFile ? `${request.slug}${fileExt}` : request.slug;
  const targetPath = join(packParent, targetName);
  const adoptedPath = `components/packs/${request.packId}/${targetName}`;

  if (existsSync(targetPath) && request.overwrite !== true) {
    return { package: packageName, adoptedPath, reused: true };
  }

  await mkdir(packParent, { recursive: true });

  if (request.sharedDir !== undefined && existsSync(request.sharedDir)) {
    const sharedTarget = join(packParent, "_shared");
    if (!existsSync(sharedTarget) || request.overwrite === true) {
      await copyDirectoryAtomic(realpathSync(resolve(request.sharedDir)), sharedTarget, packParent, "_shared");
    }
  }

  if (isSingleFile) {
    const tmpFile = join(packParent, `.${targetName}.${randomUUID()}.tmp`);
    try {
      await copyFile(sourceReal, tmpFile);
      await rename(tmpFile, targetPath);
    } catch (error) {
      await rm(tmpFile, { force: true }).catch(() => undefined);
      throw error;
    }
  } else {
    if (resolvePackComponentEntry(sourceReal) === undefined) {
      throw new Error(`Pack component ${packageName} (${request.sourcePath}) has no loadable Hypit entry.`);
    }
    await copyDirectoryAtomic(sourceReal, targetPath, packParent, request.slug);
  }

  return { package: packageName, adoptedPath, reused: false };
}
