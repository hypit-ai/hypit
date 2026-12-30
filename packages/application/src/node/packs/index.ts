import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { HypitError, projectCanvasFile, projectTimelineFile, resolveLocalizedText } from "@hypit/project";
import type { ApplicationJobTracker } from "../../jobs.js";
import {
  assertRemotePackId,
  packsIndexFormat,
  type ApplicationPacksService,
  type DownloadPackInput,
  type DownloadPackResult,
  type PacksProjection,
  type PacksRemoteIndex,
  type PackSlotsSummary,
  type ProjectedPack,
  type RemotePackIndexEntry,
} from "../../packs.js";
import {
  createCdnChannelSyncer,
  defaultOfficialCdnOrigin,
  normalizeCdnChannelUrl,
} from "../cdn-channel.js";
import {
  isEngineVersionSatisfied,
  parsePackManifest,
  parsePacksIndex,
  sha256Hex,
  type ParsePackOptions,
} from "./parse.js";
import { extractZipSafely } from "./zip.js";

export {
  extractZipSafely,
  isEngineVersionSatisfied,
  parsePackManifest,
  parsePacksIndex,
  sha256Hex,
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

export type OpenNodeApplicationPacksOptions = {
  /** Disposable cache root for `packs/v1` index snapshots and download staging. */
  readonly cacheRoot: string;
  /** Running Hypit engine semver (used to evaluate `minEngineVersion`). */
  readonly engineVersion?: string;
  /** Optional dynamic catalog URL resolver (overrides `HYPIT_PACKS_CATALOG_URL`). */
  readonly catalogUrl?: () => string | undefined;
  /** Optional shared ApplicationHost job tracker for streaming download progress and cancellation. */
  readonly jobs?: ApplicationJobTracker;
  /** Optional authenticator/granter for Cloud CDN Signed URLs on `/protected/packs/*`. */
  readonly resolveGrant?: PackContentGrantResolver;
};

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

class PackDownloadHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "PackDownloadHttpError";
  }
}

class PackDownloadStatusError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "PackDownloadStatusError";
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

function matchesSearchQuery(entry: RemotePackIndexEntry, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q.length === 0) return true;
  if (entry.id.toLowerCase().includes(q)) return true;
  const checkLocalized = (text: RemotePackIndexEntry["title"] | undefined): boolean => {
    if (text === undefined) return false;
    if (typeof text === "string") return text.toLowerCase().includes(q);
    return Object.values(text).some(v => v.toLowerCase().includes(q));
  };
  if (checkLocalized(entry.title) || checkLocalized(entry.description)) return true;
  if (entry.author?.name.toLowerCase().includes(q)) return true;
  if (entry.author?.handle?.toLowerCase().includes(q)) return true;
  return false;
}

export function openNodeApplicationPacks(
  options: OpenNodeApplicationPacksOptions,
): ApplicationPacksService {
  const catalogCacheDir = resolve(options.cacheRoot, "channels", "packs");
  const stagingRootDir = resolve(options.cacheRoot, "pack-staging");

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
    parse: raw => parsePacksIndex(raw),
    loadBundled: async () => ({
      value: { format: packsIndexFormat, packs: [] },
      revision: emptyIndexRevision,
      rawBytes: emptyIndexBytes,
    }),
  });

  async function loadRemoteIndex(
    refresh = false,
    loadOptions: { readonly strict?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<{
    readonly index: PacksRemoteIndex;
    /** False while no catalog snapshot has ever been fetched (offline or catalog disabled). */
    readonly fetched: boolean;
    readonly revision?: string;
  }> {
    const loaded = await syncer.load({
      refresh,
      ...(loadOptions.strict === true ? { strict: true } : {}),
      ...(loadOptions.signal === undefined ? {} : { signal: loadOptions.signal }),
    });
    return {
      index: loaded.value,
      fetched: loaded.source !== "bundled",
      ...(loaded.source === "bundled" ? {} : { revision: loaded.revision }),
    };
  }

  async function loadFetchedIndex(refresh: boolean): Promise<PacksRemoteIndex> {
    const loaded = await loadRemoteIndex(refresh);
    if (!loaded.fetched) {
      throw new HypitError(
        "unavailable",
        "packs-catalog-unavailable",
        "The Pack catalog could not be reached and no earlier copy is cached. Check the network connection and try again.",
      );
    }
    return loaded.index;
  }

  function buildProjectedPack(remote: RemotePackIndexEntry): ProjectedPack {
    const incompatible = !isEngineVersionSatisfied(options.engineVersion, remote.minEngineVersion);
    return {
      id: remote.id,
      title: remote.title,
      ...(remote.description === undefined ? {} : { description: remote.description }),
      ...(remote.author === undefined ? {} : { author: remote.author }),
      ...(remote.minEngineVersion === undefined ? {} : { minEngineVersion: remote.minEngineVersion }),
      ...(incompatible ? { incompatible: true } : {}),
      entitlement: remote.entitlement,
      bytes: remote.bytes,
      ...(remote.publishedAt === undefined ? {} : { publishedAt: remote.publishedAt }),
      slots: defaultSlotsSummary(remote.slots),
    };
  }

  async function observe(observeOptions?: { readonly refresh?: boolean; readonly query?: string }): Promise<PacksProjection> {
    const index = await loadFetchedIndex(observeOptions?.refresh === true);
    const query = observeOptions?.query?.trim() ?? "";
    const matched = query.length === 0
      ? index.packs
      : index.packs.filter(entry => matchesSearchQuery(entry, query));
    return {
      ...(index.updatedAt === undefined ? {} : { updatedAt: index.updatedAt }),
      packs: matched.map(buildProjectedPack).sort((a, b) => a.id.localeCompare(b.id)),
    };
  }

  async function inspect(packId: string, inspectOptions?: { readonly refresh?: boolean }): Promise<ProjectedPack> {
    assertRemotePackId(packId, "Pack id");
    const index = await loadFetchedIndex(inspectOptions?.refresh === true);
    const remote = index.packs.find(entry => entry.id === packId);
    if (remote === undefined) {
      throw new Error(`Pack "${packId}" was not found in the catalog.`);
    }
    return buildProjectedPack(remote);
  }

  async function downloadAndExtractToStage(input: {
    readonly packId: string;
    readonly claimCode?: string;
    readonly signal?: AbortSignal;
    readonly jobPrefix: string;
  }): Promise<{
    readonly stageDir: string;
    readonly manifest: ReturnType<typeof parsePackManifest>;
    readonly bytes: number;
  }> {
    const { packId } = input;
    assertRemotePackId(packId, "Pack id");
    let remoteLoaded = await loadRemoteIndex(false);
    let remote = remoteLoaded.index.packs.find(entry => entry.id === packId);
    if (remote === undefined) {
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
    const signal = input.signal === undefined
      ? controller.signal
      : AbortSignal.any([input.signal, controller.signal]);
    const title = remote !== undefined ? (resolveLocalizedText(remote.title, undefined, "en") || packId) : packId;

    const execute = async (updateProgress?: (progress: number) => void) => {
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
              ...(input.claimCode === undefined ? {} : { claimCode: input.claimCode }),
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
              throw new PackDownloadStatusError(
                "content_revision_mismatch",
                "Pack catalog is syncing. Please try again later.",
                409,
              );
            }
            attempt.conflictUsed = true;
            const nextLoaded = await loadRemoteIndex(true, { strict: true, signal });
            if (nextLoaded.revision === undefined || nextLoaded.revision === currentRevision) {
              throw new PackDownloadStatusError(
                "content_revision_mismatch",
                "Pack catalog is syncing. Please try again later.",
                409,
              );
            }
            const nextRemote = nextLoaded.index.packs.find(entry => entry.id === packId);
            if (nextRemote === undefined) {
              throw new PackDownloadStatusError(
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
            throw new PackDownloadStatusError(
              "download_forbidden",
              `Pack "${packId}" download link expired or was rejected by CDN (HTTP 403). Please try again.`,
              502,
            );
          }
          throw error;
        }
      }
      signal.throwIfAborted();

      await mkdir(stagingRootDir, { recursive: true });
      const stageDir = join(stagingRootDir, `${packId}.${randomUUID()}.tmp`);
      try {
        updateProgress?.(0.95);
        await extractZipSafely(archiveBytes, stageDir);
        const manifestPath = join(stageDir, "pack.json");
        if (!existsSync(manifestPath)) {
          throw new Error(`Downloaded Pack "${packId}" archive is missing pack.json.`);
        }
        const manifest = parsePackManifest(JSON.parse(await readFile(manifestPath, "utf8")));
        if (manifest.id !== packId) {
          throw new Error(`Downloaded Pack archive declares id "${manifest.id}", expected "${packId}".`);
        }
        if (manifest.minEngineVersion !== undefined
          && !isEngineVersionSatisfied(options.engineVersion, manifest.minEngineVersion)) {
          throw new Error(
            `Pack "${packId}" requires Hypit >= ${manifest.minEngineVersion}`
            + (options.engineVersion === undefined ? "." : ` (current: ${options.engineVersion}).`),
          );
        }
        updateProgress?.(1);
        return { stageDir, manifest, bytes: archiveBytes.byteLength };
      } catch (error) {
        await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    };

    if (options.jobs !== undefined) {
      return await options.jobs.track(
        {
          id: `${input.jobPrefix}:${packId}`,
          kind: "pack",
          title: `Downloading ${title}`,
          progress: 0,
          cancel: () => controller.abort(new Error(`Download cancelled for Pack "${packId}".`)),
        },
        job => execute(progress => job.update({ progress })),
      );
    }
    return await execute();
  }

  async function download(input: DownloadPackInput): Promise<DownloadPackResult> {
    const targetDir = resolve(input.destinationDir);
    const existing = await stat(targetDir).catch(() => undefined);
    if (existing !== undefined) {
      if (!existing.isDirectory()) {
        throw new Error(`Destination ${targetDir} already exists and is not a directory.`);
      }
      if ((await readdir(targetDir)).length > 0) {
        throw new Error(`Destination ${targetDir} already exists and is not empty.`);
      }
    }
    const { stageDir, bytes } = await downloadAndExtractToStage({
      packId: input.packId,
      ...(input.claimCode === undefined ? {} : { claimCode: input.claimCode }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      jobPrefix: "pack.download",
    });
    try {
      await mkdir(targetDir, { recursive: true });
      await cp(stageDir, targetDir, { recursive: true });
      return {
        packId: input.packId,
        directory: await realpath(targetDir),
        bytes,
        hasTimeline: existsSync(join(targetDir, projectTimelineFile)),
        hasCanvas: existsSync(join(targetDir, projectCanvasFile)),
      };
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return {
    observe,
    inspect,
    download,
    close() {
      syncer.close();
    },
  };
}
