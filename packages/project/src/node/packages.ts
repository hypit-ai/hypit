import { createRequire } from "node:module";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createProjectPackageEnvironment,
  assertNpmPackageName,
  type HypitPackageModule,
  type ProjectManifest,
  type ProjectPackageEnvironment,
} from "../index.js";

export function declaredNodeProjectPackages(root: string): ReadonlySet<string> {
  const path = resolve(root, "package.json");
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return new Set();
    throw error;
  }
  const value: unknown = JSON.parse(raw);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`Project package.json must be an object at ${path}.`);
  const { dependencies, optionalDependencies, devDependencies } = value as {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  return new Set([dependencies, optionalDependencies, devDependencies].flatMap(group =>
    typeof group === "object" && group !== null && !Array.isArray(group) ? Object.keys(group) : []));
}

export function createNodeProjectPackageResolver(root: string): (name: string, entry: string, subject: string) => string {
  const path = resolve(root, "package.json");
  const declared = declaredNodeProjectPackages(root);
  const require = createRequire(path);
  return (name, subpath, subject) => {
    assertNpmPackageName(name);
    const specifier = `${name}/${subpath}`;
    if (!declared.has(name)) {
      throw new Error(`${subject} requires ${name}. Declare it in the Project package.json.`);
    }
    try {
      const installed = realpathSync(resolve(root, "node_modules", name));
      const modulePath = realpathSync(require.resolve(specifier));
      const entry = relative(installed, modulePath);
      if (entry === "" || isAbsolute(entry) || entry === ".." || entry.startsWith(`..${sep}`)) {
        throw new Error(`The ${specifier} export resolves outside the Project's installed package.`);
      }
      return modulePath;
    } catch (error) {
      throw new Error(`${subject} requires ${specifier} from the Project installation.`, {
        cause: error,
      });
    }
  };
}

export type BundledNodeHypitPackage = {
  readonly module: HypitPackageModule;
  readonly directory: string;
};

function versionedModuleUrl(root: string, packageName: string, modulePath: string): string {
  const url = pathToFileURL(modulePath);
  try {
    const entryInfo = statSync(modulePath, { bigint: true });
    let stamp = `${entryInfo.mtimeNs}-${entryInfo.size}`;
    try {
      const pkgManifest = statSync(resolve(root, "node_modules", packageName, "package.json"), { bigint: true });
      stamp += `-${pkgManifest.mtimeNs}`;
    } catch {
      // Fall back to entry file timestamp when package.json cannot be stat'd directly.
    }
    url.searchParams.set("hypit-v", stamp);
  } catch {
    // Keep bare file URL if stat fails unexpectedly.
  }
  return url.href;
}

export async function loadNodeProjectPackageEnvironment(
  root: string,
  manifest: ProjectManifest,
  bundled: readonly BundledNodeHypitPackage[] = [],
): Promise<ProjectPackageEnvironment> {
  const modules: HypitPackageModule[] = [];
  if (manifest.packages.length > 0) {
    const installed = createNodeProjectPackageResolver(root);
    for (const selection of manifest.packages) {
      const modulePath = installed(selection.name, "hypit", "Project manifest activation");
      const imported = await import(versionedModuleUrl(root, selection.name, modulePath)) as Readonly<Record<string, unknown>>;
      if (!Object.hasOwn(imported, "hypitPackage")) {
        throw new Error(`Project package ${selection.name} export ./hypit does not declare hypitPackage.`);
      }
      modules.push(imported.hypitPackage as HypitPackageModule);
    }
  }
  return createProjectPackageEnvironment(
    manifest,
    modules,
    bundled.map((entry) => entry.module),
  );
}
