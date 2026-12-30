import { existsSync } from "node:fs";
import { cp, mkdir } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverProjectComponents } from "@hypit/project/node";

const here = dirname(fileURLToPath(import.meta.url));

/** Absolute directory holding the shipped built-in components (`packages/nle/components/`). */
export function builtinComponentsDirectory(): string {
  const candidates = [
    resolve(here, "../../components"),
    resolve(here, "../../../components"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

/**
 * Copy all shipped built-in components (preserving their category folders) into `<projectRoot>/components/`.
 * Idempotent by default: skips any component whose target directory or single-file entry already exists.
 */
export async function seedBuiltinComponents(
  projectRoot: string,
  options: { readonly overwrite?: boolean } = {},
): Promise<readonly string[]> {
  const sourceRoot = builtinComponentsDirectory();
  if (!existsSync(sourceRoot)) return [];
  const discovered = await discoverProjectComponents(sourceRoot);
  if (discovered.length === 0) return [];
  const targetRoot = join(projectRoot, "components");
  await mkdir(targetRoot, { recursive: true });
  const copied: string[] = [];
  for (const entry of discovered) {
    const dest = entry.sourceKind === "file"
      ? join(targetRoot, `${entry.componentName}${extname(entry.entryFile)}`)
      : join(targetRoot, entry.componentName);
    if (!options.overwrite) {
      const exists = existsSync(dest)
        || [".ts", ".tsx", ".js", ".mjs"].some(ext => existsSync(join(targetRoot, `${entry.componentName}${ext}`)))
        || existsSync(join(targetRoot, entry.componentName));
      if (exists) continue;
    }
    await mkdir(dirname(dest), { recursive: true });
    await cp(entry.sourcePath, dest, { recursive: true, force: options.overwrite === true });
    copied.push(entry.componentName);
  }
  return copied;
}
