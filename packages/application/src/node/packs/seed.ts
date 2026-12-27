import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { cp, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { PackManifest } from "../../packs.js";
import { compareSemver, parsePackManifest } from "./parse.js";

export type SeedCorePackPackage = {
  /** Component slug under `<packsDir>/hypit.core/components/<slug>` (e.g. `text-fine` -> `@hypit.core/text-fine`). */
  readonly slug: string;
  /** Source directory of the core package inside the App / CLI installation. */
  readonly directory: string;
};

export type SeedCoreHypitPackOptions = {
  readonly packsDir: string;
  readonly manifest: PackManifest;
  readonly packages: readonly SeedCorePackPackage[];
};

const defaultHypitPackJsonUrl = new URL("../../../packs/hypit.core/pack.json", import.meta.url);

export function loadDefaultHypitPackManifest(): PackManifest {
  const raw = JSON.parse(readFileSync(defaultHypitPackJsonUrl, "utf8")) as unknown;
  return parsePackManifest(raw);
}

function shouldCopySeedPackagePath(sourceRoot: string, sourcePath: string): boolean {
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

/**
 * Ensure the standard `hypit.core` Pack is present inside `<dataRoot>/packs/hypit.core/`.
 * Once seeded on disk, `hypit.core` behaves 100% identically to every other installed Pack —
 * zero `bundled` runtime special-casing, and CDN updates with a higher semver are never downgraded.
 */
export async function seedCoreHypitPack(options: SeedCoreHypitPackOptions): Promise<boolean> {
  const targetDir = join(options.packsDir, options.manifest.id);
  const targetManifestPath = join(targetDir, "pack.json");

  if (existsSync(targetDir)) {
    const info = await lstat(targetDir).catch(() => undefined);
    // Respect developer `hypit pack link` mounts without overwriting.
    if (info?.isSymbolicLink() === true) return false;
    if (existsSync(targetManifestPath)) {
      try {
        const diskManifest = parsePackManifest(JSON.parse(await readFile(targetManifestPath, "utf8")));
        const allPackagesPresent = options.packages.every(pkg =>
          existsSync(join(targetDir, "components", pkg.slug)),
        );
        if (allPackagesPresent && compareSemver(options.manifest.version, diskManifest.version) <= 0) {
          return false;
        }
      } catch {
        // Corrupt disk manifest: re-seed cleanly below.
      }
    }
  }

  await mkdir(options.packsDir, { recursive: true });
  const stageDir = join(options.packsDir, `.${options.manifest.id}.seed.${randomUUID()}.tmp`);
  const backupDir = join(options.packsDir, `.${options.manifest.id}.prev.${randomUUID()}.tmp`);
  try {
    await mkdir(join(stageDir, "components"), { recursive: true });
    await writeFile(join(stageDir, "pack.json"), `${JSON.stringify(options.manifest, null, 2)}\n`, "utf8");
    for (const pkg of options.packages) {
      const src = resolve(pkg.directory);
      if (!existsSync(src)) continue;
      await cp(src, join(stageDir, "components", pkg.slug), {
        recursive: true,
        filter: candidate => shouldCopySeedPackagePath(src, candidate),
      });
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
