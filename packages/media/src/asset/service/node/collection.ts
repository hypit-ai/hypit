import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import {
  inferAudiovisualMediaType,
  mediaPictureExtent,
  resolveMedia,
  type MediaInterpretation,
  type ResolvedMedia,
} from "../../../index.js";
import {
  applyMediaInterpretationOverride,
  mergeMediaReinterpretPatch,
  normalizeAssetEntryName,
  normalizeAssetFolderPath,
  verifyMediaAssetReference,
  verifyProjectAssetReference,
  type MediaAssetReference,
  type ProjectAssetReference,
  type ProjectMediaAssetReinterpretPatch,
} from "../../index.js";
import type {
  ProjectAssetCatalogEntry,
  ProjectAssetCollectionAdapter,
  ProjectAssetFolder,
  ProjectAssetMutationHooks,
  ProjectAssetScanResult,
  ProjectMediaFiles,
  ResolvedProjectAsset,
} from "../index.js";
import {
  classifyProductionAssetFile,
  parseDataAssetMetadata,
  parseFontAssetMetadata,
  parseLottieAssetMetadata,
  parseLutAssetMetadata,
  parseModel3dAssetMetadata,
  splitAssetExtension,
} from "./asset-parsers.js";
import { ProjectAssetOverridesStore } from "./overrides-file.js";
import { ProjectMediaProbeCache, type ProjectMediaInspector } from "./probe-cache.js";

/** A Project Asset file that no longer exists inside the Project Boundary. */
export class ProjectMediaFileMissing extends Error {
  readonly code = "media-file-missing";
  readonly category = "precondition";
  readonly subject: Readonly<{ media: string; file: string }>;
  constructor(reference: ProjectAssetReference, file: string) {
    super(`Primary asset file ${file} is missing.`);
    this.name = "ProjectMediaFileMissing";
    this.subject = { media: reference.path, file };
  }
}

export const defaultProjectAssetsDirectory = "assets";

function portable(path: string): string {
  return path.split(sep).join("/");
}

function inside(root: string, target: string, label: string): string {
  const local = relative(root, target);
  if (local === "" || local === ".." || local.startsWith(`..${sep}`)) {
    throw new Error(`${label} leaves the Project Boundary.`);
  }
  return target;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isSupportedAssetFile(filePath: string): {
  readonly category: "audiovisual";
  readonly mediaType: string;
} | {
  readonly category: "production";
  readonly info: NonNullable<ReturnType<typeof classifyProductionAssetFile>>;
} | undefined {
  const prod = classifyProductionAssetFile(filePath);
  if (prod !== undefined) return { category: "production", info: prod };
  const av = inferAudiovisualMediaType(filePath);
  if (av !== undefined) return { category: "audiovisual", mediaType: av };
  return undefined;
}

function mediaVersionToken(fileVersion: string, override: ProjectMediaAssetReinterpretPatch | undefined): string {
  return createHash("sha256")
    .update(JSON.stringify([fileVersion, override ?? null]))
    .digest("hex")
    .slice(0, 32);
}

async function sameFileNode(leftPath: string, rightPath: string): Promise<boolean> {
  try {
    const [left, right] = await Promise.all([stat(leftPath, { bigint: true }), stat(rightPath, { bigint: true })]);
    return left.dev === right.dev && left.ino === right.ino;
  } catch {
    return false;
  }
}

async function pathExists(target: string): Promise<boolean> {
  return await lstat(target).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  });
}

async function collectSupportedFilesUnder(root: string, dirAbs: string): Promise<string[]> {
  const collected: string[] = [];
  const walk = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = resolve(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && isSupportedAssetFile(full) !== undefined) {
        collected.push(portable(relative(root, full)));
      }
    }
  };
  await walk(dirAbs);
  collected.sort((a, b) => a.localeCompare(b));
  return collected;
}

export type NodeProjectAssetCollectionOptions = {
  readonly root: string;
  readonly directory?: string;
  readonly files: ProjectMediaFiles;
  readonly inspect?: ProjectMediaInspector;
  readonly probeCache?: ProjectMediaProbeCache;
  readonly overrides?: ProjectAssetOverridesStore;
};

export type NodeProjectAssetCollection = ProjectAssetCollectionAdapter & {
  readonly probeCache: ProjectMediaProbeCache;
  readonly overrides: ProjectAssetOverridesStore;
};

export function createNodeProjectAssetCollection(
  options: NodeProjectAssetCollectionOptions,
): NodeProjectAssetCollection {
  const root = resolve(options.root);
  const directoryName = options.directory ?? defaultProjectAssetsDirectory;
  if (directoryName.length === 0 || directoryName.includes("\\") || directoryName.startsWith("/")
    || directoryName.split("/").some((part) => part.length === 0 || part === "." || part === "..")) {
    throw new Error("Project Asset collection directory must be a portable project-relative path.");
  }
  const directory = inside(root, resolve(root, directoryName), "Project Asset collection");
  const probeCache = options.probeCache ?? new ProjectMediaProbeCache(root, options.inspect);
  const overridesStore = options.overrides ?? new ProjectAssetOverridesStore(root);
  const productionEntryCache = new Map<string, { readonly fileVersion: string; readonly entry: ProjectAssetCatalogEntry }>();

  const assetInCollection = (reference: ProjectAssetReference): string => {
    verifyProjectAssetReference(reference);
    const target = inside(root, resolve(root, reference.path), `Project Asset ${reference.path}`);
    const local = relative(directory, target);
    if (local === "" || local === ".." || local.startsWith(`..${sep}`)) {
      throw new Error(`Project Asset ${reference.path} is outside the Project Asset collection.`);
    }
    return target;
  };

  const folderInCollection = (folderPath: string): string => {
    const normalized = normalizeAssetFolderPath(folderPath, "Asset folder");
    const target = resolve(root, normalized);
    if (target !== directory && !target.startsWith(`${directory}${sep}`)) {
      throw new Error(`Asset folder ${normalized} is outside ${directoryName}/.`);
    }
    return target;
  };

  const editableFile = async (reference: ProjectAssetReference): Promise<string | undefined> => {
    const target = assetInCollection(reference);
    const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
      throw error;
    });
    if (info === undefined) return undefined;
    if (!info.isFile() || await realpath(target) !== target) {
      throw new Error(`Project Asset ${reference.path} must be a regular file in the Project Asset collection.`);
    }
    return target;
  };

  /** A folder below the collection root, which itself cannot be renamed, moved or removed. */
  const editableSubdirectory = async (folderPath: string): Promise<string> => {
    const target = await editableDirectory(folderPath);
    if (target === directory) throw new Error(`Asset folder ${folderPath} is the Project Asset collection root.`);
    return target;
  };

  const editableDirectory = async (folderPath: string): Promise<string> => {
    const target = folderInCollection(folderPath);
    const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
      throw error;
    });
    if (info === undefined) {
      throw new Error(`Asset folder ${folderPath} does not exist.`);
    }
    if (!info.isDirectory() || await realpath(target) !== target) {
      throw new Error(`Asset folder ${folderPath} must be a directory inside the Project Asset collection.`);
    }
    return target;
  };

  async function buildMediaEntry(
    filePath: string,
    mediaType: string,
    files: ProjectMediaFiles,
    override: ProjectMediaAssetReinterpretPatch | undefined,
  ): Promise<ProjectAssetCatalogEntry> {
    const rel = portable(relative(root, filePath));
    const reference: ProjectAssetReference = { path: rel };
    try {
      const resolved = files.resolve(rel);
      const fileInfo = await stat(filePath);
      const createdAt = fileInfo.birthtimeMs > 0 ? new Date(fileInfo.birthtimeMs).toISOString() : fileInfo.mtime.toISOString();
      const baseInterpretation = await probeCache.probe(rel, resolved.address, mediaType, resolved.version);
      const effective = applyMediaInterpretationOverride(baseInterpretation, override, rel);
      const picture = effective.picture;
      const audio = effective.audio;
      const family = picture === undefined ? "audio" as const : picture.kind === "constant" ? "image" as const : "video" as const;
      const extent = picture === undefined ? undefined : mediaPictureExtent(picture);
      const version = mediaVersionToken(resolved.version, override);
      const fileExtension = extname(filePath);
      return {
        state: "available",
        reference,
        kind: family,
        mediaType,
        createdAt,
        displayName: basename(filePath),
        family,
        ...(fileExtension.length > 1 ? { fileExtension } : {}),
        size: resolved.size,
        ...(effective.domain?.duration === undefined ? {} : { duration: structuredClone(effective.domain.duration) }),
        ...(picture === undefined || extent === undefined ? {} : {
          picture: {
            kind: picture.kind,
            displayAspectRatio: extent.widthPx / extent.heightPx,
            version,
            codedWidth: picture.interpretation.codedWidth,
            codedHeight: picture.interpretation.codedHeight,
            rotationDegrees: picture.interpretation.rotationDegrees,
            ...(picture.kind === "signal" && picture.averageFrameRate !== undefined
              ? { averageFrameRate: structuredClone(picture.averageFrameRate) }
              : {}),
            picture: structuredClone(picture.interpretation.picture),
          },
        }),
        audio: audio !== undefined,
        ...(audio === undefined ? {} : { audioVersion: version }),
        ...(effective.audioStreams === undefined ? {} : {
          audioStreams: effective.audioStreams.map(stream => ({
            streamIndex: stream.streamIndex,
            ...(stream.channels === undefined ? {} : { channels: stream.channels }),
            ...(stream.sampleRate === undefined ? {} : { sampleRate: stream.sampleRate }),
            ...(stream.language === undefined ? {} : { language: stream.language }),
            ...(stream.title === undefined ? {} : { title: stream.title }),
            ...(audio !== undefined && stream.streamIndex === audio.streamIndex ? { selected: true } : {}),
          })),
        }),
      };
    } catch (error) {
      return { state: "invalid", reference, diagnostic: errorMessage(error) };
    }
  }

  async function buildProductionEntry(
    filePath: string,
    classified: NonNullable<ReturnType<typeof classifyProductionAssetFile>>,
    files: ProjectMediaFiles,
  ): Promise<ProjectAssetCatalogEntry> {
    const rel = portable(relative(root, filePath));
    const reference: ProjectAssetReference = { path: rel };
    try {
      const resolved = files.resolve(rel);
      const cached = productionEntryCache.get(rel);
      if (cached !== undefined && cached.fileVersion === resolved.version) {
        return structuredClone(cached.entry);
      }
      const info = await stat(filePath);
      const createdAt = info.birthtimeMs > 0 ? new Date(info.birthtimeMs).toISOString() : info.mtime.toISOString();
      const baseName = basename(filePath);
      let displayName = baseName;
      const extra: Record<string, unknown> = {};
      if (classified.kind === "lut") {
        const lut = parseLutAssetMetadata(files.read(rel).bytes);
        extra.lut = lut;
        if (lut.title !== undefined) displayName = lut.title;
      } else if (classified.kind === "font") {
        const font = parseFontAssetMetadata(classified.extension, files.read(rel).bytes);
        extra.font = font;
        if (font.family !== undefined) displayName = font.family;
      } else if (classified.kind === "lottie") {
        extra.lottie = parseLottieAssetMetadata(files.read(rel).bytes);
      } else if (classified.kind === "model-3d") {
        extra.model3d = parseModel3dAssetMetadata(classified.extension);
      } else if (classified.kind === "data") {
        extra.data = parseDataAssetMetadata(classified.extension);
      }
      const entry = {
        state: "available",
        reference,
        kind: classified.kind,
        mediaType: classified.mediaType,
        createdAt,
        displayName,
        fileExtension: classified.extension,
        size: resolved.size,
        version: resolved.version,
        audio: false,
        ...extra,
      } as ProjectAssetCatalogEntry;
      productionEntryCache.set(rel, { fileVersion: resolved.version, entry: structuredClone(entry) });
      return entry;
    } catch (error) {
      productionEntryCache.delete(rel);
      return { state: "invalid", reference, diagnostic: errorMessage(error) };
    }
  }

  async function interpretWith(
    reference: MediaAssetReference,
    files: ProjectMediaFiles,
  ): Promise<{
    readonly rel: string;
    readonly resolved: ReturnType<ProjectMediaFiles["resolve"]>;
    readonly mediaType: string;
    readonly base: MediaInterpretation;
    readonly effective: MediaInterpretation;
    readonly override: ProjectMediaAssetReinterpretPatch | undefined;
  }> {
    verifyMediaAssetReference(reference);
    const target = assetInCollection(reference);
    const rel = portable(relative(root, target));
    const mediaType = inferAudiovisualMediaType(rel);
    if (mediaType === undefined) {
      throw new Error(`Project Asset ${reference.path} is not a supported audiovisual media file.`);
    }
    let resolved: ReturnType<ProjectMediaFiles["resolve"]>;
    try {
      resolved = files.resolve(rel);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        throw new ProjectMediaFileMissing(reference, rel);
      }
      throw error;
    }
    const overridesDoc = await overridesStore.read(files);
    const override = overridesDoc.overrides[rel];
    const base = await probeCache.probe(rel, resolved.address, mediaType, resolved.version);
    const effective = applyMediaInterpretationOverride(base, override, rel);
    return { rel, resolved, mediaType, base, effective, override };
  }

  async function commitRenameWithRollback(
    oldAbs: string,
    newAbs: string,
    rewrites: ReadonlyMap<string, string>,
    hooks: ProjectAssetMutationHooks,
  ): Promise<void> {
    const overridesSnapshot = await overridesStore.captureSnapshot();
    await mkdir(dirname(newAbs), { recursive: true });
    await rename(oldAbs, newAbs);
    try {
      await overridesStore.rewritePaths(rewrites);
      await hooks.rewritePaths?.(rewrites);
      await probeCache.rewritePaths(rewrites);
      await probeCache.flush();
    } catch (error) {
      await rename(newAbs, oldAbs).catch(() => undefined);
      await overridesStore.restoreSnapshot(overridesSnapshot).catch(() => undefined);
      throw error;
    }
  }

  return {
    probeCache,
    overrides: overridesStore,

    async scan(): Promise<ProjectAssetScanResult> {
      const overridesDoc = await overridesStore.read().catch(() => ({
        format: "hypit.assets.v1" as const,
        overrides: {} as Readonly<Record<string, ProjectMediaAssetReinterpretPatch>>,
      }));
      const avFiles: Array<{ readonly filePath: string; readonly mediaType: string }> = [];
      const productionFiles: Array<{
        readonly filePath: string;
        readonly info: NonNullable<ReturnType<typeof classifyProductionAssetFile>>;
      }> = [];

      const scanDir = async (currentAbs: string): Promise<Pick<ProjectAssetFolder, "folders" | "assets">> => {
        const dirEntries = await readdir(currentAbs, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" && currentAbs === directory) return [];
          throw error;
        });
        dirEntries.sort((a, b) => a.name.localeCompare(b.name));
        const folders: ProjectAssetFolder[] = [];
        const assets: ProjectAssetReference[] = [];
        for (const entry of dirEntries) {
          if (entry.name.startsWith(".")) continue;
          const full = resolve(currentAbs, entry.name);
          if (entry.isDirectory()) {
            const dirStat = await stat(full).catch(() => undefined);
            if (dirStat === undefined) continue;
            const child = await scanDir(full);
            const createdAt = dirStat.birthtimeMs > 0 ? new Date(dirStat.birthtimeMs).toISOString() : dirStat.mtime.toISOString();
            folders.push({
              path: portable(relative(root, full)),
              name: entry.name,
              createdAt,
              folders: child.folders,
              assets: child.assets,
            });
          } else if (entry.isFile()) {
            const classified = isSupportedAssetFile(full);
            if (classified === undefined) continue;
            const rel = portable(relative(root, full));
            assets.push({ path: rel });
            if (classified.category === "audiovisual") {
              avFiles.push({ filePath: full, mediaType: classified.mediaType });
            } else {
              productionFiles.push({ filePath: full, info: classified.info });
            }
          }
        }
        return { folders, assets };
      };

      const rootTree = await scanDir(directory);
      const [mediaEntries, productionEntries] = await Promise.all([
        Promise.all(avFiles.map(({ filePath, mediaType }) => {
          const rel = portable(relative(root, filePath));
          return buildMediaEntry(filePath, mediaType, options.files, overridesDoc.overrides[rel]);
        })),
        Promise.all(productionFiles.map(({ filePath, info }) => buildProductionEntry(filePath, info, options.files))),
      ]);

      const activeAvPaths = new Set(avFiles.map(({ filePath }) => portable(relative(root, filePath))));
      const activeProdPaths = new Set(productionFiles.map(({ filePath }) => portable(relative(root, filePath))));
      for (const key of [...productionEntryCache.keys()]) {
        if (!activeProdPaths.has(key)) productionEntryCache.delete(key);
      }
      await probeCache.prune(activeAvPaths);
      await probeCache.flush();

      const entries = [...mediaEntries, ...productionEntries]
        .sort((a, b) => a.reference.path.localeCompare(b.reference.path));
      return { entries, root: { path: directoryName, ...rootTree } };
    },

    async interpret(reference, files = options.files): Promise<MediaInterpretation> {
      const { effective } = await interpretWith(reference, files);
      await probeCache.flush();
      return effective;
    },

    async resolveMedia(reference, files = options.files): Promise<ResolvedMedia> {
      const { resolved, mediaType, effective } = await interpretWith(reference, files);
      await probeCache.flush();
      return resolveMedia({
        address: resolved.address,
        size: resolved.size,
        mediaType,
      }, effective);
    },

    async resolveAsset(reference, files = options.files): Promise<ResolvedProjectAsset> {
      const target = assetInCollection(reference);
      const rel = portable(relative(root, target));
      const prod = classifyProductionAssetFile(target);
      if (prod !== undefined) {
        let resolved: ReturnType<ProjectMediaFiles["resolve"]>;
        try {
          resolved = files.resolve(rel);
        } catch (error) {
          if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
            throw new ProjectMediaFileMissing(reference, rel);
          }
          throw error;
        }
        return {
          kind: prod.kind,
          reference: { path: rel },
          address: resolved.address,
          mediaType: prod.mediaType,
          size: resolved.size,
          version: resolved.version,
        };
      }
      const avMediaType = inferAudiovisualMediaType(rel);
      if (avMediaType === undefined) {
        throw new Error(`Project Asset ${reference.path} is not a supported asset file.`);
      }
      const { resolved, effective, override } = await interpretWith({ path: rel }, files);
      await probeCache.flush();
      const picture = effective.picture;
      const kind = picture === undefined ? "audio" : picture.kind === "constant" ? "image" : "video";
      const media = resolveMedia({
        address: resolved.address,
        size: resolved.size,
        mediaType: avMediaType,
      }, effective);
      return {
        kind,
        reference: { path: rel },
        address: resolved.address,
        mediaType: avMediaType,
        size: resolved.size,
        version: mediaVersionToken(resolved.version, override),
        media,
      };
    },

    async reinterpretAsset(reference, patch): Promise<boolean> {
      verifyMediaAssetReference(reference);
      const target = await editableFile(reference);
      if (target === undefined) throw new Error(`Project Asset ${reference.path} does not exist.`);
      const rel = portable(relative(root, target));
      const mediaType = inferAudiovisualMediaType(rel);
      if (mediaType === undefined) {
        throw new Error(`Project Asset ${reference.path} is not an audiovisual media file that can be reinterpreted.`);
      }
      const resolved = options.files.resolve(rel);
      const base = await probeCache.probe(rel, resolved.address, mediaType, resolved.version);
      const currentOverrides = await overridesStore.read();
      const mergedPatch = mergeMediaReinterpretPatch(currentOverrides.overrides[rel], patch);
      // Validate the merged override against the probed streams (e.g. rejects nonexistent audioStreamIndex).
      applyMediaInterpretationOverride(base, mergedPatch, rel);
      const changed = await overridesStore.setOverride(rel, mergedPatch);
      await probeCache.flush();
      return changed;
    },

    async renameAsset(reference, requestedName, hooks): Promise<ReadonlyMap<string, string> | undefined> {
      const oldAbs = await editableFile(reference);
      if (oldAbs === undefined) throw new Error(`Project Asset ${reference.path} does not exist.`);
      const oldRel = portable(relative(root, oldAbs));
      const oldBase = basename(oldAbs);
      const { extension } = splitAssetExtension(oldBase);
      const normalizedRequested = normalizeAssetEntryName(requestedName, "Asset filename");
      const finalName = extension.length > 0 && !normalizedRequested.toLowerCase().endsWith(extension.toLowerCase())
        ? `${normalizedRequested}${extension}`
        : normalizedRequested;
      if (splitAssetExtension(finalName).stem.trim().length === 0) {
        throw new Error(`Asset filename "${finalName}" requires a non-empty name before its extension.`);
      }
      if (finalName === oldBase) return undefined;
      const newAbs = inside(directory, resolve(dirname(oldAbs), finalName), `Renamed asset ${finalName}`);
      const newRel = portable(relative(root, newAbs));
      if (await pathExists(newAbs) && !await sameFileNode(oldAbs, newAbs)) {
        throw new Error(`Project Asset ${newRel} already exists.`);
      }
      const rewrites = new Map<string, string>([[oldRel, newRel]]);
      await commitRenameWithRollback(oldAbs, newAbs, rewrites, hooks);
      productionEntryCache.delete(oldRel);
      return rewrites;
    },

    async moveAsset(reference, destinationFolder, hooks): Promise<ReadonlyMap<string, string> | undefined> {
      const oldAbs = await editableFile(reference);
      if (oldAbs === undefined) throw new Error(`Project Asset ${reference.path} does not exist.`);
      const oldRel = portable(relative(root, oldAbs));
      const destDirAbs = await editableDirectory(destinationFolder);
      const newAbs = inside(directory, resolve(destDirAbs, basename(oldAbs)), `Moved asset ${basename(oldAbs)}`);
      if (newAbs === oldAbs) return undefined;
      const newRel = portable(relative(root, newAbs));
      if (await pathExists(newAbs)) {
        throw new Error(`Project Asset ${newRel} already exists.`);
      }
      const rewrites = new Map<string, string>([[oldRel, newRel]]);
      await commitRenameWithRollback(oldAbs, newAbs, rewrites, hooks);
      productionEntryCache.delete(oldRel);
      return rewrites;
    },

    async removeAsset(reference, hooks): Promise<boolean> {
      const target = await editableFile(reference);
      if (target === undefined) throw new Error(`Project Asset ${reference.path} is absent.`);
      const rel = portable(relative(root, target));
      await hooks.assertUnused([{ path: rel }]);
      await rm(target, { force: true });
      productionEntryCache.delete(rel);
      await overridesStore.deletePaths(new Set([rel]));
      await probeCache.deletePaths([rel]);
      await probeCache.flush();
      return true;
    },

    async createFolder(parent, name): Promise<string> {
      const cleanName = normalizeAssetEntryName(name, "Asset folder name");
      const parentAbs = await editableDirectory(parent);
      const targetAbs = inside(directory, resolve(parentAbs, cleanName), `Asset folder ${cleanName}`);
      const rel = portable(relative(root, targetAbs));
      if (await pathExists(targetAbs)) {
        throw new Error(`Asset folder ${rel} already exists.`);
      }
      await mkdir(targetAbs, { recursive: true });
      return rel;
    },

    async renameFolder(folder, name, hooks): Promise<ReadonlyMap<string, string> | undefined> {
      const oldAbs = await editableSubdirectory(folder);
      const cleanName = normalizeAssetEntryName(name, "Asset folder name");
      const oldBase = basename(oldAbs);
      if (cleanName === oldBase) return undefined;
      const newAbs = inside(directory, resolve(dirname(oldAbs), cleanName), `Renamed folder ${cleanName}`);
      if (await pathExists(newAbs) && !await sameFileNode(oldAbs, newAbs)) {
        const newFolderRel = portable(relative(root, newAbs));
        throw new Error(`Asset folder ${newFolderRel} already exists.`);
      }
      const oldPrefix = `${portable(relative(root, oldAbs))}/`;
      const newPrefix = `${portable(relative(root, newAbs))}/`;
      const contained = await collectSupportedFilesUnder(root, oldAbs);
      const rewrites = new Map<string, string>(
        contained.map(oldPath => [oldPath, `${newPrefix}${oldPath.slice(oldPrefix.length)}`]),
      );
      await commitRenameWithRollback(oldAbs, newAbs, rewrites, hooks);
      for (const oldPath of contained) productionEntryCache.delete(oldPath);
      return rewrites;
    },

    async moveFolder(folder, parent, hooks): Promise<ReadonlyMap<string, string> | undefined> {
      const oldAbs = await editableSubdirectory(folder);
      const destParentAbs = await editableDirectory(parent);
      if (destParentAbs === oldAbs || destParentAbs.startsWith(`${oldAbs}${sep}`)) {
        throw new Error("An asset folder cannot be moved into itself or one of its children.");
      }
      const newAbs = inside(directory, resolve(destParentAbs, basename(oldAbs)), `Moved folder ${basename(oldAbs)}`);
      if (newAbs === oldAbs) return undefined;
      if (await pathExists(newAbs)) {
        const newFolderRel = portable(relative(root, newAbs));
        throw new Error(`Asset folder ${newFolderRel} already exists.`);
      }
      const oldPrefix = `${portable(relative(root, oldAbs))}/`;
      const newPrefix = `${portable(relative(root, newAbs))}/`;
      const contained = await collectSupportedFilesUnder(root, oldAbs);
      const rewrites = new Map<string, string>(
        contained.map(oldPath => [oldPath, `${newPrefix}${oldPath.slice(oldPrefix.length)}`]),
      );
      await commitRenameWithRollback(oldAbs, newAbs, rewrites, hooks);
      for (const oldPath of contained) productionEntryCache.delete(oldPath);
      return rewrites;
    },

    async removeFolder(folder, hooks): Promise<boolean> {
      const targetAbs = await editableSubdirectory(folder);
      const contained = await collectSupportedFilesUnder(root, targetAbs);
      if (contained.length > 0) {
        await hooks.assertUnused(contained.map(path => ({ path })));
      }
      await rm(targetAbs, { recursive: true, force: true });
      for (const rel of contained) productionEntryCache.delete(rel);
      await overridesStore.deletePaths(new Set(contained));
      await probeCache.deletePaths(contained);
      await probeCache.flush();
      return true;
    },
  };
}
