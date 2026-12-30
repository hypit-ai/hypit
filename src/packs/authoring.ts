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
  packCommunityFormat,
  packDisplayFormat,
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
  type CommunityPackLookup,
  type CommunitySubmission,
  type CommunityTag,
  type PackAccess,
  type PackDraft,
  type PackSubmissionResult,
  type PackValidation,
  type RestrictedPackContent,
} from "@hypit/application";
import {
  downloadFile,
  downloadPackArchive,
  extractZipSafely,
  packArchiveLimits,
  uploadFile,
  writePackArchive,
  type PackContentGrantResolver,
} from "@hypit/application/node";
import { classifyProjectAssetFile } from "@hypit/media";
import { HypitError, isValidComponentId, isValidOfferingId } from "@hypit/project";
import type { LocalMediaToolchain } from "@hypit/render-local/media";
import { generatedPackEntries, writePackFiles, type AdoptedPackContent } from "./build.js";
import { findOwnComponents } from "./components.js";
import { directoryPackContents, loadDirectoryComponents, projectPackContents } from "./contents.js";
import {
  classifyPackFile,
  isLocalOnlyName,
  isPortablePackPath,
  listPackFiles,
  offeringCoverExtensions,
  offeringCoverKind,
  packDocumentFiles,
  type PackFile,
} from "./files.js";
import { errorText } from "./problems.js";
import { addLoadedComponents, inspectPack } from "./validate.js";

export type OpenPackAuthoringOptions = {
  readonly community: ApplicationCommunityService;
  readonly grants: PackContentGrantResolver;
  readonly engineVersion: string;
  readonly tools: LocalMediaToolchain;
  readonly jobs: ApplicationJobTracker;
  /** Where a Pack is checked out when no directory is given. */
  readonly checkoutParent: () => string;
};

type Fields = Readonly<Record<string, unknown>>;

/** What a build remembers for the next one, beside the files of the Pack. It is never submitted. */
type BuildRecord = {
  readonly restricted: readonly RestrictedPackContent[];
};
const buildRecordFile = ".hypit-pack.json";

class PackPermissionError extends Error {
  readonly status = 403;
  readonly code = "publish_restricted_forbidden";

  constructor(readonly restricted: readonly RestrictedPackContent[]) {
    super(`Your account may not publish content of Packs that not everyone can download: ${restricted
      .map(({ kind, name, packId }) => `${kind} ${name} of ${packId}`).join(", ")}. Leave it out or replace it.`);
  }
}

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
  const staged = join(directory, `.${file}.${randomUUID()}.tmp`);
  try {
    await writeFile(staged, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await rename(staged, join(directory, file));
  } finally {
    await rm(staged, { force: true });
  }
}

/** Every text in a JSON value. */
function textsIn(value: unknown): readonly string[] {
  if (typeof value === "string") return [value];
  return value !== null && typeof value === "object" ? Object.values(value).flatMap(textsIn) : [];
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

export function openPackAuthoring(options: OpenPackAuthoringOptions): ApplicationPackAuthoringService {
  const { community, engineVersion, tools, jobs } = options;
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

  async function openDirectory(directory: string): Promise<{ readonly directory: string; readonly packId: string; readonly manifest: Fields }> {
    const found = await realpath(directory).catch(() => undefined);
    if (found === undefined || !existsSync(join(found, packDocumentFiles.manifest))) {
      throw new HypitError("not-found", "pack-directory-not-found", `${directory} is not a Pack directory, because it has no pack.json. Create one with \`hypit pack build\`.`);
    }
    const manifest = await readFields(found, packDocumentFiles.manifest);
    if (typeof manifest.id !== "string" || !isValidRemotePackId(manifest.id)) {
      throw new HypitError("precondition", "pack-document-invalid", `pack.json in ${directory} has no valid Pack ID.`);
    }
    return { directory: found, packId: manifest.id, manifest };
  }

  async function readBuildRecord(directory: string): Promise<BuildRecord> {
    const record = await readFields(directory, buildRecordFile).catch((): Fields => ({}));
    return { restricted: Array.isArray(record.restricted) ? record.restricted as readonly RestrictedPackContent[] : [] };
  }

  async function readDraft(path: string): Promise<PackDraft> {
    const { directory, packId, manifest } = await openDirectory(path);
    const [display, communityDocument, contents, record] = await Promise.all([
      readFields(directory, packDocumentFiles.display),
      readFields(directory, packDocumentFiles.community),
      directoryPackContents(directory),
      readBuildRecord(directory),
    ]);
    return { directory, packId, manifest, display, community: communityDocument, contents, restricted: record.restricted };
  }

  /** Who may download the given Packs of other people, as far as it can be found out. */
  async function readAccess(ids: readonly string[]): Promise<ReadonlyMap<string, PackAccess>> {
    if (ids.length === 0 || !await community.signedIn()) return new Map();
    const answer = await community.request<{ readonly packs: readonly CommunityPackLookup[] }>("/v1/community/packs/lookup", {
      method: "POST", body: { packs: ids.map(id => ({ id })) },
    }).catch(() => undefined);
    return new Map(answer?.packs.map(entry => [entry.id, entry.access]));
  }

  /** Which content comes from Packs that not everyone may download. */
  async function findRestricted(packId: string, adopted: readonly AdoptedPackContent[], timelineOrigin: string | undefined): Promise<{
    readonly restricted: readonly RestrictedPackContent[];
    readonly warnings: readonly string[];
  }> {
    const own = parsePackId(packId)?.namespace;
    const isOther = (id: string) => parsePackId(id)?.namespace !== own;
    const others = adopted.filter(entry => isOther(entry.packId));
    const source = timelineOrigin !== undefined && isOther(timelineOrigin) ? timelineOrigin : undefined;
    const ids = [...new Set([...others.map(entry => entry.packId), ...(source === undefined ? [] : [source])])];
    const access = await readAccess(ids);
    const unknown = ids.filter(id => !access.has(id));
    const isRestricted = (id: string) => (access.get(id) ?? "free") !== "free";
    return {
      restricted: others.filter(entry => isRestricted(entry.packId)),
      warnings: [
        ...(unknown.length === 0 ? [] : [`Whether ${unknown.join(", ")} may be used in other Packs could not be found out. The server checks it when you submit.`]),
        ...(source !== undefined && isRestricted(source) ? [`The project was made from ${source}, which not everyone can download. Submit the timeline only when it is your own work.`] : []),
      ],
    };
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
    if (occupied && !existsSync(join(directory, packDocumentFiles.manifest))) {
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
        const { adopted, timelineOrigin, warnings } = await writePackFiles({
          project,
          packId,
          target: staged,
          ...(before === undefined ? {} : { previous: directory }),
          ...(input.only === undefined ? {} : { only: input.only }),
          ...(input.include === undefined ? {} : { include: input.include }),
          signal,
          onProgress: progress,
        });
        const { restricted, warnings: origins } = await findRestricted(packId, adopted, timelineOrigin);
        if (restricted.length > 0 && me?.canPublishRestricted !== true) throw new PackPermissionError(restricted);
        signal.throwIfAborted();

        await mkdir(join(directory, "media"), { recursive: true });
        await replaceGenerated(directory, staged);
        await writeFields(directory, packDocumentFiles.manifest, {
          ...(before?.manifest ?? {
            format: packManifestFormat,
            id: packId,
            title: project.boundary.manifest.name,
            author: { name: me!.name, handle: me!.handle },
          }),
          minEngineVersion: engineVersion,
        });
        if (!existsSync(join(directory, packDocumentFiles.display))) {
          await writeFields(directory, packDocumentFiles.display, { format: packDisplayFormat, packId, videos: [], cards: [] });
        }
        if (!existsSync(join(directory, packDocumentFiles.community))) {
          await writeFields(directory, packDocumentFiles.community, { format: packCommunityFormat, tags: [] });
        }
        await writeFields(directory, buildRecordFile, { restricted });
        progress(1);
        return {
          ...await readDraft(directory),
          created: before === undefined,
          warnings: [...warnings, ...origins],
        };
      } finally {
        await rm(staged, { recursive: true, force: true });
      }
    });
  }

  /** Who may download the Pack when a submission does not say so: the same people as for the submission before. */
  async function lastAccess(packId: string): Promise<PackAccess> {
    if (!await community.signedIn()) return "free";
    const { submissions } = await community.request<{ readonly submissions: readonly CommunitySubmission[] }>(
      `/v1/community/me/submissions?packId=${encodeURIComponent(packId)}`,
    )
      .catch(() => ({ submissions: [] }));
    return submissions.reduce<CommunitySubmission | undefined>(
      (latest, entry) => (latest === undefined || entry.createdAt > latest.createdAt ? entry : latest), undefined)?.access ?? "free";
  }

  /** The check that the server makes, together with what only a running component or the community can tell. */
  async function check(path: string, access: PackAccess | undefined, signal: AbortSignal | undefined): Promise<PackValidation & {
    readonly packId: string;
    readonly files: readonly PackFile[];
  }> {
    const { directory, packId } = await openDirectory(path);
    const { files: present, problems: unreadable } = await listPackFiles(directory, { local: true });
    // Attempts at a cover or a preview pile up in media/. What display.json does not name stays on this computer.
    const display = await readFields(directory, packDocumentFiles.display).catch(() => undefined);
    const named = new Set(textsIn(display));
    const unused = display === undefined ? [] : present.filter(file => file.path.startsWith("media/") && !named.has(file.path)).map(file => file.path);
    const files = present.filter(file => !unused.includes(file.path));
    const stop = signal === undefined ? {} : { signal };
    const inspection = await inspectPack({
      directory, files, restricted: (access ?? await lastAccess(packId)) !== "free", engineVersion, tools, ...stop,
    });
    const { problems } = inspection;
    problems.addAll(unreadable);
    const loaded = await loadDirectoryComponents({ directory, files, ...stop });
    const contents = addLoadedComponents(inspection, loaded);
    const warnings = unused.length === 0 ? [] : [`display.json does not use ${unused.join(", ")}, so the Pack goes without.`];
    const plain = loaded.offerings.filter(entry => entry.poster === undefined).map(entry => {
      const path = `components/${entry.component}/offerings/${entry.offering}`;
      return files.some(file => file.path === `${path}.json`) ? `${path}.webp` : `${path}.webp with ${entry.offering}.json`;
    });
    if (plain.length > 0) {
      const shown = plain.slice(0, 5).join(", ");
      warnings.push(`${plain.length === 1 ? "One Offering has" : `${plain.length} Offerings have`} no picture, so the community does not show ${plain.length === 1 ? "it" : "them"}. Add ${shown}${plain.length > 5 ? " and so on" : ""}.`);
    }
    const { tags } = fields(inspection.community);
    const chosen = (Array.isArray(tags) ? tags as readonly unknown[] : []).flatMap((tag, index) => (
      typeof tag === "string" && packTagPattern.test(tag) ? [{ tag, index }] : []));
    if (chosen.length > 0) {
      const known = await community.request<{ readonly tags: readonly CommunityTag[] }>("/v1/community/tags", stop).catch((error: unknown) => {
        signal?.throwIfAborted();
        warnings.push(`The tags could not be checked. ${errorText(error)}`);
        return undefined;
      });
      const ids = new Set(known?.tags.map(tag => tag.id));
      for (const { tag, index } of known === undefined ? [] : chosen) {
        if (!ids.has(tag)) problems.add(packDocumentFiles.community, `tags[${index}]`, `The tag "${tag}" does not exist. Find the existing ones with \`hypit pack tags\`.`);
      }
    }
    const { fingerprints: _fingerprints, ...shown } = contents;
    return { packId, files, problems: problems.list(), contents: shown, warnings };
  }

  async function submit(input: { readonly directory: string; readonly access?: PackAccess; readonly signal?: AbortSignal }): Promise<PackSubmissionResult> {
    await requireSignIn();
    const { packId } = await openDirectory(input.directory);
    return await track("submit", packId, `Submitting ${packId}`, input.signal, async (signal, progress) => {
      const { files, problems } = await check(input.directory, input.access, signal);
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
        const { submission, upload } = await community.request<{
          readonly submission: CommunitySubmission;
          readonly upload: { readonly method: string; readonly url: string; readonly headers: Readonly<Record<string, string>> };
        }>("/v1/community/submissions", {
          method: "POST", body: { packId, bytes, sha256, ...(input.access === undefined ? {} : { access: input.access }) }, signal,
        });
        await uploadFile({
          url: upload.url, method: upload.method, headers: upload.headers, address: archive, bytes, signal,
          onProgress: fraction => progress(0.3 + fraction * 0.69),
        });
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
        // The archive that people download leaves out the videos of the details page.
        const addresses = new Map((detail.display.videos ?? []).map(video => [video.id, new URL(video.src, detail.mediaBaseUrl).href]));
        const videos = (await readFields(contents, packDocumentFiles.display)).videos;
        for (const [index, video] of (Array.isArray(videos) ? videos as readonly Fields[] : []).entries()) {
          const address = typeof video.id === "string" ? addresses.get(video.id) : undefined;
          if (address === undefined || typeof video.src !== "string" || !video.src.startsWith("media/") || !isPortablePackPath(video.src)) continue;
          const target = join(contents, video.src);
          if (!isInside(contents, target) || existsSync(target)) continue;
          await mkdir(dirname(target), { recursive: true });
          await downloadFile({ url: address, target, signal });
          progress(0.7 + 0.3 * (index + 1) / (videos as readonly unknown[]).length);
        }
        signal.throwIfAborted();
        await mkdir(directory, { recursive: true });
        for (const name of await readdir(contents)) await rename(join(contents, name), join(directory, name));
      } finally {
        await rm(staged, { recursive: true, force: true });
      }
      return await readDraft(directory);
    });
  }

  /** Address of a file under `media/`, or of the cover of an Offering, by its path in the Pack. */
  function draftMediaPath(directory: string, path: string): string {
    const isMedia = path.startsWith("media/") && !("refused" in classifyPackFile(path));
    if (!(isMedia || offeringCoverKind(path) !== undefined) || path.split("/").includes("..") || !isPortablePackPath(path)) {
      throw new HypitError("invalid-request", "invalid-pack-media", `${path} cannot be a media file of a Pack. Use an image, a video or an audio file.`);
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
        for (const [name, file] of Object.entries(packDocumentFiles)) {
          const value = input[name as keyof typeof packDocumentFiles];
          if (value !== undefined) await writeFields(directory, file, value);
        }
        return await readDraft(directory);
      });
    },
    async writeDraftMedia(input) {
      const { directory } = await openDirectory(input.directory);
      const path = `media/${input.name.normalize("NFC")}`;
      const address = draftMediaPath(directory, path);
      if (dirname(address) !== join(directory, "media")) throw new HypitError("invalid-request", "invalid-pack-media", "The name must not contain folders.");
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
        await save(draftMediaPath(directory, path), content);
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
      const { directory } = await openDirectory(path);
      await rm(draftMediaPath(directory, file), { force: true });
    },
    async resolveDraftFile(path, file) {
      const { directory } = await openDirectory(path);
      if (!/^(?:media|assets)\//u.test(file) && offeringCoverKind(file) === undefined) return undefined;
      const mediaType = classifyProjectAssetFile(file)?.mediaType;
      const address = await realpath(join(directory, file)).catch(() => undefined);
      if (address === undefined || !isInside(directory, address) || mediaType === undefined || !/^(?:image|video|audio)\//u.test(mediaType)) return undefined;
      const info = await stat(address);
      return info.isFile() ? { relPath: file, absPath: address, mediaType, bytes: info.size } : undefined;
    },
    async validate(input) {
      const { problems, contents, warnings } = await check(input.directory, input.access, input.signal);
      return { problems, contents, warnings };
    },
    submit,
    checkout,
  };
}
