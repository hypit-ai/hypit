import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  encodePreviewBlocks,
  inferAudiovisualMediaType,
  isPicturePreviewRate,
  isWaveformPreviewResolution,
  type PicturePreviewRate,
} from "@hypit/media";
import {
  ProjectMediaPreviewVersionMismatchError,
  readProjectMediaAssetReinterpretPatch,
  type ProjectMediaSourcePreviewQuery,
} from "@hypit/media/asset/service";
import { classifyProductionAssetFile } from "@hypit/media/asset/service/node";
import { assertProjectRelativePath, HypitError, isLocalComponentPackage, type ProjectHost } from "@hypit/project";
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
  readonly document?: Readonly<Record<string, unknown>>;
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
  if (entry.reference.path.endsWith(".media.json")) {
    const manifestBytes = host.files.read(entry.reference.path).bytes;
    const document = JSON.parse(new TextDecoder().decode(manifestBytes)) as Readonly<Record<string, unknown>>;
    const media = document.media as { readonly file?: { readonly path?: string } } | undefined;
    const mediaFilePath = typeof media?.file?.path === "string" ? media.file.path : "";
    let file: { readonly path: string; readonly address: string; readonly size: number; readonly mediaType: string } | undefined;
    try {
      const resolved = await host.assets.resolveMedia(entry.reference);
      const manifestDir = entry.reference.path.includes("/")
        ? entry.reference.path.slice(0, entry.reference.path.lastIndexOf("/"))
        : "";
      const primaryRelative = manifestDir ? `${manifestDir}/${mediaFilePath}` : mediaFilePath;
      file = {
        path: primaryRelative,
        address: resolved.resource.address,
        size: resolved.resource.size ?? 0,
        mediaType: resolved.resource.mediaType,
      };
    } catch {
      // Missing primary file is already represented in entry.state === "missing".
    }
    return { entry, document, ...(file === undefined ? {} : { file }) };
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
  readonly document?: Readonly<Record<string, unknown>>;
  readonly file?: { readonly path: string; readonly address: string; readonly size: number; readonly mediaType: string };
}> {
  const inspected = await inspectProjectAsset(host, requestedPath);
  if (inspected.entry.state === "invalid" || !inspected.entry.reference.path.endsWith(".media.json")) {
    throw new Error(`Project asset ${requestedPath} is not a Media Asset (.media.json) that can be reinterpreted.`);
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
    async () => undefined,
  );
  return await inspectProjectAsset(host, inspected.entry.reference.path);
}

export async function renameProjectAsset(
  host: ProjectHost,
  requestedPath: string,
  displayName: string,
): Promise<{
  readonly entry: ProjectAssetCatalogEntry;
  readonly document?: Readonly<Record<string, unknown>>;
  readonly file?: { readonly path: string; readonly address: string; readonly size: number; readonly mediaType: string };
}> {
  const trimmed = displayName.trim();
  if (trimmed.length === 0) {
    throw new Error("Asset rename requires a non-empty displayName.");
  }
  const inspected = await inspectProjectAsset(host, requestedPath);
  if (inspected.entry.state === "invalid" || !inspected.entry.reference.path.endsWith(".media.json")) {
    throw new Error(`Project asset ${requestedPath} is not a Media Asset (.media.json) that can be renamed.`);
  }
  const catalog = await host.assets.observe();
  await host.assets.editAsset(
    {
      kind: "asset.rename",
      expectedGeneration: catalog.generation,
      asset: { path: inspected.entry.reference.path },
      displayName: trimmed,
    },
    async () => undefined,
  );
  return await inspectProjectAsset(host, inspected.entry.reference.path);
}

export async function removeProjectAsset(
  host: ProjectHost,
  requestedPath: string,
  assertUnused: (project: ProjectHost, asset: { readonly path: string }) => Promise<void>,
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
    async asset => {
      await assertUnused(host, asset);
    },
  );
  return { removed: path, generation: updated.generation };
}

export async function importProjectAssetFile(
  host: NodeProjectHost,
  request: {
    readonly sourcePath: string;
    readonly sourceName?: string;
    readonly target?: string;
    readonly displayName?: string;
    readonly folder?: string;
    readonly link?: boolean;
  },
  options?: { readonly signal?: AbortSignal },
) {
  const sourcePath = resolve(request.sourcePath);
  const filePolicy = request.link === true ? "link" as const : "copy" as const;
  const nameForType = request.sourceName ?? sourcePath;
  const audiovisualType = classifyProductionAssetFile(nameForType) === undefined
    ? inferAudiovisualMediaType(nameForType)
    : undefined;
  if (audiovisualType !== undefined) {
    let target: { readonly path: string } | undefined;
    if (request.target !== undefined) {
      const cleaned = request.target.replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
      const prefixed = cleaned.startsWith("assets/") ? cleaned : `assets/${cleaned}`;
      if (prefixed.endsWith(".media.json")) {
        target = { path: prefixed };
      } else {
        const stem = prefixed.slice(prefixed.lastIndexOf("/") + 1).replace(/\.[^.]+$/u, "");
        target = { path: `${prefixed}/${stem}.media.json` };
      }
    }
    const adopted = await host.assets.adopt({
      sourcePath,
      ...(request.sourceName === undefined ? {} : { sourceName: request.sourceName }),
      mediaType: audiovisualType,
      filePolicy,
      ...(target === undefined ? {} : { target }),
      ...(request.displayName === undefined ? {} : { displayName: request.displayName }),
      ...(request.folder === undefined ? {} : { folder: request.folder }),
    }, options);
    const entry = adopted.catalog.entries.find(item => item.reference.path === adopted.reference.path);
    return { reference: adopted.reference, kind: entry?.state !== "invalid" ? entry?.kind : undefined, entry };
  }
  let target: { readonly path: string } | undefined;
  if (request.target !== undefined) {
    const cleaned = request.target.replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
    target = { path: cleaned.startsWith("assets/") ? cleaned : `assets/${cleaned}` };
  }
  const adopted = await host.assets.adoptAsset({
    sourcePath,
    ...(request.sourceName === undefined ? {} : { sourceName: request.sourceName }),
    filePolicy,
    ...(target === undefined ? {} : { target }),
    ...(request.folder === undefined ? {} : { folder: request.folder }),
  });
  const entry = adopted.catalog.entries.find(item => item.reference.path === adopted.reference.path);
  return { reference: adopted.reference, kind: entry?.state !== "invalid" ? entry?.kind : undefined, entry };
}

type OfferingKind = "component" | "process" | "transition" | "other";

export type ProjectedAssetSlot = {
  readonly slot: string;
  readonly kinds?: readonly string[];
  readonly label?: string;
};

export type ProjectedAnimatablePath = {
  readonly path: string;
  readonly type: string;
};

export type OfferingDetails = (packages: NodeProjectHost["packages"]) =>
  (packageName: string, offering: string, detailed: boolean) => {
    readonly uses: readonly { readonly kind: string; readonly timeline?: string; readonly medium?: string; readonly scopes?: readonly string[] }[];
    readonly edgeTimed?: boolean;
    readonly timing?: unknown;
    readonly picturePorts?: readonly string[];
    readonly busInputs?: readonly string[];
    readonly parameterSchema?: unknown;
  };

export type ProjectedComponentOffering = {
  readonly package: string;
  readonly id: string;
  readonly symbol: string;
  readonly key: string;
  readonly kind: OfferingKind;
  readonly timeline?: "card" | "text" | "stamp";
  readonly scope: "local" | "official";
  readonly title: string;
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
  readonly parameterSchema?: unknown;
};

function normalizeOfferingKind(rawKind: string): OfferingKind {
  switch (rawKind) {
    case "hypit.nle-component": return "component";
    case "hypit.nle-process": return "process";
    case "hypit.nle-transition": return "transition";
    default: return "other";
  }
}

function offeringSymbol(kind: OfferingKind, value: Record<string, unknown>, fallbackId: string): string {
  if (kind === "component") {
    const ref = value.component as { readonly symbol?: unknown } | undefined;
    if (typeof ref?.symbol === "string") return ref.symbol;
  }
  if (kind === "process" || kind === "transition") {
    const ref = (value.operator ?? value.transition) as { readonly symbol?: unknown } | undefined;
    if (typeof ref?.symbol === "string") return ref.symbol;
  }
  return fallbackId;
}

function offeringParameters(value: Record<string, unknown>): Readonly<Record<string, unknown>> {
  const direct = value.parameters;
  if (direct !== null && typeof direct === "object" && !Array.isArray(direct)) {
    return direct as Readonly<Record<string, unknown>>;
  }
  return {};
}

function collectComponentTimelines(host: ProjectHost): ReadonlyMap<string, "card" | "text" | "stamp"> {
  const timelines = new Map<string, "card" | "text" | "stamp">();
  for (const contribution of host.packages.contributions("hypit.nle-component-definition")) {
    const value = contribution.value as {
      readonly components?: readonly { readonly component?: { readonly package?: string; readonly symbol?: string }; readonly timeline?: string }[];
    } | undefined;
    for (const def of value?.components ?? []) {
      if (typeof def.component?.package === "string" && typeof def.component?.symbol === "string"
        && (def.timeline === "card" || def.timeline === "text" || def.timeline === "stamp")) {
        timelines.set(`${def.component.package}#${def.component.symbol}`, def.timeline);
      }
    }
  }
  return timelines;
}

function collectInspectorAssetSlots(inspector: unknown): readonly ProjectedAssetSlot[] {
  const slots = new Map<string, ProjectedAssetSlot>();
  const scanFields = (fields: unknown) => {
    if (!Array.isArray(fields)) return;
    for (const raw of fields) {
      if (raw === null || typeof raw !== "object") continue;
      const field = raw as { readonly control?: unknown; readonly assetSlot?: unknown; readonly assetKinds?: unknown; readonly label?: unknown };
      if (field.control !== "asset-input" || typeof field.assetSlot !== "string" || field.assetSlot.length === 0) continue;
      if (slots.has(field.assetSlot)) continue;
      const kinds = Array.isArray(field.assetKinds) && field.assetKinds.every(k => typeof k === "string")
        ? field.assetKinds as readonly string[]
        : undefined;
      const label = typeof field.label === "string" && field.label.length > 0 ? field.label : undefined;
      slots.set(field.assetSlot, {
        slot: field.assetSlot,
        ...(kinds === undefined ? {} : { kinds }),
        ...(label === undefined ? {} : { label }),
      });
    }
  };
  const scanForm = (form: unknown) => {
    if (Array.isArray(form)) {
      for (const item of form) scanForm(item);
      return;
    }
    if (form === null || typeof form !== "object") return;
    const obj = form as {
      readonly fields?: unknown;
      readonly subSections?: unknown;
      readonly collections?: unknown;
    };
    scanFields(obj.fields);
    if (Array.isArray(obj.subSections)) {
      for (const section of obj.subSections) scanForm(section);
    }
    if (Array.isArray(obj.collections)) {
      for (const collection of obj.collections) {
        if (collection === null || typeof collection !== "object") continue;
        const rows = (collection as { readonly rows?: unknown }).rows;
        if (!Array.isArray(rows)) continue;
        for (const row of rows) {
          if (row !== null && typeof row === "object") {
            scanFields((row as { readonly fields?: unknown }).fields);
          }
        }
      }
    }
  };
  scanForm(inspector);
  return [...slots.values()];
}

function collectAuthoringAssetSlots(
  host: ProjectHost,
  offering: ProjectedComponentOffering,
): readonly string[] {
  if (offering.kind !== "component") return [];
  for (const contribution of host.packages.contributions("hypit.nle-authoring")) {
    if (contribution.package !== offering.package) continue;
    const value = contribution.value as {
      readonly components?: readonly {
        readonly component?: { readonly package?: string; readonly symbol?: string };
        readonly assetSlots?: (ctx: unknown) => readonly string[];
      }[];
    } | undefined;
    const entry = value?.components?.find(item => item.component?.package === offering.package && item.component?.symbol === offering.symbol);
    if (entry?.assetSlots !== undefined) {
      try {
        const result = entry.assetSlots({
          item: {
            id: "inspect-preview",
            kind: "present",
            source: "component",
            component: { package: offering.package, symbol: offering.symbol },
            parameters: offering.parameters,
            start: { ticks: "0", timeBase: { numerator: 1, denominator: 1 } },
            duration: { ticks: "5", timeBase: { numerator: 1, denominator: 1 } },
            enabled: true,
          },
        });
        if (Array.isArray(result)) return result.filter((s): s is string => typeof s === "string" && s.length > 0);
      } catch {
        return [];
      }
    }
  }
  return [];
}

function normalizeAnimatablePaths(raw: unknown): readonly ProjectedAnimatablePath[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const entries = raw.filter((item): item is ProjectedAnimatablePath =>
    item !== null && typeof item === "object"
    && typeof (item as { path?: unknown }).path === "string"
    && typeof (item as { type?: unknown }).type === "string");
  return entries.length > 0 ? entries : undefined;
}

function normalizePortNames(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const names = raw.flatMap(item =>
    item !== null && typeof item === "object" && typeof (item as { name?: unknown }).name === "string"
      ? [(item as { name: string }).name]
      : []);
  return names.length > 0 ? names : undefined;
}

function inspectOfferingMetadata(
  host: ProjectHost,
  offering: ProjectedComponentOffering,
  locale = "en",
): {
  readonly inspector?: unknown;
  readonly inspectorError?: string;
  readonly animatablePaths?: readonly ProjectedAnimatablePath[];
  readonly assetSlots?: readonly ProjectedAssetSlot[];
  readonly picturePorts?: readonly string[];
  readonly busInputs?: readonly string[];
} {
  const text = Object.assign(
    (key: string, fallback: string) => host.packages.message(offering.package, locale, key, fallback),
    { locale },
  );
  let inspector: unknown;
  let inspectorError: string | undefined;
  let animatablePaths: readonly ProjectedAnimatablePath[] | undefined;
  let picturePorts: readonly string[] | undefined;
  let busInputs: readonly string[] | undefined;
  for (const contribution of host.packages.contributions("hypit.nle-inspector-presentation")) {
    if (contribution.package !== offering.package) continue;
    const value = contribution.value as {
      readonly components?: readonly {
        readonly component?: { readonly package?: string; readonly symbol?: string };
        readonly animatablePaths?: unknown;
        readonly pictureInputs?: unknown;
        readonly project?: (ctx: unknown, text: unknown) => unknown;
      }[];
      readonly operators?: readonly {
        readonly operator?: { readonly package?: string; readonly symbol?: string };
        readonly animatablePaths?: unknown;
        readonly pictureInputs?: unknown;
        readonly busInputs?: unknown;
        readonly project?: (ctx: unknown, text: unknown) => unknown;
      }[];
      readonly transitions?: readonly {
        readonly operator?: { readonly package?: string; readonly symbol?: string };
        readonly animatablePaths?: unknown;
        readonly pictureInputs?: unknown;
        readonly project?: (ctx: unknown, text: unknown) => unknown;
      }[];
    } | undefined;
    if (offering.kind === "component") {
      const entry = value?.components?.find(item => item.component?.package === offering.package && item.component?.symbol === offering.symbol);
      if (entry !== undefined) {
        animatablePaths = normalizeAnimatablePaths(entry.animatablePaths);
        picturePorts = normalizePortNames(entry.pictureInputs);
        if (entry.project !== undefined) {
          try {
            inspector = entry.project({
              item: {
                id: "inspect-preview",
                kind: "present",
                source: "component",
                component: { package: offering.package, symbol: offering.symbol },
                parameters: offering.parameters,
                start: { ticks: "0", timeBase: { numerator: 1, denominator: 1 } },
                duration: { ticks: "5", timeBase: { numerator: 1, denominator: 1 } },
                enabled: true,
              },
            }, text);
          } catch (error) {
            inspectorError = error instanceof Error ? error.message : String(error);
          }
        }
        break;
      }
    } else if (offering.kind === "process") {
      const entry = value?.operators?.find(item => item.operator?.package === offering.package && item.operator?.symbol === offering.symbol);
      if (entry !== undefined) {
        animatablePaths = normalizeAnimatablePaths(entry.animatablePaths);
        picturePorts = normalizePortNames(entry.pictureInputs);
        busInputs = normalizePortNames(entry.busInputs);
        if (entry.project !== undefined) {
          try {
            inspector = entry.project({
              parameters: offering.parameters,
              process: {
                id: "inspect-preview",
                operator: { package: offering.package, symbol: offering.symbol },
                parameters: offering.parameters,
                enabled: true,
              },
            }, text);
          } catch (error) {
            inspectorError = error instanceof Error ? error.message : String(error);
          }
        }
        break;
      }
    } else if (offering.kind === "transition") {
      const entry = value?.transitions?.find(item => item.operator?.package === offering.package && item.operator?.symbol === offering.symbol);
      if (entry !== undefined) {
        animatablePaths = normalizeAnimatablePaths(entry.animatablePaths);
        picturePorts = normalizePortNames(entry.pictureInputs);
        if (entry.project !== undefined) {
          try {
            inspector = entry.project({
              transition: {
                id: "inspect-preview",
                operator: { package: offering.package, symbol: offering.symbol },
                parameters: offering.parameters,
              },
            }, text);
          } catch (error) {
            inspectorError = error instanceof Error ? error.message : String(error);
          }
        }
        break;
      }
    }
  }
  const slotMap = new Map<string, ProjectedAssetSlot>();
  for (const slot of collectInspectorAssetSlots(inspector)) slotMap.set(slot.slot, slot);
  for (const slotName of collectAuthoringAssetSlots(host, offering)) {
    if (!slotMap.has(slotName)) slotMap.set(slotName, { slot: slotName });
  }
  const assetSlots = slotMap.size > 0 ? [...slotMap.values()] : undefined;
  return {
    ...(inspectorError === undefined ? {} : { inspectorError }),
    ...(inspector === undefined ? {} : { inspector }),
    ...(animatablePaths === undefined ? {} : { animatablePaths }),
    ...(assetSlots === undefined ? {} : { assetSlots }),
    ...(picturePorts === undefined ? {} : { picturePorts }),
    ...(busInputs === undefined ? {} : { busInputs }),
  };
}

export async function inspectProjectComponents(
  host: NodeProjectHost,
  options: {
    readonly refresh?: boolean;
    readonly offeringDetails?: OfferingDetails;
    readonly kind?: string;
    readonly scope?: "all" | "local" | "official";
    readonly query?: string;
    readonly locale?: string;
  } = {},
) {
  if (options.refresh) {
    await host.components.refresh();
  }
  const locale = options.locale ?? "en";
  const componentTimelines = collectComponentTimelines(host);
  const allOfferings: ProjectedComponentOffering[] = host.packages.catalog().map(item => {
    const kind = normalizeOfferingKind(item.kind);
    const value = (item.value !== null && typeof item.value === "object" && !Array.isArray(item.value)
      ? item.value
      : {}) as Record<string, unknown>;
    const symbol = offeringSymbol(kind, value, item.id);
    const timeline = kind === "component" ? (componentTimelines.get(`${item.package}#${symbol}`) ?? "card") : undefined;
    const scope = isLocalComponentPackage(item.package) ? "local" as const : "official" as const;
    const title = item.titleMessage !== undefined
      ? host.packages.message(item.package, locale, item.titleMessage, item.title)
      : item.title;
    const medium = kind === "process" && (value.medium === "picture" || value.medium === "audio") ? value.medium : undefined;
    const scopes = Array.isArray(value.scopes) && value.scopes.every(s => s === "item" || s === "adjust" || s === "track" || s === "bus")
      ? value.scopes as readonly ("item" | "adjust" | "track" | "bus")[]
      : undefined;
    const temporal = typeof value.temporal === "boolean" ? value.temporal : undefined;
    const timing = kind === "process" && value.timing !== undefined && value.timing !== null && typeof value.timing === "object"
      ? value.timing
      : undefined;
    return {
      package: item.package,
      id: item.id,
      symbol,
      key: `${item.package}#${item.id}`,
      kind,
      ...(timeline === undefined ? {} : { timeline }),
      scope,
      title,
      ...(medium === undefined ? {} : { medium }),
      ...(scopes === undefined ? {} : { scopes }),
      ...(temporal === undefined ? {} : { temporal }),
      ...(timing === undefined ? {} : { edgeTimed: true, timing }),
      parameters: offeringParameters(value),
      ...(value.duration === undefined ? {} : { duration: value.duration }),
    };
  });

  let offerings = allOfferings;
  if (options.scope && options.scope !== "all") {
    offerings = offerings.filter(item => item.scope === options.scope);
  }
  if (options.kind) {
    offerings = offerings.filter(item => item.kind === options.kind);
  }
  if (options.query) {
    const q = options.query.trim();
    const byId = offerings.filter(item => item.key === q);
    const matches = byId.length ? byId : offerings.filter(item =>
      `${item.package}#${item.symbol}` === q
      || item.package === q
      || (item.scope === "local" && item.package === `local/${q}`),
    );
    let details: ReturnType<OfferingDetails> | undefined;
    let usesError: string | undefined;
    try { details = options.offeringDetails?.(host.packages); }
    catch (error) { usesError = error instanceof Error ? error.message : String(error); }
    offerings = matches.map(item => ({
      ...item,
      ...details?.(item.package, item.id, matches.length === 1),
      ...(usesError === undefined ? {} : { usesError }),
      ...(matches.length === 1 ? inspectOfferingMetadata(host, item, locale) : {}),
    }));
  }

  const reconstructions: {
    readonly package: string;
    readonly symbol: string;
    readonly key: string;
    readonly scope: "local" | "official";
  }[] = [];
  for (const contribution of host.packages.contributions("hypit.nle-render")) {
    const value = contribution.value as {
      readonly pictureReconstructions?: readonly { readonly symbol?: unknown }[];
    } | undefined;
    const scope = isLocalComponentPackage(contribution.package) ? "local" as const : "official" as const;
    for (const entry of value?.pictureReconstructions ?? []) {
      if (typeof entry?.symbol !== "string" || entry.symbol.length === 0) continue;
      if (options.scope && options.scope !== "all" && scope !== options.scope) continue;
      reconstructions.push({
        package: contribution.package,
        symbol: entry.symbol,
        key: `${contribution.package}#${entry.symbol}`,
        scope,
      });
    }
  }

  return {
    root: host.boundary.root,
    local: host.components.localComponents(),
    diagnostics: host.components.diagnostics(),
    offerings,
    reconstructions,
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
    throw new HypitError("invalid-request", "invalid-component-path", "Component path must be relative to components/.");
  }
  const prefixed = cleaned === "components" || cleaned.startsWith("components/")
    ? cleaned
    : `components/${cleaned}`;
  assertProjectRelativePath(prefixed, "Component file");
  if (prefixed === "components" || !prefixed.startsWith("components/")) {
    throw new HypitError("invalid-request", "invalid-component-path", "Component path must stay inside components/.");
  }
  const segments = prefixed.split("/");
  if (segments.some(seg => SKIPPED_COMPONENT_DIRS.has(seg))) {
    throw new HypitError("invalid-request", "invalid-component-path", `Component path cannot reference restricted segment: ${prefixed}`);
  }
  return prefixed;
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
  options: { readonly slug?: string } = {},
) {
  const { componentsRoot, realComponents } = await resolveSafeComponentsRoot(host.boundary.root);
  const rawSlug = options.slug?.trim().replace(/^local\//u, "");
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
  if (rawSlug !== undefined && rawSlug.length > 0) {
    const normalizedRel = normalizeComponentRelPath(rawSlug);
    const slug = normalizedRel.slice("components/".length);
    const dirTarget = resolve(componentsRoot, slug);
    if (!isWithinDirectory(componentsRoot, dirTarget, false)) {
      throw new HypitError("invalid-request", "invalid-component-path", "Component slug must stay inside components/.");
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
      f.path === `components/${slug}`
      || f.path.startsWith(`components/${slug}.`)
      || f.path.startsWith(`components/${slug}/`),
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
  offeringDetails?: OfferingDetails,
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
    ...(offeringDetails === undefined ? {} : { offeringDetails }),
  });
  return {
    path: relPath,
    size: bytes,
    local: inspected.local,
    diagnostics: inspected.diagnostics,
    offerings: inspected.offerings,
    reconstructions: inspected.reconstructions,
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
    local: host.components.localComponents(),
    diagnostics: host.components.diagnostics(),
  };
}
