import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { createProjectManifest, type HypitPackageModule, type ProjectManifest } from "@hypit/project";
import {
  readNodeProjectManifest,
  writeNodeProjectManifest,
  type BundledNodeHypitPackage,
  type NodeProjectPackageLocator,
} from "@hypit/project/node";
import type {
  GlobalLibraryCatalogAssetEntry,
  GlobalLibraryCatalogComponentEntry,
  GlobalLibraryCatalogIndex,
  GlobalLibraryCatalogTemplateEntry,
  GlobalLibraryProjection,
} from "../types.js";

export const defaultGlobalLibraryCatalogUrl = "https://storage.googleapis.com/hypit-library-public-hk/catalog/index.json";

export type OpenNodeGlobalLibraryOptions = {
  readonly dataRoot: string;
  readonly bundledPackages?: readonly BundledNodeHypitPackage[];
  /** Optional dynamic catalog URL resolver (e.g. `settings.registryUrl` or `HYPIT_LIBRARY_CATALOG_URL`). */
  readonly catalogUrl?: () => string | undefined;
};

export type EnsureLibraryComponentInput = {
  readonly package: string;
  readonly version?: string;
  readonly offering?: string;
  readonly projectRoot?: string;
};

export type EnsureLibraryComponentResult = {
  readonly package: string;
  readonly version: string;
  readonly directory: string;
  readonly bundled: boolean;
  readonly downloaded: boolean;
  readonly manifest?: ProjectManifest;
};

export type EnsureLibraryAssetResult = {
  readonly id: string;
  readonly filename: string;
  readonly cachePath: string;
  readonly mediaType: string;
  readonly downloaded: boolean;
};

export type EjectComponentResult = {
  readonly id: string;
  readonly package: string;
  readonly directory: string;
};

export interface NodeGlobalLibrary {
  readonly root: string;
  readonly componentsDir: string;
  readonly assetsDir: string;
  observe(options?: { readonly refresh?: boolean }): Promise<GlobalLibraryProjection>;
  packageLocator(): NodeProjectPackageLocator;
  ensureComponentPackage(input: EnsureLibraryComponentInput): Promise<EnsureLibraryComponentResult>;
  ensureAsset(id: string): Promise<EnsureLibraryAssetResult>;
  findTemplate(id: string): Promise<GlobalLibraryCatalogTemplateEntry | undefined>;
  ejectComponentToProject(input: {
    readonly projectRoot: string;
    readonly package: string;
    readonly slug?: string;
  }): Promise<EjectComponentResult>;
}

function encodePackageDir(packageName: string, version: string): string {
  const safePkg = packageName.replaceAll("/", "__");
  const safeVer = version.replaceAll(/[^A-Za-z0-9._+-]/gu, "_");
  return `${safePkg}@${safeVer}`;
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function fetchBytes(urlString: string, timeoutMs = 30_000): Promise<Buffer> {
  if (urlString.startsWith("file://")) {
    return await readFile(fileURLToPath(urlString));
  }
  if (!urlString.startsWith("http://") && !urlString.startsWith("https://")) {
    // Allow local absolute paths for dev/offline registries.
    if (isAbsolute(urlString)) return await readFile(urlString);
    throw new Error(`Unsupported Global Library URL scheme: ${urlString}`);
  }
  const response = await fetch(urlString, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    throw new Error(`Global Library request failed (${response.status} ${response.statusText}) for ${urlString}.`);
  }
  return Buffer.from(await response.arrayBuffer());
}

/**
 * Pure-Node safe POSIX ustar `.tar.gz` / `.tgz` extractor (zero shell dependency, strict path-traversal defense).
 */
export async function extractTarGzSafely(archiveBytes: Buffer, targetDir: string): Promise<void> {
  const tar = gunzipSync(archiveBytes);
  const resolvedTarget = resolve(targetDir);
  await mkdir(resolvedTarget, { recursive: true });
  let offset = 0;
  let paxPath: string | undefined;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every(byte => byte === 0)) break;

    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/u, "");
    const rawPrefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/u, "");
    const sizeText = header.subarray(124, 136).toString("utf8").replace(/\0.*$/u, "").trim();
    const size = sizeText.length === 0 ? 0 : Number.parseInt(sizeText, 8);
    const typeFlag = String.fromCharCode(header[156] ?? 48);
    const paddedSize = Math.ceil(size / 512) * 512;
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > tar.length) {
      throw new Error("Global Library archive is truncated or corrupt.");
    }
    const content = tar.subarray(offset, offset + size);
    offset += paddedSize;

    // PAX extended header (`x`) may supply long `path=...`
    if (typeFlag === "x") {
      const text = content.toString("utf8");
      const match = /\d+ path=([^\n]+)\n/u.exec(text);
      if (match?.[1] !== undefined) paxPath = match[1];
      continue;
    }
    if (typeFlag === "g" || typeFlag === "L") {
      if (typeFlag === "L") paxPath = content.toString("utf8").replace(/\0.*$/u, "");
      continue;
    }

    let entryName = paxPath ?? (rawPrefix.length > 0 ? `${rawPrefix}/${rawName}` : rawName);
    paxPath = undefined;
    entryName = entryName.replace(/^\.\/+/u, "");
    // npm tarballs commonly wrap files under `package/`
    if (entryName.startsWith("package/")) entryName = entryName.slice("package/".length);
    if (entryName.length === 0 || entryName === ".") continue;

    // Reject symlinks/hardlinks and path traversal
    if (typeFlag === "1" || typeFlag === "2") {
      throw new Error(`Global Library archive contains disallowed link entry ${entryName}.`);
    }
    const normalized = normalize(entryName);
    if (isAbsolute(normalized) || normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
      throw new Error(`Global Library archive entry escapes destination: ${entryName}.`);
    }
    const destination = resolve(resolvedTarget, normalized);
    const rel = relative(resolvedTarget, destination);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) continue;

    if (typeFlag === "5" || entryName.endsWith("/")) {
      await mkdir(destination, { recursive: true });
    } else if (typeFlag === "0" || typeFlag === "\0") {
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, content);
    }
  }
}

function resolvePackageEntry(packageDir: string): string | undefined {
  const pkgJsonPath = join(packageDir, "package.json");
  if (existsSync(pkgJsonPath)) {
    try {
      const raw = JSON.parse(readFileSyncSafe(pkgJsonPath)) as {
        exports?: Record<string, string | { default?: string; import?: string; "hypit-source"?: string }>;
        main?: string;
      };
      const hypitExport = raw.exports?.["./hypit"];
      const candidates = typeof hypitExport === "string"
        ? [hypitExport]
        : [hypitExport?.default, hypitExport?.import, hypitExport?.["hypit-source"]];
      for (const candidate of candidates) {
        if (typeof candidate === "string") {
          const resolved = resolve(packageDir, candidate);
          if (existsSync(resolved)) return resolved;
        }
      }
    } catch {
      // Fall through to conventional filenames.
    }
  }
  for (const rel of ["dist/hypit.js", "src/hypit.ts", "src/hypit.tsx", "hypit.ts", "hypit.tsx", "hypit.js", "hypit.mjs", "index.ts", "index.tsx", "index.mjs", "index.js"]) {
    const candidate = resolve(packageDir, rel);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function readFileSyncSafe(filePath: string): string {
  // Synchronous read is only used inside packageLocator() which is synchronous.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return requireFsSync().readFileSync(filePath, "utf8");
}

let cachedFs: typeof import("node:fs") | undefined;
function requireFsSync(): typeof import("node:fs") {
  if (cachedFs !== undefined) return cachedFs;
  throw new Error("fs sync helper was not initialized.");
}

import * as nodeFs from "node:fs";
cachedFs = nodeFs;

function catalogCategoryForOffering(
  mod: HypitPackageModule,
  offering: HypitPackageModule["catalog"][number],
): {
  readonly kind: GlobalLibraryCatalogComponentEntry["kind"];
  readonly category: string;
  readonly role?: string;
  readonly medium?: "picture" | "audio";
} {
  const val = (offering.value ?? {}) as Record<string, unknown>;
  if (offering.kind === "hypit.nle-component") {
    const compSym = val.component as { readonly symbol?: string } | undefined;
    const defContrib = mod.contributions.find(c => c.kind === "hypit.nle-component-definition")?.value as {
      readonly components?: readonly { readonly component: { readonly symbol: string }; readonly role: string }[];
    } | undefined;
    const role = defContrib?.components?.find(c => c.component.symbol === compSym?.symbol)?.role ?? "component";
    return { kind: "component", category: role, role };
  }
  if (offering.kind === "hypit.nle-adjust") {
    const role = typeof val.role === "string" ? val.role : "filter";
    return { kind: "adjust", category: role, role };
  }
  if (offering.kind === "hypit.nle-process") {
    const category = typeof val.category === "string" ? val.category : "style";
    const medium = val.medium === "audio" ? "audio" : "picture";
    return { kind: "process", category, medium };
  }
  return { kind: "transition", category: "transition" };
}

function deriveBundledCatalogEntries(
  bundled: readonly BundledNodeHypitPackage[],
): readonly GlobalLibraryCatalogComponentEntry[] {
  const entries: GlobalLibraryCatalogComponentEntry[] = [];
  for (const item of bundled) {
    let version = "0.1.0";
    const pkgJson = join(item.directory, "package.json");
    if (existsSync(pkgJson)) {
      try {
        const parsed = JSON.parse(nodeFs.readFileSync(pkgJson, "utf8")) as { version?: string };
        if (typeof parsed.version === "string" && parsed.version.trim().length > 0) version = parsed.version.trim();
      } catch { /* fallback 0.1.0 */ }
    }
    for (const offering of item.module.catalog) {
      const meta = catalogCategoryForOffering(item.module, offering);
      entries.push({
        id: offering.id,
        package: item.module.package,
        version,
        title: offering.title,
        kind: meta.kind,
        category: meta.category,
        ...(meta.role === undefined ? {} : { role: meta.role }),
        ...(meta.medium === undefined ? {} : { medium: meta.medium }),
        ...(offering.subcategory === undefined ? {} : { subcategory: offering.subcategory }),
        bundled: true,
      });
    }
  }
  return entries;
}

function parseCatalogIndex(raw: unknown): GlobalLibraryCatalogIndex {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Global Library catalog index must be a JSON object.");
  }
  const obj = raw as Partial<GlobalLibraryCatalogIndex>;
  if (obj.format !== "hypit.global-library.v1") {
    throw new Error("Global Library catalog index requires format hypit.global-library.v1.");
  }
  return {
    format: "hypit.global-library.v1",
    ...(typeof obj.updatedAt === "string" ? { updatedAt: obj.updatedAt } : {}),
    components: Array.isArray(obj.components) ? obj.components : [],
    assets: Array.isArray(obj.assets) ? obj.assets : [],
    templates: Array.isArray(obj.templates) ? obj.templates : [],
  };
}

function slugifyComponentId(packageName: string, requested?: string): string {
  const base = (requested ?? packageName.replace(/^@[^/]+\//u, "").replace(/^local\//u, ""))
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "")
    .slice(0, 48);
  return base.length > 0 && /^[a-z0-9]/u.test(base) ? base : "custom-component";
}

function inferAssetMediaType(filename: string, explicit?: string): string {
  if (explicit !== undefined && explicit.length > 0) return explicit;
  const lower = filename.toLowerCase();
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  if (lower.endsWith(".wav")) return "audio/wav";
  if (lower.endsWith(".m4a")) return "audio/mp4";
  if (lower.endsWith(".ogg")) return "audio/ogg";
  if (lower.endsWith(".flac")) return "audio/flac";
  if (lower.endsWith(".mp4")) return "video/mp4";
  if (lower.endsWith(".webm")) return "video/webm";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".cube")) return "text/plain";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".ttf")) return "font/ttf";
  if (lower.endsWith(".otf")) return "font/otf";
  if (lower.endsWith(".woff2")) return "font/woff2";
  if (lower.endsWith(".glb")) return "model/gltf-binary";
  return "application/octet-stream";
}

export function openNodeGlobalLibrary(options: OpenNodeGlobalLibraryOptions): NodeGlobalLibrary {
  const libraryRoot = resolve(options.dataRoot, "library");
  const componentsDir = join(libraryRoot, "components");
  const assetsDir = join(libraryRoot, "assets");
  const catalogCachePath = join(libraryRoot, "catalog-cache", "index.json");
  const bundled = options.bundledPackages ?? [];
  const bundledByPackage = new Map(bundled.map(entry => [entry.module.package, entry]));
  const bundledEntries = deriveBundledCatalogEntries(bundled);
  let memoryIndex: { readonly index: GlobalLibraryCatalogIndex; readonly source: "cache" | "remote" } | undefined;

  async function loadRemoteOrCachedIndex(refresh = false): Promise<{
    readonly index: GlobalLibraryCatalogIndex | undefined;
    readonly source: "bundled" | "cache" | "remote";
  }> {
    if (!refresh && memoryIndex !== undefined) {
      return { index: memoryIndex.index, source: memoryIndex.source };
    }
    const configuredUrl = options.catalogUrl?.()?.trim()
      || process.env.HYPIT_LIBRARY_CATALOG_URL?.trim()
      || defaultGlobalLibraryCatalogUrl;
    if (configuredUrl) {
      try {
        const indexUrl = configuredUrl.endsWith(".json")
          ? configuredUrl
          : `${configuredUrl.replace(/\/+$/u, "")}/catalog/index.json`;
        const bytes = await fetchBytes(indexUrl, 10_000);
        const parsed = parseCatalogIndex(JSON.parse(bytes.toString("utf8")));
        await mkdir(dirname(catalogCachePath), { recursive: true });
        await writeFile(catalogCachePath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
        memoryIndex = { index: parsed, source: "remote" };
        return { index: parsed, source: "remote" };
      } catch {
        // Offline-safe: fall back to cached catalog index if remote fetch fails.
      }
    }
    if (existsSync(catalogCachePath)) {
      try {
        const raw = JSON.parse(await readFile(catalogCachePath, "utf8")) as unknown;
        const parsed = parseCatalogIndex(raw);
        memoryIndex = { index: parsed, source: "cache" };
        return { index: parsed, source: "cache" };
      } catch {
        // Corrupt cache falls back to bundled stdlib only.
      }
    }
    return { index: undefined, source: "bundled" };
  }

  function isComponentResident(packageName: string, version: string): boolean {
    if (bundledByPackage.has(packageName)) return true;
    const dir = join(componentsDir, encodePackageDir(packageName, version));
    return existsSync(dir) && resolvePackageEntry(dir) !== undefined;
  }

  function assetCacheFile(entry: GlobalLibraryCatalogAssetEntry): string {
    const safeId = entry.id.replaceAll(/[^A-Za-z0-9._-]/gu, "_");
    const safeFile = entry.filename.replaceAll(/[/\\]/gu, "_");
    return join(assetsDir, safeId, safeFile);
  }

  const library: NodeGlobalLibrary = {
    root: libraryRoot,
    componentsDir,
    assetsDir,

    async observe(observeOptions) {
      const { index, source } = await loadRemoteOrCachedIndex(observeOptions?.refresh === true);
      const mergedComponents = new Map<string, GlobalLibraryCatalogComponentEntry>();
      for (const entry of bundledEntries) {
        mergedComponents.set(`${entry.package}#${entry.id}`, entry);
      }
      for (const entry of index?.components ?? []) {
        const key = `${entry.package}#${entry.id}`;
        if (!mergedComponents.has(key)) mergedComponents.set(key, entry);
      }
      const projectedComponents = [...mergedComponents.values()].map(entry => ({
        ...entry,
        resident: isComponentResident(entry.package, entry.version),
      }));
      const projectedAssets = (index?.assets ?? []).map(entry => {
        const cachePath = assetCacheFile(entry);
        const resident = existsSync(cachePath);
        return {
          ...entry,
          resident,
          ...(resident ? { localPath: cachePath } : {}),
        };
      });
      return {
        source,
        ...(index?.updatedAt === undefined ? {} : { updatedAt: index.updatedAt }),
        components: projectedComponents,
        assets: projectedAssets,
        templates: index?.templates ?? [],
      };
    },

    packageLocator(): NodeProjectPackageLocator {
      return (selection) => {
        if (selection.version !== undefined) {
          const exactDir = join(componentsDir, encodePackageDir(selection.name, selection.version));
          if (existsSync(exactDir)) {
            const entryPath = resolvePackageEntry(exactDir);
            if (entryPath !== undefined) return { directory: realpathSync(exactDir), entryPath: realpathSync(entryPath) };
          }
        }
        // Fallback: if unversioned selection matches any resident version of the package in library/components/
        if (!existsSync(componentsDir)) return undefined;
        const prefix = `${selection.name.replaceAll("/", "__")}@`;
        try {
          const dirs = nodeFs.readdirSync(componentsDir)
            .filter(name => name.startsWith(prefix))
            .sort()
            .reverse();
          for (const candidate of dirs) {
            const dir = join(componentsDir, candidate);
            const entryPath = resolvePackageEntry(dir);
            if (entryPath !== undefined) return { directory: realpathSync(dir), entryPath: realpathSync(entryPath) };
          }
        } catch {
          return undefined;
        }
        return undefined;
      };
    },

    async ensureComponentPackage(input) {
      const bundledPkg = bundledByPackage.get(input.package);
      if (bundledPkg !== undefined) {
        const entry = bundledEntries.find(item => item.package === input.package);
        return {
          package: input.package,
          version: entry?.version ?? "0.1.0",
          directory: realpathSync(bundledPkg.directory),
          bundled: true,
          downloaded: false,
        };
      }

      const findComponentMatch = (proj: GlobalLibraryProjection) => proj.components.find(entry =>
        entry.package === input.package
        && (input.version === undefined || entry.version === input.version)
        && (input.offering === undefined || entry.id === input.offering),
      ) ?? proj.components.find(entry =>
        entry.package === input.package && (input.version === undefined || entry.version === input.version),
      );
      let projection = await this.observe();
      let matched = findComponentMatch(projection);
      if (matched === undefined) {
        projection = await this.observe({ refresh: true });
        matched = findComponentMatch(projection);
      }
      const version = input.version ?? matched?.version;
      if (version === undefined) {
        throw new Error(`Global Library package ${input.package} was not found in the catalog.`);
      }

      const targetDir = join(componentsDir, encodePackageDir(input.package, version));
      let downloaded = false;
      if (!existsSync(targetDir) || resolvePackageEntry(targetDir) === undefined) {
        if (matched?.tarballUrl === undefined) {
          throw new Error(`Global Library package ${input.package}@${version} has no downloadable archive URL.`);
        }
        const archiveBytes = await fetchBytes(matched.tarballUrl);
        if (matched.sha256 !== undefined) {
          const actual = sha256Hex(archiveBytes);
          if (actual.toLowerCase() !== matched.sha256.toLowerCase()) {
            throw new Error(`Integrity mismatch for ${input.package}@${version}: expected ${matched.sha256}, got ${actual}.`);
          }
        }
        await mkdir(componentsDir, { recursive: true });
        const stagingDir = join(componentsDir, `.tmp-${randomUUID()}`);
        try {
          await extractTarGzSafely(archiveBytes, stagingDir);
          if (resolvePackageEntry(stagingDir) === undefined) {
            throw new Error(`Downloaded package ${input.package}@${version} does not expose a ./hypit entry.`);
          }
          await rm(targetDir, { recursive: true, force: true });
          await rename(stagingDir, targetDir);
          downloaded = true;
        } catch (error) {
          await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
          throw error;
        }
      }

      let updatedManifest: ProjectManifest | undefined;
      if (input.projectRoot !== undefined) {
        const current = await readNodeProjectManifest(input.projectRoot);
        const allOfferingsForPackage = projection.components
          .filter(entry => entry.package === input.package && entry.version === version)
          .map(entry => entry.id);
        const requestedCatalog = input.offering !== undefined
          ? [input.offering, ...allOfferingsForPackage]
          : allOfferingsForPackage;
        const existingIndex = current.packages.findIndex(pkg => pkg.name === input.package);
        const nextPackages = [...current.packages];
        if (existingIndex >= 0) {
          const prev = nextPackages[existingIndex]!;
          const mergedCatalog = [...new Set([...prev.catalog, ...requestedCatalog])];
          nextPackages[existingIndex] = {
            name: prev.name,
            version,
            catalog: mergedCatalog,
          };
        } else {
          nextPackages.push({
            name: input.package,
            version,
            catalog: [...new Set(requestedCatalog)],
          });
        }
        updatedManifest = createProjectManifest({
          name: current.name,
          ...(current.standardLibrary === undefined ? {} : { standardLibrary: current.standardLibrary }),
          packages: nextPackages,
        });
        await writeNodeProjectManifest(input.projectRoot, updatedManifest);
      }

      return {
        package: input.package,
        version,
        directory: realpathSync(targetDir),
        bundled: false,
        downloaded,
        ...(updatedManifest === undefined ? {} : { manifest: updatedManifest }),
      };
    },

    async ensureAsset(id) {
      let projection = await this.observe();
      let entry = projection.assets.find(item => item.id === id);
      if (entry === undefined) {
        projection = await this.observe({ refresh: true });
        entry = projection.assets.find(item => item.id === id);
      }
      if (entry === undefined) throw new Error(`Global Library asset ${id} was not found in the catalog.`);
      const cachePath = assetCacheFile(entry);
      let downloaded = false;
      if (!existsSync(cachePath)) {
        const bytes = await fetchBytes(entry.downloadUrl);
        if (entry.sha256 !== undefined) {
          const actual = sha256Hex(bytes);
          if (actual.toLowerCase() !== entry.sha256.toLowerCase()) {
            throw new Error(`Integrity mismatch for Global Library asset ${id}.`);
          }
        }
        await mkdir(dirname(cachePath), { recursive: true });
        const tmpPath = `${cachePath}.${randomUUID()}.tmp`;
        try {
          await writeFile(tmpPath, bytes);
          await rename(tmpPath, cachePath);
          downloaded = true;
        } catch (error) {
          await rm(tmpPath, { force: true }).catch(() => undefined);
          throw error;
        }
      }
      return {
        id: entry.id,
        filename: entry.filename,
        cachePath: realpathSync(cachePath),
        mediaType: inferAssetMediaType(entry.filename, entry.mediaType),
        downloaded,
      };
    },

    async findTemplate(id) {
      let projection = await this.observe();
      let found = projection.templates.find(entry => entry.id === id);
      if (found === undefined) {
        projection = await this.observe({ refresh: true });
        found = projection.templates.find(entry => entry.id === id);
      }
      return found;
    },

    async ejectComponentToProject({ projectRoot, package: packageName, slug }) {
      const resolvedRoot = realpathSync(resolve(projectRoot));
      let sourceDir: string | undefined;
      const bundledPkg = bundledByPackage.get(packageName);
      if (bundledPkg !== undefined) {
        sourceDir = realpathSync(bundledPkg.directory);
      } else {
        const manifest = await readNodeProjectManifest(resolvedRoot);
        const selection = manifest.packages.find(pkg => pkg.name === packageName);
        sourceDir = selection !== undefined ? this.packageLocator()(selection)?.directory : undefined;
        if (sourceDir === undefined) {
          const nmDir = join(resolvedRoot, "node_modules", packageName);
          if (existsSync(nmDir)) sourceDir = realpathSync(nmDir);
        }
        if (sourceDir === undefined) {
          // Demand-page first if it's in the global catalog but not yet resident!
          const ensured = await this.ensureComponentPackage({ package: packageName });
          sourceDir = ensured.directory;
        }
      }

      const componentsRoot = join(resolvedRoot, "components");
      await mkdir(componentsRoot, { recursive: true });
      const baseSlug = slugifyComponentId(packageName, slug);
      let finalSlug = baseSlug;
      for (let suffix = 2; existsSync(join(componentsRoot, finalSlug)); suffix += 1) {
        finalSlug = `${baseSlug}-${suffix}`;
      }
      const targetDir = join(componentsRoot, finalSlug);
      const localPackageName = `local/${finalSlug}`;
      await mkdir(targetDir, { recursive: true });

      // Copy source tree (prefer `src/` if present, otherwise copy package runtime files excluding node_modules/.git)
      const srcDir = join(sourceDir, "src");
      const hasSrc = existsSync(srcDir) && (await stat(srcDir)).isDirectory();
      if (hasSrc) {
        await cp(srcDir, targetDir, { recursive: true });
        // Also copy any top-level preview/assets folders (e.g. previews/, assets/, poster.png)
        for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
          if (["src", "dist", "node_modules", ".git", "package.json", "tsconfig.json", "tsconfig.build.json"].includes(entry.name)) {
            continue;
          }
          if (entry.name.endsWith(".md") || entry.name === "LICENSE") continue;
          await cp(join(sourceDir, entry.name), join(targetDir, entry.name), { recursive: true });
        }
      } else {
        for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
          if (["node_modules", ".git", "package.json"].includes(entry.name)) continue;
          await cp(join(sourceDir, entry.name), join(targetDir, entry.name), { recursive: true });
        }
      }

      // Rewrite owner package string literals inside copied text source files to `local/<finalSlug>`
      const rewriteOwner = async (dir: string) => {
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            await rewriteOwner(full);
          } else if (/\.(?:ts|tsx|js|mjs)$/u.test(entry.name)) {
            const text = await readFile(full, "utf8");
            if (text.includes(packageName)) {
              const replaced = text
                .replaceAll(`"${packageName}"`, `"${localPackageName}"`)
                .replaceAll(`'${packageName}'`, `'${localPackageName}'`);
              if (replaced !== text) await writeFile(full, replaced, "utf8");
            }
          }
        }
      };
      await rewriteOwner(targetDir);

      // Ensure an `index.{ts,js}` entry exists for ProjectComponentService auto-discovery
      const hasIndex = ["index.tsx", "index.ts", "index.mjs", "index.js"].some(name => existsSync(join(targetDir, name)));
      if (!hasIndex) {
        const hypitEntry = ["hypit.ts", "hypit.tsx", "hypit.js", "hypit.mjs", "dist/hypit.js"]
          .find(rel => existsSync(join(targetDir, rel)));
        if (hypitEntry !== undefined) {
          const importTarget = hypitEntry.endsWith(".ts") || hypitEntry.endsWith(".tsx")
            ? `./${hypitEntry.replace(/\.tsx?$/u, ".js")}`
            : `./${hypitEntry}`;
          await writeFile(
            join(targetDir, hypitEntry.endsWith(".ts") || hypitEntry.endsWith(".tsx") ? "index.ts" : "index.mjs"),
            `export { hypitPackage } from "${importTarget}";\n`,
            "utf8",
          );
        }
      }

      return {
        id: finalSlug,
        package: localPackageName,
        directory: realpathSync(targetDir),
      };
    },
  };

  return library;
}
