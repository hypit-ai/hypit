import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { isRemuxableVideoContainer, type MediaResource } from "@hypit/media";
import type { HtmlFrameSpan, HtmlProgram, HtmlVideoSource } from "@hypit/picture-program";
import { indexLocalVideoFrames, localPictureDecodeFilters, localPictureDecoderInputArgs, localVideoFrameOrdinal, planLocalVideoFrameSeek, type LocalVideoFrameIndex } from "./media/index.js";
import { SourceFrameStore } from "./source-frame-store.js";
import type { DecodedSourceFrame, SourceFrameWindow } from "./source-frame-store.js";
import type { HtmlSourceFrameIndexReader } from "./types.js";

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const preferredSourceFramesPng = 15;
const preferredSourceFramesRgba = 45;
const preferredOutputSearch = 96;
const maximumCachedVideos = 16;
const maximumCachedTimestamps = 1_000_000;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export async function localVideoSourceVersion(address: string): Promise<string | undefined> {
  const file = await stat(address, { bigint: true }).catch(() => undefined);
  return file === undefined ? undefined : JSON.stringify([
    address, String(file.dev), String(file.ino), String(file.size), String(file.mtimeNs), String(file.ctimeNs),
  ]);
}

/** Reuse completed indexes of unchanged videos across renders by one local Executor. */
export function createHtmlSourceFrameIndexReader(): HtmlSourceFrameIndexReader {
  const cache = new Map<string, LocalVideoFrameIndex>();
  let timestamps = 0;
  return async (input, sourceVersion) => {
    input.signal?.throwIfAborted();
    if (sourceVersion === undefined) return await indexLocalVideoFrames(input);
    const key = JSON.stringify([input.ffprobePath, input.stream, sourceVersion]);
    const cached = cache.get(key);
    if (cached !== undefined) {
      cache.delete(key);
      cache.set(key, cached);
      return cached;
    }
    const indexed = await indexLocalVideoFrames(input);
    if (indexed.timestamps.length > maximumCachedTimestamps || cache.has(key)) return indexed;
    while (cache.size >= maximumCachedVideos || timestamps + indexed.timestamps.length > maximumCachedTimestamps) {
      const oldest = cache.entries().next().value!;
      cache.delete(oldest[0]);
      timestamps -= oldest[1].timestamps.length;
    }
    cache.set(key, indexed);
    timestamps += indexed.timestamps.length;
    return indexed;
  };
}

type PreparedDecoder = {
  readonly id: string;
  readonly source: HtmlVideoSource;
  readonly path: string;
  readonly metadata: LocalVideoFrameIndex;
};

type PreparedSource = {
  readonly decoder: PreparedDecoder;
  readonly outputOrdinals: ReadonlyMap<number, number>;
};

class PngFrameParser {
  readonly #chunks: Buffer[] = [];
  #totalLength = 0;

  #byteAt(offset: number): number {
    let remaining = offset;
    for (const chunk of this.#chunks) {
      if (remaining < chunk.length) return chunk[remaining]!;
      remaining -= chunk.length;
    }
    return 0;
  }

  #readUInt32BE(offset: number): number {
    return ((this.#byteAt(offset) << 24) | (this.#byteAt(offset + 1) << 16)
      | (this.#byteAt(offset + 2) << 8) | this.#byteAt(offset + 3)) >>> 0;
  }

  #matchesBytes(offset: number, expected: Uint8Array): boolean {
    for (let i = 0; i < expected.length; i += 1) {
      if (this.#byteAt(offset + i) !== expected[i]) return false;
    }
    return true;
  }

  #consume(count: number): Buffer {
    const out = Buffer.allocUnsafe(count);
    let written = 0;
    while (written < count && this.#chunks.length > 0) {
      const head = this.#chunks[0]!;
      const take = Math.min(head.length, count - written);
      head.copy(out, written, 0, take);
      written += take;
      if (take === head.length) this.#chunks.shift();
      else this.#chunks[0] = head.subarray(take);
    }
    this.#totalLength -= count;
    return out;
  }

  push(chunk: Uint8Array): Buffer[] {
    if (chunk.byteLength > 0) {
      this.#chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      this.#totalLength += chunk.byteLength;
    }
    const frames: Buffer[] = [];
    while (this.#totalLength >= pngSignature.length) {
      assert(this.#matchesBytes(0, pngSignature),
        "Prepared Source decoder emitted invalid PNG data.");
      let cursor = pngSignature.length;
      let complete = false;
      while (this.#totalLength - cursor >= 12) {
        const length = this.#readUInt32BE(cursor);
        const end = cursor + 12 + length;
        if (this.#totalLength < end) break;
        const isEnd = this.#byteAt(cursor + 4) === 0x49 && this.#byteAt(cursor + 5) === 0x45
          && this.#byteAt(cursor + 6) === 0x4e && this.#byteAt(cursor + 7) === 0x44;
        cursor = end;
        if (!isEnd) continue;
        frames.push(this.#consume(cursor));
        complete = true;
        break;
      }
      if (!complete) break;
    }
    return frames;
  }

  finish(): void {
    assert(this.#totalLength === 0, "Prepared Source decoder ended inside a PNG frame.");
  }
}

class RawRgbaFrameParser {
  readonly #frameBytes: number;
  readonly #chunks: Buffer[] = [];
  #totalLength = 0;

  constructor(frameBytes: number) {
    assert(Number.isSafeInteger(frameBytes) && frameBytes > 0, "Raw RGBA frame byte size must be positive.");
    this.#frameBytes = frameBytes;
  }

  #consume(count: number): Buffer {
    if (this.#chunks.length > 0 && this.#chunks[0]!.length === count) {
      this.#totalLength -= count;
      return this.#chunks.shift()!;
    }
    const out = Buffer.allocUnsafe(count);
    let written = 0;
    while (written < count && this.#chunks.length > 0) {
      const head = this.#chunks[0]!;
      const take = Math.min(head.length, count - written);
      head.copy(out, written, 0, take);
      written += take;
      if (take === head.length) this.#chunks.shift();
      else this.#chunks[0] = head.subarray(take);
    }
    this.#totalLength -= count;
    return out;
  }

  push(chunk: Uint8Array): Buffer[] {
    if (chunk.byteLength > 0) {
      this.#chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      this.#totalLength += chunk.byteLength;
    }
    const frames: Buffer[] = [];
    while (this.#totalLength >= this.#frameBytes) {
      frames.push(this.#consume(this.#frameBytes));
    }
    return frames;
  }

  finish(): void {
    assert(this.#totalLength === 0, "Prepared raw RGBA decoder ended inside a frame.");
  }
}

function decodedDimensions(source: HtmlVideoSource): { readonly width: number; readonly height: number } {
  const { codedWidth, codedHeight } = source.interpretation;
  return source.interpretation.rotationDegrees === 90 || source.interpretation.rotationDegrees === 270
    ? { width: codedHeight, height: codedWidth }
    : { width: codedWidth, height: codedHeight };
}

function selected(selection: readonly HtmlFrameSpan[], frame: number): boolean {
  return selection.some((span) => frame >= span.startFrame && frame < span.endFrameExclusive);
}

function decodeFilters(source: HtmlVideoSource, format: "png" | "rgba"): string {
  const picture = source.interpretation.picture;
  const rotation = source.interpretation.rotationDegrees === 0 ? ""
    : source.interpretation.rotationDegrees === 90 ? "transpose=clock,"
      : source.interpretation.rotationDegrees === 180 ? "hflip,vflip,"
        : "transpose=cclock,";
  return rotation + localPictureDecodeFilters(
    picture,
    undefined,
    format === "rgba" ? "rgba" : undefined,
    { alphaOutput: format === "png" ? "straight" : "preserve" },
  ).join(",");
}

const execFileAsync = promisify(execFile);

const DEFAULT_REMUX_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const inFlightRemuxes = new Map<string, Promise<string | undefined>>();

async function enforceRemuxCacheQuota(cacheDir: string, maxBytes = DEFAULT_REMUX_CACHE_MAX_BYTES): Promise<void> {
  try {
    const names = await readdir(cacheDir);
    const entries: { readonly path: string; readonly size: number; readonly mtimeMs: number }[] = [];
    let total = 0;
    for (const name of names) {
      if (!name.endsWith(".mp4") || name.startsWith(".")) continue;
      const fullPath = join(cacheDir, name);
      const info = await stat(fullPath).catch(() => undefined);
      if (info === undefined || !info.isFile()) continue;
      total += info.size;
      entries.push({ path: fullPath, size: info.size, mtimeMs: info.mtimeMs });
    }
    if (total <= maxBytes) return;
    const target = Math.floor(maxBytes * 0.85);
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of entries) {
      if (total <= target) break;
      await unlink(entry.path).catch(() => undefined);
      total -= entry.size;
    }
  } catch {
    // Ignore transient cache eviction errors.
  }
}

/**
 * Tier B lossless container remux: when a source video is in a non-MP4 container (e.g. MKV/TS/FLV)
 * carrying a WebCodecs-compatible H.264/HEVC stream, remux `-c:v copy` into a faststart MP4 in ~30ms
 * so Chromium can decode it zero-copy via Tier A WebCodecs instead of falling back to Tier C RGBA.
 * When `cacheDir` is provided (ApplicationHost / LocalRenderRuntime), results are shared across
 * preview, segment cache, and export (including component-private videos) with LRU eviction.
 */
export async function maybeRemuxVideoSourceToMp4(input: {
  readonly sourcePath: string;
  readonly mediaType?: string;
  readonly streamIndex: number;
  readonly destinationPath: string;
  readonly cacheDir?: string;
  readonly ffmpegPath: string;
  readonly signal?: AbortSignal;
}): Promise<string | undefined> {
  if (!isRemuxableVideoContainer(input.sourcePath, input.mediaType)) return undefined;

  let finalPath = input.destinationPath;
  if (input.cacheDir !== undefined && input.cacheDir.trim().length > 0) {
    const version = await localVideoSourceVersion(input.sourcePath);
    if (version !== undefined) {
      const key = createHash("sha256").update(`${version}\u0000${input.streamIndex}`).digest("hex").slice(0, 32);
      finalPath = join(input.cacheDir, `${key}.mp4`);
      const existing = await stat(finalPath).catch(() => undefined);
      if (existing !== undefined && existing.isFile() && existing.size > 0) {
        return finalPath;
      }
      const pending = inFlightRemuxes.get(finalPath);
      if (pending !== undefined) return await pending;
    }
  }

  const runRemux = async (): Promise<string | undefined> => {
    const targetDir = finalPath === input.destinationPath ? undefined : input.cacheDir!;
    if (targetDir !== undefined) await mkdir(targetDir, { recursive: true });
    const tempPath = targetDir === undefined
      ? finalPath
      : join(targetDir, `.${randomUUID()}.remux.tmp.mp4`);
    try {
      await execFileAsync(input.ffmpegPath, [
        "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
        "-i", input.sourcePath,
        "-map", `0:${input.streamIndex}`,
        "-c:v", "copy", "-an", "-sn", "-dn",
        "-movflags", "+faststart",
        tempPath,
      ], {
        timeout: 30_000,
        windowsHide: true,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      if (tempPath !== finalPath) {
        await rename(tempPath, finalPath);
        void enforceRemuxCacheQuota(targetDir!);
      }
      return finalPath;
    } catch {
      await unlink(tempPath).catch(() => undefined);
      return undefined;
    }
  };

  if (finalPath !== input.destinationPath) {
    const task = runRemux().finally(() => {
      if (inFlightRemuxes.get(finalPath) === task) inFlightRemuxes.delete(finalPath);
    });
    inFlightRemuxes.set(finalPath, task);
    return await task;
  }
  return await runRemux();
}

/** Resolve one cached lossless faststart MP4 remux for ProjectAssetService renditions. */
export async function remuxVideoResourceToMp4(input: {
  readonly source: MediaResource;
  readonly streamIndex: number;
  readonly cacheDir: string;
  readonly ffmpegPath: string;
  readonly signal?: AbortSignal;
}): Promise<MediaResource | undefined> {
  if (!isRemuxableVideoContainer(input.source.address, input.source.mediaType)) return undefined;
  const fallbackTarget = join(input.cacheDir, `.${randomUUID()}.remux.mp4`);
  const remuxedPath = await maybeRemuxVideoSourceToMp4({
    sourcePath: input.source.address,
    mediaType: input.source.mediaType,
    streamIndex: input.streamIndex,
    destinationPath: fallbackTarget,
    cacheDir: input.cacheDir,
    ffmpegPath: input.ffmpegPath,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  if (remuxedPath === undefined) return undefined;
  const info = await stat(remuxedPath).catch(() => undefined);
  if (info === undefined || !info.isFile() || info.size <= 0) return undefined;
  return { address: remuxedPath, mediaType: "video/mp4", size: info.size };
}

type FrameDecodeInput = {
  readonly decoder: PreparedDecoder;
  readonly window: Omit<SourceFrameWindow, "source">;
  readonly directory: string;
  readonly prefix: string;
  readonly format: "png" | "rgba";
  readonly ffmpegPath: string;
  readonly signal: AbortSignal;
};

async function* runFrameDecoder(input: FrameDecodeInput,
  seek?: NonNullable<ReturnType<typeof planLocalVideoFrameSeek>>): AsyncIterable<DecodedSourceFrame> {
  input.signal.throwIfAborted();
  const count = input.window.endFrameExclusive - input.window.startFrame;
  const selection = seek === undefined
    ? `between(n\\,${input.window.startFrame}\\,${input.window.endFrameExclusive - 1})`
    : seek.selection;
  const filters = [`select=${selection}`, ...(seek === undefined ? [] : ["showinfo"]), decodeFilters(input.decoder.source, input.format)];
  const outputArgs = input.format === "rgba"
    ? ["-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"]
    : ["-q:v", "0", "-compression_level", "1", "-f", "image2pipe", "-vcodec", "png", "pipe:1"];
  const child = spawn(input.ffmpegPath, [
    "-v", seek === undefined ? "error" : "info", ...(seek?.inputArgs ?? []),
    ...localPictureDecoderInputArgs(input.decoder.source.interpretation.picture, input.decoder.metadata.codec, input.decoder.source.streamIndex),
    "-noautorotate", "-i", input.decoder.path,
    "-map", `0:${input.decoder.source.streamIndex}`,
    "-vf", filters.join(","),
    "-fps_mode", "passthrough", "-frames:v", String(count),
    ...outputArgs,
  ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const abort = () => child.kill("SIGKILL");
  input.signal.addEventListener("abort", abort, { once: true });
  if (input.signal.aborted) abort();
  let diagnostic = "";
  let pendingLine = "";
  child.stderr.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    diagnostic = `${diagnostic}${text}`.slice(-32_000);
    if (seek === undefined) return;
    const lines = `${pendingLine}${text}`.split(/\r?\n/u);
    pendingLine = lines.pop()!;
    for (const line of lines) seek.observe(line);
  });
  const completion = new Promise<{ readonly code: number | null; readonly error?: Error }>((resolve) => {
    child.once("error", (error) => resolve({ code: null, error }));
    child.once("close", (code) => resolve({ code }));
  });
  const dims = input.format === "rgba" ? decodedDimensions(input.decoder.source) : undefined;
  const parser = input.format === "rgba"
    ? new RawRgbaFrameParser(dims!.width * dims!.height * 4)
    : new PngFrameParser();
  let ordinal = input.window.startFrame;
  const staged: DecodedSourceFrame[] = [];
  let published = 0;
  try {
    for await (const chunk of child.stdout) for (const bytes of parser.push(chunk)) {
      assert(ordinal < input.window.endFrameExclusive,
        `Prepared Source decoder emitted too many frames for ${input.decoder.source.id}.`);
      let frame: DecodedSourceFrame;
      if (input.format === "rgba") {
        frame = { frame: ordinal, buffer: bytes, width: dims!.width, height: dims!.height, bytes: bytes.byteLength };
      } else {
        const path = join(input.directory, `${input.decoder.id}-${input.prefix}-${ordinal}.png`);
        frame = { frame: ordinal, path, bytes: bytes.byteLength };
        await writeFile(path, bytes);
      }
      if (seek !== undefined) staged.push(frame);
      ordinal += 1;
      if (seek === undefined) yield frame;
    }
    parser.finish();
    const result = await completion;
    input.signal.throwIfAborted();
    if (result.error !== undefined) throw result.error;
    assert(result.code === 0, `Prepared Source decoder failed (${result.code ?? "signal"}): ${diagnostic.trim()}`);
    assert(ordinal === input.window.endFrameExclusive,
      `Prepared Source decoder produced ${ordinal - input.window.startFrame} of ${count} frames for ${input.decoder.source.id}.`);
    if (seek !== undefined) {
      assert(seek.verified(), "Seek decoder did not reproduce the indexed Source timestamps.");
      for (const frame of staged) {
        published += 1;
        yield frame;
      }
    }
  } finally {
    input.signal.removeEventListener("abort", abort);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await completion;
    await Promise.all(staged.slice(published).map(frame => frame.path === undefined ? Promise.resolve() : unlink(frame.path).catch(() => undefined)));
  }
}

async function* decodeSourceFrameWindow(input: FrameDecodeInput): AsyncIterable<DecodedSourceFrame> {
  const { startFrame, endFrameExclusive } = input.window;
  const seek = planLocalVideoFrameSeek(input.decoder.metadata,
    Array.from({ length: endFrameExclusive - startFrame }, (_, offset) => startFrame + offset));
  if (seek !== undefined) {
    try {
      yield* runFrameDecoder({ ...input, prefix: `${input.prefix}-seek` }, seek);
      return;
    } catch {
      input.signal.throwIfAborted();
    }
  }
  yield* runFrameDecoder(input);
}

function preferredWindows(source: PreparedSource, outputFrame: number, preferredCount: number): SourceFrameWindow[] {
  const frames = new Set<number>();
  for (let frame = outputFrame + 1; frame <= outputFrame + preferredOutputSearch
    && frames.size < preferredCount; frame += 1) {
    const ordinal = source.outputOrdinals.get(frame);
    if (ordinal !== undefined) frames.add(ordinal);
  }
  return [...frames].map((frame) => ({ source: source.decoder.id, startFrame: frame, endFrameExclusive: frame + 1 }));
}

function planStreamSeek(
  index: LocalVideoFrameIndex,
  startOrdinal: number,
): { readonly inputArgs: readonly string[]; readonly selectFilter: string } | undefined {
  if (!Number.isSafeInteger(startOrdinal) || startOrdinal < 48 || startOrdinal >= index.timestamps.length) return undefined;
  let low = 0;
  let high = index.keyframes.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (index.keyframes[middle]! <= startOrdinal) low = middle + 1;
    else high = middle;
  }
  const anchor = index.keyframes[low - 2];
  if (anchor === undefined || anchor < 48) return undefined;
  const targetPts = index.timestamps[startOrdinal]!;
  if (
    targetPts < -BigInt(Number.MAX_SAFE_INTEGER)
    || targetPts > BigInt(Number.MAX_SAFE_INTEGER)
    || index.timestamps[startOrdinal - 1] === targetPts
    || index.timestamps[startOrdinal + 1] === targetPts
  ) {
    return undefined;
  }
  const micros = index.timestamps[anchor]! * index.timeBase.numerator * 1_000_000n / index.timeBase.denominator;
  if (micros <= 0n) return undefined;
  const seek = `${micros / 1_000_000n}.${String(micros % 1_000_000n).padStart(6, "0")}`;
  return {
    inputArgs: ["-copyts", "-seek_timestamp", "1", "-ss", seek, "-noaccurate_seek", "-xerror", "-err_detect", "explode"],
    selectFilter: `select=gte(pts\\,${targetPts})`,
  };
}

type LiveRgbaStream = {
  readonly child: ChildProcessByStdio<null, Readable, Readable>;
  readonly iterator: AsyncIterator<Buffer>;
  readonly parser: RawRgbaFrameParser;
  readonly pending: Buffer[];
  nextOrdinal: number;
  readonly diagnostic: () => string;
  readonly completion: Promise<{ readonly code: number | null; readonly error?: Error }>;
  close(): Promise<void>;
};

/**
 * Persistent single-process sequential RGBA decoder for Tier C tracks during export/playback.
 * Keeps at most one live FFmpeg process per track (streaming with native OS pipe backpressure)
 * so 60fps->30fps frame skips or speed ramps never degenerate into per-frame FFmpeg spawns.
 */
class PersistentSequentialRgbaDecoder {
  readonly #decoder: PreparedDecoder;
  readonly #ffmpegPath: string;
  readonly #lifecycleSignal: AbortSignal;
  readonly #onSpawn: () => void;
  readonly #width: number;
  readonly #height: number;
  readonly #frameBytes: number;
  #active: LiveRgbaStream | undefined;
  #lastFrame: { readonly ordinal: number; readonly buffer: Buffer } | undefined;
  #serial: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(
    decoder: PreparedDecoder,
    ffmpegPath: string,
    lifecycleSignal: AbortSignal,
    onSpawn: () => void,
  ) {
    this.#decoder = decoder;
    this.#ffmpegPath = ffmpegPath;
    this.#lifecycleSignal = lifecycleSignal;
    this.#onSpawn = onSpawn;
    const dims = decodedDimensions(decoder.source);
    this.#width = dims.width;
    this.#height = dims.height;
    this.#frameBytes = dims.width * dims.height * 4;
  }

  get width(): number { return this.#width; }
  get height(): number { return this.#height; }

  #spawnStream(startOrdinal: number, seek?: ReturnType<typeof planStreamSeek>): LiveRgbaStream {
    this.#onSpawn();
    const baseFilter = decodeFilters(this.#decoder.source, "rgba");
    const vf = seek === undefined ? baseFilter : `${seek.selectFilter},${baseFilter}`;
    const child = spawn(this.#ffmpegPath, [
      "-v", "error",
      ...(seek?.inputArgs ?? []),
      ...localPictureDecoderInputArgs(
        this.#decoder.source.interpretation.picture,
        this.#decoder.metadata.codec,
        this.#decoder.source.streamIndex,
      ),
      "-noautorotate", "-i", this.#decoder.path,
      "-map", `0:${this.#decoder.source.streamIndex}`,
      "-vf", vf,
      "-fps_mode", "passthrough",
      "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
    ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });

    let diag = "";
    child.stderr.on("data", (chunk: Buffer) => {
      diag = `${diag}${chunk.toString("utf8")}`.slice(-16_000);
    });
    const completion = new Promise<{ readonly code: number | null; readonly error?: Error }>((resolve) => {
      child.once("error", (error) => resolve({ code: null, error }));
      child.once("close", (code) => resolve({ code }));
    });
    const parser = new RawRgbaFrameParser(this.#frameBytes);
    const iterator = child.stdout[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      child.stdout.destroy();
      child.stderr.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await completion;
    };
    return {
      child,
      iterator,
      parser,
      pending: [],
      nextOrdinal: seek === undefined ? 0 : startOrdinal,
      diagnostic: () => diag.trim(),
      completion,
      close,
    };
  }

  async #pullNext(stream: LiveRgbaStream, signal: AbortSignal): Promise<{ readonly ordinal: number; readonly buffer: Buffer }> {
    while (stream.pending.length === 0) {
      signal.throwIfAborted();
      const nextChunk = await new Promise<IteratorResult<Buffer>>((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        stream.iterator.next().then(
          (res) => { signal.removeEventListener("abort", onAbort); resolve(res); },
          (err) => { signal.removeEventListener("abort", onAbort); reject(err); },
        );
      });
      signal.throwIfAborted();
      if (nextChunk.done) {
        stream.parser.finish();
        const result = await stream.completion;
        if (result.error !== undefined) throw result.error;
        throw new Error(
          `Prepared Source sequential decoder ended early at frame ${stream.nextOrdinal} for ${this.#decoder.source.id}`
          + (stream.diagnostic().length > 0 ? `: ${stream.diagnostic()}` : "."),
        );
      }
      for (const frame of stream.parser.push(nextChunk.value)) {
        stream.pending.push(frame);
      }
    }
    const buffer = stream.pending.shift()!;
    const ordinal = stream.nextOrdinal;
    stream.nextOrdinal += 1;
    return { ordinal, buffer };
  }

  async #advanceTo(ordinal: number, signal: AbortSignal): Promise<Buffer> {
    if (this.#lastFrame !== undefined && this.#lastFrame.ordinal === ordinal) {
      return this.#lastFrame.buffer;
    }
    const canContinue = this.#active !== undefined
      && ordinal >= this.#active.nextOrdinal
      && ordinal - this.#active.nextOrdinal <= 120;
    if (!canContinue) {
      await this.#active?.close();
      this.#active = undefined;
      const seek = planStreamSeek(this.#decoder.metadata, ordinal);
      if (seek !== undefined) {
        const seekStream = this.#spawnStream(ordinal, seek);
        this.#active = seekStream;
        try {
          const frame = await this.#pullNext(seekStream, signal);
          if (frame.ordinal === ordinal) {
            this.#lastFrame = frame;
            return frame.buffer;
          }
        } catch {
          signal.throwIfAborted();
          await seekStream.close();
          if (this.#active === seekStream) this.#active = undefined;
        }
      }
      if (this.#active === undefined) {
        this.#active = this.#spawnStream(0);
      }
    }
    const stream = this.#active!;
    try {
      while (true) {
        const frame = await this.#pullNext(stream, signal);
        this.#lastFrame = frame;
        if (frame.ordinal === ordinal) return frame.buffer;
      }
    } catch (error) {
      await stream.close();
      if (this.#active === stream) this.#active = undefined;
      throw error;
    }
  }

  read(ordinal: number, requestSignal?: AbortSignal): Promise<Buffer> {
    const combined = requestSignal === undefined
      ? this.#lifecycleSignal
      : AbortSignal.any([this.#lifecycleSignal, requestSignal]);
    const op = this.#serial.then(async () => {
      if (this.#closed) throw new Error("Prepared Source sequential decoder is closed.");
      combined.throwIfAborted();
      return await this.#advanceTo(ordinal, combined);
    });
    this.#serial = op.then(() => undefined, () => undefined);
    return op;
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#serial;
    const old = this.#active;
    this.#active = undefined;
    this.#lastFrame = undefined;
    await old?.close();
  }
}

/** Request-private exact Source-frame preparation shared by every local HTML capture backend. */
export async function createPreparedSourceFrames(input: {
  readonly program: HtmlProgram;
  readonly selection: readonly HtmlFrameSpan[];
  readonly artifactPaths: ReadonlyMap<string, string>;
  readonly videoVersions?: ReadonlyMap<string, string>;
  readonly indexVideoFrames?: HtmlSourceFrameIndexReader;
  readonly lazy?: boolean;
  readonly format?: "png" | "rgba";
  readonly directory: string;
  readonly ffmpegPath: string;
  readonly ffprobePath: string;
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly read: (source: string, outputFrame: number, requestSignal?: AbortSignal) => Promise<{
    readonly stream: Readable;
    readonly size: number;
    readonly contentType: string;
    readonly width?: number;
    readonly height?: number;
    readonly release: () => Promise<void>;
  }>;
  readonly stats: () => { readonly spawns: number };
  readonly close: () => Promise<void>;
}> {
  const format = input.format ?? "png";
  const preferredCount = format === "rgba" ? preferredSourceFramesRgba : preferredSourceFramesPng;
  const maxDecodeFrames = format === "rgba" ? 60 : 16;
  const prepared = new Map<string, Promise<PreparedSource | undefined>>();
  const decodersByKey = new Map<string, PreparedDecoder>();
  const decodersById = new Map<string, PreparedDecoder>();
  const sequentialDecoders = new Map<string, PersistentSequentialRgbaDecoder>();
  const metadata = new Map<string, Promise<LocalVideoFrameIndex>>();
  const indexVideoFrames = input.indexVideoFrames ?? indexLocalVideoFrames;
  const controller = new AbortController();
  const signal = input.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, input.signal]);
  let spawns = 0;
  await mkdir(input.directory, { recursive: true });
  const sources = new Map(input.program.videoSources.map(source => [source.id, source]));
  const prepare = async (source: HtmlVideoSource): Promise<PreparedSource | undefined> => {
    signal.throwIfAborted();
    if (!source.sourceFrames.some((sample, frame) => sample !== null && selected(input.selection, frame))) return;
    const path = input.artifactPaths.get(source.resource.address);
    assert(path !== undefined, `HTML Video Source ${source.id} has no staged resource.`);
    const metadataKey = `${path}\u0000${source.streamIndex}`;
    let metadataRequest = metadata.get(metadataKey);
    if (metadataRequest === undefined) {
      const readIndex = async () => indexVideoFrames({
        ffprobePath: input.ffprobePath, address: path, stream: source.streamIndex,
        signal,
      }, input.videoVersions?.get(source.resource.address) ?? (input.lazy ? await localVideoSourceVersion(path) : undefined));
      metadataRequest = readIndex();
      metadata.set(metadataKey, metadataRequest);
    }
    const sourceMetadata = await metadataRequest;
    assert(sourceMetadata.width === source.interpretation.codedWidth
      && sourceMetadata.height === source.interpretation.codedHeight,
    `HTML Video Source ${source.id} coded extent differs from its closed interpretation.`);
    const outputOrdinals = new Map<number, number>();
    for (const [frame, sample] of source.sourceFrames.entries()) {
      if (sample === null || !selected(input.selection, frame)) continue;
      outputOrdinals.set(frame, localVideoFrameOrdinal(
        sourceMetadata, sample.position, sample.side, source.reconstruction?.kind, source.presentationStart,
      ));
    }
    if (outputOrdinals.size === 0) return;
    const decoderKey = `${metadataKey}\u0000${JSON.stringify(source.interpretation)}`;
    let decoder = decodersByKey.get(decoderKey);
    if (decoder === undefined) {
      decoder = { id: `decoded-${decodersByKey.size + 1}`, source, path, metadata: sourceMetadata };
      decodersByKey.set(decoderKey, decoder);
      decodersById.set(decoder.id, decoder);
    }
    return { decoder, outputOrdinals };
  };
  const readPrepared = (source: HtmlVideoSource) => {
    let pending = prepared.get(source.id);
    if (pending === undefined) {
      pending = prepare(source);
      prepared.set(source.id, pending);
    }
    return pending;
  };
  if (input.lazy !== true) {
    for (const source of sources.values()) await readPrepared(source);
  }

  let extraction = 0;
  const store = new SourceFrameStore({
    maxBytes: input.maxBytes,
    maxDecodeFrames,
    signal,
    decode: (source, window) => {
      const decoder = decodersById.get(source);
      assert(decoder !== undefined, `Prepared Source decoder ${source} is outside this render request.`);
      spawns += 1;
      return decodeSourceFrameWindow({ decoder, window, directory: input.directory,
        prefix: String(extraction++), format, ffmpegPath: input.ffmpegPath, signal });
    },
    remove: async (path) => { await unlink(path).catch(() => {}); },
  });

  return {
    async read(sourceId, outputFrame, requestSignal) {
      signal.throwIfAborted();
      requestSignal?.throwIfAborted();
      const requested = sources.get(sourceId);
      const source = requested === undefined ? undefined : await readPrepared(requested);
      assert(source !== undefined, `Prepared Source ${sourceId} is outside this render request.`);
      const ordinal = source.outputOrdinals.get(outputFrame);
      assert(ordinal !== undefined, `Prepared Source ${sourceId} does not contribute at frame ${outputFrame}.`);

      if (format === "rgba") {
        let seq = sequentialDecoders.get(source.decoder.id);
        if (seq === undefined) {
          seq = new PersistentSequentialRgbaDecoder(
            source.decoder,
            input.ffmpegPath,
            signal,
            () => { spawns += 1; },
          );
          sequentialDecoders.set(source.decoder.id, seq);
        }
        const buffer = await seq.read(ordinal, requestSignal);
        return {
          stream: Readable.from([buffer]),
          size: buffer.byteLength,
          contentType: "application/octet-stream",
          width: seq.width,
          height: seq.height,
          release: async () => {},
        };
      }

      const lease = await store.acquire(
        [{ source: source.decoder.id, startFrame: ordinal, endFrameExclusive: ordinal + 1 }],
        preferredWindows(source, outputFrame, preferredCount),
        requestSignal,
      );
      try {
        const entry = store.entry(source.decoder.id, ordinal);
        assert(entry !== undefined, `Prepared Source ${sourceId} did not retain frame ${ordinal}.`);
        let released = false;
        const release = async () => {
          if (released) return;
          released = true;
          lease.release();
        };
        if (entry.buffer !== undefined) {
          return {
            stream: Readable.from([entry.buffer]),
            size: entry.buffer.byteLength,
            contentType: "application/octet-stream",
            ...(entry.width === undefined ? {} : { width: entry.width }),
            ...(entry.height === undefined ? {} : { height: entry.height }),
            release,
          };
        }
        assert(entry.path !== undefined, `Prepared Source ${sourceId} frame ${ordinal} has neither buffer nor file.`);
        const information = await stat(entry.path);
        return {
          stream: createReadStream(entry.path),
          size: information.size,
          contentType: "image/png",
          release,
        };
      } catch (error) {
        lease.release();
        throw error;
      }
    },
    stats() {
      return { spawns };
    },
    async close() {
      controller.abort(new Error("Prepared Source Frame service is closed."));
      await Promise.all([
        store.close(),
        ...[...sequentialDecoders.values()].map(seq => seq.close()),
        Promise.allSettled(prepared.values()),
      ]);
      sequentialDecoders.clear();
    },
  };
}
