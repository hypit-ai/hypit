import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

export const defaultOfficialCdnOrigin = "https://cdn.hypit.ai";
export const cdnPointerFormat = "hypit.cdn-pointer.v1";

const cacheMetaFormat = "hypit.cdn-cache-meta.v1";

export type CdnChannelName = "models/v1" | "packs/v1" | "shelf/v1";

export type CdnChannelPointer = {
  readonly format: typeof cdnPointerFormat;
  readonly channel: string;
  readonly revision: string;
  readonly snapshot: string;
  readonly publishedAt: string;
};

export type CdnChannelParseContext = {
  readonly revision: string;
  readonly baseUrl: string;
  readonly publishedAt?: string;
};

export type CdnChannelSnapshot<T> = {
  readonly value: T;
  readonly revision: string;
  readonly source: "bundled" | "cache" | "remote";
  readonly url?: string;
  readonly snapshotUrl?: string;
  readonly publishedAt?: string;
  readonly checkedAt?: string;
};

export type CreateCdnChannelSyncerOptions<T> = {
  readonly channel: CdnChannelName;
  readonly cacheDir: string;
  readonly resolveUrl: () => string | undefined;
  readonly parse: (raw: unknown, context: CdnChannelParseContext) => T;
  readonly loadBundled: (baseUrl: string | undefined) => Promise<{
    readonly value: T;
    readonly revision: string;
    readonly rawBytes?: Buffer;
    readonly publishedAt?: string;
  }>;
  readonly onUpdated?: (snapshot: CdnChannelSnapshot<T>) => void;
  readonly fetch?: typeof globalThis.fetch;
  /** Minimum interval between automatic background revalidations (ms). Defaults to 60_000. */
  readonly revalidateIntervalMs?: number;
  /** Optional periodic background check timer (ms). Unref'd so it never keeps Node alive. */
  readonly pollIntervalMs?: number;
  /** Request timeout for background revalidations (ms). Defaults to 6_000. */
  readonly backgroundTimeoutMs?: number;
  /** Request timeout for explicit refresh calls (ms). Defaults to 10_000. */
  readonly refreshTimeoutMs?: number;
};

export type CdnChannelSyncer<T> = {
  load(options?: {
    readonly refresh?: boolean;
    readonly strict?: boolean;
    readonly offline?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<CdnChannelSnapshot<T>>;
  /** Trigger an immediate non-blocking background check against the configured CDN URL. */
  checkNow(): void;
  close(): void;
};

type CacheMeta = {
  readonly format: typeof cacheMetaFormat;
  readonly channel: string;
  readonly url: string;
  readonly snapshotUrl: string;
  readonly revision: string;
  readonly etag?: string;
  readonly publishedAt?: string;
  readonly seededFromBundledRevision?: string;
  readonly cachedAt: string;
};

type BundledPayload<T> = {
  readonly value: T;
  readonly revision: string;
  readonly rawBytes?: Buffer;
  readonly publishedAt?: string;
};

type CachedEntry<T> = {
  readonly snapshot: CdnChannelSnapshot<T>;
  readonly rawBytes: Buffer;
  readonly etag?: string;
  readonly seededFromBundledRevision?: string;
};

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function isIsoUtcTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.trim() === "") return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

export function normalizeCdnChannelUrl(configuredUrl: string, channel: CdnChannelName): string {
  const trimmed = configuredUrl.trim();
  if (trimmed === "") return `${defaultOfficialCdnOrigin}/${channel}/latest.json`;
  if (trimmed.endsWith(".json")) return trimmed;
  const stripped = trimmed.replace(/\/+$/u, "");
  if (stripped.endsWith(`/${channel}`)) return `${stripped}/latest.json`;
  return `${stripped}/${channel}/latest.json`;
}

export function isLocalCdnUrl(urlString: string): boolean {
  if (urlString.startsWith("file://") || isAbsolute(urlString)) return true;
  try {
    const parsed = new URL(urlString);
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function parseCdnPointer(raw: unknown, expectedChannel?: string): CdnChannelPointer {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Expected CDN pointer to be an object.");
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!["format", "channel", "revision", "snapshot", "publishedAt"].includes(key)) {
      throw new Error(`Unexpected field "${key}" in CDN pointer.`);
    }
  }
  if (obj.format !== cdnPointerFormat) {
    throw new Error(`Unsupported CDN pointer format "${String(obj.format)}".`);
  }
  if (typeof obj.channel !== "string" || obj.channel.trim() === "") {
    throw new Error("CDN pointer channel must be a non-empty string.");
  }
  if (expectedChannel !== undefined && obj.channel !== expectedChannel) {
    throw new Error(`Expected CDN channel "${expectedChannel}", found "${obj.channel}".`);
  }
  if (!isSha256Hex(obj.revision)) {
    throw new Error("CDN pointer revision must be a 64-character lowercase SHA-256 hex digest.");
  }
  const expectedSnapshot = `snapshots/${obj.revision}.json`;
  if (obj.snapshot !== expectedSnapshot) {
    throw new Error(`CDN pointer snapshot must be "${expectedSnapshot}", found "${String(obj.snapshot)}".`);
  }
  if (!isIsoUtcTimestamp(obj.publishedAt)) {
    throw new Error("CDN pointer publishedAt must be a canonical ISO-8601 UTC timestamp.");
  }
  return {
    format: cdnPointerFormat,
    channel: obj.channel,
    revision: obj.revision,
    snapshot: expectedSnapshot,
    publishedAt: obj.publishedAt,
  };
}

function isCdnPointerObject(raw: unknown): boolean {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw)
    && (raw as { format?: unknown }).format === cdnPointerFormat;
}

function resolveSnapshotTarget(pointerTarget: string, relativeSnapshot: string): string {
  if (pointerTarget.startsWith("http://") || pointerTarget.startsWith("https://") || pointerTarget.startsWith("file://")) {
    return new URL(relativeSnapshot, pointerTarget).href;
  }
  if (isAbsolute(pointerTarget)) {
    return join(dirname(pointerTarget), relativeSnapshot);
  }
  return new URL(relativeSnapshot, pointerTarget).href;
}

async function atomicWriteFile(filePath: string, data: string | Uint8Array): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(dirname(filePath), { recursive: true });
  try {
    await writeFile(tempPath, data);
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readTarget(
  target: string,
  fetcher: typeof globalThis.fetch,
  options: { readonly etag?: string; readonly noCache?: boolean; readonly timeoutMs: number; readonly signal?: AbortSignal },
): Promise<
  | { readonly status: 304; readonly etag?: string }
  | { readonly status: 200; readonly bytes: Buffer; readonly etag?: string }
> {
  options.signal?.throwIfAborted();
  if (target.startsWith("file://")) {
    return { status: 200, bytes: await readFile(fileURLToPath(target)) };
  }
  if (!target.startsWith("http://") && !target.startsWith("https://")) {
    if (isAbsolute(target)) {
      return { status: 200, bytes: await readFile(target) };
    }
    throw new Error(`Unsupported CDN URL scheme: ${target}`);
  }
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.etag !== undefined && options.etag !== "") {
    headers["if-none-match"] = options.etag;
  }
  if (options.noCache === true) {
    headers["cache-control"] = "no-cache";
  }
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const effectiveSignal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  const response = await fetcher(target, {
    headers,
    ...(options.noCache === true ? { cache: "no-cache" as const } : {}),
    signal: effectiveSignal,
  });
  const responseEtag = response.headers.get("etag") ?? undefined;
  if (response.status === 304) {
    return { status: 304, ...(responseEtag === undefined ? {} : { etag: responseEtag }) };
  }
  if (!response.ok) {
    throw new Error(`CDN request failed (${response.status} ${response.statusText}) for ${target}.`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  return { status: 200, bytes, ...(responseEtag === undefined ? {} : { etag: responseEtag }) };
}

function waitFor<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export function createCdnChannelSyncer<T>(options: CreateCdnChannelSyncerOptions<T>): CdnChannelSyncer<T> {
  const fetcher = options.fetch ?? globalThis.fetch;
  const snapshotCachePath = join(options.cacheDir, "snapshot.json");
  const metaCachePath = join(options.cacheDir, "meta.json");
  const revalidateIntervalMs = options.revalidateIntervalMs ?? 60_000;
  const backgroundTimeoutMs = options.backgroundTimeoutMs ?? 6_000;
  const refreshTimeoutMs = options.refreshTimeoutMs ?? 10_000;

  let memoryEntry: CachedEntry<T> | undefined;
  let memoryUrl: string | undefined;
  let bundledPromise: Promise<BundledPayload<T>> | undefined;
  let bundledForUrl: string | undefined;
  let lastCheckedAt = 0;
  let consecutiveFailures = 0;
  let nextRetryAfter = 0;
  let inFlight: Promise<CachedEntry<T>> | undefined;
  let closed = false;
  const lifecycle = new AbortController();

  function getBundled(baseUrl: string | undefined): Promise<BundledPayload<T>> {
    if (bundledPromise !== undefined && bundledForUrl === baseUrl) return bundledPromise;
    const task = options.loadBundled(baseUrl).catch(error => {
      if (bundledPromise === task) bundledPromise = undefined;
      throw error;
    });
    bundledPromise = task;
    bundledForUrl = baseUrl;
    return task;
  }

  async function getBundledSafe(baseUrl: string | undefined): Promise<BundledPayload<T> | undefined> {
    try {
      return await getBundled(baseUrl);
    } catch {
      return undefined;
    }
  }

  function isNewerBundledThanCache(bundled: BundledPayload<T>, cached: CachedEntry<T>): boolean {
    if (bundled.revision === cached.seededFromBundledRevision) return false;
    if (bundled.revision === cached.snapshot.revision) return false;
    if (bundled.publishedAt === undefined) return false;
    const bundledTime = Date.parse(bundled.publishedAt);
    if (!Number.isFinite(bundledTime)) return false;
    if (cached.snapshot.publishedAt === undefined) return true;
    const cachedTime = Date.parse(cached.snapshot.publishedAt);
    if (!Number.isFinite(cachedTime)) return true;
    return bundledTime > cachedTime;
  }

  async function readDiskCache(expectedUrl: string): Promise<CachedEntry<T> | undefined> {
    try {
      const meta = JSON.parse(await readFile(metaCachePath, "utf8")) as Partial<CacheMeta>;
      if (
        meta.format !== cacheMetaFormat
        || meta.channel !== options.channel
        || meta.url !== expectedUrl
        || typeof meta.snapshotUrl !== "string"
        || !isSha256Hex(meta.revision)
      ) {
        return undefined;
      }
      const rawBytes = await readFile(snapshotCachePath);
      if (sha256Hex(rawBytes) !== meta.revision) return undefined;
      const parsedJson = JSON.parse(rawBytes.toString("utf8")) as unknown;
      const value = options.parse(parsedJson, {
        revision: meta.revision,
        baseUrl: meta.snapshotUrl,
        ...(meta.publishedAt === undefined ? {} : { publishedAt: meta.publishedAt }),
      });
      return {
        rawBytes,
        ...(typeof meta.etag === "string" && meta.etag !== "" ? { etag: meta.etag } : {}),
        ...(isSha256Hex(meta.seededFromBundledRevision)
          ? { seededFromBundledRevision: meta.seededFromBundledRevision }
          : {}),
        snapshot: {
          value,
          revision: meta.revision,
          source: "cache",
          url: meta.url,
          snapshotUrl: meta.snapshotUrl,
          ...(meta.publishedAt === undefined ? {} : { publishedAt: meta.publishedAt }),
          ...(typeof meta.cachedAt === "string" ? { checkedAt: meta.cachedAt } : {}),
        },
      };
    } catch {
      return undefined;
    }
  }

  async function writeDiskCache(meta: CacheMeta, rawBytes: Buffer): Promise<void> {
    await atomicWriteFile(snapshotCachePath, rawBytes);
    await atomicWriteFile(metaCachePath, JSON.stringify(meta, null, 2) + "\n");
  }

  async function fetchRemote(
    targetUrl: string,
    baseline: CachedEntry<T> | undefined,
    timeoutMs: number,
    noCache = false,
  ): Promise<CachedEntry<T>> {
    const first = await readTarget(targetUrl, fetcher, {
      ...(baseline?.etag === undefined ? {} : { etag: baseline.etag }),
      ...(noCache ? { noCache: true } : {}),
      timeoutMs,
      signal: lifecycle.signal,
    });
    const checkedAt = new Date().toISOString();
    const currentBundledRevision = (await getBundledSafe(targetUrl))?.revision ?? baseline?.seededFromBundledRevision;
    if (first.status === 304 && baseline !== undefined) {
      const nextEtag = first.etag ?? baseline.etag;
      const snapshot: CdnChannelSnapshot<T> = {
        ...baseline.snapshot,
        source: "remote",
        checkedAt,
      };
      const updated: CachedEntry<T> = {
        rawBytes: baseline.rawBytes,
        ...(nextEtag === undefined ? {} : { etag: nextEtag }),
        ...(currentBundledRevision === undefined ? {} : { seededFromBundledRevision: currentBundledRevision }),
        snapshot,
      };
      if (snapshot.url !== undefined && snapshot.snapshotUrl !== undefined) {
        await atomicWriteFile(metaCachePath, JSON.stringify({
          format: cacheMetaFormat,
          channel: options.channel,
          url: snapshot.url,
          snapshotUrl: snapshot.snapshotUrl,
          revision: snapshot.revision,
          ...(nextEtag === undefined ? {} : { etag: nextEtag }),
          ...(snapshot.publishedAt === undefined ? {} : { publishedAt: snapshot.publishedAt }),
          ...(currentBundledRevision === undefined ? {} : { seededFromBundledRevision: currentBundledRevision }),
          cachedAt: checkedAt,
        } satisfies CacheMeta, null, 2) + "\n").catch(() => undefined);
      }
      return updated;
    }
    if (first.status !== 200) {
      throw new Error(`Unexpected HTTP 304 without cached baseline for ${targetUrl}.`);
    }

    const firstJson = JSON.parse(first.bytes.toString("utf8")) as unknown;
    let snapshotBytes: Buffer;
    let revision: string;
    let snapshotUrl: string;
    let publishedAt: string | undefined;

    if (isCdnPointerObject(firstJson)) {
      const pointer = parseCdnPointer(firstJson, options.channel);
      revision = pointer.revision;
      snapshotUrl = resolveSnapshotTarget(targetUrl, pointer.snapshot);
      publishedAt = pointer.publishedAt;
      if (baseline !== undefined && baseline.snapshot.revision === revision && sha256Hex(baseline.rawBytes) === revision) {
        snapshotBytes = baseline.rawBytes;
      } else {
        const fetchedSnapshot = await readTarget(snapshotUrl, fetcher, {
          timeoutMs,
          signal: lifecycle.signal,
        });
        if (fetchedSnapshot.status !== 200) {
          throw new Error(`Expected snapshot payload for ${snapshotUrl}.`);
        }
        const actualDigest = sha256Hex(fetchedSnapshot.bytes);
        if (actualDigest !== revision) {
          throw new Error(`CDN snapshot SHA-256 mismatch for ${options.channel}: expected ${revision}, got ${actualDigest}.`);
        }
        snapshotBytes = fetchedSnapshot.bytes;
      }
    } else {
      snapshotBytes = first.bytes;
      revision = sha256Hex(snapshotBytes);
      snapshotUrl = targetUrl;
    }

    const parsedSnapshotJson = snapshotBytes === first.bytes
      ? firstJson
      : JSON.parse(snapshotBytes.toString("utf8")) as unknown;
    const value = options.parse(parsedSnapshotJson, {
      revision,
      baseUrl: snapshotUrl,
      ...(publishedAt === undefined ? {} : { publishedAt }),
    });
    const etag = first.etag;
    const snapshot: CdnChannelSnapshot<T> = {
      value,
      revision,
      source: "remote",
      url: targetUrl,
      snapshotUrl,
      ...(publishedAt === undefined ? {} : { publishedAt }),
      checkedAt,
    };
    await writeDiskCache({
      format: cacheMetaFormat,
      channel: options.channel,
      url: targetUrl,
      snapshotUrl,
      revision,
      ...(etag === undefined ? {} : { etag }),
      ...(publishedAt === undefined ? {} : { publishedAt }),
      ...(currentBundledRevision === undefined ? {} : { seededFromBundledRevision: currentBundledRevision }),
      cachedAt: checkedAt,
    }, snapshotBytes).catch(() => undefined);

    return {
      rawBytes: snapshotBytes,
      ...(etag === undefined ? {} : { etag }),
      ...(currentBundledRevision === undefined ? {} : { seededFromBundledRevision: currentBundledRevision }),
      snapshot,
    };
  }

  function runRefresh(
    targetUrl: string,
    timeoutMs: number,
    notifyOnChange: boolean,
    noCache = false,
  ): Promise<CachedEntry<T>> {
    if (inFlight !== undefined && memoryUrl === targetUrl) return inFlight;
    const baseline = memoryUrl === targetUrl ? memoryEntry : undefined;
    const task = (async () => {
      try {
        const effectiveBaseline = baseline ?? await readDiskCache(targetUrl);
        const fresh = await fetchRemote(targetUrl, effectiveBaseline, timeoutMs, noCache);
        lastCheckedAt = Date.now();
        consecutiveFailures = 0;
        nextRetryAfter = 0;
        if (!closed && options.resolveUrl() === targetUrl) {
          const changed = memoryEntry === undefined || memoryEntry.snapshot.revision !== fresh.snapshot.revision;
          memoryEntry = fresh;
          memoryUrl = targetUrl;
          if (notifyOnChange && changed) {
            options.onUpdated?.(fresh.snapshot);
          }
        }
        return fresh;
      } catch (error) {
        lastCheckedAt = Date.now();
        consecutiveFailures += 1;
        const backoffMs = Math.min(300_000, 30_000 * 2 ** (consecutiveFailures - 1));
        nextRetryAfter = lastCheckedAt + backoffMs;
        throw error;
      }
    })().finally(() => {
      if (inFlight === task) inFlight = undefined;
    });
    inFlight = task;
    return task;
  }

  function scheduleBackground(targetUrl: string, force = false): void {
    if (closed || inFlight !== undefined) return;
    const now = Date.now();
    if (!force) {
      if (now < nextRetryAfter) return;
      if (lastCheckedAt > 0 && now - lastCheckedAt < revalidateIntervalMs) return;
    }
    void runRefresh(targetUrl, backgroundTimeoutMs, true).catch(() => undefined);
  }

  let pollTimer: ReturnType<typeof setInterval> | undefined;
  if (options.pollIntervalMs !== undefined && options.pollIntervalMs > 0) {
    pollTimer = setInterval(() => {
      if (closed) return;
      const targetUrl = options.resolveUrl();
      if (targetUrl !== undefined) scheduleBackground(targetUrl, false);
    }, options.pollIntervalMs);
    pollTimer.unref();
  }

  return {
    async load(loadOptions = {}): Promise<CdnChannelSnapshot<T>> {
      const { refresh = false, strict = false, offline = false, signal } = loadOptions;
      signal?.throwIfAborted();
      const targetUrl = options.resolveUrl();
      if (memoryEntry !== undefined && memoryUrl !== targetUrl) {
        memoryEntry = undefined;
        memoryUrl = targetUrl;
        lastCheckedAt = 0;
        consecutiveFailures = 0;
        nextRetryAfter = 0;
      }

      if (!refresh && memoryEntry !== undefined) {
        if (!offline && targetUrl !== undefined) scheduleBackground(targetUrl, false);
        return memoryEntry.snapshot;
      }

      if (!offline && refresh && targetUrl !== undefined) {
        try {
          const fresh = await waitFor(runRefresh(targetUrl, refreshTimeoutMs, true, true), signal);
          return fresh.snapshot;
        } catch (error) {
          if (signal?.aborted || strict) throw error;
          // Offline-safe fallback to memory / disk cache / bundled snapshot below.
        }
      } else if (strict && refresh) {
        throw new Error(`Cannot refresh CDN channel ${options.channel}: remote catalog URL is unavailable.`);
      } else if (!offline && !refresh && targetUrl !== undefined && isLocalCdnUrl(targetUrl)) {
        try {
          const fresh = await waitFor(runRefresh(targetUrl, 2_000, false), signal);
          return fresh.snapshot;
        } catch (error) {
          if (signal?.aborted) throw error;
        }
      }

      if (memoryEntry !== undefined) return memoryEntry.snapshot;

      if (targetUrl !== undefined) {
        const cached = await readDiskCache(targetUrl);
        if (cached !== undefined) {
          const bundled = await getBundledSafe(targetUrl);
          if (bundled !== undefined && isNewerBundledThanCache(bundled, cached)) {
            const snapshot: CdnChannelSnapshot<T> = {
              value: bundled.value,
              revision: bundled.revision,
              source: "bundled",
              url: targetUrl,
              ...(bundled.publishedAt === undefined ? {} : { publishedAt: bundled.publishedAt }),
            };
            const rawBytes = bundled.rawBytes ?? Buffer.alloc(0);
            if (bundled.rawBytes !== undefined && sha256Hex(bundled.rawBytes) === bundled.revision) {
              await writeDiskCache({
                format: cacheMetaFormat,
                channel: options.channel,
                url: targetUrl,
                snapshotUrl: targetUrl,
                revision: bundled.revision,
                ...(bundled.publishedAt === undefined ? {} : { publishedAt: bundled.publishedAt }),
                seededFromBundledRevision: bundled.revision,
                cachedAt: new Date().toISOString(),
              }, bundled.rawBytes).catch(() => undefined);
            }
            memoryEntry = {
              rawBytes,
              seededFromBundledRevision: bundled.revision,
              snapshot,
            };
            memoryUrl = targetUrl;
            if (!offline && !refresh) scheduleBackground(targetUrl, true);
            return snapshot;
          }
          memoryEntry = cached;
          memoryUrl = targetUrl;
          if (!offline && !refresh) scheduleBackground(targetUrl, true);
          return cached.snapshot;
        }
      }

      const bundled = await getBundled(targetUrl);
      const snapshot: CdnChannelSnapshot<T> = {
        value: bundled.value,
        revision: bundled.revision,
        source: "bundled",
        ...(targetUrl === undefined ? {} : { url: targetUrl }),
        ...(bundled.publishedAt === undefined ? {} : { publishedAt: bundled.publishedAt }),
      };
      memoryEntry = {
        rawBytes: bundled.rawBytes ?? Buffer.alloc(0),
        seededFromBundledRevision: bundled.revision,
        snapshot,
      };
      memoryUrl = targetUrl;
      if (!offline && !refresh && targetUrl !== undefined) scheduleBackground(targetUrl, true);
      return snapshot;
    },

    checkNow() {
      if (closed) return;
      const targetUrl = options.resolveUrl();
      if (targetUrl !== undefined) scheduleBackground(targetUrl, true);
    },

    close() {
      closed = true;
      if (pollTimer !== undefined) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
      lifecycle.abort(new Error(`CDN syncer for ${options.channel} closed.`));
    },
  };
}
