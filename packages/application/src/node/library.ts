import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { createProjectManifest, type ProjectManifest } from "@hypit/project";
import {
  readNodeProjectManifest,
  writeNodeProjectManifest,
  type BundledNodeHypitPackage,
  type NodeProjectPackageLocator,
} from "@hypit/project/node";
import type {
  GlobalLibraryAssetEntry,
  GlobalLibraryCatalogIndex,
  GlobalLibraryPackageEntry,
  GlobalLibraryProjectedCard,
  GlobalLibraryProjectedPackage,
  GlobalLibraryProjection,
  GlobalLibrarySubcategoryEntry,
  GlobalLibraryTemplateEntry,
} from "../types.js";
import { defaultGlobalLibraryCatalogSnapshot } from "./default-catalog.js";

export const defaultGlobalLibraryCatalogUrl = "https://storage.googleapis.com/hypit-library-public-hk/catalog/index.json";

export type OpenNodeGlobalLibraryOptions = {
  readonly dataRoot: string;
  readonly bundledPackages?: readonly BundledNodeHypitPackage[];
  /** Optional dynamic catalog URL resolver (e.g. `settings.registryUrl` or `HYPIT_LIBRARY_CATALOG_URL`). */
  readonly catalogUrl?: () => string | undefined;
  /** Optional override for the app-shipped offline fallback catalog snapshot. */
  readonly defaultSnapshot?: GlobalLibraryCatalogIndex;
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
  findTemplate(id: string): Promise<GlobalLibraryTemplateEntry | undefined>;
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
    if (isAbsolute(urlString)) return await readFile(urlString);
    throw new Error(`Unsupported Global Library URL scheme: ${urlString}`);
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch(urlString, { signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) {
        throw new Error(`Global Library request failed (${response.status} ${response.statusText}) for ${urlString}.`);
      }
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt === 0) await new Promise(resolveDelay => setTimeout(resolveDelay, 250));
    }
  }
  throw lastError;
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
    if (entryName.startsWith("package/")) entryName = entryName.slice("package/".length);
    if (entryName.length === 0 || entryName === ".") continue;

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
      const raw = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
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
  for (const rel of [
    "dist/hypit.js", "src/hypit.ts", "src/hypit.tsx", "hypit.ts", "hypit.tsx",
    "hypit.js", "hypit.mjs", "index.ts", "index.tsx", "index.mjs", "index.js",
  ]) {
    const candidate = resolve(packageDir, rel);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function readBundledPackageVersion(directory: string): string {
  const pkgJson = join(directory, "package.json");
  if (existsSync(pkgJson)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgJson, "utf8")) as { version?: string };
      if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
        return parsed.version.trim();
      }
    } catch {
      // Fall back to default version.
    }
  }
  return "0.1.0";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseCatalogIndex(raw: unknown): GlobalLibraryCatalogIndex {
  if (!isPlainObject(raw)) {
    throw new Error("Global Library catalog index must be a JSON object.");
  }
  if (raw.format !== "hypit.global-library.v1") {
    throw new Error("Global Library catalog index requires format hypit.global-library.v1.");
  }
  if (!isPlainObject(raw.packages)) {
    throw new Error("Global Library catalog index requires a packages object.");
  }
  if (!Array.isArray(raw.cards)) {
    throw new Error("Global Library catalog index requires a cards array.");
  }
  const packages: Record<string, GlobalLibraryPackageEntry> = {};
  for (const [name, entry] of Object.entries(raw.packages)) {
    if (!isPlainObject(entry) || typeof entry.version !== "string" || entry.version.trim().length === 0) {
      throw new Error(`Global Library package entry ${name} requires a version string.`);
    }
    packages[name] = {
      version: entry.version.trim(),
      ...(typeof entry.tarballUrl === "string" && entry.tarballUrl.length > 0 ? { tarballUrl: entry.tarballUrl } : {}),
      ...(typeof entry.sha256 === "string" && entry.sha256.length > 0 ? { sha256: entry.sha256 } : {}),
      ...(typeof entry.minEngineVersion === "string" && entry.minEngineVersion.length > 0 ? { minEngineVersion: entry.minEngineVersion } : {}),
      ...(entry.bundled === true ? { bundled: true } : {}),
    };
  }
  const subcategories: Record<string, readonly GlobalLibrarySubcategoryEntry[]> = {};
  if (isPlainObject(raw.subcategories)) {
    for (const [category, list] of Object.entries(raw.subcategories)) {
      if (Array.isArray(list)) {
        subcategories[category] = list as readonly GlobalLibrarySubcategoryEntry[];
      }
    }
  }
  return {
    format: "hypit.global-library.v1",
    ...(typeof raw.updatedAt === "string" ? { updatedAt: raw.updatedAt } : {}),
    packages,
    subcategories,
    cards: raw.cards as GlobalLibraryCatalogIndex["cards"],
    assets: Array.isArray(raw.assets) ? raw.assets as GlobalLibraryCatalogIndex["assets"] : [],
    templates: Array.isArray(raw.templates) ? raw.templates as GlobalLibraryCatalogIndex["templates"] : [],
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
  const snapshot = options.defaultSnapshot ?? defaultGlobalLibraryCatalogSnapshot;
  const bundled = options.bundledPackages ?? [];
  const bundledByPackage = new Map(
    bundled.map(entry => [
      entry.module.package,
      { entry, version: readBundledPackageVersion(entry.directory) },
    ]),
  );
  let memoryIndex: { readonly index: GlobalLibraryCatalogIndex; readonly source: "snapshot" | "cache" | "remote" } | undefined;

  async function loadCatalogIndex(refresh = false): Promise<{
    readonly index: GlobalLibraryCatalogIndex;
    readonly source: "snapshot" | "cache" | "remote";
  }> {
    if (!refresh && memoryIndex !== undefined) {
      return memoryIndex;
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
        return memoryIndex;
      } catch {
        // Offline-safe: fall through to local disk cache, then app-shipped snapshot.
      }
    }
    if (existsSync(catalogCachePath)) {
      try {
        const raw = JSON.parse(await readFile(catalogCachePath, "utf8")) as unknown;
        const parsed = parseCatalogIndex(raw);
        memoryIndex = { index: parsed, source: "cache" };
        return memoryIndex;
      } catch {
        // Corrupt disk cache falls through to app-shipped snapshot.
      }
    }
    memoryIndex = { index: snapshot, source: "snapshot" };
    return memoryIndex;
  }

  function isPackageResident(packageName: string, version: string): boolean {
    const preinstalled = bundledByPackage.get(packageName);
    if (preinstalled !== undefined && preinstalled.version === version) return true;
    const dir = join(componentsDir, encodePackageDir(packageName, version));
    return existsSync(dir) && resolvePackageEntry(dir) !== undefined;
  }

  function assetCacheFile(entry: GlobalLibraryAssetEntry): string {
    const safeId = entry.id.replaceAll(/[^A-Za-z0-9._-]/gu, "_");
    const safeFile = entry.filename.replaceAll(/[/\\]/gu, "_");
    return join(assetsDir, safeId, safeFile);
  }

  const library: NodeGlobalLibrary = {
    root: libraryRoot,
    componentsDir,
    assetsDir,

    async observe(observeOptions) {
      const { index, source } = await loadCatalogIndex(observeOptions?.refresh === true);
      const projectedPackages: Record<string, GlobalLibraryProjectedPackage> = {};
      for (const [name, pkg] of Object.entries(index.packages)) {
        projectedPackages[name] = {
          ...pkg,
          resident: isPackageResident(name, pkg.version),
        };
      }
      const projectedCards: GlobalLibraryProjectedCard[] = [];
      for (const card of index.cards) {
        const pkg = projectedPackages[card.package];
        if (pkg === undefined) continue;
        projectedCards.push({
          ...card,
          version: pkg.version,
          ...(pkg.bundled === true ? { bundled: true } : {}),
          resident: pkg.resident,
        });
      }
      const projectedAssets = index.assets.map(entry => {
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
        ...(index.updatedAt === undefined ? {} : { updatedAt: index.updatedAt }),
        packages: projectedPackages,
        subcategories: index.subcategories,
        cards: projectedCards,
        assets: projectedAssets,
        templates: index.templates,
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
        if (!existsSync(componentsDir)) return undefined;
        const prefix = `${selection.name.replaceAll("/", "__")}@`;
        try {
          const dirs = readdirSync(componentsDir)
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
      let projection = await this.observe();
      let pkgEntry = projection.packages[input.package];
      if (pkgEntry === undefined || (input.version !== undefined && pkgEntry.version !== input.version)) {
        projection = await this.observe({ refresh: true });
        pkgEntry = projection.packages[input.package];
      }

      const preinstalled = bundledByPackage.get(input.package);
      const version = input.version ?? pkgEntry?.version ?? preinstalled?.version;
      if (version === undefined) {
        throw new Error(`Global Library package ${input.package} was not found in the catalog.`);
      }

      if (preinstalled !== undefined && preinstalled.version === version) {
        return {
          package: input.package,
          version,
          directory: realpathSync(preinstalled.entry.directory),
          bundled: true,
          downloaded: false,
        };
      }

      const targetDir = join(componentsDir, encodePackageDir(input.package, version));
      let downloaded = false;
      if (!existsSync(targetDir) || resolvePackageEntry(targetDir) === undefined) {
        if (pkgEntry?.tarballUrl === undefined) {
          throw new Error(`Global Library package ${input.package}@${version} has no downloadable archive URL.`);
        }
        const archiveBytes = await fetchBytes(pkgEntry.tarballUrl);
        if (pkgEntry.sha256 !== undefined) {
          const actual = sha256Hex(archiveBytes);
          if (actual.toLowerCase() !== pkgEntry.sha256.toLowerCase()) {
            throw new Error(`Integrity mismatch for ${input.package}@${version}: expected ${pkgEntry.sha256}, got ${actual}.`);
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
        const allOfferingsForPackage = projection.cards
          .filter(card => card.package === input.package)
          .map(card => card.offering);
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
      const preinstalled = bundledByPackage.get(packageName);
      if (preinstalled !== undefined) {
        sourceDir = realpathSync(preinstalled.entry.directory);
      } else {
        const manifest = await readNodeProjectManifest(resolvedRoot);
        const selection = manifest.packages.find(pkg => pkg.name === packageName);
        sourceDir = selection !== undefined ? this.packageLocator()(selection)?.directory : undefined;
        if (sourceDir === undefined) {
          const nmDir = join(resolvedRoot, "node_modules", packageName);
          if (existsSync(nmDir)) sourceDir = realpathSync(nmDir);
        }
        if (sourceDir === undefined) {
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

      const srcDir = join(sourceDir, "src");
      const hasSrc = existsSync(srcDir) && (await stat(srcDir)).isDirectory();
      if (hasSrc) {
        await cp(srcDir, targetDir, { recursive: true });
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
