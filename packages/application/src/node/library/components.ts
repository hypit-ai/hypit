import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { cp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import type { ProjectHost } from "@hypit/project";
import type { ApplicationJobTracker } from "../../jobs.js";
import type {
  AdoptLibraryComponentResult,
  ApplicationComponentLibraryService,
  EnsureLibraryComponentResult,
} from "../../library.js";
import type { GlobalLibraryProjectedPackage } from "../../types.js";
import { fetchBytes, sha256Hex, type NodeCatalogSource } from "./catalog-source.js";

export type BundledLibraryPackage = {
  readonly package: string;
  readonly directory: string;
  readonly version?: string;
};

export function safeLibraryPackageDirName(packageName: string): string {
  return packageName.replaceAll("/", "__").replaceAll(/[^A-Za-z0-9._@-]/gu, "_");
}

function encodeCachedPackageDir(packageName: string, version: string): string {
  const safePkg = safeLibraryPackageDirName(packageName);
  const safeVer = version.replaceAll(/[^A-Za-z0-9._+-]/gu, "_");
  return `${safePkg}@${safeVer}`;
}

/**
 * Pure-Node safe POSIX ustar `.tar.gz` / `.tgz` extractor (zero shell dependency, strict path-traversal defense).
 */
export async function extractTarGzSafely(archiveBytes: Buffer, targetDir: string): Promise<void> {
  const tar = gunzipSync(archiveBytes);
  const resolvedTarget = resolve(targetDir);
  await mkdir(resolvedTarget, { recursive: true });
  let offset = 0;
  let paxPath: string | undefined;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every(byte => byte === 0)) break;

    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/u, "");
    const rawPrefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/u, "");
    const sizeText = header.subarray(124, 136).toString("utf8").replace(/\0.*$/u, "").trim();
    const size = sizeText.length === 0 ? 0 : Number.parseInt(sizeText, 8);
    const typeFlag = String.fromCharCode(header[156] ?? 48);
    const paddedSize = Math.ceil(size / 512) * 512;
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > tar.length) {
      throw new Error("Global Library archive is truncated or corrupt.");
    }
    const content = tar.subarray(offset, offset + size);
    offset += paddedSize;

    if (typeFlag === "x") {
      const text = content.toString("utf8");
      const match = /\d+ path=([^\n]+)\n/u.exec(text);
      if (match?.[1] !== undefined) paxPath = match[1];
      continue;
    }
    if (typeFlag === "g" || typeFlag === "L") {
      if (typeFlag === "L") paxPath = content.toString("utf8").replace(/\0.*$/u, "");
      continue;
    }

    let entryName = paxPath ?? (rawPrefix.length > 0 ? `${rawPrefix}/${rawName}` : rawName);
    paxPath = undefined;
    entryName = entryName.replace(/^\.\/+/u, "");
    if (entryName.startsWith("package/")) entryName = entryName.slice("package/".length);
    if (entryName.length === 0 || entryName === ".") continue;

    if (typeFlag === "1" || typeFlag === "2") {
      throw new Error(`Global Library archive contains disallowed link entry ${entryName}.`);
    }
    const normalized = normalize(entryName);
    if (isAbsolute(normalized) || normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
      throw new Error(`Global Library archive entry escapes destination: ${entryName}.`);
    }
    const destination = resolve(resolvedTarget, normalized);
    const rel = relative(resolvedTarget, destination);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) continue;

    if (typeFlag === "5" || entryName.endsWith("/")) {
      await mkdir(destination, { recursive: true });
    } else if (typeFlag === "0" || typeFlag === "\0") {
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, content);
    }
  }
}

function resolvePackageEntry(packageDir: string): string | undefined {
  const pkgJsonPath = join(packageDir, "package.json");
  if (existsSync(pkgJsonPath)) {
    try {
      const raw = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
        exports?: Record<string, string | { default?: string; import?: string; "hypit-source"?: string }>;
      };
      const hypitExport = raw.exports?.["./hypit"];
      const candidates = typeof hypitExport === "string"
        ? [hypitExport]
        : [hypitExport?.["hypit-source"], hypitExport?.default, hypitExport?.import];
      for (const candidate of candidates) {
        if (typeof candidate === "string") {
          const resolved = resolve(packageDir, candidate);
          if (existsSync(resolved)) return resolved;
        }
      }
    } catch {
      // Fall through to conventional filenames.
    }
  }
  for (const rel of [
    "src/hypit.tsx", "src/hypit.ts", "dist/hypit.js", "dist/hypit.mjs",
    "hypit.tsx", "hypit.ts", "hypit.js", "hypit.mjs",
    "index.tsx", "index.ts", "index.mjs", "index.js",
  ]) {
    const candidate = resolve(packageDir, rel);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function readPackageVersion(directory: string, fallback?: string): string {
  if (fallback !== undefined && fallback.trim().length > 0) return fallback.trim();
  const pkgJson = join(directory, "package.json");
  if (existsSync(pkgJson)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgJson, "utf8")) as { version?: string };
      if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
        return parsed.version.trim();
      }
    } catch {
      // Fall back to default version.
    }
  }
  return "0.1.0";
}

function shouldCopyPackagePath(sourceRoot: string, sourcePath: string): boolean {
  if (sourcePath === sourceRoot) return true;
  const name = basename(sourcePath);
  if (
    name === "node_modules"
    || name === ".git"
    || name === ".DS_Store"
    || name === ".turbo"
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

export type NodeApplicationComponentLibrary = ApplicationComponentLibraryService & {
  readonly directory: string;
  isResident(packageName: string, version: string): boolean;
};

export function createNodeApplicationComponentLibrary(options: {
  readonly componentsDir: string;
  readonly catalog: NodeCatalogSource;
  readonly bundledPackages?: readonly BundledLibraryPackage[];
  readonly jobs?: ApplicationJobTracker;
  readonly onChanged?: () => void;
}): NodeApplicationComponentLibrary {
  const { componentsDir, catalog } = options;
  const bundled = options.bundledPackages ?? [];
  const bundledByPackage = new Map(
    bundled.map(entry => [
      entry.package,
      { directory: entry.directory, version: readPackageVersion(entry.directory, entry.version) },
    ]),
  );
  const inFlightDownloads = new Map<string, Promise<EnsureLibraryComponentResult>>();
  const inFlightAdoptions = new Map<string, Promise<AdoptLibraryComponentResult>>();

  function isResident(packageName: string, version: string): boolean {
    const preinstalled = bundledByPackage.get(packageName);
    if (preinstalled !== undefined && preinstalled.version === version) return true;
    const dir = join(componentsDir, encodeCachedPackageDir(packageName, version));
    return existsSync(dir) && resolvePackageEntry(dir) !== undefined;
  }

  async function ensure(
    packageName: string,
    requestedVersion?: string,
  ): Promise<EnsureLibraryComponentResult> {
    let loaded = await catalog.load(false);
    let pkgEntry = loaded.index.packages[packageName];
    if (pkgEntry === undefined || (requestedVersion !== undefined && pkgEntry.version !== requestedVersion)) {
      loaded = await catalog.load(true);
      pkgEntry = loaded.index.packages[packageName];
    }

    const preinstalled = bundledByPackage.get(packageName);
    const version = requestedVersion ?? pkgEntry?.version ?? preinstalled?.version;
    if (version === undefined) {
      throw new Error(`Global Library package ${packageName} was not found in the catalog.`);
    }

    if (preinstalled !== undefined && preinstalled.version === version) {
      return {
        package: packageName,
        version,
        directory: realpathSync(preinstalled.directory),
        bundled: true,
        downloaded: false,
      };
    }

    const targetDir = join(componentsDir, encodeCachedPackageDir(packageName, version));
    if (existsSync(targetDir) && resolvePackageEntry(targetDir) !== undefined) {
      return {
        package: packageName,
        version,
        directory: realpathSync(targetDir),
        bundled: false,
        downloaded: false,
      };
    }

    const downloadKey = `${packageName}@${version}`;
    const existing = inFlightDownloads.get(downloadKey);
    if (existing !== undefined) return await existing;

    const run = (async (): Promise<EnsureLibraryComponentResult> => {
      if (pkgEntry?.tarballUrl === undefined) {
        throw new Error(`Global Library package ${downloadKey} has no downloadable archive URL.`);
      }
      const controller = new AbortController();
      const execute = async () => {
        const archiveBytes = await fetchBytes(pkgEntry.tarballUrl!, 30_000, controller.signal);
        if (pkgEntry.sha256 !== undefined) {
          const actual = sha256Hex(archiveBytes);
          if (actual.toLowerCase() !== pkgEntry.sha256.toLowerCase()) {
            throw new Error(`Integrity mismatch for Global Library package ${downloadKey}.`);
          }
        }
        await mkdir(componentsDir, { recursive: true });
        const tmpDir = join(componentsDir, `.${encodeCachedPackageDir(packageName, version)}.${randomUUID()}.tmp`);
        try {
          await extractTarGzSafely(archiveBytes, tmpDir);
          if (resolvePackageEntry(tmpDir) === undefined) {
            throw new Error(`Global Library archive ${downloadKey} does not contain a valid Hypit entry.`);
          }
          await rm(targetDir, { recursive: true, force: true });
          await rename(tmpDir, targetDir);
        } catch (error) {
          await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
          throw error;
        }
      };
      if (options.jobs !== undefined) {
        await options.jobs.track({
          kind: "library",
          title: `Downloading ${downloadKey}`,
          cancel: () => controller.abort(new Error(`Download cancelled for package ${downloadKey}.`)),
        }, execute);
      } else {
        await execute();
      }
      options.onChanged?.();
      return {
        package: packageName,
        version,
        directory: realpathSync(targetDir),
        bundled: false,
        downloaded: true,
      };
    })().finally(() => {
      inFlightDownloads.delete(downloadKey);
    });

    inFlightDownloads.set(downloadKey, run);
    return await run;
  }

  async function adoptToProject(
    packageName: string,
    project: ProjectHost,
    requestedVersion?: string,
  ): Promise<AdoptLibraryComponentResult> {
    const key = `${project.boundary.root}::${packageName}`;
    const existingAdoption = inFlightAdoptions.get(key);
    if (existingAdoption !== undefined) return await existingAdoption;

    const run = (async (): Promise<AdoptLibraryComponentResult> => {
      const ensured = await ensure(packageName, requestedVersion);
      const safeDir = safeLibraryPackageDirName(packageName);
      const adoptedPath = `components/library/${safeDir}`;
      const libraryParent = join(project.boundary.root, "components", "library");
      const targetDir = join(libraryParent, safeDir);

      if (existsSync(join(targetDir, "package.json")) && resolvePackageEntry(targetDir) !== undefined) {
        if (project.packages.module(packageName) === undefined) {
          await project.components?.refresh();
        }
        return {
          ...ensured,
          adoptedPath,
          reused: true,
        };
      }

      await mkdir(libraryParent, { recursive: true });
      const tmpDir = join(libraryParent, `.${safeDir}.${randomUUID()}.tmp`);
      try {
        await cp(ensured.directory, tmpDir, {
          recursive: true,
          filter: src => shouldCopyPackagePath(ensured.directory, src),
        });
        if (!existsSync(join(tmpDir, "package.json")) || resolvePackageEntry(tmpDir) === undefined) {
          throw new Error(`Adopted library package ${packageName} is missing package.json or ./hypit entry.`);
        }
        await rm(targetDir, { recursive: true, force: true });
        await rename(tmpDir, targetDir);
      } catch (error) {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }

      await project.components?.refresh();
      return {
        ...ensured,
        adoptedPath,
        reused: false,
      };
    })().finally(() => {
      inFlightAdoptions.delete(key);
    });

    inFlightAdoptions.set(key, run);
    return await run;
  }

  return {
    directory: componentsDir,
    isResident,

    async observe(observeOptions) {
      const { index, source } = await catalog.load(observeOptions?.refresh === true);
      const projectedPackages: Record<string, GlobalLibraryProjectedPackage> = {};
      for (const [name, entry] of Object.entries(index.packages)) {
        const preinstalled = bundledByPackage.get(name);
        const resident = isResident(name, entry.version);
        projectedPackages[name] = {
          ...entry,
          ...(preinstalled !== undefined ? { bundled: true } : {}),
          resident,
        };
      }
      return {
        source,
        ...(index.updatedAt === undefined ? {} : { updatedAt: index.updatedAt }),
        packages: projectedPackages,
      };
    },

    ensure,
    adoptToProject,
  };
}
