import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  CommunityRequestError,
  isValidRemotePackId,
  packManifestFormat,
  packTagPattern,
  parsePackId,
  type ApplicationCommunityService,
  type ApplicationJobTracker,
  type ApplicationPackAuthoringService,
  type BuildPackInput,
  type BuildPackResult,
  type CommunityMe,
  type CommunityMyPackState,
  type CommunityPackDetail,
  type CommunitySubmission,
  type CommunityTag,
  type PackAccess,
  type PackDraft,
  type PackListing,
  type PackSubmissionResult,
  type PackValidation,
} from "@hypit/application";
import {
  downloadFile,
  downloadPackArchive,
  extractZipSafely,
  packArchiveLimits,
  sha256File,
  uploadFile,
  writePackArchive,
  type PackContentGrantResolver,
} from "@hypit/application/node";
import { classifyProjectAssetFile } from "@hypit/media";
import { HypitError, isValidComponentId, isValidOfferingId } from "@hypit/project";
import type { LocalMediaToolchain } from "@hypit/render-local/media";
import { generatedPackEntries, writePackFiles } from "./build.js";
import { findOwnComponents } from "./components.js";
import { directoryPackContents, loadDirectoryComponents, projectPackContents } from "./contents.js";
import { checkListingDocument, checkListingMediaFile } from "./documents.js";
import {
  isLocalOnlyName,
  isPortablePackPath,
  listPackFiles,
  offeringCoverExtensions,
  offeringCoverKind,
  packManifestFile,
  type PackFile,
} from "./files.js";
import { errorText } from "./problems.js";
import { addLoadedComponents, inspectPack } from "./validate.js";

export type OpenPackAuthoringOptions = {
  readonly community: ApplicationCommunityService;
  readonly grants: PackContentGrantResolver;
  readonly tools: LocalMediaToolchain;
  readonly jobs: ApplicationJobTracker;
  /** Directory outside Pack folders where storefront listing drafts and cover/video files are staged. */
  readonly listingStoreRoot: string;
  /** Where a Pack is checked out when no directory is given. */
  readonly checkoutParent: () => string;
};

type Fields = Readonly<Record<string, unknown>>;

type UploadTarget = {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
};

const listingFile = "listing.json";

function fields(value: unknown): Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

async function readFields(directory: string, file: string): Promise<Fields> {
  const text = await readFile(join(directory, file), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  });
  try {
    return fields(JSON.parse(text));
  } catch (cause) {
    throw new HypitError("precondition", "pack-document-invalid", `${file} in ${directory} is not valid JSON. ${errorText(cause)}`, { cause });
  }
}

async function writeFields(directory: string, file: string, value: Fields): Promise<void> {
  await mkdir(directory, { recursive: true });
  const staged = join(directory, `.${file}.${randomUUID()}.tmp`);
  try {
    await writeFile(staged, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await rename(staged, join(directory, file));
  } finally {
    await rm(staged, { force: true });
  }
}

function isInside(parent: string, path: string): boolean {
  const local = relative(parent, path);
  return local === "" || (!isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`));
}

/** The real path of a directory whose last parts may not exist yet. */
async function realDirectory(path: string): Promise<string> {
  const found = await realpath(path).catch(() => undefined);
  return found ?? (dirname(path) === path ? path : join(await realDirectory(dirname(path)), basename(path)));
}

/** False for a file with that name. */
async function isEmpty(directory: string): Promise<boolean> {
  return (await stat(directory)).isDirectory() && (await readdir(directory)).every(isLocalOnlyName);
}

/** Replaces what a build generates in a directory. When a step fails, the directory is as it was. */
async function replaceGenerated(directory: string, staged: string): Promise<void> {
  const previous = join(staged, ".previous");
  await mkdir(previous, { recursive: true });
  const done: (() => Promise<void>)[] = [];
  try {
    for (const name of generatedPackEntries) {
      const target = join(directory, name);
      if (existsSync(target)) {
        await rename(target, join(previous, name));
        done.push(() => rename(join(previous, name), target));
      }
      if (existsSync(join(staged, name))) {
        await rename(join(staged, name), target);
        done.push(() => rename(target, join(staged, name)));
      }
    }
  } catch (error) {
    for (const undo of done.reverse()) await undo().catch(() => undefined);
    throw error;
  }
}

function urlExtension(rawUrl: string, fallback: string): string {
  try {
    const ext = extname(new URL(rawUrl).pathname).toLowerCase();
    return /^\.[a-z0-9]{1,8}$/u.test(ext) ? ext : fallback;
  } catch {
    return fallback;
  }
}

export function openPackAuthoring(options: OpenPackAuthoringOptions): ApplicationPackAuthoringService {
  const { community, tools, jobs, listingStoreRoot } = options;
  const running = new Map<string, Promise<unknown>>();

  /** Lets one change at a time work on a directory. */
  async function exclusively<Result>(directory: string, run: () => Promise<Result>): Promise<Result> {
    const before = running.get(directory);
    const result = (before ?? Promise.resolve()).catch(() => undefined).then(run);
    running.set(directory, result);
    try {
      return await result;
    } finally {
      if (running.get(directory) === result) running.delete(directory);
    }
  }

  function track<Result>(
    name: "build" | "submit",
    packId: string,
    title: string,
    signal: AbortSignal | undefined,
    run: (signal: AbortSignal, progress: (fraction: number) => void) => Promise<Result>,
  ): Promise<Result> {
    const controller = new AbortController();
    const stop = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]);
    let reported = 0;
    return jobs.track({
      id: `pack.${name}:${packId}`,
      kind: "pack",
      title,
      progress: 0,
      cancel: () => controller.abort(new Error(`${title} was cancelled.`)),
    }, job => run(stop, progress => {
      // Observers are told about every change, so small ones are left out.
      if (progress - reported < 0.01 && progress < 1) return;
      reported = progress;
      job.update({ progress });
    }));
  }

  async function requireSignIn(): Promise<void> {
    if (!await community.signedIn()) throw new CommunityRequestError(401, "missing_token", "Sign in to Hypit first. Run `hypit auth login`.");
  }

  function listingDirFor(packId: string): string {
    return join(listingStoreRoot, packId);
  }

  async function openDirectory(directory: string): Promise<{ readonly directory: string; readonly packId: string; readonly manifest: Fields }> {
    const found = await realpath(directory).catch(() => undefined);
    if (found === undefined || !existsSync(join(found, packManifestFile))) {
      throw new HypitError("not-found", "pack-directory-not-found", `${directory} is not a Pack directory, because it has no pack.json. Create one with \`hypit pack build\`.`);
    }
    const manifest = await readFields(found, packManifestFile);
    if (typeof manifest.id !== "string" || !isValidRemotePackId(manifest.id)) {
      throw new HypitError("precondition", "pack-document-invalid", `pack.json in ${directory} has no valid Pack ID.`);
    }
    return { directory: found, packId: manifest.id, manifest };
  }

  async function readStoredListing(packId: string): Promise<Fields> {
    return await readFields(listingDirFor(packId), listingFile);
  }

  async function listStagedListingFiles(packId: string): Promise<ReadonlyMap<string, { readonly address: string; readonly bytes: number }>> {
    const root = join(listingDirFor(packId), "listing");
    if (!existsSync(root)) return new Map();
    const { files } = await listPackFiles(root, { local: true });
    return new Map(files.map(file => [`listing/${file.path}`, { address: file.address, bytes: file.bytes }]));
  }

  async function readDraft(path: string): Promise<PackDraft> {
    const { directory, packId, manifest } = await openDirectory(path);
    const [listing, contents] = await Promise.all([
      readStoredListing(packId),
      directoryPackContents(directory),
    ]);
    return { directory, packId, manifest, listing, contents };
  }

  /** `<short ID>-pack` beside the project. When something else is there, the next number that is free or belongs to the Pack. */
  async function defaultDirectory(root: string, shortId: string, handle: string | undefined): Promise<string> {
    const base = join(await realDirectory(dirname(root)), `${shortId}-pack`);
    for (let number = 1; ; number += 1) {
      const directory = number === 1 ? base : `${base}-${number}`;
      if (!existsSync(directory) || await isEmpty(directory)) return directory;
      const owner = parsePackId((await openDirectory(directory).catch(() => undefined))?.packId ?? "");
      if (owner?.slug === shortId && (handle === undefined || owner.namespace === handle)) return directory;
    }
  }

  async function build(input: BuildPackInput): Promise<BuildPackResult> {
    const { root } = input.project.boundary;
    // Without an answer an existing directory can still be updated. It says whose Pack it is.
    const asked = await community.signedIn()
      ? await community.request<CommunityMe>("/v1/community/me").then(me => ({ me, error: undefined }), (error: unknown) => ({ me: undefined, error }))
      : { me: undefined, error: undefined };
    const directory = input.directory === undefined
      ? await defaultDirectory(root, input.id, asked.me?.handle ?? undefined)
      : await realDirectory(resolve(input.directory));
    if (isInside(root, directory) || isInside(directory, root)) {
      throw new HypitError("invalid-request", "pack-directory-invalid", "The directory of the Pack must be outside the project.");
    }
    return await exclusively(directory, () => buildInto(directory, input, asked));
  }

  async function buildInto(
    directory: string,
    input: BuildPackInput,
    { me, error: unanswered }: { readonly me: CommunityMe | undefined; readonly error: unknown },
  ): Promise<BuildPackResult> {
    const { project, id: shortId } = input;
    const occupied = existsSync(directory) && !await isEmpty(directory);
    if (occupied && !existsSync(join(directory, packManifestFile))) {
      throw new HypitError("conflict", "pack-directory-occupied", `${directory} is already used for something else. Choose another directory.`);
    }
    const before = occupied ? await openDirectory(directory) : undefined;
    if (before === undefined) {
      if (unanswered !== undefined) throw unanswered;
      await requireSignIn();
    }
    if (me?.handle === null) {
      throw new CommunityRequestError(409, "handle_required", "Choose a username first, because it is the first half of the Pack ID. Run `hypit pack profile --handle <username>`.");
    }
    const packId = `${me?.handle ?? parsePackId(before!.packId)!.namespace}.${shortId}`;
    if (!isValidRemotePackId(packId)) {
      throw new HypitError("invalid-request", "invalid-pack-id", `"${shortId}" cannot be the ID of a Pack. Use 2 to 48 lower case letters, digits and hyphens.`);
    }
    if (before !== undefined && before.packId !== packId) {
      throw new HypitError("conflict", "pack-directory-occupied", `${directory} belongs to the Pack ${before.packId}. Choose another directory.`);
    }

    return await track("build", packId, `Building ${packId}`, input.signal, async (signal, progress) => {
      await mkdir(dirname(directory), { recursive: true });
      const staged = await realpath(await mkdtemp(join(dirname(directory), `.${basename(directory)}.`)));
      try {
        const { warnings } = await writePackFiles({
          project,
          packId,
          target: staged,
          ...(before === undefined ? {} : { previous: directory }),
          ...(input.only === undefined ? {} : { only: input.only }),
          ...(input.include === undefined ? {} : { include: input.include }),
          signal,
          onProgress: progress,
        });
        signal.throwIfAborted();

        await mkdir(directory, { recursive: true });
        await replaceGenerated(directory, staged);
        if (before === undefined) {
          await writeFields(directory, packManifestFile, {
            format: packManifestFormat,
            id: packId,
            title: project.boundary.manifest.name,
            author: { name: me!.name, handle: me!.handle },
          });
        }
        progress(1);
        return {
          ...await readDraft(directory),
          created: before === undefined,
          warnings,
        };
      } finally {
        await rm(staged, { recursive: true, force: true });
      }
    });
  }

  /** The check that the server makes, together with external listing validation and component loading. */
  async function check(
    path: string,
    listingOverride: PackListing | undefined,
    signal: AbortSignal | undefined,
  ): Promise<PackValidation & {
    readonly packId: string;
    readonly files: readonly PackFile[];
    readonly listing: Fields;
    readonly listingFiles: ReadonlyMap<string, { readonly address: string; readonly bytes: number }>;
  }> {
    const { directory, packId } = await openDirectory(path);
    const { files, problems: unreadable } = await listPackFiles(directory, { local: true });
    const stop = signal === undefined ? {} : { signal };
    const inspection = await inspectPack({ directory, files, packId, tools, ...stop });
    const { problems } = inspection;
    problems.addAll(unreadable);
    const loaded = await loadDirectoryComponents({ directory, files, ...stop });
    const contents = addLoadedComponents(inspection, loaded);

    const listing: Fields = listingOverride === undefined
      ? await readStoredListing(packId)
      : listingOverride as Fields;
    const listingFiles = await listStagedListingFiles(packId);
    const checkedListing = checkListingDocument(listing, {
      hasTimeline: inspection.contents.hasTimeline,
      listingFiles,
    });
    for (const issue of checkedListing.problems) problems.add("listing", issue.path, issue.message);
    for (const ref of checkedListing.media) {
      const staged = listingFiles.get(ref.file);
      if (staged === undefined) continue;
      problems.addAll(await checkListingMediaFile({
        file: ref.file,
        use: ref.use,
        field: ref.field,
        address: staged.address,
        bytes: staged.bytes,
        tools,
        ...stop,
      }));
    }

    const warnings: string[] = [];
    const chosen = (Array.isArray(listing.tags) ? listing.tags as readonly unknown[] : []).flatMap((tag, index) => (
      typeof tag === "string" && packTagPattern.test(tag) ? [{ tag, index }] : []));
    if (chosen.length > 0) {
      const known = await community.request<{ readonly tags: readonly CommunityTag[] }>("/v1/community/tags", stop).catch((error: unknown) => {
        signal?.throwIfAborted();
        warnings.push(`The tags could not be checked. ${errorText(error)}`);
        return undefined;
      });
      const ids = new Set(known?.tags.map(tag => tag.id));
      for (const { tag, index } of known === undefined ? [] : chosen) {
        if (!ids.has(tag)) problems.add("listing", `tags[${index}]`, `The tag "${tag}" does not exist. Find the existing ones with \`hypit pack tags\`.`);
      }
    }

    const { fingerprints: _fingerprints, ...shown } = contents;
    return { packId, files, listing, listingFiles, problems: problems.list(), contents: shown, warnings };
  }

  /** Builds the HypiHub `POST /v1/community/submissions` listing payload and canonical upload map. */
  async function prepareListingSubmission(
    listing: Fields,
    listingFiles: ReadonlyMap<string, { readonly address: string; readonly bytes: number }>,
  ): Promise<{
    readonly payload: Record<string, unknown>;
    readonly uploads: ReadonlyMap<string, { readonly address: string; readonly bytes: number }>;
  }> {
    const uploads = new Map<string, { readonly address: string; readonly bytes: number }>();
    const declareFile = async (localPath: string, canonicalStem: string) => {
      const entry = listingFiles.get(localPath)!;
      const ext = extname(localPath).toLowerCase();
      const canonicalPath = `listing/${canonicalStem}${ext}`;
      const sha256 = await sha256File(entry.address);
      uploads.set(canonicalPath, { address: entry.address, bytes: entry.bytes });
      return { filename: basename(localPath), bytes: entry.bytes, sha256 };
    };

    const cover = fields(listing.cover);
    const coverOut: Record<string, unknown> = {
      ...(typeof cover.aspect === "string" && cover.aspect.trim() !== "" ? { aspect: cover.aspect.trim() } : {}),
      ...(typeof cover.focus === "string" && cover.focus.trim() !== "" ? { focus: cover.focus.trim() } : {}),
      poster: await declareFile(String(cover.poster), "cover"),
    };
    if (typeof cover.preview === "string" && cover.preview !== "") {
      coverOut.preview = await declareFile(cover.preview, "cover-preview");
    }

    const videosOut: Record<string, unknown>[] = [];
    const rawVideos = Array.isArray(listing.videos) ? listing.videos as readonly Fields[] : [];
    for (const [index, video] of rawVideos.entries()) {
      const entry: Record<string, unknown> = {
        id: String(video.id),
        ...(video.title === undefined ? {} : { title: video.title }),
        ...(typeof video.aspect === "string" && video.aspect.trim() !== "" ? { aspect: video.aspect.trim() } : {}),
        src: await declareFile(String(video.src), `video-${index + 1}`),
      };
      if (typeof video.poster === "string" && video.poster !== "") {
        entry.poster = await declareFile(video.poster, `video-${index + 1}-poster`);
      }
      videosOut.push(entry);
    }

    const payload: Record<string, unknown> = {
      ...(typeof listing.category === "string" && listing.category !== "" ? { category: listing.category } : {}),
      ...(Array.isArray(listing.tags) && listing.tags.length > 0 ? { tags: listing.tags } : {}),
      cover: coverOut,
      ...(videosOut.length > 0 ? { videos: videosOut } : {}),
    };
    return { payload, uploads };
  }

  async function submit(input: {
    readonly directory: string;
    readonly access?: PackAccess;
    readonly listing?: PackListing;
    readonly signal?: AbortSignal;
  }): Promise<PackSubmissionResult> {
    await requireSignIn();
    const { packId } = await openDirectory(input.directory);
    return await track("submit", packId, `Submitting ${packId}`, input.signal, async (signal, progress) => {
      const { files, listing, listingFiles, problems } = await check(input.directory, input.listing, signal);
      if (problems.length > 0) return { submission: null, problems };
      progress(0.1);
      const temporary = await mkdtemp(join(tmpdir(), "hypit-pack-"));
      try {
        const archive = join(temporary, "pack.zip");
        const { sha256, bytes } = await writePackArchive(archive, files, { signal, onProgress: fraction => progress(0.1 + fraction * 0.2) });
        if (bytes > packArchiveLimits.archiveBytes) {
          const megabytes = (value: number) => `${Math.ceil(value / (1024 * 1024))} MB`;
          return {
            submission: null,
            problems: [{ file: "", path: "", message: `The Pack has ${megabytes(bytes)} when it is packed, at most ${megabytes(packArchiveLimits.archiveBytes)} are allowed.` }],
          };
        }
        const { payload: listingPayload, uploads: listingMediaUploads } = await prepareListingSubmission(listing, listingFiles);
        const { submission, upload, listingUploads = {} } = await community.request<{
          readonly submission: CommunitySubmission;
          readonly upload: UploadTarget;
          readonly listingUploads?: Readonly<Record<string, UploadTarget>>;
        }>("/v1/community/submissions", {
          method: "POST",
          body: {
            packId,
            bytes,
            sha256,
            ...(input.access === undefined ? {} : { access: input.access }),
            listing: listingPayload,
          },
          signal,
        });

        const totalBytes = bytes + [...listingMediaUploads.values()].reduce((sum, item) => sum + item.bytes, 0);
        const uploadedByKey = new Map<string, number>();
        const reportUpload = (key: string, fraction: number, size: number) => {
          uploadedByKey.set(key, fraction * size);
          const sent = [...uploadedByKey.values()].reduce((sum, value) => sum + value, 0);
          progress(0.3 + (totalBytes > 0 ? sent / totalBytes : 1) * 0.68);
        };

        await Promise.all([
          uploadFile({
            url: upload.url, method: upload.method, headers: upload.headers, address: archive, bytes, signal,
            onProgress: fraction => reportUpload("pack.zip", fraction, bytes),
          }),
          ...[...listingMediaUploads].map(async ([canonicalPath, media]) => {
            const target = listingUploads[canonicalPath];
            if (target === undefined) throw new Error(`HypiHub did not return an upload URL for ${canonicalPath}.`);
            await uploadFile({
              url: target.url, method: target.method, headers: target.headers, address: media.address, bytes: media.bytes, signal,
              onProgress: fraction => reportUpload(canonicalPath, fraction, media.bytes),
            });
          }),
        ]);

        const completed = await community.request<CommunitySubmission>(`/v1/community/submissions/${encodeURIComponent(submission.id)}/complete`, {
          method: "POST", signal,
        });
        progress(1);
        return { submission: completed, problems: [] };
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    });
  }

  async function checkout(input: { readonly packId: string; readonly directory?: string; readonly signal?: AbortSignal }): Promise<PackDraft> {
    await requireSignIn();
    const { packId } = input;
    const detail = await community.request<CommunityPackDetail & CommunityMyPackState>(`/v1/community/me/packs/${encodeURIComponent(packId)}`, {
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    if (!detail.owned) {
      throw new HypitError("precondition", "pack-not-owned", `${packId} belongs to another account. Download it with \`hypit pack download ${packId}\`.`);
    }
    let directory: string;
    if (input.directory === undefined) {
      const base = join(options.checkoutParent(), `${parsePackId(packId)!.slug}-pack`);
      directory = base;
      for (let number = 2; existsSync(directory); number += 1) directory = `${base}-${number}`;
    } else {
      directory = resolve(input.directory);
      if (existsSync(directory) && !await isEmpty(directory)) {
        throw new HypitError("conflict", "pack-directory-occupied", `${directory} is not empty. Choose another directory.`);
      }
    }
    directory = await realDirectory(directory);

    return await track("build", packId, `Downloading ${packId}`, input.signal, async (signal, progress) => {
      await mkdir(dirname(directory), { recursive: true });
      const staged = await realpath(await mkdtemp(join(dirname(directory), `.${basename(directory)}.`)));
      try {
        const archive = join(staged, "pack.zip");
        const contents = join(staged, "pack");
        await downloadPackArchive({ grants: options.grants, packId, target: archive, signal, onProgress: fraction => progress(fraction * 0.7) });
        await extractZipSafely(archive, contents);

        // Restore external storefront listing metadata and media outside the Pack directory.
        const storeDir = listingDirFor(packId);
        await rm(join(storeDir, "listing"), { recursive: true, force: true });
        await mkdir(join(storeDir, "listing"), { recursive: true });
        const fetchListingAsset = async (rawRef: string | undefined, stem: string, fallbackExt: string): Promise<string | undefined> => {
          if (rawRef === undefined || rawRef === "") return undefined;
          const url = new URL(rawRef, detail.mediaBaseUrl).href;
          const ext = urlExtension(url, fallbackExt);
          const rel = `listing/${stem}${ext}`;
          await downloadFile({ url, target: join(storeDir, rel), signal });
          return rel;
        };

        const cover = detail.community.cover;
        const poster = await fetchListingAsset(cover?.poster, "cover", ".webp");
        const preview = await fetchListingAsset(cover?.preview, "cover-preview", ".mp4");
        const restoredVideos: Record<string, unknown>[] = [];
        const videos = detail.community.videos ?? [];
        for (const [index, video] of videos.entries()) {
          const src = await fetchListingAsset(video.src, `video-${index + 1}`, ".mp4");
          if (src === undefined) continue;
          const vPoster = await fetchListingAsset(video.poster, `video-${index + 1}-poster`, ".webp");
          restoredVideos.push({
            id: video.id,
            ...(video.title === undefined ? {} : { title: video.title }),
            ...(video.aspect === undefined ? {} : { aspect: video.aspect }),
            src,
            ...(vPoster === undefined ? {} : { poster: vPoster }),
          });
          progress(0.7 + 0.3 * (index + 1) / Math.max(1, videos.length));
        }

        await writeFields(storeDir, listingFile, {
          ...(detail.community.category === undefined || detail.community.category === "" ? {} : { category: detail.community.category }),
          tags: detail.community.tags ?? [],
          cover: {
            ...(cover?.aspect === undefined ? {} : { aspect: cover.aspect }),
            ...(cover?.focus === undefined ? {} : { focus: cover.focus }),
            ...(poster === undefined ? {} : { poster }),
            ...(preview === undefined ? {} : { preview }),
          },
          videos: restoredVideos,
        });

        signal.throwIfAborted();
        await mkdir(directory, { recursive: true });
        for (const name of await readdir(contents)) await rename(join(contents, name), join(directory, name));
      } finally {
        await rm(staged, { recursive: true, force: true });
      }
      return await readDraft(directory);
    });
  }

  /** Address of an external listing media file (`listing/...`) in the staging store. */
  function listingMediaPath(packId: string, path: string): string {
    const mediaType = classifyProjectAssetFile(path)?.mediaType;
    const isMedia = path.startsWith("listing/") && mediaType !== undefined && /^(?:image|video)\//u.test(mediaType);
    if (!isMedia || path.split("/").length !== 2 || !isPortablePackPath(path)) {
      throw new HypitError("invalid-request", "invalid-pack-media", `${path} must be a listing cover image or showcase video.`);
    }
    return join(listingDirFor(packId), path);
  }

  /** Address of an Offering cover inside the Pack directory. */
  function offeringCoverPath(directory: string, path: string): string {
    if (offeringCoverKind(path) === undefined || path.split("/").includes("..") || !isPortablePackPath(path)) {
      throw new HypitError("invalid-request", "invalid-pack-media", `${path} is not a valid Offering cover path.`);
    }
    return join(directory, path);
  }

  async function save(address: string, content: AsyncIterable<Uint8Array>): Promise<void> {
    await mkdir(dirname(address), { recursive: true });
    const staged = join(dirname(address), `.${randomUUID()}.tmp`);
    try {
      await pipeline(Readable.from(content), createWriteStream(staged, { flags: "wx" }));
      await rename(staged, address);
    } finally {
      await rm(staged, { force: true });
    }
  }

  return {
    projectContents: projectPackContents,
    build,
    readDraft,
    async writeDraft(input) {
      const { directory, packId } = await openDirectory(input.directory);
      if (input.manifest !== undefined && input.manifest.id !== packId) {
        throw new HypitError("invalid-request", "invalid-pack-id", `The Pack ID must stay ${packId}.`);
      }
      return await exclusively(directory, async () => {
        if (input.manifest !== undefined) await writeFields(directory, packManifestFile, input.manifest);
        if (input.listing !== undefined) await writeFields(listingDirFor(packId), listingFile, input.listing);
        return await readDraft(directory);
      });
    },
    async writeDraftMedia(input) {
      const { packId } = await openDirectory(input.directory);
      const path = `listing/${input.name.normalize("NFC")}`;
      const address = listingMediaPath(packId, path);
      await save(address, input.content);
      return { path };
    },
    async writeOfferingCover({ component, offering, name, content, ...input }) {
      const { directory } = await openDirectory(input.directory);
      const extension = extname(name).toLowerCase();
      const folder = `components/${component}/offerings`;
      const path = `${folder}/${offering}${extension}`;
      const kind = offeringCoverKind(path);
      const isKnown = isValidComponentId(component) && isValidOfferingId(offering)
        && (await findOwnComponents(directory)).some(entry => entry.componentName === component && entry.sourceKind === "directory");
      if (!isKnown) throw new HypitError("not-found", "pack-component-not-found", `The Pack has no component "${component}".`);
      if (kind === undefined) throw new HypitError("invalid-request", "invalid-pack-media", "A cover is a WebP, PNG or JPG image, or an MP4 or WebM video.");
      return await exclusively(directory, async () => {
        // A component without Offering files has one that is named after it. With a cover it needs a file, which keeps that name.
        const title = existsSync(join(directory, folder, `${offering}.json`))
          ? undefined
          : (await loadDirectoryComponents({ directory, files: (await listPackFiles(directory, { local: true })).files })).offerings
              .find(entry => entry.component === component && entry.offering === offering)?.title;
        await save(offeringCoverPath(directory, path), content);
        for (const other of offeringCoverExtensions[kind]) {
          if (other !== extension) await rm(join(directory, folder, `${offering}${other}`), { force: true });
        }
        // The file is found by its name. A field that names another one would win.
        const { [kind]: _named, ...preset } = title === undefined ? await readFields(join(directory, folder), `${offering}.json`) : { title };
        await writeFields(join(directory, folder), `${offering}.json`, preset);
        return { path };
      });
    },
    async deleteDraftMedia(path, file) {
      const { directory, packId } = await openDirectory(path);
      if (file.startsWith("listing/")) {
        await rm(listingMediaPath(packId, file), { force: true });
      } else {
        await rm(offeringCoverPath(directory, file), { force: true });
      }
    },
    async resolveDraftFile(path, file) {
      const { directory, packId } = await openDirectory(path);
      const baseDir = file.startsWith("listing/") ? listingDirFor(packId) : directory;
      if (!file.startsWith("listing/") && !file.startsWith("assets/") && offeringCoverKind(file) === undefined) return undefined;
      const mediaType = classifyProjectAssetFile(file)?.mediaType;
      const address = await realpath(join(baseDir, file)).catch(() => undefined);
      const realBase = await realpath(baseDir).catch(() => baseDir);
      if (address === undefined || !isInside(realBase, address) || mediaType === undefined || !/^(?:image|video|audio)\//u.test(mediaType)) return undefined;
      const info = await stat(address);
      return info.isFile() ? { relPath: file, absPath: address, mediaType, bytes: info.size } : undefined;
    },
    async validate(input) {
      const { problems, contents, warnings } = await check(input.directory, input.listing, input.signal);
      return { problems, contents, warnings };
    },
    submit,
    checkout,
  };
}
