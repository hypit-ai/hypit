import { build as esbuild, type Plugin } from "esbuild";
import { createRequire } from "node:module";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createProjectPackageEnvironment,
  assertNpmPackageName,
  type HypitPackageModule,
  type ProjectManifest,
  type ProjectPackageEnvironment,
} from "../index.js";

export function discoverDefaultHypitModuleBridge(): Record<string, string> {
  const bridge: Record<string, string> = {};
  const here = dirname(fileURLToPath(import.meta.url));
  // Monorepo layout: packages/project/dist/node/packages.js -> packages/
  const monorepoPackages = resolve(here, "../../..");
  const candidates: readonly [string, string][] = [
    ["@hypit/hypit/sdk", join(monorepoPackages, "nle/dist/sdk/index.js")],
    ["@hypit/sdk", join(monorepoPackages, "nle/dist/sdk/index.js")],
    ["@hypit/nle/sdk", join(monorepoPackages, "nle/dist/sdk/index.js")],
    ["@hypit/nle", join(monorepoPackages, "nle/dist/index.js")],
    ["@hypit/nle/surface", join(monorepoPackages, "nle/dist/surface/index.js")],
    ["@hypit/nle/delivery", join(monorepoPackages, "nle/dist/delivery/index.js")],
    ["@hypit/nle/authoring", join(monorepoPackages, "nle/dist/authoring.js")],
    ["@hypit/project", join(monorepoPackages, "project/dist/index.js")],
    ["@hypit/media", join(monorepoPackages, "media/dist/index.js")],
    ["@hypit/temporal", join(monorepoPackages, "temporal/dist/index.js")],
    ["@hypit/temporal/algebra", join(monorepoPackages, "temporal/dist/algebra.js")],
    ["@hypit/picture-program", join(monorepoPackages, "picture-program/dist/index.js")],
    ["@hypit/picture-program/audio", join(monorepoPackages, "picture-program/dist/audio/index.js")],
  ];
  for (const [specifier, filePath] of candidates) {
    if (existsSync(filePath)) bridge[specifier] = filePath;
  }
  const resolvers = [createRequire(import.meta.url), createRequire(resolve(process.cwd(), "package.json"))];
  const tryResolve = (specifier: string): string | undefined => {
    for (const req of resolvers) {
      try { return req.resolve(specifier); } catch { /* try next resolver */ }
    }
    return undefined;
  };
  if (bridge["@hypit/sdk"] === undefined) {
    const resolved = tryResolve("@hypit/hypit/sdk") ?? tryResolve("@hypit/nle/sdk");
    if (resolved !== undefined) {
      bridge["@hypit/hypit/sdk"] = resolved;
      bridge["@hypit/sdk"] = resolved;
      bridge["@hypit/nle/sdk"] = resolved;
    }
  }
  for (const specifier of [
    "@hypit/nle",
    "@hypit/nle/surface",
    "@hypit/nle/delivery",
    "@hypit/project",
    "@hypit/media",
    "@hypit/temporal",
    "@hypit/temporal/algebra",
    "@hypit/picture-program",
    "@hypit/picture-program/audio",
  ]) {
    if (bridge[specifier] !== undefined) continue;
    const resolved = tryResolve(specifier);
    if (resolved !== undefined) bridge[specifier] = resolved;
  }
  return bridge;
}

export function createHypitModuleBridgePlugin(bridge: Readonly<Record<string, string>>): Plugin {
  return {
    name: "hypit-sdk-bridge",
    setup(build) {
      build.onResolve({ filter: /^@hypit\// }, args => {
        const target = bridge[args.path];
        if (target === undefined) return undefined;
        return { path: pathToFileURL(target).href, external: true };
      });
    },
  };
}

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

/** Optional external resolver for packages not installed in `<project>/node_modules/` (e.g. Global Library cache). */
export type NodeProjectPackageLocator = (
  selection: ProjectManifest["packages"][number],
) => { readonly directory: string; readonly entryPath: string } | undefined;

function versionedModuleUrl(packageDirectory: string, modulePath: string): string {
  const url = pathToFileURL(modulePath);
  try {
    const entryInfo = statSync(modulePath, { bigint: true });
    let stamp = `${entryInfo.mtimeNs}-${entryInfo.size}`;
    try {
      const pkgManifest = statSync(resolve(packageDirectory, "package.json"), { bigint: true });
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

export async function loadNodeProjectPackages(
  root: string,
  manifest: ProjectManifest,
  locator?: NodeProjectPackageLocator,
  moduleBridge?: Readonly<Record<string, string>>,
): Promise<{
  readonly modules: readonly HypitPackageModule[];
  readonly directories: ReadonlyMap<string, string>;
}> {
  const modules: HypitPackageModule[] = [];
  const directories = new Map<string, string>();
  if (manifest.packages.length > 0) {
    let installed: ReturnType<typeof createNodeProjectPackageResolver> | undefined;
    const getInstalled = () => installed ??= createNodeProjectPackageResolver(root);
    let bridge: Readonly<Record<string, string>> | undefined;
    const getBridge = () => bridge ??= moduleBridge ?? discoverDefaultHypitModuleBridge();
    for (const selection of manifest.packages) {
      const located = locator?.(selection);
      let modulePath: string;
      let packageDirectory: string;
      let importUrl: string;
      if (located !== undefined) {
        packageDirectory = realpathSync(located.directory);
        modulePath = realpathSync(located.entryPath);
        // Zero-node_modules Global Library packages resolve `@hypit/*` against the Host's live modules.
        const safeId = selection.name.replaceAll("/", "__").replaceAll(/[^A-Za-z0-9._@-]/gu, "_");
        const cacheDir = join(root, ".hypit", "cache", "library", safeId);
        await mkdir(cacheDir, { recursive: true });
        const outFile = join(cacheDir, "entry.mjs");
        await esbuild({
          entryPoints: [modulePath],
          outfile: outFile,
          bundle: true,
          platform: "node",
          format: "esm",
          target: "node22",
          logLevel: "silent",
          plugins: [createHypitModuleBridgePlugin(getBridge())],
        });
        importUrl = versionedModuleUrl(packageDirectory, outFile);
      } else {
        modulePath = getInstalled()(selection.name, "hypit", "Project manifest activation");
        packageDirectory = realpathSync(resolve(root, "node_modules", selection.name));
        importUrl = versionedModuleUrl(packageDirectory, modulePath);
      }
      const imported = await import(importUrl) as Readonly<Record<string, unknown>>;
      if (!Object.hasOwn(imported, "hypitPackage")) {
        throw new Error(`Project package ${selection.name} export ./hypit does not declare hypitPackage.`);
      }
      modules.push(imported.hypitPackage as HypitPackageModule);
      directories.set(selection.name, packageDirectory);
    }
  }
  return { modules, directories };
}

export async function loadNodeProjectPackageEnvironment(
  root: string,
  manifest: ProjectManifest,
  bundled: readonly BundledNodeHypitPackage[] = [],
  locator?: NodeProjectPackageLocator,
): Promise<ProjectPackageEnvironment> {
  const { modules } = await loadNodeProjectPackages(root, manifest, locator);
  return createProjectPackageEnvironment(
    manifest,
    modules,
    bundled.map((entry) => entry.module),
  );
}
