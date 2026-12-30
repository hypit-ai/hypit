import { createWriteStream, existsSync, watch, type FSWatcher } from "node:fs";
import { constants, copyFile, mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  defaultMediaSelection,
  inferAudiovisualMediaType,
  interpretMedia,
  isAudiovisualMediaType,
  mediaFileExtension,
  normalizeMediaType,
  selectMediaStreams,
  type MediaInterpretation,
} from "../../../index.js";
import {
  normalizeAssetFolderPath,
  projectAssetOverridesFile,
  verifyProjectAssetReference,
  type MediaAdoptionContext,
  type ProjectAssetReference,
} from "../../index.js";
import {
  ProjectAssetService,
  type AdoptProjectFileRequest,
  type AdoptProjectFileResult,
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
import { classifyProductionAssetFile, splitAssetExtension } from "./asset-parsers.js";
import {
  createNodeProjectAssetCollection,
  defaultProjectAssetsDirectory,
  type NodeProjectAssetCollection,
  type NodeProjectAssetCollectionOptions,
} from "./collection.js";
import { ProjectAssetOverridesStore } from "./overrides-file.js";
import { ProjectMediaProbeCache, type ProjectMediaInspector } from "./probe-cache.js";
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

export type { ProjectMediaInspector };

export type NodeProjectAssetServiceOptions = Omit<NodeProjectAssetCollectionOptions, "probeCache" | "overrides"> & {
  readonly previews?: ProjectMediaViewExecutor;
  readonly proxies?: ProjectMediaProxyOptions;
  readonly remux?: ProjectMediaRemuxExecutor;
  readonly inspect?: ProjectMediaInspector;
  /** Disable fs.watch for `<project>/assets/` and `<project>/assets.json` (defaults to true). */
  readonly watch?: boolean;
};

/**
 * Adopt any local audiovisual media or production asset file into `<project>/assets/` as a bare file.
 */
export type AdoptProjectAssetRequest = {
  readonly sourcePath: string;
  readonly sourceName?: string;
  readonly mediaType?: string;
  /** Optional project-relative destination folder such as `assets/shots` (created if absent; ignored when `target` is given). */
  readonly folder?: string;
  /** Optional explicit project-relative destination path under `assets/`. */
  readonly target?: ProjectAssetReference;
  /** When `target` already exists and is available, reuse it idempotently without overwriting it. */
  readonly reuseIfPresent?: boolean;
};

export type AdoptProjectAssetResult = {
  readonly kind: ProjectAssetKind;
  readonly reference: ProjectAssetReference;
  readonly assetPath: string;
  readonly reused: boolean;
  readonly catalog: ProjectAssetCatalog;
};

export type AdoptProjectMediaRequest = AdoptProjectAssetRequest;
export type AdoptProjectMediaResult = AdoptProjectAssetResult;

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

function sanitizeOptionalName(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw.replaceAll("\\", "/").split("/").at(-1)?.trim().normalize("NFC") ?? "";
  if (cleaned.length === 0 || cleaned === "." || cleaned === "..") return undefined;
  const stripped = cleaned.replace(/[\p{Cc}]/gu, "").replace(/^\.+/u, "").trim();
  return stripped.length > 0 ? stripped : undefined;
}

function sourceFileName(sourcePath: string, sourceName?: string): string {
  const candidate = sanitizeOptionalName(sourceName) ?? sanitizeOptionalName(basename(sourcePath));
  if (candidate === undefined) {
    throw new Error("Project Asset adoption requires a valid filename.");
  }
  return candidate;
}

function safeReadableFileName(raw: string, extensionOverride?: string): string {
  const cleaned = sanitizeOptionalName(raw) ?? "asset";
  const { stem, extension } = splitAssetExtension(cleaned);
  const ext = extensionOverride ?? extension.toLowerCase();
  const safeStem = stem
    .replace(/[/\\:*?"<>|\p{Cc}]/gu, "-")
    .replace(/^\.+/u, "")
    .trim()
    .slice(0, 128);
  return `${safeStem.length > 0 ? safeStem : "asset"}${ext}`;
}

function classifyAdoptionInput(input: {
  readonly sourceName?: string;
  readonly mediaType?: string;
}):
  | { readonly category: "audiovisual"; readonly mediaType: string; readonly sourceName: string }
  | { readonly category: "production"; readonly kind: ProjectAssetKind; readonly extension: string; readonly sourceName: string } {
  const rawName = sanitizeOptionalName(input.sourceName);
  const declared = input.mediaType === undefined ? undefined : normalizeMediaType(input.mediaType);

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
      : "Asset adoption requires a supported filename or mediaType.",
  );
}

async function exists(path: string): Promise<boolean> {
  return await stat(path).then(() => true, () => false);
}

async function copyFileCow(source: string, destination: string): Promise<void> {
  try {
    await copyFile(source, destination, constants.COPYFILE_FICLONE);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EXDEV" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EINVAL" || code === "ENOSYS" || code === "EPERM") {
      await copyFile(source, destination);
      return;
    }
    throw error;
  }
}

function isHiddenWatchPath(filename: string | Buffer | null | undefined): boolean {
  if (typeof filename !== "string" || filename.length === 0) return false;
  const normalized = filename.replaceAll("\\", "/");
  return normalized.split("/").some(segment => segment.startsWith("."));
}

/** Node facet of the one Project Asset Service owned by a ProjectHost. */
export class NodeProjectAssetService extends ProjectAssetService {
  override readonly views: ProjectMediaViews | undefined;
  override readonly proxies: ProjectMediaProxies | undefined;
  override readonly renditions: ProjectMediaRenditions;
  readonly #root: string;
  readonly #directory: string;
  readonly #directoryName: string;
  readonly #files: NodeProjectAssetCollectionOptions["files"];
  readonly #inspect: ProjectMediaInspector | undefined;
  readonly #collection: NodeProjectAssetCollection;
  readonly #watchEnabled: boolean;
  #assetsWatcher: FSWatcher | undefined;
  #rootWatcher: FSWatcher | undefined;
  #debounceTimer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(options: NodeProjectAssetServiceOptions) {
    const root = resolve(options.root);
    const probeCache = new ProjectMediaProbeCache(root, options.inspect);
    const overrides = new ProjectAssetOverridesStore(root);
    const collection = createNodeProjectAssetCollection({
      ...options,
      root,
      probeCache,
      overrides,
    });
    super(collection);
    this.#root = root;
    this.#directoryName = options.directory ?? defaultProjectAssetsDirectory;
    this.#directory = inside(this.#root, resolve(this.#root, this.#directoryName), "Project Asset collection");
    this.#files = options.files;
    this.#inspect = options.inspect;
    this.#collection = collection;
    this.#watchEnabled = options.watch !== false;
    this.views = options.previews === undefined ? undefined
      : new NodeProjectMediaViews(this, options.previews);
    this.proxies = options.proxies === undefined ? undefined
      : new NodeProjectMediaProxies(this, options.proxies);
    this.renditions = new NodeProjectMediaRenditions(this, this.proxies, options.remux);
    if (this.#watchEnabled) {
      this.#startWatchers();
    }
  }

  override async refresh(options?: { readonly onlyIfChanged?: boolean }) {
    this.#watchAssetsDirectory();
    const result = await super.refresh(options);
    this.#watchAssetsDirectory();
    return result;
  }

  #startWatchers(): void {
    this.#watchAssetsDirectory();
    try {
      this.#rootWatcher = watch(this.#root, (_event, filename) => {
        if (this.#closed) return;
        if (filename === null || filename === this.#directoryName) {
          this.#watchAssetsDirectory();
          this.#scheduleRefresh();
        } else if (filename === projectAssetOverridesFile) {
          this.#scheduleRefresh();
        }
      });
      this.#rootWatcher.on("error", () => { /* Ignore best-effort watcher errors */ });
    } catch {
      // Root directory watcher is best-effort.
    }
  }

  #watchAssetsDirectory(): void {
    if (!this.#watchEnabled || this.#assetsWatcher !== undefined || this.#closed) return;
    if (!existsSync(this.#directory)) return;
    try {
      this.#assetsWatcher = watch(this.#directory, { recursive: true }, (_event, filename) => {
        if (this.#closed || isHiddenWatchPath(filename)) return;
        this.#scheduleRefresh();
      });
      this.#assetsWatcher.on("error", () => {
        this.#assetsWatcher?.close();
        this.#assetsWatcher = undefined;
      });
    } catch {
      // Platforms without recursive fs.watch fall back to explicit refresh().
    }
  }

  #scheduleRefresh(): void {
    if (this.#debounceTimer !== undefined) clearTimeout(this.#debounceTimer);
    this.#debounceTimer = setTimeout(() => {
      this.#debounceTimer = undefined;
      if (this.#closed) return;
      void this.refresh({ onlyIfChanged: true }).catch(() => undefined);
    }, 100);
  }

  override async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#debounceTimer !== undefined) {
      clearTimeout(this.#debounceTimer);
      this.#debounceTimer = undefined;
    }
    this.#assetsWatcher?.close();
    this.#assetsWatcher = undefined;
    this.#rootWatcher?.close();
    this.#rootWatcher = undefined;
    await super.close();
  }

  async #resolveDestination(request: {
    readonly target?: ProjectAssetReference;
    readonly folder?: string;
    readonly fileName: string;
  }): Promise<ProjectAssetReference> {
    if (request.target !== undefined) {
      verifyProjectAssetReference(request.target);
      const targetAbs = inside(this.#directory, resolve(this.#root, request.target.path), `Project Asset ${request.target.path}`);
      return { path: portable(relative(this.#root, targetAbs)) };
    }
    const baseDir = request.folder === undefined
      ? this.#directory
      : resolve(this.#root, normalizeAssetFolderPath(request.folder, "Asset folder"));
    if (baseDir !== this.#directory && !baseDir.startsWith(`${this.#directory}${sep}`)) {
      throw new Error(`Asset folder ${request.folder} is outside ${this.#directoryName}/.`);
    }
    const { stem, extension } = splitAssetExtension(request.fileName);
    for (let suffix = 1; ; suffix += 1) {
      const candidateName = suffix === 1 ? `${stem}${extension}` : `${stem} (${suffix})${extension}`;
      const candidateAbs = inside(this.#directory, resolve(baseDir, candidateName), `Project Asset ${candidateName}`);
      if (!await exists(candidateAbs)) {
        return { path: portable(relative(this.#root, candidateAbs)) };
      }
    }
  }

  async #commitFile(input: {
    readonly sourcePath: string;
    readonly targetReference: ProjectAssetReference;
    readonly classified: ReturnType<typeof classifyAdoptionInput>;
    readonly moveFromStaging?: boolean;
    readonly context: MediaAdoptionContext;
  }): Promise<{ readonly kind: ProjectAssetKind; readonly destination: string }> {
    const { sourcePath, targetReference, classified, context } = input;
    const destination = resolve(this.#root, targetReference.path);
    context.signal?.throwIfAborted();

    let probedInterpretation: MediaInterpretation | undefined;
    if (classified.category === "audiovisual") {
      const inspect = this.#inspect;
      if (inspect === undefined) {
        throw new Error("This Project has no Media Executor for adoption.");
      }
      context.progress?.({ stage: "inspect", source: sourcePath, target: destination });
      let inspection;
      try {
        inspection = await inspect(sourcePath, classified.mediaType, context.signal);
      } catch (error) {
        throw new MediaAdoptionRejected(error instanceof Error ? error.message : String(error));
      }
      context.signal?.throwIfAborted();
      context.progress?.({ stage: "interpret", source: sourcePath, target: destination });
      try {
        const selection = selectMediaStreams(inspection, defaultMediaSelection(inspection, classified.mediaType));
        probedInterpretation = interpretMedia({
          mediaType: classified.mediaType,
          inspection,
          selection,
        });
      } catch (error) {
        throw new MediaAdoptionRejected(error instanceof Error ? error.message : String(error));
      }
    }

    if (destination !== sourcePath) {
      if (await exists(destination)) {
        throw new Error(`Project Asset destination ${targetReference.path} already exists.`);
      }
      context.signal?.throwIfAborted();
      context.progress?.({ stage: "copy", source: sourcePath, target: destination });
      await mkdir(dirname(destination), { recursive: true });
      if (input.moveFromStaging === true) {
        await rename(sourcePath, destination);
      } else {
        const tempDir = await mkdtemp(join(dirname(destination), ".hypit-asset-adopt-"));
        const tempFile = join(tempDir, basename(destination));
        try {
          await copyFileCow(sourcePath, tempFile);
          context.signal?.throwIfAborted();
          await rename(tempFile, destination);
        } finally {
          await rm(tempDir, { recursive: true, force: true });
        }
      }
    }

    if (probedInterpretation !== undefined && classified.category === "audiovisual") {
      const resolved = this.#files.resolve(targetReference.path);
      await this.#collection.probeCache.record(
        targetReference.path,
        resolved.version,
        classified.mediaType,
        probedInterpretation,
      );
      await this.#collection.probeCache.flush();
      const picture = probedInterpretation.picture;
      const kind: ProjectAssetKind = picture === undefined ? "audio" : picture.kind === "constant" ? "image" : "video";
      context.progress?.({ stage: "complete", source: sourcePath, target: destination });
      return { kind, destination };
    }

    context.progress?.({ stage: "complete", source: sourcePath, target: destination });
    return {
      kind: classified.category === "production" ? classified.kind : "video",
      destination,
    };
  }

  adopt(request: AdoptProjectAssetRequest, context: MediaAdoptionContext = {}): Promise<AdoptProjectAssetResult> {
    return this.serializeWrite(async () => {
      context.signal?.throwIfAborted();
      const source = resolve(request.sourcePath);
      const sourceInfo = await stat(source).catch(() => undefined);
      if (sourceInfo?.isFile() !== true) {
        throw new Error(`Project Asset adoption source ${source} is not a readable file.`);
      }
      const rawName = sourceFileName(source, request.sourceName);
      const classified = classifyAdoptionInput({
        sourceName: rawName,
        ...(request.mediaType === undefined ? {} : { mediaType: request.mediaType }),
      });
      const fileName = safeReadableFileName(
        classified.sourceName,
        classified.category === "production" ? classified.extension : undefined,
      );
      const reference = await this.#resolveDestination({
        ...(request.target === undefined ? {} : { target: request.target }),
        ...(request.folder === undefined ? {} : { folder: request.folder }),
        fileName,
      });
      const destination = resolve(this.#root, reference.path);

      if (request.reuseIfPresent === true && request.target !== undefined && await exists(destination)) {
        const currentCatalog = await this.refresh();
        const existing = currentCatalog.entries.find(
          item => item.reference.path === reference.path && item.state === "available",
        );
        if (existing !== undefined && existing.state === "available") {
          return {
            kind: existing.kind,
            reference: existing.reference,
            assetPath: destination,
            reused: true,
            catalog: currentCatalog,
          };
        }
      }

      const committed = await this.#commitFile({
        sourcePath: source,
        targetReference: reference,
        classified,
        context,
      });
      this.#watchAssetsDirectory();
      const catalog = await this.refresh();
      return {
        kind: committed.kind,
        reference,
        assetPath: committed.destination,
        reused: false,
        catalog,
      };
    });
  }

  adoptAsset(request: AdoptProjectAssetRequest, context: MediaAdoptionContext = {}): Promise<AdoptProjectAssetResult> {
    return this.adopt(request, context);
  }

  /**
   * Neutral streaming adoption primitive for any supported audiovisual media or production asset.
   * Stages bytes on the same filesystem inside `assets/.hypit-stream-*` for atomic rename commit.
   */
  override async adoptStream(
    request: AdoptProjectStreamRequest,
    context: MediaAdoptionContext = {},
  ): Promise<AdoptProjectStreamResult> {
    context.signal?.throwIfAborted();
    const classified = classifyAdoptionInput({
      ...(request.sourceName === undefined ? {} : { sourceName: request.sourceName }),
      ...(request.mediaType === undefined ? {} : { mediaType: request.mediaType }),
    });
    if (classified.category === "audiovisual" && this.#inspect === undefined) {
      throw new Error("This Project has no Media Executor for adoption.");
    }
    const fileName = safeReadableFileName(
      classified.sourceName,
      classified.category === "production" ? classified.extension : undefined,
    );

    if (request.reuseIfPresent === true && request.target !== undefined) {
      const targetReference = await this.#resolveDestination({ target: request.target, fileName });
      const destination = resolve(this.#root, targetReference.path);
      if (await exists(destination)) {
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
    }

    await mkdir(this.#directory, { recursive: true });
    const stagingDir = await mkdtemp(join(this.#directory, ".hypit-stream-"));
    const stagedPath = join(stagingDir, fileName);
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
      return await this.serializeWrite(async () => {
        const reference = await this.#resolveDestination({
          ...(request.target === undefined ? {} : { target: request.target }),
          ...(request.folder === undefined ? {} : { folder: request.folder }),
          fileName,
        });
        const destination = resolve(this.#root, reference.path);
        if (request.reuseIfPresent === true && request.target !== undefined && await exists(destination)) {
          const currentCatalog = await this.refresh();
          const existing = currentCatalog.entries.find(
            item => item.reference.path === reference.path && item.state === "available",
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
        const committed = await this.#commitFile({
          sourcePath: stagedPath,
          targetReference: reference,
          classified,
          moveFromStaging: true,
          context,
        });
        this.#watchAssetsDirectory();
        const catalog = await this.refresh();
        return {
          kind: committed.kind,
          reference,
          reused: false,
          catalog,
        };
      });
    } finally {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Neutral local-file adoption primitive copying an existing file into `<project>/assets/<...>`.
   * Reuses existing destination by default unless `overwrite: true`.
   */
  override adoptFile(
    request: AdoptProjectFileRequest,
    context: MediaAdoptionContext = {},
  ): Promise<AdoptProjectFileResult> {
    return this.serializeWrite(async () => {
      context.signal?.throwIfAborted();
      const source = resolve(request.sourcePath);
      const sourceInfo = await stat(source).catch(() => undefined);
      if (sourceInfo?.isFile() !== true) {
        throw new Error(`Project Asset adoption source ${source} is not a readable file.`);
      }
      const targetPath = request.targetPath.trim().replaceAll("\\", "/");
      const reference: ProjectAssetReference = { path: targetPath };
      verifyProjectAssetReference(reference);
      const destination = inside(this.#directory, resolve(this.#root, targetPath), `Project Asset ${targetPath}`);
      const fileName = basename(targetPath);
      const classified = classifyAdoptionInput({
        sourceName: fileName,
        ...(request.mediaType === undefined ? {} : { mediaType: request.mediaType }),
      });
      const shouldRefresh = request.refresh !== false;

      if (await exists(destination)) {
        if (request.overwrite === true) {
          await rm(destination, { force: true });
        } else {
          const fallbackKind: ProjectAssetKind = classified.category === "production"
            ? classified.kind
            : classified.mediaType.startsWith("video/")
              ? "video"
              : classified.mediaType.startsWith("audio/")
                ? "audio"
                : "image";
          if (!shouldRefresh) {
            return {
              kind: fallbackKind,
              reference,
              reused: true,
            };
          }
          const currentCatalog = await this.refresh();
          const existing = currentCatalog.entries.find(
            item => item.reference.path === targetPath && item.state === "available",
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
      }

      const committed = await this.#commitFile({
        sourcePath: source,
        targetReference: reference,
        classified,
        context,
      });
      this.#watchAssetsDirectory();
      if (!shouldRefresh) {
        return { kind: committed.kind, reference, reused: false };
      }
      const catalog = await this.refresh();
      return { kind: committed.kind, reference, reused: false, catalog };
    });
  }
}

export function openNodeProjectAssetService(options: NodeProjectAssetServiceOptions): NodeProjectAssetService {
  return new NodeProjectAssetService(options);
}
