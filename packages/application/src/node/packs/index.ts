import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, rmdir, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { projectCanvasFile, projectTimelineFile } from "@hypit/project";
import type { ApplicationCommunityService, CommunityMyPackState, CommunityPackItem, CommunityPackVersion } from "../../community.js";
import type { ApplicationJobTracker } from "../../jobs.js";
import {
  assertRemotePackId,
  type ApplicationPacksService,
  type CommunityPackQuery,
  type DownloadPackInput,
  type DownloadPackResult,
  type PackCategory,
  type PacksProjection,
  type ProjectedPack,
} from "../../packs.js";
import { writePackOrigins } from "./origin.js";
import { isEngineVersionSatisfied, parsePackManifest } from "./parse.js";
import { downloadFile, TransferHttpError } from "./transfer.js";
import { extractZipSafely } from "./zip.js";

export { packOriginFile, parsePackOrigin, readPackAssetOrigins, type PackAssetOrigins } from "./origin.js";
export { isEngineVersion, isEngineVersionSatisfied, parsePackManifest } from "./parse.js";
export { downloadFile, TransferHttpError, TransferMismatchError, uploadFile, type UploadFileInput } from "./transfer.js";
export { extractZipSafely, packArchiveLimits, sha256File, writePackArchive, type PackArchiveEntry } from "./zip.js";

export type PackGrantedObject = {
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly version: number;
  readonly expiresAt: string;
};

export type PackContentGrantResolver = {
  resolvePack(input: {
    readonly packId: string;
    readonly version?: number;
    readonly signal?: AbortSignal;
  }): Promise<PackGrantedObject>;
};

export type OpenNodeApplicationPacksOptions = {
  readonly community: ApplicationCommunityService;
  readonly grants: PackContentGrantResolver;
  /** Version of the running Hypit, compared with the `minEngineVersion` of a Pack. */
  readonly engineVersion?: string;
  /** Tracker that shows the progress of downloads and can cancel them. */
  readonly jobs?: ApplicationJobTracker;
};

/** What only the community shows. A project made from the Pack has no use for it. */
const communityOnly = ["display.json", "community.json", "media"];

/** The conditions of the public list, applied to Packs that only the signed-in account sees. */
function matchesQuery(item: CommunityPackItem, query: CommunityPackQuery): boolean {
  const needle = query.q?.trim().toLowerCase() ?? "";
  const titles = typeof item.title === "string" ? [item.title] : Object.values(item.title);
  return (needle === "" || titles.some(title => title.toLowerCase().includes(needle)))
    && (query.author === undefined || item.author.handle === query.author)
    && (query.category === undefined || item.category === query.category)
    && (query.tag === undefined || item.tags.includes(query.tag))
    && (query.access === undefined || item.access === query.access);
}

function projectPack(item: CommunityPackItem): ProjectedPack {
  const { stats: _stats, summary, author, category, ...pack } = item;
  return { ...pack, description: summary, author: { name: author.name, handle: author.handle }, category: category as PackCategory };
}

class PackDownloadError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) {
    super(message);
    this.name = "PackDownloadError";
  }
}

const maxDownloadAttempts = 3;

/** Downloads the archive of a Pack into a new file. */
export async function downloadPackArchive(input: {
  readonly grants: PackContentGrantResolver;
  readonly packId: string;
  readonly version?: number;
  readonly target: string;
  readonly signal: AbortSignal;
  readonly onProgress: (fraction: number) => void;
}): Promise<PackGrantedObject> {
  const { grants, packId, version, target, signal, onProgress } = input;
  let refused = false;
  for (let attempt = 1; ; attempt += 1) {
    const granted = await grants.resolvePack({ packId, ...(version === undefined ? {} : { version }), signal });
    try {
      await downloadFile({ url: granted.url, target, bytes: granted.bytes, sha256: granted.sha256, signal, onProgress });
      return granted;
    } catch (error) {
      await rm(target, { force: true });
      if (error instanceof TransferHttpError && error.status === 403) {
        // The CDN refuses an address after it expires. A new one is asked for once.
        if (refused) throw new PackDownloadError("download_forbidden", `The download of Pack "${packId}" was refused (HTTP 403). Try again.`, 502);
        refused = true;
        continue;
      }
      // `fetch` reports a connection that failed or broke off as a TypeError.
      if (signal.aborted || !(error instanceof TypeError)) throw error;
      if (attempt >= maxDownloadAttempts) {
        throw new PackDownloadError("download_interrupted", `The connection broke off while Pack "${packId}" was downloaded. Check the network and try again.`, 502);
      }
      await delay(attempt * 1_000, undefined, { signal });
    }
  }
}

export function openNodeApplicationPacks(options: OpenNodeApplicationPacksOptions): ApplicationPacksService {
  const { community, grants, engineVersion, jobs } = options;

  const assertSupported = (packId: string, minimum: string | undefined): void => {
    if (isEngineVersionSatisfied(engineVersion, minimum)) return;
    throw new PackDownloadError("pack-incompatible", `Pack "${packId}" requires Hypit ${minimum} or later (this is ${engineVersion}).`, 409);
  };

  async function observe(query: CommunityPackQuery = {}): Promise<PacksProjection> {
    const parameters = new URLSearchParams(Object.entries(query)
      .flatMap(([name, value]) => value === undefined || value === "" ? [] : [[name, String(value)]]));
    const page = await community.request<{ items: readonly CommunityPackItem[]; nextCursor: string | null; total: number }>(
      `/v1/community/packs?${parameters}`,
    );
    // Hidden Packs, and those their author took down, are in no public list. The account finds them among its own.
    const mine = query.cursor === undefined && await community.signedIn()
      ? (await community.request<{ packs: readonly (CommunityPackItem & CommunityMyPackState)[] }>("/v1/community/me/packs")
          .catch(() => ({ packs: [] }))).packs
          .filter(item => item.liveVersion !== null && matchesQuery(item, query)
            && (item.status === "unpublished" || (item.status === "active" && item.visibility === "entitled")))
      : [];
    const listed = new Set(page.items.map(item => item.id));
    return {
      packs: [...mine.filter(item => !listed.has(item.id)), ...page.items].map(projectPack),
      nextCursor: page.nextCursor,
      total: page.total,
    };
  }

  /** Refuses a Pack that needs a newer Hypit before downloading it. The Pack itself is checked again afterwards. */
  async function assertVersionSupported(packId: string, version: number | undefined, signal: AbortSignal): Promise<void> {
    const listed = await community.request<{ versions: readonly CommunityPackVersion[] }>(
      `/v1/community/packs/${encodeURIComponent(packId)}/versions`, { signal },
    ).catch(() => undefined);
    signal.throwIfAborted();
    assertSupported(packId, listed?.versions.find(entry => version === undefined ? entry.live : entry.version === version)?.minEngineVersion);
  }

  async function downloadNow(
    { packId, version }: DownloadPackInput,
    targetDir: string,
    signal: AbortSignal,
    onProgress: (fraction: number) => void,
  ): Promise<DownloadPackResult> {
    await assertVersionSupported(packId, version, signal);
    await mkdir(dirname(targetDir), { recursive: true });
    // Beside the destination, so that the finished directory only has to be renamed.
    const staged = await mkdtemp(join(dirname(targetDir), `.${basename(targetDir)}.`));
    try {
      const archive = join(staged, `${randomUUID()}.zip`);
      const contents = join(staged, "pack");
      const granted = await downloadPackArchive({
        grants, packId, ...(version === undefined ? {} : { version }), target: archive, signal, onProgress: fraction => onProgress(fraction * 0.9),
      });
      await extractZipSafely(archive, contents);
      const manifestPath = join(contents, "pack.json");
      if (!existsSync(manifestPath)) throw new Error(`The archive of Pack "${packId}" has no pack.json.`);
      const manifest = parsePackManifest(JSON.parse(await readFile(manifestPath, "utf8")));
      if (manifest.id !== packId) throw new Error(`The archive of Pack "${packId}" contains Pack "${manifest.id}".`);
      assertSupported(packId, manifest.minEngineVersion);
      for (const name of communityOnly) await rm(join(contents, name), { recursive: true, force: true });
      const assets = existsSync(join(contents, "assets"))
        ? (await readdir(join(contents, "assets"), { recursive: true, withFileTypes: true }))
            .filter(entry => entry.isFile())
            .map(entry => join(entry.parentPath, entry.name).slice(contents.length + 1).replaceAll("\\", "/"))
            .sort()
        : [];
      await writePackOrigins(contents, packId, assets);
      signal.throwIfAborted();
      // Fails when something was put there in the meantime.
      await rmdir(targetDir).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
      await rename(contents, targetDir);
      onProgress(1);
      return {
        packId,
        version: granted.version,
        directory: await realpath(targetDir),
        bytes: granted.bytes,
        hasTimeline: existsSync(join(targetDir, projectTimelineFile)),
        hasCanvas: existsSync(join(targetDir, projectCanvasFile)),
      };
    } finally {
      await rm(staged, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async function download(input: DownloadPackInput): Promise<DownloadPackResult> {
    const { packId } = input;
    assertRemotePackId(packId, "Pack id");
    const targetDir = resolve(input.destinationDir);
    const existing = await stat(targetDir).catch(() => undefined);
    if (existing !== undefined && (!existing.isDirectory() || (await readdir(targetDir)).length > 0)) {
      throw new PackDownloadError("pack-directory-occupied", `${targetDir} is already in use. Choose a directory that is empty or does not exist.`, 409);
    }
    const controller = new AbortController();
    const signal = input.signal === undefined ? controller.signal : AbortSignal.any([input.signal, controller.signal]);
    if (jobs === undefined) return await downloadNow(input, targetDir, signal, () => undefined);
    return await jobs.track({
      id: `pack.download:${packId}`,
      kind: "pack",
      title: `Downloading ${packId}`,
      progress: 0,
      cancel: () => controller.abort(new Error(`The download of ${packId} was cancelled.`)),
    }, job => downloadNow(input, targetDir, signal, progress => job.update({ progress })));
  }

  return { observe, download };
}
