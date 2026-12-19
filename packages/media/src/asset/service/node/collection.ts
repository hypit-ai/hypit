import { createHash } from "node:crypto";
import { link, lstat, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, posix, relative, resolve, sep } from "node:path";
import {
  mediaPictureExtent,
  picturePresetColorSpace,
  resolveMediaAudioStream,
  verifyMediaInterpretation,
  type MediaInterpretation,
  type ResolvedMedia,
} from "../../../index.js";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import {
  type MediaAssetDocument,
  type MediaAssetReference,
  type ProjectAssetReference,
  parseMediaAssetDocument,
  resolveMediaAssetMedia,
  serializeMediaAssetDocument,
  verifyMediaAssetReference,
  verifyProjectAssetReference,
} from "../../index.js";
import type {
  ProjectAssetCatalogEntry,
  ProjectAssetCollectionAdapter,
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
} from "./asset-parsers.js";
import { nodeMediaLibraryFile } from "./library-file.js";

/** A Media Asset whose manifest names a file the Project Boundary no longer holds. */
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

async function scanDirectoryFiles(directory: string): Promise<{ readonly manifests: string[]; readonly candidates: string[] }> {
  const manifests: string[] = [];
  const candidates: string[] = [];
  const visit = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" && current === directory) return [];
      throw error;
    });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const path = resolve(current, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) {
        if (entry.name.endsWith(".media.json")) manifests.push(path);
        else if (classifyProductionAssetFile(path) !== undefined) candidates.push(path);
      }
    }
  };
  await visit(directory);
  manifests.sort((left, right) => left.localeCompare(right));
  candidates.sort((left, right) => left.localeCompare(right));
  return { manifests, candidates };
}

function duration(document: MediaAssetDocument): ExactTemporalValue | undefined {
  return document.media.interpretation.domain?.duration;
}

function readDocument(files: ProjectMediaFiles, path: string) {
  const file = files.read(path);
  return { path: file.path, version: file.version, document: parseMediaAssetDocument(new TextDecoder().decode(file.bytes)) };
}

function primaryPath(manifest: string, document: MediaAssetDocument): string {
  return posix.join(posix.dirname(manifest), document.media.file.path);
}

function claimedMediaAssetFiles(manifest: string, document: MediaAssetDocument): string[] {
  return [primaryPath(manifest, document)];
}

async function mediaCatalogEntry(
  root: string,
  manifest: string,
  files: ProjectMediaFiles,
  claimed: Set<string>,
): Promise<ProjectAssetCatalogEntry> {
  const reference = { path: portable(relative(root, manifest)) } satisfies MediaAssetReference;
  try {
    const { document, path, version: manifestVersion } = readDocument(files, reference.path);
    for (const rel of claimedMediaAssetFiles(path, document)) claimed.add(rel);
    const primary = primaryPath(path, document);
    let source: string | undefined;
    try { source = files.resolve(primary).version; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
    const available = source !== undefined;
    const picture = document.media.interpretation.picture;
    const audio = document.media.interpretation.audio;
    const version = source === undefined
      ? undefined
      : createHash("sha256").update(JSON.stringify([manifestVersion, source])).digest("hex").slice(0, 32);
    const family = picture === undefined ? "audio" as const : picture.kind === "constant" ? "image" as const : "video" as const;
    const extent = picture === undefined ? undefined : mediaPictureExtent(picture);
    const fileExtension = extname(document.media.file.path);
    return {
      state: available ? "available" : "missing",
      reference,
      kind: family,
      mediaType: document.media.file.mediaType,
      adoptedAt: document.media.adoptedAt,
      displayName: document.media.displayName ?? posix.basename(document.media.file.path),
      family,
      ...(fileExtension.length > 1 ? { fileExtension } : {}),
      ...(duration(document) === undefined ? {} : { duration: structuredClone(duration(document)!) }),
      ...(picture === undefined || extent === undefined ? {} : {
        picture: {
          kind: picture.kind,
          displayAspectRatio: extent.widthPx / extent.heightPx,
          ...(version === undefined ? {} : { version }),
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
      ...(version === undefined || audio === undefined ? {} : { audioVersion: version }),
      ...(document.media.interpretation.audioStreams === undefined ? {} : {
        audioStreams: document.media.interpretation.audioStreams.map(stream => ({
          streamIndex: stream.streamIndex,
          ...(stream.channels === undefined ? {} : { channels: stream.channels }),
          ...(stream.sampleRate === undefined ? {} : { sampleRate: stream.sampleRate }),
          ...(stream.language === undefined ? {} : { language: stream.language }),
          ...(stream.title === undefined ? {} : { title: stream.title }),
          ...(audio !== undefined && stream.streamIndex === audio.streamIndex ? { selected: true } : {}),
        })),
      }),
      ...(available ? {} : { diagnostic: `Primary media file ${document.media.file.path} is missing.` }),
    };
  } catch (error) {
    return { state: "invalid", reference, diagnostic: errorMessage(error) };
  }
}

async function productionCatalogEntry(
  root: string,
  filePath: string,
  files: ProjectMediaFiles,
): Promise<ProjectAssetCatalogEntry> {
  const reference = { path: portable(relative(root, filePath)) } satisfies ProjectAssetReference;
  const classified = classifyProductionAssetFile(filePath);
  if (classified === undefined) {
    return { state: "invalid", reference, diagnostic: `Unsupported asset file ${reference.path}.` };
  }
  try {
    const resolved = files.resolve(reference.path);
    const info = await stat(filePath);
    const adoptedAt = info.birthtimeMs > 0 ? new Date(info.birthtimeMs).toISOString() : info.mtime.toISOString();
    const baseName = basename(filePath);
    let displayName = baseName;
    const extra: Record<string, unknown> = {};
    if (classified.kind === "lut") {
      const lut = parseLutAssetMetadata(files.read(reference.path).bytes);
      extra.lut = lut;
      if (lut.title !== undefined) displayName = lut.title;
    } else if (classified.kind === "font") {
      const font = parseFontAssetMetadata(classified.extension, files.read(reference.path).bytes);
      extra.font = font;
      if (font.family !== undefined) displayName = font.family;
    } else if (classified.kind === "lottie") {
      extra.lottie = parseLottieAssetMetadata(files.read(reference.path).bytes);
    } else if (classified.kind === "model-3d") {
      extra.model3d = parseModel3dAssetMetadata(classified.extension);
    } else if (classified.kind === "data") {
      extra.data = parseDataAssetMetadata(classified.extension);
    }
    return {
      state: "available",
      reference,
      kind: classified.kind,
      mediaType: classified.mediaType,
      adoptedAt,
      displayName,
      fileExtension: classified.extension,
      size: resolved.size,
      version: resolved.version,
      audio: false,
      ...extra,
    } as ProjectAssetCatalogEntry;
  } catch (error) {
    return { state: "invalid", reference, diagnostic: errorMessage(error) };
  }
}

export type NodeProjectAssetCollectionOptions = {
  readonly root: string;
  readonly directory?: string;
  readonly files: ProjectMediaFiles;
};

export function createNodeProjectAssetCollection(
  options: NodeProjectAssetCollectionOptions,
): ProjectAssetCollectionAdapter {
  const root = resolve(options.root);
  const directoryName = options.directory ?? defaultProjectAssetsDirectory;
  if (directoryName.length === 0 || directoryName.includes("\\") || directoryName.startsWith("/")
    || directoryName.split("/").some((part) => part.length === 0 || part === "." || part === "..")) {
    throw new Error("Project Asset collection directory must be a portable project-relative path.");
  }
  const directory = inside(root, resolve(root, directoryName), "Project Asset collection");
  const assetInCollection = (reference: ProjectAssetReference): string => {
    verifyProjectAssetReference(reference);
    const target = inside(root, resolve(root, reference.path), `Project Asset ${reference.path}`);
    const local = relative(directory, target);
    if (local === "" || local === ".." || local.startsWith(`..${sep}`)) {
      throw new Error(`Project Asset ${reference.path} is outside the Project Asset collection.`);
    }
    return target;
  };
  const manifest = (reference: MediaAssetReference): string => {
    verifyMediaAssetReference(reference);
    return assetInCollection(reference);
  };
  const editableFile = async (reference: ProjectAssetReference): Promise<string | undefined> => {
    const target = assetInCollection(reference);
    const information = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (information === undefined) return undefined;
    if (!information.isFile() || await realpath(target) !== target) {
      throw new Error(`Project Asset ${reference.path} must be a regular file in the Project Asset collection.`);
    }
    return target;
  };
  return {
    ...nodeMediaLibraryFile(directory),
    async scan() {
      const { manifests, candidates } = await scanDirectoryFiles(directory);
      const claimed = new Set<string>();
      const mediaEntries = await Promise.all(manifests.map(path => mediaCatalogEntry(root, path, options.files, claimed)));
      const productionFiles = candidates.filter(path => !claimed.has(portable(relative(root, path))));
      const productionEntries = await Promise.all(productionFiles.map(path => productionCatalogEntry(root, path, options.files)));
      return [...mediaEntries, ...productionEntries].sort((a, b) => a.reference.path.localeCompare(b.reference.path));
    },
    async open(reference) {
      const target = manifest(reference);
      return readDocument(options.files, portable(relative(root, target))).document;
    },
    async renameAsset(reference, displayName) {
      const target = await editableFile(reference);
      if (target === undefined) throw new Error(`Project Asset ${reference.path} does not exist.`);
      if (!reference.path.endsWith(".media.json")) {
        // Standalone production assets derive their name from their file path; rename requires moving references.
        throw new Error(`Standalone production asset ${reference.path} cannot be renamed in place.`);
      }
      const contents = await readFile(target, "utf8");
      const document = parseMediaAssetDocument(contents);
      if (document.media.displayName === displayName) return false;
      const staging = await mkdtemp(join(dirname(target), ".hypit-media-rename-"));
      const staged = join(staging, "manifest");
      try {
        await writeFile(staged, serializeMediaAssetDocument({ ...document, media: { ...document.media, displayName } }), { flag: "wx" });
        if (await editableFile(reference) !== target || await readFile(target, "utf8") !== contents) {
          throw new Error(`Media Asset ${reference.path} changed during rename.`);
        }
        await rename(staged, target);
      } finally { await rm(staging, { recursive: true, force: true }); }
      return true;
    },
    async reinterpretAsset(reference, patch) {
      const target = await editableFile(reference);
      if (target === undefined) throw new Error(`Media Asset ${reference.path} does not exist.`);
      const contents = await readFile(target, "utf8");
      const document = parseMediaAssetDocument(contents);
      const current = document.media.interpretation;
      const hasPicturePatch = patch.colorPreset !== undefined
        || patch.colorPrimaries !== undefined
        || patch.colorTransfer !== undefined
        || patch.colorMatrix !== undefined
        || patch.colorRange !== undefined
        || patch.alphaMode !== undefined
        || patch.rotationDegrees !== undefined
        || patch.sampleAspectRatio !== undefined;
      let nextPicture = current.picture;
      if (hasPicturePatch) {
        if (current.picture === undefined) {
          throw new Error(`Media Asset ${reference.path} has no Picture stream to reinterpret.`);
        }
        const presetColor = patch.colorPreset === undefined ? undefined : picturePresetColorSpace(patch.colorPreset);
        const curPic = current.picture.interpretation.picture;
        const nextMatrix = patch.colorMatrix ?? curPic.colorMatrix;
        const nextRange = patch.colorRange ?? (nextMatrix === "rgb" ? "full" : curPic.colorRange);
        nextPicture = {
          ...current.picture,
          interpretation: {
            ...current.picture.interpretation,
            ...(patch.rotationDegrees === undefined ? {} : { rotationDegrees: patch.rotationDegrees }),
            ...(patch.sampleAspectRatio === undefined ? {} : { sampleAspectRatio: structuredClone(patch.sampleAspectRatio) }),
            picture: {
              ...curPic,
              colorPrimaries: patch.colorPrimaries ?? presetColor?.colorPrimaries ?? curPic.colorPrimaries,
              colorTransfer: patch.colorTransfer ?? presetColor?.colorTransfer ?? curPic.colorTransfer,
              colorMatrix: nextMatrix,
              colorRange: nextRange,
              alphaMode: patch.alphaMode ?? curPic.alphaMode,
            },
          },
        };
      }
      let nextAudio = current.audio;
      if (patch.audioStreamIndex !== undefined) {
        const selected = resolveMediaAudioStream(current, patch.audioStreamIndex);
        if (selected === undefined) {
          const available = (current.audioStreams ?? (current.audio ? [current.audio] : []))
            .map(s => s.streamIndex).join(", ");
          throw new Error(`Media Asset ${reference.path} has no audio stream ${patch.audioStreamIndex}${available ? ` (available: ${available})` : ""}.`);
        }
        nextAudio = structuredClone(selected);
      }
      const nextInterpretation: MediaInterpretation = {
        ...(current.domain === undefined ? {} : { domain: current.domain }),
        ...(nextPicture === undefined ? {} : { picture: nextPicture }),
        ...(nextAudio === undefined ? {} : { audio: nextAudio }),
        ...(current.audioStreams === undefined ? {} : { audioStreams: current.audioStreams }),
      };
      verifyMediaInterpretation(nextInterpretation);
      const nextSerialized = serializeMediaAssetDocument({
        ...document,
        media: { ...document.media, interpretation: nextInterpretation },
      });
      if (nextSerialized === contents) return false;
      const staging = await mkdtemp(join(dirname(target), ".hypit-media-reinterpret-"));
      const staged = join(staging, "manifest");
      try {
        await writeFile(staged, nextSerialized, { flag: "wx" });
        if (await editableFile(reference) !== target || await readFile(target, "utf8") !== contents) {
          throw new Error(`Media Asset ${reference.path} changed during reinterpret.`);
        }
        await rename(staged, target);
      } finally { await rm(staging, { recursive: true, force: true }); }
      return true;
    },
    async stageAssetRemoval(reference) {
      const target = await editableFile(reference);
      if (target === undefined) return undefined;
      let companion: string | undefined;
      if (reference.path.endsWith(".media.json")) {
        try {
          const document = parseMediaAssetDocument(await readFile(target, "utf8"));
          const candidate = resolve(dirname(target), document.media.file.path);
          const candidateInfo = await lstat(candidate).catch(() => undefined);
          if (candidateInfo?.isFile() === true && await realpath(candidate) === candidate) {
            const relFromDir = relative(directory, candidate);
            if (relFromDir !== "" && relFromDir !== ".." && !relFromDir.startsWith(`..${sep}`)) {
              const { manifests } = await scanDirectoryFiles(directory);
              let shared = false;
              for (const other of manifests) {
                if (other === target) continue;
                try {
                  const otherDoc = parseMediaAssetDocument(await readFile(other, "utf8"));
                  if (resolve(dirname(other), otherDoc.media.file.path) === candidate) {
                    shared = true;
                    break;
                  }
                } catch {
                  // Ignore unreadable sibling manifests when checking primary file sharing.
                }
              }
              if (!shared) companion = candidate;
            }
          }
        } catch {
          // If the manifest is malformed, still allow removing the manifest file itself.
        }
      }
      const staging = await mkdtemp(join(dirname(target), ".hypit-asset-remove-"));
      const staged = join(staging, "asset");
      const stagedCompanion = companion === undefined ? undefined : join(staging, "media");
      let movedCompanion = false;
      try {
        await rename(target, staged);
        if (companion !== undefined && stagedCompanion !== undefined) {
          await rename(companion, stagedCompanion);
          movedCompanion = true;
        }
      } catch (error) {
        if (movedCompanion && companion !== undefined && stagedCompanion !== undefined) {
          await link(stagedCompanion, companion).catch(() => undefined);
        }
        await link(staged, target).catch(() => undefined);
        await rm(staging, { recursive: true, force: true });
        throw error;
      }
      const pruneEmptyParents = async (startDir: string) => {
        let current = startDir;
        while (current !== directory && current.startsWith(directory + sep)) {
          const remaining = await readdir(current).catch(() => undefined);
          if (remaining === undefined || remaining.length > 0) break;
          try { await rmdir(current); } catch { break; }
          current = dirname(current);
        }
      };
      const discard = async () => {
        await rm(staging, { recursive: true, force: true });
        await pruneEmptyParents(dirname(target));
      };
      return {
        async restore() {
          if (movedCompanion && companion !== undefined && stagedCompanion !== undefined) {
            await link(stagedCompanion, companion);
          }
          await link(staged, target);
          await rm(staging, { recursive: true, force: true });
        },
        discard,
      };
    },
    async resolveMedia(reference, files = options.files): Promise<ResolvedMedia> {
      const target = manifest(reference);
      const { document, path } = readDocument(files, portable(relative(root, target)));
      return await resolveMediaAssetMedia(document, ({ mediaType }) => {
        let resolved: ReturnType<ProjectMediaFiles["resolve"]>;
        try { resolved = files.resolve(primaryPath(path, document)); }
        catch (error) {
          if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new ProjectMediaFileMissing(reference, document.media.file.path);
          throw error;
        }
        const { address, size } = resolved;
        return { address, size, mediaType };
      });
    },
    async resolveAsset(reference, files = options.files): Promise<ResolvedProjectAsset> {
      const target = assetInCollection(reference);
      const rel = portable(relative(root, target));
      if (rel.endsWith(".media.json")) {
        const { document, path, version: manifestVersion } = readDocument(files, rel);
        const primary = primaryPath(path, document);
        let resolved: ReturnType<ProjectMediaFiles["resolve"]>;
        try { resolved = files.resolve(primary); }
        catch (error) {
          if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new ProjectMediaFileMissing(reference, document.media.file.path);
          throw error;
        }
        const picture = document.media.interpretation.picture;
        const kind = picture === undefined ? "audio" : picture.kind === "constant" ? "image" : "video";
        return {
          kind,
          reference: { path: rel },
          address: resolved.address,
          mediaType: document.media.file.mediaType,
          size: resolved.size,
          version: JSON.stringify([manifestVersion, resolved.version]),
        };
      }
      const classified = classifyProductionAssetFile(target);
      if (classified === undefined) {
        throw new Error(`Project Asset ${reference.path} is not a supported asset file.`);
      }
      let resolved: ReturnType<ProjectMediaFiles["resolve"]>;
      try { resolved = files.resolve(rel); }
      catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new ProjectMediaFileMissing(reference, rel);
        throw error;
      }
      return {
        kind: classified.kind,
        reference: { path: rel },
        address: resolved.address,
        mediaType: classified.mediaType,
        size: resolved.size,
        version: resolved.version,
      };
    },
  };
}
