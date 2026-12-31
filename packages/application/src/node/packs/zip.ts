import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, type FileHandle } from "node:fs/promises";
import { dirname, extname, isAbsolute, normalize, relative, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32, createDeflateRaw, createInflateRaw } from "node:zlib";

const EOCD_SIGNATURE = 0x06054b50;
const CD_SIGNATURE = 0x02014b50;
const LFH_SIGNATURE = 0x04034b50;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const readChunkBytes = 1024 * 1024;

/** Largest archive and largest contents a Pack may have. */
export const packArchiveLimits = {
  archiveBytes: 500 * 1024 * 1024,
  bytes: 1024 * 1024 * 1024,
  files: 2_000,
} as const;

type ZipSource = {
  readonly size: number;
  read(position: number, length: number): Promise<Buffer>;
};

function fileSource(handle: FileHandle, size: number): ZipSource {
  return {
    size,
    async read(position, length) {
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      if (bytesRead !== length) throw new Error("Pack archive is truncated.");
      return buffer;
    },
  };
}

async function findEndOfCentralDirectory(zip: ZipSource): Promise<Buffer> {
  const length = Math.min(zip.size, 65_557);
  const tail = await zip.read(zip.size - length, length);
  for (let offset = tail.length - 22; offset >= 0; offset -= 1) {
    if (tail.readUInt32LE(offset) === EOCD_SIGNATURE && offset + 22 + tail.readUInt16LE(offset + 20) === tail.length) {
      return tail.subarray(offset);
    }
  }
  throw new Error("Pack archive is not a valid ZIP file (missing End of Central Directory).");
}

/** A name in the archive as a path below the destination, or an error when it would lead anywhere else. */
function entryPath(target: string, rawName: string): { readonly path: string; readonly directory: boolean } | undefined {
  const name = rawName.replaceAll("\\", "/").replace(/^(?:\.\/+)+/u, "");
  const directory = name.endsWith("/");
  const trimmed = directory ? name.replace(/\/+$/u, "") : name;
  if (trimmed === "" || trimmed === ".") return undefined;
  const path = normalize(trimmed);
  const local = relative(target, resolve(target, path));
  if (/[\u0000-\u001f]/u.test(trimmed) || isAbsolute(path) || trimmed.split("/").includes("..")
    || local === "" || local.startsWith("..") || isAbsolute(local)) {
    throw new Error(`Pack archive entry escapes destination: ${JSON.stringify(rawName)}.`);
  }
  return { path, directory };
}

/**
 * Extracts a ZIP file into a new directory. Symbolic links, paths that lead out of the directory and damaged entries
 * are refused, and so is an archive that unpacks to more than the limits allow. The sizes an archive declares are
 * checked before anything is written, and an entry stops as soon as it turns out to be larger than declared.
 */
export async function extractZipSafely(
  archive: Buffer | string,
  targetDir: string,
  limits: { readonly bytes: number; readonly files: number } = packArchiveLimits,
): Promise<void> {
  const handle = typeof archive === "string" ? await open(archive, "r") : undefined;
  try {
    const zip: ZipSource = typeof archive === "string"
      ? fileSource(handle!, (await handle!.stat()).size)
      : { size: archive.length, read: async (position, length) => archive.subarray(position, position + length) };
    await extractEntries(zip, resolve(targetDir), limits);
  } finally {
    await handle?.close();
  }
}

async function extractEntries(
  zip: ZipSource,
  target: string,
  limits: { readonly bytes: number; readonly files: number },
): Promise<void> {
  if (zip.size < 22) throw new Error("Pack archive is truncated or empty.");
  await mkdir(target, { recursive: true });
  const end = await findEndOfCentralDirectory(zip);
  const entryCount = end.readUInt16LE(10);
  const directorySize = end.readUInt32LE(12);
  const directoryOffset = end.readUInt32LE(16);
  if (directoryOffset + directorySize + 22 > zip.size) throw new Error("Pack archive Central Directory exceeds archive bounds.");
  if (entryCount > limits.files) throw new Error(`Pack archive has ${entryCount} files, at most ${limits.files} are allowed.`);
  const directory = await zip.read(directoryOffset, directorySize);

  const entries: {
    readonly name: string; readonly path: string; readonly method: number; readonly crc: number;
    readonly compressed: number; readonly size: number; readonly header: number;
  }[] = [];
  const seen = new Map<string, string>();
  let total = 0;
  let cursor = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > directory.length || directory.readUInt32LE(cursor) !== CD_SIGNATURE) {
      throw new Error("Pack archive contains corrupt Central Directory header.");
    }
    const nameLength = directory.readUInt16LE(cursor + 28);
    const name = directory.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
    const mode = (directory.readUInt32LE(cursor + 38) >>> 16) & S_IFMT;
    if (directory.readUInt16LE(cursor + 4) >>> 8 === 3 && mode === S_IFLNK) {
      throw new Error(`Pack archive contains disallowed symlink entry "${name}".`);
    }
    if ((directory.readUInt16LE(cursor + 8) & 1) !== 0) throw new Error(`Pack archive entry "${name}" is encrypted.`);
    const located = entryPath(target, name);
    const entry = {
      name,
      method: directory.readUInt16LE(cursor + 10),
      crc: directory.readUInt32LE(cursor + 16),
      compressed: directory.readUInt32LE(cursor + 20),
      size: directory.readUInt32LE(cursor + 24),
      header: directory.readUInt32LE(cursor + 42),
    };
    cursor += 46 + nameLength + directory.readUInt16LE(cursor + 30) + directory.readUInt16LE(cursor + 32);
    if (located === undefined) continue;
    if (located.directory) {
      await mkdir(resolve(target, located.path), { recursive: true });
      continue;
    }
    if (entry.method !== 0 && entry.method !== 8) {
      throw new Error(`Pack archive uses unsupported ZIP compression method ${entry.method} for "${name}".`);
    }
    // Reject collisions before the filesystem can merge names or expose its temporary path.
    const key = located.path.normalize("NFC").toLowerCase();
    const previous = seen.get(key);
    if (previous === name) throw new Error(`Pack archive repeats "${name}".`);
    if (previous !== undefined) throw new Error(`Pack archive names "${previous}" and "${name}" conflict. Rename one of them.`);
    seen.set(key, name);
    total += entry.size;
    if (total > limits.bytes) {
      throw new Error(`Pack archive unpacks to more than ${Math.floor(limits.bytes / (1024 * 1024))} MB.`);
    }
    entries.push({ ...entry, path: located.path });
  }

  for (const entry of entries) {
    const header = entry.header + 30 <= zip.size ? await zip.read(entry.header, 30) : undefined;
    if (header === undefined || header.readUInt32LE(0) !== LFH_SIGNATURE) {
      throw new Error(`Pack archive contains invalid local header for "${entry.name}".`);
    }
    const start = entry.header + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
    if (start + entry.compressed > zip.size) throw new Error(`Pack archive data is truncated for "${entry.name}".`);
    const stored = Readable.from((async function* () {
      for (let at = 0; at < entry.compressed; at += readChunkBytes) {
        yield await zip.read(start + at, Math.min(readChunkBytes, entry.compressed - at));
      }
    })(), { objectMode: false });
    let size = 0;
    let crc = 0;
    const check = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        crc = crc32(chunk, crc);
        done(size > entry.size ? new Error(`Pack archive entry "${entry.name}" is larger than it declares.`) : null, chunk);
      },
    });
    const destination = resolve(target, entry.path);
    await mkdir(dirname(destination), { recursive: true });
    const output = createWriteStream(destination, { flags: "wx" });
    if (entry.method === 8) await pipeline(stored, createInflateRaw(), check, output);
    else await pipeline(stored, check, output);
    if (size !== entry.size) throw new Error(`Pack archive size mismatch for "${entry.name}": expected ${entry.size}, got ${size}.`);
    if (crc !== entry.crc) throw new Error(`Pack archive CRC-32 mismatch for "${entry.name}".`);
  }
}

/** Formats that are compressed already. Deflating them again costs time and saves nothing. */
const storedExtensions = new Set([
  ".aac", ".avif", ".flac", ".gif", ".jpeg", ".jpg", ".m4a", ".m4v", ".mkv", ".mov", ".mp3", ".mp4", ".ogg", ".opus",
  ".png", ".webm", ".webp", ".woff", ".woff2",
]);

// 1980-01-01 00:00, so the same files always give the same archive.
const fixedTime = 0x0000;
const fixedDate = 0x0021;
const utf8Names = 0x0800;

export type PackArchiveEntry = {
  /** Path in the archive. */
  readonly path: string;
  /** File to read. */
  readonly address: string;
};

/** Writes a ZIP file that depends only on the paths and contents of its entries. */
export async function writePackArchive(
  target: string,
  entries: readonly PackArchiveEntry[],
  options: { readonly signal?: AbortSignal; readonly onProgress?: (fraction: number) => void } = {},
): Promise<{ readonly sha256: string; readonly bytes: number }> {
  if (entries.length === 0) throw new Error("A Pack archive needs at least one file.");
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const handle = await open(target, "wx");
  let position = 0;
  const append = async (bytes: Uint8Array) => {
    for (let offset = 0; offset < bytes.length;) {
      const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, position);
      offset += bytesWritten;
      position += bytesWritten;
    }
  };
  try {
    const central: Buffer[] = [];
    for (const [index, entry] of sorted.entries()) {
      const name = Buffer.from(entry.path, "utf8");
      const headerAt = position;
      const dataAt = headerAt + 30 + name.length;
      let size = 0;
      let crc = 0;
      const copy = async (deflate: boolean) => {
        position = dataAt;
        size = 0;
        crc = 0;
        const count = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            size += chunk.length;
            crc = crc32(chunk, crc);
            done(null, chunk);
          },
        });
        const save = async (source: AsyncIterable<Buffer>) => { for await (const chunk of source) await append(chunk); };
        const signal = options.signal === undefined ? {} : { signal: options.signal };
        if (deflate) await pipeline(createReadStream(entry.address), count, createDeflateRaw({ level: 6 }), save, signal);
        else await pipeline(createReadStream(entry.address), count, save, signal);
      };
      let method = storedExtensions.has(extname(entry.path).toLowerCase()) ? 0 : 8;
      await copy(method === 8);
      if (method === 8 && position - dataAt >= size) {
        method = 0;
        await copy(false);
      }
      const compressed = position - dataAt;
      const next = position;
      const facts = Buffer.alloc(26);
      facts.writeUInt16LE(20, 0);
      facts.writeUInt16LE(utf8Names, 2);
      facts.writeUInt16LE(method, 4);
      facts.writeUInt16LE(fixedTime, 6);
      facts.writeUInt16LE(fixedDate, 8);
      facts.writeUInt32LE(crc, 10);
      facts.writeUInt32LE(compressed, 14);
      facts.writeUInt32LE(size, 18);
      facts.writeUInt16LE(name.length, 22);

      const local = Buffer.alloc(4);
      local.writeUInt32LE(LFH_SIGNATURE, 0);
      position = headerAt;
      await append(Buffer.concat([local, facts, name]));
      position = next;

      const start = Buffer.alloc(6);
      start.writeUInt32LE(CD_SIGNATURE, 0);
      start.writeUInt16LE((3 << 8) | 20, 4);
      const rest = Buffer.alloc(14);
      rest.writeUInt32LE((0o100644 << 16) >>> 0, 6);
      rest.writeUInt32LE(headerAt, 10);
      central.push(start, facts, rest, name);
      options.onProgress?.((index + 1) / sorted.length);
    }
    const directoryAt = position;
    const directory = Buffer.concat(central);
    await append(directory);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(EOCD_SIGNATURE, 0);
    end.writeUInt16LE(sorted.length, 8);
    end.writeUInt16LE(sorted.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(directoryAt, 16);
    await append(end);
    // An entry that did not get smaller was written twice, so the file may still have a longer tail.
    await handle.truncate(position);
  } finally {
    await handle.close();
  }
  return { sha256: await sha256File(target), bytes: position };
}

export async function sha256File(address: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(address)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}
