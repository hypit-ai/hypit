import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import type { ProjectHost } from "@hypit/project";
import {
  hashCasBlobMap,
  hydrateCasBlobs,
  resolveLibraryPackageEntry,
  safeLibraryPackageDirName,
  type CasBlobMap,
} from "@hypit/project/node";
import type { ApplicationJobTracker } from "../../jobs.js";
import type {
  AdoptLibraryComponentOptions,
  AdoptLibraryComponentResult,
  ApplicationComponentLibraryService,
  EnsureLibraryComponentResult,
} from "../../library.js";
import type { GlobalLibraryProjectedPackage } from "../../types.js";
import {
  fetchBytes,
  isEngineVersionSatisfied,
  isProtectedCdnUrl,
  sha256Hex,
  type LibraryContentGrantResolver,
  type NodeCatalogSource,
} from "./catalog-source.js";

export { safeLibraryPackageDirName };

export type BundledLibraryPackage = {
  readonly package: string;
  readonly directory: string;
  readonly version?: string;
};

function effectivePackageDigest(sha256?: string, blobs?: CasBlobMap): string | undefined {
  if (blobs === undefined || Object.keys(blobs).length === 0) return sha256;
  return sha256Hex(Buffer.from(`${sha256 ?? ""}\0blobs\0${hashCasBlobMap(blobs)}`, "utf8"));
}

function encodeCachedPackageDir(packageName: string, version: string, sha256?: string, blobs?: CasBlobMap): string {
  const safePkg = safeLibraryPackageDirName(packageName);
  const safeVer = version.replaceAll(/[^A-Za-z0-9._+-]/gu, "_");
  const digest = effectivePackageDigest(sha256, blobs);
  const hashSuffix = digest ? `-${digest.slice(0, 12).toLowerCase()}` : "";
  return `${safePkg}@${safeVer}${hashSuffix}`;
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

export type NodeApplicationComponentLibrary = ApplicationComponentLibraryService & {
  readonly directory: string;
  isResident(packageName: string, version: string, sha256?: string, blobs?: CasBlobMap): boolean;
};

export function createNodeApplicationComponentLibrary(options: {
  readonly componentsDir: string;
  readonly blobCacheDir?: string;
  readonly catalog: NodeCatalogSource;
  readonly bundledPackages?: readonly BundledLibraryPackage[];
  readonly engineVersion?: string;
  readonly jobs?: ApplicationJobTracker;
  readonly resolveGrant?: LibraryContentGrantResolver;
  readonly onChanged?: () => void;
}): NodeApplicationComponentLibrary {
  const { componentsDir, catalog, engineVersion } = options;
  const blobCacheDir = options.blobCacheDir ?? join(dirname(componentsDir), "blobs");
  const bundled = options.bundledPackages ?? [];
  const bundledByPackage = new Map(
    bundled.map(entry => [
      entry.package,
      { directory: entry.directory, version: readPackageVersion(entry.directory, entry.version) },
    ]),
  );
  const inFlightDownloads = new Map<string, Promise<EnsureLibraryComponentResult>>();
  const inFlightAdoptions = new Map<string, Promise<AdoptLibraryComponentResult>>();

  function isResident(packageName: string, version: string, sha256?: string, blobs?: CasBlobMap): boolean {
    const preinstalled = bundledByPackage.get(packageName);
    if (preinstalled !== undefined && preinstalled.version === version) return true;
    const dir = join(componentsDir, encodeCachedPackageDir(packageName, version, sha256, blobs));
    return existsSync(dir) && resolveLibraryPackageEntry(dir) !== undefined;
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
    const useBundledDefault = requestedVersion === undefined
      && preinstalled !== undefined
      && (pkgEntry === undefined || pkgEntry.bundled === true || pkgEntry.tarballUrl === undefined);
    const version = useBundledDefault
      ? preinstalled.version
      : (requestedVersion ?? pkgEntry?.version ?? preinstalled?.version);
    if (version === undefined) {
      throw new Error(`Global Library package ${packageName} was not found in the catalog.`);
    }
    if (pkgEntry?.minEngineVersion !== undefined && !isEngineVersionSatisfied(engineVersion, pkgEntry.minEngineVersion)) {
      throw new Error(
        `Global Library package ${packageName}@${version} requires Hypit >= ${pkgEntry.minEngineVersion}`
        + (engineVersion === undefined ? "." : ` (current: ${engineVersion}).`),
      );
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

    const effectiveDigest = effectivePackageDigest(pkgEntry?.sha256, pkgEntry?.blobs);
    const targetDir = join(componentsDir, encodeCachedPackageDir(packageName, version, pkgEntry?.sha256, pkgEntry?.blobs));
    if (existsSync(targetDir) && resolveLibraryPackageEntry(targetDir) !== undefined) {
      return {
        package: packageName,
        version,
        directory: realpathSync(targetDir),
        bundled: false,
        downloaded: false,
      };
    }

    const downloadKey = `${packageName}@${version}${effectiveDigest ? `#${effectiveDigest.slice(0, 12)}` : ""}`;
    const existing = inFlightDownloads.get(downloadKey);
    if (existing !== undefined) return await existing;

    const run = (async (): Promise<EnsureLibraryComponentResult> => {
      if (pkgEntry?.tarballUrl === undefined) {
        if (preinstalled !== undefined && preinstalled.version !== version) {
          throw new Error(
            `Global Library package ${packageName}@${version} has no downloadable archive URL; `
            + `this Hypit installation bundles ${packageName}@${preinstalled.version} `
            + `(omit --version or pass --version ${preinstalled.version}).`,
          );
        }
        throw new Error(`Global Library package ${downloadKey} has no downloadable archive URL.`);
      }
      const controller = new AbortController();
      const execute = async () => {
        let tarballUrl = pkgEntry.tarballUrl!;
        let blobsToHydrate = pkgEntry.blobs;
        const needsGrant = isProtectedCdnUrl(tarballUrl)
          || (blobsToHydrate !== undefined && Object.values(blobsToHydrate).some(b => isProtectedCdnUrl(b.url)));
        if (needsGrant) {
          if (options.resolveGrant === undefined) {
            throw new Error(
              `Global Library package ${packageName} requires Hypit sign-in to download protected assets (run \`hypit auth login\`).`,
            );
          }
          const granted = await options.resolveGrant.resolvePackage({
            packageName,
            ...(loaded.revision === undefined ? {} : { revision: loaded.revision }),
            signal: controller.signal,
          });
          tarballUrl = granted.tarball.url;
          if (blobsToHydrate !== undefined) {
            const signedBlobs: Record<string, { readonly url: string; readonly sha256: string; readonly bytes: number }> = {};
            for (const [relPath, entry] of Object.entries(blobsToHydrate)) {
              const signed = granted.blobs?.[relPath];
              if (signed === undefined) {
                throw new Error(`Content grant for package ${packageName} omitted required blob "${relPath}".`);
              }
              signedBlobs[relPath] = { url: signed.url, sha256: entry.sha256, bytes: entry.bytes };
            }
            blobsToHydrate = signedBlobs;
          }
        }
        const archiveBytes = await fetchBytes(tarballUrl, 30_000, controller.signal);
        if (pkgEntry.sha256 !== undefined) {
          const actual = sha256Hex(archiveBytes);
          if (actual.toLowerCase() !== pkgEntry.sha256.toLowerCase()) {
            throw new Error(`Integrity mismatch for Global Library package ${downloadKey}.`);
          }
        }
        await mkdir(componentsDir, { recursive: true });
        const tmpDir = join(
          componentsDir,
          `.${encodeCachedPackageDir(packageName, version, pkgEntry?.sha256, pkgEntry?.blobs)}.${randomUUID()}.tmp`,
        );
        try {
          await extractTarGzSafely(archiveBytes, tmpDir);
          if (blobsToHydrate !== undefined) {
            await hydrateCasBlobs({
              blobs: blobsToHydrate,
              blobCacheDir,
              targetDir: tmpDir,
              signal: controller.signal,
            });
          }
          if (resolveLibraryPackageEntry(tmpDir) === undefined) {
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
    adoptOptions?: AdoptLibraryComponentOptions,
  ): Promise<AdoptLibraryComponentResult> {
    const key = `${project.boundary.root}::${packageName}::${adoptOptions?.requiredOffering ?? ""}`;
    const existingAdoption = inFlightAdoptions.get(key);
    if (existingAdoption !== undefined) return await existingAdoption;

    const run = (async (): Promise<AdoptLibraryComponentResult> => {
      const ensured = await ensure(packageName, adoptOptions?.version);
      if (typeof project.components?.adoptLibraryPackage !== "function") {
        throw new Error("Project Component Service does not support Global Library adoption on this Host.");
      }
      const adopted = await project.components.adoptLibraryPackage({
        packageName,
        version: ensured.version,
        sourceDir: ensured.directory,
        ...(adoptOptions?.requiredOffering === undefined ? {} : { requiredOffering: adoptOptions.requiredOffering }),
        ...(adoptOptions?.forceUpgrade === true ? { forceUpgrade: true } : {}),
      });
      return {
        ...ensured,
        version: adopted.version,
        adoptedPath: adopted.adoptedPath,
        reused: adopted.reused,
        ...(adopted.upgraded ? { upgraded: true } : {}),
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
        const isBundledDefault = preinstalled !== undefined
          && (preinstalled.version === entry.version || (entry.bundled === true && entry.tarballUrl === undefined));
        const effectiveVersion = isBundledDefault ? preinstalled.version : entry.version;
        const incompatible = !isEngineVersionSatisfied(engineVersion, entry.minEngineVersion);
        const resident = isResident(name, effectiveVersion, entry.sha256, entry.blobs);
        projectedPackages[name] = {
          ...entry,
          version: effectiveVersion,
          ...(isBundledDefault ? { bundled: true } : {}),
          ...(incompatible ? { incompatible: true } : {}),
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
