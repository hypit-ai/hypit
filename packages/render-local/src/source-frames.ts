import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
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
  return rotation + localPictureDecodeFilters(picture, undefined, format === "rgba" ? "rgba" : undefined).join(",");
}

/**
 * Persistent sequential FFmpeg raw-RGBA stream reader with tight RAM backpressure.
 * Decodes contiguous video spans in a single FFmpeg process (~400-600 fps on Apple Silicon)
 * instead of respawning FFmpeg per 15-frame window.
 */
class SequentialRawStream {
  readonly decoder: PreparedDecoder;
  readonly width: number;
  readonly height: number;
  readonly #child: ReturnType<typeof spawn>;
  readonly #ring = new Map<number, Buffer>();
  readonly #waiters = new Map<number, Array<{ resolve: (buf: Buffer) => void; reject: (err: unknown) => void }>>();
  readonly #maxAhead = 12;
  readonly #maxRetainBehind = 4;
  #nextOrdinal: number;
  #highestConsumed: number;
  #paused = false;
  #ended = false;
  #closed = false;
  #error: unknown;
  #lastUsedAt = performance.now();

  constructor(input: {
    readonly decoder: PreparedDecoder;
    readonly startOrdinal: number;
    readonly maxOrdinalExclusive: number;
    readonly ffmpegPath: string;
    readonly signal: AbortSignal;
  }) {
    this.decoder = input.decoder;
    const dims = decodedDimensions(input.decoder.source);
    this.width = dims.width;
    this.height = dims.height;
    this.#nextOrdinal = input.startOrdinal;
    this.#highestConsumed = input.startOrdinal - 1;

    const frameBytes = dims.width * dims.height * 4;
    const filters: string[] = [];
    if (input.startOrdinal > 0) {
      filters.push(`select=gte(n\\,${input.startOrdinal})`);
    }
    filters.push(decodeFilters(input.decoder.source, "rgba"));
    const count = Math.max(1, input.maxOrdinalExclusive - input.startOrdinal);

    const child = spawn(input.ffmpegPath, [
      "-hide_banner", "-v", "error",
      ...localPictureDecoderInputArgs(input.decoder.source.interpretation.picture, input.decoder.metadata.codec, input.decoder.source.streamIndex),
      "-noautorotate", "-i", input.decoder.path,
      "-map", `0:${input.decoder.source.streamIndex}`,
      "-vf", filters.join(","),
      "-fps_mode", "passthrough", "-frames:v", String(count),
      "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
    ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    this.#child = child;

    let diagnostic = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      diagnostic = `${diagnostic}${chunk.toString("utf8")}`.slice(-8_000);
    });

    const parser = new RawRgbaFrameParser(frameBytes);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.#closed) return;
      try {
        for (const frameBuf of parser.push(chunk)) {
          const ordinal = this.#nextOrdinal++;
          this.#ring.set(ordinal, frameBuf);
          const pending = this.#waiters.get(ordinal);
          if (pending !== undefined) {
            this.#waiters.delete(ordinal);
            for (const w of pending) w.resolve(frameBuf);
          }
        }
        this.#pruneAndFlowControl();
      } catch (error) {
        this.#fail(error);
      }
    });
    child.once("error", (error) => this.#fail(error));
    child.once("close", (code) => {
      this.#ended = true;
      if (this.#closed) return;
      if (code !== 0 && this.#error === undefined) {
        this.#fail(new Error(`Sequential raw source decoder failed (${code ?? "signal"}): ${diagnostic.trim()}`));
        return;
      }
      if (this.#waiters.size > 0) {
        this.#fail(new Error(`Sequential raw source decoder ended before requested frame for ${input.decoder.source.id}.`));
      }
    });

    const onAbort = () => this.close();
    input.signal.addEventListener("abort", onAbort, { once: true });
    child.once("close", () => input.signal.removeEventListener("abort", onAbort));
  }

  get lastUsedAt(): number { return this.#lastUsedAt; }

  canServe(ordinal: number): boolean {
    if (this.#closed || this.#error !== undefined) return false;
    if (this.#ring.has(ordinal)) return true;
    if (this.#ended) return false;
    return ordinal >= this.#nextOrdinal && ordinal - this.#nextOrdinal <= 32;
  }

  read(ordinal: number, signal?: AbortSignal): Promise<Buffer> {
    this.#lastUsedAt = performance.now();
    if (this.#error !== undefined) return Promise.reject(this.#error);
    if (this.#closed) return Promise.reject(new Error("Sequential raw source stream is closed."));
    const hit = this.#ring.get(ordinal);
    if (hit !== undefined) {
      if (ordinal > this.#highestConsumed) this.#highestConsumed = ordinal;
      this.#pruneAndFlowControl();
      return Promise.resolve(hit);
    }
    if (this.#ended || ordinal < this.#nextOrdinal) {
      return Promise.reject(new Error(`Sequential stream cannot serve past frame ${ordinal}.`));
    }
    signal?.throwIfAborted();
    if (this.#paused) {
      this.#paused = false;
      this.#child.stdout?.resume();
    }
    return new Promise<Buffer>((resolve, reject) => {
      const entry = {
        resolve: (buf: Buffer) => {
          signal?.removeEventListener("abort", onAbort);
          if (ordinal > this.#highestConsumed) this.#highestConsumed = ordinal;
          this.#pruneAndFlowControl();
          resolve(buf);
        },
        reject: (err: unknown) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      };
      const onAbort = () => {
        const list = this.#waiters.get(ordinal);
        if (list !== undefined) {
          const idx = list.indexOf(entry);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) this.#waiters.delete(ordinal);
        }
        reject(signal?.reason ?? new Error("Sequential raw frame read aborted."));
      };
      const list = this.#waiters.get(ordinal) ?? [];
      list.push(entry);
      this.#waiters.set(ordinal, list);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  #pruneAndFlowControl(): void {
    const minKeep = this.#highestConsumed - this.#maxRetainBehind;
    for (const key of this.#ring.keys()) {
      if (key < minKeep && !this.#waiters.has(key)) this.#ring.delete(key);
    }
    const bufferedAhead = this.#nextOrdinal - Math.max(this.#highestConsumed, this.#nextOrdinal - this.#ring.size);
    if (!this.#paused && bufferedAhead >= this.#maxAhead && this.#waiters.size === 0) {
      this.#paused = true;
      this.#child.stdout?.pause();
    } else if (this.#paused && (bufferedAhead <= Math.floor(this.#maxAhead / 2) || this.#waiters.size > 0)) {
      this.#paused = false;
      this.#child.stdout?.resume();
    }
  }

  #fail(error: unknown): void {
    if (this.#error !== undefined) return;
    this.#error = error;
    for (const list of this.#waiters.values()) {
      for (const w of list) w.reject(error);
    }
    this.#waiters.clear();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#fail(new Error("Sequential raw source stream closed."));
    this.#ring.clear();
    if (this.#child.exitCode === null && this.#child.signalCode === null) {
      this.#child.kill("SIGKILL");
    }
  }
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
  readonly close: () => Promise<void>;
}> {
  const format = input.format ?? "png";
  const preferredCount = format === "rgba" ? preferredSourceFramesRgba : preferredSourceFramesPng;
  const maxDecodeFrames = format === "rgba" ? 60 : 16;
  const prepared = new Map<string, Promise<PreparedSource | undefined>>();
  const decodersByKey = new Map<string, PreparedDecoder>();
  const decodersById = new Map<string, PreparedDecoder>();
  const metadata = new Map<string, Promise<LocalVideoFrameIndex>>();
  const indexVideoFrames = input.indexVideoFrames ?? indexLocalVideoFrames;
  const controller = new AbortController();
  const signal = input.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, input.signal]);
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

  // Fast sequential raw-RGBA stream pool for video export (up to 3 concurrent streams per video source).
  const maxStreamsPerDecoder = 3;
  const rawStreams = new Map<string, SequentialRawStream[]>();
  const decoderMaxOrdinal = new Map<string, number>();
  if (format === "rgba" && input.lazy !== true) {
    for (const pending of prepared.values()) {
      const source = await pending;
      if (source === undefined) continue;
      let maxOrd = decoderMaxOrdinal.get(source.decoder.id) ?? 0;
      for (const ord of source.outputOrdinals.values()) {
        if (ord + 1 > maxOrd) maxOrd = ord + 1;
      }
      decoderMaxOrdinal.set(source.decoder.id, maxOrd);
    }
  }

  let extraction = 0;
  const store = new SourceFrameStore({
    maxBytes: input.maxBytes,
    maxDecodeFrames,
    signal,
    decode: (source, window) => {
      const decoder = decodersById.get(source);
      assert(decoder !== undefined, `Prepared Source decoder ${source} is outside this render request.`);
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

      if (format === "rgba" && input.lazy !== true) {
        const list = rawStreams.get(source.decoder.id) ?? [];
        rawStreams.set(source.decoder.id, list);
        let stream = list.find(candidate => candidate.canServe(ordinal));
        if (stream === undefined) {
          if (list.length >= maxStreamsPerDecoder) {
            list.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
            list.shift()?.close();
          }
          const maxOrd = Math.max(ordinal + 1, decoderMaxOrdinal.get(source.decoder.id) ?? (ordinal + 1));
          stream = new SequentialRawStream({
            decoder: source.decoder,
            startOrdinal: ordinal,
            maxOrdinalExclusive: maxOrd,
            ffmpegPath: input.ffmpegPath,
            signal,
          });
          list.push(stream);
        }
        const readSignal = requestSignal === undefined ? signal : AbortSignal.any([signal, requestSignal]);
        const buffer = await stream.read(ordinal, readSignal);
        return {
          stream: Readable.from([buffer]),
          size: buffer.byteLength,
          contentType: "application/octet-stream",
          width: stream.width,
          height: stream.height,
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
    async close() {
      controller.abort(new Error("Prepared Source Frame service is closed."));
      for (const list of rawStreams.values()) {
        for (const stream of list) stream.close();
      }
      rawStreams.clear();
      await Promise.all([store.close(), Promise.allSettled(prepared.values())]);
    },
  };
}
