import { readdir, readFile, rm, stat, statfs, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

export type DiskCacheKind =
  | "render-segments"
  | "render-audio"
  | "picture-previews"
  | "media-proxies"
  | "render-remux"
  | "source-previews";

export const DEFAULT_RENDER_SEGMENTS_MAX_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
export const DEFAULT_RENDER_AUDIO_MAX_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const DEFAULT_PICTURE_PREVIEWS_MAX_BYTES = 512 * 1024 * 1024; // 512 MiB
export const DEFAULT_MEDIA_PROXIES_MAX_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB
/** Proxies keep this much on a nearly full disk, enough for one project of long 4K sources. */
const MEDIA_PROXIES_MIN_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
/** Free disk space that a cache with a minimum size leaves to everything else. */
const RESERVED_DISK_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB
export const DEFAULT_RENDER_REMUX_MAX_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const DEFAULT_SOURCE_PREVIEWS_MAX_BYTES = 512 * 1024 * 1024; // 512 MiB

const SOURCE_PREVIEW_KEY_PATTERN = /^[0-9a-f]{64}$/u;

const DEFAULT_SWEEP_DEBOUNCE_MS = 1_500;
const MIN_QUOTA_BYTES = 64 * 1024 * 1024;

export type DiskCacheEvictionEvent = {
  readonly kind: DiskCacheKind;
  readonly paths: readonly string[];
  readonly scope?: string;
  readonly signature?: string;
};

type EvictableEntry = {
  readonly paths: readonly string[];
  readonly bytes: number;
  readonly lastUsedMs: number;
  readonly scope?: string;
  readonly signature?: string;
};

type CacheRootSpec = {
  readonly kind: DiskCacheKind;
  readonly directory: string;
  readonly maxBytes: number;
  /** The limit shrinks from `maxBytes` down to this while the disk is nearly full. */
  readonly minBytes?: number;
  readonly targetRatio: number;
};

export type LocalDiskCacheQuotaOptions = {
  readonly renderSegments?: { readonly directory: string; readonly maxBytes?: number };
  readonly renderAudio?: { readonly directory: string; readonly maxBytes?: number };
  readonly picturePreviews?: { readonly directory: string; readonly maxBytes?: number };
  readonly mediaProxies?: { readonly directory: string; readonly maxBytes?: number };
  readonly renderRemux?: { readonly directory: string; readonly maxBytes?: number };
  readonly sourcePreviews?: { readonly directory: string; readonly maxBytes?: number };
  readonly sweepDebounceMs?: number;
};

function clampBudget(value: number): number {
  return Math.max(MIN_QUOTA_BYTES, Math.floor(value));
}

async function scanSegmentEntries(root: string): Promise<EvictableEntry[]> {
  const scopes = await readdir(root, { withFileTypes: true }).catch(() => []);
  const entries: EvictableEntry[] = [];

  const scanDir = async (dirPath: string, fallbackScope: string): Promise<void> => {
    const files = await readdir(dirPath).catch(() => []);
    for (const file of files) {
      if (!file.endsWith(".json") || file.startsWith(".")) continue;
      const metaPath = join(dirPath, file);
      try {
        const [raw, metaInfo] = await Promise.all([
          readFile(metaPath, "utf8"),
          stat(metaPath),
        ]);
        const meta = JSON.parse(raw) as { scope?: string; signature?: string; fileName?: string; bytes?: number; updatedAt?: number };
        if (typeof meta.fileName !== "string" || meta.fileName.length === 0) {
          await unlink(metaPath).catch(() => undefined);
          continue;
        }
        const mediaPath = join(dirPath, meta.fileName);
        const mediaInfo = await stat(mediaPath).catch(() => undefined);
        if (mediaInfo === undefined || !mediaInfo.isFile()) {
          await unlink(metaPath).catch(() => undefined);
          continue;
        }
        const bytes = mediaInfo.size + metaInfo.size;
        const lastUsedMs = Math.max(meta.updatedAt ?? 0, metaInfo.mtimeMs, mediaInfo.mtimeMs);
        entries.push({
          paths: [metaPath, mediaPath],
          bytes,
          lastUsedMs,
          scope: typeof meta.scope === "string" && meta.scope.length > 0 ? meta.scope : fallbackScope,
          ...(typeof meta.signature === "string" && meta.signature.length > 0 ? { signature: meta.signature } : {}),
        });
      } catch {
        await unlink(metaPath).catch(() => undefined);
      }
    }
  };

  for (const dir of scopes) {
    if (!dir.isDirectory()) continue;
    await scanDir(join(root, dir.name), dir.name);
  }
  return entries;
}

async function scanMediaProxyBundles(root: string): Promise<EvictableEntry[]> {
  const bundles = new Map<string, { paths: string[]; bytes: number; lastUsedMs: number }>();
  const walk = async (dirPath: string): Promise<void> => {
    const items = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
    for (const item of items) {
      const fullPath = join(dirPath, item.name);
      if (item.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (!item.isFile() || (item.name !== "proxy.mp4" && item.name !== "proxy.json")) continue;
      const info = await stat(fullPath).catch(() => undefined);
      if (info === undefined) continue;
      const existing = bundles.get(dirPath);
      if (existing === undefined) {
        bundles.set(dirPath, { paths: [fullPath], bytes: info.size, lastUsedMs: info.mtimeMs });
      } else {
        existing.paths.push(fullPath);
        existing.bytes += info.size;
        if (info.mtimeMs > existing.lastUsedMs) existing.lastUsedMs = info.mtimeMs;
      }
    }
  };
  await walk(root);
  return [...bundles.values()];
}

async function scanRecursiveFiles(
  root: string,
  includeFile: (name: string) => boolean,
): Promise<EvictableEntry[]> {
  const entries: EvictableEntry[] = [];
  const walk = async (dirPath: string): Promise<void> => {
    const items = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
    for (const item of items) {
      const fullPath = join(dirPath, item.name);
      if (item.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (!item.isFile() || item.name.startsWith(".") || !includeFile(item.name)) continue;
      const info = await stat(fullPath).catch(() => undefined);
      if (info === undefined) continue;
      entries.push({
        paths: [fullPath],
        bytes: info.size,
        lastUsedMs: info.mtimeMs,
      });
    }
  };
  await walk(root);
  return entries;
}

async function scanSourcePreviewEntries(root: string): Promise<EvictableEntry[]> {
  const entries: EvictableEntry[] = [];
  const collectHashDir = async (dirPath: string): Promise<void> => {
    const info = await stat(dirPath).catch(() => undefined);
    if (info === undefined || !info.isDirectory()) return;
    const files = await readdir(dirPath).catch(() => []);
    const infos = await Promise.all(files.map(file => stat(join(dirPath, file)).catch(() => undefined)));
    const size = infos.reduce((total, file) => total + (file?.size ?? 0), 0);
    const maxFileMtime = infos.reduce((latest, file) => Math.max(latest, file?.mtimeMs ?? 0), 0);
    entries.push({
      paths: [dirPath],
      bytes: size + 1024,
      lastUsedMs: Math.max(info.mtimeMs, maxFileMtime),
    });
  };

  const topItems = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const item of topItems) {
    if (!item.isDirectory() || item.name.startsWith(".")) continue;
    const itemPath = join(root, item.name);
    if (SOURCE_PREVIEW_KEY_PATTERN.test(item.name)) {
      await collectHashDir(itemPath);
      continue;
    }
    const nested = await readdir(itemPath, { withFileTypes: true }).catch(() => []);
    for (const child of nested) {
      if (!child.isDirectory() || !SOURCE_PREVIEW_KEY_PATTERN.test(child.name)) continue;
      await collectHashDir(join(itemPath, child.name));
    }
  }
  return entries;
}

/**
 * Host-scoped single-owner disk cache quota manager governing all derived local caches
 * (`render-segments`, `picture-previews`, `media-proxies`, `render-remux`, `source-previews`)
 * across every project—including projects that are not currently open.
 */
export class LocalDiskCacheQuotaManager {
  readonly #specs = new Map<DiskCacheKind, CacheRootSpec>();
  readonly #inFlight = new Map<DiskCacheKind, Promise<void>>();
  readonly #timers = new Map<DiskCacheKind, ReturnType<typeof setTimeout>>();
  readonly #pinnedPaths = new Map<string, number>();
  readonly #evictListeners = new Set<(event: DiskCacheEvictionEvent) => void>();
  readonly #deferredSweepKinds = new Set<DiskCacheKind>();
  readonly #debounceMs: number;
  #closed = false;

  constructor(options: LocalDiskCacheQuotaOptions) {
    this.#debounceMs = Math.max(0, options.sweepDebounceMs ?? DEFAULT_SWEEP_DEBOUNCE_MS);
    if (options.renderSegments !== undefined) {
      this.#specs.set("render-segments", {
        kind: "render-segments",
        directory: options.renderSegments.directory,
        maxBytes: clampBudget(options.renderSegments.maxBytes ?? DEFAULT_RENDER_SEGMENTS_MAX_BYTES),
        targetRatio: 0.85,
      });
    }
    if (options.renderAudio !== undefined) {
      this.#specs.set("render-audio", {
        kind: "render-audio",
        directory: options.renderAudio.directory,
        maxBytes: clampBudget(options.renderAudio.maxBytes ?? DEFAULT_RENDER_AUDIO_MAX_BYTES),
        targetRatio: 0.85,
      });
    }
    if (options.picturePreviews !== undefined) {
      this.#specs.set("picture-previews", {
        kind: "picture-previews",
        directory: options.picturePreviews.directory,
        maxBytes: clampBudget(options.picturePreviews.maxBytes ?? DEFAULT_PICTURE_PREVIEWS_MAX_BYTES),
        targetRatio: 0.8,
      });
    }
    if (options.mediaProxies !== undefined) {
      this.#specs.set("media-proxies", {
        kind: "media-proxies",
        directory: options.mediaProxies.directory,
        maxBytes: clampBudget(options.mediaProxies.maxBytes ?? DEFAULT_MEDIA_PROXIES_MAX_BYTES),
        minBytes: MEDIA_PROXIES_MIN_BYTES,
        targetRatio: 0.8,
      });
    }
    if (options.renderRemux !== undefined) {
      this.#specs.set("render-remux", {
        kind: "render-remux",
        directory: options.renderRemux.directory,
        maxBytes: clampBudget(options.renderRemux.maxBytes ?? DEFAULT_RENDER_REMUX_MAX_BYTES),
        targetRatio: 0.8,
      });
    }
    if (options.sourcePreviews !== undefined) {
      this.#specs.set("source-previews", {
        kind: "source-previews",
        directory: options.sourcePreviews.directory,
        maxBytes: clampBudget(options.sourcePreviews.maxBytes ?? DEFAULT_SOURCE_PREVIEWS_MAX_BYTES),
        targetRatio: 0.8,
      });
    }
  }

  /**
   * Reference-counted pin protecting active cache file paths from LRU eviction during in-flight
   * exports, splices, or browser downloads. Returns an idempotent unpin function.
   */
  pinPaths(paths: readonly string[]): () => void {
    const normalized = paths.filter(p => p.length > 0).map(p => resolve(p));
    for (const p of normalized) {
      this.#pinnedPaths.set(p, (this.#pinnedPaths.get(p) ?? 0) + 1);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const p of normalized) {
        const next = (this.#pinnedPaths.get(p) ?? 0) - 1;
        if (next <= 0) this.#pinnedPaths.delete(p);
        else this.#pinnedPaths.set(p, next);
      }
      if (!this.#closed && this.#deferredSweepKinds.size > 0) {
        const kinds = [...this.#deferredSweepKinds];
        this.#deferredSweepKinds.clear();
        for (const kind of kinds) this.notifyWrite(kind);
      }
    };
  }

  /** Subscribe to authoritative disk eviction notifications so RAM indices and UI projections stay coherent. */
  onEvict(listener: (event: DiskCacheEvictionEvent) => void): () => void {
    this.#evictListeners.add(listener);
    return () => {
      this.#evictListeners.delete(listener);
    };
  }

  /** Schedule a coalesced LRU quota sweep for the specified cache class. */
  notifyWrite(kind: DiskCacheKind): void {
    if (this.#closed || !this.#specs.has(kind)) return;
    if (this.#timers.has(kind)) return;
    if (this.#debounceMs === 0) {
      void this.enforceNow(kind);
      return;
    }
    const timer = setTimeout(() => {
      this.#timers.delete(kind);
      if (!this.#closed) void this.enforceNow(kind);
    }, this.#debounceMs);
    timer.unref();
    this.#timers.set(kind, timer);
  }

  /** Immediately enforce LRU quotas for one cache class or all managed cache classes. */
  async enforceNow(kind?: DiskCacheKind): Promise<void> {
    if (this.#closed) return;
    if (kind !== undefined) {
      await this.#enforceKind(kind);
      return;
    }
    await Promise.all([...this.#specs.keys()].map(k => this.#enforceKind(k)));
  }

  /** Whether a cache class is below its eviction target, so optional entries will not push out useful ones. */
  async hasRoom(kind: DiskCacheKind): Promise<boolean> {
    const spec = this.#specs.get(kind);
    if (spec === undefined) return true;
    const used = (await this.#scan(spec)).reduce((total, entry) => total + entry.bytes, 0);
    return used < await this.#limit(spec, used) * spec.targetRatio;
  }

  /** How large a cache class may be right now. */
  async #limit(spec: CacheRootSpec, used: number): Promise<number> {
    if (spec.minBytes === undefined) return spec.maxBytes;
    const disk = await statfs(spec.directory).catch(() => undefined);
    if (disk === undefined) return spec.maxBytes;
    const available = used + disk.bavail * disk.bsize - RESERVED_DISK_BYTES;
    return Math.min(spec.maxBytes, Math.max(spec.minBytes, available));
  }

  #scan(spec: CacheRootSpec): Promise<EvictableEntry[]> {
    switch (spec.kind) {
      case "render-segments":
      case "render-audio":
        return scanSegmentEntries(spec.directory);
      case "media-proxies":
        return scanMediaProxyBundles(spec.directory);
      case "source-previews":
        return scanSourcePreviewEntries(spec.directory);
      case "picture-previews":
        return scanRecursiveFiles(spec.directory, name => name.endsWith(".png") && !name.includes(".tmp-"));
      default:
        return scanRecursiveFiles(spec.directory, name => name.endsWith(".mp4") && !name.endsWith(".tmp.mp4") && !name.includes(".tmp-"));
    }
  }

  #enforceKind(kind: DiskCacheKind): Promise<void> {
    const spec = this.#specs.get(kind);
    if (spec === undefined) return Promise.resolve();
    const existing = this.#inFlight.get(kind);
    if (existing !== undefined) return existing;

    const run = (async () => {
      try {
        const entries = await this.#scan(spec);

        let total = 0;
        for (const entry of entries) total += entry.bytes;
        const limit = await this.#limit(spec, total);
        if (total <= limit) return;

        const target = Math.floor(limit * spec.targetRatio);
        entries.sort((a, b) => a.lastUsedMs - b.lastUsedMs);
        let skippedPinned = false;
        for (const entry of entries) {
          if (total <= target) break;
          if (entry.paths.some(filePath => (this.#pinnedPaths.get(resolve(filePath)) ?? 0) > 0)) {
            skippedPinned = true;
            continue;
          }
          for (const filePath of entry.paths) {
            await rm(filePath, { recursive: true, force: true }).catch(() => undefined);
          }
          total -= entry.bytes;
          const event: DiskCacheEvictionEvent = {
            kind,
            paths: entry.paths,
            ...(entry.scope === undefined ? {} : { scope: entry.scope }),
            ...(entry.signature === undefined ? {} : { signature: entry.signature }),
          };
          for (const listener of this.#evictListeners) {
            try { listener(event); } catch { /* Ignore subscriber failures. */ }
          }
        }
        if (skippedPinned && total > limit) {
          this.#deferredSweepKinds.add(kind);
        }
      } finally {
        this.#inFlight.delete(kind);
      }
    })();

    this.#inFlight.set(kind, run);
    return run;
  }

  close(): void {
    this.#closed = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    this.#pinnedPaths.clear();
    this.#evictListeners.clear();
    this.#deferredSweepKinds.clear();
  }
}
