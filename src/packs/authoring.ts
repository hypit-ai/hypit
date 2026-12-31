import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import {
  CommunityRequestError, maxPackVideos, packJobPrefix, packSkillFile,
  type ApplicationCommunityService, type ApplicationJobTracker, type ApplicationPackAuthoringService,
  type CommunityMyPackState, type CommunityPackDetail, type CommunitySubmission, type CommunityTag,
  type PackSubmit, type PackUpdate, type PackSubmissionResult, type PackValidation,
} from "@hypit/application";
import { sha256File, uploadFile } from "@hypit/application/node";
import { HypitError } from "@hypit/project";
import type { LocalMediaToolchain } from "@hypit/render-local/media";
import { prepareArchive, type Archive } from "./archive.js";
import { checkPackTags, checkListingMediaFile, listingMediaRules, type ListingMediaUse } from "./documents.js";

export type OpenPackAuthoringOptions = {
  readonly community: ApplicationCommunityService;
  readonly tools: LocalMediaToolchain;
  readonly jobs: ApplicationJobTracker;
};

type Target = { method: string; url: string; headers: Readonly<Record<string, string>> };
type Input = PackSubmit | PackUpdate;

function invalid(message: string): never {
  throw new HypitError("invalid-request", "invalid-pack-input", message);
}

async function temporaryFiles<T>(run: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "hypit-pack-"));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Media belongs to one request. Canonical upload names never contain a path on this computer. */
async function prepareListing(input: Input, directory: string, tools: LocalMediaToolchain, signal: AbortSignal) {
  const append = "appendVideos" in input ? input.appendVideos : undefined;
  const paths = input.videos ?? append;
  const files = new Map<string, Archive>();
  const problems = checkPackTags(input.tags ?? []);
  const snapshot = async (source: string, stem: string, use: ListingMediaUse, field: string) => {
    signal.throwIfAborted();
    const name = stem + extname(source).toLowerCase();
    const address = join(directory, name);
    const file = `listing/${name}`;
    const info = await lstat(source).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    const limit = listingMediaRules[use].maxBytes;
    if (!info?.isFile() || info.size < 1 || info.size > limit) {
      problems.push({ file: "listing", path: field, message: `Expected a regular file between 1 and ${limit} bytes.` });
      return file;
    }
    await copyFile(source, address);
    const bytes = (await lstat(address)).size;
    const issues = await checkListingMediaFile({ file, use, field, address, bytes, tools, signal });
    problems.push(...issues);
    if (!issues.length) files.set(file, { address, bytes, sha256: await sha256File(address) });
    return file;
  };
  if (paths && (paths.length === 0 || paths.length > maxPackVideos)) invalid("Specify one to three videos.");
  const cover = {
    ...(input.cover === undefined ? {} : { poster: await snapshot(input.cover, "cover", "cover-poster", "cover.poster") }),
    ...(input.preview === undefined ? {} : { preview: await snapshot(input.preview, "cover-preview", "cover-preview", "cover.preview") }),
  };
  const videos = [];
  for (const [index, path] of (paths ?? []).entries()) {
    videos.push({
      id: append ? `demo-${randomUUID().slice(0, 12)}` : `video-${index + 1}`,
      src: await snapshot(path, `video-${index + 1}`, "video", `videos[${index}].src`),
    });
  }
  return { cover, videos, files, problems };
}

function checkPatch(input: PackUpdate, current: CommunityPackDetail): number {
  const remove = input.remove ?? [];
  const old = current.community.videos ?? [];
  if (!input.source && !input.cover && !input.preview && !input.videos && !input.appendVideos && !input.tags && !remove.length) {
    invalid("Specify a change.");
  }
  if (new Set(remove).size !== remove.length || remove.some(key =>
    !(key === "cover" && !input.cover || key === "preview" && !input.preview ||
      key === "videos" && !input.videos || !input.videos && !remove.includes("videos") && old.some(video => key === `video:${video.id}`)))) {
    invalid("Unknown or conflicting removal. Use cover, preview, videos or video:<id>.");
  }
  if (input.videos && input.appendVideos) invalid("Choose either replacement or additional videos.");
  const retained = remove.includes("videos") ? 0 : old.filter(video => !remove.includes(`video:${video.id}`)).length;
  if (input.appendVideos && retained + input.appendVideos.length > maxPackVideos) invalid("At most three videos may remain.");
  return input.appendVideos ? retained : 0;
}

export function openPackAuthoring({ community, tools, jobs }: OpenPackAuthoringOptions): ApplicationPackAuthoringService {
  async function prepare(input: Input, directory: string, signal: AbortSignal) {
    if (input.expectedSha256 !== undefined && input.source === undefined) invalid("An archive hash requires a directory or ZIP.");
    const media = await prepareListing(input, directory, tools, signal);
    const result = input.source === undefined ? undefined
      : await prepareArchive(input.source, directory, tools, signal, {
        ...("packId" in input && { packId: input.packId }),
        ...(input.expectedSha256 !== undefined && { expectedSha256: input.expectedSha256 }),
      });
    const problems = [...(result?.problems ?? []), ...media.problems];
    const packId = "packId" in input ? input.packId : result?.packId;
    const warnings = [...(result?.warnings ?? [])];
    if (input.tags?.length && !media.problems.length) {
      warnings.push("Tag IDs were checked locally for format only. Use hypit pack tags to check availability.");
    }
    const validation = {
      ...(packId === undefined ? {} : { packId }), problems, contents: result?.contents ?? null,
      ...(result?.sha256 && { sha256: result.sha256 }),
      paths: result?.paths ?? [], assetCount: result?.assetCount ?? 0,
      warnings,
    };
    return { validation, media, archive: result?.archive, covers: result?.covers };
  }

  async function send(input: Input): Promise<PackSubmissionResult> {
    const signal = input.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    if (!await community.signedIn()) throw new CommunityRequestError(401, "missing_token", "Run hypit auth login first.");
    return temporaryFiles(async directory => {
      const { validation, media, archive } = await prepare(input, directory, signal);
      const { problems, packId } = validation;
      if (problems.length) return { submission: null, problems, warnings: validation.warnings };
      if (!packId) return invalid("Missing Pack ID.");
      const controller = new AbortController();
      const stop = AbortSignal.any([signal, controller.signal]);
      return jobs.track({
        id: packJobPrefix.submit + randomUUID(), kind: "pack", title: `Submitting ${packId}`, progress: 0,
        cancel: () => controller.abort(),
      }, async job => {
        const current = await community.request<CommunityPackDetail & CommunityMyPackState>(
          `/v1/community/me/packs/${encodeURIComponent(packId)}`, { signal: stop },
        ).catch((error: unknown) => {
          if (error instanceof CommunityRequestError && error.status === 404) return undefined;
          throw error;
        });
        let offset = 0;
        if ("packId" in input) {
          if (!current?.owned || current.status !== "active" || !Number.isSafeInteger(current.version) || current.version < 1) {
            return invalid("Update requires a published Pack owned by this account.");
          }
          if (input.baseVersion !== undefined && input.baseVersion !== current.version) {
            throw new HypitError("conflict", "pack-version-changed", `Expected v${input.baseVersion}, found v${current.version}.`);
          }
          offset = checkPatch(input, current);
        } else if (current) {
          throw new HypitError("conflict", "pack-exists", `${packId} already exists. Use hypit pack update for an owned Pack.`);
        }
        if (input.tags?.length) {
          const { tags } = await community.request<{ tags: CommunityTag[] }>("/v1/community/tags", { signal: stop });
          for (const id of input.tags) if (!tags.some(tag => tag.id === id)) invalid(`Unknown tag: ${id}. Run hypit pack tags to list available IDs.`);
        }
        const uploads = new Map<string, Archive>();
        const declare = (file: string, name = file) => {
          const entry = media.files.get(file)!;
          uploads.set(name, entry);
          return { filename: basename(name), bytes: entry.bytes, sha256: entry.sha256 };
        };
        const { poster, preview } = media.cover;
        const videos = media.videos.map(({ id, src }, index) => ({
          id, src: declare(src, `listing/video-${offset + index + 1}${extname(src)}`),
        }));
        const listing = {
          tags: input.tags,
          cover: !poster && !preview ? undefined : {
            poster: poster && declare(poster), preview: preview && declare(preview),
          },
          videos: input.videos && videos,
        };
        const created = await community.request<{
          submission: CommunitySubmission; upload?: Target; listingUploads?: Record<string, Target>;
        }>("/v1/community/submissions", {
          method: "POST", signal: stop,
          body: {
            packId, listing,
            ...(archive && { bytes: archive.bytes, sha256: archive.sha256 }),
            ...("packId" in input
              ? { baseVersion: current!.version, remove: input.remove, appendVideos: input.appendVideos && videos }
              : { access: input.access }),
          },
        });
        const targets = new Map(Object.entries(created.listingUploads ?? {}));
        if (archive) uploads.set("pack.zip", archive);
        if (created.upload) targets.set("pack.zip", created.upload);
        if (created.submission.packId !== packId || targets.size !== uploads.size || [...uploads.keys()].some(key => !targets.has(key))) {
          throw new Error("HypiHub returned unexpected upload targets.");
        }
        const total = [...uploads.values()].reduce((sum, file) => sum + file.bytes, 0);
        let sent = 0;
        for (const [key, { bytes, address }] of uploads) {
          const { url, method, headers } = targets.get(key)!;
          await uploadFile({ url, method, headers, address, bytes, signal: stop,
            onProgress: fraction => job.update({ progress: (sent + bytes * fraction) / total * 0.98 }),
          });
          sent += bytes;
        }
        const submission = await community.request<CommunitySubmission>(
          `/v1/community/submissions/${encodeURIComponent(created.submission.id)}/complete`, { method: "POST", signal: stop },
        );
        job.update({ progress: 1 });
        return { submission, problems: [], warnings: validation.warnings };
      });
    });
  }

  return {
    validate: input => temporaryFiles(async (directory): Promise<PackValidation> => {
      const { validation, media, covers } = await prepare(input, directory, input.signal ?? new AbortController().signal);
      const access = input.access ?? "free";
      const { contents } = validation;
      const archive = new Set(covers);
      if (access === "free" && contents) {
        for (const asset of contents.assets) archive.add(asset.path);
        if (contents.hasSkill) archive.add(packSkillFile);
      }
      return { ...validation, access, publicPreview: { archive: [...archive].sort(), listing: [...media.files.keys()] } };
    }),
    submit: send,
    update: send,
  };
}
