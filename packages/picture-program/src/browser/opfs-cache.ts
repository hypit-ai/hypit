/**
 * Rendered MP4 segments kept in a remote browser's Origin Private File System (`hypit-opfs://<key>`),
 * so playback and downloads never move video over the network. Workers and Studio pages share it.
 * The least recently used segments are removed once the cache reaches its size limit.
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

/** Tells every page of this browser which segments are gone, so the Host can be told too. */
const OPFS_REMOVED_CHANNEL = "hypit-render-cache-removed";

function announceRemoved(keys: readonly string[]): void {
  if (keys.length === 0 || typeof BroadcastChannel !== "function") return;
  const channel = new BroadcastChannel(OPFS_REMOVED_CHANNEL);
  channel.postMessage(keys);
  channel.close();
}

export function subscribeRemovedOpfsKeys(listener: (keys: readonly string[]) => void): () => void {
  if (typeof BroadcastChannel !== "function") return () => {};
  const channel = new BroadcastChannel(OPFS_REMOVED_CHANNEL);
  channel.onmessage = ({ data }) => { if (Array.isArray(data)) listener(data as readonly string[]); };
  return () => channel.close();
}

async function* cachedFiles(dir: OpfsDirectoryHandleLike): AsyncGenerator<OpfsFileHandleLike> {
  if (dir.values !== undefined) {
    for await (const entry of dir.values()) if (entry.kind === "file") yield entry;
  } else if (dir.entries !== undefined) {
    for await (const [, entry] of dir.entries()) if (entry.kind === "file") yield entry;
  }
}

async function removeSegment(dir: OpfsDirectoryHandleLike, key: string): Promise<void> {
  await Promise.all([keyToFileName(key), keyToMetaFileName(key)].map(name => dir.removeEntry(name).catch(() => undefined)));
}

let evictionInFlight: Promise<void> | undefined;

async function enforceOpfsQuota(dir: OpfsDirectoryHandleLike, maxBytes: number): Promise<void> {
  evictionInFlight ??= (async () => {
    const segments = new Map<string, { size: number; usedAt: number }>();
    const descriptions = new Map<string, number>();
    for await (const entry of cachedFiles(dir)) {
      // Files can disappear while listing.
      const file = await entry.getFile().catch(() => undefined);
      if (file === undefined) continue;
      if (entry.name.endsWith(OPFS_META_SUFFIX)) descriptions.set(metaFileNameToKey(entry.name), file.lastModified);
      else segments.set(fileNameToKey(entry.name), { size: file.size, usedAt: file.lastModified });
    }
    let total = 0;
    for (const [key, segment] of segments) {
      total += segment.size;
      segment.usedAt = Math.max(segment.usedAt, descriptions.get(key) ?? 0);
    }
    if (total <= maxBytes) return;
    const removed: string[] = [];
    for (const [key, { size }] of [...segments].sort((a, b) => a[1].usedAt - b[1].usedAt)) {
      if (total <= maxBytes * 0.8) break;
      await removeSegment(dir, key);
      removed.push(key);
      total -= size;
    }
    announceRemoved(removed);
  })().finally(() => { evictionInFlight = undefined; });
  await evictionInFlight;
}

/** Mark a segment as just used by rewriting its small description file. */
export async function touchOpfsFile(key: string): Promise<void> {
  const dir = await openCacheDir(false);
  if (dir === null) return;
  try {
    const handle = await dir.getFileHandle(keyToMetaFileName(key), { create: false });
    await writeHandleBytes(handle, new Uint8Array(await (await handle.getFile()).arrayBuffer()));
  } catch {
    // A segment without a description is ordered by when it was written.
  }
}

/** Remove everything this browser stores for rendering. */
export async function clearOpfsCache(): Promise<void> {
  const nav = (globalThis as GlobalWithStorage).navigator;
  const root = await nav?.storage?.getDirectory?.();
  await root?.removeEntry(OPFS_CACHE_DIR, { recursive: true }).catch(() => undefined);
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
  void enforceOpfsQuota(dir, maxQuotaBytes).catch(() => undefined);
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
  await removeSegment(dir, key);
  announceRemoved([sanitizeOpfsKey(key)]);
}

export async function clearOpfsScope(scopePrefix: string): Promise<void> {
  const dir = await openCacheDir(false);
  if (dir === null) return;
  const safePrefix = `${sanitizeOpfsKey(scopePrefix)}__`;
  const names: string[] = [];
  for await (const { name } of cachedFiles(dir)) if (name.startsWith(safePrefix)) names.push(name);
  for (const name of names) await dir.removeEntry(name).catch(() => undefined);
}

/** Every complete stored segment with its description. Descriptions without a segment are removed. */
export async function listOpfsMetaEntries<T = unknown>(): Promise<readonly { readonly key: string; readonly size: number; readonly meta: T }[]> {
  const dir = await openCacheDir(false);
  if (dir === null) return [];
  const sizes = new Map<string, number>();
  const descriptions: OpfsFileHandleLike[] = [];
  for await (const entry of cachedFiles(dir)) {
    if (entry.name.endsWith(OPFS_META_SUFFIX)) descriptions.push(entry);
    else if (entry.name.endsWith(".mp4")) {
      const file = await entry.getFile().catch(() => undefined);
      if (file !== undefined && file.size > 0) sizes.set(fileNameToKey(entry.name), file.size);
    }
  }
  const out: { readonly key: string; readonly size: number; readonly meta: T }[] = [];
  for (const handle of descriptions) {
    const key = metaFileNameToKey(handle.name);
    const size = sizes.get(key);
    let meta: T | undefined;
    try { meta = JSON.parse(await (await handle.getFile()).text()) as T; } catch { /* Removed below. */ }
    if (size === undefined || meta === null || typeof meta !== "object") await dir.removeEntry(handle.name).catch(() => undefined);
    else out.push({ key, size, meta });
  }
  return out;
}
