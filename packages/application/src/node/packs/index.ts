import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { cp, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyProjectAssetFile } from "@hypit/media";
import {
  assertPackComponentSlug,
  assertRemotePackId,
  createProjectManifest,
  normalizePackAssetRelPath,
  packAssetAdoptedPath,
  packComponentPackageName,
  packsIndexFormat,
  parsePackPackageName,
  projectCanvasFile,
  projectTimelineFile,
  resolvePackText,
  serializeProjectManifest,
  type ProjectPackageEnvironment,
} from "@hypit/project";
import { projectManifestFile } from "@hypit/project/node";
import type { ApplicationJobTracker } from "../../jobs.js";
import {
  PackItemMissingError,
  PackNotInstalledError,
  type AdoptedPackAssetEntry,
  type AdoptedPackComponentEntry,
  type AdoptPackItemsInput,
  type AdoptPackItemsResult,
  type ApplicationPacksChangeEvent,
  type ApplicationPacksChangeListener,
  type ApplicationPacksService,
  type InstallPackOptions,
  type InstallPackResult,
  type NewProjectFromPackInput,
  type NewProjectFromPackResult,
  type PacksProjection,
  type PacksRemoteIndex,
  type PackSlotsSummary,
  type ProjectedPack,
  type RemotePackIndexEntry,
  type RemovePackResult,
  type ResolvedPackLocalAsset,
} from "../../packs.js";
import {
  createCdnChannelSyncer,
  defaultOfficialCdnOrigin,
  normalizeCdnChannelUrl,
} from "../cdn-channel.js";
import {
  copyPackComponentIntoProject,
  packComponentBrowserEntryCandidates,
  packComponentEntryCandidates,
  resolveInsideDirectory,
  resolvePackComponentEntry,
  type CopyPackComponentIntoProjectRequest,
  type CopyPackComponentIntoProjectResult,
} from "./pack-component.js";
import {
  readLocalPackDirectory,
  scanLocalPacksDirectory,
  type LocalInstalledPack,
} from "./local-store.js";
import {
  isEngineVersionSatisfied,
  parsePackManifest,
  parsePacksIndex,
  sha256Hex,
  type ParsePackOptions,
} from "./parse.js";
import {
  seedBundledPacks,
  type BundledPackComponent,
  type BundledPackSpec,
} from "./seed.js";
import { extractZipSafely } from "./zip.js";

export {
  copyPackComponentIntoProject,
  extractZipSafely,
  isEngineVersionSatisfied,
  packComponentBrowserEntryCandidates,
  packComponentEntryCandidates,
  parsePackManifest,
  parsePacksIndex,
  resolveInsideDirectory,
  resolvePackComponentEntry,
  seedBundledPacks,
  sha256Hex,
  type BundledPackComponent,
  type BundledPackSpec,
  type CopyPackComponentIntoProjectRequest,
  type CopyPackComponentIntoProjectResult,
  type ParsePackOptions,
};

export const defaultOfficialPacksCatalogUrl = `${defaultOfficialCdnOrigin}/packs/v1/latest.json`;

export type PackGrantedObject = {
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly revision?: string;
  readonly expiresAt?: string;
};

export type PackContentGrantResolver = {
  resolvePack(input: {
    readonly packId: string;
    readonly revision?: string;
    readonly claimCode?: string;
    readonly signal?: AbortSignal;
  }): Promise<PackGrantedObject>;
};

export type ExternalPackComponentReference = {
  readonly packId: string;
  readonly slug: string;
};

export type PackAdoptedPackageInspection = {
  /** Present when an explicit `offering` was requested: `false` means the Offering is missing from the adopted package. */
  readonly offeringFound?: boolean;
  /** Referenced dependency components (`@<packId>/<slug>`) within the same Pack or bundled Packs. */
  readonly dependencyComponents: readonly ExternalPackComponentReference[];
  /** Pack-relative asset paths under `assets/` required by the adopted component or requested Offering. */
  readonly companionAssets: readonly string[];
};

export type PackAdoptedPackageInspector = (input: {
  readonly environment: ProjectPackageEnvironment;
  readonly packageName: string;
  readonly ownerPackId: string;
  readonly allowedDependencyPackIds: ReadonlySet<string>;
  readonly offering?: string;
}) => PackAdoptedPackageInspection;

export type OpenNodeApplicationPacksOptions = {
  readonly dataRoot: string;
  /** Disposable HTTP cache root for `packs/v1` index snapshots (defaults to `<dataRoot>/cache`). */
  readonly cacheRoot?: string;
  /** Official Packs pre-installed with this App release into `<dataRoot>/packs/<packId>/`. */
  readonly bundledPacks?: readonly BundledPackSpec[];
  /** Running Hypit engine semver (used to evaluate `minEngineVersion` and bundled Pack release sync). */
  readonly engineVersion?: string;
  /** Optional dynamic catalog URL resolver (overrides `HYPIT_PACKS_CATALOG_URL`). */
  readonly catalogUrl?: () => string | undefined;
  /** Optional shared ApplicationHost job tracker for streaming install progress and cancellation. */
  readonly jobs?: ApplicationJobTracker;
  /** Optional authenticator/granter for Cloud CDN Signed URLs on `/protected/packs/*`. */
  readonly resolveGrant?: PackContentGrantResolver;
  /** Product-supplied extractor for Offering dependency components and companion assets during `adopt`. */
  readonly inspectAdoptedPackage?: PackAdoptedPackageInspector;
  /** AST-based collector for `@<packId>/<slug>` component dependencies referenced by a Pack's timeline/canvas. */
  readonly collectExternalPackComponents?: (input: {
    readonly svmlText?: string;
    readonly canvasText?: string;
  }) => readonly ExternalPackComponentReference[];
};

export interface NodeApplicationPacksService extends ApplicationPacksService {
  readonly packsDir: string;
  readonly catalogCacheDir: string;
  readonly bundledPackIds: ReadonlySet<string>;
}

function defaultSlotsSummary(partial?: Partial<PackSlotsSummary>): PackSlotsSummary {
  return {
    hasSkill: partial?.hasSkill ?? false,
    hasComponents: partial?.hasComponents ?? false,
    hasAssets: partial?.hasAssets ?? false,
    hasTimeline: partial?.hasTimeline ?? false,
    hasCanvas: partial?.hasCanvas ?? false,
    hasScripts: partial?.hasScripts ?? false,
    componentCount: partial?.componentCount ?? 0,
    assetCount: partial?.assetCount ?? 0,
  };
}

function sortProjectedPacks(packs: ProjectedPack[]): ProjectedPack[] {
  const rank = (pack: ProjectedPack): number => {
    if (pack.bundled) return 0;
    if (pack.state === "ready") return 1;
    return 2;
  };
  return packs.sort((a, b) => {
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return a.id.localeCompare(b.id);
  });
}

class PackDownloadHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "PackDownloadHttpError";
  }
}

class PackInstallStatusError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "PackInstallStatusError";
  }
}

function isRevisionMismatchError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const candidate = error as { readonly status?: unknown; readonly code?: unknown };
  return candidate.status === 409 && candidate.code === "content_revision_mismatch";
}

async function downloadArchiveBytesWithProgress(input: {
  readonly url: string;
  readonly protectedDownload?: boolean;
  readonly expectedBytes?: number;
  readonly expectedSha256?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (fraction: number) => void;
}): Promise<Buffer> {
  input.signal?.throwIfAborted();
  let bytes: Buffer;

  if (input.url.startsWith("file://")) {
    bytes = await readFile(fileURLToPath(input.url), input.signal === undefined ? undefined : { signal: input.signal });
    input.onProgress?.(1);
  } else if (!input.url.startsWith("http://") && !input.url.startsWith("https://")) {
    if (isAbsolute(input.url)) {
      bytes = await readFile(input.url, input.signal === undefined ? undefined : { signal: input.signal });
      input.onProgress?.(1);
    } else {
      throw new Error("Unsupported Pack archive URL scheme.");
    }
  } else {
    const timeout = AbortSignal.timeout(300_000);
    const effectiveSignal = input.signal === undefined ? timeout : AbortSignal.any([input.signal, timeout]);
    const response = await fetch(input.url, {
      signal: effectiveSignal,
      redirect: input.protectedDownload ? "error" : "follow",
    });
    if (input.protectedDownload ? response.status !== 200 : !response.ok) {
      throw new PackDownloadHttpError(
        response.status,
        `Pack download failed (HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}).`,
      );
    }
    const headerLen = Number(response.headers.get("content-length"));
    const totalBytes = input.expectedBytes ?? (Number.isFinite(headerLen) && headerLen > 0 ? headerLen : undefined);
    if (response.body === null) {
      bytes = Buffer.from(await response.arrayBuffer());
      input.onProgress?.(1);
    } else {
      const chunks: Buffer[] = [];
      let received = 0;
      let lastReport = 0;
      const hash = createHash("sha256");
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          received += chunk.byteLength;
          if (input.expectedBytes !== undefined && received > input.expectedBytes) {
            throw new Error(`Pack archive exceeded expected ${input.expectedBytes} bytes.`);
          }
          hash.update(chunk);
          chunks.push(chunk);
          if (totalBytes !== undefined && totalBytes > 0 && input.onProgress !== undefined) {
            const now = Date.now();
            if (now - lastReport >= 50 || received >= totalBytes) {
              lastReport = now;
              input.onProgress(Math.min(1, received / totalBytes));
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
      bytes = Buffer.concat(chunks, received);
      if (input.expectedBytes !== undefined && bytes.byteLength !== input.expectedBytes) {
        throw new Error(`Pack archive size mismatch: expected ${input.expectedBytes} bytes, got ${bytes.byteLength}.`);
      }
      if (input.expectedSha256 !== undefined) {
        const actual = hash.digest("hex");
        if (actual.toLowerCase() !== input.expectedSha256.toLowerCase()) {
          throw new Error(`Pack archive SHA-256 mismatch: expected ${input.expectedSha256}, got ${actual}.`);
        }
      }
      return bytes;
    }
  }

  if (input.expectedBytes !== undefined && bytes.byteLength !== input.expectedBytes) {
    throw new Error(`Pack archive size mismatch: expected ${input.expectedBytes} bytes, got ${bytes.byteLength}.`);
  }
  if (input.expectedSha256 !== undefined) {
    const actual = sha256Hex(bytes);
    if (actual.toLowerCase() !== input.expectedSha256.toLowerCase()) {
      throw new Error(`Pack archive SHA-256 mismatch: expected ${input.expectedSha256}, got ${actual}.`);
    }
  }
  return bytes;
}

function resolveInsideAssetsDir(packDir: string, relPath: string): { readonly absPath: string; readonly cleanRelPath: string } {
  const cleanRelPath = normalizePackAssetRelPath(relPath, "Pack asset path");
  const assetsRoot = resolve(packDir, "assets");
  const candidate = resolve(assetsRoot, cleanRelPath);
  const rel = relative(assetsRoot, candidate);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Pack asset path "${relPath}" escapes Pack assets directory.`);
  }
  return { absPath: candidate, cleanRelPath };
}

/** Product-neutral fallback inspector scanning standard `catalog()` offerings without product-specific contribution strings. */
const defaultAdoptedPackageInspector: PackAdoptedPackageInspector = ({
  environment,
  packageName,
  ownerPackId,
  allowedDependencyPackIds,
  offering,
}) => {
  const catalogEntries = environment.catalog().filter(entry => entry.package === packageName);
  const matchingOfferings = offering === undefined
    ? catalogEntries
    : catalogEntries.filter(entry => entry.id === offering);
  const depOut: ExternalPackComponentReference[] = [];
  const seenDeps = new Set<string>();
  const assetsOut = new Set<string>();

  for (const entry of matchingOfferings) {
    const value = entry.value;
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as {
      readonly component?: { readonly package?: unknown };
      readonly operator?: { readonly package?: unknown };
      readonly assets?: unknown;
    };
    const symbolPkg = typeof record.component?.package === "string"
      ? record.component.package
      : typeof record.operator?.package === "string"
        ? record.operator.package
        : undefined;
    if (symbolPkg !== undefined && symbolPkg !== packageName) {
      const parsed = parsePackPackageName(symbolPkg);
      if (parsed !== undefined && (parsed.packId === ownerPackId || allowedDependencyPackIds.has(parsed.packId))) {
        const key = `${parsed.packId}/${parsed.slug}`;
        if (!seenDeps.has(key)) {
          seenDeps.add(key);
          depOut.push(parsed);
        }
      }
    }
    if (record.assets !== null && typeof record.assets === "object" && !Array.isArray(record.assets)) {
      for (const relPath of Object.values(record.assets as Readonly<Record<string, unknown>>)) {
        if (typeof relPath === "string" && relPath.trim().length > 0) {
          assetsOut.add(relPath.trim());
        }
      }
    }
  }

  return {
    ...(offering === undefined ? {} : { offeringFound: matchingOfferings.length > 0 }),
    dependencyComponents: depOut,
    companionAssets: [...assetsOut],
  };
};

export function openNodeApplicationPacks(
  options: OpenNodeApplicationPacksOptions,
): NodeApplicationPacksService {
  const packsDir = resolve(options.dataRoot, "packs");
  const catalogCacheDir = resolve(options.cacheRoot ?? join(options.dataRoot, "cache"), "channels", "packs");
  const bundledPacks = options.bundledPacks ?? [];
  const bundledPackIds = new Set(bundledPacks.map(spec => spec.manifest.id));
  const inspectAdoptedPackage = options.inspectAdoptedPackage ?? defaultAdoptedPackageInspector;
  const listeners = new Set<ApplicationPacksChangeListener>();
  const inFlightInstalls = new Map<string, Promise<InstallPackResult>>();
  let localCache: Map<string, LocalInstalledPack> | undefined;
  let closed = false;

  const emit = (event: ApplicationPacksChangeEvent = {}) => {
    if (closed) return;
    for (const listener of listeners) {
      try { listener(event); } catch { /* Observers cannot veto Pack updates. */ }
    }
  };

  let initTask: Promise<Map<string, LocalInstalledPack>> | undefined;
  const ensureReady = (): Promise<Map<string, LocalInstalledPack>> => {
    if (localCache !== undefined) return Promise.resolve(localCache);
    if (initTask !== undefined) return initTask;
    initTask = (async () => {
      if (bundledPacks.length > 0) {
        await seedBundledPacks({
          packsDir,
          packs: bundledPacks,
          ...(options.engineVersion === undefined ? {} : { releaseStamp: options.engineVersion }),
        });
      }
      const scanned = await scanLocalPacksDirectory(packsDir);
      localCache = scanned;
      return scanned;
    })().catch(error => {
      initTask = undefined;
      throw error;
    });
    return initTask;
  };

  // Start seeding & indexing eagerly in background so cold open is ready fast.
  void ensureReady().catch(() => undefined);

  const resolveCatalogUrl = (): string | undefined => {
    const configured = options.catalogUrl?.()?.trim()
      || process.env.HYPIT_PACKS_CATALOG_URL?.trim()
      || defaultOfficialPacksCatalogUrl;
    if (!configured || configured === "off" || configured === "none") return undefined;
    return normalizeCdnChannelUrl(configured, "packs/v1");
  };

  const emptyIndexBytes = Buffer.from(JSON.stringify({ format: packsIndexFormat, packs: [] }), "utf8");
  const emptyIndexRevision = sha256Hex(emptyIndexBytes);

  const syncer = createCdnChannelSyncer<PacksRemoteIndex>({
    channel: "packs/v1",
    cacheDir: catalogCacheDir,
    resolveUrl: resolveCatalogUrl,
    revalidateIntervalMs: 60_000,
    backgroundTimeoutMs: 4_000,
    refreshTimeoutMs: 8_000,
    parse: (raw, context) => parsePacksIndex(raw, context.baseUrl),
    loadBundled: async () => ({
      value: { format: packsIndexFormat, packs: [] },
      revision: emptyIndexRevision,
      rawBytes: emptyIndexBytes,
    }),
    onUpdated: () => emit({ catalogUpdated: true }),
  });

  async function loadRemoteIndex(
    refresh = false,
    loadOptions: { readonly strict?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<{
    readonly index: PacksRemoteIndex;
    readonly source: "local" | "cache" | "remote";
    readonly revision?: string;
  }> {
    const loaded = await syncer.load({
      refresh,
      ...(loadOptions.strict === true ? { strict: true } : {}),
      ...(loadOptions.signal === undefined ? {} : { signal: loadOptions.signal }),
    });
    return {
      index: loaded.value,
      source: loaded.source === "bundled" ? "local" : loaded.source,
      ...(loaded.source === "bundled" ? {} : { revision: loaded.revision }),
    };
  }

  function buildProjectedPack(input: {
    readonly local?: LocalInstalledPack;
    readonly remote?: RemotePackIndexEntry;
  }): ProjectedPack {
    const { local, remote } = input;
    if (local !== undefined) {
      const m = local.manifest;
      const incompatible = !isEngineVersionSatisfied(options.engineVersion, m.minEngineVersion);
      return {
        id: m.id,
        title: m.title,
        ...(m.description === undefined ? {} : { description: m.description }),
        ...(m.author === undefined ? {} : { author: m.author }),
        ...(m.minEngineVersion === undefined ? {} : { minEngineVersion: m.minEngineVersion }),
        ...(incompatible ? { incompatible: true } : {}),
        ...(remote?.entitlement === undefined ? {} : { entitlement: remote.entitlement }),
        ...(remote?.bytes === undefined ? {} : { bytes: remote.bytes }),
        ...(remote?.publishedAt === undefined ? {} : { publishedAt: remote.publishedAt }),
        ...(bundledPackIds.has(m.id) ? { bundled: true } : {}),
        state: "ready",
        directory: local.directory,
        slots: local.slots,
        components: local.components,
        assets: local.assets,
      };
    }

    const r = remote!;
    const incompatible = !isEngineVersionSatisfied(options.engineVersion, r.minEngineVersion);
    return {
      id: r.id,
      title: r.title,
      ...(r.description === undefined ? {} : { description: r.description }),
      ...(r.author === undefined ? {} : { author: r.author }),
      ...(r.minEngineVersion === undefined ? {} : { minEngineVersion: r.minEngineVersion }),
      ...(incompatible ? { incompatible: true } : {}),
      entitlement: r.entitlement,
      bytes: r.bytes,
      ...(r.publishedAt === undefined ? {} : { publishedAt: r.publishedAt }),
      ...(bundledPackIds.has(r.id) ? { bundled: true } : {}),
      state: "available",
      slots: defaultSlotsSummary(r.slots),
    };
  }

  async function observe(observeOptions?: { readonly refresh?: boolean }): Promise<PacksProjection> {
    const [localPacks, remoteLoaded] = await Promise.all([
      ensureReady(),
      loadRemoteIndex(observeOptions?.refresh === true),
    ]);
    const remoteById = new Map(remoteLoaded.index.packs.map(entry => [entry.id, entry] as const));
    const allIds = new Set<string>([...localPacks.keys(), ...remoteById.keys()]);
    const projected: ProjectedPack[] = [];
    for (const id of allIds) {
      const local = localPacks.get(id);
      const remote = remoteById.get(id);
      projected.push(buildProjectedPack({
        ...(local === undefined ? {} : { local }),
        ...(remote === undefined ? {} : { remote }),
      }));
    }
    return {
      source: remoteLoaded.source,
      ...(remoteLoaded.revision === undefined ? {} : { revision: remoteLoaded.revision }),
      ...(remoteLoaded.index.updatedAt === undefined ? {} : { updatedAt: remoteLoaded.index.updatedAt }),
      packs: sortProjectedPacks(projected),
    };
  }

  async function inspect(packId: string, inspectOptions?: { readonly refresh?: boolean }): Promise<ProjectedPack> {
    assertRemotePackId(packId, "Pack id");
    const [localPacks, remoteLoaded] = await Promise.all([
      ensureReady(),
      loadRemoteIndex(inspectOptions?.refresh === true),
    ]);
    const local = localPacks.get(packId);
    const remote = remoteLoaded.index.packs.find(entry => entry.id === packId);
    if (local === undefined && remote === undefined) {
      throw new Error(`Pack "${packId}" was not found locally or in the catalog.`);
    }
    return buildProjectedPack({
      ...(local === undefined ? {} : { local }),
      ...(remote === undefined ? {} : { remote }),
    });
  }

  async function install(packId: string, installOptions: InstallPackOptions = {}): Promise<InstallPackResult> {
    assertRemotePackId(packId, "Pack id");
    const cache = await ensureReady();
    const force = installOptions.force === true;

    const existingLocal = cache.get(packId);
    if (existingLocal !== undefined && !force) {
      return {
        packId,
        directory: existingLocal.directory,
        downloaded: false,
      };
    }

    const inFlight = inFlightInstalls.get(packId);
    if (inFlight !== undefined) return await inFlight;

    const run = (async (): Promise<InstallPackResult> => {
      let remoteLoaded = await loadRemoteIndex(force);
      let remote = remoteLoaded.index.packs.find(entry => entry.id === packId);
      if (remote === undefined && !force) {
        remoteLoaded = await loadRemoteIndex(true);
        remote = remoteLoaded.index.packs.find(entry => entry.id === packId);
      }

      if (remote !== undefined && remote.minEngineVersion !== undefined
        && !isEngineVersionSatisfied(options.engineVersion, remote.minEngineVersion)) {
        throw new Error(
          `Pack "${packId}" requires Hypit >= ${remote.minEngineVersion}`
          + (options.engineVersion === undefined ? "." : ` (current: ${options.engineVersion}).`),
        );
      }

      const controller = new AbortController();
      const signal = installOptions.signal === undefined
        ? controller.signal
        : AbortSignal.any([installOptions.signal, controller.signal]);
      const title = remote !== undefined ? (resolvePackText(remote.title) || packId) : packId;

      const execute = async (updateProgress?: (progress: number) => void): Promise<InstallPackResult> => {
        if (options.resolveGrant === undefined) {
          throw new Error(
            `Pack "${packId}" requires Hypit sign-in to download protected content (run \`hypit auth login\`).`,
          );
        }

        let activeLoaded = remoteLoaded;
        let activeRemote = remote;
        const attempt = { conflictUsed: false, cdnResignUsed: false };

        const assertEngineCompatible = (entry: RemotePackIndexEntry | undefined): void => {
          if (entry?.minEngineVersion !== undefined && !isEngineVersionSatisfied(options.engineVersion, entry.minEngineVersion)) {
            throw new Error(
              `Pack "${packId}" requires Hypit >= ${entry.minEngineVersion}`
              + (options.engineVersion === undefined ? "." : ` (current: ${options.engineVersion}).`),
            );
          }
        };

        const authorizeProtected = async (): Promise<PackGrantedObject> => {
          for (;;) {
            assertEngineCompatible(activeRemote);
            const currentRevision = activeRemote !== undefined ? activeLoaded.revision : undefined;
            try {
              const granted = await options.resolveGrant!.resolvePack({
                packId,
                ...(currentRevision === undefined ? {} : { revision: currentRevision }),
                ...(installOptions.claimCode === undefined ? {} : { claimCode: installOptions.claimCode }),
                signal,
              });
              if (currentRevision !== undefined && granted.revision !== undefined && granted.revision !== currentRevision) {
                throw new Error(`Pack "${packId}" authorization revision did not match current catalog revision.`);
              }
              if (activeRemote?.bytes !== undefined && granted.bytes !== activeRemote.bytes) {
                throw new Error(
                  `Pack "${packId}" authorization size (${granted.bytes}) did not match catalog size (${activeRemote.bytes}).`,
                );
              }
              if (granted.expiresAt !== undefined) {
                const expiresMs = Date.parse(granted.expiresAt);
                if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
                  throw new Error(`Pack "${packId}" download authorization has already expired.`);
                }
              }
              return granted;
            } catch (error) {
              if (!isRevisionMismatchError(error)) throw error;
              if (attempt.conflictUsed || currentRevision === undefined) {
                throw new PackInstallStatusError(
                  "content_revision_mismatch",
                  "Pack catalog is syncing. Please try again later.",
                  409,
                );
              }
              attempt.conflictUsed = true;
              const nextLoaded = await loadRemoteIndex(true, { strict: true, signal });
              if (nextLoaded.revision === undefined || nextLoaded.revision === currentRevision) {
                throw new PackInstallStatusError(
                  "content_revision_mismatch",
                  "Pack catalog is syncing. Please try again later.",
                  409,
                );
              }
              const nextRemote = nextLoaded.index.packs.find(entry => entry.id === packId);
              if (nextRemote === undefined) {
                throw new PackInstallStatusError(
                  "content_not_found",
                  `Pack "${packId}" has been removed from the catalog.`,
                  404,
                );
              }
              activeLoaded = nextLoaded;
              activeRemote = nextRemote;
            }
          }
        };

        let archiveBytes: Buffer;
        for (;;) {
          const granted = await authorizeProtected();
          try {
            archiveBytes = await downloadArchiveBytesWithProgress({
              url: granted.url,
              protectedDownload: true,
              expectedBytes: granted.bytes,
              expectedSha256: granted.sha256,
              signal,
              onProgress: fraction => updateProgress?.(fraction * 0.9),
            });
            break;
          } catch (error) {
            if (error instanceof PackDownloadHttpError && error.status === 403) {
              if (!attempt.cdnResignUsed) {
                attempt.cdnResignUsed = true;
                updateProgress?.(0);
                continue;
              }
              throw new PackInstallStatusError(
                "download_forbidden",
                `Pack "${packId}" download link expired or was rejected by CDN (HTTP 403). Please try again.`,
                502,
              );
            }
            throw error;
          }
        }
        signal.throwIfAborted();

        await mkdir(packsDir, { recursive: true });
        const targetDir = join(packsDir, packId);
        const stageDir = join(packsDir, `.${packId}.${randomUUID()}.tmp`);
        const backupDir = join(packsDir, `.${packId}.prev.${randomUUID()}.tmp`);

        try {
          updateProgress?.(0.93);
          await extractZipSafely(archiveBytes, stageDir);
          const manifestPath = join(stageDir, "pack.json");
          if (!existsSync(manifestPath)) {
            throw new Error(`Downloaded Pack "${packId}" archive is missing pack.json.`);
          }
          const parsedManifest = parsePackManifest(JSON.parse(await readFile(manifestPath, "utf8")));
          if (parsedManifest.id !== packId) {
            throw new Error(`Downloaded Pack archive declares id "${parsedManifest.id}", expected "${packId}".`);
          }
          if (parsedManifest.minEngineVersion !== undefined
            && !isEngineVersionSatisfied(options.engineVersion, parsedManifest.minEngineVersion)) {
            throw new Error(
              `Pack "${packId}" requires Hypit >= ${parsedManifest.minEngineVersion}`
              + (options.engineVersion === undefined ? "." : ` (current: ${options.engineVersion}).`),
            );
          }
          signal.throwIfAborted();

          updateProgress?.(0.98);
          const hadPrevious = existsSync(targetDir);
          if (hadPrevious) {
            await rename(targetDir, backupDir);
          }
          try {
            await rename(stageDir, targetDir);
          } catch (error) {
            if (hadPrevious && existsSync(backupDir) && !existsSync(targetDir)) {
              await rename(backupDir, targetDir).catch(() => undefined);
            }
            throw error;
          }
          if (existsSync(backupDir)) {
            await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
          }
          const indexed = await readLocalPackDirectory(targetDir, packId);
          if (indexed !== undefined) {
            cache.set(packId, indexed);
          }
          updateProgress?.(1);
          emit({ packId });
          return {
            packId,
            directory: realpathSync(targetDir),
            downloaded: true,
            bytes: archiveBytes.byteLength,
          };
        } catch (error) {
          await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
          throw error;
        }
      };

      if (options.jobs !== undefined) {
        return await options.jobs.track(
          {
            id: `pack.install:${packId}`,
            kind: "pack",
            title: `Installing ${title}`,
            progress: 0,
            cancel: () => controller.abort(new Error(`Installation cancelled for Pack "${packId}".`)),
          },
          job => execute(progress => job.update({ progress })),
        );
      }
      return await execute();
    })().finally(() => {
      inFlightInstalls.delete(packId);
    });

    inFlightInstalls.set(packId, run);
    return await run;
  }

  async function remove(packId: string): Promise<RemovePackResult> {
    assertRemotePackId(packId, "Pack id");
    const cache = await ensureReady();
    const targetDir = join(packsDir, packId);
    const hadEntry = cache.delete(packId);
    const existedOnDisk = existsSync(targetDir);
    if (!hadEntry && !existedOnDisk) {
      return { packId, removed: false };
    }
    await rm(targetDir, { recursive: true, force: true });
    emit({ packId });
    return { packId, removed: true };
  }

  async function adopt(input: AdoptPackItemsInput): Promise<AdoptPackItemsResult> {
    const cache = await ensureReady();
    if (input.items.length === 0) {
      return { components: [], assets: [] };
    }

    type ComponentAdoptPlan = {
      readonly packId: string;
      readonly slug: string;
      readonly offerings: Set<string>;
      readonly adoptAllOfferings: boolean;
    };
    const componentByKey = new Map<string, ComponentAdoptPlan>();
    const componentRequests: ComponentAdoptPlan[] = [];
    const assetRequests: { readonly packId: string; readonly rawPath: string }[] = [];
    const seenAssets = new Set<string>();
    const neededPackIds = new Set<string>();

    for (const item of input.items) {
      assertRemotePackId(item.packId, "Pack id");
      neededPackIds.add(item.packId);
      if (item.kind === "component") {
        assertPackComponentSlug(item.slug, "Pack component slug");
        const offering = item.offering?.trim() || undefined;
        const key = `${item.packId}/${item.slug}`;
        const existing = componentByKey.get(key);
        if (existing === undefined) {
          const plan: ComponentAdoptPlan = {
            packId: item.packId,
            slug: item.slug,
            offerings: new Set(offering === undefined ? [] : [offering]),
            adoptAllOfferings: offering === undefined,
          };
          componentByKey.set(key, plan);
          componentRequests.push(plan);
        } else if (offering === undefined) {
          (existing as { adoptAllOfferings: boolean }).adoptAllOfferings = true;
        } else {
          existing.offerings.add(offering);
        }
      } else {
        const rawPath = item.path.trim();
        if (rawPath.length === 0) {
          throw new Error(`Pack "${item.packId}" asset adoption requires a non-empty path.`);
        }
        const key = `${item.packId}/${rawPath}`;
        if (!seenAssets.has(key)) {
          seenAssets.add(key);
          assetRequests.push({ packId: item.packId, rawPath });
        }
      }
    }

    // Pure-local precondition check: ALL referenced Packs must be present in the local read-only cache.
    const localPacks = new Map<string, LocalInstalledPack>();
    const missingPackIds: string[] = [];
    for (const packId of neededPackIds) {
      const pack = cache.get(packId);
      if (pack === undefined) {
        missingPackIds.push(packId);
      } else {
        localPacks.set(packId, pack);
      }
    }
    if (missingPackIds.length > 0) {
      throw new PackNotInstalledError(missingPackIds);
    }

    // Pre-validate all component and explicit asset targets before mutating the project.
    const resolvedComponents = componentRequests.map(req => {
      const pack = localPacks.get(req.packId)!;
      const entry = pack.components.find(c => c.slug === req.slug);
      if (entry === undefined) {
        throw new PackItemMissingError({
          packId: req.packId,
          itemKind: "component",
          target: req.slug,
          message: `Local Pack "${req.packId}" does not contain component "${req.slug}". Reinstall the Pack cache if corrupted.`,
        });
      }
      const sourcePath = join(pack.directory, entry.path);
      if (!existsSync(sourcePath)) {
        throw new PackItemMissingError({
          packId: req.packId,
          itemKind: "component",
          target: req.slug,
          message: `Local Pack "${req.packId}" component "${req.slug}" is missing on disk. Reinstall the Pack cache.`,
        });
      }
      return {
        ...req,
        sourcePath,
        sharedDir: pack.hasSharedComponents ? join(pack.directory, "components", "_shared") : undefined,
      };
    });

    type ResolvedAssetPlan = {
      readonly packId: string;
      readonly cleanRelPath: string;
      readonly absPath: string;
      readonly mediaType: string;
      readonly companionOf?: string;
    };
    const assetPlan: ResolvedAssetPlan[] = [];
    const plannedAssetKeys = new Set<string>();

    for (const { packId, rawPath } of assetRequests) {
      const pack = localPacks.get(packId)!;
      const { absPath, cleanRelPath } = resolveInsideAssetsDir(pack.directory, rawPath);
      const fileStat = await stat(absPath).catch(() => undefined);
      if (fileStat?.isFile() !== true) {
        throw new PackItemMissingError({
          packId,
          itemKind: "asset",
          target: cleanRelPath,
          message: `Local Pack "${packId}" does not contain asset "${cleanRelPath}". Reinstall the Pack cache if corrupted.`,
        });
      }
      const classified = classifyProjectAssetFile(cleanRelPath);
      if (classified === undefined) {
        throw new Error(`Pack "${packId}" asset "${cleanRelPath}" is not a supported Hypit asset file.`);
      }
      const key = `${packId}/${cleanRelPath}`;
      if (!plannedAssetKeys.has(key)) {
        plannedAssetKeys.add(key);
        assetPlan.push({ packId, cleanRelPath, absPath, mediaType: classified.mediaType });
      }
    }

    // Step 1: copy components into project by value (reusing existing copies), then refresh environment once.
    const adoptedComponents: AdoptedPackComponentEntry[] = [];
    const requestedOfferingsByPkg = new Map<string, readonly string[] | undefined>();
    if (resolvedComponents.length > 0) {
      if (input.project.components === undefined) {
        throw new Error("Project Component Service is unavailable on this Host.");
      }
      let anyWritten = false;
      for (const item of resolvedComponents) {
        const adopted = await copyPackComponentIntoProject({
          projectRoot: input.project.boundary.root,
          packId: item.packId,
          slug: item.slug,
          sourcePath: item.sourcePath,
          ...(item.sharedDir === undefined ? {} : { sharedDir: item.sharedDir }),
        });
        if (!adopted.reused) anyWritten = true;
        requestedOfferingsByPkg.set(
          adopted.package,
          item.adoptAllOfferings ? undefined : [...item.offerings],
        );
        adoptedComponents.push({
          kind: "component",
          packId: item.packId,
          slug: item.slug,
          package: adopted.package,
          adoptedPath: adopted.adoptedPath,
          reused: adopted.reused,
        });
      }
      const loadedPackages = new Set(input.project.components.environment.packages());
      const needsRefresh = anyWritten || adoptedComponents.some(entry => !loadedPackages.has(entry.package));
      if (needsRefresh) {
        await input.project.components.refresh();
      }

      // Step 1b: inspect adopted packages (at requested Offering granularity) for same-Pack / bundled-Pack dependencies.
      const envAfterFirstRefresh = input.project.components.environment;
      const loadedAfterFirstRefresh = new Set(envAfterFirstRefresh.packages());
      const adoptedComponentKeys = new Set(adoptedComponents.map(entry => `${entry.packId}/${entry.slug}`));
      const depComponents: ExternalPackComponentReference[] = [];
      const companionAssetsByComponent: { readonly packId: string; readonly packageName: string; readonly assets: readonly string[] }[] = [];

      const collectPackageInspections = (
        env: ProjectPackageEnvironment,
        comp: AdoptedPackComponentEntry,
        offerings: readonly string[] | undefined,
      ): readonly ExternalPackComponentReference[] => {
        const deps: ExternalPackComponentReference[] = [];
        const assets = new Set<string>();
        const targets = offerings === undefined ? [undefined] : offerings;
        for (const offeringId of targets) {
          const inspected = inspectAdoptedPackage({
            environment: env,
            packageName: comp.package,
            ownerPackId: comp.packId,
            allowedDependencyPackIds: bundledPackIds,
            ...(offeringId === undefined ? {} : { offering: offeringId }),
          });
          if (offeringId !== undefined && inspected.offeringFound === false) {
            throw new PackItemMissingError({
              packId: comp.packId,
              itemKind: "offering",
              target: `${comp.package}#${offeringId}`,
              message: `Local Pack "${comp.packId}" component "${comp.package}" does not export offering "${offeringId}".`,
            });
          }
          for (const dep of inspected.dependencyComponents) deps.push(dep);
          for (const assetRel of inspected.companionAssets) assets.add(assetRel);
        }
        if (assets.size > 0) {
          companionAssetsByComponent.push({
            packId: comp.packId,
            packageName: comp.package,
            assets: [...assets],
          });
        }
        return deps;
      };

      for (const comp of adoptedComponents) {
        const requestedOfferings = requestedOfferingsByPkg.get(comp.package);
        for (const dep of collectPackageInspections(envAfterFirstRefresh, comp, requestedOfferings)) {
          const depKey = `${dep.packId}/${dep.slug}`;
          const depPkgName = packComponentPackageName(dep.packId, dep.slug);
          if (adoptedComponentKeys.has(depKey) || loadedAfterFirstRefresh.has(depPkgName)) continue;
          adoptedComponentKeys.add(depKey);
          depComponents.push(dep);
        }
      }

      if (depComponents.length > 0) {
        const missingDepPacks: string[] = [];
        for (const dep of depComponents) {
          if (!localPacks.has(dep.packId)) {
            const pack = cache.get(dep.packId);
            if (pack === undefined) missingDepPacks.push(dep.packId);
            else localPacks.set(dep.packId, pack);
          }
        }
        if (missingDepPacks.length > 0) {
          throw new PackNotInstalledError(missingDepPacks);
        }
        let anyDepWritten = false;
        const newlyAdoptedDeps: AdoptedPackComponentEntry[] = [];
        for (const dep of depComponents) {
          const pack = localPacks.get(dep.packId)!;
          const entry = pack.components.find(c => c.slug === dep.slug);
          if (entry === undefined) {
            throw new PackItemMissingError({
              packId: dep.packId,
              itemKind: "component",
              target: dep.slug,
              message: `Local Pack "${dep.packId}" does not contain required dependency component "${dep.slug}".`,
            });
          }
          const adopted = await copyPackComponentIntoProject({
            projectRoot: input.project.boundary.root,
            packId: dep.packId,
            slug: dep.slug,
            sourcePath: join(pack.directory, entry.path),
            ...(pack.hasSharedComponents ? { sharedDir: join(pack.directory, "components", "_shared") } : {}),
          });
          if (!adopted.reused) anyDepWritten = true;
          const depRecord: AdoptedPackComponentEntry = {
            kind: "component",
            packId: dep.packId,
            slug: dep.slug,
            package: adopted.package,
            adoptedPath: adopted.adoptedPath,
            reused: adopted.reused,
          };
          adoptedComponents.push(depRecord);
          newlyAdoptedDeps.push(depRecord);
        }
        const loadedNow = new Set(input.project.components.environment.packages());
        if (anyDepWritten || depComponents.some(dep => !loadedNow.has(packComponentPackageName(dep.packId, dep.slug)))) {
          await input.project.components.refresh();
        }
        const envAfterDepRefresh = input.project.components.environment;
        for (const depComp of newlyAdoptedDeps) {
          collectPackageInspections(envAfterDepRefresh, depComp, undefined);
        }
      }

      // Step 2: resolve companion assets collected from adopted components / Offerings.
      for (const group of companionAssetsByComponent) {
        const pack = localPacks.get(group.packId);
        if (pack === undefined) continue;
        for (const defaultAssetRel of group.assets) {
          let resolved: { readonly absPath: string; readonly cleanRelPath: string };
          try {
            resolved = resolveInsideAssetsDir(pack.directory, defaultAssetRel);
          } catch {
            continue;
          }
          const key = `${group.packId}/${resolved.cleanRelPath}`;
          if (plannedAssetKeys.has(key)) continue;
          const fileStat = await stat(resolved.absPath).catch(() => undefined);
          if (fileStat?.isFile() !== true) continue;
          const classified = classifyProjectAssetFile(resolved.cleanRelPath);
          if (classified === undefined) continue;
          plannedAssetKeys.add(key);
          assetPlan.push({
            packId: group.packId,
            cleanRelPath: resolved.cleanRelPath,
            absPath: resolved.absPath,
            mediaType: classified.mediaType,
            companionOf: group.packageName,
          });
        }
      }
    }

    // Step 3: copy explicit + companion assets by value via neutral `assets.adoptFile`, then refresh once.
    const adoptedAssets: AdoptedPackAssetEntry[] = [];
    if (assetPlan.length > 0) {
      if (typeof input.project.assets.adoptFile !== "function") {
        throw new Error("Project Asset Service does not support local file adoption on this Host.");
      }
      let anyAssetWritten = false;
      for (const item of assetPlan) {
        const adopted = await input.project.assets.adoptFile({
          sourcePath: item.absPath,
          targetPath: packAssetAdoptedPath(item.packId, item.cleanRelPath),
          mediaType: item.mediaType,
          refresh: false,
        });
        if (!adopted.reused) anyAssetWritten = true;
        adoptedAssets.push({
          kind: "asset",
          packId: item.packId,
          relPath: item.cleanRelPath,
          adoptedPath: adopted.reference.path,
          mediaType: item.mediaType,
          reused: adopted.reused,
          ...(item.companionOf === undefined ? {} : { companionOf: item.companionOf }),
        });
      }
      if (anyAssetWritten) {
        await input.project.assets.refresh();
      }
    }

    return {
      components: adoptedComponents,
      assets: adoptedAssets,
    };
  }

  async function newProjectFromPack(input: NewProjectFromPackInput): Promise<NewProjectFromPackResult> {
    assertRemotePackId(input.packId, "Pack id");
    const cache = await ensureReady();

    const pack = cache.get(input.packId);
    if (pack === undefined) {
      throw new PackNotInstalledError([input.packId]);
    }

    const destination = resolve(input.destinationDir);
    if (existsSync(destination)) {
      const existingManifest = join(destination, projectManifestFile);
      if (existsSync(existingManifest) && input.overwrite !== true) {
        throw new Error(`Destination "${destination}" already contains a Hypit project.`);
      }
    }

    const srcTimeline = join(pack.directory, projectTimelineFile);
    const svmlText = existsSync(srcTimeline) ? await readFile(srcTimeline, "utf8") : undefined;
    const srcCanvas = join(pack.directory, projectCanvasFile);
    const canvasText = existsSync(srcCanvas) ? await readFile(srcCanvas, "utf8") : undefined;

    // Self-containment rule: only own components and pre-installed bundled Packs may be referenced.
    const ownSlugs = new Set(pack.components.map(c => c.slug));
    const rawExternalRefs = options.collectExternalPackComponents?.({
      ...(svmlText === undefined ? {} : { svmlText }),
      ...(canvasText === undefined ? {} : { canvasText }),
    }) ?? [];
    const bundledRefs: ExternalPackComponentReference[] = [];
    const seenBundled = new Set<string>();
    for (const ref of rawExternalRefs) {
      assertRemotePackId(ref.packId, "Pack id");
      assertPackComponentSlug(ref.slug, "Pack component slug");
      if (ref.packId === pack.id && ownSlugs.has(ref.slug)) continue;
      if (!bundledPackIds.has(ref.packId)) {
        throw new Error(
          `Pack "${pack.id}" violates self-containment: references external Pack component "@${ref.packId}/${ref.slug}".`,
        );
      }
      const key = `${ref.packId}/${ref.slug}`;
      if (!seenBundled.has(key)) {
        seenBundled.add(key);
        bundledRefs.push(ref);
      }
    }

    const missingBundledPacks: string[] = [];
    const resolvedBundledComponents: { readonly refPack: LocalInstalledPack; readonly refComp: LocalInstalledPack["components"][number] }[] = [];
    for (const ref of bundledRefs) {
      const refPack = cache.get(ref.packId);
      if (refPack === undefined) {
        missingBundledPacks.push(ref.packId);
        continue;
      }
      const refComp = refPack.components.find(c => c.slug === ref.slug);
      if (refComp === undefined) {
        throw new PackItemMissingError({
          packId: ref.packId,
          itemKind: "component",
          target: ref.slug,
          message: `Pack "${pack.id}" references component "@${ref.packId}/${ref.slug}", which is not present in bundled Pack "${ref.packId}".`,
        });
      }
      resolvedBundledComponents.push({ refPack, refComp });
    }
    if (missingBundledPacks.length > 0) {
      throw new PackNotInstalledError(missingBundledPacks);
    }

    if (input.overwrite === true && existsSync(destination)) {
      await rm(join(destination, "components", "packs"), { recursive: true, force: true }).catch(() => undefined);
    }
    await mkdir(destination, { recursive: true });

    const name = input.name?.trim() || resolvePackText(pack.manifest.title) || pack.id;
    const manifest = createProjectManifest({ name });
    await writeFile(join(destination, projectManifestFile), serializeProjectManifest(manifest), "utf8");

    const hasTimeline = svmlText !== undefined;
    if (svmlText !== undefined) {
      await writeFile(join(destination, projectTimelineFile), svmlText, "utf8");
    }

    const hasCanvas = canvasText !== undefined;
    if (canvasText !== undefined) {
      await writeFile(join(destination, projectCanvasFile), canvasText, "utf8");
    }

    const srcAssets = join(pack.directory, "assets");
    if (existsSync(srcAssets)) {
      await cp(srcAssets, join(destination, "assets"), { recursive: true, force: true });
    }

    const copiedComponents: string[] = [];
    const copiedSet = new Set<string>();
    const sharedDir = pack.hasSharedComponents ? join(pack.directory, "components", "_shared") : undefined;
    for (const comp of pack.components) {
      const copied = await copyPackComponentIntoProject({
        projectRoot: destination,
        packId: pack.id,
        slug: comp.slug,
        sourcePath: join(pack.directory, comp.path),
        ...(sharedDir === undefined ? {} : { sharedDir }),
      });
      copiedComponents.push(copied.package);
      copiedSet.add(copied.package);
    }

    for (const { refPack, refComp } of resolvedBundledComponents) {
      const pkgName = packComponentPackageName(refPack.id, refComp.slug);
      if (copiedSet.has(pkgName)) continue;
      const refShared = refPack.hasSharedComponents ? join(refPack.directory, "components", "_shared") : undefined;
      const copied = await copyPackComponentIntoProject({
        projectRoot: destination,
        packId: refPack.id,
        slug: refComp.slug,
        sourcePath: join(refPack.directory, refComp.path),
        ...(refShared === undefined ? {} : { sharedDir: refShared }),
      });
      copiedComponents.push(copied.package);
      copiedSet.add(copied.package);
    }

    const skillCandidate = join(pack.directory, "SKILL.md");
    return {
      packId: pack.id,
      projectRoot: realpathSync(destination),
      name,
      hasTimeline,
      hasCanvas,
      copiedComponents,
      ...(existsSync(skillCandidate) ? { skillPath: skillCandidate } : {}),
    };
  }

  async function resolveLocalAsset(packId: string, relPath: string): Promise<ResolvedPackLocalAsset | undefined> {
    assertRemotePackId(packId, "Pack id");
    const cache = await ensureReady();
    const local = cache.get(packId);
    if (local === undefined) return undefined;
    const { absPath, cleanRelPath } = resolveInsideAssetsDir(local.directory, relPath);
    const info = await stat(absPath).catch(() => undefined);
    if (info?.isFile() !== true) return undefined;
    const classified = classifyProjectAssetFile(cleanRelPath);
    return {
      packId,
      relPath: cleanRelPath,
      absPath: realpathSync(absPath),
      mediaType: classified?.mediaType ?? "application/octet-stream",
      bytes: info.size,
    };
  }

  return {
    packsDir,
    catalogCacheDir,
    bundledPackIds,
    observe,
    inspect,
    install,
    remove,
    adopt,
    newProjectFromPack,
    resolveLocalAsset,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      closed = true;
      syncer.close();
      listeners.clear();
    },
  };
}
