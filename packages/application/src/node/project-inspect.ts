import { extname, resolve } from "node:path";
import { readProjectMediaAssetReinterpretPatch } from "@hypit/media/asset/service";
import { isLocalComponentPackage, type ProjectHost } from "@hypit/project";
import type { NodeProjectHost } from "@hypit/project/node";

type ProjectAssetCatalogEntry = Awaited<ReturnType<ProjectHost["assets"]["observe"]>>["entries"][number];

const audiovisualMediaTypes: Readonly<Record<string, string>> = {
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".exr": "image/x-exr",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
};

export function inferAudiovisualMediaType(filePath: string): string | undefined {
  return audiovisualMediaTypes[extname(filePath).toLowerCase()];
}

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

export async function importProjectAssetFile(
  host: NodeProjectHost,
  request: {
    readonly sourcePath: string;
    readonly target?: string;
    readonly displayName?: string;
    readonly folder?: string;
    readonly link?: boolean;
  },
) {
  const sourcePath = resolve(request.sourcePath);
  const filePolicy = request.link === true ? "link" as const : "copy" as const;
  const audiovisualType = inferAudiovisualMediaType(sourcePath);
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
      mediaType: audiovisualType,
      filePolicy,
      ...(target === undefined ? {} : { target }),
      ...(request.displayName === undefined ? {} : { displayName: request.displayName }),
      ...(request.folder === undefined ? {} : { folder: request.folder }),
    });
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
    filePolicy,
    ...(target === undefined ? {} : { target }),
    ...(request.folder === undefined ? {} : { folder: request.folder }),
  });
  const entry = adopted.catalog.entries.find(item => item.reference.path === adopted.reference.path);
  return { reference: adopted.reference, kind: entry?.state !== "invalid" ? entry?.kind : undefined, entry };
}

type OfferingKind = "component" | "process" | "adjust" | "transition" | "other";

export type ProjectedComponentOffering = {
  readonly package: string;
  readonly id: string;
  readonly symbol: string;
  readonly key: string;
  readonly kind: OfferingKind;
  readonly role: string;
  readonly scope: "local" | "official";
  readonly title: string;
  readonly medium?: "picture" | "audio";
  readonly scopes?: readonly ("item" | "track" | "bus")[];
  readonly temporal?: boolean;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly duration?: unknown;
  readonly inspector?: unknown;
};

function normalizeOfferingKind(rawKind: string): OfferingKind {
  switch (rawKind) {
    case "hypit.nle-component": return "component";
    case "hypit.nle-process": return "process";
    case "hypit.nle-adjust": return "adjust";
    case "hypit.nle-transition": return "transition";
    default: return "other";
  }
}

function offeringSymbol(kind: OfferingKind, value: Record<string, unknown>, fallbackId: string): string {
  if (kind === "component") {
    const ref = value.component as { readonly symbol?: unknown } | undefined;
    if (typeof ref?.symbol === "string") return ref.symbol;
  }
  if (kind === "process" || kind === "adjust" || kind === "transition") {
    const ref = (value.operator ?? value.transition) as { readonly symbol?: unknown } | undefined;
    if (typeof ref?.symbol === "string") return ref.symbol;
  }
  return fallbackId;
}

function offeringParameters(kind: OfferingKind, value: Record<string, unknown>): Readonly<Record<string, unknown>> {
  const direct = value.parameters;
  if (direct !== null && typeof direct === "object" && !Array.isArray(direct)) {
    return direct as Readonly<Record<string, unknown>>;
  }
  if (kind === "adjust") {
    const onItem = value.onItem as { readonly parameters?: unknown } | undefined;
    if (onItem?.parameters !== null && typeof onItem?.parameters === "object" && !Array.isArray(onItem?.parameters)) {
      return onItem.parameters as Readonly<Record<string, unknown>>;
    }
  }
  return {};
}

function collectComponentRoles(host: ProjectHost): ReadonlyMap<string, string> {
  const roles = new Map<string, string>();
  for (const contribution of host.packages.contributions("hypit.nle-component-definition")) {
    const value = contribution.value as {
      readonly components?: readonly { readonly component?: { readonly package?: string; readonly symbol?: string }; readonly role?: string }[];
    } | undefined;
    for (const def of value?.components ?? []) {
      if (typeof def.component?.package === "string" && typeof def.component?.symbol === "string" && typeof def.role === "string") {
        roles.set(`${def.component.package}#${def.component.symbol}`, def.role);
      }
    }
  }
  return roles;
}

function inferOfferingRole(
  kind: OfferingKind,
  packageName: string,
  symbol: string,
  value: Record<string, unknown>,
  componentRoles: ReadonlyMap<string, string>,
): string {
  if (kind === "component") {
    return componentRoles.get(`${packageName}#${symbol}`) ?? "component";
  }
  if (kind === "transition") return "transition";
  if (kind === "process") {
    if (value.medium === "audio") return "audio";
    return value.temporal === true ? "animation" : "style";
  }
  if (kind === "adjust") {
    if (value.role === "filter" || value.role === "effect") return value.role;
    return value.onItem !== undefined ? "filter" : "effect";
  }
  return kind;
}

function projectInspectorForOffering(
  host: ProjectHost,
  offering: ProjectedComponentOffering,
  locale = "en",
): unknown {
  const text = Object.assign(
    (key: string, fallback: string) => host.packages.message(offering.package, locale, key, fallback),
    { locale },
  );
  for (const contribution of host.packages.contributions("hypit.nle-inspector-presentation")) {
    if (contribution.package !== offering.package) continue;
    const value = contribution.value as {
      readonly components?: readonly {
        readonly component?: { readonly package?: string; readonly symbol?: string };
        readonly project?: (ctx: unknown, text: unknown) => unknown;
      }[];
      readonly operators?: readonly {
        readonly operator?: { readonly package?: string; readonly symbol?: string };
        readonly project?: (ctx: unknown, text: unknown) => unknown;
      }[];
      readonly transitions?: readonly {
        readonly operator?: { readonly package?: string; readonly symbol?: string };
        readonly project?: (ctx: unknown, text: unknown) => unknown;
      }[];
    } | undefined;
    if (offering.kind === "component") {
      const entry = value?.components?.find(item => item.component?.package === offering.package && item.component?.symbol === offering.symbol);
      if (entry?.project !== undefined) {
        try {
          return entry.project({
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
        } catch {
          return undefined;
        }
      }
    } else if (offering.kind === "process" || offering.kind === "adjust") {
      const entry = value?.operators?.find(item => item.operator?.package === offering.package && item.operator?.symbol === offering.symbol);
      if (entry?.project !== undefined) {
        try {
          return entry.project({ parameters: offering.parameters }, text);
        } catch {
          return undefined;
        }
      }
    } else if (offering.kind === "transition") {
      const entry = value?.transitions?.find(item => item.operator?.package === offering.package && item.operator?.symbol === offering.symbol);
      if (entry?.project !== undefined) {
        try {
          return entry.project({
            transition: {
              id: "inspect-preview",
              operator: { package: offering.package, symbol: offering.symbol },
              parameters: offering.parameters,
            },
          }, text);
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

export async function inspectProjectComponents(
  host: NodeProjectHost,
  options: {
    readonly refresh?: boolean;
    readonly role?: string;
    readonly scope?: "all" | "local" | "official";
    readonly query?: string;
    readonly locale?: string;
  } = {},
) {
  if (options.refresh) {
    await host.components.refresh();
  }
  const locale = options.locale ?? "en";
  const componentRoles = collectComponentRoles(host);
  const allOfferings: ProjectedComponentOffering[] = host.packages.catalog().map(item => {
    const kind = normalizeOfferingKind(item.kind);
    const value = (item.value !== null && typeof item.value === "object" && !Array.isArray(item.value)
      ? item.value
      : {}) as Record<string, unknown>;
    const symbol = offeringSymbol(kind, value, item.id);
    const role = inferOfferingRole(kind, item.package, symbol, value, componentRoles);
    const scope = isLocalComponentPackage(item.package) ? "local" as const : "official" as const;
    const title = item.titleMessage !== undefined
      ? host.packages.message(item.package, locale, item.titleMessage, item.title)
      : item.title;
    const medium = kind === "process" && (value.medium === "picture" || value.medium === "audio") ? value.medium : undefined;
    const scopes = Array.isArray(value.scopes) && value.scopes.every(s => s === "item" || s === "track" || s === "bus")
      ? value.scopes as readonly ("item" | "track" | "bus")[]
      : undefined;
    const temporal = typeof value.temporal === "boolean" ? value.temporal : undefined;
    return {
      package: item.package,
      id: item.id,
      symbol,
      key: `${item.package}#${symbol}`,
      kind,
      role,
      scope,
      title,
      ...(medium === undefined ? {} : { medium }),
      ...(scopes === undefined ? {} : { scopes }),
      ...(temporal === undefined ? {} : { temporal }),
      parameters: offeringParameters(kind, value),
      ...(value.duration === undefined ? {} : { duration: value.duration }),
    };
  });

  let offerings = allOfferings;
  if (options.scope && options.scope !== "all") {
    offerings = offerings.filter(item => item.scope === options.scope);
  }
  if (options.role) {
    offerings = offerings.filter(item => item.role === options.role || item.kind === options.role);
  }
  if (options.query) {
    const q = options.query.trim();
    const matches = offerings.filter(item =>
      item.key === q
      || `${item.package}#${item.id}` === q
      || item.package === q
      || (item.scope === "local" && item.package === `local/${q}`),
    );
    offerings = matches.map(item => {
      const inspector = projectInspectorForOffering(host, item, locale);
      return inspector === undefined ? item : { ...item, inspector };
    });
  }

  return {
    root: host.boundary.root,
    local: host.components.localComponents(),
    diagnostics: host.components.diagnostics(),
    offerings,
  };
}
