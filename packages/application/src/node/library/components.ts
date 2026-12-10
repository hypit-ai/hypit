import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { createProjectManifest, type ProjectManifest } from "@hypit/project";
import {
  type BundledNodeHypitPackage,
  type NodeProjectHost,
  type NodeProjectPackageLocator,
} from "@hypit/project/node";
import type { ApplicationJobTracker } from "../../jobs.js";
import type {
  ApplicationComponentLibraryService,
  EnsureLibraryComponentInput,
  EnsureLibraryComponentResult,
  EnsureProjectPackagesResult,
} from "../../library.js";
import type { GlobalLibraryProjectedCard, GlobalLibraryProjectedPackage } from "../../types.js";
import { fetchBytes, sha256Hex, type NodeCatalogSource } from "./catalog-source.js";

function encodePackageDir(packageName: string, version: string): string {
  const safePkg = packageName.replaceAll("/", "__");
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
        main?: string;
      };
      const hypitExport = raw.exports?.["./hypit"];
      const candidates = typeof hypitExport === "string"
        ? [hypitExport]
        : [hypitExport?.default, hypitExport?.import, hypitExport?.["hypit-source"]];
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
    "dist/hypit.js", "src/hypit.ts", "src/hypit.tsx", "hypit.ts", "hypit.tsx",
    "hypit.js", "hypit.mjs", "index.ts", "index.tsx", "index.mjs", "index.js",
  ]) {
    const candidate = resolve(packageDir, rel);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function readBundledPackageVersion(directory: string): string {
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

function slugifyComponentId(packageName: string, requested?: string): string {
  const base = (requested ?? packageName.replace(/^@[^/]+\//u, "").replace(/^local\//u, ""))
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "")
    .slice(0, 48);
  return base.length > 0 && /^[a-z0-9]/u.test(base) ? base : "custom-component";
}

export type NodeApplicationComponentLibrary = ApplicationComponentLibraryService & {
  readonly directory: string;
  packageLocator(): NodeProjectPackageLocator;
};

export function createNodeApplicationComponentLibrary(options: {
  readonly componentsDir: string;
  readonly catalog: NodeCatalogSource;
  readonly bundledPackages?: readonly BundledNodeHypitPackage[];
  readonly jobs?: ApplicationJobTracker;
  readonly onChanged?: () => void;
}): NodeApplicationComponentLibrary {
  const { componentsDir, catalog } = options;
  const bundled = options.bundledPackages ?? [];
  const bundledByPackage = new Map(
    bundled.map(entry => [
      entry.module.package,
      { entry, version: readBundledPackageVersion(entry.directory) },
    ]),
  );
  const inFlightDownloads = new Map<string, Promise<EnsureLibraryComponentResult>>();

  function isPackageResident(packageName: string, version: string): boolean {
    const preinstalled = bundledByPackage.get(packageName);
    if (preinstalled !== undefined && preinstalled.version === version) return true;
    const dir = join(componentsDir, encodePackageDir(packageName, version));
    return existsSync(dir) && resolvePackageEntry(dir) !== undefined;
  }

  function packageLocator(): NodeProjectPackageLocator {
    return (selection) => {
      if (selection.version !== undefined) {
        const exactDir = join(componentsDir, encodePackageDir(selection.name, selection.version));
        if (existsSync(exactDir)) {
          const entryPath = resolvePackageEntry(exactDir);
          if (entryPath !== undefined) return { directory: realpathSync(exactDir), entryPath: realpathSync(entryPath) };
        }
      }
      if (!existsSync(componentsDir)) return undefined;
      const prefix = `${selection.name.replaceAll("/", "__")}@`;
      try {
        const dirs = readdirSync(componentsDir)
          .filter(name => name.startsWith(prefix))
          .sort()
          .reverse();
        for (const candidate of dirs) {
          const dir = join(componentsDir, candidate);
          const entryPath = resolvePackageEntry(dir);
          if (entryPath !== undefined) return { directory: realpathSync(dir), entryPath: realpathSync(entryPath) };
        }
      } catch {
        return undefined;
      }
      return undefined;
    };
  }

  async function ensurePackageCached(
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
        directory: realpathSync(preinstalled.entry.directory),
        bundled: true,
        downloaded: false,
      };
    }

    const targetDir = join(componentsDir, encodePackageDir(packageName, version));
    if (existsSync(targetDir) && resolvePackageEntry(targetDir) !== undefined) {
      return {
        package: packageName,
        version,
        directory: realpathSync(targetDir),
        bundled: false,
        downloaded: false,
      };
    }

    const lockKey = `${packageName}@${version}`;
    const existingDownload = inFlightDownloads.get(lockKey);
    if (existingDownload !== undefined) return await existingDownload;

    const run = (async (): Promise<EnsureLibraryComponentResult> => {
      if (pkgEntry?.tarballUrl === undefined) {
        throw new Error(`Global Library package ${packageName}@${version} has no downloadable archive URL.`);
      }
      const controller = new AbortController();
      const execute = async () => {
        const archiveBytes = await fetchBytes(pkgEntry.tarballUrl!, 30_000, controller.signal);
        if (pkgEntry.sha256 !== undefined) {
          const actual = sha256Hex(archiveBytes);
          if (actual.toLowerCase() !== pkgEntry.sha256.toLowerCase()) {
            throw new Error(`Integrity mismatch for ${packageName}@${version}: expected ${pkgEntry.sha256}, got ${actual}.`);
          }
        }
        await mkdir(componentsDir, { recursive: true });
        const stagingDir = join(componentsDir, `.tmp-${randomUUID()}`);
        try {
          await extractTarGzSafely(archiveBytes, stagingDir);
          if (resolvePackageEntry(stagingDir) === undefined) {
            throw new Error(`Downloaded package ${packageName}@${version} does not expose a ./hypit entry.`);
          }
          await rm(targetDir, { recursive: true, force: true });
          await rename(stagingDir, targetDir);
        } catch (error) {
          await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
          throw error;
        }
      };
      if (options.jobs !== undefined) {
        await options.jobs.track({
          kind: "library",
          title: `Downloading ${packageName}@${version}`,
          cancel: () => controller.abort(new Error(`Download cancelled for ${packageName}@${version}.`)),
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
      inFlightDownloads.delete(lockKey);
    });
    inFlightDownloads.set(lockKey, run);
    return await run;
  }

  async function linkIntoProject(
    project: NonNullable<EnsureLibraryComponentInput["project"]>,
    packageName: string,
    version: string,
    offering?: string,
  ): Promise<ProjectManifest> {
    const loaded = await catalog.load(false);
    const allOfferingsForPackage = loaded.index.cards
      .filter(card => card.package === packageName)
      .map(card => card.offering);
    const requestedCatalog = offering !== undefined
      ? [offering, ...allOfferingsForPackage]
      : allOfferingsForPackage;
    return await project.updateManifest(current => {
      const existingIndex = current.packages.findIndex(pkg => pkg.name === packageName);
      const nextPackages = [...current.packages];
      if (existingIndex >= 0) {
        const prev = nextPackages[existingIndex]!;
        const mergedCatalog = [...new Set([...prev.catalog, ...requestedCatalog])];
        nextPackages[existingIndex] = {
          name: prev.name,
          version,
          catalog: mergedCatalog,
        };
      } else {
        nextPackages.push({
          name: packageName,
          version,
          catalog: [...new Set(requestedCatalog)],
        });
      }
      return createProjectManifest({
        name: current.name,
        ...(current.standardLibrary === undefined ? {} : { standardLibrary: current.standardLibrary }),
        packages: nextPackages,
      });
    });
  }

  return {
    directory: componentsDir,
    packageLocator,

    async observe(observeOptions) {
      const { index, source } = await catalog.load(observeOptions?.refresh === true);
      const projectedPackages: Record<string, GlobalLibraryProjectedPackage> = {};
      for (const [name, pkg] of Object.entries(index.packages)) {
        projectedPackages[name] = {
          ...pkg,
          resident: isPackageResident(name, pkg.version),
        };
      }
      const projectedCards: GlobalLibraryProjectedCard[] = [];
      for (const card of index.cards) {
        const pkg = projectedPackages[card.package];
        if (pkg === undefined) continue;
        projectedCards.push({
          ...card,
          version: pkg.version,
          ...(pkg.bundled === true ? { bundled: true } : {}),
          resident: pkg.resident,
        });
      }
      return {
        source,
        ...(index.updatedAt === undefined ? {} : { updatedAt: index.updatedAt }),
        packages: projectedPackages,
        subcategories: index.subcategories,
        cards: projectedCards,
      };
    },

    async ensurePackage(input) {
      const cached = await ensurePackageCached(input.package, input.version);
      if (input.project === undefined || cached.bundled) {
        return cached;
      }
      const manifest = await linkIntoProject(input.project, cached.package, cached.version, input.offering);
      return { ...cached, manifest };
    },

    async ensureProjectPackages(manifest, projectRoot): Promise<EnsureProjectPackagesResult> {
      if (manifest.packages.length === 0) return { ensured: [], skipped: [] };
      const ensured: string[] = [];
      const skipped: string[] = [];
      let loaded = await catalog.load(false);
      let refreshed = false;

      for (const selection of manifest.packages) {
        if (projectRoot !== undefined && existsSync(join(projectRoot, "node_modules", selection.name))) {
          skipped.push(selection.name);
          continue;
        }
        const preinstalled = bundledByPackage.get(selection.name);
        if (preinstalled !== undefined && (selection.version === undefined || preinstalled.version === selection.version)) {
          skipped.push(selection.name);
          continue;
        }
        if (selection.version !== undefined && isPackageResident(selection.name, selection.version)) {
          skipped.push(selection.name);
          continue;
        }
        let pkgEntry = loaded.index.packages[selection.name];
        if ((pkgEntry === undefined || (selection.version !== undefined && pkgEntry.version !== selection.version)) && !refreshed) {
          loaded = await catalog.load(true);
          refreshed = true;
          pkgEntry = loaded.index.packages[selection.name];
        }
        if (pkgEntry === undefined) {
          // Non-catalog npm package: leave to ordinary project node_modules resolution & diagnostics.
          skipped.push(selection.name);
          continue;
        }
        if (selection.version !== undefined && isPackageResident(selection.name, selection.version)) {
          skipped.push(selection.name);
          continue;
        }
        if (pkgEntry.tarballUrl === undefined && !isPackageResident(selection.name, selection.version ?? pkgEntry.version)) {
          skipped.push(selection.name);
          continue;
        }
        const result = await ensurePackageCached(selection.name, selection.version);
        if (!result.bundled) ensured.push(`${result.package}@${result.version}`);
        else skipped.push(selection.name);
      }
      return { ensured, skipped };
    },

    async ejectToProject({ project, package: packageName, slug }) {
      const resolvedRoot = realpathSync(resolve(project.boundary.root));
      let sourceDir: string | undefined;
      const preinstalled = bundledByPackage.get(packageName);
      if (preinstalled !== undefined) {
        sourceDir = realpathSync(preinstalled.entry.directory);
      } else {
        const manifest = project.boundary.manifest;
        const selection = manifest.packages.find(pkg => pkg.name === packageName);
        sourceDir = selection !== undefined ? packageLocator()(selection)?.directory : undefined;
        if (sourceDir === undefined) {
          const nmDir = join(resolvedRoot, "node_modules", packageName);
          if (existsSync(nmDir)) sourceDir = realpathSync(nmDir);
        }
        if (sourceDir === undefined) {
          const ensured = await ensurePackageCached(packageName);
          sourceDir = ensured.directory;
        }
      }

      const componentsRoot = join(resolvedRoot, "components");
      await mkdir(componentsRoot, { recursive: true });
      const baseSlug = slugifyComponentId(packageName, slug);
      let finalSlug = baseSlug;
      for (let suffix = 2; existsSync(join(componentsRoot, finalSlug)); suffix += 1) {
        finalSlug = `${baseSlug}-${suffix}`;
      }
      const targetDir = join(componentsRoot, finalSlug);
      const localPackageName = `local/${finalSlug}`;
      await mkdir(targetDir, { recursive: true });

      const srcDir = join(sourceDir, "src");
      const hasSrc = existsSync(srcDir) && (await stat(srcDir)).isDirectory();
      if (hasSrc) {
        await cp(srcDir, targetDir, { recursive: true });
        for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
          if (["src", "dist", "node_modules", ".git", "package.json", "tsconfig.json", "tsconfig.build.json"].includes(entry.name)) {
            continue;
          }
          if (entry.name.endsWith(".md") || entry.name === "LICENSE") continue;
          await cp(join(sourceDir, entry.name), join(targetDir, entry.name), { recursive: true });
        }
      } else {
        for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
          if (["node_modules", ".git", "package.json"].includes(entry.name)) continue;
          await cp(join(sourceDir, entry.name), join(targetDir, entry.name), { recursive: true });
        }
      }

      const rewriteOwner = async (dir: string) => {
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            await rewriteOwner(full);
          } else if (/\.(?:ts|tsx|js|mjs)$/u.test(entry.name)) {
            const text = await readFile(full, "utf8");
            if (text.includes(packageName)) {
              const replaced = text
                .replaceAll(`"${packageName}"`, `"${localPackageName}"`)
                .replaceAll(`'${packageName}'`, `'${localPackageName}'`);
              if (replaced !== text) await writeFile(full, replaced, "utf8");
            }
          }
        }
      };
      await rewriteOwner(targetDir);

      const hasIndex = ["index.tsx", "index.ts", "index.mjs", "index.js"].some(name => existsSync(join(targetDir, name)));
      if (!hasIndex) {
        const hypitEntry = ["hypit.ts", "hypit.tsx", "hypit.js", "hypit.mjs", "dist/hypit.js"]
          .find(rel => existsSync(join(targetDir, rel)));
        if (hypitEntry !== undefined) {
          const importTarget = hypitEntry.endsWith(".ts") || hypitEntry.endsWith(".tsx")
            ? `./${hypitEntry.replace(/\.tsx?$/u, ".js")}`
            : `./${hypitEntry}`;
          await writeFile(
            join(targetDir, hypitEntry.endsWith(".ts") || hypitEntry.endsWith(".tsx") ? "index.ts" : "index.mjs"),
            `export { hypitPackage } from "${importTarget}";\n`,
            "utf8",
          );
        }
      }

      const nodeHost = project as unknown as Partial<NodeProjectHost>;
      await nodeHost.components?.refresh();

      return {
        id: finalSlug,
        package: localPackageName,
        directory: realpathSync(targetDir),
      };
    },
  };
}
