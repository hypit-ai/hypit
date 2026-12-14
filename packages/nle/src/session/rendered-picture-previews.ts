import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { HtmlFrameCapture, HtmlFrameExecutor, MeasureHtmlPictures } from "@hypit/picture-program/video";
import { isPicturePreviewRate, type MediaSourcePreviewBlock, type PicturePreviewRate } from "@hypit/media";
import { nleCompositionDuration, type NleComponentItem, type NleComposition, type NleProject } from "../index.js";
import { NleCompilationCache, prepareNleCompilation, prepareNleComponentPicture, type PreparedNleCompilation } from "../delivery/index.js";
import type { ProjectHost } from "@hypit/project";
import { addExactTemporalValues, compareExactTemporalValues, exactTemporalRational, exactTemporalZero,
  scaleExactTemporalValue, subtractExactTemporalValues,
  type ExactTemporalValue, type TemporalRange } from "@hypit/temporal/algebra";
import { previewCanvasExtent } from "./programme.js";
import type { PreviewWireBlock } from "./preview-wire.js";
import type { NleStudioRenderedPictureTarget } from "./protocol.js";
import { studioFrameTime } from "./timeline-time.js";

type OpenCapture = NonNullable<HtmlFrameExecutor["openCapture"]>;
type Sample = { readonly slot: number; readonly frame: number; readonly block: MediaSourcePreviewBlock };
type Subject = { readonly composition: NleComposition; readonly item?: NleComponentItem };
type PreparedPicture = {
  readonly region: { readonly width: number; readonly height: number };
  readonly constant?: boolean;
  readonly expandTemporalFrames: PreparedNleCompilation["expandTemporalFrames"];
  readonly compilePicture: PreparedNleCompilation["compilePicture"];
};
type SampleGrid = { readonly samplesPerSecond: bigint; readonly count: number; readonly firstFrame: number; sample(slot: number): Sample };
type PicturePage = {
  readonly program: ReturnType<PreparedPicture["compilePicture"]>;
  readonly ordinals: ReadonlyMap<number, number>;
  capture?: HtmlFrameCapture | undefined;
  idle?: ReturnType<typeof setTimeout> | undefined;
  closing?: Promise<void> | undefined;
};

export type RenderedPictureReadRequest = {
  readonly target: NleStudioRenderedPictureTarget;
  readonly version: string;
  readonly samplesPerSecond: PicturePreviewRate;
  readonly slot: number;
};

const cacheBudget = 128 * 1024 * 1024;
const diskCacheBudget = 256 * 1024 * 1024;
const diskSweepIntervalWrites = 48;
const pageSamples = 120;
const pageLimit = 16;
const openPageLimit = 3;
const idleMs = 90_000;

function sampleGrid(range: TemporalRange, rate: NleProject["editRate"], samplesPerSecond: bigint): SampleGrid {
  const frame = (time: ExactTemporalValue, ceil: boolean) => {
    const seconds = exactTemporalRational(time);
    const numerator = seconds.numerator * BigInt(rate.numerator);
    const denominator = seconds.denominator * BigInt(rate.denominator);
    return (numerator + (ceil ? denominator - 1n : 0n)) / denominator;
  };
  const firstFrame = frame(range.start, true);
  const lastFrame = frame(range.end, true) - 1n;
  if (lastFrame > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Picture preview exceeds the edit frame range.");
  const length = exactTemporalRational(subtractExactTemporalValues(range.end, range.start));
  const count = lastFrame < firstFrame ? 0n : (length.numerator * samplesPerSecond + length.denominator - 1n) / length.denominator;
  if (count > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Picture preview sample grid is too large.");
  const tick = (slot: number): ExactTemporalValue => addExactTemporalValues(range.start,
    { ticks: String(slot), timeBase: { numerator: 1, denominator: Number(samplesPerSecond) } });
  return {
    count: Number(count),
    samplesPerSecond,
    firstFrame: Number(firstFrame),
    sample(slot) {
      const start = tick(slot);
      const next = tick(slot + 1);
      const end = compareExactTemporalValues(next, range.end) > 0 ? range.end : next;
      const middle = addExactTemporalValues(start, scaleExactTemporalValue(subtractExactTemporalValues(end, start),
        { numerator: 1, denominator: 2 }));
      const center = frame(middle, false);
      const selected = Number(center < firstFrame ? firstFrame : center > lastFrame ? lastFrame : center);
      return { slot, frame: selected, block: { range: { start, end }, positions: [studioFrameTime(selected, rate)] } };
    },
  };
}

/**
 * Single-owner bounded cache (RAM + persistent disk) of rendered Component & Nested Composition Picture samples.
 * Memory & disk hits return immediately in parallel; only cold headless-Chromium captures serialize on `#captureQueue`.
 */
export class RenderedPicturePreviews {
  readonly #compiled = new Map<string, PreparedPicture>();
  readonly #preparing = new Map<string, Promise<PreparedPicture>>();
  readonly #pages = new Map<string, PicturePage>();
  readonly #compiledPages = new Map<string, { readonly program: PicturePage["program"]; readonly ordinals: PicturePage["ordinals"] }>();
  readonly #cache = new Map<string, Uint8Array>();
  readonly #inFlightFrames = new Map<string, Promise<Uint8Array>>();
  readonly #lifetime = new AbortController();
  #bytes = 0;
  #diskWritesSinceSweep = 0;
  #diskSweeping = false;
  #captureQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly host: ProjectHost,
    private readonly document: string,
    private readonly openCapture: OpenCapture,
    private readonly measurePictures?: MeasureHtmlPictures,
    private readonly compilationCache?: NleCompilationCache,
    private readonly persistentCacheDir?: string,
  ) {}

  #persistentFramePath(key: string, ordinal: number): string | undefined {
    if (this.persistentCacheDir === undefined) return undefined;
    return join(this.persistentCacheDir, key.slice(0, 2), `${key}-${ordinal}.png`);
  }

  #rememberFrame(frameKey: string, bytes: Uint8Array): void {
    const existing = this.#cache.get(frameKey);
    if (existing !== undefined) {
      this.#bytes -= existing.byteLength;
      this.#cache.delete(frameKey);
    }
    this.#cache.set(frameKey, bytes);
    this.#bytes += bytes.byteLength;
    for (const [id, entry] of this.#cache) {
      if (this.#bytes <= cacheBudget) break;
      if (id === frameKey) continue;
      this.#cache.delete(id);
      this.#bytes -= entry.byteLength;
    }
  }

  #scheduleDiskSweep(): void {
    if (this.persistentCacheDir === undefined || this.#diskSweeping) return;
    if (this.#diskWritesSinceSweep < diskSweepIntervalWrites) return;
    this.#diskWritesSinceSweep = 0;
    this.#diskSweeping = true;
    const root = this.persistentCacheDir;
    void (async () => {
      try {
        const buckets = await readdir(root, { withFileTypes: true }).catch(() => []);
        const entries: { readonly path: string; readonly size: number; readonly mtimeMs: number }[] = [];
        let total = 0;
        for (const bucket of buckets) {
          if (!bucket.isDirectory()) continue;
          const dir = join(root, bucket.name);
          const files = await readdir(dir, { withFileTypes: true }).catch(() => []);
          for (const file of files) {
            if (!file.isFile() || !file.name.endsWith(".png")) continue;
            const full = join(dir, file.name);
            const info = await stat(full).catch(() => undefined);
            if (info === undefined) continue;
            total += info.size;
            entries.push({ path: full, size: info.size, mtimeMs: info.mtimeMs });
          }
        }
        if (total <= diskCacheBudget) return;
        entries.sort((left, right) => left.mtimeMs - right.mtimeMs);
        const target = Math.floor(diskCacheBudget * 0.8);
        for (const entry of entries) {
          if (total <= target) break;
          await rm(entry.path, { force: true }).catch(() => undefined);
          total -= entry.size;
        }
      } finally {
        this.#diskSweeping = false;
      }
    })();
  }

  async read(
    request: RenderedPictureReadRequest,
    project: NleProject,
    subject: Subject,
    validate: () => Promise<void>,
    callerSignal: AbortSignal,
  ): Promise<readonly PreviewWireBlock[]> {
    if (!Number.isSafeInteger(request.slot) || request.slot < 0) {
      throw new Error("Picture preview slot must be a non-negative integer.");
    }
    if (!isPicturePreviewRate(request.samplesPerSecond)) {
      throw new Error("Picture preview requires a supported sampling rate.");
    }
    const signal = AbortSignal.any([this.#lifetime.signal, callerSignal, AbortSignal.timeout(60_000)]);
    signal.throwIfAborted();
    await validate();
    const { composition, item } = subject;
    const range = item === undefined
      ? { start: exactTemporalZero(), end: nleCompositionDuration(project, composition) }
      : { start: exactTemporalZero(), end: item.duration };
    const grid = sampleGrid(range, project.editRate, BigInt(request.samplesPerSecond));
    if (grid.count === 0) {
      return compareExactTemporalValues(range.end, range.start) > 0 && request.slot === 0 ? [{ range }] : [];
    }
    if (request.slot >= grid.count) return [];
    const sample = grid.sample(request.slot);
    const compilation = await this.#getPrepared(request.version, project, subject, signal);
    const bytes = await this.#readSample(compilation, project.editRate, request.version, grid, sample, signal);
    await validate();
    signal.throwIfAborted();
    return [{
      ...(compilation.constant ? { range } : sample.block),
      displayAspectRatio: compilation.region.width / compilation.region.height,
      mediaType: "image/png",
      bytes,
    }];
  }

  async #getPrepared(version: string, project: NleProject, subject: Subject, signal: AbortSignal): Promise<PreparedPicture> {
    const cached = this.#compiled.get(version);
    if (cached !== undefined) {
      this.#compiled.delete(version);
      this.#compiled.set(version, cached);
      return cached;
    }
    let pending = this.#preparing.get(version);
    if (pending === undefined) {
      pending = this.#prepare(project, subject, this.#lifetime.signal).then(prepared => {
        this.#compiled.delete(version);
        this.#compiled.set(version, prepared);
        if (this.#compiled.size > 16) this.#compiled.delete(this.#compiled.keys().next().value!);
        return prepared;
      }).finally(() => {
        if (this.#preparing.get(version) === pending) this.#preparing.delete(version);
      });
      this.#preparing.set(version, pending);
    }
    const result = await pending;
    signal.throwIfAborted();
    return result;
  }

  async #prepare(project: NleProject, { composition, item }: Subject, signal: AbortSignal): Promise<PreparedPicture> {
    const input = { host: this.host, document: this.document, snapshot: project, composition: composition.id, signal,
      measurePictures: this.measurePictures, ...(this.compilationCache === undefined ? {} : { cache: this.compilationCache }) };
    if (item === undefined) {
      const { compilePicture, expandTemporalFrames } = await prepareNleCompilation({ ...input, pictureOnly: true });
      return { compilePicture, expandTemporalFrames, region: composition.picture.canvas };
    }
    return await prepareNleComponentPicture({ ...input, item: item.id });
  }

  #closePage(page: PicturePage): Promise<void> | undefined {
    clearTimeout(page.idle);
    page.idle = undefined;
    if (page.capture !== undefined) {
      page.closing = page.capture.close();
      page.capture = undefined;
    }
    return page.closing;
  }

  async #pageFingerprint(program: PicturePage["program"]): Promise<string> {
    const resources = [...new Set([
      ...program.artifacts.filter(artifact => artifact.usage.kind !== "never").map(artifact => artifact.resource.address),
      ...program.videoSources.filter(source => source.usage.kind !== "never").map(source => source.resource.address),
    ])];
    const versions = await Promise.all(resources.map(async address => {
      const file = await stat(address, { bigint: true });
      return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":");
    }));
    return createHash("sha256").update(JSON.stringify([program, versions])).digest("hex");
  }

  async #readSample(
    compilation: PreparedPicture,
    rate: NleProject["editRate"],
    version: string,
    grid: SampleGrid,
    sample: Sample,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    signal.throwIfAborted();
    const first = compilation.constant ? 0 : Math.floor(sample.slot / pageSamples) * pageSamples;
    const requestKey = `${version}:${compilation.constant ? "constant" : grid.samplesPerSecond}:${first}`;
    let compiled = this.#compiledPages.get(requestKey);
    if (compiled === undefined) {
      const count = compilation.constant ? 1 : Math.min(pageSamples, grid.count - first);
      const firstFrame = compilation.constant ? grid.firstFrame : undefined;
      const frames = firstFrame === undefined
        ? [...new Set(Array.from({ length: count }, (_, index) => grid.sample(first + index).frame))]
        : [firstFrame];
      const compiledFrames = compilation.expandTemporalFrames(rate, frames);
      const canvas = { ...previewCanvasExtent(compilation.region, 320), background: "transparent" };
      compiled = {
        program: compilation.compilePicture({ frameRate: rate, canvas, frames: compiledFrames }),
        ordinals: new Map(compiledFrames.map((frame, index) => [frame, index])),
      };
    }
    this.#compiledPages.delete(requestKey);
    this.#compiledPages.set(requestKey, compiled);
    if (this.#compiledPages.size > 32) this.#compiledPages.delete(this.#compiledPages.keys().next().value!);

    const key = await this.#pageFingerprint(compiled.program);
    const ordinal = compilation.constant ? 0 : compiled.ordinals.get(sample.frame)!;
    const frameKey = `${key}:${ordinal}`;

    // 1. RAM cache fast path (zero queuing, zero disk I/O).
    const cached = this.#cache.get(frameKey);
    if (cached !== undefined) {
      this.#cache.delete(frameKey);
      this.#cache.set(frameKey, cached);
      return cached;
    }

    // 2. Persistent disk cache fast path (zero queuing, zero headless Chromium).
    const diskPath = this.#persistentFramePath(key, ordinal);
    if (diskPath !== undefined) {
      const bytes = await readFile(diskPath).catch(() => undefined);
      if (bytes !== undefined && bytes.byteLength > 0) {
        const now = new Date();
        void utimes(diskPath, now, now).catch(() => undefined);
        this.#rememberFrame(frameKey, bytes);
        return bytes;
      }
    }

    // 3. Cold miss: deduplicate concurrent requests and serialize Chromium capture.
    let pending = this.#inFlightFrames.get(frameKey);
    if (pending === undefined) {
      const runCapture = async (): Promise<Uint8Array> => {
        const hitAgain = this.#cache.get(frameKey);
        if (hitAgain !== undefined) return hitAgain;
        const images = await this.#capturePage(key, compiled!, [ordinal], this.#lifetime.signal);
        if (await this.#pageFingerprint(compiled!.program) !== key) {
          throw new Error("A Picture resource changed during sampling.");
        }
        const bytes = images[0]!;
        if (diskPath !== undefined) {
          await mkdir(dirname(diskPath), { recursive: true });
          const tempPath = `${diskPath}.tmp-${randomUUID()}`;
          try {
            await writeFile(tempPath, bytes, { signal: this.#lifetime.signal });
            await rename(tempPath, diskPath);
          } catch (error) {
            await rm(tempPath, { force: true }).catch(() => undefined);
            throw error;
          }
          this.#diskWritesSinceSweep += 1;
          this.#scheduleDiskSweep();
        }
        this.#rememberFrame(frameKey, bytes);
        return bytes;
      };
      const queued = this.#captureQueue.then(runCapture, runCapture);
      this.#captureQueue = queued.then(() => undefined, () => undefined);
      pending = queued.finally(() => {
        if (this.#inFlightFrames.get(frameKey) === pending) this.#inFlightFrames.delete(frameKey);
      });
      this.#inFlightFrames.set(frameKey, pending);
    }
    const result = await pending;
    signal.throwIfAborted();
    return result;
  }

  async #capturePage(key: string, compiled: Pick<PicturePage, "program" | "ordinals">,
    missing: readonly number[], signal: AbortSignal): Promise<readonly Uint8Array[]> {
    const page: PicturePage = this.#pages.get(key) ?? { ...compiled };
    this.#pages.delete(key);
    this.#pages.set(key, page);
    if (this.#pages.size > pageLimit) {
      const [oldKey, oldest] = this.#pages.entries().next().value!;
      this.#pages.delete(oldKey);
      await this.#closePage(oldest)?.catch(() => undefined);
    }
    const open = [...this.#pages.values()].filter(value => value.capture !== undefined);
    clearTimeout(page.idle);
    try {
      if (page.capture === undefined) {
        if (open.length >= openPageLimit) await this.#closePage(open[0]!)?.catch(() => undefined);
        await page.closing?.catch(() => undefined);
        page.closing = undefined;
        signal.throwIfAborted();
        const opening = new AbortController();
        const abort = () => opening.abort(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        try { page.capture = await this.openCapture({ program: page.program, picture: { alpha: "straight" } }, opening.signal); }
        finally { signal.removeEventListener("abort", abort); }
      }
      const images = await page.capture.captureFrames(missing, signal);
      if (images.length !== missing.length) throw new Error("Picture preview returned an incomplete picture batch.");
      page.idle = setTimeout(() => { void this.#closePage(page)?.catch(() => undefined); }, idleMs).unref();
      return images;
    } catch (error) {
      await this.#closePage(page)?.catch(() => undefined);
      throw error;
    }
  }

  async close(): Promise<void> {
    this.#lifetime.abort();
    await this.#captureQueue.catch(() => undefined);
    await Promise.allSettled([...this.#pages.values()].map(page => this.#closePage(page)));
    this.#cache.clear();
    this.#inFlightFrames.clear();
    this.#preparing.clear();
    this.#compiled.clear();
    this.#compiledPages.clear();
    this.#pages.clear();
    this.#bytes = 0;
  }
}
