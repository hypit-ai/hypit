import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HtmlPictureSegment, HtmlProgram } from "@hypit/picture-program";
import { NleCompilationCache } from "../delivery/index.js";
import type { ProjectHost } from "@hypit/project";
import type { ProgrammeCacheCoverage } from "./programme-transport.js";

export type PictureCacheEntryMeta = {
  readonly id: string;
  readonly bucketKey: string;
  readonly isStatic: boolean;
  readonly timeNum: string;
  readonly timeDen: string;
  readonly timeSec: number;
  readonly density: number;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  readonly mediaType: string;
  readonly file: string;
  lastUsed: number;
};

export type PictureCacheLookupQuery = {
  readonly bucketKey: string;
  readonly isStatic: boolean;
  readonly timeNum: string;
  readonly timeDen: string;
  readonly timeSec: number;
  readonly density: number;
  readonly temporalToleranceSec: number;
  readonly allowLowerDensityFallback: boolean;
};

export type PictureCacheLookupHit = {
  readonly kind: "exact" | "approx";
  readonly entry: PictureCacheEntryMeta;
  readonly address: string;
};

export type PictureCachePutInput = {
  readonly bucketKey: string;
  readonly isStatic: boolean;
  readonly timeNum: string;
  readonly timeDen: string;
  readonly timeSec: number;
  readonly density: number;
  readonly width: number;
  readonly height: number;
  readonly mediaType: string;
  readonly composition?: string;
};

type PersistedIndex = {
  readonly version: 1;
  readonly entries: readonly PictureCacheEntryMeta[];
};

const defaultMaxDiskBytes = 2 * 1024 * 1024 * 1024; // 2 GB per project
const indexFileName = "index.json";
const framesDirName = "frames";
const maxFrameFileBytes = 32 * 1024 * 1024;

function bigGcd(a: bigint, b: bigint): bigint {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b !== 0n) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a === 0n ? 1n : a;
}

function reducedRationalFrameTime(
  frame: number,
  frameRate: { readonly numerator: number; readonly denominator: number },
  outputFrames: readonly number[] | null,
): { readonly num: string; readonly den: string; readonly sec: number } {
  const pf = BigInt(outputFrames === null ? frame : (outputFrames[frame] ?? frame));
  const num = pf * BigInt(frameRate.denominator);
  const den = BigInt(frameRate.numerator);
  const g = bigGcd(num, den);
  const rn = num / g;
  const rd = den / g;
  return { num: rn.toString(), den: rd.toString(), sec: Number(rn) / Number(rd) };
}

function segmentAtFrame(segments: readonly HtmlPictureSegment[] | undefined, frame: number): HtmlPictureSegment | undefined {
  if (segments === undefined || segments.length === 0) return undefined;
  let lo = 0;
  let hi = segments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const seg = segments[mid]!;
    if (frame < seg.startFrame) hi = mid - 1;
    else if (frame >= seg.endFrameExclusive) lo = mid + 1;
    else return seg;
  }
  return undefined;
}

function fileExtensionForMediaType(mediaType: string): string {
  if (mediaType === "image/webp") return ".webp";
  if (mediaType === "image/png") return ".png";
  if (mediaType === "image/jpeg") return ".jpg";
  return ".bin";
}

function frameFileName(bucketKey: string, isStatic: boolean, timeNum: string, timeDen: string, density: number, mediaType: string): string {
  const hash = createHash("sha256")
    .update(JSON.stringify([bucketKey, isStatic ? "static" : `${timeNum}/${timeDen}`, Math.round(density * 10000)]))
    .digest("hex")
    .slice(0, 40);
  return `${hash}${fileExtensionForMediaType(mediaType)}`;
}

/**
 * ProjectHost-scoped singleton picture cache:
 * - Shares one NleCompilationCache across every Surface/Tab opened on the same ProjectHost.
 * - Persists rebuildable L2 rendered preview frames in ProjectHost.pictureCacheDirectory (OS Cache)
 *   using Segment barriers, exact rational time t, high-to-low density reuse, and Δt neighbor lookup.
 */
export class ProjectPictureCache {
  readonly compilationCache = new NleCompilationCache();
  readonly #project: ProjectHost;
  readonly #directory: string | undefined;
  readonly #maxBytes: number;
  readonly #entriesById = new Map<string, PictureCacheEntryMeta>();
  readonly #entriesByBucket = new Map<string, PictureCacheEntryMeta[]>();
  #totalBytes = 0;
  #clock = 0;
  #loaded: Promise<void> | undefined;
  #flushTimer: ReturnType<typeof setTimeout> | undefined;
  #flushing: Promise<void> | undefined;
  #flushPending = false;
  #lastBroadcastAt = 0;
  #closed = false;

  constructor(project: ProjectHost, maxBytes = defaultMaxDiskBytes) {
    this.#project = project;
    this.#directory = project.pictureCacheDirectory;
    this.#maxBytes = maxBytes;
  }

  get enabled(): boolean {
    return this.#directory !== undefined;
  }

  get directory(): string | undefined {
    return this.#directory;
  }

  async #ensureLoaded(): Promise<void> {
    if (this.#directory === undefined) return;
    this.#loaded ??= this.#loadFromDisk().catch(() => undefined);
    await this.#loaded;
  }

  async #loadFromDisk(): Promise<void> {
    const dir = this.#directory;
    if (dir === undefined) return;
    const indexPath = join(dir, indexFileName);
    const raw = await readFile(indexPath, "utf8").catch(() => undefined);
    if (raw === undefined) return;
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return; }
    if (parsed === null || typeof parsed !== "object" || (parsed as PersistedIndex).version !== 1
      || !Array.isArray((parsed as PersistedIndex).entries)) return;
    const framesDir = join(dir, framesDirName);
    for (const entry of (parsed as PersistedIndex).entries) {
      if (typeof entry?.id !== "string" || typeof entry.bucketKey !== "string" || typeof entry.file !== "string"
        || typeof entry.density !== "number" || !Number.isFinite(entry.density) || entry.density <= 0
        || typeof entry.bytes !== "number" || !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0) continue;
      if (entry.file.includes("/") || entry.file.includes("\\") || entry.file.includes("..")) continue;
      const info = await stat(join(framesDir, entry.file)).catch(() => undefined);
      if (info === undefined || !info.isFile()) continue;
      const copy: PictureCacheEntryMeta = { ...entry, bytes: info.size };
      this.#insertInMemory(copy);
      if (copy.lastUsed > this.#clock) this.#clock = copy.lastUsed;
    }
    this.#evictOverflow();
  }

  #insertInMemory(entry: PictureCacheEntryMeta): void {
    const bucket = this.#entriesByBucket.get(entry.bucketKey) ?? [];
    if (!this.#entriesByBucket.has(entry.bucketKey)) this.#entriesByBucket.set(entry.bucketKey, bucket);
    let lo = 0;
    let hi = bucket.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (bucket[mid]!.timeSec < entry.timeSec) lo = mid + 1;
      else hi = mid;
    }
    bucket.splice(lo, 0, entry);
    this.#entriesById.set(entry.id, entry);
    this.#totalBytes += entry.bytes;
  }

  #removeInMemory(entry: PictureCacheEntryMeta, deleteFile: boolean): void {
    this.#entriesById.delete(entry.id);
    this.#totalBytes = Math.max(0, this.#totalBytes - entry.bytes);
    const bucket = this.#entriesByBucket.get(entry.bucketKey);
    if (bucket !== undefined) {
      const idx = bucket.indexOf(entry);
      if (idx >= 0) bucket.splice(idx, 1);
      if (bucket.length === 0) this.#entriesByBucket.delete(entry.bucketKey);
    }
    if (deleteFile && this.#directory !== undefined) {
      void unlink(join(this.#directory, framesDirName, entry.file)).catch(() => undefined);
    }
  }

  #evictOverflow(): void {
    if (this.#totalBytes <= this.#maxBytes) return;
    const ordered = [...this.#entriesById.values()].sort((a, b) => a.lastUsed - b.lastUsed);
    for (const candidate of ordered) {
      if (this.#totalBytes <= this.#maxBytes) break;
      this.#removeInMemory(candidate, true);
    }
  }

  #scheduleFlush(): void {
    if (this.#directory === undefined || this.#closed) return;
    this.#flushPending = true;
    if (this.#flushTimer !== undefined) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = undefined;
      void this.#flushIndex();
    }, 500);
    this.#flushTimer.unref();
  }

  async #flushIndex(): Promise<void> {
    const dir = this.#directory;
    if (dir === undefined || !this.#flushPending) return;
    if (this.#flushing !== undefined) {
      await this.#flushing;
      if (!this.#flushPending) return;
    }
    this.#flushPending = false;
    const payload: PersistedIndex = { version: 1, entries: [...this.#entriesById.values()] };
    const pending = (async () => {
      await mkdir(dir, { recursive: true });
      const tmp = join(dir, `.${randomUUID()}.index.tmp`);
      const target = join(dir, indexFileName);
      try {
        await writeFile(tmp, JSON.stringify(payload), "utf8");
        await rename(tmp, target);
      } catch {
        await unlink(tmp).catch(() => undefined);
      }
    })();
    this.#flushing = pending;
    try { await pending; } finally {
      if (this.#flushing === pending) this.#flushing = undefined;
    }
  }

  #lookupInMemory(query: PictureCacheLookupQuery, touch: boolean): { readonly kind: "exact" | "approx"; readonly entry: PictureCacheEntryMeta } | undefined {
    const bucket = this.#entriesByBucket.get(query.bucketKey);
    if (bucket === undefined || bucket.length === 0) return undefined;
    const reqDensity = Math.max(0.05, Math.min(4, query.density));
    const tol = query.temporalToleranceSec > 0 ? query.temporalToleranceSec : 0;

    let hit: PictureCacheEntryMeta | undefined;
    let kind: "exact" | "approx" | undefined;

    if (query.isStatic) {
      for (const e of bucket) {
        if (e.density >= reqDensity - 1e-4) {
          if (hit === undefined || e.density < hit.density) { hit = e; kind = "exact"; }
        }
      }
      if (hit === undefined && query.allowLowerDensityFallback) {
        for (const e of bucket) {
          if (hit === undefined || e.density > hit.density) { hit = e; kind = "approx"; }
        }
      }
    } else {
      let lo = 0;
      let hi = bucket.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (bucket[mid]!.timeSec < query.timeSec - tol - 1e-7) lo = mid + 1;
        else hi = mid;
      }
      let bestExact: PictureCacheEntryMeta | undefined;
      let bestNearHigh: PictureCacheEntryMeta | undefined;
      let bestNearHighDist = Infinity;
      let bestLowerExact: PictureCacheEntryMeta | undefined;
      let bestLowerNear: PictureCacheEntryMeta | undefined;
      let bestLowerNearDist = Infinity;

      for (let i = lo; i < bucket.length; i++) {
        const e = bucket[i]!;
        if (e.timeSec > query.timeSec + tol + 1e-7) break;
        const isExactTime = e.timeNum === query.timeNum && e.timeDen === query.timeDen;
        const dist = isExactTime ? 0 : Math.abs(e.timeSec - query.timeSec);
        if (e.density >= reqDensity - 1e-4) {
          if (isExactTime) {
            if (bestExact === undefined || e.density < bestExact.density) bestExact = e;
          } else if (dist <= tol + 1e-9) {
            if (dist < bestNearHighDist - 1e-9 || (Math.abs(dist - bestNearHighDist) <= 1e-9 && (bestNearHigh === undefined || e.density < bestNearHigh.density))) {
              bestNearHigh = e;
              bestNearHighDist = dist;
            }
          }
        } else if (query.allowLowerDensityFallback) {
          if (isExactTime) {
            if (bestLowerExact === undefined || e.density > bestLowerExact.density) bestLowerExact = e;
          } else if (dist <= tol + 1e-9) {
            if (bestLowerNear === undefined || e.density > bestLowerNear.density || (e.density === bestLowerNear.density && dist < bestLowerNearDist)) {
              bestLowerNear = e;
              bestLowerNearDist = dist;
            }
          }
        }
      }
      if (bestExact !== undefined) { hit = bestExact; kind = "exact"; }
      else if (bestNearHigh !== undefined) { hit = bestNearHigh; kind = "approx"; }
      else if (bestLowerExact !== undefined) { hit = bestLowerExact; kind = "approx"; }
      else if (bestLowerNear !== undefined) { hit = bestLowerNear; kind = "approx"; }
    }

    if (hit === undefined || kind === undefined) return undefined;
    if (touch) hit.lastUsed = ++this.#clock;
    return { kind, entry: hit };
  }

  async lookup(query: PictureCacheLookupQuery): Promise<PictureCacheLookupHit | undefined> {
    if (this.#directory === undefined || this.#closed) return undefined;
    await this.#ensureLoaded();
    const res = this.#lookupInMemory(query, true);
    if (res === undefined) return undefined;
    const address = join(this.#directory, framesDirName, res.entry.file);
    const info = await stat(address).catch(() => undefined);
    if (info === undefined || !info.isFile()) {
      this.#removeInMemory(res.entry, false);
      this.#scheduleFlush();
      return undefined;
    }
    return { kind: res.kind, entry: res.entry, address };
  }

  async put(input: PictureCachePutInput, bytes: Uint8Array): Promise<void> {
    if (this.#directory === undefined || this.#closed) return;
    if (bytes.byteLength === 0 || bytes.byteLength > maxFrameFileBytes) return;
    if (!Number.isFinite(input.density) || input.density <= 0 || !Number.isSafeInteger(input.width) || input.width <= 0
      || !Number.isSafeInteger(input.height) || input.height <= 0) return;
    await this.#ensureLoaded();
    const framesDir = join(this.#directory, framesDirName);
    await mkdir(framesDir, { recursive: true });
    const file = frameFileName(input.bucketKey, input.isStatic, input.timeNum, input.timeDen, input.density, input.mediaType);
    const tmp = join(framesDir, `.${randomUUID()}.tmp`);
    const target = join(framesDir, file);
    try {
      await writeFile(tmp, bytes);
      await rename(tmp, target);
    } catch {
      await unlink(tmp).catch(() => undefined);
      return;
    }
    // Remove superseded entry at identical (time, density)
    const bucket = this.#entriesByBucket.get(input.bucketKey);
    if (bucket !== undefined) {
      for (let i = bucket.length - 1; i >= 0; i--) {
        const e = bucket[i]!;
        const sameTime = input.isStatic ? e.isStatic : (e.timeNum === input.timeNum && e.timeDen === input.timeDen);
        if (sameTime && Math.abs(e.density - input.density) < 1e-4) {
          this.#removeInMemory(e, e.file !== file);
        }
      }
    }
    const entry: PictureCacheEntryMeta = {
      id: randomUUID(),
      bucketKey: input.bucketKey,
      isStatic: input.isStatic,
      timeNum: input.isStatic ? "static" : input.timeNum,
      timeDen: input.isStatic ? "1" : input.timeDen,
      timeSec: input.isStatic ? 0 : input.timeSec,
      density: input.density,
      width: input.width,
      height: input.height,
      bytes: bytes.byteLength,
      mediaType: input.mediaType,
      file,
      lastUsed: ++this.#clock,
    };
    this.#insertInMemory(entry);
    this.#evictOverflow();
    this.#scheduleFlush();
    const now = Date.now();
    if (now - this.#lastBroadcastAt >= 300) {
      this.#lastBroadcastAt = now;
      this.#project.emitPictureCache(input.composition);
    }
  }

  async coverage(
    program: HtmlProgram,
    renditionKey: string,
    density: number,
    windowStartFrame: number,
    temporalToleranceSec?: number,
  ): Promise<ProgrammeCacheCoverage> {
    if (this.#directory === undefined || this.#closed) return { exact: [], approx: [], bytes: 0, count: 0 };
    await this.#ensureLoaded();
    const exact: [number, number][] = [];
    const approx: [number, number][] = [];
    const alpha = program.canvas.alpha ?? "opaque";
    const dt = program.frameRate.denominator / program.frameRate.numerator;
    const tol = temporalToleranceSec ?? Math.min(0.25 * dt, 0.010);
    const pushSpan = (arr: [number, number][], f: number) => {
      const prev = arr.at(-1);
      if (prev !== undefined && prev[1] === f) prev[1] = f + 1;
      else arr.push([f, f + 1]);
    };
    const segments = program.document.segments;
    for (let f = 0; f < program.frameCount; f++) {
      const seg = segmentAtFrame(segments, f);
      if (seg === undefined) continue;
      const t = reducedRationalFrameTime(f, program.frameRate, program.document.outputFrames);
      const bucketKey = `${seg.signature}|${renditionKey}|${alpha}`;
      const hit = this.#lookupInMemory({
        bucketKey,
        isStatic: seg.static,
        timeNum: t.num,
        timeDen: t.den,
        timeSec: t.sec,
        density,
        temporalToleranceSec: tol,
        allowLowerDensityFallback: true,
      }, false);
      if (hit === undefined) continue;
      const globalFrame = windowStartFrame + f;
      if (hit.kind === "exact") pushSpan(exact, globalFrame);
      else pushSpan(approx, globalFrame);
    }
    return { exact, approx, bytes: this.#totalBytes, count: this.#entriesById.size };
  }

  async clear(composition?: string): Promise<void> {
    if (this.#flushTimer !== undefined) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = undefined;
    }
    this.#flushPending = false;
    this.#entriesById.clear();
    this.#entriesByBucket.clear();
    this.#totalBytes = 0;
    if (this.#directory !== undefined) {
      await rm(this.#directory, { recursive: true, force: true }).catch(() => undefined);
    }
    this.#project.emitPictureCache(composition);
  }

  async flush(): Promise<void> {
    if (this.#flushTimer !== undefined) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = undefined;
    }
    await this.#flushIndex();
  }
}

const cachesByProject = new WeakMap<ProjectHost, ProjectPictureCache>();

/** Returns the singleton ProjectPictureCache anchored to one ProjectHost instance. */
export function projectPictureCache(project: ProjectHost): ProjectPictureCache {
  let cache = cachesByProject.get(project);
  if (cache === undefined) {
    cache = new ProjectPictureCache(project);
    cachesByProject.set(project, cache);
  }
  return cache;
}
