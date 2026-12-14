import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { filmstripSamplesPerBlock, isPicturePreviewRate, isWaveformPreviewResolution, mediaPictureExtent, mediaPreviewSampleRate, resolveMediaAudioStream, waveformPeaksPerBlock,
  type MediaSourcePreviewBlock, type MediaSourcePreviewRequest, type PicturePreviewRate, type ResolvedMedia } from "@hypit/media";
import type { MediaPosterView, MediaResourcePosterRequest } from "@hypit/media/asset/service";
import { addExactTemporalValues, compareExactTemporalValues, evaluateTemporalMap, exactTemporalRational, scaleExactTemporalValue,
  subtractExactTemporalValues, type ExactTemporalValue } from "@hypit/temporal/algebra";
import { readLocalWaveformPeaks, renderLocalMediaView } from "./derived.js";
import { pcmSampleIndex } from "./pcm-clock.js";
import { runBoundedMediaProcess } from "./process.js";
import { resolveLocalMediaToolchain, type LocalMediaToolchainOptions } from "./toolchain.js";
import { indexLocalVideoFrames, type LocalVideoFrameIndex } from "./video-frames.js";

const sampleCount = filmstripSamplesPerBlock;
const cacheBytes = 256 * 1024 * 1024;
const sourceKeyPattern = /^[0-9a-f]{64}$/u;
const posterMaxHeight = 480;
const posterMaxWidth = 1280;
const alphaPixFmtPattern = /^(?:rgba|bgra|argb|abgr|yuva|ya|gbra|pal8|ayuv)/iu;

function probeEncodedImageDimensions(bytes: Uint8Array, mediaType: string): { readonly width: number; readonly height: number } | undefined {
  if (mediaType === "image/png" && bytes.byteLength >= 24
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width > 0 && height > 0) return { width, height };
  }
  if (mediaType === "image/jpeg" && bytes.byteLength >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < bytes.byteLength) {
      if (bytes[offset] !== 0xff) { offset += 1; continue; }
      while (offset < bytes.byteLength && bytes[offset] === 0xff) offset += 1;
      if (offset >= bytes.byteLength) break;
      const marker = bytes[offset]!;
      offset += 1;
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > bytes.byteLength) break;
      const segmentLength = (bytes[offset]! << 8) | bytes[offset + 1]!;
      if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) break;
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        if (offset + 7 <= bytes.byteLength) {
          const height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!;
          const width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
          if (width > 0 && height > 0) return { width, height };
        }
        break;
      }
      offset += segmentLength;
    }
  }
  return undefined;
}

type CachedPosterMetadata = {
  readonly mediaType: string;
  readonly width?: number;
  readonly height?: number;
  readonly durationSeconds?: number;
};

type CachedBlock = MediaSourcePreviewBlock & { readonly bytes?: Uint8Array };

async function fileVersion(path: string): Promise<string> {
  const file = await stat(path, { bigint: true });
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":");
}

/** One project-local cache of fixed Media-clock samples and content-addressed posters. */
export class LocalMediaSourcePreviews {
  readonly #pending = new Map<string, Promise<CachedBlock>>();
  readonly #pendingPosters = new Map<string, Promise<MediaPosterView>>();
  readonly #indexes = new Map<string, Promise<LocalVideoFrameIndex>>();
  readonly #lifetime = new AbortController();
  #pruning: Promise<void> | undefined;
  #pruneRequested = false;

  constructor(readonly directory: string, readonly tools: LocalMediaToolchainOptions = {}) {}

  async read(media: ResolvedMedia, request: MediaSourcePreviewRequest, signal: AbortSignal): Promise<readonly CachedBlock[]> {
    signal.throwIfAborted();
    this.#lifetime.signal.throwIfAborted();
    const version = await fileVersion(media.resource.address);
    const results = request.preset === "filmstrip" ? await this.#picture(media, version, request.positions, request.samplesPerSecond ?? 2, signal)
      : await this.#waveform(media, version, request, signal);
    signal.throwIfAborted();
    if (await fileVersion(media.resource.address) !== version) throw new Error("The source changed while reading previews.");
    return results;
  }

  async #picture(media: ResolvedMedia, version: string, positions: readonly ExactTemporalValue[],
    samplesPerSecond: PicturePreviewRate, signal: AbortSignal): Promise<readonly CachedBlock[]> {
    const picture = media.interpretation.picture;
    if (picture === undefined) throw new Error("Filmstrip preview requires an accepted Picture member.");
    if (!isPicturePreviewRate(samplesPerSecond)) throw new Error("Filmstrip preview requires a supported sampling density.");
    if (positions.length < 1 || positions.length > 64) throw new Error("Filmstrip preview requires one to 64 positions.");
    const duration = media.interpretation.domain?.duration;
    const rate = picture.kind === "constant" ? 2 : samplesPerSecond;
    const blocks = new Set<number>();
    for (const position of positions) {
      const value = exactTemporalRational(position);
      if (value.numerator < 0n) throw new Error("Source preview positions must be non-negative.");
      if (picture.kind === "constant") { blocks.add(0); continue; }
      if (duration !== undefined && compareExactTemporalValues(position, duration) < 0) {
        blocks.add(Number(value.numerator * BigInt(rate) / (value.denominator * BigInt(sampleCount))));
      }
    }
    const results: CachedBlock[] = [];
    for (const block of blocks) {
      signal.throwIfAborted();
      const identity = JSON.stringify(["picture-preview-3", version, picture, duration, rate, block]);
      const key = createHash("sha256").update(identity).digest("hex");
      let job = this.#pending.get(key);
      if (job === undefined) {
        job = this.#track(key, this.#loadPicture(key, media, version, block, rate));
      }
      results.push(await job);
    }
    return results;
  }

  #track(key: string, job: Promise<CachedBlock>): Promise<CachedBlock> {
    this.#pending.set(key, job);
    void job.finally(() => this.#pending.delete(key)).catch(() => undefined);
    return job;
  }

  async #waveform(media: ResolvedMedia, version: string, request: Extract<MediaSourcePreviewRequest, { preset: "waveform" }>,
    signal: AbortSignal): Promise<readonly CachedBlock[]> {
    const audio = request.audioStream === undefined
      ? media.interpretation.audio
      : resolveMediaAudioStream(media.interpretation, request.audioStream);
    const { domain } = media.interpretation;
    if (audio === undefined || domain === undefined) throw new Error("Waveform preview requires a timed Audio member.");
    const { samplesPerPeak, blocks, audioStream } = request;
    if (!isWaveformPreviewResolution(samplesPerPeak) || blocks.length < 1 || blocks.length > 64
      || blocks.some(block => !Number.isSafeInteger(block) || block < 0)) {
      throw new Error("Waveform preview requires a Media PCM resolution and one to 64 block indices.");
    }
    const blockSamples = samplesPerPeak * waveformPeaksPerBlock;
    const sampleCount = pcmSampleIndex(domain.duration, mediaPreviewSampleRate);
    const indices = [...new Set(blocks)].filter(index => index < sampleCount / blockSamples).sort((a, b) => a - b);
    const keys = indices.map(index => createHash("sha256").update(JSON.stringify([
      "audio-preview-1", version, audio, domain.duration, samplesPerPeak, index,
    ])).digest("hex"));
    const hits = await Promise.all(keys.map(key => this.#read(join(this.directory, key), "peaks.json")));
    signal.throwIfAborted();
    const results: (CachedBlock | Promise<CachedBlock>)[] = [];
    for (let i = 0; i < indices.length;) {
      const existing = hits[i] ?? this.#pending.get(keys[i]!);
      if (existing !== undefined) {
        results.push(existing);
        i += 1;
        continue;
      }
      let end = i + 1;
      while (end < indices.length && indices[end] === indices[end - 1]! + 1 && hits[end] === undefined
        && !this.#pending.has(keys[end]!)) end += 1;
      const batch = this.#loadWaveforms(media, version, sampleCount, samplesPerPeak, indices.slice(i, end), keys.slice(i, end), audioStream);
      for (let index = i; index < end; index += 1) {
        const offset = index - i;
        results.push(this.#track(keys[index]!, batch.then(blocks => blocks[offset]!)));
      }
      i = end;
    }
    return Promise.all(results);
  }

  async #loadWaveforms(media: ResolvedMedia, version: string, totalSamples: number, samplesPerPeak: number,
    indices: readonly number[], keys: readonly string[], audioStream?: number): Promise<readonly CachedBlock[]> {
    const signal = this.#lifetime.signal;
    signal.throwIfAborted();
    const blockSamples = samplesPerPeak * waveformPeaksPerBlock;
    const pcmTime = (sample: number): ExactTemporalValue => ({
      ticks: String(sample), timeBase: { numerator: 1, denominator: mediaPreviewSampleRate },
    });
    const rangeAt = (first: number, last: number) => ({
      start: pcmTime(first * blockSamples),
      end: last >= totalSamples / blockSamples ? media.interpretation.domain!.duration : pcmTime(last * blockSamples),
    });
    const range = rangeAt(indices[0]!, indices.at(-1)! + 1);
    const envelope = await readLocalWaveformPeaks({
      media, range, samplesPerPeak, signal, tools: this.tools,
      ...(audioStream === undefined ? {} : { audioStream }),
    });
    if (await fileVersion(media.resource.address) !== version) throw new Error("The source changed while generating previews.");
    const results = await Promise.all(indices.map(async (index, offset) => {
      const firstPeak = offset * waveformPeaksPerBlock;
      const result = { range: rangeAt(index, index + 1), samplesPerPeak, bytes: Buffer.from(JSON.stringify({
        ...envelope, sampleCount: Math.min(blockSamples, envelope.sampleCount - offset * blockSamples),
        peaks: envelope.peaks.slice(firstPeak, firstPeak + waveformPeaksPerBlock),
      })) };
      await this.#store(join(this.directory, keys[offset]!), result, "peaks.json");
      return result;
    }));
    this.#schedulePrune();
    return results;
  }

  async #loadPicture(key: string, media: ResolvedMedia, version: string, block: number, rate: PicturePreviewRate): Promise<CachedBlock> {
    const signal = this.#lifetime.signal;
    signal.throwIfAborted();
    const entry = join(this.directory, key);
    const hit = await this.#read(entry, "preview.png");
    if (hit !== undefined) return hit;
    const picture = media.interpretation.picture!;
    const duration = media.interpretation.domain?.duration;
    const { widthPx, heightPx } = mediaPictureExtent(picture);
    const displayAspectRatio = widthPx / heightPx;
    const start = { ticks: String(BigInt(block) * BigInt(sampleCount)), timeBase: { numerator: 1, denominator: rate } };
    const next = addExactTemporalValues(start, { ticks: String(sampleCount), timeBase: start.timeBase });
    const range = picture.kind === "constant" ? undefined : {
      start, end: duration !== undefined && compareExactTemporalValues(duration, next) < 0 ? duration : next,
    };
    const positions = range === undefined ? undefined : Array.from({ length: sampleCount }, (_, index) => {
      const left = { ...start, ticks: String(BigInt(start.ticks) + BigInt(index)) };
      if (compareExactTemporalValues(left, range.end) >= 0) return [];
      const boundary = { ...left, ticks: String(BigInt(left.ticks) + 1n) };
      const right = compareExactTemporalValues(boundary, range.end) > 0 ? range.end : boundary;
      return [addExactTemporalValues(left, scaleExactTemporalValue(subtractExactTemporalValues(right, left),
        { numerator: 1, denominator: 2 }))];
    }).flat();
    let result: CachedBlock;
    if (positions !== undefined && picture.kind === "signal"
      && !positions.some(position => evaluateTemporalMap(picture.map, position, "after") !== undefined)) {
      result = { range: range!, positions, displayAspectRatio };
    } else {
      const rendered = await renderLocalMediaView({ media, tools: this.tools, signal,
        request: range === undefined ? { kind: "media.thumbnail", height: 384 }
          : { kind: "media.storyboard", range, frames: positions!.length, height: 384 },
        ...(positions === undefined ? {} : { storyboardPositions: positions }),
        indexVideoFrames: input => this.#index(version, input),
      });
      result = { displayAspectRatio, ...(range === undefined || positions === undefined ? {} : { range, positions }),
        ...(rendered.atlas === undefined ? {} : { atlas: rendered.atlas }), bytes: rendered.bytes };
    }
    signal.throwIfAborted();
    if (await fileVersion(media.resource.address) !== version) throw new Error("The source changed while generating previews.");
    await this.#store(entry, result, "preview.png");
    this.#schedulePrune();
    return result;
  }

  async #store(entry: string, result: CachedBlock, resource: string): Promise<void> {
    const signal = this.#lifetime.signal;
    await mkdir(this.directory, { recursive: true });
    const staged = await mkdtemp(join(this.directory, ".preview-"));
    try {
      const { bytes, ...metadata } = result;
      await writeFile(join(staged, "samples.json"), JSON.stringify({ ...metadata, hasResource: bytes !== undefined }), { signal });
      if (bytes !== undefined) await writeFile(join(staged, resource), bytes, { signal });
      signal.throwIfAborted();
      try { await rename(staged, entry); }
      catch (error) {
        if (!(error instanceof Error && "code" in error && (error.code === "EEXIST" || error.code === "ENOTEMPTY"))) throw error;
      }
    } finally { await rm(staged, { recursive: true, force: true }); }
  }

  #schedulePrune(): void {
    this.#pruneRequested = true;
    this.#pruning ??= this.#pruneAfterWrites();
  }

  async #pruneAfterWrites(): Promise<void> {
    try {
      while (this.#pruneRequested) {
        this.#pruneRequested = false;
        await this.#prune().catch(() => undefined);
      }
    } finally { this.#pruning = undefined; }
  }

  async #read(entry: string, resource: string): Promise<CachedBlock | undefined> {
    try {
      const { hasResource, ...metadata } = JSON.parse(await readFile(join(entry, "samples.json"), "utf8")) as MediaSourcePreviewBlock & { hasResource: boolean };
      const bytes = hasResource ? await readFile(join(entry, resource)) : undefined;
      const now = new Date();
      await utimes(entry, now, now).catch(() => undefined);
      return { ...metadata, ...(bytes === undefined ? {} : { bytes }) };
    } catch { return undefined; }
  }

  #index(version: string, input: Parameters<typeof indexLocalVideoFrames>[0]): Promise<LocalVideoFrameIndex> {
    const key = JSON.stringify([version, input.stream]);
    const current = this.#indexes.get(key);
    if (current !== undefined) return current;
    const job = indexLocalVideoFrames(input);
    this.#indexes.set(key, job);
    if (this.#indexes.size > 8) this.#indexes.delete(this.#indexes.keys().next().value!);
    void job.catch(() => { if (this.#indexes.get(key) === job) this.#indexes.delete(key); });
    return job;
  }

  async #prune(): Promise<void> {
    const directories = (await readdir(this.directory, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && sourceKeyPattern.test(entry.name));
    const entries = [];
    let bytes = 0;
    for (const directory of directories) {
      const path = join(this.directory, directory.name);
      const info = await stat(path).catch(() => undefined);
      if (info === undefined) continue;
      const files = await readdir(path).catch(() => []);
      const sizes = await Promise.all(files.map(file => stat(join(path, file)).catch(() => undefined)));
      const size = sizes.reduce((total, file) => total + (file?.size ?? 0), 0);
      entries.push({ path, time: info.mtimeMs, size: size + 1024 });
      bytes += size + 1024;
    }
    for (const entry of entries.sort((a, b) => a.time - b.time)) {
      if (bytes <= cacheBytes) break;
      await rm(entry.path, { recursive: true, force: true });
      bytes -= entry.size;
    }
  }

  async readPoster(media: ResolvedMedia, signal: AbortSignal): Promise<MediaPosterView> {
    signal.throwIfAborted();
    this.#lifetime.signal.throwIfAborted();
    const picture = media.interpretation.picture;
    if (picture === undefined) throw new Error("Poster preview requires an accepted Picture member.");
    const version = await fileVersion(media.resource.address);
    const duration = media.interpretation.domain?.duration;
    const identity = JSON.stringify(["media-poster-1", version, picture, duration, media.resource.mediaType]);
    const key = createHash("sha256").update(identity).digest("hex");
    let job = this.#pendingPosters.get(key);
    if (job === undefined) {
      job = this.#trackPoster(key, this.#loadMediaPoster(key, media, version));
    }
    const result = await job;
    signal.throwIfAborted();
    if (await fileVersion(media.resource.address) !== version) {
      throw new Error("The source changed while reading poster previews.");
    }
    return result;
  }

  async readResourcePoster(request: MediaResourcePosterRequest, signal: AbortSignal): Promise<MediaPosterView> {
    signal.throwIfAborted();
    this.#lifetime.signal.throwIfAborted();
    const identity = JSON.stringify(["resource-poster-1", request.cacheIdentity, request.mediaType]);
    const key = createHash("sha256").update(identity).digest("hex");
    let job = this.#pendingPosters.get(key);
    if (job === undefined) {
      job = this.#trackPoster(key, this.#loadResourcePoster(key, request));
    }
    const result = await job;
    signal.throwIfAborted();
    return result;
  }

  #trackPoster(key: string, job: Promise<MediaPosterView>): Promise<MediaPosterView> {
    this.#pendingPosters.set(key, job);
    void job.finally(() => this.#pendingPosters.delete(key)).catch(() => undefined);
    return job;
  }

  async #loadMediaPoster(key: string, media: ResolvedMedia, version: string): Promise<MediaPosterView> {
    const signal = this.#lifetime.signal;
    signal.throwIfAborted();
    const entry = join(this.directory, key);
    const hit = await this.#readPoster(entry, key);
    if (hit !== undefined) return hit;

    const picture = media.interpretation.picture!;
    const duration = media.interpretation.domain?.duration;
    const durationSeconds = duration === undefined ? undefined
      : Number(duration.ticks) * duration.timeBase.numerator / duration.timeBase.denominator;
    const extent = mediaPictureExtent(picture);

    let bytes: Uint8Array;
    let mediaType: string;
    let width: number | undefined = extent.widthPx;
    let height: number | undefined = extent.heightPx;

    if (picture.kind === "constant" && (media.resource.mediaType === "image/svg+xml" || media.resource.mediaType === "image/gif")) {
      bytes = await readFile(media.resource.address, { signal });
      mediaType = media.resource.mediaType;
    } else {
      const targetHeight = Math.min(posterMaxHeight, Math.max(16, Math.round(extent.heightPx)));
      const opaque = picture.interpretation.picture.alphaMode === "opaque";
      const rendered = await renderLocalMediaView({
        media,
        tools: this.tools,
        signal,
        request: { kind: "media.thumbnail", height: targetHeight },
        imageFormat: opaque ? "jpeg" : "png",
        indexVideoFrames: input => this.#index(version, input),
      });
      bytes = rendered.bytes;
      mediaType = rendered.mediaType;
      const dims = probeEncodedImageDimensions(bytes, mediaType);
      if (dims !== undefined) {
        width = dims.width;
        height = dims.height;
      }
    }

    signal.throwIfAborted();
    if (await fileVersion(media.resource.address) !== version) {
      throw new Error("The source changed while generating poster previews.");
    }
    const meta: CachedPosterMetadata = {
      mediaType,
      ...(width === undefined ? {} : { width }),
      ...(height === undefined ? {} : { height }),
      ...(durationSeconds === undefined || !(durationSeconds > 0) || !Number.isFinite(durationSeconds) ? {} : { durationSeconds }),
    };
    await this.#storePoster(entry, meta, bytes);
    this.#schedulePrune();
    return { ...meta, bytes, etag: key };
  }

  async #loadResourcePoster(key: string, request: MediaResourcePosterRequest): Promise<MediaPosterView> {
    const signal = this.#lifetime.signal;
    signal.throwIfAborted();
    const entry = join(this.directory, key);
    const hit = await this.#readPoster(entry, key);
    if (hit !== undefined) return hit;

    const source = await request.open();
    signal.throwIfAborted();

    if (source.mediaType === "image/svg+xml" || source.mediaType === "image/gif") {
      const chunks: Buffer[] = [];
      for await (const chunk of source.bytes) chunks.push(Buffer.from(chunk));
      signal.throwIfAborted();
      const bytes = Buffer.concat(chunks);
      const meta: CachedPosterMetadata = { mediaType: source.mediaType };
      await this.#storePoster(entry, meta, bytes);
      this.#schedulePrune();
      return { ...meta, bytes, etag: key };
    }

    const stagingDir = await mkdtemp(join(tmpdir(), "hypit-poster-src-"));
    const tempPath = join(stagingDir, "source");
    try {
      await pipeline(source.bytes, createWriteStream(tempPath, { flags: "wx" }), { signal });
      signal.throwIfAborted();
      const tools = resolveLocalMediaToolchain(this.tools);

      let hasAlpha = source.mediaType === "image/png" || source.mediaType === "image/webp" || source.mediaType === "image/avif";
      let durationSeconds: number | undefined;
      let width: number | undefined;
      let height: number | undefined;

      const probeBytes = await runBoundedMediaProcess({
        executable: tools.ffprobePath,
        argv: [
          "-hide_banner", "-v", "error", "-select_streams", "v:0",
          "-show_entries", "format=duration:stream=width,height,pix_fmt",
          "-of", "json", tempPath,
        ],
        timeoutMs: 30_000,
        maxStdoutBytes: 256 * 1024,
        signal,
      }).catch(() => undefined);
      signal.throwIfAborted();

      if (probeBytes !== undefined) {
        try {
          const parsed = JSON.parse(Buffer.from(probeBytes).toString("utf8")) as {
            readonly format?: { readonly duration?: string };
            readonly streams?: readonly { readonly width?: number; readonly height?: number; readonly pix_fmt?: string }[];
          };
          const stream = parsed.streams?.[0];
          if (typeof stream?.pix_fmt === "string" && stream.pix_fmt.length > 0) {
            hasAlpha = alphaPixFmtPattern.test(stream.pix_fmt);
          }
          if (typeof stream?.width === "number" && stream.width > 0) width = stream.width;
          if (typeof stream?.height === "number" && stream.height > 0) height = stream.height;
          if (source.mediaType.startsWith("video/") && parsed.format?.duration !== undefined) {
            const parsedDuration = Number(parsed.format.duration);
            if (Number.isFinite(parsedDuration) && parsedDuration > 0) durationSeconds = parsedDuration;
          }
        } catch { /* Fall back to mediaType heuristics. */ }
      }

      const encodeJpeg = !hasAlpha && (source.mediaType.startsWith("image/") || source.mediaType.startsWith("video/"));
      const mediaType = encodeJpeg ? "image/jpeg" : "image/png";
      const scaleFilter = `scale='min(${posterMaxWidth},iw)':'min(${posterMaxHeight},ih)':force_original_aspect_ratio=decrease:flags=lanczos,setsar=1`;
      const codecArgs = encodeJpeg
        ? ["-vcodec", "mjpeg", "-q:v", "3", "-pix_fmt", "yuvj420p"]
        : ["-vcodec", "png"];
      const bytes = await runBoundedMediaProcess({
        executable: tools.ffmpegPath,
        argv: [
          "-hide_banner", "-loglevel", "error", "-nostdin",
          "-i", tempPath,
          "-vf", scaleFilter,
          "-frames:v", "1", "-an", "-f", "image2pipe", ...codecArgs, "pipe:1",
        ],
        timeoutMs: 60_000,
        maxStdoutBytes: 16 * 1024 * 1024,
        signal,
      });
      if (bytes.byteLength === 0) throw new Error("Resource poster view produced no image.");
      const dims = probeEncodedImageDimensions(bytes, mediaType);
      if (dims !== undefined) {
        width = dims.width;
        height = dims.height;
      }
      const meta: CachedPosterMetadata = {
        mediaType,
        ...(width === undefined ? {} : { width }),
        ...(height === undefined ? {} : { height }),
        ...(durationSeconds === undefined ? {} : { durationSeconds }),
      };
      await this.#storePoster(entry, meta, bytes);
      this.#schedulePrune();
      return { ...meta, bytes, etag: key };
    } finally {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async #storePoster(entry: string, metadata: CachedPosterMetadata, bytes: Uint8Array): Promise<void> {
    const signal = this.#lifetime.signal;
    await mkdir(this.directory, { recursive: true });
    const staged = await mkdtemp(join(this.directory, ".preview-"));
    try {
      await writeFile(join(staged, "samples.json"), JSON.stringify(metadata), { signal });
      await writeFile(join(staged, "preview.bin"), bytes, { signal });
      signal.throwIfAborted();
      try { await rename(staged, entry); }
      catch (error) {
        if (!(error instanceof Error && "code" in error && (error.code === "EEXIST" || error.code === "ENOTEMPTY"))) throw error;
      }
    } finally { await rm(staged, { recursive: true, force: true }); }
  }

  async #readPoster(entry: string, etag: string): Promise<MediaPosterView | undefined> {
    let exists = false;
    try {
      const metadata = JSON.parse(await readFile(join(entry, "samples.json"), "utf8")) as Partial<CachedPosterMetadata>;
      exists = true;
      if (typeof metadata.mediaType !== "string" || !metadata.mediaType.startsWith("image/")) {
        await rm(entry, { recursive: true, force: true }).catch(() => undefined);
        return undefined;
      }
      const bytes = await readFile(join(entry, "preview.bin"));
      if (bytes.byteLength === 0) {
        await rm(entry, { recursive: true, force: true }).catch(() => undefined);
        return undefined;
      }
      const now = new Date();
      await utimes(entry, now, now).catch(() => undefined);
      return {
        mediaType: metadata.mediaType,
        ...(typeof metadata.width === "number" && metadata.width > 0 ? { width: metadata.width } : {}),
        ...(typeof metadata.height === "number" && metadata.height > 0 ? { height: metadata.height } : {}),
        ...(typeof metadata.durationSeconds === "number" && metadata.durationSeconds > 0 ? { durationSeconds: metadata.durationSeconds } : {}),
        bytes,
        etag,
      };
    } catch (error) {
      const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
      if (exists || !missing) {
        await rm(entry, { recursive: true, force: true }).catch(() => undefined);
      }
      return undefined;
    }
  }

  async close(): Promise<void> {
    this.#lifetime.abort();
    await Promise.allSettled([...this.#pending.values(), ...this.#pendingPosters.values()]);
    await this.#pruning;
    this.#indexes.clear();
  }
}
