import { build as esbuild } from "esbuild";
import { createHash, randomUUID } from "node:crypto";
import { watch, type FSWatcher, existsSync, realpathSync } from "node:fs";
import { copyFile, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertPackComponentSlug,
  assertPackId,
  createProjectPackageEnvironment,
  defineHypitPackage,
  isLocalComponentPackage,
  isValidPackComponentSlug,
  isValidPackId,
  packComponentPackageName,
  type AdoptPackComponentRequest,
  type AdoptPackComponentResult,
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
import {
  packComponentBrowserEntryCandidates,
  resolveInsideDirectory,
  resolvePackComponentEntry,
} from "./pack-component.js";

export { resolvePackComponentEntry };

const codeExtensions = [".tsx", ".ts", ".mjs", ".js"] as const;
const entryBasenames = ["index.tsx", "index.ts", "index.mjs", "index.js"] as const;
const browserEntryBasenames = ["scene.tsx", "scene.ts", "scene.mjs", "scene.js", "client.tsx", "client.ts", "client.mjs", "client.js"] as const;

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
    `Component ${packageName} must default-export defineComponent()/defineProcess()/defineTransition()/definePackage() or export hypitPackage.`,
  );
}

function shouldCopyPackComponentPath(sourceRoot: string, sourcePath: string): boolean {
  if (sourcePath === sourceRoot) return true;
  const name = basename(sourcePath);
  if (
    name === "node_modules"
    || name === ".git"
    || name === ".DS_Store"
    || name === ".turbo"
    || name === "previews"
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
    if (!shouldCopyPackComponentPath(rootDir, full)) continue;
    if (entry.isDirectory()) {
      await listTrackedFiles(rootDir, full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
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

type TrackedDependencySnapshot = {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
};

type CachedCompiledComponent = {
  readonly signature: string;
  readonly outFile: string;
  readonly module: HypitPackageModule;
  readonly clientBundlePath?: string;
  readonly dependencies: readonly TrackedDependencySnapshot[];
};

const MAX_PROCESS_COMPILED_COMPONENT_CACHE = 512;

/**
 * Single-owner process-wide LRU cache of compiled project components.
 * Shared across `ProjectHost` open/close cycles so reopening a project with unchanged
 * component sources skips esbuild and never leaks duplicate ESM modules in V8.
 */
const processCompiledComponentCache = new Map<string, CachedCompiledComponent>();
const inFlightComponentCompilations = new Map<string, Promise<CachedCompiledComponent>>();

function isVirtualEsbuildInput(inputPath: string): boolean {
  // esbuild prefixes plugin-virtual inputs as `<namespace>:<path>`; exclude Windows drive letters (`C:\`).
  return /^[a-zA-Z0-9_-]{2,}:/u.test(inputPath);
}

async function collectMetafileDependencies(
  absWorkingDir: string,
  shimPath: string,
  metafiles: readonly ({ readonly inputs?: Readonly<Record<string, unknown>> } | undefined)[],
): Promise<readonly TrackedDependencySnapshot[]> {
  const uniquePaths = new Set<string>();
  const normalizedShim = resolve(shimPath);
  for (const metafile of metafiles) {
    if (metafile?.inputs === undefined) continue;
    for (const rawInput of Object.keys(metafile.inputs)) {
      if (isVirtualEsbuildInput(rawInput)) continue;
      const absPath = isAbsolute(rawInput) ? resolve(rawInput) : resolve(absWorkingDir, rawInput);
      if (absPath === normalizedShim) continue;
      uniquePaths.add(absPath);
    }
  }
  const snapshots: TrackedDependencySnapshot[] = [];
  for (const depPath of [...uniquePaths].sort((a, b) => a.localeCompare(b))) {
    const info = await stat(depPath).catch(() => undefined);
    if (info !== undefined && info.isFile()) {
      snapshots.push({ path: depPath, size: info.size, mtimeMs: info.mtimeMs });
    }
  }
  return snapshots;
}

async function computeDependencyFingerprint(
  dependencies: readonly TrackedDependencySnapshot[],
): Promise<{ readonly fresh: boolean; readonly fingerprint: string }> {
  let fresh = true;
  const hash = createHash("sha256");
  for (const dep of dependencies) {
    const info = await stat(dep.path).catch(() => undefined);
    hash.update(dep.path);
    hash.update("\0");
    if (info === undefined || !info.isFile()) {
      fresh = false;
      hash.update("missing\0");
    } else {
      if (info.size !== dep.size || info.mtimeMs !== dep.mtimeMs) {
        fresh = false;
      }
      hash.update(`${info.size}:${info.mtimeMs}\0`);
    }
  }
  return { fresh, fingerprint: hash.digest("hex").slice(0, 16) };
}

function computeBridgeFingerprint(bridge: Readonly<Record<string, string>>): string {
  const hash = createHash("sha256");
  const entries = Object.entries(bridge).sort(([a], [b]) => a.localeCompare(b));
  for (const [specifier, resolvedPath] of entries) {
    hash.update(specifier);
    hash.update("\0");
    hash.update(resolvedPath);
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

async function readProcessCompiledComponent(
  key: string,
  signature: string,
): Promise<{ readonly cached: CachedCompiledComponent | undefined; readonly depFingerprint: string }> {
  const cached = processCompiledComponentCache.get(key);
  if (cached === undefined || cached.signature !== signature) {
    return { cached: undefined, depFingerprint: "" };
  }
  if (!existsSync(cached.outFile)) {
    processCompiledComponentCache.delete(key);
    return { cached: undefined, depFingerprint: "" };
  }
  if (cached.clientBundlePath !== undefined && !existsSync(cached.clientBundlePath)) {
    processCompiledComponentCache.delete(key);
    return { cached: undefined, depFingerprint: "" };
  }
  const depCheck = await computeDependencyFingerprint(cached.dependencies);
  if (!depCheck.fresh) {
    processCompiledComponentCache.delete(key);
    return { cached: undefined, depFingerprint: depCheck.fingerprint };
  }
  // Bump LRU recency.
  processCompiledComponentCache.delete(key);
  processCompiledComponentCache.set(key, cached);
  return { cached, depFingerprint: depCheck.fingerprint };
}

function writeProcessCompiledComponent(key: string, entry: CachedCompiledComponent): void {
  processCompiledComponentCache.delete(key);
  processCompiledComponentCache.set(key, entry);
  while (processCompiledComponentCache.size > MAX_PROCESS_COMPILED_COMPONENT_CACHE) {
    const oldest = processCompiledComponentCache.keys().next().value;
    if (oldest === undefined) break;
    processCompiledComponentCache.delete(oldest);
  }
}

async function writeFileIfChanged(filePath: string, bytes: Uint8Array): Promise<void> {
  try {
    const existing = await readFile(filePath);
    if (existing.byteLength === bytes.byteLength && existing.equals(bytes)) return;
  } catch {
    // Target does not exist yet or cannot be read; write fresh output below.
  }
  await writeFile(filePath, bytes);
}

export type CopyPackComponentIntoProjectRequest = {
  readonly projectRoot: string;
  readonly packId: string;
  readonly slug: string;
  /** Source component directory or single `.ts`/`.tsx`/`.js`/`.mjs` file inside the Pack. */
  readonly sourcePath: string;
  /** Optional sibling `_shared/` directory inside `<pack>/components/_shared/`. */
  readonly sharedDir?: string;
  readonly overwrite?: boolean;
};

export type CopyPackComponentIntoProjectResult = {
  readonly package: string;
  readonly adoptedPath: string;
  readonly reused: boolean;
};

async function copyDirectoryAtomic(sourceDir: string, targetDir: string, parentDir: string, label: string): Promise<void> {
  await mkdir(parentDir, { recursive: true });
  const tmpDir = join(parentDir, `.${label}.${randomUUID()}.tmp`);
  try {
    await cp(sourceDir, tmpDir, {
      recursive: true,
      filter: src => shouldCopyPackComponentPath(sourceDir, src),
    });
    await rm(targetDir, { recursive: true, force: true });
    await rename(tmpDir, targetDir);
  } catch (error) {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Copy a Pack component (directory or single file) into `<projectRoot>/components/packs/<packId>/<slug>`.
 * If target already exists and `overwrite !== true`, reuses the existing local copy without touching it.
 */
export async function copyPackComponentIntoProject(
  request: CopyPackComponentIntoProjectRequest,
): Promise<CopyPackComponentIntoProjectResult> {
  assertPackId(request.packId, "Pack id");
  assertPackComponentSlug(request.slug, "Pack component slug");
  const packageName = packComponentPackageName(request.packId, request.slug);
  const sourceReal = realpathSync(resolve(request.sourcePath));
  const sourceInfo = await stat(sourceReal);
  const packParent = join(request.projectRoot, "components", "packs", request.packId);

  const isSingleFile = sourceInfo.isFile();
  if (!isSingleFile && !sourceInfo.isDirectory()) {
    throw new Error(`Pack component source ${request.sourcePath} must be a file or directory.`);
  }
  const fileExt = isSingleFile ? extname(sourceReal) : "";
  if (isSingleFile && !(codeExtensions as readonly string[]).includes(fileExt)) {
    throw new Error(`Unsupported single-file Pack component extension "${fileExt}" at ${request.sourcePath}.`);
  }

  const targetName = isSingleFile ? `${request.slug}${fileExt}` : request.slug;
  const targetPath = join(packParent, targetName);
  const adoptedPath = `components/packs/${request.packId}/${targetName}`;

  if (existsSync(targetPath) && request.overwrite !== true) {
    return { package: packageName, adoptedPath, reused: true };
  }

  await mkdir(packParent, { recursive: true });

  if (request.sharedDir !== undefined && existsSync(request.sharedDir)) {
    const sharedTarget = join(packParent, "_shared");
    if (!existsSync(sharedTarget) || request.overwrite === true) {
      await copyDirectoryAtomic(realpathSync(resolve(request.sharedDir)), sharedTarget, packParent, "_shared");
    }
  }

  if (isSingleFile) {
    const tmpFile = join(packParent, `.${targetName}.${randomUUID()}.tmp`);
    try {
      await copyFile(sourceReal, tmpFile);
      await rename(tmpFile, targetPath);
    } catch (error) {
      await rm(tmpFile, { force: true }).catch(() => undefined);
      throw error;
    }
  } else {
    if (resolvePackComponentEntry(sourceReal) === undefined) {
      throw new Error(`Pack component ${packageName} (${request.sourcePath}) has no loadable Hypit entry.`);
    }
    await copyDirectoryAtomic(sourceReal, targetPath, packParent, request.slug);
  }

  return { package: packageName, adoptedPath, reused: false };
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
  #clientBundles = new Map<string, string>();
  readonly #adoptions = new Map<string, Promise<AdoptPackComponentResult>>();
  readonly #listeners = new Set<ProjectComponentListener>();
  readonly #watchEnabled: boolean;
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
    initialClientBundles: Map<string, string>;
    watchEnabled: boolean;
  }) {
    this.#root = options.root;
    this.#manifest = options.manifest;
    this.#bridge = options.bridge;
    this.#environment = options.initialEnvironment;
    this.#diagnostics = options.initialDiagnostics;
    this.#localRecords = options.initialLocalRecords;
    this.#packageDirectories = options.initialPackageDirectories;
    this.#clientBundles = options.initialClientBundles;
    this.#watchEnabled = options.watchEnabled;
    if (this.#watchEnabled) this.#startWatchers();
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

  clientBundle(packageName: string): string | undefined {
    return this.#clientBundles.get(packageName);
  }

  subscribe(listener: ProjectComponentListener): () => void {
    if (this.#closed) throw new Error("ProjectComponentService is closed.");
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async adoptPackComponent(request: AdoptPackComponentRequest): Promise<AdoptPackComponentResult> {
    if (this.#closed) throw new Error("ProjectComponentService is closed.");
    const packageName = packComponentPackageName(request.packId, request.slug);
    const flightKey = `${packageName}::${request.overwrite === true ? "overwrite" : "reuse"}`;
    const existingFlight = this.#adoptions.get(flightKey);
    if (existingFlight !== undefined) return await existingFlight;

    const run = (async (): Promise<AdoptPackComponentResult> => {
      const copied = await copyPackComponentIntoProject({
        projectRoot: this.#root,
        packId: request.packId,
        slug: request.slug,
        sourcePath: request.sourcePath,
        ...(request.sharedDir === undefined ? {} : { sharedDir: request.sharedDir }),
        ...(request.overwrite === undefined ? {} : { overwrite: request.overwrite }),
      });

      if (request.refresh !== false && (!copied.reused || this.#environment.module(packageName) === undefined)) {
        await this.refresh();
      }
      return copied;
    })().finally(() => {
      this.#adoptions.delete(flightKey);
    });

    this.#adoptions.set(flightKey, run);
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
          });
          if (this.#closed) return;
          this.#generation = nextGeneration;
          this.#environment = scanned.environment;
          this.#diagnostics = scanned.diagnostics;
          this.#localRecords = scanned.localRecords;
          this.#packageDirectories = scanned.packageDirectories;
          this.#clientBundles = scanned.clientBundles;
          if (this.#watchEnabled && this.#componentsWatcher === undefined && existsSync(join(this.#root, "components"))) {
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
        if (filename === null || filename === "components") {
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
    if (!this.#watchEnabled || this.#componentsWatcher !== undefined || this.#closed) return;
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
}): Promise<{
  readonly module: HypitPackageModule;
  readonly outFile: string;
  readonly clientBundlePath?: string;
  readonly dependencies: readonly TrackedDependencySnapshot[];
}> {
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
  const serverBuild = await esbuild({
    entryPoints: [options.entryFile],
    outfile: outFile,
    absWorkingDir: options.root,
    bundle: true,
    metafile: true,
    write: false,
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
  const entryBytes = serverBuild.outputFiles[0]?.contents;
  if (entryBytes === undefined) {
    throw new Error(`esbuild produced no output for component ${options.packageName}.`);
  }
  // Content-address the ESM import URL by compiled bundle SHA-256 so unchanged component code
  // always hits Node's existing ESM module record instead of leaking a new V8 module per open.
  const contentHash = createHash("sha256").update(entryBytes).digest("hex").slice(0, 24);
  await writeFileIfChanged(outFile, entryBytes);

  let clientBundlePath: string | undefined;
  let clientMetafile: { readonly inputs?: Readonly<Record<string, unknown>> } | undefined;
  if (options.browserEntryFile !== undefined) {
    const clientOut = join(cacheDir, "client.mjs");
    const clientBuild = await esbuild({
      entryPoints: [options.browserEntryFile],
      outfile: clientOut,
      absWorkingDir: options.root,
      bundle: true,
      metafile: true,
      write: false,
      platform: "browser",
      format: "esm",
      target: "es2022",
      logLevel: "silent",
      nodePaths: [join(options.root, "node_modules")],
    });
    const clientBytes = clientBuild.outputFiles[0]?.contents;
    if (clientBytes === undefined) {
      throw new Error(`esbuild produced no client output for component ${options.packageName}.`);
    }
    await writeFileIfChanged(clientOut, clientBytes);
    clientBundlePath = clientOut;
    clientMetafile = clientBuild.metafile;
  }

  const dependencies = await collectMetafileDependencies(
    options.root,
    shimPath,
    [serverBuild.metafile, clientMetafile],
  );

  const url = pathToFileURL(outFile);
  url.searchParams.set("hypit-v", contentHash);
  const imported = await import(url.href) as Readonly<Record<string, unknown>>;
  const mod = extractHypitModule(options.packageName, imported);
  return {
    module: mod,
    outFile,
    ...(clientBundlePath === undefined ? {} : { clientBundlePath }),
    dependencies,
  };
}

async function scanAndLoadComponents(options: {
  readonly root: string;
  readonly manifest: ProjectManifest;
  readonly bridge: Readonly<Record<string, string>>;
}): Promise<{
  readonly environment: ProjectPackageEnvironment;
  readonly diagnostics: readonly ProjectComponentDiagnostic[];
  readonly localRecords: readonly ProjectLocalComponentRecord[];
  readonly packageDirectories: Map<string, string>;
  readonly clientBundles: Map<string, string>;
}> {
  const loadedModules: HypitPackageModule[] = [];
  const loadedPackageNames = new Set<string>();
  const diagnostics: ProjectComponentDiagnostic[] = [];
  const localRecords: ProjectLocalComponentRecord[] = [];
  const packageDirectories = new Map<string, string>();
  const clientBundles = new Map<string, string>();
  const activeCacheKeys = new Set<string>();
  const bridgeFingerprint = computeBridgeFingerprint(options.bridge);
  const rootPrefix = `${options.root}\0`;

  const loadCachedOrCompile = async (input: {
    readonly cacheSubpath: string;
    readonly packageName: string;
    readonly sourcePath: string;
    readonly isSingleFile: boolean;
    readonly entryFile: string;
    readonly browserEntryFile?: string;
  }): Promise<{ readonly module: HypitPackageModule; readonly clientBundlePath?: string }> => {
    const key = `${rootPrefix}${input.cacheSubpath}\0${input.packageName}\0${bridgeFingerprint}`;
    activeCacheKeys.add(key);
    const signature = await computeSourceSignature(
      input.sourcePath,
      input.isSingleFile,
      `${input.entryFile}|${input.browserEntryFile ?? ""}`,
    );
    const { cached, depFingerprint } = await readProcessCompiledComponent(key, signature);
    if (cached !== undefined) {
      return {
        module: cached.module,
        ...(cached.clientBundlePath === undefined ? {} : { clientBundlePath: cached.clientBundlePath }),
      };
    }
    const flightKey = `${key}\0${signature}\0${depFingerprint}`;
    let pending = inFlightComponentCompilations.get(flightKey);
    if (pending === undefined) {
      pending = (async () => {
        const compiled = await compileCodeComponent({
          root: options.root,
          cacheSubpath: input.cacheSubpath,
          packageName: input.packageName,
          entryFile: input.entryFile,
          ...(input.browserEntryFile === undefined ? {} : { browserEntryFile: input.browserEntryFile }),
          bridge: options.bridge,
        });
        const entry: CachedCompiledComponent = {
          signature,
          outFile: compiled.outFile,
          module: compiled.module,
          ...(compiled.clientBundlePath === undefined ? {} : { clientBundlePath: compiled.clientBundlePath }),
          dependencies: compiled.dependencies,
        };
        writeProcessCompiledComponent(key, entry);
        return entry;
      })().finally(() => {
        if (inFlightComponentCompilations.get(flightKey) === pending) {
          inFlightComponentCompilations.delete(flightKey);
        }
      });
      inFlightComponentCompilations.set(flightKey, pending);
    }
    const resolved = await pending;
    return {
      module: resolved.module,
      ...(resolved.clientBundlePath === undefined ? {} : { clientBundlePath: resolved.clientBundlePath }),
    };
  };

  const componentsRoot = join(options.root, "components");
  const rootInfo = await stat(componentsRoot).catch(() => undefined);

  // 1. Adopted Pack components under `<project>/components/packs/<packId>/<slug>` -> `@<packId>/<slug>`.
  const packsRoot = join(componentsRoot, "packs");
  const packsInfo = await stat(packsRoot).catch(() => undefined);
  if (packsInfo !== undefined && packsInfo.isDirectory()) {
    const readDirSafe = async (dir: string) => {
      try {
        return await readdir(dir, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw err;
      }
    };
    const packDirs = (await readDirSafe(packsRoot))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const packEntry of packDirs) {
      if (!packEntry.isDirectory() || packEntry.name.startsWith(".") || packEntry.name.startsWith("_")) continue;
      const packId = packEntry.name;
      const packDirPath = join(packsRoot, packId);
      if (!isValidPackId(packId)) {
        diagnostics.push({
          id: packId,
          package: `@${packId}`,
          path: `components/packs/${packId}`,
          message: `Invalid Pack directory name "${packId}" under components/packs/.`,
        });
        continue;
      }
      const componentEntries = (await readDirSafe(packDirPath))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of componentEntries) {
        if (entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
        if (entry.isFile()) {
          if (entry.name.endsWith(".d.ts")) continue;
          const ext = extname(entry.name);
          if (!(codeExtensions as readonly string[]).includes(ext)) continue;
          const slug = basename(entry.name, ext);
          const relativePath = `components/packs/${packId}/${entry.name}`;
          if (!isValidPackComponentSlug(slug)) {
            diagnostics.push({
              id: `${packId}/${slug}`,
              package: `@${packId}/${slug}`,
              path: relativePath,
              message: `Invalid Pack component filename ${entry.name}.`,
            });
            continue;
          }
          const packageName = packComponentPackageName(packId, slug);
          if (loadedPackageNames.has(packageName)) {
            diagnostics.push({
              id: `${packId}/${slug}`,
              package: packageName,
              path: relativePath,
              message: `Duplicate Pack component package ${packageName}.`,
            });
            continue;
          }
          try {
            const entryFile = realpathSync(join(packDirPath, entry.name));
            const dirReal = realpathSync(packDirPath);
            const { module } = await loadCachedOrCompile({
              cacheSubpath: join("packs", packId, slug),
              packageName,
              sourcePath: entryFile,
              isSingleFile: true,
              entryFile,
            });
            loadedModules.push(module);
            loadedPackageNames.add(packageName);
            packageDirectories.set(packageName, dirReal);
            localRecords.push({
              id: `${packId}/${slug}`,
              package: packageName,
              path: relativePath,
              directory: dirReal,
              sourceKind: "pack",
            });
          } catch (error) {
            diagnostics.push({
              id: `${packId}/${slug}`,
              package: packageName,
              path: relativePath,
              message: error instanceof Error ? error.message : String(error),
            });
          }
          continue;
        }
        if (entry.isDirectory()) {
          const slug = entry.name;
          const dirPath = join(packDirPath, slug);
          const relativePath = `components/packs/${packId}/${slug}`;
          if (!isValidPackComponentSlug(slug)) {
            diagnostics.push({
              id: `${packId}/${slug}`,
              package: `@${packId}/${slug}`,
              path: relativePath,
              message: `Invalid Pack component directory ${slug}.`,
            });
            continue;
          }
          const packageName = packComponentPackageName(packId, slug);
          if (loadedPackageNames.has(packageName)) {
            diagnostics.push({
              id: `${packId}/${slug}`,
              package: packageName,
              path: relativePath,
              message: `Duplicate Pack component package ${packageName}.`,
            });
            continue;
          }
          try {
            const dirReal = realpathSync(dirPath);
            const codeEntry = resolvePackComponentEntry(dirReal);
            if (codeEntry === undefined) {
              diagnostics.push({
                id: `${packId}/${slug}`,
                package: packageName,
                path: relativePath,
                message: `Pack component ${packageName} (${relativePath}) has no loadable Hypit entry.`,
              });
              continue;
            }
            const browserEntry = packComponentBrowserEntryCandidates
              .map(rel => resolveInsideDirectory(dirReal, rel))
              .find((found): found is string => found !== undefined);
            const { module, clientBundlePath } = await loadCachedOrCompile({
              cacheSubpath: join("packs", packId, slug),
              packageName,
              sourcePath: dirReal,
              isSingleFile: false,
              entryFile: codeEntry,
              ...(browserEntry === undefined ? {} : { browserEntryFile: browserEntry }),
            });
            loadedModules.push(module);
            loadedPackageNames.add(packageName);
            packageDirectories.set(packageName, dirReal);
            if (clientBundlePath !== undefined) clientBundles.set(packageName, clientBundlePath);
            localRecords.push({
              id: `${packId}/${slug}`,
              package: packageName,
              path: relativePath,
              directory: dirReal,
              sourceKind: "pack",
              ...(clientBundlePath === undefined ? {} : { clientBundlePath }),
            });
          } catch (error) {
            diagnostics.push({
              id: `${packId}/${slug}`,
              package: packageName,
              path: relativePath,
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }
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
      if (entry.isDirectory() && entry.name === "packs") continue;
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
            if (clientBundlePath !== undefined) clientBundles.set(packageName, clientBundlePath);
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

  for (const key of [...processCompiledComponentCache.keys()]) {
    if (key.startsWith(rootPrefix) && !activeCacheKeys.has(key)) {
      processCompiledComponentCache.delete(key);
    }
  }
  const environment = createProjectPackageEnvironment(options.manifest, loadedModules);
  return { environment, diagnostics, localRecords, packageDirectories, clientBundles };
}

export type NodeProjectComponentService = ProjectComponentService & {
  updateManifest(manifest: ProjectManifest): Promise<void>;
  adoptPackComponent(request: AdoptPackComponentRequest): Promise<AdoptPackComponentResult>;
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
  });
  return new NodeProjectComponentServiceImpl({
    root,
    manifest: structuredClone(options.manifest),
    bridge,
    initialEnvironment: initial.environment,
    initialDiagnostics: initial.diagnostics,
    initialLocalRecords: initial.localRecords,
    initialPackageDirectories: initial.packageDirectories,
    initialClientBundles: initial.clientBundles,
    watchEnabled: options.watch !== false,
  });
}
