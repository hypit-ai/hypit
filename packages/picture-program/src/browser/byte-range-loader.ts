import { isOpfsUrl, parseOpfsKey, readOpfsFileRange } from "./opfs-cache.js";

/** HTTP Range & OPFS byte-range loader with bounded per-track chunk caching. */

export const MAX_RANGE_CACHE_BYTES = 8 * 1024 * 1024;
export const GOP_READ_BYTES = 1024 * 1024;

export type ByteRangeChunk = {
  readonly start: number;
  readonly end: number;
  readonly bytes: Uint8Array;
};

export type ByteRangeCacheState = {
  readonly rangeCache: ByteRangeChunk[];
  rangeCacheBytes: number;
  prefetchingRange: boolean;
};

export type SampleByteSpan = {
  readonly offset: number;
  readonly size: number;
};

export function splitTrackUrl(trackUrl: string): { readonly fetchUrl: string; readonly streamIndex?: number } {
  const marker = "#hypit-stream=";
  const idx = trackUrl.indexOf(marker);
  if (idx < 0) return { fetchUrl: trackUrl };
  const parsed = Number(trackUrl.slice(idx + marker.length));
  const fetchUrl = trackUrl.slice(0, idx);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? { fetchUrl, streamIndex: parsed } : { fetchUrl };
}

export async function fetchRange(
  url: string,
  start: number,
  endInclusive: number,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; totalSize: number; isFull: boolean }> {
  const fetchUrl = splitTrackUrl(url).fetchUrl;
  if (isOpfsUrl(fetchUrl)) {
    signal?.throwIfAborted();
    const key = parseOpfsKey(fetchUrl);
    const hit = await readOpfsFileRange(key, start, endInclusive + 1);
    if (hit === null) {
      throw new Error(`OPFS cached media not found for ${fetchUrl}.`);
    }
    signal?.throwIfAborted();
    return {
      bytes: hit.bytes,
      totalSize: hit.totalSize,
      isFull: start === 0 && hit.bytes.byteLength === hit.totalSize,
    };
  }
  const res = await fetch(fetchUrl, {
    headers: { Range: `bytes=${start}-${endInclusive}` },
    ...(signal === undefined ? {} : { signal }),
  });
  if (res.status === 200) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { bytes, totalSize: bytes.byteLength, isFull: true };
  }
  if (res.status !== 206) {
    throw new Error(`Range fetch failed (${res.status}) for ${fetchUrl}.`);
  }
  const contentRange = res.headers.get("content-range") ?? "";
  const match = /\/(\d+)$/u.exec(contentRange);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (!match) {
    throw new Error(`Range response missing readable Content-Range header for ${url}.`);
  }
  const totalSize = Number(match[1]);
  return { bytes, totalSize, isFull: start === 0 && bytes.byteLength >= totalSize };
}

function pushRangeCacheChunk(cache: ByteRangeCacheState, chunk: ByteRangeChunk): void {
  cache.rangeCache.push(chunk);
  cache.rangeCacheBytes += chunk.bytes.byteLength;
  while (cache.rangeCacheBytes > MAX_RANGE_CACHE_BYTES && cache.rangeCache.length > 1) {
    const dropped = cache.rangeCache.shift();
    if (dropped) cache.rangeCacheBytes -= dropped.bytes.byteLength;
  }
}

export function tryReadCachedSampleBytesSync(
  cache: ByteRangeCacheState,
  fullBuffer: Uint8Array | null,
  samples: readonly SampleByteSpan[],
  startIndex: number,
  endIndex: number,
): Uint8Array[] | null {
  if (startIndex > endIndex) return [];
  if (fullBuffer !== null) {
    const out: Uint8Array[] = [];
    for (let i = startIndex; i <= endIndex; i++) {
      const s = samples[i]!;
      out.push(fullBuffer.subarray(s.offset, s.offset + s.size));
    }
    return out;
  }
  const first = samples[startIndex]!;
  const last = samples[endIndex]!;
  const reqStart = first.offset;
  const reqEnd = last.offset + last.size;
  let covering: ByteRangeChunk | undefined;
  for (const chunk of cache.rangeCache) {
    if (chunk.start <= reqStart && chunk.end >= reqEnd) {
      covering = chunk;
      break;
    }
  }
  if (!covering) return null;
  const out: Uint8Array[] = [];
  for (let i = startIndex; i <= endIndex; i++) {
    const s = samples[i]!;
    if (s.offset < covering.start || s.offset + s.size > covering.end) return null;
    const rel = s.offset - covering.start;
    out.push(covering.bytes.subarray(rel, rel + s.size));
  }
  return out;
}

export function warmByteRangeCacheAsync(
  cache: ByteRangeCacheState,
  track: { readonly url: string; readonly fileSize: number; readonly fullBuffer: Uint8Array | null; readonly samples: readonly SampleByteSpan[] },
  sampleIndex: number,
): void {
  if (track.fullBuffer !== null || cache.prefetchingRange || sampleIndex >= track.samples.length) return;
  const s = track.samples[sampleIndex]!;
  for (const chunk of cache.rangeCache) {
    if (chunk.start <= s.offset && chunk.end >= s.offset + s.size) return;
  }
  cache.prefetchingRange = true;
  const fetchEnd = Math.min(track.fileSize - 1, s.offset + GOP_READ_BYTES - 1);
  void fetchRange(track.url, s.offset, fetchEnd).then((fetched) => {
    const chunkStart = fetched.isFull ? 0 : s.offset;
    pushRangeCacheChunk(cache, {
      start: chunkStart,
      end: chunkStart + fetched.bytes.byteLength,
      bytes: fetched.bytes,
    });
  }).catch(() => undefined).finally(() => {
    cache.prefetchingRange = false;
  });
}

export async function readCachedSampleBytes(
  cache: ByteRangeCacheState,
  track: { readonly url: string; readonly fileSize: number; readonly fullBuffer: Uint8Array | null; readonly samples: readonly SampleByteSpan[] },
  startIndex: number,
  endIndex: number,
  signal?: AbortSignal,
): Promise<Uint8Array[]> {
  const sync = tryReadCachedSampleBytesSync(cache, track.fullBuffer, track.samples, startIndex, endIndex);
  if (sync !== null) return sync;

  const first = track.samples[startIndex]!;
  const last = track.samples[endIndex]!;
  const reqStart = first.offset;
  const reqEnd = last.offset + last.size;
  const fetchEnd = Math.min(track.fileSize - 1, Math.max(reqEnd - 1, reqStart + GOP_READ_BYTES - 1));
  const fetched = await fetchRange(track.url, reqStart, fetchEnd, signal);
  const chunkStart = fetched.isFull ? 0 : reqStart;
  const covering: ByteRangeChunk = {
    start: chunkStart,
    end: chunkStart + fetched.bytes.byteLength,
    bytes: fetched.bytes,
  };
  pushRangeCacheChunk(cache, covering);

  const out: Uint8Array[] = [];
  for (let i = startIndex; i <= endIndex; i++) {
    const s = track.samples[i]!;
    if (s.offset >= covering.start && s.offset + s.size <= covering.end) {
      const rel = s.offset - covering.start;
      out.push(covering.bytes.subarray(rel, rel + s.size));
    } else {
      const single = await fetchRange(track.url, s.offset, s.offset + s.size - 1, signal);
      out.push(single.isFull ? single.bytes.subarray(s.offset, s.offset + s.size) : single.bytes);
    }
  }
  return out;
}
