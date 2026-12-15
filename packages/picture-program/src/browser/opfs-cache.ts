/**
 * DOM-free Origin Private File System (OPFS) cache helper shared by Dedicated Web Workers
 * and Studio main-thread hosts (`hypit-opfs://<key>`).
 *
 * Stores content-addressed closed-GOP MP4 segments locally
 * in the executing browser with bounded LRU quota eviction, enabling 0ms local preview hits
 * and zero-video-upload remote pre-rendering.
 */

export const OPFS_URL_PREFIX = "hypit-opfs://" as const;

const OPFS_CACHE_DIR = "hypit-render-cache";
const DEFAULT_MAX_OPFS_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB

type OpfsWritableLike = {
  write(data: Uint8Array<ArrayBuffer> | ArrayBuffer): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
};

type OpfsSyncAccessLike = {
  truncate(size: number): void;
  write(buffer: Uint8Array<ArrayBuffer> | ArrayBuffer, options?: { readonly at?: number }): number;
  flush(): void;
  close(): void;
};

type OpfsFileHandleLike = {
  readonly kind: "file";
  readonly name: string;
  getFile(): Promise<File>;
  createWritable?(): Promise<OpfsWritableLike>;
  createSyncAccessHandle?(): Promise<OpfsSyncAccessLike>;
};

type OpfsDirectoryHandleLike = {
  readonly kind: "directory";
  readonly name: string;
  getDirectoryHandle(name: string, options?: { readonly create?: boolean }): Promise<OpfsDirectoryHandleLike>;
  getFileHandle(name: string, options?: { readonly create?: boolean }): Promise<OpfsFileHandleLike>;
  removeEntry(name: string, options?: { readonly recursive?: boolean }): Promise<void>;
  entries?(): AsyncIterableIterator<[string, OpfsFileHandleLike | OpfsDirectoryHandleLike]>;
  values?(): AsyncIterableIterator<OpfsFileHandleLike | OpfsDirectoryHandleLike>;
};

type StorageManagerWithOpfs = {
  getDirectory?: () => Promise<OpfsDirectoryHandleLike>;
};

function sanitizeOpfsKey(rawKey: string): string {
  const cleaned = rawKey.replace(/[^a-zA-Z0-9._-]+/gu, "_").replace(/^\.+/, "").slice(0, 180);
  if (cleaned.length === 0) throw new Error("OPFS cache key must be non-empty.");
  return cleaned;
}

const OPFS_META_SUFFIX = ".meta.json";

function keyToFileName(key: string): string {
  const safe = sanitizeOpfsKey(key);
  return safe.endsWith(".mp4") ? safe : `${safe}.mp4`;
}

function fileNameToKey(fileName: string): string {
  return fileName.endsWith(".mp4") ? fileName.slice(0, -4) : fileName;
}

function keyToMetaFileName(key: string): string {
  return `${fileNameToKey(keyToFileName(key))}${OPFS_META_SUFFIX}`;
}

function metaFileNameToKey(fileName: string): string {
  return fileName.endsWith(OPFS_META_SUFFIX)
    ? fileName.slice(0, -OPFS_META_SUFFIX.length)
    : fileName;
}

async function writeHandleBytes(handle: OpfsFileHandleLike, data: Uint8Array): Promise<void> {
  const payload = data.buffer instanceof ArrayBuffer
    ? (data as Uint8Array<ArrayBuffer>)
    : new Uint8Array(data);
  if (typeof handle.createWritable === "function") {
    const writable = await handle.createWritable();
    try {
      await writable.write(payload);
      await writable.close();
    } catch (error) {
      await writable.abort?.().catch(() => undefined);
      throw error;
    }
  } else if (typeof handle.createSyncAccessHandle === "function") {
    const access = await handle.createSyncAccessHandle();
    try {
      access.truncate(0);
      access.write(payload, { at: 0 });
      access.flush();
    } finally {
      access.close();
    }
  } else {
    throw new Error("OPFS file handle supports neither createWritable nor createSyncAccessHandle.");
  }
}

export function isOpfsUrl(url: string): boolean {
  return url.startsWith(OPFS_URL_PREFIX);
}

export function toOpfsUrl(key: string): string {
  return `${OPFS_URL_PREFIX}${sanitizeOpfsKey(key)}`;
}

export function parseOpfsKey(url: string): string {
  if (!isOpfsUrl(url)) {
    throw new Error(`Expected ${OPFS_URL_PREFIX} URL, got ${url}`);
  }
  return sanitizeOpfsKey(url.slice(OPFS_URL_PREFIX.length));
}

type GlobalWithStorage = {
  readonly navigator?: {
    readonly storage?: StorageManagerWithOpfs;
  };
};

export function isOpfsAvailable(): boolean {
  const nav = (globalThis as GlobalWithStorage).navigator;
  return typeof nav?.storage?.getDirectory === "function";
}

async function openCacheDir(create: boolean): Promise<OpfsDirectoryHandleLike | null> {
  const nav = (globalThis as GlobalWithStorage).navigator;
  if (typeof nav?.storage?.getDirectory !== "function") return null;
  try {
    const root = await nav.storage.getDirectory();
    return await root.getDirectoryHandle(OPFS_CACHE_DIR, { create });
  } catch {
    return null;
  }
}

export async function statOpfsFile(key: string): Promise<{ readonly exists: boolean; readonly size: number }> {
  const dir = await openCacheDir(false);
  if (dir === null) return { exists: false, size: 0 };
  try {
    const handle = await dir.getFileHandle(keyToFileName(key), { create: false });
    const file = await handle.getFile();
    if (file.size <= 0) return { exists: false, size: 0 };
    return { exists: true, size: file.size };
  } catch {
    return { exists: false, size: 0 };
  }
}

export async function readOpfsFileBytes(key: string): Promise<Uint8Array | null> {
  const dir = await openCacheDir(false);
  if (dir === null) return null;
  try {
    const handle = await dir.getFileHandle(keyToFileName(key), { create: false });
    const file = await handle.getFile();
    if (file.size <= 0) return null;
    return new Uint8Array(await file.arrayBuffer());
  } catch {
    return null;
  }
}

export async function readOpfsFileRange(
  key: string,
  start: number,
  endExclusive: number,
): Promise<{ readonly bytes: Uint8Array; readonly totalSize: number } | null> {
  const dir = await openCacheDir(false);
  if (dir === null) return null;
  try {
    const handle = await dir.getFileHandle(keyToFileName(key), { create: false });
    const file = await handle.getFile();
    const totalSize = file.size;
    if (totalSize <= 0) return null;
    const clampedStart = Math.max(0, Math.min(totalSize, Math.floor(start)));
    const clampedEnd = Math.max(clampedStart, Math.min(totalSize, Math.floor(endExclusive)));
    const slice = file.slice(clampedStart, clampedEnd);
    return {
      bytes: new Uint8Array(await slice.arrayBuffer()),
      totalSize,
    };
  } catch {
    return null;
  }
}

let evictionInFlight: Promise<void> | undefined;

async function enforceOpfsQuota(dir: OpfsDirectoryHandleLike, maxBytes: number): Promise<void> {
  if (evictionInFlight !== undefined) return await evictionInFlight;
  evictionInFlight = (async () => {
    try {
      const iter = typeof dir.values === "function"
        ? dir.values()
        : typeof dir.entries === "function"
          ? (async function* () {
              for await (const [, h] of dir.entries!()) yield h;
            })()
          : undefined;
      if (iter === undefined) return;
      const mp4Files: { readonly name: string; readonly key: string; readonly size: number; readonly lastModified: number }[] = [];
      const metaFiles = new Map<string, string>();
      let total = 0;
      for await (const entry of iter) {
        if (entry.kind !== "file") continue;
        if (entry.name.endsWith(OPFS_META_SUFFIX)) {
          metaFiles.set(metaFileNameToKey(entry.name), entry.name);
          continue;
        }
        try {
          const f = await entry.getFile();
          const key = fileNameToKey(entry.name);
          mp4Files.push({ name: entry.name, key, size: f.size, lastModified: f.lastModified });
          total += f.size;
        } catch {
          // Ignore concurrently removed entries.
        }
      }
      const liveKeys = new Set(mp4Files.map(file => file.key));
      for (const [key, metaName] of metaFiles) {
        if (!liveKeys.has(key)) {
          await dir.removeEntry(metaName).catch(() => undefined);
        }
      }
      if (total <= maxBytes) return;
      const target = Math.floor(maxBytes * 0.8);
      mp4Files.sort((a, b) => a.lastModified - b.lastModified);
      for (const file of mp4Files) {
        if (total <= target) break;
        await dir.removeEntry(file.name).catch(() => undefined);
        const pairedMeta = metaFiles.get(file.key);
        if (pairedMeta !== undefined) {
          await dir.removeEntry(pairedMeta).catch(() => undefined);
        }
        total -= file.size;
      }
    } finally {
      evictionInFlight = undefined;
    }
  })();
  return await evictionInFlight;
}

export async function writeOpfsFile(
  key: string,
  data: Uint8Array,
  maxQuotaBytes = DEFAULT_MAX_OPFS_BYTES,
): Promise<number> {
  const dir = await openCacheDir(true);
  if (dir === null) {
    throw new Error("Origin Private File System (OPFS) is unavailable in this browser context.");
  }
  const fileName = keyToFileName(key);
  const handle = await dir.getFileHandle(fileName, { create: true });
  await writeHandleBytes(handle, data);
  void enforceOpfsQuota(dir, maxQuotaBytes);
  return data.byteLength;
}

export async function writeOpfsMeta(key: string, meta: unknown): Promise<void> {
  const dir = await openCacheDir(true);
  if (dir === null) return;
  const handle = await dir.getFileHandle(keyToMetaFileName(key), { create: true });
  const encoded = new TextEncoder().encode(JSON.stringify(meta));
  await writeHandleBytes(handle, encoded);
}

export async function deleteOpfsFile(key: string): Promise<void> {
  const dir = await openCacheDir(false);
  if (dir === null) return;
  await Promise.all([
    dir.removeEntry(keyToFileName(key)).catch(() => undefined),
    dir.removeEntry(keyToMetaFileName(key)).catch(() => undefined),
  ]);
}

export async function clearOpfsScope(scopePrefix: string): Promise<void> {
  const dir = await openCacheDir(false);
  if (dir === null) return;
  const safePrefix = `${sanitizeOpfsKey(scopePrefix)}__`;
  const iter = typeof dir.values === "function"
    ? dir.values()
    : typeof dir.entries === "function"
      ? (async function* () {
          for await (const [, h] of dir.entries!()) yield h;
        })()
      : undefined;
  if (iter === undefined) return;
  const victims: string[] = [];
  for await (const entry of iter) {
    if (entry.kind === "file" && entry.name.startsWith(safePrefix)) {
      victims.push(entry.name);
    }
  }
  for (const name of victims) {
    await dir.removeEntry(name).catch(() => undefined);
  }
}

export async function listOpfsEntries(
  scopePrefix?: string,
): Promise<readonly { readonly key: string; readonly size: number; readonly lastModified: number }[]> {
  const dir = await openCacheDir(false);
  if (dir === null) return [];
  const safePrefix = scopePrefix === undefined ? undefined : `${sanitizeOpfsKey(scopePrefix)}__`;
  const iter = typeof dir.values === "function"
    ? dir.values()
    : typeof dir.entries === "function"
      ? (async function* () {
          for await (const [, h] of dir.entries!()) yield h;
        })()
      : undefined;
  if (iter === undefined) return [];
  const out: { readonly key: string; readonly size: number; readonly lastModified: number }[] = [];
  for await (const entry of iter) {
    if (entry.kind !== "file" || !entry.name.endsWith(".mp4")) continue;
    if (safePrefix !== undefined && !entry.name.startsWith(safePrefix)) continue;
    try {
      const file = await entry.getFile();
      if (file.size > 0) {
        out.push({ key: fileNameToKey(entry.name), size: file.size, lastModified: file.lastModified });
      }
    } catch {
      // Ignore concurrently deleted files.
    }
  }
  return out;
}

/**
 * Scan OPFS for persisted `.meta.json` sidecars whose paired `.mp4` exists and is non-empty.
 * Automatically removes orphaned or malformed `.meta.json` files.
 */
export async function listOpfsMetaEntries<T = unknown>(
  scopePrefix?: string,
): Promise<readonly { readonly key: string; readonly size: number; readonly meta: T }[]> {
  const dir = await openCacheDir(false);
  if (dir === null) return [];
  const safePrefix = scopePrefix === undefined ? undefined : `${sanitizeOpfsKey(scopePrefix)}__`;
  const iter = typeof dir.values === "function"
    ? dir.values()
    : typeof dir.entries === "function"
      ? (async function* () {
          for await (const [, h] of dir.entries!()) yield h;
        })()
      : undefined;
  if (iter === undefined) return [];
  const mp4Sizes = new Map<string, number>();
  const metaHandles = new Map<string, OpfsFileHandleLike>();
  for await (const entry of iter) {
    if (entry.kind !== "file") continue;
    if (safePrefix !== undefined && !entry.name.startsWith(safePrefix)) continue;
    if (entry.name.endsWith(".mp4")) {
      try {
        const file = await entry.getFile();
        if (file.size > 0) mp4Sizes.set(fileNameToKey(entry.name), file.size);
      } catch {
        // Ignore concurrently removed files.
      }
    } else if (entry.name.endsWith(OPFS_META_SUFFIX)) {
      metaHandles.set(metaFileNameToKey(entry.name), entry);
    }
  }
  const out: { readonly key: string; readonly size: number; readonly meta: T }[] = [];
  for (const [key, handle] of metaHandles) {
    const size = mp4Sizes.get(key);
    if (size === undefined || size <= 0) {
      void dir.removeEntry(handle.name).catch(() => undefined);
      continue;
    }
    try {
      const file = await handle.getFile();
      const parsed = JSON.parse(await file.text()) as T;
      if (parsed !== null && typeof parsed === "object") {
        out.push({ key, size, meta: parsed });
      } else {
        void dir.removeEntry(handle.name).catch(() => undefined);
      }
    } catch {
      void dir.removeEntry(handle.name).catch(() => undefined);
    }
  }
  return out;
}
