import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { copyFile, link, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  defaultMediaSelection,
  inferAudiovisualMediaType,
  isAudiovisualMediaType,
  mediaFileExtension,
  normalizeMediaType,
  type MediaInspection,
} from "../../../index.js";
import {
  type MediaAdoptionContext,
  type MediaAssetReference,
  type ProjectAssetReference,
  verifyMediaAssetReference,
  verifyProjectAssetReference,
} from "../../index.js";
import { adoptMediaFile, type AdoptMediaFileResult } from "../../node/index.js";
import {
  ProjectAssetService,
  type AdoptLibraryProjectAssetRequest,
  type AdoptLibraryProjectAssetResult,
  type AdoptProjectStreamRequest,
  type AdoptProjectStreamResult,
  type ProjectAssetCatalog,
  type ProjectAssetKind,
  type ProjectMediaProxyOptions,
  type ProjectMediaProxies,
  type ProjectMediaRemuxExecutor,
  type ProjectMediaRenditions,
  type ProjectMediaViewExecutor,
  type ProjectMediaViews,
} from "../index.js";
import { ensureProjectMediaFolder, moveProjectMediaAsset, requireProjectMediaFolder } from "../library.js";
import { classifyProductionAssetFile } from "./asset-parsers.js";
import {
  createNodeProjectAssetCollection,
  defaultProjectAssetsDirectory,
  type NodeProjectAssetCollectionOptions,
} from "./collection.js";
import { NodeProjectMediaProxies } from "./proxies.js";
import { NodeProjectMediaRenditions } from "./renditions.js";
import { NodeProjectMediaViews } from "./views.js";

/** A source a caller named that the Media Executor could not inspect as the declared media type. */
class MediaAdoptionRejected extends Error {
  readonly category = "invalid-request";
  readonly code: string;
  constructor(message: string, code = "media-rejected") {
    super(message);
    this.code = code;
  }
}

/** The Media Executor step a ProjectHost binds for AV adoption: inspect a local file of a declared media type. */
export type ProjectMediaInspector = (path: string, mediaType: string, signal?: AbortSignal) => Promise<MediaInspection>;

type NodeProjectAssetServiceOptions = NodeProjectAssetCollectionOptions & {
  readonly previews?: ProjectMediaViewExecutor;
  readonly proxies?: ProjectMediaProxyOptions;
  readonly remux?: ProjectMediaRemuxExecutor;
  readonly inspect?: ProjectMediaInspector;
};

/**
 * Adopt a local AV file into Project Assets. The caller names the source and its media type, and either a library
 * folder and display name or a manifest path.
 */
export type AdoptProjectMediaRequest = {
  readonly sourcePath: string;
  readonly sourceName?: string;
  readonly mediaType: string;
  readonly folder?: string;
  /** Optional ordinary virtual folder name in `assets/library.json` (created at root if absent; ignored when `folder` ID is given). */
  readonly folderName?: string | null;
  readonly displayName?: string;
  readonly target?: MediaAssetReference;
  readonly filePolicy?: "copy" | "link";
  /** When `target` already exists and is available, reuse it idempotently; self-heals a partial dedicated directory when its manifest is absent. */
  readonly reuseIfPresent?: boolean;
};

export type AdoptProjectMediaResult = AdoptMediaFileResult & {
  readonly reference: MediaAssetReference;
  readonly reused?: boolean;
  readonly catalog: ProjectAssetCatalog;
};

/** Adopt a non-AV production asset (.cube, font, .lottie.json, .glb/.gltf, .json/.csv/.srt/.vtt) without ffprobe. */
export type AdoptProjectAssetRequest = {
  readonly sourcePath: string;
  readonly sourceName?: string;
  readonly folder?: string;
  /** Optional ordinary virtual folder name in `assets/library.json` (created at root if absent; ignored when `folder` ID is given). */
  readonly folderName?: string | null;
  readonly target?: ProjectAssetReference;
  readonly filePolicy?: "copy" | "link";
  readonly reuseIfPresent?: boolean;
};

export type AdoptProjectAssetResult = {
  readonly kind: ProjectAssetKind;
  readonly reference: ProjectAssetReference;
  readonly assetPath: string;
  readonly reused?: boolean;
  readonly catalog: ProjectAssetCatalog;
};

function portable(path: string): string {
  return path.split(sep).join("/");
}

function inside(root: string, target: string, subject: string): string {
  const local = relative(root, target);
  if (local === "" || local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local)) {
    throw new Error(`${subject} leaves the Project Asset collection.`);
  }
  return target;
}

function sourceFileName(sourcePath: string, sourceName?: string): string {
  const requested = sourceName ?? basename(sourcePath);
  const name = requested.replaceAll("\\", "/").split("/").at(-1) ?? "";
  if (name.length === 0 || name === "." || name === "..") {
    throw new Error("Project Asset adoption requires a source filename.");
  }
  return name;
}

function safeStem(value: string): string {
  const normalized = value.normalize("NFKD")
    .replace(/[^A-Za-z0-9._-]+/gu, "-")
    .replace(/^[._-]+|[._-]+$/gu, "");
  const stem = normalized.length === 0 ? "asset" : normalized;
  return (/^[A-Za-z]/u.test(stem) ? stem : `asset-${stem}`).slice(0, 128);
}

function safeFileName(value: string, extensionOverride?: string): string {
  const extension = extensionOverride ?? extname(value).toLowerCase().replace(/[^a-z0-9.]+/gu, "");
  const stemSource = extensionOverride !== undefined && value.toLowerCase().endsWith(extensionOverride)
    ? value.slice(0, -extensionOverride.length)
    : parse(value).name;
  return `${safeStem(stemSource)}${extension}`;
}

function sanitizeOptionalName(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw.replaceAll("\\", "/").split("/").at(-1)?.trim() ?? "";
  if (cleaned.length === 0 || cleaned === "." || cleaned === "..") return undefined;
  return cleaned;
}

function classifyStreamAdoption(request: AdoptProjectStreamRequest):
  | { readonly category: "audiovisual"; readonly mediaType: string; readonly sourceName: string }
  | { readonly category: "production"; readonly kind: ProjectAssetKind; readonly extension: string; readonly sourceName: string } {
  const rawName = sanitizeOptionalName(request.sourceName);
  const declared = request.mediaType === undefined ? undefined : normalizeMediaType(request.mediaType);

  if (rawName !== undefined) {
    const prod = classifyProductionAssetFile(rawName);
    if (prod !== undefined) {
      return { category: "production", kind: prod.kind, extension: prod.extension, sourceName: rawName };
    }
  }

  const inferredAv = rawName === undefined ? undefined : inferAudiovisualMediaType(rawName);
  const declaredAv = declared !== undefined && isAudiovisualMediaType(declared) ? declared : undefined;
  const avMediaType = declaredAv ?? inferredAv;
  if (avMediaType !== undefined) {
    const ext = mediaFileExtension(avMediaType);
    const hasExt = rawName !== undefined && extname(rawName).length > 0;
    if (!hasExt && ext === undefined) {
      throw new MediaAdoptionRejected(`Unsupported audiovisual media type ${avMediaType}.`);
    }
    const sourceName = rawName === undefined
      ? `asset.${ext!}`
      : hasExt ? rawName : `${rawName}.${ext!}`;
    return { category: "audiovisual", mediaType: avMediaType, sourceName };
  }

  if (declared !== undefined) {
    const ext = mediaFileExtension(declared);
    if (ext !== undefined) {
      const candidate = rawName === undefined
        ? `asset.${ext}`
        : extname(rawName).length > 0 ? rawName : `${rawName}.${ext}`;
      const prod = classifyProductionAssetFile(candidate);
      if (prod !== undefined) {
        return { category: "production", kind: prod.kind, extension: prod.extension, sourceName: candidate };
      }
    }
    throw new MediaAdoptionRejected(`Unsupported asset media type ${declared}.`);
  }

  throw new MediaAdoptionRejected(
    rawName !== undefined
      ? `Unsupported asset file ${rawName}.`
      : "Stream asset adoption requires a supported sourceName or mediaType.",
  );
}

function safeLibraryAssetId(id: string): string {
  const cleaned = id.trim().replaceAll(/[^A-Za-z0-9._-]+/gu, "_").replaceAll(/^\.+|\.+$/gu, "");
  return cleaned.length > 0 ? cleaned : "asset";
}

function safeLibraryAssetFileName(name: string): string {
  const cleaned = name.trim().replaceAll(/[/\\]/gu, "_").replaceAll(/^\.+$/gu, "");
  return cleaned.length > 0 ? cleaned : "file.bin";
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

async function exists(path: string): Promise<boolean> {
  return await stat(path).then(() => true, () => false);
}

/** Node facet of the one Project Asset Service owned by a ProjectHost. */
export class NodeProjectAssetService extends ProjectAssetService {
  override readonly views: ProjectMediaViews | undefined;
  override readonly proxies: ProjectMediaProxies | undefined;
  override readonly renditions: ProjectMediaRenditions;
  readonly #root: string;
  readonly #directory: string;
  readonly #inspect: ProjectMediaInspector | undefined;

  constructor(options: NodeProjectAssetServiceOptions) {
    super(createNodeProjectAssetCollection(options));
    this.#root = resolve(options.root);
    this.#directory = inside(this.#root, resolve(this.#root, options.directory ?? defaultProjectAssetsDirectory), "Project Asset collection");
    this.#inspect = options.inspect;
    this.views = options.previews === undefined ? undefined
      : new NodeProjectMediaViews(this, options.previews);
    this.proxies = options.proxies === undefined ? undefined
      : new NodeProjectMediaProxies(this, options.proxies);
    this.renditions = new NodeProjectMediaRenditions(this, this.proxies, options.remux);
  }

  async #mediaTarget(request: AdoptProjectMediaRequest, sourceName: string): Promise<MediaAssetReference> {
    if (request.target !== undefined) {
      verifyMediaAssetReference(request.target);
      const path = resolve(this.#root, request.target.path);
      inside(this.#directory, path, `Media Asset ${request.target.path}`);
      return { path: portable(relative(this.#root, path)) };
    }
    const stem = safeStem(parse(sourceName).name);
    for (let suffix = 1; ; suffix += 1) {
      const name = suffix === 1 ? stem : `${stem}-${suffix}`;
      const path = resolve(this.#directory, name, `${name}.media.json`);
      if (!await exists(path) && !await exists(dirname(path))) {
        return { path: portable(relative(this.#root, path)) };
      }
    }
  }

  async #productionTarget(request: AdoptProjectAssetRequest, sourceName: string, extension: string): Promise<ProjectAssetReference> {
    if (request.target !== undefined) {
      verifyProjectAssetReference(request.target);
      const path = resolve(this.#root, request.target.path);
      inside(this.#directory, path, `Project Asset ${request.target.path}`);
      return { path: portable(relative(this.#root, path)) };
    }
    const baseFile = safeFileName(sourceName, extension);
    const stem = baseFile.slice(0, -extension.length);
    for (let suffix = 1; ; suffix += 1) {
      const fileName = suffix === 1 ? baseFile : `${stem}-${suffix}${extension}`;
      const path = resolve(this.#directory, fileName);
      if (!await exists(path)) {
        return { path: portable(relative(this.#root, path)) };
      }
    }
  }

  adopt(request: AdoptProjectMediaRequest, context: MediaAdoptionContext = {}): Promise<AdoptProjectMediaResult> {
    const inspect = this.#inspect;
    if (inspect === undefined) return Promise.reject(new Error("This Project has no Media Executor for adoption."));
    return this.serializeWrite(async () => {
      context.signal?.throwIfAborted();
      const sourceName = sourceFileName(request.sourcePath, request.sourceName);
      const reference = await this.#mediaTarget(request, sourceName);
      const assetPath = resolve(this.#root, reference.path);

      if (request.reuseIfPresent === true && request.target !== undefined) {
        const currentCatalog = await this.refresh();
        const existing = currentCatalog.entries.find(
          item => item.reference.path === reference.path && item.state === "available",
        );
        if (existing !== undefined) {
          const document = await this.open(reference);
          const mediaPath = resolve(dirname(assetPath), document.media.file.path);
          return { assetPath, mediaPath, document, reference, reused: true, catalog: currentCatalog };
        }
        const leafDir = dirname(assetPath);
        if (leafDir !== this.#directory && await exists(leafDir)) {
          const entries = await readdir(leafDir).catch(() => [] as string[]);
          const hasOtherManifest = entries.some(name => name.endsWith(".media.json") && join(leafDir, name) !== assetPath);
          if (!hasOtherManifest) {
            await rm(leafDir, { recursive: true, force: true });
          }
        }
      }

      const folderName = request.folder === undefined
        && request.folderName !== undefined && request.folderName !== null && request.folderName.trim().length > 0
        ? request.folderName.trim()
        : undefined;
      const placement = request.folder !== undefined
        ? { kind: "id" as const, folder: request.folder, library: await this.readLibrary() }
        : folderName !== undefined
          ? { kind: "name" as const, folderName, library: await this.readLibrary() }
          : undefined;
      if (placement?.kind === "id") requireProjectMediaFolder(placement.library.document.root, placement.folder);

      const result = await adoptMediaFile({
        sourcePath: request.sourcePath,
        assetPath,
        mediaType: request.mediaType,
        filePolicy: request.filePolicy ?? "copy",
        mediaFile: safeFileName(sourceName),
        displayName: request.displayName ?? request.sourceName ?? sourceName,
      }, {
        inspect: async (path, step) => {
          try { return await inspect(path, request.mediaType, step.signal); }
          catch (error) { throw new MediaAdoptionRejected(error instanceof Error ? error.message : String(error)); }
        },
        select: inspection => defaultMediaSelection(inspection, request.mediaType),
      }, context);
      let revision: string | undefined;
      if (placement !== undefined) {
        const { library } = placement;
        try {
          if (placement.kind === "id") {
            if (moveProjectMediaAsset(library.document.root, reference, placement.folder)) {
              revision = await this.writeLibrary(library);
            }
          } else {
            const { id: folderId, created } = ensureProjectMediaFolder(library.document.root, placement.folderName, null);
            const moved = moveProjectMediaAsset(library.document.root, reference, folderId);
            if (created || moved) revision = await this.writeLibrary(library);
          }
        } catch (error) {
          await this.refresh();
          const label = placement.kind === "id" ? placement.folder : placement.folderName;
          throw new Error(`Asset was adopted at ${reference.path}, but could not be placed in folder ${label}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        }
      }
      const catalog = await this.refresh();
      if (revision !== undefined) this.publishLibrary(revision);
      return { ...result, reference, reused: false, catalog };
    });
  }

  adoptAsset(request: AdoptProjectAssetRequest): Promise<AdoptProjectAssetResult> {
    return this.serializeWrite(async () => {
      const source = resolve(request.sourcePath);
      const sourceInfo = await stat(source).catch(() => undefined);
      if (sourceInfo?.isFile() !== true) throw new Error(`Project Asset adoption source ${source} is not a readable file.`);
      const sourceName = sourceFileName(source, request.sourceName);
      const classified = classifyProductionAssetFile(sourceName);
      if (classified === undefined) {
        throw new MediaAdoptionRejected(`Unsupported production asset file ${sourceName}.`);
      }
      const reference = await this.#productionTarget(request, sourceName, classified.extension);
      const destination = resolve(this.#root, reference.path);

      if (request.reuseIfPresent === true && request.target !== undefined) {
        const currentCatalog = await this.refresh();
        const existing = currentCatalog.entries.find(
          item => item.reference.path === reference.path && item.state === "available",
        );
        if (existing !== undefined) {
          return { kind: classified.kind, reference, assetPath: destination, reused: true, catalog: currentCatalog };
        }
      }

      const folderName = request.folder === undefined
        && request.folderName !== undefined && request.folderName !== null && request.folderName.trim().length > 0
        ? request.folderName.trim()
        : undefined;
      const placement = request.folder !== undefined
        ? { kind: "id" as const, folder: request.folder, library: await this.readLibrary() }
        : folderName !== undefined
          ? { kind: "name" as const, folderName, library: await this.readLibrary() }
          : undefined;
      if (placement?.kind === "id") requireProjectMediaFolder(placement.library.document.root, placement.folder);

      const policy = request.filePolicy ?? "copy";
      if (policy === "copy" && destination !== source) {
        if (await exists(destination)) throw new Error(`Project Asset destination ${destination} already exists.`);
        await mkdir(dirname(destination), { recursive: true });
        const temporaryDir = await mkdtemp(join(dirname(destination), ".hypit-asset-adopt-"));
        const temporary = join(temporaryDir, basename(destination));
        try {
          await copyFile(source, temporary);
          await link(temporary, destination);
        } finally {
          await rm(temporaryDir, { recursive: true, force: true });
        }
      } else if (policy === "link" && destination !== source) {
        throw new Error("Linked production asset adoption requires the source file to reside at the target path inside assets/.");
      }
      let revision: string | undefined;
      if (placement !== undefined) {
        const { library } = placement;
        if (placement.kind === "id") {
          if (moveProjectMediaAsset(library.document.root, reference, placement.folder)) {
            revision = await this.writeLibrary(library);
          }
        } else {
          const { id: folderId, created } = ensureProjectMediaFolder(library.document.root, placement.folderName, null);
          const moved = moveProjectMediaAsset(library.document.root, reference, folderId);
          if (created || moved) revision = await this.writeLibrary(library);
        }
      }
      const catalog = await this.refresh();
      if (revision !== undefined) this.publishLibrary(revision);
      return { kind: classified.kind, reference, assetPath: destination, reused: false, catalog };
    });
  }

  /**
   * Neutral streaming adoption primitive for any supported audiovisual media or production asset.
   * Stages bytes on the same filesystem inside `assets/.hypit-stream-*` for instant CoW/link commit,
   * then routes audiovisual files through `adopt` (`ffprobe` + `.media.json`) and non-AV files through `adoptAsset`.
   */
  override async adoptStream(
    request: AdoptProjectStreamRequest,
    context: MediaAdoptionContext = {},
  ): Promise<AdoptProjectStreamResult> {
    context.signal?.throwIfAborted();
    const classified = classifyStreamAdoption(request);
    if (classified.category === "audiovisual" && this.#inspect === undefined) {
      throw new Error("This Project has no Media Executor for adoption.");
    }

    if (request.reuseIfPresent === true && request.target !== undefined) {
      const targetReference = classified.category === "audiovisual"
        ? await this.#mediaTarget({
          sourcePath: classified.sourceName,
          mediaType: classified.mediaType,
          target: request.target,
        }, classified.sourceName)
        : await this.#productionTarget({
          sourcePath: classified.sourceName,
          target: request.target,
        }, classified.sourceName, classified.extension);
      const currentCatalog = await this.observe();
      const existing = currentCatalog.entries.find(
        item => item.reference.path === targetReference.path && item.state === "available",
      );
      if (existing !== undefined && existing.state === "available") {
        return {
          kind: existing.kind,
          reference: existing.reference,
          reused: true,
          catalog: currentCatalog,
        };
      }
    }

    await mkdir(this.#directory, { recursive: true });
    const stagingDir = await mkdtemp(join(this.#directory, ".hypit-stream-"));
    const stagedName = classified.category === "production"
      ? safeFileName(classified.sourceName, classified.extension)
      : safeFileName(classified.sourceName);
    const stagedPath = join(stagingDir, stagedName);
    try {
      await pipeline(
        request.bytes,
        createWriteStream(stagedPath, { flags: "wx" }),
        context.signal === undefined ? {} : { signal: context.signal },
      );
      const info = await stat(stagedPath);
      if (info.size === 0) {
        throw new MediaAdoptionRejected(`Uploaded file ${classified.sourceName} is empty.`, "empty-media");
      }
      context.signal?.throwIfAborted();
      if (classified.category === "audiovisual") {
        const adopted = await this.adopt({
          sourcePath: stagedPath,
          sourceName: classified.sourceName,
          mediaType: classified.mediaType,
          ...(request.target === undefined ? {} : { target: request.target }),
          ...(request.folder === undefined ? {} : { folder: request.folder }),
          ...(request.folderName === undefined ? {} : { folderName: request.folderName }),
          ...(request.displayName === undefined ? {} : { displayName: request.displayName }),
          ...(request.reuseIfPresent === undefined ? {} : { reuseIfPresent: request.reuseIfPresent }),
          filePolicy: "copy",
        }, context);
        const entry = adopted.catalog.entries.find(
          item => item.reference.path === adopted.reference.path && item.state !== "invalid",
        );
        const fallbackKind: ProjectAssetKind = classified.mediaType.startsWith("image/")
          ? "image"
          : classified.mediaType.startsWith("video/")
            ? "video"
            : "audio";
        return {
          kind: entry !== undefined && entry.state !== "invalid" ? entry.kind : fallbackKind,
          reference: adopted.reference,
          reused: adopted.reused === true,
          catalog: adopted.catalog,
        };
      }
      const adopted = await this.adoptAsset({
        sourcePath: stagedPath,
        sourceName: classified.sourceName,
        ...(request.target === undefined ? {} : { target: request.target }),
        ...(request.folder === undefined ? {} : { folder: request.folder }),
        ...(request.folderName === undefined ? {} : { folderName: request.folderName }),
        ...(request.reuseIfPresent === undefined ? {} : { reuseIfPresent: request.reuseIfPresent }),
        filePolicy: "copy",
      });
      return {
        kind: adopted.kind,
        reference: adopted.reference,
        reused: adopted.reused === true,
        catalog: adopted.catalog,
      };
    } finally {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Idempotently adopt a Global Library asset into `<project>/assets/library/<safeId>/` with display-name
   * collision deduplication, self-healing of partial prior copies, and first-time placement into an ordinary
   * virtual folder (default `"Library"`). Reused assets keep whatever folder the user placed them in.
   */
  override adoptLibraryAsset(
    request: AdoptLibraryProjectAssetRequest,
    context: MediaAdoptionContext = {},
  ): Promise<AdoptLibraryProjectAssetResult> {
    return this.serializeWrite(async () => {
      context.signal?.throwIfAborted();
      const source = resolve(request.sourcePath);
      const sourceInfo = await stat(source).catch(() => undefined);
      if (sourceInfo?.isFile() !== true) {
        throw new Error(`Project Library Asset adoption source ${source} is not a readable file.`);
      }
      const safeId = safeLibraryAssetId(request.id);
      const safeFile = safeLibraryAssetFileName(request.sourceName);
      const inferredAv = inferAudiovisualMediaType(safeFile) ?? inferAudiovisualMediaType(source);
      const explicitAv = request.mediaType !== undefined && isAudiovisualMediaType(request.mediaType)
        ? normalizeMediaType(request.mediaType)
        : undefined;
      const avMediaType = inferredAv ?? explicitAv;
      const isAudiovisual = avMediaType !== undefined;

      let targetPath: string;
      if (isAudiovisual) {
        if (this.#inspect === undefined) {
          throw new Error("This Project has no Media Executor for audiovisual library asset adoption.");
        }
        targetPath = `assets/library/${safeId}/${safeId}.media.json`;
      } else {
        const classified = classifyProductionAssetFile(safeFile);
        if (classified === undefined) {
          throw new MediaAdoptionRejected(`Unsupported library asset file ${safeFile}.`);
        }
        targetPath = `assets/library/${safeId}/${safeFile}`;
      }

      const reference: ProjectAssetReference = { path: targetPath };
      const targetAbsolute = inside(this.#directory, resolve(this.#root, targetPath), `Library Asset ${targetPath}`);

      const currentCatalog = await this.refresh();
      const existing = currentCatalog.entries.find(
        item => item.reference.path === targetPath && item.state === "available",
      );
      if (existing !== undefined) {
        return {
          reference: existing.reference,
          reused: true,
          catalog: currentCatalog,
        };
      }

      const folderName = request.folderName === undefined ? "Library" : request.folderName;
      const library = folderName !== null && folderName.trim().length > 0 ? await this.readLibrary() : undefined;

      // Self-heal partial or broken prior adoption inside this asset's dedicated `assets/library/<safeId>/` folder.
      const dedicatedDir = inside(this.#directory, resolve(this.#directory, "library", safeId), `Library Asset ${safeId}`);
      if (await exists(dedicatedDir)) {
        await rm(dedicatedDir, { recursive: true, force: true });
      }

      const existingDisplayNames = new Set(
        currentCatalog.entries.flatMap(item => item.state === "available" ? [item.displayName] : []),
      );
      const preferredName = request.displayName?.trim() || request.sourceName;
      const displayName = deduplicateDisplayName(preferredName, existingDisplayNames);

      if (isAudiovisual) {
        const inspect = this.#inspect!;
        await adoptMediaFile({
          sourcePath: source,
          assetPath: targetAbsolute,
          mediaType: avMediaType,
          filePolicy: "copy",
          mediaFile: safeFileName(safeFile),
          displayName,
        }, {
          inspect: async (path, step) => {
            try { return await inspect(path, avMediaType, step.signal); }
            catch (error) { throw new MediaAdoptionRejected(error instanceof Error ? error.message : String(error)); }
          },
          select: inspection => defaultMediaSelection(inspection, avMediaType),
        }, context);
      } else {
        await mkdir(dirname(targetAbsolute), { recursive: true });
        const temporaryDir = await mkdtemp(join(dirname(targetAbsolute), ".hypit-asset-adopt-"));
        const temporary = join(temporaryDir, basename(targetAbsolute));
        try {
          await copyFile(source, temporary);
          await link(temporary, targetAbsolute);
        } finally {
          await rm(temporaryDir, { recursive: true, force: true });
        }
      }

      let revision: string | undefined;
      if (library !== undefined && folderName !== null && folderName.trim().length > 0) {
        const { id: folderId, created } = ensureProjectMediaFolder(library.document.root, folderName, null);
        const moved = moveProjectMediaAsset(library.document.root, reference, folderId);
        if (created || moved) {
          revision = await this.writeLibrary(library);
        }
      }

      const catalog = await this.refresh();
      if (revision !== undefined) this.publishLibrary(revision);
      return { reference, reused: false, catalog };
    });
  }
}

export function openNodeProjectAssetService(options: NodeProjectAssetServiceOptions): NodeProjectAssetService {
  return new NodeProjectAssetService(options);
}
