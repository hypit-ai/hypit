import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";
import { createProjectManifest } from "@hypit/project";
import {
  assertNodeProjectBoundaryNotNested,
  readNodeProjectManifest,
  writeNodeProjectManifest,
} from "@hypit/project/node";
import type { ApplicationHost } from "../host.js";
import type { RegisteredApplicationProject } from "../types.js";
import type { NodeGlobalLibrary } from "./library.js";

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function fetchArchiveBytes(urlString: string): Promise<Buffer> {
  if (urlString.startsWith("file://")) return await readFile(fileURLToPath(urlString));
  if (isAbsolute(urlString)) return await readFile(urlString);
  if (!urlString.startsWith("http://") && !urlString.startsWith("https://")) {
    throw new Error(`Unsupported template archive URL: ${urlString}`);
  }
  const response = await fetch(urlString, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) {
    throw new Error(`Template archive download failed (${response.status} ${response.statusText}).`);
  }
  return Buffer.from(await response.arrayBuffer());
}

type ZipEntry = {
  readonly name: string;
  readonly method: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
  readonly isDirectory: boolean;
  readonly isSymlink: boolean;
};

function parseZipEntries(buffer: Buffer): readonly ZipEntry[] {
  // Locate End of Central Directory record (signature 0x06054b50)
  const minOffset = Math.max(0, buffer.length - 65_557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minOffset; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("Template archive is not a valid ZIP file.");

  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > buffer.length) throw new Error("Template ZIP central directory is truncated.");

  const entries: ZipEntry[] = [];
  let cursor = cdOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("Template ZIP central directory header is invalid.");
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const externalAttrs = buffer.readUInt32LE(cursor + 38);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    const unixMode = (externalAttrs >>> 16) & 0o170000;
    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      isDirectory: name.endsWith("/") || unixMode === 0o040000,
      isSymlink: unixMode === 0o120000,
    });
  }
  return entries;
}

/**
 * Pure-Node safe `.zip` extractor supporting Store (0) and Deflate (8),
 * with strict zip-slip and symlink defense and automatic single-root unwrapping.
 */
export async function extractZipSafely(zipBytes: Buffer, targetDir: string): Promise<void> {
  const entries = parseZipEntries(zipBytes);
  const resolvedTarget = resolve(targetDir);
  await mkdir(resolvedTarget, { recursive: true });

  // Detect optional single top-level wrapper folder (ignoring __MACOSX metadata)
  const realPaths = entries
    .map(entry => entry.name.replace(/^\.\/+/u, ""))
    .filter(name => name.length > 0 && !name.startsWith("__MACOSX/"));
  const topSegments = new Set(realPaths.map(name => name.split("/")[0]!));
  const singleWrapper = topSegments.size === 1 && realPaths.every(name => name.includes("/"))
    ? `${[...topSegments][0]!}/`
    : undefined;

  for (const entry of entries) {
    let clean = entry.name.replace(/^\.\/+/u, "");
    if (clean.length === 0 || clean.startsWith("__MACOSX/")) continue;
    if (singleWrapper !== undefined && clean.startsWith(singleWrapper)) {
      clean = clean.slice(singleWrapper.length);
    }
    if (clean.length === 0 || clean === ".") continue;
    if (entry.isSymlink) {
      throw new Error(`Template ZIP contains disallowed symlink ${entry.name}.`);
    }
    const normalized = normalize(clean);
    if (isAbsolute(normalized) || normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
      throw new Error(`Template ZIP entry escapes destination: ${entry.name}.`);
    }
    const destination = resolve(resolvedTarget, normalized);
    const rel = relative(resolvedTarget, destination);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) continue;

    if (entry.isDirectory) {
      await mkdir(destination, { recursive: true });
      continue;
    }

    const offset = entry.localHeaderOffset;
    if (offset + 30 > zipBytes.length || zipBytes.readUInt32LE(offset) !== 0x04034b50) {
      throw new Error(`Template ZIP local header is invalid for ${entry.name}.`);
    }
    const localNameLen = zipBytes.readUInt16LE(offset + 26);
    const localExtraLen = zipBytes.readUInt16LE(offset + 28);
    const dataStart = offset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > zipBytes.length) {
      throw new Error(`Template ZIP entry ${entry.name} is truncated.`);
    }
    const rawData = zipBytes.subarray(dataStart, dataEnd);
    let content: Buffer;
    if (entry.method === 0) {
      content = rawData;
    } else if (entry.method === 8) {
      content = inflateRawSync(rawData);
    } else {
      throw new Error(`Template ZIP uses unsupported compression method ${entry.method} for ${entry.name}.`);
    }
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, content);
  }
}

function slugifyProjectFolder(name: string): string {
  const stem = name
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "")
    .slice(0, 48);
  return stem.length > 0 ? stem : "hypit-project";
}

export type MaterializeProjectTemplateInput = {
  readonly application: ApplicationHost;
  readonly library?: NodeGlobalLibrary;
  readonly templateId?: string;
  readonly archiveUrl?: string;
  readonly name?: string;
  readonly parentDir?: string;
  readonly sha256?: string;
};

export type MaterializeProjectTemplateResult = {
  readonly project: RegisteredApplicationProject;
  readonly ensuredPackages: readonly string[];
};

export async function materializeProjectTemplate(
  input: MaterializeProjectTemplateInput,
): Promise<MaterializeProjectTemplateResult> {
  let archiveUrl = input.archiveUrl?.trim();
  let expectedSha256 = input.sha256?.trim();
  let fallbackName = input.name?.trim();
  let cacheKey: string | undefined;

  if (input.templateId !== undefined && input.templateId.trim().length > 0) {
    if (input.library === undefined) {
      throw new Error("Global Library is unavailable for template resolution.");
    }
    const entry = await input.library.findTemplate(input.templateId.trim());
    if (entry === undefined) {
      throw new Error(`Official template ${input.templateId} was not found in the Global Library.`);
    }
    archiveUrl = entry.archiveUrl;
    expectedSha256 = entry.sha256;
    fallbackName ||= entry.title;
    cacheKey = entry.id.replaceAll(/[^A-Za-z0-9._-]/gu, "_");
  }

  if (!archiveUrl) {
    throw new Error("Template materialization requires a templateId or archiveUrl.");
  }

  const projectName = fallbackName || "Untitled Project";
  const parent = resolve(input.parentDir?.trim() || input.application.settings().defaultProjectsDir);
  if (!parent) {
    throw new Error("Configure a default projects directory before materializing a template.");
  }
  await mkdir(parent, { recursive: true });

  // Download or read cached template archive
  let zipBytes: Buffer;
  const cachedZipPath = cacheKey !== undefined && input.library !== undefined
    ? join(input.library.root, "templates", `${cacheKey}.zip`)
    : undefined;
  if (cachedZipPath !== undefined && existsSync(cachedZipPath)) {
    zipBytes = await readFile(cachedZipPath);
  } else {
    zipBytes = await fetchArchiveBytes(archiveUrl);
    if (expectedSha256 !== undefined && expectedSha256.length > 0) {
      const actual = sha256Hex(zipBytes);
      if (actual.toLowerCase() !== expectedSha256.toLowerCase()) {
        throw new Error(`Template archive integrity mismatch: expected ${expectedSha256}, got ${actual}.`);
      }
    }
    if (cachedZipPath !== undefined) {
      await mkdir(dirname(cachedZipPath), { recursive: true });
      await writeFile(cachedZipPath, zipBytes).catch(() => undefined);
    }
  }

  // Allocate non-colliding destination directory
  const baseSlug = slugifyProjectFolder(projectName);
  let targetDir = join(parent, baseSlug);
  for (let suffix = 2; existsSync(targetDir); suffix += 1) {
    targetDir = join(parent, `${baseSlug}-${suffix}`);
  }
  await assertNodeProjectBoundaryNotNested(targetDir);

  const stagingDir = join(parent, `.hypit-template-${randomUUID()}`);
  try {
    await extractZipSafely(zipBytes, stagingDir);
    // Verify extraction produced at least one file
    const extracted = await readdir(stagingDir);
    if (extracted.length === 0) {
      throw new Error("Template archive extracted zero files.");
    }
    await rename(stagingDir, targetDir);
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  const canonicalRoot = await realpath(targetDir);

  // Read existing hypit.project.json (failing loudly if corrupt) or initialize when absent
  const manifestPath = join(canonicalRoot, "hypit.project.json");
  const existingManifest = existsSync(manifestPath)
    ? await readNodeProjectManifest(canonicalRoot)
    : undefined;
  const manifest = createProjectManifest({
    name: projectName,
    ...(existingManifest?.standardLibrary === undefined ? { standardLibrary: "default" as const } : { standardLibrary: existingManifest.standardLibrary }),
    packages: existingManifest?.packages ?? [],
  });
  await writeNodeProjectManifest(canonicalRoot, manifest);

  // Demand-page any pinned official packages referenced by the template snapshot
  const ensuredPackages: string[] = [];
  if (input.library !== undefined) {
    for (const selection of manifest.packages) {
      const nmExists = existsSync(join(canonicalRoot, "node_modules", selection.name));
      if (nmExists) continue;
      const result = await input.library.ensureComponentPackage({
        package: selection.name,
        ...(selection.version === undefined ? {} : { version: selection.version }),
      });
      if (!result.bundled) ensuredPackages.push(`${result.package}@${result.version}`);
    }
  }

  const registered = await input.application.registerProject(canonicalRoot);
  return { project: registered, ensuredPackages };
}
