import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { cp, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { classifyProjectAssetFile } from "@hypit/media";
import { projectAssetOverridesFile } from "@hypit/media/asset";
import {
  assertPackComponentSlug,
  assertRemotePackId,
  createProjectManifest,
  packCardAssetKinds,
  packComponentPackageName,
  projectCanvasFile,
  projectTimelineFile,
  resolvePackText,
  serializeProjectManifest,
  type PackCategory,
} from "@hypit/project";
import { projectManifestFile } from "@hypit/project/node";
import {
  CommunityRequestError,
  type ApplicationCommunityService,
  type CommunityMyPackState,
  type CommunityPackDetail,
  type CommunityPackItem,
  type CommunityPackLookup,
  type CommunityPackVersion,
} from "../../community.js";
import type { ApplicationJobTracker } from "../../jobs.js";
import {
  PackItemMissingError,
  PackNotInstalledError,
  type ApplicationPacksChangeEvent,
  type ApplicationPacksChangeListener,
  type ApplicationPacksService,
  type CommunityPackQuery,
  type InstallPackOptions,
  type InstallPackResult,
  type NewProjectFromPackInput,
  type NewProjectFromPackResult,
  type PackCardsProjection,
  type PacksProjection,
  type PackSlotsSummary,
  type ProjectedPack,
  type RemovePackResult,
  type ResolvedPackLocalFile,
} from "../../packs.js";
import {
  createPackAdoption,
  type ExternalPackComponentReference,
  type PackAdoptedPackageInspection,
  type PackAdoptedPackageInspector,
  type ProjectTimelineInspector,
  type ProjectTimelineObstacle,
} from "./adopt.js";
import {
  comparePackComponent,
  copyPackComponentIntoProject,
  findNamedPackComponents,
  listPackComponentFiles,
  packComponentBrowserEntryCandidates,
  packComponentEntryCandidates,
  resolveInsideDirectory,
  resolvePackComponentEntry,
  type CopyPackComponentIntoProjectRequest,
  type CopyPackComponentIntoProjectResult,
} from "./pack-component.js";
import {
  packInstallRecordFile,
  readLocalPackDirectory,
  resolvePackAsset,
  scanLocalPacksDirectory,
  scanPackComponents,
  type LocalInstalledPack,
  type PackInstallRecord,
} from "./local-store.js";
import {
  isEngineVersion,
  isEngineVersionSatisfied,
  parsePackManifest,
} from "./parse.js";
import {
  seedBundledPacks,
  type BundledPackComponent,
  type BundledPackSpec,
} from "./seed.js";
import { downloadFile, TransferHttpError, TransferMismatchError, uploadFile, type UploadFileInput } from "./transfer.js";
import { extractZipSafely, packArchiveLimits, sha256File, writePackArchive, type PackArchiveEntry } from "./zip.js";

export {
  comparePackComponent,
  copyPackComponentIntoProject,
  downloadFile,
  extractZipSafely,
  findNamedPackComponents,
  isEngineVersion,
  isEngineVersionSatisfied,
  listPackComponentFiles,
  packArchiveLimits,
  packComponentBrowserEntryCandidates,
  packComponentEntryCandidates,
  parsePackManifest,
  resolveInsideDirectory,
  resolvePackComponentEntry,
  scanPackComponents,
  seedBundledPacks,
  sha256File,
  TransferHttpError,
  TransferMismatchError,
  uploadFile,
  writePackArchive,
  type BundledPackComponent,
  type BundledPackSpec,
  type CopyPackComponentIntoProjectRequest,
  type CopyPackComponentIntoProjectResult,
  type ExternalPackComponentReference,
  type PackAdoptedPackageInspection,
  type PackAdoptedPackageInspector,
  type PackArchiveEntry,
  type ProjectTimelineInspector,
  type ProjectTimelineObstacle,
  type UploadFileInput,
};

export type PackGrantedObject = {
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly version: number;
  /** What the server extracted from the Pack. Saved as its `contents.json`. */
  readonly contents: Readonly<Record<string, unknown>>;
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
  readonly dataRoot: string;
  /** Official Packs pre-installed with this App release into `<dataRoot>/packs/<packId>/`. */
  readonly bundledPacks?: readonly BundledPackSpec[];
  /** Running Hypit engine semver (used to evaluate `minEngineVersion` and bundled Pack release sync). */
  readonly engineVersion?: string;
  /** The community that Packs are installed from. Without it only installed Packs are known. */
  readonly community?: ApplicationCommunityService;
  /** Optional shared ApplicationHost job tracker for streaming install progress and cancellation. */
  readonly jobs?: ApplicationJobTracker;
  /** Optional authenticator/granter for Cloud CDN Signed URLs on `/protected/packs/*`. */
  readonly resolveGrant?: PackContentGrantResolver;
  /** Product-supplied extractor for Offering dependency components and companion assets during `adopt`. */
  readonly inspectAdoptedPackage?: PackAdoptedPackageInspector;
  /** Tells `adopt` whether the timeline of a project would open with other versions of its components. */
  readonly inspectTimeline?: ProjectTimelineInspector;
  /** AST-based collector for `@<packId>/<slug>` component dependencies referenced by a Pack's timeline/canvas. */
  readonly collectExternalPackComponents?: (input: {
    readonly svmlText?: string;
    readonly canvasText?: string;
  }) => readonly ExternalPackComponentReference[];
};

export interface NodeApplicationPacksService extends ApplicationPacksService {
  readonly packsDir: string;
  readonly bundledPackIds: ReadonlySet<string>;
}

const lookupBatch = 500;

function installedFirst(a: ProjectedPack, b: ProjectedPack): number {
  return Number(b.bundled === true) - Number(a.bundled === true) || a.id.localeCompare(b.id);
}

function itemSlots(item: Pick<CommunityPackItem, "hasTimeline" | "hasComponents" | "hasSkill">): PackSlotsSummary {
  return { hasSkill: item.hasSkill, hasComponents: item.hasComponents, hasTimeline: item.hasTimeline };
}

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

export function openNodeApplicationPacks(
  options: OpenNodeApplicationPacksOptions,
): NodeApplicationPacksService {
  const packsDir = resolve(options.dataRoot, "packs");
  const { community } = options;
  const bundledPacks = options.bundledPacks ?? [];
  const bundledPackIds = new Set(bundledPacks.map(spec => spec.manifest.id));
  const listeners = new Set<ApplicationPacksChangeListener>();
  const inFlightInstalls = new Map<string, { readonly key: string; readonly result: Promise<InstallPackResult> }>();
  /** What the community last said about the installed Packs. */
  const statuses = new Map<string, CommunityPackLookup>();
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

  const supported = (minimum: string | undefined) => isEngineVersionSatisfied(options.engineVersion, minimum);
  const assertSupported = (packId: string, minimum: string | undefined): void => {
    if (supported(minimum)) return;
    throw new PackInstallStatusError(
      "pack-incompatible",
      `Pack "${packId}" requires Hypit ${minimum} or later (this is ${options.engineVersion}).`,
      409,
    );
  };

  function projectInstalled(pack: LocalInstalledPack): ProjectedPack {
    const { manifest } = pack;
    const status = statuses.get(pack.id);
    return {
      id: manifest.id,
      title: manifest.title,
      ...(manifest.description === undefined ? {} : { description: manifest.description }),
      ...(manifest.author === undefined ? {} : { author: manifest.author }),
      ...(manifest.minEngineVersion === undefined ? {} : { minEngineVersion: manifest.minEngineVersion }),
      ...(supported(manifest.minEngineVersion) ? {} : { incompatible: true }),
      ...(bundledPackIds.has(manifest.id) ? { bundled: true } : {}),
      ...(pack.community === undefined ? {} : { category: pack.community.category, tags: pack.community.tags }),
      state: "ready",
      ...(pack.version === undefined ? {} : { version: pack.version }),
      ...(status === undefined ? {} : {
        access: status.access,
        latestVersion: status.version,
        removed: status.removed,
        versionRemoved: status.versionRemoved,
      }),
      directory: pack.directory,
      slots: pack.slots,
      components: pack.components,
      assets: pack.assets,
    };
  }

  function projectAvailable(item: Omit<CommunityPackItem, "stats">): ProjectedPack {
    return {
      id: item.id,
      title: item.title,
      description: item.summary,
      author: { name: item.author.name, handle: item.author.handle },
      access: item.access,
      category: item.category as PackCategory,
      tags: item.tags,
      bytes: item.bytes,
      approvedAt: item.approvedAt,
      state: "available",
      latestVersion: item.version,
      slots: itemSlots(item),
    };
  }

  async function readCommunity(service: ApplicationCommunityService, query: CommunityPackQuery) {
    const parameters = new URLSearchParams(Object.entries(query)
      .flatMap(([name, value]) => value === undefined || value === "" ? [] : [[name, String(value)]]));
    const page = await service.request<{ items: readonly CommunityPackItem[]; nextCursor: string | null; total: number }>(
      `/v1/community/packs?${parameters}`,
    );
    // Hidden Packs, and those their author took down, are in no public list. The account finds them among its own.
    const mine = query.cursor === undefined && await service.signedIn()
      ? (await service.request<{ packs: readonly (CommunityPackItem & CommunityMyPackState)[] }>("/v1/community/me/packs")
          .catch(() => ({ packs: [] }))).packs
          .filter(item => item.liveVersion !== null && matchesQuery(item, query)
            && (item.status === "unpublished" || (item.status === "active" && item.visibility === "entitled")))
      : [];
    const listed = new Set(page.items.map(item => item.id));
    return { ...page, items: [...mine.filter(item => !listed.has(item.id)), ...page.items] };
  }

  async function observe(observeOptions: { readonly community?: CommunityPackQuery } = {}): Promise<PacksProjection> {
    const local = await ensureReady();
    const installed = [...local.values()].map(projectInstalled).sort(installedFirst);
    if (observeOptions.community === undefined || community === undefined) return { packs: installed };
    try {
      const { items, nextCursor, total } = await readCommunity(community, observeOptions.community);
      return {
        packs: [...installed, ...items.filter(item => !local.has(item.id)).map(projectAvailable)],
        community: { nextCursor, total },
      };
    } catch (error) {
      return {
        packs: installed,
        community: { error: error instanceof Error ? error.message : String(error), nextCursor: null, total: null },
      };
    }
  }

  /** A Pack as the account sees it. A hidden one, or one its author took down, is found only among its own Packs. */
  async function readDetail(service: ApplicationCommunityService, packId: string): Promise<CommunityPackDetail> {
    const id = encodeURIComponent(packId);
    try {
      return await service.request<CommunityPackDetail>(`/v1/community/packs/${id}`);
    } catch (error) {
      if (!(error instanceof CommunityRequestError) || error.status !== 404 || !await service.signedIn()) throw error;
      return await service.request<CommunityPackDetail>(`/v1/community/me/packs/${id}`);
    }
  }

  async function inspect(packId: string): Promise<ProjectedPack> {
    assertRemotePackId(packId, "Pack id");
    const local = (await ensureReady()).get(packId);
    if (bundledPackIds.has(packId) || community === undefined) {
      if (local === undefined) throw new PackInstallStatusError("not_found", `Pack "${packId}" does not exist.`, 404);
      return projectInstalled(local);
    }
    let detail: CommunityPackDetail;
    try {
      detail = await readDetail(community, packId);
    } catch (error) {
      if (local !== undefined) return projectInstalled(local);
      if (error instanceof CommunityRequestError && error.status === 404) {
        throw new PackInstallStatusError("not_found", `Pack "${packId}" does not exist.`, 404);
      }
      throw error;
    }
    const minEngineVersion = detail.manifest.minEngineVersion;
    const listed: ProjectedPack = {
      ...projectAvailable({
        ...detail,
        title: detail.manifest.title,
        summary: detail.manifest.description ?? "",
        category: detail.community.category ?? "",
        tags: detail.community.tags ?? [],
        hasTimeline: detail.contents.hasTimeline === true,
        hasComponents: detail.contents.hasComponents === true,
        hasSkill: detail.contents.hasSkill === true,
      }),
      ...(minEngineVersion === undefined ? {} : { minEngineVersion }),
      ...(supported(minEngineVersion) ? {} : { incompatible: true }),
    };
    const latest = { access: detail.access, ...(detail.version === null ? {} : { latestVersion: detail.version }) };
    return local === undefined ? listed : { ...listed, ...projectInstalled(local), ...latest };
  }

  async function checkUpdates(signal?: AbortSignal): Promise<void> {
    const installed = [...(await ensureReady()).values()].filter(pack => !bundledPackIds.has(pack.id));
    if (community === undefined || closed || installed.length === 0 || !await community.signedIn()) return;
    const found = new Map<string, CommunityPackLookup>();
    for (let index = 0; index < installed.length; index += lookupBatch) {
      const packs = installed.slice(index, index + lookupBatch)
        .map(({ id, version }) => ({ id, ...(version === undefined ? {} : { version }) }));
      const answer = await community.request<{ packs: readonly CommunityPackLookup[] }>("/v1/community/packs/lookup", {
        method: "POST", body: { packs }, ...(signal === undefined ? {} : { signal }),
      });
      for (const entry of answer.packs) found.set(entry.id, entry);
    }
    const now = await ensureReady();
    const next = new Map(installed.flatMap(({ id, version }) => {
      // A Pack that was updated while the community was asked keeps what its installation found out.
      const status = now.get(id)?.version === version ? found.get(id) : statuses.get(id);
      return status === undefined || !now.has(id) ? [] : [[id, status] as const];
    }));
    const changed = JSON.stringify([...next].sort()) !== JSON.stringify([...statuses].sort());
    statuses.clear();
    for (const [id, status] of next) statuses.set(id, status);
    if (changed) emit();
  }

  /** Refuses a Pack that needs a newer Hypit before downloading it. The Pack itself is checked again afterwards. */
  async function assertVersionSupported(packId: string, version: number | undefined, signal: AbortSignal): Promise<void> {
    if (community === undefined) return;
    const listed = await community.request<{ versions: readonly CommunityPackVersion[] }>(
      `/v1/community/packs/${encodeURIComponent(packId)}/versions`, { signal },
    ).catch(() => undefined);
    signal.throwIfAborted();
    assertSupported(packId, listed?.versions.find(entry => version === undefined ? entry.live : entry.version === version)?.minEngineVersion);
  }

  async function download(input: {
    readonly packId: string;
    readonly version: number | undefined;
    readonly archive: string;
    readonly signal: AbortSignal;
    readonly onProgress: (fraction: number) => void;
  }): Promise<PackGrantedObject> {
    const { packId, version, archive, signal, onProgress } = input;
    for (let attempt = 1; ; attempt += 1) {
      const granted = await options.resolveGrant!.resolvePack({ packId, ...(version === undefined ? {} : { version }), signal });
      try {
        await downloadFile({ url: granted.url, target: archive, bytes: granted.bytes, sha256: granted.sha256, signal, onProgress });
        return granted;
      } catch (error) {
        await rm(archive, { force: true });
        if (!(error instanceof TransferHttpError) || error.status !== 403) throw error;
        // The CDN refuses an address after it expires. A new one is asked for once.
        if (attempt === 2) {
          throw new PackInstallStatusError("download_forbidden", `The download of Pack "${packId}" was refused (HTTP 403). Try again.`, 502);
        }
      }
    }
  }

  async function installNow(
    packId: string,
    installOptions: InstallPackOptions,
    signal: AbortSignal,
    onProgress: (fraction: number) => void,
  ): Promise<InstallPackResult> {
    if (options.resolveGrant === undefined) {
      throw new Error(`Pack "${packId}" cannot be installed because this Host is not connected to the community.`);
    }
    const cache = await ensureReady();
    await assertVersionSupported(packId, installOptions.version, signal);
    await mkdir(packsDir, { recursive: true });
    const targetDir = join(packsDir, packId);
    const staged = (kind: string) => join(packsDir, `.${packId}.${kind}.${randomUUID()}.tmp`);
    const archive = staged("zip");
    const stageDir = staged("next");
    const backupDir = staged("prev");
    try {
      const granted = await download({
        packId, version: installOptions.version, archive, signal, onProgress: fraction => onProgress(fraction * 0.9),
      });
      await extractZipSafely(archive, stageDir);
      await rm(archive, { force: true });
      const manifestPath = join(stageDir, "pack.json");
      if (!existsSync(manifestPath)) throw new Error(`The archive of Pack "${packId}" has no pack.json.`);
      const manifest = parsePackManifest(JSON.parse(await readFile(manifestPath, "utf8")));
      if (manifest.id !== packId) throw new Error(`The archive of Pack "${packId}" contains Pack "${manifest.id}".`);
      assertSupported(packId, manifest.minEngineVersion);
      const record: PackInstallRecord = {
        installedAt: cache.get(packId)?.installedAt ?? new Date().toISOString(),
        version: granted.version,
      };
      await writeFile(join(stageDir, packInstallRecordFile), `${JSON.stringify(record)}\n`, "utf8");
      await writeFile(join(stageDir, "contents.json"), `${JSON.stringify(granted.contents)}\n`, "utf8");
      signal.throwIfAborted();
      onProgress(0.98);

      const hadPrevious = existsSync(targetDir);
      if (hadPrevious) await rename(targetDir, backupDir);
      try {
        await rename(stageDir, targetDir);
      } catch (error) {
        if (hadPrevious && !existsSync(targetDir)) await rename(backupDir, targetDir).catch(() => undefined);
        throw error;
      }
      const indexed = await readLocalPackDirectory(targetDir, packId);
      if (indexed !== undefined) cache.set(packId, indexed);
      const status = statuses.get(packId);
      if (status !== undefined) {
        statuses.set(packId, {
          ...status, removed: false, versionRemoved: false, version: installOptions.version === undefined ? granted.version : status.version,
        });
      }
      onProgress(1);
      emit({ packId });
      return { packId, version: granted.version, directory: realpathSync(targetDir), downloaded: true, bytes: granted.bytes };
    } finally {
      await Promise.all([archive, stageDir, backupDir].map(path => rm(path, { recursive: true, force: true }).catch(() => undefined)));
    }
  }

  async function install(packId: string, installOptions: InstallPackOptions = {}): Promise<InstallPackResult> {
    assertRemotePackId(packId, "Pack id");
    const { version } = installOptions;
    const key = `${version ?? "current"}:${installOptions.force === true}`;
    const cache = await ensureReady();
    for (let running = inFlightInstalls.get(packId); running !== undefined; running = inFlightInstalls.get(packId)) {
      if (running.key === key) return await running.result;
      await running.result.catch(() => undefined);
    }
    const existing = cache.get(packId);
    if (existing !== undefined && (bundledPackIds.has(packId)
      || (installOptions.force !== true && (version === undefined || existing.version === version)))) {
      return {
        packId,
        ...(existing.version === undefined ? {} : { version: existing.version }),
        directory: existing.directory,
        downloaded: false,
      };
    }

    const controller = new AbortController();
    const signal = installOptions.signal === undefined
      ? controller.signal
      : AbortSignal.any([installOptions.signal, controller.signal]);
    const result = (options.jobs === undefined
      ? installNow(packId, installOptions, signal, () => undefined)
      : options.jobs.track({
          id: `pack.install:${packId}`,
          kind: "pack",
          title: `Installing ${existing === undefined ? packId : resolvePackText(existing.manifest.title) || packId}`,
          progress: 0,
          cancel: () => controller.abort(new Error(`Installation cancelled for Pack "${packId}".`)),
        }, job => installNow(packId, installOptions, signal, progress => job.update({ progress }))))
      .finally(() => inFlightInstalls.delete(packId));
    inFlightInstalls.set(packId, { key, result });
    return await result;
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
    statuses.delete(packId);
    emit({ packId });
    return { packId, removed: true };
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

    // A component can also show an Offering of a bundled one that the timeline does not use. It loads only together with that one.
    const bundledComponents = new Map(bundledPacks.flatMap(({ manifest: { id: packId }, packages }) =>
      packages.map(({ slug }) => [packComponentPackageName(packId, slug), { packId, slug }] as const)));
    for (const component of pack.components) {
      for (const name of await findNamedPackComponents(join(pack.directory, component.path), [...bundledComponents.keys()])) {
        const ref = bundledComponents.get(name)!;
        const key = `${ref.packId}/${ref.slug}`;
        if (seenBundled.has(key)) continue;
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

    const overrides = join(pack.directory, projectAssetOverridesFile);
    if (existsSync(overrides)) await cp(overrides, join(destination, projectAssetOverridesFile), { force: true });

    const srcAssets = join(pack.directory, "assets");
    if (existsSync(srcAssets)) {
      await cp(srcAssets, join(destination, "assets"), { recursive: true, force: true });
    }

    const copiedComponents: string[] = [];
    const copiedSet = new Set<string>();
    for (const comp of pack.components) {
      const copied = await copyPackComponentIntoProject({
        projectRoot: destination,
        packId: pack.id,
        slug: comp.slug,
        sourcePath: join(pack.directory, comp.path),
      });
      copiedComponents.push(copied.package);
      copiedSet.add(copied.package);
    }

    for (const { refPack, refComp } of resolvedBundledComponents) {
      const pkgName = packComponentPackageName(refPack.id, refComp.slug);
      if (copiedSet.has(pkgName)) continue;
      const copied = await copyPackComponentIntoProject({
        projectRoot: destination,
        packId: refPack.id,
        slug: refComp.slug,
        sourcePath: join(refPack.directory, refComp.path),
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

  async function cards(): Promise<PackCardsProjection> {
    const bundledOrder = [...bundledPackIds];
    const rank = (pack: LocalInstalledPack) => bundledPackIds.has(pack.id) ? bundledOrder.indexOf(pack.id) : bundledOrder.length;
    const packs = [...(await ensureReady()).values()]
      .filter(pack => pack.cards.length > 0)
      .sort((a, b) => rank(a) - rank(b)
        || (a.installedAt ?? "").localeCompare(b.installedAt ?? "")
        || a.id.localeCompare(b.id));
    return {
      packs: packs.map(pack => ({
        id: pack.id,
        title: pack.manifest.title,
        ...(isEngineVersionSatisfied(options.engineVersion, pack.manifest.minEngineVersion) ? {} : { incompatible: true }),
        revision: pack.revision,
        cards: pack.cards,
      })),
    };
  }

  async function resolveLocalMedia(packId: string, relPath: string): Promise<ResolvedPackLocalFile | undefined> {
    assertRemotePackId(packId, "Pack id");
    const local = (await ensureReady()).get(packId);
    if (local === undefined) return undefined;
    const classified = classifyProjectAssetFile(relPath);
    if (classified === undefined || !(packCardAssetKinds as readonly string[]).includes(classified.kind)) return undefined;
    const absPath = resolveInsideDirectory(join(local.directory, "media"), relPath);
    const info = absPath === undefined ? undefined : await stat(absPath).catch(() => undefined);
    if (absPath === undefined || info?.isFile() !== true) return undefined;
    return { packId, relPath, absPath, mediaType: classified.mediaType, bytes: info.size };
  }

  async function resolveLocalAsset(packId: string, relPath: string): Promise<ResolvedPackLocalFile | undefined> {
    assertRemotePackId(packId, "Pack id");
    const cache = await ensureReady();
    const local = cache.get(packId);
    if (local === undefined) return undefined;
    const { absPath, relPath: cleanPath } = resolvePackAsset(local.directory, relPath);
    const info = await stat(absPath).catch(() => undefined);
    if (info?.isFile() !== true) return undefined;
    const classified = classifyProjectAssetFile(cleanPath);
    return {
      packId,
      relPath: cleanPath,
      absPath: realpathSync(absPath),
      mediaType: classified?.mediaType ?? "application/octet-stream",
      bytes: info.size,
    };
  }

  return {
    packsDir,
    bundledPackIds,
    observe,
    inspect,
    checkUpdates,
    install,
    remove,
    adopt: createPackAdoption({
      installed: ensureReady,
      bundledPackIds,
      ...(options.inspectAdoptedPackage === undefined ? {} : { inspectPackage: options.inspectAdoptedPackage }),
      ...(options.inspectTimeline === undefined ? {} : { inspectTimeline: options.inspectTimeline }),
    }),
    newProjectFromPack,
    cards,
    resolveLocalAsset,
    resolveLocalMedia,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      closed = true;
      listeners.clear();
    },
  };
}
