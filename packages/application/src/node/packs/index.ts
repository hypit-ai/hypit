import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync, watch, type FSWatcher } from "node:fs";
import { cp, lstat, mkdir, readFile, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertPackComponentSlug,
  assertPackId,
  createProjectManifest,
  parsePackPackageName,
  projectCanvasFile,
  projectTimelineFile,
  serializeProjectManifest,
} from "@hypit/project";
import {
  copyPackComponentIntoProject,
  createCdnChannelSyncer,
  defaultOfficialCdnOrigin,
  normalizeCdnChannelUrl,
  projectManifestFile,
} from "@hypit/project/node";
import type { ApplicationJobTracker } from "../../jobs.js";
import {
  packsIndexFormat,
  resolvePackText,
  type AdoptPackAssetInput,
  type AdoptPackAssetServiceResult,
  type AdoptPackComponentInput,
  type AdoptPackComponentServiceResult,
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
  type PreparePackCardInput,
  type PreparePackCardResult,
  type ProjectedPack,
  type ProjectedPackCard,
  type RemotePackIndexEntry,
  type RemovePackResult,
  type ResolvedPackLocalAsset,
} from "../../packs.js";
import {
  classifyPackAssetFile,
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
  extractZipSafely,
  isEngineVersionSatisfied,
  loadDefaultHypitPackManifest,
  parsePackManifest,
  parsePacksIndex,
  sha256Hex,
  type ParsePackOptions,
  type SeedCorePackPackage,
};

export const defaultOfficialPacksCatalogUrl = `${defaultOfficialCdnOrigin}/packs/v1/latest.json`;

export type PackGrantedObject = {
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
};

export type PackContentGrantResolver = {
  resolvePack(input: {
    readonly packId: string;
    readonly revision?: string;
    readonly claimCode?: string;
    readonly signal?: AbortSignal;
  }): Promise<PackGrantedObject>;
};

export type OpenNodeApplicationPacksOptions = {
  readonly dataRoot: string;
  /** Disposable HTTP cache root for `packs/v1` index snapshots (defaults to `<dataRoot>/cache`). */
  readonly cacheRoot?: string;
  /** Optional core packages seeded into `<dataRoot>/packs/hypit/` on first launch / App upgrade. */
  readonly corePackages?: readonly SeedCorePackPackage[];
  /** Optional override for the seeded `hypit` core Pack manifest. */
  readonly coreManifest?: PackManifest;
  /** Running Hypit engine semver (used to evaluate `minEngineVersion`). */
  readonly engineVersion?: string;
  /** Optional dynamic catalog URL resolver (e.g. `settings.registryUrl` or `HYPIT_PACKS_CATALOG_URL`). */
  readonly catalogUrl?: () => string | undefined;
  /** Optional dynamic list of pinned Pack IDs from `ApplicationSettings.pinnedPacks`. */
  readonly pinnedPacks?: () => readonly string[];
  /** Optional shared ApplicationHost job tracker for streaming install progress and cancellation. */
  readonly jobs?: ApplicationJobTracker;
  /** Optional authenticator/granter for Cloud CDN Signed URLs on `/protected/packs/*`. */
  readonly resolveGrant?: PackContentGrantResolver;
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
    cardCount: partial?.cardCount ?? 0,
  };
}

function projectCards(
  packId: string,
  manifest: PackManifest,
  ready: boolean,
  incompatible: boolean,
  assetsByRel?: ReadonlyMap<string, { readonly kind: import("../../packs.js").PackAssetKind }>,
): readonly ProjectedPackCard[] {
  const out: ProjectedPackCard[] = [];
  for (const card of manifest.cards ?? []) {
    if (card.kind === "asset") {
      const localAsset = assetsByRel?.get(card.asset);
      const inferred = localAsset?.kind ?? card.assetKind ?? classifyPackAssetFile(card.asset)?.kind ?? "data";
      out.push({
        ...card,
        packId,
        assetKind: inferred,
        ready,
      });
    } else {
      out.push({
        ...card,
        packId,
        ready,
        ...(incompatible ? { incompatible: true } : {}),
      });
    }
  }
  return out;
}

function sortProjectedPacks(packs: ProjectedPack[]): ProjectedPack[] {
  const rank = (pack: ProjectedPack): number => {
    if (pack.pinned) return 0;
    if (pack.id === "hypit") return 1;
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

async function downloadArchiveBytesWithProgress(input: {
  readonly url: string;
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
      throw new Error(`Unsupported Pack archive URL scheme: ${input.url}`);
    }
  } else {
    const timeout = AbortSignal.timeout(300_000);
    const effectiveSignal = input.signal === undefined ? timeout : AbortSignal.any([input.signal, timeout]);
    const response = await fetch(input.url, { signal: effectiveSignal, redirect: "follow" });
    if (!response.ok) {
      throw new Error(`Pack download failed (HTTP ${response.status} ${response.statusText}) for ${input.url}.`);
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

function extractSvmlPackReferences(svmlText: string): readonly { readonly packId: string; readonly slug: string }[] {
  const refs = new Map<string, { readonly packId: string; readonly slug: string }>();
  for (const match of svmlText.matchAll(/\bpackage\s*=\s*"([^"]+)"/gu)) {
    const parsed = parsePackPackageName(match[1]!);
    if (parsed !== undefined) {
      refs.set(`${parsed.packId}/${parsed.slug}`, parsed);
    }
  }
  return [...refs.values()];
}

export function openNodeApplicationPacks(
  options: OpenNodeApplicationPacksOptions,
): NodeApplicationPacksService {
  const packsDir = resolve(options.dataRoot, "packs");
  const catalogCacheDir = resolve(options.cacheRoot ?? join(options.dataRoot, "cache"), "packs", "catalog");
  const listeners = new Set<ApplicationPacksChangeListener>();
  const inFlightInstalls = new Map<string, Promise<InstallPackResult>>();
  const inFlightAdoptions = new Map<string, Promise<unknown>>();
  const remoteManifestCache = new Map<string, PackManifest>();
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
    onUpdated: () => emit({}),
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

  async function loadRemoteIndex(refresh = false): Promise<{
    readonly index: PacksRemoteIndex;
    readonly source: "local" | "cache" | "remote";
    readonly revision?: string;
  }> {
    const loaded = await syncer.load({ refresh });
    return {
      index: loaded.value,
      source: loaded.source === "bundled" ? "local" : loaded.source,
      ...(loaded.source === "bundled" ? {} : { revision: loaded.revision }),
    };
  }

  async function fetchRemotePackManifest(entry: RemotePackIndexEntry): Promise<PackManifest | undefined> {
    if (entry.manifestUrl === undefined) return undefined;
    const cached = remoteManifestCache.get(entry.manifestUrl);
    if (cached !== undefined) return cached;
    try {
      let text: string;
      if (entry.manifestUrl.startsWith("file://")) {
        text = await readFile(fileURLToPath(entry.manifestUrl), "utf8");
      } else if (isAbsolute(entry.manifestUrl)) {
        text = await readFile(entry.manifestUrl, "utf8");
      } else {
        const res = await fetch(entry.manifestUrl, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) return undefined;
        text = await res.text();
      }
      const parsed = parsePackManifest(JSON.parse(text), entry.manifestUrl);
      remoteManifestCache.set(entry.manifestUrl, parsed);
      return parsed;
    } catch {
      return undefined;
    }
  }

  function buildProjectedPack(input: {
    readonly local?: LocalInstalledPack;
    readonly remote?: RemotePackIndexEntry;
    readonly remoteManifest?: PackManifest;
    readonly pinnedSet: ReadonlySet<string>;
  }): ProjectedPack {
    const { local, remote, remoteManifest, pinnedSet } = input;
    if (local !== undefined) {
      const m = local.manifest;
      const incompatible = !isEngineVersionSatisfied(options.engineVersion, m.minEngineVersion);
      const updateAvailable = remote !== undefined && compareSemver(remote.version, m.version) > 0;
      const assetsByRel = new Map(local.assets.map(asset => [asset.relPath, asset] as const));
      const cards = projectCards(m.id, m, true, incompatible, assetsByRel);
      return {
        id: m.id,
        version: m.version,
        title: m.title,
        ...(m.description === undefined ? {} : { description: m.description }),
        ...(m.author === undefined ? {} : { author: m.author }),
        ...(m.minEngineVersion === undefined ? {} : { minEngineVersion: m.minEngineVersion }),
        ...(incompatible ? { incompatible: true } : {}),
        ...(m.boxArt !== undefined ? { boxArt: m.boxArt } : remote?.boxArt !== undefined ? { boxArt: remote.boxArt } : {}),
        ...(remote?.entitlement === undefined ? {} : { entitlement: remote.entitlement }),
        ...(remote?.bytes === undefined ? {} : { bytes: remote.bytes }),
        pinned: pinnedSet.has(m.id),
        state: "ready",
        ...(local.linked ? { linked: true } : {}),
        ...(updateAvailable ? { updateAvailable: true, remoteVersion: remote!.version } : {}),
        directory: local.directory,
        slots: local.slots,
        ...(m.subcategories === undefined ? {} : { subcategories: m.subcategories }),
        cards,
        components: local.components,
        assets: local.assets,
      };
    }

    const r = remote!;
    const incompatible = !isEngineVersionSatisfied(options.engineVersion, r.minEngineVersion);
    const cards = remoteManifest !== undefined
      ? projectCards(r.id, remoteManifest, false, incompatible)
      : [];
    return {
      id: r.id,
      version: r.version,
      title: r.title,
      ...(r.description === undefined ? {} : { description: r.description }),
      ...(r.author === undefined ? {} : { author: r.author }),
      ...(r.minEngineVersion === undefined ? {} : { minEngineVersion: r.minEngineVersion }),
      ...(incompatible ? { incompatible: true } : {}),
      ...(r.boxArt === undefined ? {} : { boxArt: r.boxArt }),
      entitlement: r.entitlement,
      bytes: r.bytes,
      pinned: pinnedSet.has(r.id),
      state: "available",
      slots: defaultSlotsSummary({
        ...r.slots,
        ...(remoteManifest?.cards !== undefined ? { cardCount: remoteManifest.cards.length } : {}),
      }),
      ...(remoteManifest?.subcategories === undefined ? {} : { subcategories: remoteManifest.subcategories }),
      cards,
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
      const cachedManifest = local === undefined && remote?.manifestUrl !== undefined
        ? remoteManifestCache.get(remote.manifestUrl)
        : undefined;
      projected.push(buildProjectedPack({
        ...(local === undefined ? {} : { local }),
        ...(remote === undefined ? {} : { remote }),
        ...(cachedManifest === undefined ? {} : { remoteManifest: cachedManifest }),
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
    const remoteManifest = local === undefined && remote !== undefined
      ? await fetchRemotePackManifest(remote)
      : undefined;
    const pinnedSet = new Set(options.pinnedPacks?.() ?? []);
    return buildProjectedPack({
      ...(local === undefined ? {} : { local }),
      ...(remote === undefined ? {} : { remote }),
      ...(remoteManifest === undefined ? {} : { remoteManifest }),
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
        let downloadUrl: string;
        let expectedSha256 = remote.sha256;
        let expectedBytes: number | undefined = remote.bytes;

        const directUrl = remote.archiveUrl;
        const needsGrant = directUrl === undefined || isProtectedCdnUrl(directUrl);
        if (needsGrant) {
          if (options.resolveGrant === undefined) {
            throw new Error(
              `Pack "${packId}" requires Hypit sign-in to download protected content (run \`hypit auth login\`).`,
            );
          }
          const granted = await options.resolveGrant.resolvePack({
            packId,
            ...(remoteLoaded.revision === undefined ? {} : { revision: remoteLoaded.revision }),
            ...(installOptions.claimCode === undefined ? {} : { claimCode: installOptions.claimCode }),
            signal,
          });
          downloadUrl = granted.url;
          expectedSha256 = granted.sha256;
          expectedBytes = granted.bytes;
        } else {
          downloadUrl = directUrl;
        }

        const archiveBytes = await downloadArchiveBytesWithProgress({
          url: downloadUrl,
          ...(expectedBytes === undefined ? {} : { expectedBytes }),
          ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
          signal,
          onProgress: fraction => updateProgress?.(fraction * 0.9),
        });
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

  async function ensureLocalPack(
    packId: string,
    opts?: { readonly claimCode?: string; readonly signal?: AbortSignal },
  ): Promise<{ readonly pack: LocalInstalledPack; readonly installedPack: boolean }> {
    await ensureSeeded();
    let local = await readLocalPackDirectory(join(packsDir, packId), packId);
    let installedPack = false;
    if (local === undefined) {
      const installed = await install(packId, {
        ...(opts?.claimCode === undefined ? {} : { claimCode: opts.claimCode }),
        ...(opts?.signal === undefined ? {} : { signal: opts.signal }),
      });
      installedPack = installed.downloaded;
      local = await readLocalPackDirectory(installed.directory, packId);
    }
    if (local === undefined) {
      throw new Error(`Pack "${packId}" could not be loaded from ${join(packsDir, packId)}.`);
    }
    return { pack: local, installedPack };
  }

  async function adoptComponent(input: AdoptPackComponentInput): Promise<AdoptPackComponentServiceResult> {
    assertPackId(input.packId, "Pack id");
    assertPackComponentSlug(input.slug, "Pack component slug");
    const flightKey = `comp::${input.project.boundary.root}::${input.packId}::${input.slug}::${input.overwrite === true ? "ow" : "reuse"}`;
    const existing = inFlightAdoptions.get(flightKey) as Promise<AdoptPackComponentServiceResult> | undefined;
    if (existing !== undefined) return await existing;

    const run = (async (): Promise<AdoptPackComponentServiceResult> => {
      const { pack, installedPack } = await ensureLocalPack(input.packId, {
        ...(input.claimCode === undefined ? {} : { claimCode: input.claimCode }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      const entry = pack.components.find(c => c.slug === input.slug);
      if (entry === undefined) {
        throw new Error(`Pack "${input.packId}" does not contain component "${input.slug}".`);
      }
      if (typeof input.project.components?.adoptPackComponent !== "function") {
        throw new Error("Project Component Service does not support Pack component adoption on this Host.");
      }
      const sourcePath = join(pack.directory, entry.path);
      const sharedDir = pack.hasSharedComponents ? join(pack.directory, "components", "_shared") : undefined;
      const adopted = await input.project.components.adoptPackComponent({
        packId: input.packId,
        slug: input.slug,
        sourcePath,
        ...(sharedDir === undefined ? {} : { sharedDir }),
        ...(input.overwrite === undefined ? {} : { overwrite: input.overwrite }),
      });
      return {
        packId: input.packId,
        slug: input.slug,
        package: adopted.package,
        adoptedPath: adopted.adoptedPath,
        reused: adopted.reused,
        installedPack,
      };
    })().finally(() => {
      inFlightAdoptions.delete(flightKey);
    });

    inFlightAdoptions.set(flightKey, run);
    return await run;
  }

  async function adoptAsset(input: AdoptPackAssetInput): Promise<AdoptPackAssetServiceResult> {
    assertPackId(input.packId, "Pack id");
    const flightKey = `asset::${input.project.boundary.root}::${input.packId}::${input.relPath}::${input.overwrite === true ? "ow" : "reuse"}`;
    const existing = inFlightAdoptions.get(flightKey) as Promise<AdoptPackAssetServiceResult> | undefined;
    if (existing !== undefined) return await existing;

    const run = (async (): Promise<AdoptPackAssetServiceResult> => {
      const { pack, installedPack } = await ensureLocalPack(input.packId, {
        ...(input.claimCode === undefined ? {} : { claimCode: input.claimCode }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      const { absPath, cleanRelPath } = resolveInsideAssetsDir(pack.directory, input.relPath);
      const fileStat = await stat(absPath).catch(() => undefined);
      if (fileStat?.isFile() !== true) {
        throw new Error(`Pack "${input.packId}" does not contain asset "${cleanRelPath}".`);
      }
      const classified = classifyPackAssetFile(cleanRelPath);
      if (classified === undefined) {
        throw new Error(`Pack "${input.packId}" asset "${cleanRelPath}" is not a supported Hypit asset file.`);
      }
      if (typeof input.project.assets.adoptPackAsset !== "function") {
        throw new Error("Project Asset Service does not support Pack asset adoption on this Host.");
      }
      const adopted = await input.project.assets.adoptPackAsset({
        packId: input.packId,
        relPath: cleanRelPath,
        sourcePath: absPath,
        mediaType: classified.mediaType,
        ...(input.overwrite === undefined ? {} : { overwrite: input.overwrite }),
      });
      return {
        packId: input.packId,
        relPath: cleanRelPath,
        adoptedPath: adopted.reference.path,
        mediaType: classified.mediaType,
        reused: adopted.reused,
        installedPack,
      };
    })().finally(() => {
      inFlightAdoptions.delete(flightKey);
    });

    inFlightAdoptions.set(flightKey, run);
    return await run;
  }

  async function prepareCard(input: PreparePackCardInput): Promise<PreparePackCardResult> {
    assertPackId(input.packId, "Pack id");
    const cardId = input.cardId.trim();
    if (cardId.length === 0) throw new Error("Card preparation requires a non-empty cardId.");

    const { pack, installedPack: packInstalled } = await ensureLocalPack(input.packId, {
      ...(input.claimCode === undefined ? {} : { claimCode: input.claimCode }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    const card = (pack.manifest.cards ?? []).find(entry => entry.id === cardId);
    if (card === undefined) {
      throw new Error(`Pack "${input.packId}" does not declare card "${cardId}".`);
    }

    if (card.kind === "asset") {
      const { absPath, cleanRelPath } = resolveInsideAssetsDir(pack.directory, card.asset);
      const classified = classifyPackAssetFile(cleanRelPath);
      const mediaType = classified?.mediaType ?? "application/octet-stream";
      if (!existsSync(absPath)) {
        throw new Error(`Pack "${input.packId}" card "${cardId}" references missing asset "${cleanRelPath}".`);
      }
      if (input.project === undefined) {
        return {
          kind: "asset",
          packId: input.packId,
          cardId: card.id,
          relPath: cleanRelPath,
          mediaType,
          installedPack: packInstalled,
        };
      }
      const adopted = await adoptAsset({
        packId: input.packId,
        relPath: cleanRelPath,
        project: input.project,
        ...(input.overwrite === undefined ? {} : { overwrite: input.overwrite }),
      });
      return {
        kind: "asset",
        packId: input.packId,
        cardId: card.id,
        relPath: cleanRelPath,
        mediaType: adopted.mediaType,
        installedPack: packInstalled || adopted.installedPack,
        adoptedPath: adopted.adoptedPath,
        reused: adopted.reused,
      };
    }

    const parsedPkg = parsePackPackageName(card.package);
    if (parsedPkg === undefined) {
      throw new Error(`Pack "${input.packId}" card "${cardId}" references non-Pack package "${card.package}".`);
    }

    let anyInstalled = packInstalled;
    let adoptedPath: string | undefined;
    let reused: boolean | undefined;

    if (input.project === undefined) {
      if (parsedPkg.packId !== input.packId) {
        const ensuredTarget = await ensureLocalPack(parsedPkg.packId, {
          ...(input.claimCode === undefined ? {} : { claimCode: input.claimCode }),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
        anyInstalled = anyInstalled || ensuredTarget.installedPack;
      }
    } else {
      const adoptedComp = await adoptComponent({
        packId: parsedPkg.packId,
        slug: parsedPkg.slug,
        project: input.project,
        ...(input.overwrite === undefined ? {} : { overwrite: input.overwrite }),
        ...(input.claimCode === undefined ? {} : { claimCode: input.claimCode }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      anyInstalled = anyInstalled || adoptedComp.installedPack;
      adoptedPath = adoptedComp.adoptedPath;
      reused = adoptedComp.reused;
    }

    const resolvedAssets: Record<string, string> = {};
    const adoptedAssets: AdoptPackAssetServiceResult[] = [];
    for (const [slot, assetRel] of Object.entries(card.overrides?.assets ?? {})) {
      if (input.project === undefined) continue;
      const adopted = await adoptAsset({
        packId: input.packId,
        relPath: assetRel,
        project: input.project,
        ...(input.overwrite === undefined ? {} : { overwrite: input.overwrite }),
      });
      resolvedAssets[slot] = adopted.adoptedPath;
      adoptedAssets.push(adopted);
    }

    return {
      kind: card.kind,
      packId: input.packId,
      cardId: card.id,
      package: card.package,
      offering: card.offering,
      installedPack: anyInstalled,
      ...(adoptedPath === undefined ? {} : { adoptedPath }),
      ...(reused === undefined ? {} : { reused }),
      resolvedAssets,
      adoptedAssets,
    };
  }

  async function newProjectFromPack(input: NewProjectFromPackInput): Promise<NewProjectFromPackResult> {
    assertPackId(input.packId, "Pack id");
    const { pack, installedPack } = await ensureLocalPack(input.packId, {
      ...(input.claimCode === undefined ? {} : { claimCode: input.claimCode }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });

    const destination = resolve(input.destinationDir);
    if (existsSync(destination)) {
      const existingManifest = join(destination, projectManifestFile);
      if (existsSync(existingManifest) && input.overwrite !== true) {
        throw new Error(`Destination "${destination}" already contains a Hypit project.`);
      }
    }
    await mkdir(destination, { recursive: true });

    const name = input.name?.trim() || resolvePackText(pack.manifest.title) || pack.id;
    const manifest = createProjectManifest({ name });
    await writeFile(join(destination, projectManifestFile), serializeProjectManifest(manifest), "utf8");

    let hasTimeline = false;
    let svmlText: string | undefined;
    const srcTimeline = join(pack.directory, projectTimelineFile);
    if (existsSync(srcTimeline)) {
      svmlText = await readFile(srcTimeline, "utf8");
      await writeFile(join(destination, projectTimelineFile), svmlText, "utf8");
      hasTimeline = true;
    }

    let hasCanvas = false;
    const srcCanvas = join(pack.directory, projectCanvasFile);
    if (existsSync(srcCanvas)) {
      await cp(srcCanvas, join(destination, projectCanvasFile), { force: true });
      hasCanvas = true;
    }

    const srcAssets = join(pack.directory, "assets");
    if (existsSync(srcAssets)) {
      await cp(srcAssets, join(destination, "assets"), { recursive: true, force: true });
    }

    const copiedComponents: string[] = [];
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
    }

    // Auto-adopt referenced Pack components declared in `timeline.svml` (e.g. `@hypit/text-fine`) when locally present.
    if (svmlText !== undefined) {
      const copiedSet = new Set(copiedComponents);
      for (const ref of extractSvmlPackReferences(svmlText)) {
        const pkgName = `@${ref.packId}/${ref.slug}`;
        if (copiedSet.has(pkgName)) continue;
        const refPack = await readLocalPackDirectory(join(packsDir, ref.packId), ref.packId);
        const refComp = refPack?.components.find(c => c.slug === ref.slug);
        if (refPack !== undefined && refComp !== undefined) {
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
      }
    }

    const skillCandidate = join(pack.directory, "SKILL.md");
    return {
      packId: pack.id,
      version: pack.manifest.version,
      projectRoot: realpathSync(destination),
      name,
      installedPack,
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
    const classified = classifyPackAssetFile(cleanRelPath);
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
    adoptComponent,
    adoptAsset,
    prepareCard,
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
