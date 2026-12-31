import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  encodePreviewBlocks,
  inferAudiovisualMediaType,
  isPicturePreviewRate,
  isWaveformPreviewResolution,
  type MediaInterpretation,
  type PicturePreviewRate,
} from "@hypit/media";
import { readProjectMediaAssetReinterpretPatch } from "@hypit/media/asset";
import {
  ProjectMediaPreviewVersionMismatchError,
  type ProjectMediaSourcePreviewQuery,
  type ProjectAssetKind,
} from "@hypit/media/asset/service";
import {
  assertComponentId,
  assertProjectRelativePath,
  formatComponentMediaVersion,
  HypitError,
  resolveLocalizedText,
  type HypitComponentOfferingMedia,
  type LocalizedText,
  type ProjectHost,
} from "@hypit/project";
import type { NodeProjectHost } from "@hypit/project/node";

export { ProjectMediaPreviewVersionMismatchError };

export class ProjectAssetNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectAssetNotFoundError";
  }
}

export type ProjectAssetMediaResponse =
  | {
      readonly kind: "buffered";
      readonly bytes: Uint8Array;
      readonly mediaType: string;
      readonly etag: string;
      readonly immutable: boolean;
      readonly width?: number;
      readonly height?: number;
      readonly durationSeconds?: number;
    }
  | {
      readonly kind: "file";
      readonly address: string;
      readonly mediaType: string;
      readonly size?: number;
      readonly etag: string;
      readonly immutable: boolean;
    };

export async function readProjectAssetMedia(
  host: ProjectHost,
  params: URLSearchParams,
  signal: AbortSignal,
): Promise<ProjectAssetMediaResponse> {
  signal.throwIfAborted();
  const path = params.get("path")?.trim();
  if (!path) {
    throw new Error("Asset media request requires a valid path.");
  }
  const variant = params.get("variant") ?? "original";
  if (variant !== "poster" && variant !== "original") {
    throw new Error("Asset media variant must be poster or original.");
  }
  const versionParam = params.get("v");
  const version = versionParam !== null && versionParam.length > 0 && versionParam.length <= 512 ? versionParam : undefined;
  const catalog = await host.assets.observe();
  signal.throwIfAborted();
  const entry = catalog.entries.find(candidate => candidate.reference.path === path);
  if (entry === undefined || entry.state !== "available") {
    throw new ProjectAssetNotFoundError(`Project Media ${path} is unavailable.`);
  }
  const isMediaEntry = entry.family !== undefined;
  const currentVersion = isMediaEntry
    ? (entry.picture?.version ?? entry.audioVersion)
    : entry.version;
  if (version !== undefined && currentVersion !== undefined && version !== currentVersion) {
    throw new ProjectMediaPreviewVersionMismatchError("Project Media version does not match current asset state.");
  }
  const immutable = version !== undefined && currentVersion !== undefined && version === currentVersion;
  if (variant === "poster" && isMediaEntry && entry.picture !== undefined && host.assets.views?.readPoster !== undefined) {
    const poster = await host.assets.views.readPoster(path, signal);
    return {
      kind: "buffered",
      bytes: poster.bytes,
      mediaType: poster.mediaType,
      etag: poster.etag,
      immutable,
      ...(poster.width === undefined ? {} : { width: poster.width }),
      ...(poster.height === undefined ? {} : { height: poster.height }),
      ...(poster.durationSeconds === undefined ? {} : { durationSeconds: poster.durationSeconds }),
    };
  }
  const { resource } = await host.assets.resolveMedia({ path });
  const etag = createHash("sha256")
    .update(JSON.stringify(["asset-media-1", currentVersion ?? path, resource.mediaType, resource.size ?? null]))
    .digest("hex");
  return {
    kind: "file",
    address: resource.address,
    mediaType: resource.mediaType,
    ...(resource.size === undefined ? {} : { size: resource.size }),
    etag,
    immutable,
  };
}

function parseNonNegativePreviewInt(raw: string | null, label: string): number {
  if (raw === null || !/^\d+$/u.test(raw)) {
    throw new Error(`${label} must be a non-negative integer.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a safe non-negative integer.`);
  }
  return value;
}

export async function readProjectAssetPreview(
  host: ProjectHost,
  params: URLSearchParams,
  signal: AbortSignal,
): Promise<{ readonly payload: Uint8Array; readonly immutable: boolean }> {
  const views = host.assets.views;
  if (views === undefined) {
    throw new Error("Project Media previews are unavailable on this Host.");
  }
  const preset = params.get("preset");
  const media = params.get("media")?.trim();
  if (!media) {
    throw new Error("Asset preview requires a valid media path.");
  }
  const versionParam = params.get("v");
  const version = versionParam !== null && versionParam.length > 0 && versionParam.length <= 512 ? versionParam : undefined;
  let query: ProjectMediaSourcePreviewQuery;
  if (preset === "filmstrip") {
    const sps = parseNonNegativePreviewInt(params.get("sps") ?? "2", "Filmstrip sampling rate");
    if (!isPicturePreviewRate(sps)) {
      throw new Error("Asset filmstrip preview requires a supported sampling rate.");
    }
    const block = parseNonNegativePreviewInt(params.get("block"), "Filmstrip block index");
    query = {
      preset: "filmstrip",
      media,
      ...(version === undefined ? {} : { version }),
      samplesPerSecond: sps as PicturePreviewRate,
      block,
    };
  } else if (preset === "waveform") {
    const spp = parseNonNegativePreviewInt(params.get("spp"), "Waveform resolution");
    if (!isWaveformPreviewResolution(spp)) {
      throw new Error("Asset waveform preview requires a valid PCM resolution.");
    }
    const block = parseNonNegativePreviewInt(params.get("block"), "Waveform block index");
    const streamParam = params.get("stream");
    const audioStream = streamParam === null ? undefined : parseNonNegativePreviewInt(streamParam, "Waveform audio stream");
    query = {
      preset: "waveform",
      media,
      ...(version === undefined ? {} : { version }),
      samplesPerPeak: spp,
      block,
      ...(audioStream === undefined ? {} : { audioStream }),
    };
  } else {
    throw new Error("Asset preview requires preset=filmstrip or preset=waveform.");
  }
  const result = await views.sourcePreview(query, signal);
  return { payload: encodePreviewBlocks(result.blocks), immutable: result.immutable };
}

type ProjectAssetCatalogEntry = Awaited<ReturnType<ProjectHost["assets"]["observe"]>>["entries"][number];

export { inferAudiovisualMediaType };

export async function inspectProjectAsset(
  host: ProjectHost,
  requestedPath: string,
): Promise<{
  readonly entry: ProjectAssetCatalogEntry;
  readonly interpretation?: MediaInterpretation;
  readonly file?: { readonly path: string; readonly address: string; readonly size: number; readonly mediaType: string };
}> {
  const normalized = requestedPath.replaceAll("\\", "/").replace(/^\.\//u, "");
  const catalog = await host.assets.refresh();
  const exact = catalog.entries.find(item => item.reference.path === normalized);
  const byDisplay = exact === undefined
    ? catalog.entries.filter(item => item.state !== "invalid" && item.displayName === normalized)
    : [];
  const entry = exact ?? (byDisplay.length === 1 ? byDisplay[0] : undefined);
  if (entry === undefined) {
    throw new Error(`Project asset ${requestedPath} was not found.`);
  }
  if (entry.state === "invalid") return { entry };
  if (entry.family !== undefined) {
    let interpretation: MediaInterpretation | undefined;
    let file: { readonly path: string; readonly address: string; readonly size: number; readonly mediaType: string } | undefined;
    try {
      const resolved = await host.assets.resolveMedia(entry.reference);
      interpretation = resolved.interpretation;
      file = {
        path: entry.reference.path,
        address: resolved.resource.address,
        size: resolved.resource.size ?? 0,
        mediaType: resolved.resource.mediaType,
      };
    } catch {
      interpretation = await host.assets.interpret(entry.reference).catch(() => undefined);
    }
    return {
      entry,
      ...(interpretation === undefined ? {} : { interpretation }),
      ...(file === undefined ? {} : { file }),
    };
  }
  const resolved = await host.assets.resolveAsset(entry.reference).catch(() => undefined);
  return {
    entry,
    ...(resolved === undefined ? {} : {
      file: {
        path: entry.reference.path,
        address: resolved.address,
        size: resolved.size,
        mediaType: resolved.mediaType,
      },
    }),
  };
}

export async function reinterpretProjectAsset(
  host: ProjectHost,
  requestedPath: string,
  rawPatch: unknown,
): Promise<{
  readonly entry: ProjectAssetCatalogEntry;
  readonly interpretation?: MediaInterpretation;
  readonly file?: { readonly path: string; readonly address: string; readonly size: number; readonly mediaType: string };
}> {
  const inspected = await inspectProjectAsset(host, requestedPath);
  if (inspected.entry.state === "invalid" || inspected.entry.family === undefined) {
    throw new Error(`Project asset ${requestedPath} is not an audiovisual Media Asset that can be reinterpreted.`);
  }
  const patch = readProjectMediaAssetReinterpretPatch(rawPatch);
  const catalog = await host.assets.observe();
  await host.assets.editAsset(
    {
      kind: "asset.reinterpret",
      expectedGeneration: catalog.generation,
      asset: { path: inspected.entry.reference.path },
      patch,
    },
    { assertUnused: async () => undefined },
  );
  return await inspectProjectAsset(host, inspected.entry.reference.path);
}

export async function renameProjectAsset(
  host: ProjectHost,
  requestedPath: string,
  name: string,
  rewritePaths?: (project: ProjectHost, rewrites: ReadonlyMap<string, string>) => Promise<void>,
): Promise<{
  readonly entry: ProjectAssetCatalogEntry;
  readonly interpretation?: MediaInterpretation;
  readonly file?: { readonly path: string; readonly address: string; readonly size: number; readonly mediaType: string };
  readonly rewrites?: Readonly<Record<string, string>>;
}> {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    throw new Error("Asset rename requires a non-empty name.");
  }
  const inspected = await inspectProjectAsset(host, requestedPath);
  if (inspected.entry.state === "invalid") {
    throw new Error(`Project asset ${requestedPath} cannot be renamed while invalid.`);
  }
  const currentPath = inspected.entry.reference.path;
  const catalog = await host.assets.observe();
  const result = await host.assets.editAsset(
    {
      kind: "asset.rename",
      expectedGeneration: catalog.generation,
      asset: { path: currentPath },
      name: trimmed,
    },
    {
      assertUnused: async () => undefined,
      ...(rewritePaths === undefined ? {} : {
        rewritePaths: async rewrites => {
          await rewritePaths(host, rewrites);
        },
      }),
    },
  );
  const nextPath = result.rewrites?.[currentPath] ?? currentPath;
  return {
    ...await inspectProjectAsset(host, nextPath),
    ...(result.rewrites === undefined ? {} : { rewrites: result.rewrites }),
  };
}

export async function removeProjectAsset(
  host: ProjectHost,
  requestedPath: string,
  assertUnused: (project: ProjectHost, assets: readonly { readonly path: string }[]) => Promise<void>,
): Promise<{
  readonly removed: string;
  readonly generation: number;
}> {
  const inspected = await inspectProjectAsset(host, requestedPath);
  const path = inspected.entry.reference.path;
  const catalog = await host.assets.observe();
  const updated = await host.assets.editAsset(
    {
      kind: "asset.remove",
      expectedGeneration: catalog.generation,
      asset: { path },
    },
    {
      assertUnused: async assets => {
        await assertUnused(host, assets);
      },
    },
  );
  return { removed: path, generation: updated.catalog.generation };
}

export async function importProjectAssetFile(
  host: NodeProjectHost,
  request: {
    readonly sourcePath: string;
    readonly sourceName?: string;
    readonly target?: string;
    readonly folder?: string;
  },
  options?: { readonly signal?: AbortSignal },
) {
  const sourcePath = resolve(request.sourcePath);
  const adopted = await host.assets.adopt({
    sourcePath,
    ...(request.sourceName === undefined ? {} : { sourceName: request.sourceName }),
    ...(request.target === undefined ? {} : { target: { path: request.target } }),
    ...(request.folder === undefined ? {} : { folder: request.folder }),
  }, options);
  const entry = adopted.catalog.entries.find(item => item.reference.path === adopted.reference.path);
  return { reference: adopted.reference, kind: entry?.state !== "invalid" ? entry?.kind : undefined, entry };
}

const COMPONENT_MEDIA_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

export async function readProjectComponentMedia(
  host: ProjectHost,
  params: URLSearchParams,
  signal: AbortSignal,
): Promise<ProjectAssetMediaResponse> {
  signal.throwIfAborted();
  const component = params.get("component")?.trim();
  const file = params.get("file")?.trim();
  if (!component || !file) {
    throw new Error("Component media request requires component and file parameters.");
  }
  assertComponentId(component, "Component name");
  const normalizedFile = file.replaceAll("\\", "/").replace(/^\.\//u, "");
  if (!normalizedFile.startsWith("offerings/") || normalizedFile.includes("..") || normalizedFile.startsWith("/")) {
    throw new Error("Component media file must be a relative path under offerings/.");
  }
  const ext = extname(normalizedFile).toLowerCase();
  const mediaType = COMPONENT_MEDIA_MIME_BY_EXT[ext];
  if (mediaType === undefined) {
    throw new Error(`Unsupported component media extension "${ext}".`);
  }
  const resolved = host.resources.resolveComponentFilePath(component, normalizedFile);
  if (resolved === undefined) {
    throw new ProjectAssetNotFoundError(`Component media ${component}/${normalizedFile} was not found.`);
  }
  const fileStat = await stat(resolved.address).catch(() => undefined);
  if (fileStat?.isFile() !== true) {
    throw new ProjectAssetNotFoundError(`Component media ${component}/${normalizedFile} was not found.`);
  }
  const currentVersion = formatComponentMediaVersion(fileStat.size, fileStat.mtimeMs);
  const versionParam = params.get("v");
  const version = versionParam !== null && versionParam.length > 0 && versionParam.length <= 512 ? versionParam : undefined;
  const immutable = version !== undefined && version === currentVersion;
  const etag = createHash("sha256")
    .update(JSON.stringify(["component-media-1", component, normalizedFile, currentVersion]))
    .digest("hex");
  return {
    kind: "file",
    address: resolved.address,
    mediaType,
    size: fileStat.size,
    etag,
    immutable,
  };
}

export type ProjectedAssetSlot = {
  readonly slot: string;
  readonly kinds?: readonly string[];
  readonly label?: string;
};

export type ProjectedAnimatablePath = {
  readonly path: string;
  readonly type: string;
};

export type ProjectedComponentOffering = {
  readonly component: string;
  readonly offering: string;
  readonly key: string;
  readonly role: "component" | "process" | "transition" | "other";
  readonly timeline?: "card" | "text" | "stamp";
  readonly title: string;
  readonly description?: string;
  readonly synthetic?: boolean;
  readonly media?: HypitComponentOfferingMedia;
  readonly medium?: "picture" | "audio";
  readonly scopes?: readonly ("item" | "adjust" | "track" | "bus")[];
  readonly temporal?: boolean;
  readonly edgeTimed?: boolean;
  readonly timing?: unknown;
  readonly picturePorts?: readonly string[];
  readonly busInputs?: readonly string[];
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly duration?: unknown;
  readonly assetSlots?: readonly ProjectedAssetSlot[];
  readonly animatablePaths?: readonly ProjectedAnimatablePath[];
  readonly inspector?: unknown;
  readonly inspectorError?: string;
  readonly uses?: readonly { readonly kind: string; readonly timeline?: string; readonly medium?: string; readonly scopes?: readonly string[] }[];
  readonly usesError?: string;
  readonly parameterSchema?: unknown;
};

/** Usage hints for the current project, including all available asset kinds. */
export type ProjectUsageInspector = (project: ProjectHost) => Promise<{
  readonly hasTimeline: boolean;
  readonly hasCanvas: boolean;
  /** Without the components that come with Hypit and that nobody has changed. */
  readonly components: readonly {
    /** Path below `components/`. */
    readonly component: string;
    /** The timeline uses it. */
    readonly used: boolean;
    readonly offerings: readonly {
      readonly offering: string;
      readonly title: LocalizedText;
      /** Covers as project-relative paths. */
      readonly poster?: string;
      readonly motion?: string;
    }[];
  }[];
  /** Files from the Project Asset Service. */
  readonly assets: readonly {
    /** Starts with `assets/`. */
    readonly path: string;
    readonly kind: ProjectAssetKind;
    readonly bytes?: number;
    readonly used: boolean;
  }[];
}>;

export type ProjectComponentInspectorInput = {
  readonly components: NodeProjectHost["componentEnvironment"];
  readonly role?: string;
  readonly query?: string;
  readonly locale: string;
};

export type ProjectComponentInspectorResult = {
  readonly offerings: readonly ProjectedComponentOffering[];
};

export type ProjectComponentInspector = (
  input: ProjectComponentInspectorInput,
) => ProjectComponentInspectorResult;

function neutralInspectProjectComponents(
  input: ProjectComponentInspectorInput,
): ProjectComponentInspectorResult {
  let offerings: ProjectedComponentOffering[] = input.components.offerings().map(item => {
    const title = input.components.offeringTitle(item, input.locale);
    const description = item.description === undefined ? undefined : resolveLocalizedText(item.description, input.locale) || undefined;
    return {
      component: item.component,
      offering: item.id,
      key: `${item.component}#${item.id}`,
      role: "other",
      title,
      ...(description === undefined ? {} : { description }),
      ...(item.synthetic ? { synthetic: true } : {}),
      ...(item.media === undefined ? {} : { media: item.media }),
      parameters: item.parameters ?? {},
      ...(item.duration === undefined ? {} : { duration: item.duration }),
    };
  });
  if (input.role) {
    offerings = offerings.filter(item => item.role === input.role);
  }
  if (input.query) {
    const q = input.query.trim();
    const byKey = offerings.filter(item => item.key === q);
    offerings = byKey.length > 0 ? byKey : offerings.filter(item => item.component === q);
  }
  return { offerings };
}

export async function inspectProjectComponents(
  host: NodeProjectHost,
  options: {
    readonly refresh?: boolean;
    readonly componentInspector?: ProjectComponentInspector;
    readonly role?: string;
    readonly query?: string;
    readonly locale?: string;
  } = {},
) {
  if (options.refresh) {
    await host.components.refresh();
  }
  const locale = options.locale ?? "en";
  const inspect = options.componentInspector ?? neutralInspectProjectComponents;
  const { offerings } = inspect({
    components: host.componentEnvironment,
    ...(options.role === undefined ? {} : { role: options.role }),
    ...(options.query === undefined ? {} : { query: options.query }),
    locale,
  });

  return {
    root: host.boundary.root,
    components: host.components.components(),
    diagnostics: host.components.diagnostics(),
    offerings,
  };
}

const MAX_COMPONENT_SOURCE_BYTES = 1024 * 1024;
const SKIPPED_COMPONENT_DIRS = new Set(["node_modules", ".git", ".turbo", ".DS_Store"]);

function isWithinDirectory(base: string, candidate: string, allowEqual = false): boolean {
  const rel = relative(base, candidate);
  if (rel === "") return allowEqual;
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function normalizeComponentRelPath(raw: string): string {
  const cleaned = raw.trim().replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
  if (cleaned.length === 0) {
    throw new HypitError("invalid-request", "invalid-component-path", "Component file path must not be empty.");
  }
  if (cleaned.startsWith("/") || isAbsolute(cleaned) || /^[A-Za-z]:/u.test(cleaned)) {
    throw new HypitError("invalid-request", "invalid-component-path", "Component path must be project-relative, such as components/badge.ts.");
  }
  assertProjectRelativePath(cleaned, "Component file");
  if (!cleaned.startsWith("components/")) {
    throw new HypitError("invalid-request", "invalid-component-path", "Component path must be project-relative and inside components/, such as components/badge.ts.");
  }
  const segments = cleaned.split("/");
  if (segments.some(seg => SKIPPED_COMPONENT_DIRS.has(seg))) {
    throw new HypitError("invalid-request", "invalid-component-path", `Component path cannot reference restricted segment: ${cleaned}`);
  }
  return cleaned;
}

async function resolveSafeComponentsRoot(root: string): Promise<{
  readonly componentsRoot: string;
  readonly realComponents: string;
}> {
  const componentsRoot = resolve(root, "components");
  const realRoot = await realpath(root);
  const realComponents = await realpath(componentsRoot).catch(() => join(realRoot, "components"));
  if (!isWithinDirectory(realRoot, realComponents, false)) {
    throw new HypitError("invalid-request", "invalid-component-path", "Project components directory symlink escapes project root.");
  }
  return { componentsRoot, realComponents };
}

async function resolveSafeComponentTarget(root: string, relPath: string, requireExisting: boolean): Promise<string> {
  const { componentsRoot, realComponents } = await resolveSafeComponentsRoot(root);
  const fullTarget = resolve(root, relPath);
  const relFromComponents = relative(componentsRoot, fullTarget);
  if (!isWithinDirectory(componentsRoot, fullTarget, false)) {
    throw new HypitError("invalid-request", "invalid-component-path", "Component path must resolve inside components/.");
  }
  if (requireExisting) {
    const resolved = await realpath(fullTarget).catch(() => {
      throw new HypitError("not-found", "component-file-not-found", `Component file ${relPath} was not found.`);
    });
    if (!isWithinDirectory(realComponents, resolved, false)) {
      throw new HypitError("invalid-request", "invalid-component-path", "Component file symlink escapes components/.");
    }
    return resolved;
  }
  let cursor = dirname(fullTarget);
  while (isWithinDirectory(componentsRoot, cursor, true)) {
    const resolvedDir = await realpath(cursor).catch(() => undefined);
    if (resolvedDir !== undefined) {
      if (!isWithinDirectory(realComponents, resolvedDir, true)) {
        throw new HypitError("invalid-request", "invalid-component-path", "Component target directory symlink escapes components/.");
      }
      break;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const safeTarget = join(realComponents, relFromComponents);
  const existing = await lstat(safeTarget).catch(() => undefined);
  if (existing !== undefined) {
    if (existing.isSymbolicLink()) {
      throw new HypitError("invalid-request", "invalid-component-path", "Refusing to write through a symbolic link inside components/.");
    }
    if (!existing.isFile()) {
      throw new HypitError("invalid-request", "invalid-component-path", `${relPath} is a directory, not a file.`);
    }
  }
  return safeTarget;
}

export async function listProjectComponentFiles(
  host: NodeProjectHost,
  options: { readonly component?: string } = {},
) {
  const { componentsRoot, realComponents } = await resolveSafeComponentsRoot(host.boundary.root);
  const rawName = options.component?.trim();
  const files: { readonly path: string; readonly size: number }[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (SKIPPED_COMPONENT_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      const rel = `components/${relative(realComponents, full).split(sep).join("/")}`;
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const info = await stat(full);
        files.push({ path: rel, size: info.size });
      }
    }
  };
  if (rawName !== undefined && rawName.length > 0) {
    const normalizedRel = normalizeComponentRelPath(`components/${rawName}`);
    const name = normalizedRel.slice("components/".length);
    const dirTarget = resolve(componentsRoot, name);
    if (!isWithinDirectory(componentsRoot, dirTarget, false)) {
      throw new HypitError("invalid-request", "invalid-component-path", "Component name must stay inside components/.");
    }
    const dirLstat = await lstat(dirTarget).catch(() => undefined);
    if (dirLstat?.isSymbolicLink()) {
      const resolvedDir = await realpath(dirTarget).catch(() => undefined);
      if (resolvedDir === undefined || !isWithinDirectory(realComponents, resolvedDir, false)) {
        throw new HypitError("invalid-request", "invalid-component-path", "Component directory symlink escapes components/.");
      }
      const resolvedStat = await stat(resolvedDir).catch(() => undefined);
      if (resolvedStat?.isDirectory()) {
        await walk(resolvedDir);
        return { root: host.boundary.root, files };
      }
    } else if (dirLstat?.isDirectory()) {
      const resolvedDir = await realpath(dirTarget);
      if (!isWithinDirectory(realComponents, resolvedDir, false)) {
        throw new HypitError("invalid-request", "invalid-component-path", "Component directory symlink escapes components/.");
      }
      await walk(resolvedDir);
      return { root: host.boundary.root, files };
    }
    await walk(realComponents);
    const filtered = files.filter(f =>
      f.path === `components/${name}`
      || f.path.startsWith(`components/${name}.`)
      || f.path.startsWith(`components/${name}/`),
    );
    return { root: host.boundary.root, files: filtered };
  }
  await walk(realComponents);
  return { root: host.boundary.root, files };
}

export async function readProjectComponentFile(host: NodeProjectHost, rawPath: string) {
  const relPath = normalizeComponentRelPath(rawPath);
  const target = await resolveSafeComponentTarget(host.boundary.root, relPath, true);
  const info = await stat(target);
  if (!info.isFile()) {
    throw new HypitError("invalid-request", "invalid-component-path", `${relPath} is a directory, not a file.`);
  }
  if (info.size > MAX_COMPONENT_SOURCE_BYTES) {
    throw new HypitError("invalid-request", "component-file-too-large", `${relPath} exceeds ${MAX_COMPONENT_SOURCE_BYTES} bytes.`);
  }
  const content = await readFile(target, "utf8");
  return { path: relPath, size: info.size, content };
}

export async function writeProjectComponentFile(
  host: NodeProjectHost,
  rawPath: string,
  content: string,
  componentInspector?: ProjectComponentInspector,
) {
  const relPath = normalizeComponentRelPath(rawPath);
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAX_COMPONENT_SOURCE_BYTES) {
    throw new HypitError("invalid-request", "component-file-too-large", `Component source exceeds ${MAX_COMPONENT_SOURCE_BYTES} bytes.`);
  }
  const target = await resolveSafeComponentTarget(host.boundary.root, relPath, false);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
  const inspected = await inspectProjectComponents(host, {
    refresh: true,
    ...(componentInspector === undefined ? {} : { componentInspector }),
  });
  return {
    path: relPath,
    size: bytes,
    components: inspected.components,
    diagnostics: inspected.diagnostics,
    offerings: inspected.offerings,
  };
}

export async function removeProjectComponentPath(
  host: NodeProjectHost,
  rawPath: string,
) {
  const relPath = normalizeComponentRelPath(rawPath);
  const target = await resolveSafeComponentTarget(host.boundary.root, relPath, true);
  await rm(target, { recursive: true, force: false });
  await host.components.refresh();
  return {
    removed: relPath,
    components: host.components.components(),
    diagnostics: host.components.diagnostics(),
  };
}
