import { build as esbuild } from "esbuild";
import { createHash, randomUUID } from "node:crypto";
import { watch, type FSWatcher, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertNpmPackageName,
  createProjectPackageEnvironment,
  defineHypitPackage,
  isLocalComponentPackage,
  ProjectLibraryPackageConflictError,
  type AdoptLibraryPackageRequest,
  type AdoptLibraryPackageResult,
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

const libraryProvenanceFile = ".hypit-library.json";

export function safeLibraryPackageDirName(packageName: string): string {
  return packageName.replaceAll("/", "__").replaceAll(/[^A-Za-z0-9._@-]/gu, "_");
}

function shouldCopyLibraryPackagePath(sourceRoot: string, sourcePath: string): boolean {
  if (sourcePath === sourceRoot) return true;
  const name = basename(sourcePath);
  if (
    name === "node_modules"
    || name === ".git"
    || name === ".DS_Store"
    || name === ".turbo"
    || name === libraryProvenanceFile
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

async function listTrackedFiles(rootDir: string, currentDir = rootDir, out: string[] = []): Promise<string[]> {
  const entries = (await readdir(currentDir, { withFileTypes: true }))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = join(currentDir, entry.name);
    if (!shouldCopyLibraryPackagePath(rootDir, full)) continue;
    if (entry.isDirectory()) {
      await listTrackedFiles(rootDir, full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

async function computeDirectoryFingerprint(rootDir: string): Promise<string> {
  const files = await listTrackedFiles(rootDir);
  const hash = createHash("sha256");
  for (const file of files) {
    const rel = relative(rootDir, file).split(sep).join("/");
    hash.update(rel);
    hash.update("\0");
    hash.update(await readFile(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

async function computeSourceSignature(targetPath: string, isSingleFile: boolean, extra: string): Promise<string> {
  if (isSingleFile) {
    const info = await stat(targetPath);
    return `file:${info.size}:${info.mtimeMs}:${extra}`;
  }
  const files = await listTrackedFiles(targetPath);
  const parts: string[] = [extra];
  for (const file of files) {
    const info = await stat(file);
    const rel = relative(targetPath, file).split(sep).join("/");
    parts.push(`${rel}:${info.size}:${info.mtimeMs}`);
  }
  return parts.join("\n");
}

function resolveInsideDirectory(dirReal: string, relPath: string): string | undefined {
  const candidate = resolve(dirReal, relPath);
  if (!existsSync(candidate)) return undefined;
  const real = realpathSync(candidate);
  const rel = relative(dirReal, real);
  if (rel === "" || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return undefined;
  return real;
}

export function resolveLibraryPackageEntry(dirPath: string, pkgJson?: Readonly<Record<string, unknown>>): string | undefined {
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
        // Fall through to conventional filenames.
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
  for (const rel of libraryEntryCandidates) {
    const found = resolveInsideDirectory(dirReal, rel);
    if (found !== undefined) return found;
  }
  return undefined;
}

type CachedCompiledComponent = {
  readonly signature: string;
  readonly module: HypitPackageModule;
  readonly clientBundlePath?: string;
};

class NodeProjectComponentServiceImpl implements ProjectComponentService {
  readonly #root: string;
  #manifest: ProjectManifest;
  readonly #bridge: Readonly<Record<string, string>>;
  #environment: ProjectPackageEnvironment;
  #generation = 0;
  #diagnostics: readonly ProjectComponentDiagnostic[] = [];
  #localRecords: readonly ProjectLocalComponentRecord[] = [];
  #packageDirectories = new Map<string, string>();
  readonly #compileCache: Map<string, CachedCompiledComponent>;
  readonly #adoptions = new Map<string, Promise<AdoptLibraryPackageResult>>();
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
    initialCompileCache: Map<string, CachedCompiledComponent>;
    watchEnabled: boolean;
  }) {
    this.#root = options.root;
    this.#manifest = options.manifest;
    this.#bridge = options.bridge;
    this.#environment = options.initialEnvironment;
    this.#diagnostics = options.initialDiagnostics;
    this.#localRecords = options.initialLocalRecords;
    this.#packageDirectories = options.initialPackageDirectories;
    this.#compileCache = options.initialCompileCache;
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

  async adoptLibraryPackage(request: AdoptLibraryPackageRequest): Promise<AdoptLibraryPackageResult> {
    if (this.#closed) throw new Error("ProjectComponentService is closed.");
    assertNpmPackageName(request.packageName, "Library component package");
    const existingFlight = this.#adoptions.get(request.packageName);
    if (existingFlight !== undefined) return await existingFlight;

    const run = (async (): Promise<AdoptLibraryPackageResult> => {
      const safeDir = safeLibraryPackageDirName(request.packageName);
      const adoptedPath = `components/library/${safeDir}`;
      const libraryParent = join(this.#root, "components", "library");
      const targetDir = join(libraryParent, safeDir);

      const hasRequiredOffering = (): boolean => {
        if (request.requiredOffering === undefined) return true;
        const mod = this.#environment.module(request.packageName);
        return mod?.catalog.some(entry => entry.id === request.requiredOffering) === true;
      };

      const readVersion = async (dir: string): Promise<string | undefined> => {
        try {
          const parsed = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as { version?: unknown };
          return typeof parsed.version === "string" && parsed.version.trim().length > 0 ? parsed.version.trim() : undefined;
        } catch {
          return undefined;
        }
      };

      let upgraded = false;
      if (existsSync(join(targetDir, "package.json")) && resolveLibraryPackageEntry(targetDir) !== undefined) {
        if (this.#environment.module(request.packageName) === undefined) {
          await this.refresh();
        }
        if (hasRequiredOffering()) {
          return {
            adoptedPath,
            version: (await readVersion(targetDir)) ?? request.version,
            reused: true,
            upgraded: false,
          };
        }
        // Existing local copy lacks the required offering: check provenance fingerprint before upgrading.
        let unmodified = false;
        const provenancePath = join(targetDir, libraryProvenanceFile);
        if (existsSync(provenancePath)) {
          try {
            const meta = JSON.parse(await readFile(provenancePath, "utf8")) as { fingerprint?: unknown };
            if (typeof meta.fingerprint === "string" && meta.fingerprint.length > 0) {
              const currentFingerprint = await computeDirectoryFingerprint(targetDir);
              unmodified = currentFingerprint === meta.fingerprint;
            }
          } catch {
            unmodified = false;
          }
        }
        if (!unmodified && request.forceUpgrade !== true) {
          throw new ProjectLibraryPackageConflictError(request.packageName, adoptedPath, request.requiredOffering);
        }
        upgraded = true;
      }

      await mkdir(libraryParent, { recursive: true });
      const tmpDir = join(libraryParent, `.${safeDir}.${randomUUID()}.tmp`);
      try {
        await cp(request.sourceDir, tmpDir, {
          recursive: true,
          filter: src => shouldCopyLibraryPackagePath(request.sourceDir, src),
        });
        if (!existsSync(join(tmpDir, "package.json")) || resolveLibraryPackageEntry(tmpDir) === undefined) {
          throw new Error(`Adopted library package ${request.packageName} is missing package.json or ./hypit entry.`);
        }
        const fingerprint = await computeDirectoryFingerprint(tmpDir);
        await writeFile(
          join(tmpDir, libraryProvenanceFile),
          `${JSON.stringify({
            format: "hypit.library-package",
            package: request.packageName,
            version: request.version,
            fingerprint,
            adoptedAt: new Date().toISOString(),
          }, null, 2)}\n`,
          "utf8",
        );
        await rm(targetDir, { recursive: true, force: true });
        await rename(tmpDir, targetDir);
      } catch (error) {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }

      await this.refresh();
      if (!hasRequiredOffering()) {
        throw new Error(
          `Adopted package ${request.packageName}@${request.version} does not publish offering "${request.requiredOffering}".`,
        );
      }
      return {
        adoptedPath,
        version: (await readVersion(targetDir)) ?? request.version,
        reused: false,
        upgraded,
      };
    })().finally(() => {
      this.#adoptions.delete(request.packageName);
    });

    this.#adoptions.set(request.packageName, run);
    return await run;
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
            compileCache: this.#compileCache,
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
  readonly compileCache: Map<string, CachedCompiledComponent>;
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
  const activeCacheKeys = new Set<string>();

  const loadCachedOrCompile = async (input: {
    readonly cacheSubpath: string;
    readonly packageName: string;
    readonly sourcePath: string;
    readonly isSingleFile: boolean;
    readonly entryFile: string;
    readonly browserEntryFile?: string;
  }): Promise<{ readonly module: HypitPackageModule; readonly clientBundlePath?: string }> => {
    const key = `${input.cacheSubpath}::${input.packageName}`;
    activeCacheKeys.add(key);
    const signature = await computeSourceSignature(
      input.sourcePath,
      input.isSingleFile,
      `${input.entryFile}|${input.browserEntryFile ?? ""}`,
    );
    const cached = options.compileCache.get(key);
    if (cached !== undefined && cached.signature === signature) {
      return {
        module: cached.module,
        ...(cached.clientBundlePath === undefined ? {} : { clientBundlePath: cached.clientBundlePath }),
      };
    }
    const compiled = await compileCodeComponent({
      root: options.root,
      cacheSubpath: input.cacheSubpath,
      packageName: input.packageName,
      entryFile: input.entryFile,
      ...(input.browserEntryFile === undefined ? {} : { browserEntryFile: input.browserEntryFile }),
      bridge: options.bridge,
      generation: options.generation,
    });
    options.compileCache.set(key, {
      signature,
      module: compiled.module,
      ...(compiled.clientBundlePath === undefined ? {} : { clientBundlePath: compiled.clientBundlePath }),
    });
    return compiled;
  };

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
        const { module, clientBundlePath } = await loadCachedOrCompile({
          cacheSubpath: join("library", entry.name),
          packageName,
          sourcePath: dirReal,
          isSingleFile: false,
          entryFile: codeEntry,
          ...(browserEntry === undefined ? {} : { browserEntryFile: browserEntry }),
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
          const entryFile = join(componentsRoot, entry.name);
          const { module } = await loadCachedOrCompile({
            cacheSubpath: id,
            packageName,
            sourcePath: entryFile,
            isSingleFile: true,
            entryFile,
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
            const dir = realpathSync(dirPath);
            const { module, clientBundlePath } = await loadCachedOrCompile({
              cacheSubpath: id,
              packageName,
              sourcePath: dir,
              isSingleFile: false,
              entryFile: codeEntry,
              ...(browserEntry === undefined ? {} : { browserEntryFile: browserEntry }),
            });
            loadedModules.push(module);
            loadedPackageNames.add(packageName);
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

  for (const key of [...options.compileCache.keys()]) {
    if (!activeCacheKeys.has(key)) options.compileCache.delete(key);
  }
  const environment = createProjectPackageEnvironment(options.manifest, loadedModules);
  return { environment, diagnostics, localRecords, packageDirectories };
}

export type NodeProjectComponentService = ProjectComponentService & {
  updateManifest(manifest: ProjectManifest): Promise<void>;
  adoptLibraryPackage(request: AdoptLibraryPackageRequest): Promise<AdoptLibraryPackageResult>;
};

export async function openNodeProjectComponentService(
  options: OpenNodeProjectComponentServiceOptions,
): Promise<NodeProjectComponentService> {
  const root = realpathSync(resolve(options.root));
  const bridge = {
    ...discoverDefaultHypitModuleBridge(),
    ...(options.moduleBridge ?? {}),
  };
  const compileCache = new Map<string, CachedCompiledComponent>();
  const initial = await scanAndLoadComponents({
    root,
    manifest: options.manifest,
    bridge,
    generation: 0,
    compileCache,
  });
  return new NodeProjectComponentServiceImpl({
    root,
    manifest: structuredClone(options.manifest),
    bridge,
    initialEnvironment: initial.environment,
    initialDiagnostics: initial.diagnostics,
    initialLocalRecords: initial.localRecords,
    initialPackageDirectories: initial.packageDirectories,
    initialCompileCache: compileCache,
    watchEnabled: options.watch !== false,
  });
}
