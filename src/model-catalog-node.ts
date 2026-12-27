import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExecutionFinding } from "@hypit/execution";
import { loadCapabilityCatalog, type CapabilityCatalog } from "@hypit/execution/node";
import {
  isCapabilityProtocolId, readCapabilityDescriptor,
  type CapabilityDescriptor, type CapabilityProtocolId,
} from "@hypit/execution/model";
import {
  createCdnChannelSyncer,
  defaultOfficialCdnOrigin,
  normalizeCdnChannelUrl,
  parseCdnPointer,
  type CdnChannelPointer,
  type CdnChannelSyncer,
} from "@hypit/application/node";
import { nodeHypitDataRoot } from "./node-data-root.js";

export const bundledModelDirectory = fileURLToPath(new URL("../models/", import.meta.url));
export const modelPublicationFormat = "hypit.models.v1";
export const defaultOfficialModelsUrl = `${defaultOfficialCdnOrigin}/models/v1/latest.json`;

export type OfficialModelCatalog = {
  readonly revision: string;
  readonly descriptors: readonly CapabilityDescriptor[];
  readonly defaults: Readonly<Partial<Record<CapabilityProtocolId, string>>>;
  readonly findings: readonly ExecutionFinding[];
  readonly publishedAt?: string;
};

export type NodeModelCatalogSnapshot = CapabilityCatalog & {
  readonly official: OfficialModelCatalog;
  readonly source: "bundled" | "cache" | "remote";
};

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid ${label}.`);
  return value as Record<string, unknown>;
}

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function modelIdHint(raw: unknown, index: number): string {
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const id = (raw as { id?: unknown }).id;
    if (typeof id === "string" && id.trim() !== "") return id.trim();
  }
  return `models[${index}]`;
}

export type ReadOfficialModelsSnapshotOptions = {
  readonly revision: string;
  readonly strict?: boolean;
  readonly publishedAt?: string;
};

/**
 * Parse a `hypit.models.v1` snapshot.
 * In strict mode (build/sync), any incompatible model or default throws.
 * In tolerant mode (runtime CDN hot-update), individual models requiring newer protocols or fields
 * are isolated into warning findings while compatible models continue working.
 */
export function readOfficialModelsSnapshot(
  raw: unknown,
  options: ReadOfficialModelsSnapshotOptions,
): OfficialModelCatalog {
  const strict = options.strict ?? false;
  const root = object(raw, "models snapshot");
  if (root.format !== modelPublicationFormat || Object.keys(root).some(key => !["format", "defaults", "models"].includes(key))) {
    throw new Error("Unsupported models snapshot.");
  }
  if (!Array.isArray(root.models) || root.models.length === 0) {
    throw new Error("The official model catalog is empty.");
  }
  const findings: ExecutionFinding[] = [];
  const descriptors: CapabilityDescriptor[] = [];
  const byId = new Map<string, CapabilityDescriptor>();

  for (let index = 0; index < root.models.length; index += 1) {
    const entry = root.models[index];
    let descriptor: CapabilityDescriptor;
    try {
      descriptor = readCapabilityDescriptor(entry);
    } catch (error) {
      if (strict) throw error;
      findings.push({
        severity: "warning",
        code: "capability-incompatible",
        message: `Skipped official model ${modelIdHint(entry, index)}: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }
    if (byId.has(descriptor.id)) {
      if (strict) throw new Error(`Duplicate model descriptor "${descriptor.id}" in official model snapshot.`);
      findings.push({
        severity: "warning",
        code: "capability-duplicate",
        message: `Skipped duplicate official model ${descriptor.id}.`,
      });
      continue;
    }
    byId.set(descriptor.id, descriptor);
    descriptors.push(descriptor);
  }

  if (descriptors.length === 0) {
    throw new Error("Official model snapshot contains no compatible models.");
  }

  const rawDefaults = object(root.defaults, "official defaults");
  const defaults: Partial<Record<CapabilityProtocolId, string>> = {};
  for (const [protocol, id] of Object.entries(rawDefaults)) {
    if (!isCapabilityProtocolId(protocol)) {
      if (strict) throw new Error(`Official default for ${protocol} names an unsupported protocol.`);
      continue;
    }
    const model = typeof id === "string" ? byId.get(id) : undefined;
    if (model?.protocol !== protocol || model.status !== "active") {
      if (strict) {
        throw new Error(`Official default for ${protocol} must name an active model of that protocol.`);
      }
      findings.push({
        severity: "warning",
        code: "default-incompatible",
        message: `Official default "${String(id)}" for ${protocol} is unavailable in this version.`,
      });
      continue;
    }
    defaults[protocol] = model.id;
  }

  for (const model of descriptors) {
    if (model.status !== "active" || !isCapabilityProtocolId(model.protocol) || Object.hasOwn(defaults, model.protocol)) continue;
    if (strict) throw new Error(`Missing official default for ${model.protocol}.`);
    defaults[model.protocol] = model.id;
    findings.push({
      severity: "info",
      code: "default-fallback",
      message: `Using ${model.id} as fallback default for ${model.protocol}.`,
    });
  }

  return {
    revision: options.revision,
    descriptors,
    defaults,
    findings,
    ...(options.publishedAt === undefined ? {} : { publishedAt: options.publishedAt }),
  };
}

async function readBundledSnapshot(directory: string): Promise<{
  readonly catalog: OfficialModelCatalog;
  readonly rawBytes: Buffer;
  readonly pointer: CdnChannelPointer;
}> {
  const [snapshotBytes, pointerBytes] = await Promise.all([
    readFile(join(directory, "snapshot.json")),
    readFile(join(directory, "latest.json"), "utf8"),
  ]);
  const pointer = parseCdnPointer(JSON.parse(pointerBytes), "models/v1");
  const actualRevision = digest(snapshotBytes);
  if (actualRevision !== pointer.revision) {
    throw new Error(`Bundled models snapshot digest mismatch: expected ${pointer.revision}, got ${actualRevision}.`);
  }
  const catalog = readOfficialModelsSnapshot(JSON.parse(snapshotBytes.toString("utf8")), {
    revision: actualRevision,
    strict: true,
    publishedAt: pointer.publishedAt,
  });
  return { catalog, rawBytes: snapshotBytes, pointer };
}

/** Read and strictly verify the bundled single-file official models snapshot. */
export async function loadOfficialModelCatalog(directory = bundledModelDirectory): Promise<OfficialModelCatalog> {
  const { catalog } = await readBundledSnapshot(directory);
  return catalog;
}

async function mergeLocalCapabilities(
  dataRoot: string,
  official: OfficialModelCatalog,
  source: "bundled" | "cache" | "remote",
): Promise<NodeModelCatalogSnapshot> {
  const local = await loadCapabilityCatalog([join(dataRoot, "capabilities")], official.descriptors);
  return {
    descriptors: local.descriptors,
    findings: [...official.findings, ...local.findings],
    official,
    source,
  };
}

export function resolveOfficialModelsCatalogUrl(override?: string | null): string | undefined {
  if (override === null) return undefined;
  const raw = override !== undefined
    ? override.trim()
    : (process.env.HYPIT_MODELS_CATALOG_URL?.trim() || defaultOfficialModelsUrl);
  if (raw === "" || raw.toLowerCase() === "off") return undefined;
  return normalizeCdnChannelUrl(raw, "models/v1");
}

export type OfficialModelCatalogSourceOptions = {
  readonly dataRoot?: string;
  readonly bundledDirectory?: string;
  /** Explicit CDN URL override, callback, or `null` to disable remote sync. */
  readonly catalogUrl?: string | null | (() => string | null | undefined);
  readonly fetch?: typeof globalThis.fetch;
  readonly revalidateIntervalMs?: number;
  readonly pollIntervalMs?: number;
  readonly onUpdated?: (snapshot: NodeModelCatalogSnapshot) => void;
};

export type OfficialModelCatalogSource = {
  load(options?: { readonly refresh?: boolean; readonly signal?: AbortSignal }): Promise<NodeModelCatalogSnapshot>;
  checkNow(): void;
  close(): void;
};

/**
 * Open the live official model catalog syncer backed by `https://cdn.hypit.ai/models/v1/latest.json`,
 * atomic local disk cache (`<dataRoot>/models/official/`), bundled cold-start fallback,
 * and read-only merge with user descriptors in `<dataRoot>/capabilities/`.
 */
export function openOfficialModelCatalogSource(options: OfficialModelCatalogSourceOptions = {}): OfficialModelCatalogSource {
  const dataRoot = options.dataRoot ?? nodeHypitDataRoot();
  const bundledDirectory = options.bundledDirectory ?? bundledModelDirectory;
  const resolveUrl = () => {
    const raw = typeof options.catalogUrl === "function" ? options.catalogUrl() : options.catalogUrl;
    return resolveOfficialModelsCatalogUrl(raw);
  };

  let closed = false;
  const syncer: CdnChannelSyncer<OfficialModelCatalog> = createCdnChannelSyncer<OfficialModelCatalog>({
    channel: "models/v1",
    cacheDir: join(dataRoot, "models", "official"),
    resolveUrl,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    revalidateIntervalMs: options.revalidateIntervalMs ?? 5 * 60_000,
    ...(options.pollIntervalMs === undefined ? {} : { pollIntervalMs: options.pollIntervalMs }),
    parse: (raw, context) => readOfficialModelsSnapshot(raw, {
      revision: context.revision,
      strict: false,
      ...(context.publishedAt === undefined ? {} : { publishedAt: context.publishedAt }),
    }),
    loadBundled: async () => {
      const { catalog, rawBytes, pointer } = await readBundledSnapshot(bundledDirectory);
      return { value: catalog, revision: catalog.revision, rawBytes, publishedAt: pointer.publishedAt };
    },
    onUpdated: snapshot => {
      if (closed || options.onUpdated === undefined) return;
      void mergeLocalCapabilities(dataRoot, snapshot.value, snapshot.source)
        .then(merged => {
          if (!closed) options.onUpdated?.(merged);
        })
        .catch(() => undefined);
    },
  });

  return {
    async load(loadOptions = {}): Promise<NodeModelCatalogSnapshot> {
      const snapshot = await syncer.load(loadOptions);
      return await mergeLocalCapabilities(dataRoot, snapshot.value, snapshot.source);
    },
    checkNow() {
      syncer.checkNow();
    },
    close() {
      closed = true;
      syncer.close();
    },
  };
}

/**
 * One-shot load of the local model catalog (verified disk cache or bundled snapshot, merged with
 * `<dataRoot>/capabilities/`) without triggering background network timers.
 */
export async function loadNodeModelCatalog(
  dataRoot = nodeHypitDataRoot(),
  directory = bundledModelDirectory,
): Promise<NodeModelCatalogSnapshot> {
  if (directory !== bundledModelDirectory) {
    const official = await loadOfficialModelCatalog(directory);
    return await mergeLocalCapabilities(dataRoot, official, "bundled");
  }
  const source = openOfficialModelCatalogSource({
    dataRoot,
    bundledDirectory: directory,
    catalogUrl: null,
  });
  try {
    // Check disk cache for the default CDN URL if present, without making network calls.
    const cacheDir = join(dataRoot, "models", "official");
    const targetUrl = resolveOfficialModelsCatalogUrl();
    if (targetUrl !== undefined) {
      try {
        const meta = JSON.parse(await readFile(join(cacheDir, "meta.json"), "utf8")) as {
          format?: unknown; channel?: unknown; url?: unknown; revision?: unknown; publishedAt?: unknown;
        };
        if (
          meta.format === "hypit.cdn-cache-meta.v1"
          && meta.channel === "models/v1"
          && meta.url === targetUrl
          && typeof meta.revision === "string"
        ) {
          const bytes = await readFile(join(cacheDir, "snapshot.json"));
          if (digest(bytes) === meta.revision) {
            const official = readOfficialModelsSnapshot(JSON.parse(bytes.toString("utf8")), {
              revision: meta.revision,
              strict: false,
              ...(typeof meta.publishedAt === "string" ? { publishedAt: meta.publishedAt } : {}),
            });
            return await mergeLocalCapabilities(dataRoot, official, "cache");
          }
        }
      } catch {
        // Fall through to bundled snapshot cleanly.
      }
    }
    return await source.load();
  } finally {
    source.close();
  }
}
