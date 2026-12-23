import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, link, mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseCasBlobMap, type CasBlobEntry, type CasBlobMap } from "../cas-blobs.js";
import { assertProjectRelativePath } from "../document-registry.js";

export { parseCasBlobMap, type CasBlobEntry, type CasBlobMap };

export type HydrateCasBlobsOptions = {
  readonly blobs: CasBlobMap;
  readonly blobCacheDir: string;
  readonly targetDir: string;
  readonly concurrency?: number;
  readonly timeoutMs?: number;
  readonly attempts?: number;
  readonly fetch?: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
  /** Allow replacing an existing file at targetDir/relPath (default false). */
  readonly overwrite?: boolean;
};

export type HydrateCasBlobsResult = {
  readonly total: number;
  readonly downloaded: number;
  readonly reused: number;
  readonly bytesTotal: number;
  readonly bytesDownloaded: number;
};

const inFlightBlobs = new Map<string, Promise<{ readonly cachePath: string; readonly downloaded: boolean }>>();

function safeBlobExtension(urlString: string): string {
  try {
    const pathname = urlString.startsWith("http://") || urlString.startsWith("https://") || urlString.startsWith("file://")
      ? new URL(urlString).pathname
      : urlString;
    const ext = extname(pathname).toLowerCase();
    if (/^\.[a-z0-9]{1,12}$/u.test(ext)) return ext;
  } catch {
    // Fall through to default extension.
  }
  return ".bin";
}

export function hashCasBlobMap(blobs: CasBlobMap | undefined): string {
  const hash = createHash("sha256");
  if (blobs !== undefined) {
    const keys = Object.keys(blobs).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const relPath of keys) {
      const entry = blobs[relPath]!;
      hash.update(`${relPath}\0${entry.sha256}\0${entry.bytes}\n`);
    }
  }
  return hash.digest("hex");
}

async function streamAndVerifyToTemp(
  source: NodeJS.ReadableStream,
  tempPath: string,
  expectedSha256: string,
  expectedBytes: number,
  label: string,
  signal?: AbortSignal,
): Promise<void> {
  const hash = createHash("sha256");
  let byteCount = 0;
  await mkdir(dirname(tempPath), { recursive: true });
  const writer = createWriteStream(tempPath, { flags: "wx" });
  try {
    await pipeline(
      source,
      async function* (chunks: AsyncIterable<unknown>) {
        for await (const chunk of chunks) {
          signal?.throwIfAborted();
          const buf = Buffer.isBuffer(chunk)
            ? chunk
            : chunk instanceof Uint8Array
              ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
              : Buffer.from(String(chunk));
          byteCount += buf.byteLength;
          if (byteCount > expectedBytes) {
            throw new Error(`CAS blob ${label} exceeded expected size (${expectedBytes} bytes).`);
          }
          hash.update(buf);
          yield buf;
        }
      },
      writer,
      signal === undefined ? {} : { signal },
    );
    if (byteCount !== expectedBytes) {
      throw new Error(`CAS blob ${label} size mismatch: expected ${expectedBytes} bytes, got ${byteCount}.`);
    }
    const actualSha = hash.digest("hex");
    if (actualSha !== expectedSha256) {
      throw new Error(`CAS blob ${label} SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha}.`);
    }
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function fetchBlobToCache(
  entry: CasBlobEntry,
  cachePath: string,
  options: {
    readonly fetcher: typeof globalThis.fetch;
    readonly timeoutMs: number;
    readonly attempts: number;
    readonly signal?: AbortSignal;
  },
): Promise<void> {
  const tempPath = `${cachePath}.${process.pid}.${randomUUID()}.tmp`;
  const url = entry.url;

  if (url.startsWith("file://") || isAbsolute(url)) {
    const localSource = url.startsWith("file://") ? fileURLToPath(url) : url;
    await streamAndVerifyToTemp(
      createReadStream(localSource),
      tempPath,
      entry.sha256,
      entry.bytes,
      entry.sha256.slice(0, 12),
      options.signal,
    );
    await rename(tempPath, cachePath);
    return;
  }

  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    throw new Error(`Unsupported CAS blob URL scheme: ${url}`);
  }

  const maxAttempts = Math.max(1, options.attempts);
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    options.signal?.throwIfAborted();
    try {
      const timeout = AbortSignal.timeout(options.timeoutMs);
      const effectiveSignal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
      const response = await options.fetcher(url, { signal: effectiveSignal });
      if (!response.ok) {
        throw new Error(`CAS blob download failed (HTTP ${response.status} ${response.statusText}) for ${url}.`);
      }
      if (response.body === null) {
        throw new Error(`CAS blob response had no body for ${url}.`);
      }
      const nodeStream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
      await streamAndVerifyToTemp(
        nodeStream,
        tempPath,
        entry.sha256,
        entry.bytes,
        entry.sha256.slice(0, 12),
        effectiveSignal,
      );
      await rename(tempPath, cachePath);
      return;
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      lastError = error;
      if (options.signal?.aborted) throw error;
      if (attempt + 1 < maxAttempts) {
        await new Promise(done => setTimeout(done, 300 * (attempt + 1)));
      }
    }
  }
  throw lastError;
}

export async function ensureCasBlob(
  entry: CasBlobEntry,
  blobCacheDir: string,
  options: {
    readonly fetch?: typeof globalThis.fetch;
    readonly timeoutMs?: number;
    readonly attempts?: number;
    readonly signal?: AbortSignal;
  } = {},
): Promise<{ readonly cachePath: string; readonly downloaded: boolean }> {
  options.signal?.throwIfAborted();
  const ext = safeBlobExtension(entry.url);
  const cachePath = join(blobCacheDir, entry.sha256.slice(0, 2), `${entry.sha256}${ext}`);

  const existing = await stat(cachePath).catch(() => undefined);
  if (existing !== undefined && existing.isFile() && existing.size === entry.bytes) {
    return { cachePath, downloaded: false };
  }

  const key = resolve(cachePath);
  const pending = inFlightBlobs.get(key);
  if (pending !== undefined) return await pending;

  const task = (async () => {
    const recheck = await stat(cachePath).catch(() => undefined);
    if (recheck !== undefined && recheck.isFile() && recheck.size === entry.bytes) {
      return { cachePath, downloaded: false };
    }
    await fetchBlobToCache(entry, cachePath, {
      fetcher: options.fetch ?? globalThis.fetch,
      timeoutMs: options.timeoutMs ?? 120_000,
      attempts: options.attempts ?? 2,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    return { cachePath, downloaded: true };
  })().finally(() => {
    if (inFlightBlobs.get(key) === task) inFlightBlobs.delete(key);
  });

  inFlightBlobs.set(key, task);
  return await task;
}

async function materializeBlobFile(cachePath: string, destPath: string, overwrite: boolean): Promise<void> {
  await mkdir(dirname(destPath), { recursive: true });
  if (overwrite) {
    await rm(destPath, { force: true });
  }
  try {
    await link(cachePath, destPath);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    if (code === "EXDEV" || code === "EPERM" || code === "ENOSYS" || code === "EMLINK" || code === "ENOTSUP") {
      await copyFile(cachePath, destPath);
      return;
    }
    throw error;
  }
}

export async function hydrateCasBlobs(options: HydrateCasBlobsOptions): Promise<HydrateCasBlobsResult> {
  const entries = Object.entries(options.blobs).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length === 0) {
    return { total: 0, downloaded: 0, reused: 0, bytesTotal: 0, bytesDownloaded: 0 };
  }
  const resolvedTarget = resolve(options.targetDir);
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 6, entries.length));
  const overwrite = options.overwrite === true;

  let cursor = 0;
  let downloaded = 0;
  let reused = 0;
  let bytesTotal = 0;
  let bytesDownloaded = 0;

  async function worker(): Promise<void> {
    while (cursor < entries.length) {
      options.signal?.throwIfAborted();
      const idx = cursor;
      cursor += 1;
      const [relPath, entry] = entries[idx]!;
      assertProjectRelativePath(relPath, "CAS blob destination");
      const destPath = resolve(resolvedTarget, relPath);
      const rel = relative(resolvedTarget, destPath);
      if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new Error(`CAS blob path escapes target directory: ${relPath}`);
      }
      const ensured = await ensureCasBlob(entry, options.blobCacheDir, {
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.attempts === undefined ? {} : { attempts: options.attempts }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      await materializeBlobFile(ensured.cachePath, destPath, overwrite);
      bytesTotal += entry.bytes;
      if (ensured.downloaded) {
        downloaded += 1;
        bytesDownloaded += entry.bytes;
      } else {
        reused += 1;
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return {
    total: entries.length,
    downloaded,
    reused,
    bytesTotal,
    bytesDownloaded,
  };
}
