import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync, watch, type FSWatcher } from "node:fs";
import { cp, lstat, mkdir, readFile, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyProjectAssetFile } from "@hypit/media";
import {
  createProjectManifest,
  projectCanvasFile,
  projectTimelineFile,
  serializeProjectManifest,
  type ProjectPackageEnvironment,
} from "@hypit/project";
import { projectManifestFile } from "@hypit/project/node";
import type { ApplicationJobTracker } from "../../jobs.js";
import {
  assertPackComponentSlug,
  assertPackId,
  corePackId,
  packComponentPackageName,
  PackNotInstalledError,
  packsIndexFormat,
  parsePackPackageName,
  resolvePackText,
  type AdoptedPackAssetEntry,
  type AdoptedPackComponentEntry,
  type AdoptPackItemsInput,
  type AdoptPackItemsResult,
  type ApplicationPacksChangeEvent,
  type ApplicationPacksChangeListener,
  type ApplicationPacksService,
  type InstallPackOptions,
  type InstallPackResult,
  type LinkPackResult,
  type NewProjectFromPackInput,
  type NewProjectFromPackResult,
  type PackManifest,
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
  compareSemver,
  isEngineVersionSatisfied,
  parsePackManifest,
  parsePacksIndex,
  sha256Hex,
  type ParsePackOptions,
} from "./parse.js";
import {
  loadDefaultHypitPackManifest,
  seedCoreHypitPack,
  type SeedCorePackPackage,
} from "./seed.js";
import { extractZipSafely } from "./zip.js";

export {
  compareSemver,
  copyPackComponentIntoProject,
  extractZipSafely,
  isEngineVersionSatisfied,
  loadDefaultHypitPackManifest,
  packComponentBrowserEntryCandidates,
  packComponentEntryCandidates,
  parsePackManifest,
  parsePacksIndex,
  resolveInsideDirectory,
  resolvePackComponentEntry,
  sha256Hex,
  type CopyPackComponentIntoProjectRequest,
  type CopyPackComponentIntoProjectResult,
  type ParsePackOptions,
  type SeedCorePackPackage,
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

export type OpenNodeApplicationPacksOptions = {
  readonly dataRoot: string;
  /** Disposable HTTP cache root for `packs/v1` index snapshots (defaults to `<dataRoot>/cache`). */
  readonly cacheRoot?: string;
  /** Optional core packages seeded into `<dataRoot>/packs/hypit.core/` on first launch / App upgrade. */
  readonly corePackages?: readonly SeedCorePackPackage[];
  /** Optional override for the seeded `hypit.core` Pack manifest. */
  readonly coreManifest?: PackManifest;
  /** Running Hypit engine semver (used to evaluate `minEngineVersion`). */
  readonly engineVersion?: string;
  /** Optional dynamic catalog URL resolver (overrides `HYPIT_PACKS_CATALOG_URL`). */
  readonly catalogUrl?: () => string | undefined;
  /** Optional dynamic list of pinned Pack IDs from `ApplicationSettings.pinnedPacks`. */
  readonly pinnedPacks?: () => readonly string[];
  /** Optional shared ApplicationHost job tracker for streaming install progress and cancellation. */
  readonly jobs?: ApplicationJobTracker;
  /** Optional authenticator/granter for Cloud CDN Signed URLs on `/protected/packs/*`. */
  readonly resolveGrant?: PackContentGrantResolver;
  /** AST-based collector for external `@<packId>/<slug>` component dependencies referenced by a Pack's timeline/canvas. */
  readonly collectExternalPackComponents?: (input: {
    readonly svmlText?: string;
    readonly canvasText?: string;
  }) => readonly ExternalPackComponentReference[];
  /** Watch `<dataRoot>/packs/` for external drops/edits (defaults to true). */
  readonly watch?: boolean;
};

export interface NodeApplicationPacksService extends ApplicationPacksService {
  readonly packsDir: string;
  readonly catalogCacheDir: string;
}

export function isProtectedCdnUrl(urlString: string | undefined): boolean {
  if (urlString === undefined) return false;
  try {
    const parsed = new URL(urlString);
    return (parsed.protocol === "https:" || parsed.protocol === "http:")
      && parsed.pathname.startsWith("/protected/");
  } catch {
    return false;
  }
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
    if (pack.pinned) return 0;
    if (pack.id === corePackId) return 1;
    if (pack.id.startsWith("my.")) return 2;
    if (pack.state === "ready") return 3;
    return 4;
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
  const normalized = relPath.trim().replaceAll("\\", "/").replace(/^\/+/u, "");
  const segments = normalized.split("/");
  if (
    normalized.length === 0
    || segments.some(seg => seg.length === 0 || seg === "." || seg === ".." || seg.startsWith("."))
  ) {
    throw new Error(`Invalid Pack asset path "${relPath}".`);
  }
  const assetsRoot = resolve(packDir, "assets");
  const candidate = resolve(assetsRoot, normalized);
  const rel = relative(assetsRoot, candidate);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Pack asset path "${relPath}" escapes Pack assets directory.`);
  }
  return { absPath: candidate, cleanRelPath: segments.join("/") };
}

function extractDeclaredDefaultAssets(
  environment: ProjectPackageEnvironment,
  packageName: string,
): readonly string[] {
  const out = new Set<string>();
  const visitEntry = (entry: unknown) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return;
    const slots = (entry as { readonly declaredAssetSlots?: unknown }).declaredAssetSlots;
    if (!Array.isArray(slots)) return;
    for (const slot of slots) {
      if (slot !== null && typeof slot === "object" && !Array.isArray(slot)) {
        const defaultAsset = (slot as { readonly defaultAsset?: unknown }).defaultAsset;
        if (typeof defaultAsset === "string" && defaultAsset.trim().length > 0) {
          out.add(defaultAsset.trim());
        }
      }
    }
  };
  for (const contribution of environment.contributions("hypit.nle-authoring")) {
    if (contribution.package !== packageName) continue;
    const value = contribution.value;
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as {
      readonly components?: unknown;
      readonly operators?: unknown;
      readonly transitions?: unknown;
    };
    if (Array.isArray(record.components)) record.components.forEach(visitEntry);
    if (Array.isArray(record.operators)) record.operators.forEach(visitEntry);
    if (Array.isArray(record.transitions)) record.transitions.forEach(visitEntry);
  }
  for (const offering of environment.catalog()) {
    if (offering.package !== packageName) continue;
    const value = offering.value;
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    const assets = (value as { readonly assets?: unknown }).assets;
    if (assets === null || typeof assets !== "object" || Array.isArray(assets)) continue;
    for (const relPath of Object.values(assets as Readonly<Record<string, unknown>>)) {
      if (typeof relPath === "string" && relPath.trim().length > 0) {
        out.add(relPath.trim());
      }
    }
  }
  return [...out];
}

function extractOfferingDependencyComponents(
  environment: ProjectPackageEnvironment,
  packageName: string,
  ownerPackId: string,
): readonly { readonly packId: string; readonly slug: string }[] {
  const out: { readonly packId: string; readonly slug: string }[] = [];
  const seen = new Set<string>();
  for (const offering of environment.catalog()) {
    if (offering.package !== packageName) continue;
    const value = offering.value;
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as {
      readonly component?: { readonly package?: unknown };
      readonly operator?: { readonly package?: unknown };
    };
    const symbolPkg = typeof record.component?.package === "string"
      ? record.component.package
      : typeof record.operator?.package === "string"
        ? record.operator.package
        : undefined;
    if (symbolPkg === undefined || symbolPkg === packageName) continue;
    const parsed = parsePackPackageName(symbolPkg);
    if (parsed === undefined) continue;
    if (parsed.packId !== corePackId && parsed.packId !== ownerPackId) continue;
    const key = `${parsed.packId}/${parsed.slug}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(parsed);
    }
  }
  return out;
}

export function openNodeApplicationPacks(
  options: OpenNodeApplicationPacksOptions,
): NodeApplicationPacksService {
  const packsDir = resolve(options.dataRoot, "packs");
  const catalogCacheDir = resolve(options.cacheRoot ?? join(options.dataRoot, "cache"), "channels", "packs");
  const listeners = new Set<ApplicationPacksChangeListener>();
  const inFlightInstalls = new Map<string, Promise<InstallPackResult>>();
  let watcher: FSWatcher | undefined;
  let watchDebounce: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const emit = (event: ApplicationPacksChangeEvent = {}) => {
    if (closed) return;
    for (const listener of listeners) {
      try { listener(event); } catch { /* Observers cannot veto Pack updates. */ }
    }
  };

  let seedTask: Promise<void> | undefined;
  const ensureSeeded = (): Promise<void> => {
    if (seedTask !== undefined) return seedTask;
    seedTask = (async () => {
      if (options.corePackages !== undefined && options.corePackages.length > 0) {
        const manifest = options.coreManifest ?? loadDefaultHypitPackManifest();
        await seedCoreHypitPack({
          packsDir,
          manifest,
          packages: options.corePackages,
        });
      }
      if (options.watch !== false && !closed && watcher === undefined && existsSync(packsDir)) {
        startWatcher();
      }
    })();
    return seedTask;
  };

  // Start seeding eagerly in background so cold open is ready fast.
  void ensureSeeded().catch(() => undefined);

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
    revalidateIntervalMs: 30_000,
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

  function startWatcher(): void {
    if (watcher !== undefined || closed || options.watch === false || !existsSync(packsDir)) return;
    try {
      watcher = watch(packsDir, { recursive: true, persistent: false }, (_event, filename) => {
        if (closed) return;
        if (typeof filename === "string" && filename.split(/[\\/]/u).some(seg => seg.startsWith("."))) return;
        if (watchDebounce !== undefined) clearTimeout(watchDebounce);
        watchDebounce = setTimeout(() => {
          watchDebounce = undefined;
          emit({});
        }, 120);
        watchDebounce.unref();
      });
      watcher.on("error", () => {
        watcher?.close();
        watcher = undefined;
      });
    } catch {
      // Best-effort watching; explicit observe/install still reads disk truth directly.
    }
  }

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
    readonly pinnedSet: ReadonlySet<string>;
  }): ProjectedPack {
    const { local, remote, pinnedSet } = input;
    if (local !== undefined) {
      const m = local.manifest;
      const incompatible = !isEngineVersionSatisfied(options.engineVersion, m.minEngineVersion);
      const updateAvailable = remote !== undefined && compareSemver(remote.version, m.version) > 0;
      return {
        id: m.id,
        version: m.version,
        title: m.title,
        ...(m.description === undefined ? {} : { description: m.description }),
        ...(m.author === undefined ? {} : { author: m.author }),
        ...(m.minEngineVersion === undefined ? {} : { minEngineVersion: m.minEngineVersion }),
        ...(incompatible ? { incompatible: true } : {}),
        ...(remote?.entitlement === undefined ? {} : { entitlement: remote.entitlement }),
        ...(remote?.bytes === undefined ? {} : { bytes: remote.bytes }),
        pinned: pinnedSet.has(m.id),
        state: "ready",
        ...(local.linked ? { linked: true } : {}),
        ...(updateAvailable ? { updateAvailable: true, remoteVersion: remote!.version } : {}),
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
      version: r.version,
      title: r.title,
      ...(r.description === undefined ? {} : { description: r.description }),
      ...(r.author === undefined ? {} : { author: r.author }),
      ...(r.minEngineVersion === undefined ? {} : { minEngineVersion: r.minEngineVersion }),
      ...(incompatible ? { incompatible: true } : {}),
      entitlement: r.entitlement,
      bytes: r.bytes,
      pinned: pinnedSet.has(r.id),
      state: "available",
      slots: defaultSlotsSummary(r.slots),
    };
  }

  async function observe(observeOptions?: { readonly refresh?: boolean }): Promise<PacksProjection> {
    await ensureSeeded();
    const [localPacks, remoteLoaded] = await Promise.all([
      scanLocalPacksDirectory(packsDir),
      loadRemoteIndex(observeOptions?.refresh === true),
    ]);
    const pinnedSet = new Set(options.pinnedPacks?.() ?? []);
    const remoteById = new Map(remoteLoaded.index.packs.map(entry => [entry.id, entry] as const));
    const allIds = new Set<string>([...localPacks.keys(), ...remoteById.keys()]);
    const projected: ProjectedPack[] = [];
    for (const id of allIds) {
      const local = localPacks.get(id);
      const remote = remoteById.get(id);
      projected.push(buildProjectedPack({
        ...(local === undefined ? {} : { local }),
        ...(remote === undefined ? {} : { remote }),
        pinnedSet,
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
    assertPackId(packId, "Pack id");
    await ensureSeeded();
    const [local, remoteLoaded] = await Promise.all([
      readLocalPackDirectory(join(packsDir, packId), packId),
      loadRemoteIndex(inspectOptions?.refresh === true),
    ]);
    const remote = remoteLoaded.index.packs.find(entry => entry.id === packId);
    if (local === undefined && remote === undefined) {
      throw new Error(`Pack "${packId}" was not found locally or in the catalog.`);
    }
    const pinnedSet = new Set(options.pinnedPacks?.() ?? []);
    return buildProjectedPack({
      ...(local === undefined ? {} : { local }),
      ...(remote === undefined ? {} : { remote }),
      pinnedSet,
    });
  }

  async function install(packId: string, installOptions: InstallPackOptions = {}): Promise<InstallPackResult> {
    assertPackId(packId, "Pack id");
    await ensureSeeded();
    const update = installOptions.update === true;
    const force = installOptions.force === true;

    const existingLocal = await readLocalPackDirectory(join(packsDir, packId), packId);
    if (existingLocal !== undefined && !update && !force) {
      return {
        packId,
        version: existingLocal.manifest.version,
        directory: existingLocal.directory,
        downloaded: false,
        updated: false,
      };
    }

    const inFlight = inFlightInstalls.get(packId);
    if (inFlight !== undefined) return await inFlight;

    const run = (async (): Promise<InstallPackResult> => {
      let remoteLoaded = await loadRemoteIndex(update || force);
      let remote = remoteLoaded.index.packs.find(entry => entry.id === packId);
      if (remote === undefined && !update && !force) {
        remoteLoaded = await loadRemoteIndex(true);
        remote = remoteLoaded.index.packs.find(entry => entry.id === packId);
      }
      if (remote === undefined) {
        if (existingLocal !== undefined) {
          return {
            packId,
            version: existingLocal.manifest.version,
            directory: existingLocal.directory,
            downloaded: false,
            updated: false,
          };
        }
        throw new Error(`Pack "${packId}" was not found in the remote catalog.`);
      }

      if (existingLocal !== undefined && update && !force && compareSemver(remote.version, existingLocal.manifest.version) <= 0) {
        return {
          packId,
          version: existingLocal.manifest.version,
          directory: existingLocal.directory,
          downloaded: false,
          updated: false,
        };
      }

      if (remote.minEngineVersion !== undefined && !isEngineVersionSatisfied(options.engineVersion, remote.minEngineVersion)) {
        throw new Error(
          `Pack "${packId}@${remote.version}" requires Hypit >= ${remote.minEngineVersion}`
          + (options.engineVersion === undefined ? "." : ` (current: ${options.engineVersion}).`),
        );
      }

      const controller = new AbortController();
      const signal = installOptions.signal === undefined
        ? controller.signal
        : AbortSignal.any([installOptions.signal, controller.signal]);
      const title = resolvePackText(remote.title) || packId;

      const execute = async (updateProgress?: (progress: number) => void): Promise<InstallPackResult> => {
        let activeLoaded = remoteLoaded;
        let activeRemote: RemotePackIndexEntry = remote;
        const attempt = { conflictUsed: false, cdnResignUsed: false };

        const assertInstallable = (entry: RemotePackIndexEntry | undefined): RemotePackIndexEntry => {
          if (entry === undefined) {
            throw new PackInstallStatusError(
              "content_not_found",
              `Pack "${packId}" is no longer available in the catalog.`,
              404,
            );
          }
          if (entry.minEngineVersion !== undefined && !isEngineVersionSatisfied(options.engineVersion, entry.minEngineVersion)) {
            throw new Error(
              `Pack "${packId}@${entry.version}" requires Hypit >= ${entry.minEngineVersion}`
              + (options.engineVersion === undefined ? "." : ` (current: ${options.engineVersion}).`),
            );
          }
          return entry;
        };

        const authorizeProtected = async (): Promise<PackGrantedObject> => {
          if (options.resolveGrant === undefined) {
            throw new Error(
              `Pack "${packId}" requires Hypit sign-in to download protected content (run \`hypit auth login\`).`,
            );
          }
          for (;;) {
            const currentRemote = assertInstallable(activeRemote);
            const currentRevision = activeLoaded.revision;
            try {
              const granted = await options.resolveGrant.resolvePack({
                packId,
                ...(currentRevision === undefined ? {} : { revision: currentRevision }),
                ...(installOptions.claimCode === undefined ? {} : { claimCode: installOptions.claimCode }),
                signal,
              });
              if (currentRevision !== undefined && granted.revision !== undefined && granted.revision !== currentRevision) {
                throw new Error(`Pack "${packId}" authorization revision did not match current catalog revision.`);
              }
              if (currentRemote.bytes !== undefined && granted.bytes !== currentRemote.bytes) {
                throw new Error(
                  `Pack "${packId}" authorization size (${granted.bytes}) did not match catalog size (${currentRemote.bytes}).`,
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
              if (attempt.conflictUsed) {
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
          let downloadUrl: string;
          let expectedSha256: string | undefined;
          let expectedBytes: number | undefined = activeRemote.bytes;

          const directUrl = activeRemote.archiveUrl;
          const needsGrant = directUrl === undefined || isProtectedCdnUrl(directUrl);
          if (needsGrant) {
            const granted = await authorizeProtected();
            downloadUrl = granted.url;
            expectedSha256 = granted.sha256;
            expectedBytes = granted.bytes;
          } else {
            downloadUrl = directUrl;
          }

          try {
            archiveBytes = await downloadArchiveBytesWithProgress({
              url: downloadUrl,
              protectedDownload: needsGrant,
              ...(expectedBytes === undefined ? {} : { expectedBytes }),
              ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
              signal,
              onProgress: fraction => updateProgress?.(fraction * 0.9),
            });
            break;
          } catch (error) {
            if (needsGrant && error instanceof PackDownloadHttpError && error.status === 403) {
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
          signal.throwIfAborted();

          updateProgress?.(0.98);
          const prevInfo = await lstat(targetDir).catch(() => undefined);
          const hadPrevious = prevInfo !== undefined;
          if (hadPrevious) {
            if (prevInfo.isSymbolicLink()) {
              await unlink(targetDir);
            } else {
              await rename(targetDir, backupDir);
            }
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
          updateProgress?.(1);
          startWatcher();
          emit({ packId });
          return {
            packId,
            version: parsedManifest.version,
            directory: realpathSync(targetDir),
            downloaded: true,
            updated: existingLocal !== undefined,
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
    assertPackId(packId, "Pack id");
    await ensureSeeded();
    const targetDir = join(packsDir, packId);
    const info = await lstat(targetDir).catch(() => undefined);
    if (info === undefined) {
      return { packId, removed: false, unlinked: false };
    }
    if (info.isSymbolicLink()) {
      await unlink(targetDir);
      emit({ packId });
      return { packId, removed: true, unlinked: true };
    }
    await rm(targetDir, { recursive: true, force: true });
    emit({ packId });
    return { packId, removed: true, unlinked: false };
  }

  async function link(sourceDir: string): Promise<LinkPackResult> {
    await ensureSeeded();
    const absSource = realpathSync(resolve(sourceDir));
    const manifestPath = join(absSource, "pack.json");
    if (!existsSync(manifestPath)) {
      throw new Error(`Directory "${absSource}" does not contain a pack.json manifest.`);
    }
    const manifest = parsePackManifest(JSON.parse(await readFile(manifestPath, "utf8")));
    await mkdir(packsDir, { recursive: true });
    const linkPath = join(packsDir, manifest.id);
    const existing = await lstat(linkPath).catch(() => undefined);
    if (existing !== undefined) {
      if (existing.isSymbolicLink()) {
        await unlink(linkPath);
      } else {
        throw new Error(
          `Pack "${manifest.id}" is already installed at ${linkPath}. Remove it first with \`hypit pack remove ${manifest.id}\` before linking.`,
        );
      }
    }
    await symlink(absSource, linkPath, "junction");
    startWatcher();
    emit({ packId: manifest.id });
    return {
      packId: manifest.id,
      version: manifest.version,
      directory: linkPath,
      target: absSource,
    };
  }

  async function unlinkPack(packId: string): Promise<RemovePackResult> {
    assertPackId(packId, "Pack id");
    await ensureSeeded();
    const targetDir = join(packsDir, packId);
    const info = await lstat(targetDir).catch(() => undefined);
    if (info === undefined) {
      return { packId, removed: false, unlinked: false };
    }
    if (!info.isSymbolicLink()) {
      throw new Error(`Pack "${packId}" is not a linked Pack; use \`hypit pack remove ${packId}\` to uninstall it.`);
    }
    await unlink(targetDir);
    emit({ packId });
    return { packId, removed: true, unlinked: true };
  }

  async function adopt(input: AdoptPackItemsInput): Promise<AdoptPackItemsResult> {
    await ensureSeeded();
    if (input.items.length === 0) {
      return { components: [], assets: [] };
    }

    const componentRequests: { readonly packId: string; readonly slug: string }[] = [];
    const seenComponents = new Set<string>();
    const assetRequests: { readonly packId: string; readonly rawPath: string }[] = [];
    const seenAssets = new Set<string>();
    const neededPackIds = new Set<string>();

    for (const item of input.items) {
      assertPackId(item.packId, "Pack id");
      neededPackIds.add(item.packId);
      if (item.kind === "component") {
        assertPackComponentSlug(item.slug, "Pack component slug");
        const key = `${item.packId}/${item.slug}`;
        if (!seenComponents.has(key)) {
          seenComponents.add(key);
          componentRequests.push({ packId: item.packId, slug: item.slug });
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

    // Pure-local precondition check: ALL referenced Packs must be installed locally.
    const localPacks = new Map<string, LocalInstalledPack>();
    const missingPackIds: string[] = [];
    await Promise.all([...neededPackIds].map(async packId => {
      const pack = await readLocalPackDirectory(join(packsDir, packId), packId);
      if (pack === undefined) {
        missingPackIds.push(packId);
      } else {
        localPacks.set(packId, pack);
      }
    }));
    if (missingPackIds.length > 0) {
      throw new PackNotInstalledError(missingPackIds);
    }

    // Pre-validate all component and explicit asset targets before mutating the project.
    const resolvedComponents = componentRequests.map(({ packId, slug }) => {
      const pack = localPacks.get(packId)!;
      const entry = pack.components.find(c => c.slug === slug);
      if (entry === undefined) {
        throw new Error(`Pack "${packId}" does not contain component "${slug}".`);
      }
      return {
        packId,
        slug,
        sourcePath: join(pack.directory, entry.path),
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
        throw new Error(`Pack "${packId}" does not contain asset "${cleanRelPath}".`);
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

    // Step 1: copy components into project with refresh deferred, then refresh environment once.
    const adoptedComponents: AdoptedPackComponentEntry[] = [];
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
          ...(input.overwrite === undefined ? {} : { overwrite: input.overwrite }),
        });
        if (!adopted.reused) anyWritten = true;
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

      // Step 1b: auto-adopt any `@hypit.core/*` or same-Pack symbol dependencies declared by adopted Offerings.
      const envAfterFirstRefresh = input.project.components.environment;
      const loadedAfterFirstRefresh = new Set(envAfterFirstRefresh.packages());
      const adoptedComponentKeys = new Set(adoptedComponents.map(entry => `${entry.packId}/${entry.slug}`));
      const depComponents: { readonly packId: string; readonly slug: string }[] = [];
      for (const comp of adoptedComponents) {
        for (const dep of extractOfferingDependencyComponents(envAfterFirstRefresh, comp.package, comp.packId)) {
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
            const pack = await readLocalPackDirectory(join(packsDir, dep.packId), dep.packId);
            if (pack === undefined) missingDepPacks.push(dep.packId);
            else localPacks.set(dep.packId, pack);
          }
        }
        if (missingDepPacks.length > 0) {
          throw new PackNotInstalledError(missingDepPacks);
        }
        let anyDepWritten = false;
        for (const dep of depComponents) {
          const pack = localPacks.get(dep.packId)!;
          const entry = pack.components.find(c => c.slug === dep.slug);
          if (entry === undefined) {
            throw new Error(`Pack "${dep.packId}" does not contain required dependency component "${dep.slug}".`);
          }
          const adopted = await copyPackComponentIntoProject({
            projectRoot: input.project.boundary.root,
            packId: dep.packId,
            slug: dep.slug,
            sourcePath: join(pack.directory, entry.path),
            ...(pack.hasSharedComponents ? { sharedDir: join(pack.directory, "components", "_shared") } : {}),
            ...(input.overwrite === undefined ? {} : { overwrite: input.overwrite }),
          });
          if (!adopted.reused) anyDepWritten = true;
          adoptedComponents.push({
            kind: "component",
            packId: dep.packId,
            slug: dep.slug,
            package: adopted.package,
            adoptedPath: adopted.adoptedPath,
            reused: adopted.reused,
          });
        }
        const loadedNow = new Set(input.project.components.environment.packages());
        if (anyDepWritten || depComponents.some(dep => !loadedNow.has(packComponentPackageName(dep.packId, dep.slug)))) {
          await input.project.components.refresh();
        }
      }

      // Step 2: discover declared `defaultAsset` and Offering-level `assets` companions for every adopted component.
      const env = input.project.components.environment;
      for (const comp of adoptedComponents) {
        const pack = localPacks.get(comp.packId)!;
        for (const defaultAssetRel of extractDeclaredDefaultAssets(env, comp.package)) {
          let resolved: { readonly absPath: string; readonly cleanRelPath: string };
          try {
            resolved = resolveInsideAssetsDir(pack.directory, defaultAssetRel);
          } catch {
            continue;
          }
          const key = `${comp.packId}/${resolved.cleanRelPath}`;
          if (plannedAssetKeys.has(key)) continue;
          const fileStat = await stat(resolved.absPath).catch(() => undefined);
          if (fileStat?.isFile() !== true) continue;
          const classified = classifyProjectAssetFile(resolved.cleanRelPath);
          if (classified === undefined) continue;
          plannedAssetKeys.add(key);
          assetPlan.push({
            packId: comp.packId,
            cleanRelPath: resolved.cleanRelPath,
            absPath: resolved.absPath,
            mediaType: classified.mediaType,
            companionOf: comp.package,
          });
        }
      }
    }

    // Step 3: copy explicit + companion assets via neutral `assets.adoptFile`, then refresh once.
    const adoptedAssets: AdoptedPackAssetEntry[] = [];
    if (assetPlan.length > 0) {
      if (typeof input.project.assets.adoptFile !== "function") {
        throw new Error("Project Asset Service does not support local file adoption on this Host.");
      }
      let anyAssetWritten = false;
      for (const item of assetPlan) {
        const adopted = await input.project.assets.adoptFile({
          sourcePath: item.absPath,
          targetPath: `assets/packs/${item.packId}/${item.cleanRelPath}`,
          mediaType: item.mediaType,
          ...(input.overwrite === undefined ? {} : { overwrite: input.overwrite }),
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
    assertPackId(input.packId, "Pack id");
    await ensureSeeded();

    const pack = await readLocalPackDirectory(join(packsDir, input.packId), input.packId);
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

    // Collect & pre-validate all external Pack component dependencies BEFORE touching destination.
    const ownSlugs = new Set(pack.components.map(c => c.slug));
    const rawExternalRefs = options.collectExternalPackComponents?.({
      ...(svmlText === undefined ? {} : { svmlText }),
      ...(canvasText === undefined ? {} : { canvasText }),
    }) ?? [];
    const externalRefs: ExternalPackComponentReference[] = [];
    const seenExternal = new Set<string>();
    for (const ref of rawExternalRefs) {
      assertPackId(ref.packId, "Pack id");
      assertPackComponentSlug(ref.slug, "Pack component slug");
      if (ref.packId === pack.id && ownSlugs.has(ref.slug)) continue;
      const key = `${ref.packId}/${ref.slug}`;
      if (!seenExternal.has(key)) {
        seenExternal.add(key);
        externalRefs.push(ref);
      }
    }

    const externalPacks = new Map<string, LocalInstalledPack>();
    const missingExternalPacks: string[] = [];
    const externalPackIds = [...new Set(externalRefs.map(ref => ref.packId))];
    await Promise.all(externalPackIds.map(async refPackId => {
      const loaded = refPackId === pack.id
        ? pack
        : await readLocalPackDirectory(join(packsDir, refPackId), refPackId);
      if (loaded === undefined) {
        missingExternalPacks.push(refPackId);
      } else {
        externalPacks.set(refPackId, loaded);
      }
    }));
    if (missingExternalPacks.length > 0) {
      throw new PackNotInstalledError(missingExternalPacks);
    }

    const resolvedExternalComponents = externalRefs.map(ref => {
      const refPack = externalPacks.get(ref.packId)!;
      const refComp = refPack.components.find(c => c.slug === ref.slug);
      if (refComp === undefined) {
        throw new Error(
          `Pack "${pack.id}" references component "@${ref.packId}/${ref.slug}", which is not present in Pack "${ref.packId}".`,
        );
      }
      return { refPack, refComp };
    });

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
        overwrite: true,
      });
      copiedComponents.push(copied.package);
      copiedSet.add(copied.package);
    }

    for (const { refPack, refComp } of resolvedExternalComponents) {
      const pkgName = `@${refPack.id}/${refComp.slug}`;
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
      version: pack.manifest.version,
      projectRoot: realpathSync(destination),
      name,
      hasTimeline,
      hasCanvas,
      copiedComponents,
      ...(existsSync(skillCandidate) ? { skillPath: skillCandidate } : {}),
    };
  }

  async function resolveLocalAsset(packId: string, relPath: string): Promise<ResolvedPackLocalAsset | undefined> {
    assertPackId(packId, "Pack id");
    await ensureSeeded();
    const local = await readLocalPackDirectory(join(packsDir, packId), packId);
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
    observe,
    inspect,
    install,
    remove,
    link,
    unlink: unlinkPack,
    adopt,
    newProjectFromPack,
    resolveLocalAsset,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      closed = true;
      if (watchDebounce !== undefined) {
        clearTimeout(watchDebounce);
        watchDebounce = undefined;
      }
      watcher?.close();
      watcher = undefined;
      syncer.close();
      listeners.clear();
    },
  };
}
