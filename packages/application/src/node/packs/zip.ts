import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, normalize, relative, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";

const EOCD_SIGNATURE = 0x06054b50;
const CD_SIGNATURE = 0x02014b50;
const LFH_SIGNATURE = 0x04034b50;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = crcTable[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function findEndOfCentralDirectory(zip: Buffer): number {
  const minOffset = Math.max(0, zip.length - 65557);
  for (let offset = zip.length - 22; offset >= minOffset; offset -= 1) {
    if (zip.readUInt32LE(offset) === EOCD_SIGNATURE) {
      const commentLen = zip.readUInt16LE(offset + 20);
      if (offset + 22 + commentLen === zip.length) return offset;
    }
  }
  throw new Error("Pack archive is not a valid ZIP file (missing End of Central Directory).");
}

/**
 * Pure-Node safe ZIP extractor (zero external dependencies).
 * Reads the Central Directory, verifies CRC-32, rejects symlinks and path traversal (zip-slip).
 */
export async function extractZipSafely(zipBytes: Buffer, targetDir: string): Promise<void> {
  if (zipBytes.length < 22) {
    throw new Error("Pack archive is truncated or empty.");
  }
  const resolvedTarget = resolve(targetDir);
  await mkdir(resolvedTarget, { recursive: true });

  const eocdOffset = findEndOfCentralDirectory(zipBytes);
  const entryCount = zipBytes.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBytes.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBytes.readUInt32LE(eocdOffset + 16);

  if (cdOffset + cdSize > eocdOffset) {
    throw new Error("Pack archive Central Directory exceeds archive bounds.");
  }

  let cursor = cdOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new Error("Pack archive Central Directory entry is truncated.");
    }
    if (zipBytes.readUInt32LE(cursor) !== CD_SIGNATURE) {
      throw new Error("Pack archive contains corrupt Central Directory header.");
    }

    const creatorSystem = zipBytes.readUInt16LE(cursor + 4) >>> 8;
    const method = zipBytes.readUInt16LE(cursor + 10);
    const expectedCrc = zipBytes.readUInt32LE(cursor + 16);
    const compressedSize = zipBytes.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBytes.readUInt32LE(cursor + 24);
    const nameLen = zipBytes.readUInt16LE(cursor + 28);
    const extraLen = zipBytes.readUInt16LE(cursor + 30);
    const commentLen = zipBytes.readUInt16LE(cursor + 32);
    const externalAttr = zipBytes.readUInt32LE(cursor + 38);
    const localHeaderOffset = zipBytes.readUInt32LE(cursor + 42);

    const rawName = zipBytes.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    if (creatorSystem === 3) {
      const unixMode = (externalAttr >>> 16) & S_IFMT;
      if (unixMode === S_IFLNK) {
        throw new Error(`Pack archive contains disallowed symlink entry "${rawName}".`);
      }
    }

    const cleanedName = rawName.replaceAll("\\", "/").replace(/^\.\/+/u, "");
    if (cleanedName.length === 0 || cleanedName === "." || cleanedName === "/") continue;

    const isDirectory = cleanedName.endsWith("/");
    const trimmedName = isDirectory ? cleanedName.slice(0, -1) : cleanedName;
    if (trimmedName.length === 0) continue;

    const normalized = normalize(trimmedName);
    if (
      isAbsolute(normalized)
      || normalized === ".."
      || normalized.startsWith("../")
      || normalized.includes("/../")
      || trimmedName.split("/").some(seg => seg === "..")
    ) {
      throw new Error(`Pack archive entry escapes destination: "${rawName}".`);
    }

    const destination = resolve(resolvedTarget, normalized);
    const rel = relative(resolvedTarget, destination);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`Pack archive entry escapes destination: "${rawName}".`);
    }

    if (isDirectory) {
      await mkdir(destination, { recursive: true });
      continue;
    }

    if (localHeaderOffset + 30 > zipBytes.length || zipBytes.readUInt32LE(localHeaderOffset) !== LFH_SIGNATURE) {
      throw new Error(`Pack archive contains invalid local header for "${rawName}".`);
    }
    const localNameLen = zipBytes.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBytes.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBytes.length) {
      throw new Error(`Pack archive data is truncated for "${rawName}".`);
    }

    const compressed = zipBytes.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      data = compressed;
    } else if (method === 8) {
      data = inflateRawSync(compressed);
    } else {
      throw new Error(`Pack archive uses unsupported ZIP compression method ${method} for "${rawName}".`);
    }

    if (data.length !== uncompressedSize) {
      throw new Error(`Pack archive size mismatch for "${rawName}": expected ${uncompressedSize}, got ${data.length}.`);
    }
    const actualCrc = crc32(data);
    if (actualCrc !== expectedCrc) {
      throw new Error(`Pack archive CRC-32 mismatch for "${rawName}".`);
    }

    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, data, { flag: "wx" });
  }
}
