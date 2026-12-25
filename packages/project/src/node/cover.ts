import { randomUUID } from "node:crypto";
import { statSync, type BigIntStats } from "node:fs";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { inferAudiovisualMediaType } from "@hypit/media";

export const projectCoverMetaFormat = "hypit.project-cover" as const;
export const projectCoverMetaFile = "cover.json" as const;

const coverCandidateNames = ["cover.webp", "cover.jpg", "cover.jpeg", "cover.png"] as const;

export type ProjectCoverExtension = ".jpg" | ".png" | ".webp";
export type ProjectCoverSource = "nle" | "canvas" | "asset";

export type ProjectCoverMeta = {
  readonly format: typeof projectCoverMetaFormat;
  readonly version: 1;
  readonly file: string;
  readonly source: ProjectCoverSource;
  readonly signature: string;
  readonly deferred?: "nle";
  readonly updatedAt: string;
};

export type ProjectCoverFile = {
  readonly path: string;
  readonly file: string;
  readonly contentType: string;
  readonly size: number;
  readonly version: string;
  readonly etag: string;
};

export type WriteProjectCoverInput = {
  readonly bytes: Uint8Array;
  readonly extension: ProjectCoverExtension;
  readonly source: ProjectCoverSource;
  readonly signature: string;
  readonly deferred?: "nle";
};

export function projectCoverCacheDir(root: string): string {
  return join(root, ".hypit", "cache");
}

export function coverContentTypeForPath(filePath: string): string | undefined {
  const mediaType = inferAudiovisualMediaType(filePath);
  return mediaType === "image/webp" || mediaType === "image/jpeg" || mediaType === "image/png"
    ? mediaType
    : undefined;
}

function coverVersionFromStat(fileName: string, info: BigIntStats): string {
  const ext = extname(fileName).slice(1).toLowerCase();
  return `${ext}-${info.ino.toString(36)}-${info.mtimeNs.toString(36)}-${info.size.toString(36)}`;
}

/**
 * Lightweight synchronous probe for the external project list projection.
 * Checks only the canonical `.hypit/cache/cover.*` slot without opening a ProjectHost or reading bytes.
 */
export function statProjectCoverSync(root: string): string | undefined {
  const dir = projectCoverCacheDir(root);
  for (const name of coverCandidateNames) {
    const candidate = join(dir, name);
    try {
      const info = statSync(candidate, { bigint: true });
      if (info.isFile() && info.size > 0n) {
        return coverVersionFromStat(name, info);
      }
    } catch {
      // Missing or inaccessible candidate; continue checking other extensions.
    }
  }
  return undefined;
}

/** Read-only lookup for the canonical project cover file inside `<project>/.hypit/cache/`. */
export async function findProjectCoverFile(root: string): Promise<ProjectCoverFile | undefined> {
  const dir = projectCoverCacheDir(root);
  for (const name of coverCandidateNames) {
    const candidate = join(dir, name);
    const contentType = coverContentTypeForPath(candidate);
    if (contentType === undefined) continue;
    const info = await stat(candidate, { bigint: true }).catch(() => undefined);
    if (info !== undefined && info.isFile() && info.size > 0n) {
      const version = coverVersionFromStat(name, info);
      return {
        path: candidate,
        file: name,
        contentType,
        size: Number(info.size),
        version,
        etag: version,
      };
    }
  }
  return undefined;
}

/** Read auto-generated cover metadata; returns `undefined` if missing, invalid, or its backing image is gone. */
export async function readProjectCoverMeta(root: string): Promise<ProjectCoverMeta | undefined> {
  const dir = projectCoverCacheDir(root);
  const metaPath = join(dir, projectCoverMetaFile);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(metaPath, "utf8"));
  } catch {
    return undefined;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const candidate = raw as Partial<ProjectCoverMeta>;
  if (
    candidate.format !== projectCoverMetaFormat
    || candidate.version !== 1
    || typeof candidate.file !== "string"
    || !coverCandidateNames.includes(candidate.file as typeof coverCandidateNames[number])
    || (candidate.source !== "nle" && candidate.source !== "canvas" && candidate.source !== "asset")
    || typeof candidate.signature !== "string"
    || candidate.signature.length === 0
    || typeof candidate.updatedAt !== "string"
    || (candidate.deferred !== undefined && candidate.deferred !== "nle")
  ) {
    return undefined;
  }
  const imageStat = await stat(join(dir, candidate.file)).catch(() => undefined);
  if (imageStat === undefined || !imageStat.isFile() || imageStat.size <= 0) {
    return undefined;
  }
  return {
    format: projectCoverMetaFormat,
    version: 1,
    file: candidate.file,
    source: candidate.source,
    signature: candidate.signature,
    ...(candidate.deferred === undefined ? {} : { deferred: candidate.deferred }),
    updatedAt: candidate.updatedAt,
  };
}

async function writeFileAtomic(targetPath: string, data: Uint8Array | string): Promise<void> {
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    if (typeof data === "string") {
      await writeFile(tempPath, data, "utf8");
    } else {
      await writeFile(tempPath, data);
    }
    await rename(tempPath, targetPath);
  } finally {
    await unlink(tempPath).catch(() => undefined);
  }
}

/** Atomically write the canonical project cover image and its metadata sidecar, pruning stale extensions. */
export async function writeProjectCoverAtomic(
  root: string,
  input: WriteProjectCoverInput,
): Promise<ProjectCoverFile> {
  if (input.bytes.byteLength === 0) {
    throw new Error("Project cover image bytes must be non-empty.");
  }
  const dir = projectCoverCacheDir(root);
  await mkdir(dir, { recursive: true });
  const fileName = `cover${input.extension}`;
  const targetPath = join(dir, fileName);
  await writeFileAtomic(targetPath, input.bytes);
  for (const candidate of coverCandidateNames) {
    if (candidate !== fileName) {
      await unlink(join(dir, candidate)).catch(() => undefined);
    }
  }
  const meta: ProjectCoverMeta = {
    format: projectCoverMetaFormat,
    version: 1,
    file: fileName,
    source: input.source,
    signature: input.signature,
    ...(input.deferred === undefined ? {} : { deferred: input.deferred }),
    updatedAt: new Date().toISOString(),
  };
  await writeFileAtomic(join(dir, projectCoverMetaFile), `${JSON.stringify(meta, undefined, 2)}\n`);
  const written = await findProjectCoverFile(root);
  if (written === undefined) {
    throw new Error("Project cover file disappeared immediately after atomic write.");
  }
  return written;
}

/**
 * Remove an auto-generated cover (identified by the presence of `cover.json`).
 * Preserves template-bundled or manually placed `cover.*` files that have no `cover.json`.
 */
export async function clearAutoProjectCover(root: string): Promise<boolean> {
  const dir = projectCoverCacheDir(root);
  const metaPath = join(dir, projectCoverMetaFile);
  const metaStat = await stat(metaPath).catch(() => undefined);
  if (metaStat === undefined || !metaStat.isFile()) return false;
  let removed = false;
  for (const name of coverCandidateNames) {
    try {
      await unlink(join(dir, name));
      removed = true;
    } catch {
      // Ignore absent extensions.
    }
  }
  await unlink(metaPath).catch(() => undefined);
  return removed;
}
