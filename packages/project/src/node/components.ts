import { build as esbuild } from "esbuild";
import { createHash } from "node:crypto";
import { watch, type FSWatcher, existsSync, realpathSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createProjectComponentEnvironment,
  defineHypitComponent,
  formatComponentMediaVersion,
  isValidComponentId,
  isValidComponentSegment,
  isValidOfferingId,
  maxComponentIdDepth,
  parseLocalizedText,
  type HypitComponentModule,
  type HypitComponentOffering,
  type HypitComponentOfferingMedia,
  type ProjectComponentChange,
  type ProjectComponentDiagnostic,
  type ProjectComponentListener,
  type ProjectComponentRecord,
  type ProjectComponentService,
  type ProjectManifest,
  type ProjectComponentEnvironment,
} from "../index.js";
import {
  createHypitModuleBridgePlugin,
  discoverDefaultHypitModuleBridge,
} from "./module-bridge.js";

const codeExtensions = [".tsx", ".ts", ".mjs", ".js"] as const;
const entryBasenames = ["index.tsx", "index.ts", "index.mjs", "index.js"] as const;
const browserEntryBasenames = ["scene.tsx", "scene.ts", "scene.mjs", "scene.js", "client.tsx", "client.ts", "client.mjs", "client.js"] as const;
const posterExtensions = [".webp", ".png", ".jpg", ".jpeg"] as const;
const motionExtensions = [".mp4", ".webm"] as const;
const offeringJsonAllowedKeys = new Set([
  "title",
  "description",
  "parameters",
  "assets",
  "duration",
  "timing",
  "poster",
  "motion",
]);

const COMPILE_CONCURRENCY = 8;

function resolveInsideDirectory(dirReal: string, relPath: string): string | undefined {
  const candidate = resolve(dirReal, relPath);
  if (!existsSync(candidate)) return undefined;
  const real = realpathSync(candidate);
  const rel = relative(dirReal, real);
  if (rel === "" || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return undefined;
  return real;
}

export type OpenNodeProjectComponentServiceOptions = {
  readonly root: string;
  readonly manifest: ProjectManifest;
  /** Explicit specifier → absolute file path bridge for `@hypit/sdk` inside `<project>/components/`. */
  readonly moduleBridge?: Readonly<Record<string, string>>;
  /** Disable fs.watch for `<project>/components/` (defaults to true). */
  readonly watch?: boolean;
};

function extractHypitComponentModule(
  componentName: string,
  imported: Readonly<Record<string, unknown>>,
): HypitComponentModule {
  const candidate = Object.hasOwn(imported, "default") ? imported.default : undefined;
  if (candidate !== null && typeof candidate === "object") {
    if ("toHypitComponent" in candidate && typeof candidate.toHypitComponent === "function") {
      const built = (candidate as { toHypitComponent: (name: string) => HypitComponentModule }).toHypitComponent(componentName);
      return defineHypitComponent(built);
    }
    if ("component" in candidate && "contributions" in candidate) {
      const mod = defineHypitComponent(candidate as HypitComponentModule);
      if (mod.component !== componentName) {
        throw new Error(`Component declared name ${mod.component}, expected ${componentName}.`);
      }
      return mod;
    }
  }
  throw new Error(
    `Component ${componentName} must default-export defineComponent(), defineProcess(), or defineTransition().`,
  );
}

/** Files that participate in esbuild compilation (excludes `offerings/` so editing offerings/covers never triggers esbuild). */
function shouldTrackCodePath(sourceRoot: string, sourcePath: string): boolean {
  if (sourcePath === sourceRoot) return true;
  const name = basename(sourcePath);
  if (
    name === "node_modules"
    || name === ".git"
    || name === ".DS_Store"
    || name === ".turbo"
    || name === "offerings"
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

async function listTrackedCodeFiles(rootDir: string, currentDir = rootDir, out: string[] = []): Promise<string[]> {
  const entries = (await readdir(currentDir, { withFileTypes: true }))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = join(currentDir, entry.name);
    if (!shouldTrackCodePath(rootDir, full)) continue;
    if (entry.isDirectory()) {
      await listTrackedCodeFiles(rootDir, full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

async function computeCodeSourceSignature(targetPath: string, isSingleFile: boolean, extra: string): Promise<string> {
  if (isSingleFile) {
    const info = await stat(targetPath);
    return `file:${info.size}:${info.mtimeMs}:${extra}`;
  }
  const files = await listTrackedCodeFiles(targetPath);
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

type DiskCompileMeta = {
  readonly version: 1;
  readonly signature: string;
  readonly bridgeFingerprint: string;
  readonly contentHash: string;
  readonly hasClientBundle: boolean;
  readonly dependencies: readonly TrackedDependencySnapshot[];
};

type CachedCompiledComponent = {
  readonly signature: string;
  readonly outFile: string;
  readonly module: HypitComponentModule;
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
    const info = existsSync(resolvedPath) ? undefined : "missing";
    if (info === "missing") hash.update("missing\0");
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

async function tryLoadDiskCompiledComponent(options: {
  readonly root: string;
  readonly componentName: string;
  readonly signature: string;
  readonly bridgeFingerprint: string;
  readonly expectsClientBundle: boolean;
}): Promise<CachedCompiledComponent | undefined> {
  const cacheDir = join(options.root, ".hypit", "cache", "components", encodeURIComponent(options.componentName));
  const metaPath = join(cacheDir, "meta.json");
  const outFile = join(cacheDir, "entry.mjs");
  const clientOut = join(cacheDir, "client.mjs");
  if (!existsSync(metaPath) || !existsSync(outFile)) return undefined;
  try {
    const raw = JSON.parse(await readFile(metaPath, "utf8")) as Partial<DiskCompileMeta>;
    if (
      raw.version !== 1
      || raw.signature !== options.signature
      || raw.bridgeFingerprint !== options.bridgeFingerprint
      || typeof raw.contentHash !== "string"
      || raw.hasClientBundle !== options.expectsClientBundle
      || !Array.isArray(raw.dependencies)
    ) {
      return undefined;
    }
    if (options.expectsClientBundle && !existsSync(clientOut)) return undefined;
    const depCheck = await computeDependencyFingerprint(raw.dependencies);
    if (!depCheck.fresh) return undefined;
    const url = pathToFileURL(outFile);
    url.searchParams.set("hypit-v", raw.contentHash);
    const imported = await import(url.href) as Readonly<Record<string, unknown>>;
    const mod = extractHypitComponentModule(options.componentName, imported);
    return {
      signature: options.signature,
      outFile,
      module: mod,
      ...(options.expectsClientBundle ? { clientBundlePath: clientOut } : {}),
      dependencies: raw.dependencies,
    };
  } catch {
    return undefined;
  }
}

async function compileCodeComponent(options: {
  readonly root: string;
  readonly componentName: string;
  readonly signature: string;
  readonly bridgeFingerprint: string;
  readonly entryFile: string;
  readonly browserEntryFile?: string;
  readonly bridge: Readonly<Record<string, string>>;
}): Promise<CachedCompiledComponent> {
  const cacheDir = join(options.root, ".hypit", "cache", "components", encodeURIComponent(options.componentName));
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
    throw new Error(`esbuild produced no output for component ${options.componentName}.`);
  }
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
      throw new Error(`esbuild produced no client output for component ${options.componentName}.`);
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

  const meta: DiskCompileMeta = {
    version: 1,
    signature: options.signature,
    bridgeFingerprint: options.bridgeFingerprint,
    contentHash,
    hasClientBundle: clientBundlePath !== undefined,
    dependencies,
  };
  await writeFile(join(cacheDir, "meta.json"), JSON.stringify(meta), "utf8").catch(() => undefined);

  const url = pathToFileURL(outFile);
  url.searchParams.set("hypit-v", contentHash);
  const imported = await import(url.href) as Readonly<Record<string, unknown>>;
  const mod = extractHypitComponentModule(options.componentName, imported);
  return {
    signature: options.signature,
    outFile,
    module: mod,
    ...(clientBundlePath === undefined ? {} : { clientBundlePath }),
    dependencies,
  };
}

function normalizeOfferingMediaRelPath(
  raw: string,
  allowedExtensions: readonly string[],
  label: string,
): string {
  const cleaned = raw.trim().replaceAll("\\", "/").replace(/^\.\//u, "");
  if (
    cleaned.length === 0
    || cleaned.startsWith("/")
    || cleaned.includes(":")
    || cleaned.split("/").some(seg => seg.length === 0 || seg === "." || seg === ".." || seg.startsWith("."))
  ) {
    throw new Error(`${label} must be a clean relative filename inside offerings/.`);
  }
  const ext = extname(cleaned).toLowerCase();
  if (!allowedExtensions.includes(ext)) {
    throw new Error(`${label} extension "${ext || "(none)"}" is not supported (allowed: ${allowedExtensions.join(", ")}).`);
  }
  return cleaned;
}

async function resolveOfferingMediaFile(
  offeringsDirReal: string,
  componentDirReal: string,
  relName: string,
): Promise<{ readonly relPath: string; readonly version: string } | undefined> {
  const resolved = resolveInsideDirectory(offeringsDirReal, relName);
  if (resolved === undefined) return undefined;
  const info = await stat(resolved).catch(() => undefined);
  if (info === undefined || !info.isFile()) return undefined;
  const componentRel = relative(componentDirReal, resolved).split(sep).join("/");
  return {
    relPath: componentRel,
    version: formatComponentMediaVersion(info.size, info.mtimeMs),
  };
}

async function scanComponentOfferings(options: {
  readonly componentName: string;
  readonly componentDirReal: string | undefined;
  readonly module: HypitComponentModule;
  readonly diagnostics: ProjectComponentDiagnostic[];
}): Promise<readonly HypitComponentOffering[]> {
  const { componentName, componentDirReal, module, diagnostics } = options;

  const syntheticDefault = (): readonly HypitComponentOffering[] => [{
    id: "default",
    title: module.title ?? componentName,
    synthetic: true,
  }];

  if (componentDirReal === undefined) {
    return syntheticDefault();
  }

  const offeringsDir = join(componentDirReal, "offerings");
  const offeringsInfo = await stat(offeringsDir).catch(() => undefined);
  if (offeringsInfo === undefined || !offeringsInfo.isDirectory()) {
    return syntheticDefault();
  }

  const offeringsDirReal = realpathSync(offeringsDir);
  const relToComp = relative(componentDirReal, offeringsDirReal);
  if (relToComp === "" || isAbsolute(relToComp) || relToComp === ".." || relToComp.startsWith(`..${sep}`)) {
    diagnostics.push({
      component: componentName,
      path: `components/${componentName}/offerings`,
      message: `offerings/ symlink escapes component directory ${componentName}.`,
    });
    return syntheticDefault();
  }

  const entries = (await readdir(offeringsDirReal, { withFileTypes: true }))
    .filter(entry => entry.isFile() && !entry.name.startsWith(".") && !entry.name.startsWith("_") && entry.name.endsWith(".json"))
    .sort((a, b) => a.name.localeCompare(b.name));

  if (entries.length === 0) {
    return syntheticDefault();
  }

  const parsedOfferings: HypitComponentOffering[] = [];
  for (const entry of entries) {
    const offeringId = basename(entry.name, ".json");
    const relJsonPath = `components/${componentName}/offerings/${entry.name}`;
    if (!isValidOfferingId(offeringId)) {
      diagnostics.push({
        component: componentName,
        offering: offeringId,
        path: relJsonPath,
        message: `Invalid offering filename "${entry.name}".`,
      });
      continue;
    }
    try {
      const fullPath = join(offeringsDirReal, entry.name);
      const [rawText, fileStat] = await Promise.all([readFile(fullPath, "utf8"), stat(fullPath)]);
      const raw = JSON.parse(rawText) as unknown;
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("Offering JSON must be an object.");
      }
      const record = raw as Readonly<Record<string, unknown>>;
      for (const key of Object.keys(record)) {
        if (!offeringJsonAllowedKeys.has(key)) {
          throw new Error(`Unknown offering field "${key}".`);
        }
      }
      const title = record.title !== undefined
        ? parseLocalizedText(record.title, `${componentName}#${offeringId} title`)
        : (module.title ?? offeringId);
      const description = record.description === undefined
        ? undefined
        : parseLocalizedText(record.description, `${componentName}#${offeringId} description`);
      let parameters: Readonly<Record<string, unknown>> | undefined;
      if (record.parameters !== undefined) {
        if (record.parameters === null || typeof record.parameters !== "object" || Array.isArray(record.parameters)) {
          throw new Error("Offering parameters must be a plain object.");
        }
        parameters = record.parameters as Readonly<Record<string, unknown>>;
      }
      let assets: Readonly<Record<string, string>> | undefined;
      if (record.assets !== undefined) {
        if (record.assets === null || typeof record.assets !== "object" || Array.isArray(record.assets)) {
          throw new Error("Offering assets must be a record of slot -> relative asset path.");
        }
        const out: Record<string, string> = {};
        for (const [slot, value] of Object.entries(record.assets as Readonly<Record<string, unknown>>)) {
          if (typeof value !== "string" || value.trim().length === 0) {
            throw new Error(`Offering asset "${slot}" must be a non-empty string.`);
          }
          out[slot] = value.trim();
        }
        if (Object.keys(out).length > 0) assets = out;
      }

      let poster: string | undefined;
      let posterVersion: string | undefined;
      if (record.poster !== undefined) {
        if (typeof record.poster !== "string") throw new Error("Offering poster must be a relative filename.");
        const rel = normalizeOfferingMediaRelPath(record.poster, posterExtensions, "Offering poster");
        const found = await resolveOfferingMediaFile(offeringsDirReal, componentDirReal, rel);
        if (found === undefined) {
          diagnostics.push({
            component: componentName,
            offering: offeringId,
            path: relJsonPath,
            message: `Offering poster file "${rel}" not found inside offerings/.`,
          });
        } else {
          poster = found.relPath;
          posterVersion = found.version;
        }
      } else {
        for (const ext of posterExtensions) {
          const found = await resolveOfferingMediaFile(offeringsDirReal, componentDirReal, `${offeringId}${ext}`);
          if (found !== undefined) {
            poster = found.relPath;
            posterVersion = found.version;
            break;
          }
        }
      }

      let motion: string | undefined;
      let motionVersion: string | undefined;
      if (record.motion !== undefined) {
        if (typeof record.motion !== "string") throw new Error("Offering motion must be a relative filename.");
        const rel = normalizeOfferingMediaRelPath(record.motion, motionExtensions, "Offering motion");
        const found = await resolveOfferingMediaFile(offeringsDirReal, componentDirReal, rel);
        if (found === undefined) {
          diagnostics.push({
            component: componentName,
            offering: offeringId,
            path: relJsonPath,
            message: `Offering motion file "${rel}" not found inside offerings/.`,
          });
        } else {
          motion = found.relPath;
          motionVersion = found.version;
        }
      } else {
        for (const ext of motionExtensions) {
          const found = await resolveOfferingMediaFile(offeringsDirReal, componentDirReal, `${offeringId}${ext}`);
          if (found !== undefined) {
            motion = found.relPath;
            motionVersion = found.version;
            break;
          }
        }
      }

      const media: HypitComponentOfferingMedia | undefined =
        poster !== undefined || motion !== undefined
          ? {
              ...(poster === undefined ? {} : { poster, ...(posterVersion === undefined ? {} : { posterVersion }) }),
              ...(motion === undefined ? {} : { motion, ...(motionVersion === undefined ? {} : { motionVersion }) }),
            }
          : undefined;

      parsedOfferings.push({
        id: offeringId,
        title,
        ...(description === undefined ? {} : { description }),
        ...(parameters === undefined ? {} : { parameters }),
        ...(assets === undefined ? {} : { assets }),
        ...(record.duration === undefined ? {} : { duration: record.duration }),
        ...(record.timing === undefined ? {} : { timing: record.timing }),
        ...(media === undefined ? {} : { media }),
      });
    } catch (error) {
      diagnostics.push({
        component: componentName,
        offering: offeringId,
        path: relJsonPath,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return parsedOfferings;
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<readonly R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const run = async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => run()));
  return results;
}

export type DiscoveredProjectComponent = {
  readonly componentName: string;
  readonly relativePath: string;
  readonly sourceKind: "file" | "directory";
  readonly sourcePath: string;
  readonly directory: string;
  readonly componentDirReal: string | undefined;
  readonly entryFile: string;
  readonly browserEntryFile?: string;
};

/**
 * Single authoritative recursive component walker for `<root>/components/`:
 * - Code file (`<stem>.{ts,tsx,js,mjs}`) → single-file component (`<prefix>/<stem>`).
 * - Directory containing `index.{ts,tsx,js,mjs}` → component directory (`<prefix>/<dir>`); stops recursing.
 * - Directory without `index.*` containing `offerings/` or `scene.*`/`client.*` → malformed component diagnostic; stops recursing.
 * - Any other directory → organization folder; recurses until hitting component boundaries.
 */
export async function discoverProjectComponents(
  componentsRoot: string,
  diagnostics: ProjectComponentDiagnostic[] = [],
): Promise<readonly DiscoveredProjectComponent[]> {
  const rootInfo = await stat(componentsRoot).catch(() => undefined);
  if (rootInfo === undefined || !rootInfo.isDirectory()) return [];

  const componentsRootReal = realpathSync(componentsRoot);
  const candidates: DiscoveredProjectComponent[] = [];

  const walk = async (dirReal: string, prefixSegments: readonly string[]): Promise<void> => {
    const entries = (await readdir(dirReal, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const seenLocal = new Set<string>();

    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name.startsWith("_") || entry.name === "node_modules") continue;
      if (entry.isFile()) {
        if (entry.name.endsWith(".d.ts")) continue;
        const ext = extname(entry.name);
        if (!(codeExtensions as readonly string[]).includes(ext)) continue;
        const stem = basename(entry.name, ext);
        const componentName = [...prefixSegments, stem].join("/");
        const relativePath = `components/${[...prefixSegments, entry.name].join("/")}`;
        if (!isValidComponentId(componentName)) {
          diagnostics.push({ component: componentName, path: relativePath, message: `Invalid component filename ${entry.name}.` });
          continue;
        }
        if (seenLocal.has(stem)) {
          diagnostics.push({ component: componentName, path: relativePath, message: `Duplicate component ${componentName}.` });
          continue;
        }
        seenLocal.add(stem);
        const entryFile = realpathSync(join(dirReal, entry.name));
        const fileStat = await stat(entryFile);
        candidates.push({
          componentName,
          relativePath,
          sourceKind: "file",
          sourcePath: entryFile,
          directory: dirReal,
          componentDirReal: undefined,
          entryFile,
        });
        continue;
      }

      if (entry.isDirectory()) {
        const segName = entry.name;
        const nextSegments = [...prefixSegments, segName];
        const candidateId = nextSegments.join("/");
        const relativePath = `components/${candidateId}`;
        if (seenLocal.has(segName)) {
          diagnostics.push({ component: candidateId, path: relativePath, message: `Duplicate component ${candidateId}.` });
          continue;
        }
        seenLocal.add(segName);
        const childReal = realpathSync(join(dirReal, segName));
        const codeEntry = entryBasenames
          .map(name => resolveInsideDirectory(childReal, name))
          .find((found): found is string => found !== undefined);
        if (codeEntry !== undefined) {
          if (!isValidComponentId(candidateId)) {
            diagnostics.push({ component: candidateId, path: relativePath, message: `Invalid component directory ${relativePath}.` });
            continue;
          }
          const browserEntry = browserEntryBasenames
            .map(name => resolveInsideDirectory(childReal, name))
            .find((found): found is string => found !== undefined);
          const dirStat = await stat(childReal);
          candidates.push({
            componentName: candidateId,
            relativePath,
            sourceKind: "directory",
            sourcePath: childReal,
            directory: childReal,
            componentDirReal: childReal,
            entryFile: codeEntry,
            ...(browserEntry === undefined ? {} : { browserEntryFile: browserEntry }),
          });
          continue;
        }

        // Guard against malformed component bundles missing index.{ts,tsx,js,mjs}.
        const offeringsStat = await stat(join(childReal, "offerings")).catch(() => undefined);
        const hasBrowserEntry = browserEntryBasenames.some(name => resolveInsideDirectory(childReal, name) !== undefined);
        if (offeringsStat?.isDirectory() === true || hasBrowserEntry) {
          diagnostics.push({
            component: candidateId,
            path: relativePath,
            message: `Component directory ${relativePath} requires index.{ts,tsx,js,mjs}.`,
          });
          continue;
        }

        // Organization folder: recurse into subdirectories.
        if (!isValidComponentSegment(segName)) {
          diagnostics.push({
            component: candidateId,
            path: relativePath,
            message: `Invalid component folder ${relativePath}.`,
          });
          continue;
        }
        if (nextSegments.length >= maxComponentIdDepth) {
          diagnostics.push({
            component: candidateId,
            path: relativePath,
            message: `Component folder nesting exceeds maximum depth (${maxComponentIdDepth}): ${relativePath}.`,
          });
          continue;
        }
        await walk(childReal, nextSegments);
      }
    }
  };

  await walk(componentsRootReal, []);
  return candidates;
}

async function scanAndLoadComponents(options: {
  readonly root: string;
  readonly manifest: ProjectManifest;
  readonly bridge: Readonly<Record<string, string>>;
}): Promise<{
  readonly environment: ProjectComponentEnvironment;
  readonly diagnostics: readonly ProjectComponentDiagnostic[];
  readonly records: readonly ProjectComponentRecord[];
  readonly componentDirectories: Map<string, string>;
  readonly clientBundles: Map<string, string>;
}> {
  const diagnostics: ProjectComponentDiagnostic[] = [];
  const activeCacheKeys = new Set<string>();
  const bridgeFingerprint = computeBridgeFingerprint(options.bridge);
  const rootPrefix = `${options.root}\0`;

  const loadCachedOrCompile = async (input: {
    readonly componentName: string;
    readonly sourcePath: string;
    readonly isSingleFile: boolean;
    readonly entryFile: string;
    readonly browserEntryFile?: string;
  }): Promise<{ readonly module: HypitComponentModule; readonly clientBundlePath?: string }> => {
    const key = `${rootPrefix}${input.componentName}\0${bridgeFingerprint}`;
    activeCacheKeys.add(key);
    const signature = await computeCodeSourceSignature(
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
        const fromDisk = await tryLoadDiskCompiledComponent({
          root: options.root,
          componentName: input.componentName,
          signature,
          bridgeFingerprint,
          expectsClientBundle: input.browserEntryFile !== undefined,
        });
        const entry = fromDisk ?? await compileCodeComponent({
          root: options.root,
          componentName: input.componentName,
          signature,
          bridgeFingerprint,
          entryFile: input.entryFile,
          ...(input.browserEntryFile === undefined ? {} : { browserEntryFile: input.browserEntryFile }),
          bridge: options.bridge,
        });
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
  const candidates = await discoverProjectComponents(componentsRoot, diagnostics);

  type CandidateResult =
    | {
        readonly ok: true;
        readonly module: HypitComponentModule;
        readonly record: ProjectComponentRecord;
        readonly directory: string;
        readonly clientBundlePath?: string;
        readonly diagnostics: readonly ProjectComponentDiagnostic[];
      }
    | {
        readonly ok: false;
        readonly diagnostic: ProjectComponentDiagnostic;
      };

  const compiled = await runWithConcurrency<DiscoveredProjectComponent, CandidateResult>(
    candidates,
    COMPILE_CONCURRENCY,
    async (candidate) => {
      try {
        const { module: baseMod, clientBundlePath } = await loadCachedOrCompile({
          componentName: candidate.componentName,
          sourcePath: candidate.sourcePath,
          isSingleFile: candidate.sourceKind === "file",
          entryFile: candidate.entryFile,
          ...(candidate.browserEntryFile === undefined ? {} : { browserEntryFile: candidate.browserEntryFile }),
        });
        const offeringDiags: ProjectComponentDiagnostic[] = [];
        const offerings = await scanComponentOfferings({
          componentName: candidate.componentName,
          componentDirReal: candidate.componentDirReal,
          module: baseMod,
          diagnostics: offeringDiags,
        });
        const module: HypitComponentModule = defineHypitComponent({
          ...baseMod,
          offerings,
        });
        return {
          ok: true,
          module,
          record: {
            component: candidate.componentName,
            path: candidate.relativePath,
            directory: candidate.directory,
            sourceKind: candidate.sourceKind,
            ...(clientBundlePath === undefined ? {} : { clientBundlePath }),
          },
          directory: candidate.directory,
          ...(clientBundlePath === undefined ? {} : { clientBundlePath }),
          diagnostics: offeringDiags,
        };
      } catch (error) {
        return {
          ok: false,
          diagnostic: {
            component: candidate.componentName,
            path: candidate.relativePath,
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },
  );

  const loadedModules: HypitComponentModule[] = [];
  const records: ProjectComponentRecord[] = [];
  const componentDirectories = new Map<string, string>();
  const clientBundles = new Map<string, string>();

  for (const res of compiled) {
    if (!res.ok) {
      diagnostics.push(res.diagnostic);
      continue;
    }
    diagnostics.push(...res.diagnostics);
    loadedModules.push(res.module);
    records.push(res.record);
    componentDirectories.set(res.record.component, res.directory);
    if (res.clientBundlePath !== undefined) clientBundles.set(res.record.component, res.clientBundlePath);
  }

  for (const key of [...processCompiledComponentCache.keys()]) {
    if (key.startsWith(rootPrefix) && !activeCacheKeys.has(key)) {
      processCompiledComponentCache.delete(key);
    }
  }
  const environment = createProjectComponentEnvironment(options.manifest, loadedModules);
  return { environment, diagnostics, records, componentDirectories, clientBundles };
}

class NodeProjectComponentServiceImpl implements ProjectComponentService {
  readonly #root: string;
  #manifest: ProjectManifest;
  readonly #bridge: Readonly<Record<string, string>>;
  #environment: ProjectComponentEnvironment;
  #generation = 0;
  #diagnostics: readonly ProjectComponentDiagnostic[] = [];
  #records: readonly ProjectComponentRecord[] = [];
  #componentDirectories = new Map<string, string>();
  #clientBundles = new Map<string, string>();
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
    initialEnvironment: ProjectComponentEnvironment;
    initialDiagnostics: readonly ProjectComponentDiagnostic[];
    initialRecords: readonly ProjectComponentRecord[];
    initialComponentDirectories: Map<string, string>;
    initialClientBundles: Map<string, string>;
    watchEnabled: boolean;
  }) {
    this.#root = options.root;
    this.#manifest = options.manifest;
    this.#bridge = options.bridge;
    this.#environment = options.initialEnvironment;
    this.#diagnostics = options.initialDiagnostics;
    this.#records = options.initialRecords;
    this.#componentDirectories = options.initialComponentDirectories;
    this.#clientBundles = options.initialClientBundles;
    this.#watchEnabled = options.watchEnabled;
    if (this.#watchEnabled) this.#startWatchers();
  }

  get environment(): ProjectComponentEnvironment {
    return this.#environment;
  }

  get generation(): number {
    return this.#generation;
  }

  diagnostics(): readonly ProjectComponentDiagnostic[] {
    return structuredClone(this.#diagnostics);
  }

  components(): readonly ProjectComponentRecord[] {
    return structuredClone(this.#records);
  }

  componentDirectory(component: string): string | undefined {
    return this.#componentDirectories.get(component);
  }

  clientBundle(component: string): string | undefined {
    return this.#clientBundles.get(component);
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
          });
          if (this.#closed) return;
          this.#generation = nextGeneration;
          this.#environment = scanned.environment;
          this.#diagnostics = scanned.diagnostics;
          this.#records = scanned.records;
          this.#componentDirectories = scanned.componentDirectories;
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
  });
  return new NodeProjectComponentServiceImpl({
    root,
    manifest: structuredClone(options.manifest),
    bridge,
    initialEnvironment: initial.environment,
    initialDiagnostics: initial.diagnostics,
    initialRecords: initial.records,
    initialComponentDirectories: initial.componentDirectories,
    initialClientBundles: initial.clientBundles,
    watchEnabled: options.watch !== false,
  });
}
