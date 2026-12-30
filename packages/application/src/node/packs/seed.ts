import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { PackManifest } from "@hypit/project";
import { bundledPackFilesFolder, isBundledPackFilesFolder } from "./pack-component.js";
import { parsePackManifest } from "./parse.js";

export type BundledPackComponent = {
  /** Component slug under `<packsDir>/<packId>/components/<slug>` (e.g. `text-fine` -> `@hypit.text/text-fine`). */
  readonly slug: string;
  /** Source directory of the bundled component package inside the App / CLI installation. */
  readonly directory: string;
};

export type BundledPackSpec = {
  readonly manifest: PackManifest;
  readonly packages: readonly BundledPackComponent[];
};

export type SeedBundledPacksOptions = {
  readonly packsDir: string;
  readonly packs: readonly BundledPackSpec[];
  /** Current App release identifier (e.g. `hypitRelease`) used to trigger automatic sync on App upgrade. */
  readonly releaseStamp?: string;
};

const bundledStampFile = ".bundled-stamp";

function shouldCopyBundledPackagePath(sourceRoot: string, sourcePath: string): boolean {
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

async function computeDirectoryFingerprint(rootDir: string): Promise<string> {
  const hash = createHash("sha256");
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      if (!shouldCopyBundledPackagePath(rootDir, full)) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (entry.isFile()) {
        const info = await stat(full).catch(() => undefined);
        if (info !== undefined) {
          hash.update(`${rel}:${info.size}:${Math.trunc(info.mtimeMs)}\n`);
        }
      }
    }
  };
  await walk(rootDir, "");
  return hash.digest("hex");
}

async function computeBundledPackStamp(spec: BundledPackSpec, releaseStamp: string | undefined): Promise<string> {
  const hash = createHash("sha256");
  hash.update(`release:${releaseStamp ?? ""}\n`);
  hash.update(`manifest:${JSON.stringify(spec.manifest)}\n`);
  for (const pkg of [...spec.packages].sort((a, b) => a.slug.localeCompare(b.slug))) {
    const src = resolve(pkg.directory);
    hash.update(`pkg:${pkg.slug}:`);
    if (existsSync(src)) {
      hash.update(await computeDirectoryFingerprint(src));
    } else {
      hash.update("missing");
    }
    hash.update("\n");
  }
  return hash.digest("hex");
}

async function seedSingleBundledPack(
  packsDir: string,
  spec: BundledPackSpec,
  releaseStamp: string | undefined,
): Promise<boolean> {
  const manifest = parsePackManifest(spec.manifest);
  const targetDir = join(packsDir, manifest.id);
  const targetManifestPath = join(targetDir, "pack.json");
  const targetStampPath = join(targetDir, bundledStampFile);
  const expectedStamp = await computeBundledPackStamp({ ...spec, manifest }, releaseStamp);

  if (existsSync(targetDir) && existsSync(targetManifestPath) && existsSync(targetStampPath)) {
    try {
      const currentStamp = (await readFile(targetStampPath, "utf8")).trim();
      const diskManifest = parsePackManifest(JSON.parse(await readFile(targetManifestPath, "utf8")));
      const allPackagesPresent = spec.packages.every(pkg => existsSync(join(targetDir, "components", pkg.slug)));
      if (currentStamp === expectedStamp && diskManifest.id === manifest.id && allPackagesPresent) {
        return false;
      }
    } catch {
      // Corrupt cache manifest or stamp: re-seed cleanly below.
    }
  }

  await mkdir(packsDir, { recursive: true });
  const stageDir = join(packsDir, `.${manifest.id}.seed.${randomUUID()}.tmp`);
  const backupDir = join(packsDir, `.${manifest.id}.prev.${randomUUID()}.tmp`);
  try {
    await mkdir(join(stageDir, "components"), { recursive: true });
    await writeFile(join(stageDir, "pack.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await writeFile(join(stageDir, bundledStampFile), `${expectedStamp}\n`, "utf8");
    for (const pkg of spec.packages) {
      const src = resolve(pkg.directory);
      if (!existsSync(src)) continue;
      await cp(src, join(stageDir, "components", pkg.slug), {
        recursive: true,
        filter: candidate => shouldCopyBundledPackagePath(src, candidate) && !isBundledPackFilesFolder(src, candidate),
      });
      const packFiles = join(src, bundledPackFilesFolder);
      if (isBundledPackFilesFolder(src, packFiles)) {
        await cp(packFiles, stageDir, {
          recursive: true,
          filter: candidate => shouldCopyBundledPackagePath(packFiles, candidate),
        });
      }
    }
    const hadPrevious = existsSync(targetDir);
    if (hadPrevious) {
      await rename(targetDir, backupDir);
    }
    try {
      await rename(stageDir, targetDir);
    } catch (error) {
      if (hadPrevious && existsSync(backupDir) && !existsSync(targetDir)) {
        await rename(backupDir, targetDir).catch(() => undefined);
      }
      throw error;
    }
    if (hadPrevious) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
    }
    return true;
  } catch (error) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Synchronize all App-bundled official Packs into `<packsDir>/<packId>/` keyed by App release & source stamp.
 * Once materialized on disk, bundled Packs behave identically to every other cached Pack.
 */
export async function seedBundledPacks(options: SeedBundledPacksOptions): Promise<readonly string[]> {
  const updated: string[] = [];
  for (const spec of options.packs) {
    if (await seedSingleBundledPack(options.packsDir, spec, options.releaseStamp)) {
      updated.push(spec.manifest.id);
    }
  }
  return updated;
}
