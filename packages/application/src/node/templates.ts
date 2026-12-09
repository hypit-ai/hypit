import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { createProjectManifest } from "@hypit/project";
import {
  assertNodeProjectBoundaryNotNested,
  readNodeProjectManifest,
  writeNodeProjectManifest,
} from "@hypit/project/node";
import type { ApplicationHost } from "../host.js";
import { resolveGlobalLibraryText, type RegisteredApplicationProject } from "../types.js";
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
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch(urlString, { signal: AbortSignal.timeout(60_000) });
      if (!response.ok) {
        throw new Error(`Template archive download failed (${response.status} ${response.statusText}).`);
      }
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt === 0) await new Promise(resolveDelay => setTimeout(resolveDelay, 250));
    }
  }
  throw lastError;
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

export type PackProjectTemplateInput = {
  readonly projectRoot: string;
  readonly outputPath: string;
};

export type PackProjectTemplateResult = {
  readonly root: string;
  readonly output: string;
  readonly files: number;
  readonly bytes: number;
  readonly sha256: string;
};

const crc32Table = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    c = crc32Table[(c ^ buffer[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const templateExcludedTopDirs = new Set([".hypit", "exports", "node_modules", ".git"]);
const templateExcludedFiles = new Set([".DS_Store", "Thumbs.db"]);

async function collectTemplateFiles(root: string, currentDir: string, relPrefix: string, out: string[]): Promise<void> {
  const entries = (await readdir(currentDir, { withFileTypes: true }))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (templateExcludedFiles.has(entry.name)) continue;
    if (relPrefix.length === 0 && entry.isDirectory() && templateExcludedTopDirs.has(entry.name)) continue;
    if (entry.isSymbolicLink()) continue;
    const rel = relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
    const full = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await collectTemplateFiles(root, full, rel, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
}

/**
 * Deterministic pure-Node `.zip` packer for Hypit project templates.
 * Strips ephemeral directories (`.hypit/`, `exports/`, `node_modules/`, `.git/`)
 * while preserving all project documents, assets, local components, and extra files (e.g. `TEMPLATE.md`).
 */
export async function packProjectTemplateZip(
  input: PackProjectTemplateInput,
): Promise<PackProjectTemplateResult> {
  const canonicalRoot = await realpath(resolve(input.projectRoot));
  const manifestPath = join(canonicalRoot, "hypit.project.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Directory ${canonicalRoot} does not contain hypit.project.json.`);
  }
  await readNodeProjectManifest(canonicalRoot);

  const outputPath = resolve(input.outputPath);
  const relFiles: string[] = [];
  await collectTemplateFiles(canonicalRoot, canonicalRoot, "", relFiles);
  const outputRel = relative(canonicalRoot, outputPath).replaceAll("\\", "/");
  const filteredFiles = relFiles.filter(rel => rel !== outputRel);

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  // Deterministic DOS timestamp: 2026-01-01 00:00:00
  const dosTime = 0x0000;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

  for (const rel of filteredFiles) {
    const raw = await readFile(join(canonicalRoot, rel));
    const deflated = deflateRawSync(raw, { level: 6 });
    const useDeflate = deflated.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : raw;
    const checksum = crc32(raw);
    const nameBytes = Buffer.from(rel, "utf8");

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // Unix + version 2.0
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBytes, payload);
    centralParts.push(centralHeader, nameBytes);
    offset += localHeader.length + nameBytes.length + payload.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(filteredFiles.length, 8);
  eocd.writeUInt16LE(filteredFiles.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  const archive = Buffer.concat([...localParts, centralDirectory, eocd]);
  await mkdir(dirname(outputPath), { recursive: true });
  const tmpOutput = `${outputPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpOutput, archive);
    await rename(tmpOutput, outputPath);
  } catch (error) {
    await rm(tmpOutput, { force: true }).catch(() => undefined);
    throw error;
  }

  return {
    root: canonicalRoot,
    output: outputPath,
    files: filteredFiles.length,
    bytes: archive.length,
    sha256: sha256Hex(archive),
  };
}

export type MaterializeProjectTemplateInput = {
  readonly application: ApplicationHost;
  readonly library?: NodeGlobalLibrary;
  readonly templateId?: string;
  readonly archiveUrl?: string;
  readonly name?: string;
  readonly parentDir?: string;
  readonly root?: string;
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
    fallbackName ||= resolveGlobalLibraryText(entry.title);
    cacheKey = entry.id.replaceAll(/[^A-Za-z0-9._-]/gu, "_");
  }

  if (!archiveUrl) {
    throw new Error("Template materialization requires a templateId or archiveUrl.");
  }

  const projectName = fallbackName || "Untitled Project";
  const explicitRoot = input.root?.trim() ? resolve(input.root.trim()) : undefined;
  const parent = explicitRoot !== undefined
    ? dirname(explicitRoot)
    : resolve(input.parentDir?.trim() || input.application.settings().defaultProjectsDir);
  if (!parent) {
    throw new Error("Configure a default projects directory before materializing a template.");
  }
  await mkdir(parent, { recursive: true });

  // Download or read cached template archive (re-downloading if cached sha256 no longer matches)
  let zipBytes: Buffer | undefined;
  const cachedZipPath = cacheKey !== undefined && input.library !== undefined
    ? join(input.library.root, "templates", `${cacheKey}.zip`)
    : undefined;
  if (cachedZipPath !== undefined && existsSync(cachedZipPath)) {
    const candidate = await readFile(cachedZipPath);
    if (
      expectedSha256 === undefined
      || expectedSha256.length === 0
      || sha256Hex(candidate).toLowerCase() === expectedSha256.toLowerCase()
    ) {
      zipBytes = candidate;
    }
  }
  if (zipBytes === undefined) {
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

  // Allocate destination directory (or honor explicit non-existing --root)
  let targetDir: string;
  if (explicitRoot !== undefined) {
    if (existsSync(explicitRoot)) {
      throw new Error(`Target project directory already exists: ${explicitRoot}.`);
    }
    targetDir = explicitRoot;
  } else {
    const baseSlug = slugifyProjectFolder(projectName);
    targetDir = join(parent, baseSlug);
    for (let suffix = 2; existsSync(targetDir); suffix += 1) {
      targetDir = join(parent, `${baseSlug}-${suffix}`);
    }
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
