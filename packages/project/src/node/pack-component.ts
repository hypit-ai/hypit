import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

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
