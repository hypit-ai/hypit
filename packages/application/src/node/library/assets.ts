import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ProjectHost } from "@hypit/project";
import type { NodeProjectHost } from "@hypit/project/node";
import type { ApplicationJobTracker } from "../../jobs.js";
import type {
  AdoptLibraryAssetOptions,
  AdoptLibraryAssetResult,
  ApplicationAssetLibraryService,
  EnsureLibraryAssetResult,
} from "../../library.js";
import type { GlobalLibraryAssetObject, GlobalLibraryProjectedAsset } from "../../types.js";
import { importProjectAssetFile, inferAudiovisualMediaType } from "../project-inspect.js";
import { fetchBytes, sha256Hex, type NodeCatalogSource } from "./catalog-source.js";

function safeAssetId(id: string): string {
  const cleaned = id.trim().replaceAll(/[^A-Za-z0-9._-]+/gu, "_").replaceAll(/^\.+|\.+$/gu, "");
  return cleaned.length > 0 ? cleaned : "asset";
}

function safeAssetFileName(name: string): string {
  const cleaned = name.trim().replaceAll(/[/\\]/gu, "_").replaceAll(/^\.+$/gu, "");
  return cleaned.length > 0 ? cleaned : "file.bin";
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

function deduplicateDisplayName(requested: string, existingNames: ReadonlySet<string>): string {
  const base = requested.trim();
  if (!existingNames.has(base)) return base;
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const candidate = `${base} (${suffix})`;
    if (!existingNames.has(candidate)) return candidate;
  }
  return `${base} (${randomUUID().slice(0, 6)})`;
}

export type NodeApplicationAssetLibrary = ApplicationAssetLibraryService & {
  readonly directory: string;
  isResident(assetId: string, entry: GlobalLibraryAssetObject): boolean;
};

export function createNodeApplicationAssetLibrary(options: {
  readonly assetsDir: string;
  readonly catalog: NodeCatalogSource;
  readonly jobs?: ApplicationJobTracker;
  readonly onChanged?: () => void;
}): NodeApplicationAssetLibrary {
  const { assetsDir, catalog } = options;
  const inFlightDownloads = new Map<string, Promise<EnsureLibraryAssetResult>>();
  const inFlightAdoptions = new Map<string, Promise<AdoptLibraryAssetResult>>();

  function assetCacheFile(assetId: string, entry: GlobalLibraryAssetObject): string {
    return join(assetsDir, safeAssetId(assetId), safeAssetFileName(entry.name));
  }

  function isResident(assetId: string, entry: GlobalLibraryAssetObject): boolean {
    return existsSync(assetCacheFile(assetId, entry));
  }

  async function findAssetEntry(id: string): Promise<GlobalLibraryAssetObject> {
    let loaded = await catalog.load(false);
    let entry = loaded.index.assets[id];
    if (entry === undefined) {
      loaded = await catalog.load(true);
      entry = loaded.index.assets[id];
    }
    if (entry === undefined) throw new Error(`Global Library asset ${id} was not found in the catalog.`);
    return entry;
  }

  async function ensureEntry(assetId: string, entry: GlobalLibraryAssetObject): Promise<EnsureLibraryAssetResult> {
    const cachePath = assetCacheFile(assetId, entry);
    if (existsSync(cachePath)) {
      return {
        id: assetId,
        filename: entry.name,
        cachePath: realpathSync(cachePath),
        mediaType: inferAssetMediaType(entry.name, entry.mediaType),
        downloaded: false,
      };
    }

    const existing = inFlightDownloads.get(assetId);
    if (existing !== undefined) return await existing;

    const run = (async (): Promise<EnsureLibraryAssetResult> => {
      const controller = new AbortController();
      const execute = async () => {
        const bytes = await fetchBytes(entry.url, 30_000, controller.signal);
        if (entry.sha256 !== undefined) {
          const actual = sha256Hex(bytes);
          if (actual.toLowerCase() !== entry.sha256.toLowerCase()) {
            throw new Error(`Integrity mismatch for Global Library asset ${assetId}.`);
          }
        }
        await mkdir(dirname(cachePath), { recursive: true });
        const tmpPath = `${cachePath}.${randomUUID()}.tmp`;
        try {
          await writeFile(tmpPath, bytes);
          await rename(tmpPath, cachePath);
        } catch (error) {
          await rm(tmpPath, { force: true }).catch(() => undefined);
          throw error;
        }
      };
      if (options.jobs !== undefined) {
        await options.jobs.track({
          kind: "library",
          title: `Downloading ${entry.name}`,
          cancel: () => controller.abort(new Error(`Download cancelled for asset ${assetId}.`)),
        }, execute);
      } else {
        await execute();
      }
      options.onChanged?.();
      return {
        id: assetId,
        filename: entry.name,
        cachePath: realpathSync(cachePath),
        mediaType: inferAssetMediaType(entry.name, entry.mediaType),
        downloaded: true,
      };
    })().finally(() => {
      inFlightDownloads.delete(assetId);
    });
    inFlightDownloads.set(assetId, run);
    return await run;
  }

  async function adoptToProject(
    assetId: string,
    project: ProjectHost,
    adoptOptions?: AdoptLibraryAssetOptions,
  ): Promise<AdoptLibraryAssetResult> {
    const key = `${project.boundary.root}::${assetId}`;
    const existingAdoption = inFlightAdoptions.get(key);
    if (existingAdoption !== undefined) return await existingAdoption;

    const run = (async (): Promise<AdoptLibraryAssetResult> => {
      const entry = await findAssetEntry(assetId);
      const ensured = await ensureEntry(assetId, entry);
      const nodeHost = project as unknown as NodeProjectHost;
      if (nodeHost.assets === undefined) {
        throw new Error("Project asset adoption is unavailable on this Host.");
      }

      // Deterministic project-relative target under `assets/library/<safeAssetId>/` for natural idempotency.
      const safeId = safeAssetId(assetId);
      const safeFile = safeAssetFileName(entry.name);
      const isAudiovisual = inferAudiovisualMediaType(ensured.cachePath) !== undefined;
      const targetPath = isAudiovisual
        ? `assets/library/${safeId}/${safeId}.media.json`
        : `assets/library/${safeId}/${safeFile}`;

      const currentCatalog = await project.assets.refresh();
      const existing = currentCatalog.entries.find(
        item => item.reference.path === targetPath && item.state === "available",
      );
      if (existing !== undefined) {
        return {
          ...ensured,
          adoptedPath: existing.reference.path,
          reused: true,
        };
      }

      // Self-heal partial or broken prior adoption inside this asset's dedicated `assets/library/<id>/` folder.
      const dedicatedDir = join(project.boundary.root, "assets", "library", safeId);
      if (existsSync(dedicatedDir)) {
        await rm(dedicatedDir, { recursive: true, force: true });
      }

      const existingDisplayNames = new Set(
        currentCatalog.entries.flatMap(item => item.state === "available" ? [item.displayName] : []),
      );
      const preferredName = adoptOptions?.displayName?.trim() || entry.name;
      const displayName = deduplicateDisplayName(preferredName, existingDisplayNames);

      const adopted = await importProjectAssetFile(nodeHost, {
        sourcePath: ensured.cachePath,
        target: targetPath,
        ...(isAudiovisual ? { displayName } : {}),
      });
      return {
        ...ensured,
        adoptedPath: adopted.reference.path,
        reused: false,
      };
    })().finally(() => {
      inFlightAdoptions.delete(key);
    });
    inFlightAdoptions.set(key, run);
    return await run;
  }

  return {
    directory: assetsDir,
    isResident,

    async observe(observeOptions) {
      const { index, source } = await catalog.load(observeOptions?.refresh === true);
      const projectedAssets: Record<string, GlobalLibraryProjectedAsset> = {};
      for (const [id, entry] of Object.entries(index.assets)) {
        const cachePath = assetCacheFile(id, entry);
        const resident = existsSync(cachePath);
        projectedAssets[id] = {
          ...entry,
          resident,
          ...(resident ? { localPath: cachePath } : {}),
        };
      }
      return {
        source,
        ...(index.updatedAt === undefined ? {} : { updatedAt: index.updatedAt }),
        assets: projectedAssets,
      };
    },

    async ensure(assetId) {
      const entry = await findAssetEntry(assetId);
      return await ensureEntry(assetId, entry);
    },

    adoptToProject,
  };
}
