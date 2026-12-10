import { build as esbuild } from "esbuild";
import { watch, type FSWatcher, existsSync, realpathSync, statSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertNpmPackageName,
  createProjectPackageEnvironment,
  defineHypitPackage,
  isLocalComponentPackage,
  type HypitPackageModule,
  type ProjectComponentChange,
  type ProjectComponentDiagnostic,
  type ProjectComponentListener,
  type ProjectComponentService,
  type ProjectLocalComponentRecord,
  type ProjectManifest,
  type ProjectPackageEnvironment,
} from "../index.js";
import {
  createHypitModuleBridgePlugin,
  discoverDefaultHypitModuleBridge,
  loadNodeProjectNpmPackages,
} from "./packages.js";

const codeExtensions = [".tsx", ".ts", ".mjs", ".js"] as const;
const entryBasenames = ["index.tsx", "index.ts", "index.mjs", "index.js"] as const;
const browserEntryBasenames = ["scene.tsx", "scene.ts", "scene.mjs", "scene.js", "client.tsx", "client.ts", "client.mjs", "client.js"] as const;
const libraryEntryCandidates = [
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
const libraryBrowserEntryCandidates = [
  "src/scene.tsx",
  "src/scene.ts",
  "scene.tsx",
  "scene.ts",
  "src/client.tsx",
  "src/client.ts",
  "dist/client.mjs",
  "dist/client.js",
  "client.mjs",
  "client.js",
] as const;

export type OpenNodeProjectComponentServiceOptions = {
  readonly root: string;
  readonly manifest: ProjectManifest;
  /** Explicit specifier → absolute file path bridge for `@hypit/sdk` and `@hypit/*` imports inside `<project>/components/`. */
  readonly moduleBridge?: Readonly<Record<string, string>>;
  /** Disable fs.watch for `<project>/components/` (defaults to true). */
  readonly watch?: boolean;
};

function extractHypitModule(packageName: string, imported: Readonly<Record<string, unknown>>): HypitPackageModule {
  const candidate = Object.hasOwn(imported, "hypitPackage") ? imported.hypitPackage : imported.default;
  if (candidate !== null && typeof candidate === "object") {
    if ("toHypitPackage" in candidate && typeof candidate.toHypitPackage === "function") {
      const built = (candidate as { toHypitPackage: (pkg: string) => HypitPackageModule }).toHypitPackage(packageName);
      return defineHypitPackage(built);
    }
    if ("package" in candidate && "contributions" in candidate && "catalog" in candidate) {
      const mod = defineHypitPackage(candidate as HypitPackageModule);
      if (mod.package !== packageName) {
        throw new Error(`Component declared package ${mod.package}, expected ${packageName}.`);
      }
      return mod;
    }
  }
  throw new Error(
    `Component ${packageName} must default-export defineComponent()/defineProcess()/defineAdjust()/defineTransition()/definePack() or export hypitPackage.`,
  );
}

function resolveInsideDirectory(dirReal: string, relPath: string): string | undefined {
  const candidate = resolve(dirReal, relPath);
  if (!existsSync(candidate)) return undefined;
  const real = realpathSync(candidate);
  const rel = relative(dirReal, real);
  if (rel === "" || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return undefined;
  return real;
}

function resolveLibraryPackageEntry(dirReal: string, pkgJson: Readonly<Record<string, unknown>>): string | undefined {
  const exportsField = pkgJson.exports;
  if (exportsField !== null && typeof exportsField === "object" && !Array.isArray(exportsField)) {
    const hypitExport = (exportsField as Readonly<Record<string, unknown>>)["./hypit"];
    if (typeof hypitExport === "string") {
      const found = resolveInsideDirectory(dirReal, hypitExport);
      if (found !== undefined) return found;
    } else if (hypitExport !== null && typeof hypitExport === "object" && !Array.isArray(hypitExport)) {
      const record = hypitExport as Readonly<Record<string, unknown>>;
      for (const key of ["hypit-source", "default"]) {
        const value = record[key];
        if (typeof value === "string") {
          const found = resolveInsideDirectory(dirReal, value);
          if (found !== undefined) return found;
        }
      }
    }
  }
  for (const rel of libraryEntryCandidates) {
    const found = resolveInsideDirectory(dirReal, rel);
    if (found !== undefined) return found;
  }
  return undefined;
}

class NodeProjectComponentServiceImpl implements ProjectComponentService {
  readonly #root: string;
  #manifest: ProjectManifest;
  readonly #bridge: Readonly<Record<string, string>>;
  #environment: ProjectPackageEnvironment;
  #generation = 0;
  #diagnostics: readonly ProjectComponentDiagnostic[] = [];
  #localRecords: readonly ProjectLocalComponentRecord[] = [];
  #packageDirectories = new Map<string, string>();
  readonly #listeners = new Set<ProjectComponentListener>();
  #componentsWatcher: FSWatcher | undefined;
  #rootWatcher: FSWatcher | undefined;
  #debounceTimer: ReturnType<typeof setTimeout> | undefined;
  #refreshing: Promise<void> | undefined;
  #refreshRequested = false;
  #closed = false;

  constructor(options: {
    root: string;
    manifest: ProjectManifest;
    bridge: Readonly<Record<string, string>>;
    initialEnvironment: ProjectPackageEnvironment;
    initialDiagnostics: readonly ProjectComponentDiagnostic[];
    initialLocalRecords: readonly ProjectLocalComponentRecord[];
    initialPackageDirectories: Map<string, string>;
    watchEnabled: boolean;
  }) {
    this.#root = options.root;
    this.#manifest = options.manifest;
    this.#bridge = options.bridge;
    this.#environment = options.initialEnvironment;
    this.#diagnostics = options.initialDiagnostics;
    this.#localRecords = options.initialLocalRecords;
    this.#packageDirectories = options.initialPackageDirectories;
    if (options.watchEnabled) this.#startWatchers();
  }

  get environment(): ProjectPackageEnvironment {
    return this.#environment;
  }

  get generation(): number {
    return this.#generation;
  }

  diagnostics(): readonly ProjectComponentDiagnostic[] {
    return structuredClone(this.#diagnostics);
  }

  localComponents(): readonly ProjectLocalComponentRecord[] {
    return structuredClone(this.#localRecords);
  }

  packageDirectory(packageName: string): string | undefined {
    return this.#packageDirectories.get(packageName);
  }

  subscribe(listener: ProjectComponentListener): () => void {
    if (this.#closed) throw new Error("ProjectComponentService is closed.");
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async updateManifest(manifest: ProjectManifest): Promise<void> {
    this.#manifest = structuredClone(manifest);
    await this.refresh();
  }

  async refresh(): Promise<void> {
    if (this.#closed) return;
    this.#refreshRequested = true;
    if (this.#refreshing !== undefined) return this.#refreshing;
    this.#refreshing = (async () => {
      try {
        while (this.#refreshRequested && !this.#closed) {
          this.#refreshRequested = false;
          const nextGeneration = this.#generation + 1;
          const scanned = await scanAndLoadComponents({
            root: this.#root,
            manifest: this.#manifest,
            bridge: this.#bridge,
            generation: nextGeneration,
          });
          if (this.#closed) return;
          this.#generation = nextGeneration;
          this.#environment = scanned.environment;
          this.#diagnostics = scanned.diagnostics;
          this.#localRecords = scanned.localRecords;
          this.#packageDirectories = scanned.packageDirectories;
          if (this.#componentsWatcher === undefined && existsSync(join(this.#root, "components"))) {
            this.#watchComponentsDirectory();
          }
          const change: ProjectComponentChange = {
            generation: this.#generation,
            environment: this.#environment,
            diagnostics: this.diagnostics(),
          };
          for (const listener of this.#listeners) {
            try { listener(change); } catch { /* Observers cannot veto component updates. */ }
          }
        }
      } finally {
        this.#refreshing = undefined;
      }
    })();
    return this.#refreshing;
  }

  #startWatchers(): void {
    this.#watchComponentsDirectory();
    try {
      this.#rootWatcher = watch(this.#root, (_event, filename) => {
        if (this.#closed) return;
        if (filename === "components") {
          this.#watchComponentsDirectory();
          this.#scheduleRefresh();
        }
      });
      this.#rootWatcher.on("error", () => { /* Ignore watcher error */ });
    } catch {
      // Root directory watcher is best-effort.
    }
  }

  #watchComponentsDirectory(): void {
    if (this.#componentsWatcher !== undefined || this.#closed) return;
    const dir = join(this.#root, "components");
    if (!existsSync(dir)) return;
    try {
      this.#componentsWatcher = watch(dir, { recursive: true }, () => {
        if (!this.#closed) this.#scheduleRefresh();
      });
      this.#componentsWatcher.on("error", () => {
        this.#componentsWatcher?.close();
        this.#componentsWatcher = undefined;
      });
    } catch {
      // Platforms without recursive fs.watch fall back to explicit refresh().
    }
  }

  #scheduleRefresh(): void {
    if (this.#debounceTimer !== undefined) clearTimeout(this.#debounceTimer);
    this.#debounceTimer = setTimeout(() => {
      this.#debounceTimer = undefined;
      void this.refresh();
    }, 100);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#debounceTimer !== undefined) {
      clearTimeout(this.#debounceTimer);
      this.#debounceTimer = undefined;
    }
    this.#componentsWatcher?.close();
    this.#componentsWatcher = undefined;
    this.#rootWatcher?.close();
    this.#rootWatcher = undefined;
    this.#listeners.clear();
  }
}

async function compileCodeComponent(options: {
  readonly root: string;
  readonly cacheSubpath: string;
  readonly packageName: string;
  readonly entryFile: string;
  readonly browserEntryFile?: string;
  readonly bridge: Readonly<Record<string, string>>;
  readonly generation: number;
}): Promise<{ readonly module: HypitPackageModule; readonly clientBundlePath?: string }> {
  const cacheDir = join(options.root, ".hypit", "cache", "components", options.cacheSubpath);
  await mkdir(cacheDir, { recursive: true });
  const shimPath = join(options.root, ".hypit", "cache", "components", "_jsx-shim.mjs");
  if (!existsSync(shimPath)) {
    await writeFile(
      shimPath,
      'import { h as __hypit_h, Fragment as __hypit_Fragment } from "@hypit/sdk";\nexport { __hypit_h, __hypit_Fragment };\n',
      "utf8",
    );
  }
  const outFile = join(cacheDir, "entry.mjs");
  const isTsx = options.entryFile.endsWith(".tsx") || options.entryFile.endsWith(".jsx");
  await esbuild({
    entryPoints: [options.entryFile],
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "silent",
    plugins: [createHypitModuleBridgePlugin(options.bridge)],
    ...(isTsx ? {
      jsx: "transform",
      jsxFactory: "__hypit_h",
      jsxFragment: "__hypit_Fragment",
      inject: [shimPath],
    } : {}),
  });

  let clientBundlePath: string | undefined;
  if (options.browserEntryFile !== undefined) {
    const clientOut = join(cacheDir, "client.mjs");
    await esbuild({
      entryPoints: [options.browserEntryFile],
      outfile: clientOut,
      bundle: true,
      platform: "browser",
      format: "esm",
      target: "es2022",
      logLevel: "silent",
      plugins: [createHypitModuleBridgePlugin(options.bridge)],
    });
    clientBundlePath = clientOut;
  }

  const info = statSync(outFile, { bigint: true });
  const url = pathToFileURL(outFile);
  url.searchParams.set("hypit-v", `${info.mtimeNs}-${info.size}-${options.generation}`);
  const imported = await import(url.href) as Readonly<Record<string, unknown>>;
  const mod = extractHypitModule(options.packageName, imported);
  return {
    module: mod,
    ...(clientBundlePath === undefined ? {} : { clientBundlePath }),
  };
}

async function scanAndLoadComponents(options: {
  readonly root: string;
  readonly manifest: ProjectManifest;
  readonly bridge: Readonly<Record<string, string>>;
  readonly generation: number;
}): Promise<{
  readonly environment: ProjectPackageEnvironment;
  readonly diagnostics: readonly ProjectComponentDiagnostic[];
  readonly localRecords: readonly ProjectLocalComponentRecord[];
  readonly packageDirectories: Map<string, string>;
}> {
  const loadedModules: HypitPackageModule[] = [];
  const loadedPackageNames = new Set<string>();
  const diagnostics: ProjectComponentDiagnostic[] = [];
  const localRecords: ProjectLocalComponentRecord[] = [];
  const packageDirectories = new Map<string, string>();

  const componentsRoot = join(options.root, "components");
  const rootInfo = await stat(componentsRoot).catch(() => undefined);

  // 1. Adopted Global Library packages under `<project>/components/library/<safePkg>/` (preserving `package.json` name).
  const libraryRoot = join(componentsRoot, "library");
  const libraryInfo = await stat(libraryRoot).catch(() => undefined);
  if (libraryInfo !== undefined && libraryInfo.isDirectory()) {
    const entries = (await readdir(libraryRoot, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
      const dirPath = join(libraryRoot, entry.name);
      const relativePath = `components/library/${entry.name}`;
      let packageName = entry.name;
      try {
        const dirReal = realpathSync(dirPath);
        const pkgJsonPath = join(dirReal, "package.json");
        if (!existsSync(pkgJsonPath)) {
          diagnostics.push({
            id: entry.name,
            package: packageName,
            path: relativePath,
            message: `Adopted library component ${relativePath} is missing package.json.`,
          });
          continue;
        }
        const pkgJson = JSON.parse(await readFile(pkgJsonPath, "utf8")) as unknown;
        if (pkgJson === null || typeof pkgJson !== "object" || Array.isArray(pkgJson)) {
          throw new Error(`${relativePath}/package.json must be a JSON object.`);
        }
        const rawName = (pkgJson as Readonly<Record<string, unknown>>).name;
        assertNpmPackageName(rawName, `${relativePath}/package.json name`);
        packageName = rawName;
        if (loadedPackageNames.has(packageName)) {
          diagnostics.push({
            id: entry.name,
            package: packageName,
            path: relativePath,
            message: `Duplicate library component package ${packageName}.`,
          });
          continue;
        }
        const codeEntry = resolveLibraryPackageEntry(dirReal, pkgJson as Readonly<Record<string, unknown>>);
        if (codeEntry === undefined) {
          diagnostics.push({
            id: entry.name,
            package: packageName,
            path: relativePath,
            message: `Adopted library package ${packageName} has no loadable ./hypit entry.`,
          });
          continue;
        }
        const browserEntry = libraryBrowserEntryCandidates
          .map(rel => resolveInsideDirectory(dirReal, rel))
          .find((found): found is string => found !== undefined);
        const { module, clientBundlePath } = await compileCodeComponent({
          root: options.root,
          cacheSubpath: join("library", entry.name),
          packageName,
          entryFile: codeEntry,
          ...(browserEntry === undefined ? {} : { browserEntryFile: browserEntry }),
          bridge: options.bridge,
          generation: options.generation,
        });
        loadedModules.push(module);
        loadedPackageNames.add(packageName);
        packageDirectories.set(packageName, dirReal);
        localRecords.push({
          id: entry.name,
          package: packageName,
          path: relativePath,
          directory: dirReal,
          sourceKind: "library",
          ...(clientBundlePath === undefined ? {} : { clientBundlePath }),
        });
      } catch (error) {
        diagnostics.push({
          id: entry.name,
          package: packageName,
          path: relativePath,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  // 2. Optional third-party npm escape-hatch packages installed via `<project>/package.json`.
  try {
    const npm = await loadNodeProjectNpmPackages(options.root, loadedPackageNames);
    for (const mod of npm.modules) {
      if (loadedPackageNames.has(mod.package)) continue;
      loadedModules.push(mod);
      loadedPackageNames.add(mod.package);
    }
    for (const [name, directory] of npm.directories.entries()) {
      if (!packageDirectories.has(name)) packageDirectories.set(name, directory);
    }
  } catch (error) {
    diagnostics.push({
      id: "package.json",
      package: "package.json",
      path: "package.json",
      message: error instanceof Error ? error.message : String(error),
    });
  }

  // 3. User-authored local components under `<project>/components/` (`local/<id>`).
  if (rootInfo !== undefined && rootInfo.isDirectory()) {
    const entries = (await readdir(componentsRoot, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const seenIds = new Set<string>();

    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
      if (entry.isDirectory() && entry.name === "library") continue;
      if (entry.isFile()) {
        if (entry.name.endsWith(".d.ts")) continue;
        const ext = extname(entry.name);
        if (!(codeExtensions as readonly string[]).includes(ext)) continue;
        const id = basename(entry.name, ext);
        const packageName = `local/${id}`;
        const relativePath = `components/${entry.name}`;
        if (!isLocalComponentPackage(packageName)) {
          diagnostics.push({ id, package: packageName, path: relativePath, message: `Invalid local component filename ${entry.name}.` });
          continue;
        }
        if (seenIds.has(id) || loadedPackageNames.has(packageName)) {
          diagnostics.push({ id, package: packageName, path: relativePath, message: `Duplicate local component id ${id}.` });
          continue;
        }
        seenIds.add(id);
        try {
          const { module } = await compileCodeComponent({
            root: options.root,
            cacheSubpath: id,
            packageName,
            entryFile: join(componentsRoot, entry.name),
            bridge: options.bridge,
            generation: options.generation,
          });
          loadedModules.push(module);
          loadedPackageNames.add(packageName);
          const dir = realpathSync(componentsRoot);
          packageDirectories.set(packageName, dir);
          localRecords.push({ id, package: packageName, path: relativePath, directory: dir, sourceKind: "file" });
        } catch (error) {
          diagnostics.push({
            id,
            package: packageName,
            path: relativePath,
            message: error instanceof Error ? error.message : String(error),
          });
        }
        continue;
      }

      if (entry.isDirectory()) {
        const id = entry.name;
        const packageName = `local/${id}`;
        const dirPath = join(componentsRoot, id);
        const relativePath = `components/${id}`;
        if (!isLocalComponentPackage(packageName)) {
          diagnostics.push({ id, package: packageName, path: relativePath, message: `Invalid local component directory ${id}.` });
          continue;
        }
        if (seenIds.has(id) || loadedPackageNames.has(packageName)) {
          diagnostics.push({ id, package: packageName, path: relativePath, message: `Duplicate local component id ${id}.` });
          continue;
        }
        seenIds.add(id);

        const codeEntry = entryBasenames.map(name => join(dirPath, name)).find(candidate => existsSync(candidate));
        try {
          if (codeEntry !== undefined) {
            const browserEntry = browserEntryBasenames.map(name => join(dirPath, name)).find(candidate => existsSync(candidate));
            const { module, clientBundlePath } = await compileCodeComponent({
              root: options.root,
              cacheSubpath: id,
              packageName,
              entryFile: codeEntry,
              ...(browserEntry === undefined ? {} : { browserEntryFile: browserEntry }),
              bridge: options.bridge,
              generation: options.generation,
            });
            loadedModules.push(module);
            loadedPackageNames.add(packageName);
            const dir = realpathSync(dirPath);
            packageDirectories.set(packageName, dir);
            localRecords.push({
              id,
              package: packageName,
              path: relativePath,
              directory: dir,
              sourceKind: "directory",
              ...(clientBundlePath === undefined ? {} : { clientBundlePath }),
            });
          } else {
            diagnostics.push({
              id,
              package: packageName,
              path: relativePath,
              message: `Component directory ${relativePath} requires index.{ts,tsx,js,mjs}.`,
            });
          }
        } catch (error) {
          diagnostics.push({
            id,
            package: packageName,
            path: relativePath,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }

  const environment = createProjectPackageEnvironment(options.manifest, loadedModules);
  return { environment, diagnostics, localRecords, packageDirectories };
}

export type NodeProjectComponentService = ProjectComponentService & {
  updateManifest(manifest: ProjectManifest): Promise<void>;
};

export async function openNodeProjectComponentService(
  options: OpenNodeProjectComponentServiceOptions,
): Promise<NodeProjectComponentService> {
  const root = realpathSync(resolve(options.root));
  const bridge = {
    ...discoverDefaultHypitModuleBridge(),
    ...(options.moduleBridge ?? {}),
  };
  const initial = await scanAndLoadComponents({
    root,
    manifest: options.manifest,
    bridge,
    generation: 0,
  });
  return new NodeProjectComponentServiceImpl({
    root,
    manifest: structuredClone(options.manifest),
    bridge,
    initialEnvironment: initial.environment,
    initialDiagnostics: initial.diagnostics,
    initialLocalRecords: initial.localRecords,
    initialPackageDirectories: initial.packageDirectories,
    watchEnabled: options.watch !== false,
  });
}
