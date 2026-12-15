import { Mp4Muxer } from "../mp4-muxer.js";
import type { PictureFrameRate, PictureOutputColorimetry } from "../types.js";
import { writeOpfsFile } from "./opfs-cache.js";

export type H264EncoderCandidate = {
  readonly config: VideoEncoderConfig;
  readonly hardware: boolean;
  readonly strategyKey: string;
  readonly label: string;
};

export type H264EncoderSelectionOptions = {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly bitrate: number;
  readonly requireHardware?: boolean;
  readonly rejectedStrategies?: ReadonlySet<string>;
  readonly signal?: AbortSignal;
};

const MAX_H264_CANDIDATE_CACHE = 32;
const h264CandidateCache = new Map<string, readonly H264EncoderCandidate[]>();
const ENCODER_DRAIN_TIMEOUT_MS = 1_000;

/**
 * Drain any already-submitted GPU-backed frames in a WebCodecs `VideoEncoder` before closing it so
 * hardware encoders (such as D3D12VideoEncodeAccelerator) finish consuming their queued SharedImage
 * mailboxes before the owning worker or GPU context tears down.
 */
export async function closeVideoEncoderSafely(
  encoder: VideoEncoder,
  configured: boolean,
): Promise<void> {
  if (encoder.state === "closed") return;
  if (configured && encoder.state === "configured" && encoder.encodeQueueSize > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        encoder.flush().catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ENCODER_DRAIN_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  try {
    if ((encoder.state as CodecState) !== "closed") encoder.close();
  } catch {
    // Ignore close errors after abort/failure.
  }
}

/**
 * Single-owner WebCodecs H.264 encoder candidate selection shared identically by
 * headless export/prerender (`visual-exporter.ts`) and foreground live segment capture
 * (`ClosedGopSegmentRecorder`).
 */
export async function selectH264EncoderCandidates(
  options: H264EncoderSelectionOptions,
): Promise<H264EncoderCandidate[]> {
  options.signal?.throwIfAborted();
  if (typeof VideoEncoder !== "function" || typeof VideoFrame !== "function") return [];
  const { width: encWidth, height: encHeight } = options;
  if (encWidth < 2 || encHeight < 2 || (encWidth & 1) !== 0 || (encHeight & 1) !== 0) {
    return [];
  }
  const canUseCache = !options.rejectedStrategies || options.rejectedStrategies.size === 0;
  const cacheKey = canUseCache
    ? `${encWidth}x${encHeight}@${Math.round(options.fps * 1000)}:${options.bitrate}:${options.requireHardware === true ? 1 : 0}`
    : "";
  if (canUseCache) {
    const cached = h264CandidateCache.get(cacheKey);
    if (cached !== undefined) return [...cached];
  }
  const pixels = encWidth * encHeight;
  const codecCandidates = pixels <= 1920 * 1080
    ? (options.fps <= 30.5 && options.bitrate <= 20_000_000
      ? ["avc1.4d4028", "avc1.640028", "avc1.42e028", "avc1.64002a", "avc1.640032"]
      : ["avc1.4d402a", "avc1.64002a", "avc1.42e02a", "avc1.640032", "avc1.640034"])
    : ["avc1.4d4033", "avc1.640033", "avc1.640034", "avc1.42e033"];

  const accelOrder: readonly { readonly accel: HardwareAcceleration; readonly hardware: boolean; readonly tag: string }[] =
    options.requireHardware === true
      ? [{ accel: "prefer-hardware", hardware: true, tag: "hw" }]
      : [
          { accel: "prefer-hardware", hardware: true, tag: "hw" },
          { accel: "prefer-software", hardware: false, tag: "sw" },
          { accel: "no-preference", hardware: false, tag: "auto" },
        ];

  const supported: H264EncoderCandidate[] = [];
  for (const tier of accelOrder) {
    let tierQualityCount = 0;
    let tierRealtimeFallback: H264EncoderCandidate | undefined;
    const vbrStrategyKey = `${tier.tag}:vbr`;
    const realtimeStrategyKey = `${tier.tag}:realtime`;
    const allowVbr = !(options.rejectedStrategies?.has(vbrStrategyKey) ?? false);
    for (const codec of codecCandidates) {
      options.signal?.throwIfAborted();
      let qualityAccepted = false;
      if (allowVbr) {
        const qualityConfig: VideoEncoderConfig = {
          codec,
          width: encWidth,
          height: encHeight,
          bitrate: options.bitrate,
          bitrateMode: "variable",
          framerate: options.fps,
          latencyMode: "quality",
          hardwareAcceleration: tier.accel,
          avc: { format: "annexb" },
        };
        try {
          const check = await VideoEncoder.isConfigSupported(qualityConfig);
          if (check.supported) {
            supported.push({
              config: qualityConfig,
              hardware: tier.hardware,
              strategyKey: vbrStrategyKey,
              label: `${tier.tag}:${codec}:quality`,
            });
            tierQualityCount += 1;
            qualityAccepted = true;
          }
        } catch {
          // Try realtime fallback / next codec candidate.
        }
      }
      if (tierRealtimeFallback === undefined && !(options.rejectedStrategies?.has(realtimeStrategyKey) ?? false)) {
        const realtimeConfig: VideoEncoderConfig = {
          codec,
          width: encWidth,
          height: encHeight,
          bitrate: options.bitrate,
          framerate: options.fps,
          latencyMode: "realtime",
          hardwareAcceleration: tier.accel,
          avc: { format: "annexb" },
        };
        try {
          const check = await VideoEncoder.isConfigSupported(realtimeConfig);
          if (check.supported) {
            tierRealtimeFallback = {
              config: realtimeConfig,
              hardware: tier.hardware,
              strategyKey: realtimeStrategyKey,
              label: `${tier.tag}:${codec}:realtime`,
            };
          }
        } catch {
          // Try next codec candidate.
        }
      }
      if (!tier.hardware && (tierQualityCount >= 1 || (!qualityAccepted && tierRealtimeFallback !== undefined))) break;
      if (tier.hardware && (allowVbr ? tierQualityCount >= 2 : tierRealtimeFallback !== undefined)) break;
    }
    if (tierRealtimeFallback !== undefined) {
      supported.push(tierRealtimeFallback);
    }
  }
  if (canUseCache && supported.length > 0) {
    h264CandidateCache.delete(cacheKey);
    h264CandidateCache.set(cacheKey, [...supported]);
    while (h264CandidateCache.size > MAX_H264_CANDIDATE_CACHE) {
      const oldest = h264CandidateCache.keys().next().value;
      if (oldest === undefined) break;
      h264CandidateCache.delete(oldest);
    }
  }
  return supported;
}

export function extractObservedColorimetry(
  metadata: EncodedVideoChunkMetadata | undefined,
  hardware: boolean,
): PictureOutputColorimetry | undefined {
  const cs = metadata?.decoderConfig?.colorSpace;
  if (cs === undefined || cs === null) return undefined;
  const rawMatrix = cs.matrix;
  if (rawMatrix === "rgb") return undefined;
  const matrix: "bt709" | "bt601" =
    rawMatrix === "smpte170m" || rawMatrix === "bt470bg" ? "bt601" : "bt709";
  const range: "limited" | "full" = hardware && cs.fullRange === true ? "full" : "limited";
  return {
    primaries: "bt709",
    transfer: "bt709",
    matrix,
    range,
    bitDepth: 8,
  };
}

/**
 * Create a CPU-backed `VideoFrame` from a tightly packed RGBA8 buffer.
 * Hardware encoders consume `"RGBA"` directly via their internal pooled staging buffers
 * (avoiding Chromium Windows D3D12/MF VEA GPU-SharedImage handle leaks); software encoders
 * that require planar YUV can opt into BT.709 limited-range `"I420"` conversion.
 */
export function createVideoFrameFromRgbaBuffer(
  rgba: Uint8Array,
  width: number,
  height: number,
  timestamp: number,
  duration: number,
  convertToI420: boolean,
  scratchHolder: { i420?: Uint8Array },
): VideoFrame {
  if (convertToI420) {
    const cw = width >> 1;
    const ch = height >> 1;
    const ySize = width * height;
    const uSize = cw * ch;
    const total = ySize + uSize * 2;
    if (scratchHolder.i420 === undefined || scratchHolder.i420.byteLength !== total) {
      scratchHolder.i420 = new Uint8Array(total);
    }
    const i420 = scratchHolder.i420;
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        const p = (row + x) * 4;
        const r = rgba[p]!;
        const g = rgba[p + 1]!;
        const b = rgba[p + 2]!;
        i420[row + x] = Math.round(16 + (0.182586 * r + 0.614231 * g + 0.062007 * b));
      }
    }
    for (let y = 0; y < ch; y++) {
      const y0 = y * 2;
      const y1 = Math.min(height - 1, y0 + 1);
      for (let x = 0; x < cw; x++) {
        const x0 = x * 2;
        const x1 = Math.min(width - 1, x0 + 1);
        const p00 = (y0 * width + x0) * 4;
        const p01 = (y0 * width + x1) * 4;
        const p10 = (y1 * width + x0) * 4;
        const p11 = (y1 * width + x1) * 4;
        const r = (rgba[p00]! + rgba[p01]! + rgba[p10]! + rgba[p11]!) * 0.25;
        const g = (rgba[p00 + 1]! + rgba[p01 + 1]! + rgba[p10 + 1]! + rgba[p11 + 1]!) * 0.25;
        const b = (rgba[p00 + 2]! + rgba[p01 + 2]! + rgba[p10 + 2]! + rgba[p11 + 2]!) * 0.25;
        const ci = y * cw + x;
        i420[ySize + ci] = Math.round(128 + (-0.100644 * r - 0.338572 * g + 0.439216 * b));
        i420[ySize + uSize + ci] = Math.round(128 + (0.439216 * r - 0.398942 * g - 0.040274 * b));
      }
    }
    return new VideoFrame(i420, {
      format: "I420",
      codedWidth: width,
      codedHeight: height,
      timestamp,
      duration,
      colorSpace: { primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: false },
    });
  }
  return new VideoFrame(rgba, {
    format: "RGBA",
    codedWidth: width,
    codedHeight: height,
    timestamp,
    duration,
  });
}

export function createVideoFrameFromCanvas(
  canvas: OffscreenCanvas,
  timestamp: number,
  duration: number,
  isReadback2d: boolean,
  scratchHolder: { i420?: Uint8Array },
): VideoFrame {
  if (isReadback2d) {
    const ctx2d = canvas.getContext("2d");
    if (ctx2d !== null) {
      const w = canvas.width;
      const h = canvas.height;
      const img = ctx2d.getImageData(0, 0, w, h);
      return createVideoFrameFromRgbaBuffer(
        new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength),
        w,
        h,
        timestamp,
        duration,
        true,
        scratchHolder,
      );
    }
  }
  return new VideoFrame(canvas, { timestamp, duration, alpha: "discard" });
}

export async function muxAnnexBFramesToMp4(input: {
  readonly width: number;
  readonly height: number;
  readonly frameRate: PictureFrameRate;
  readonly colorimetry?: PictureOutputColorimetry;
  readonly frames: readonly { readonly data: Uint8Array; readonly isKey: boolean }[];
}): Promise<Uint8Array> {
  const muxer = new Mp4Muxer({
    video: {
      width: input.width,
      height: input.height,
      frameRate: input.frameRate,
      ...(input.colorimetry === undefined ? {} : { colorimetry: input.colorimetry }),
    },
    layout: "faststart",
  });
  for (const frameItem of input.frames) {
    await muxer.addAnnexBVideoFrame({ data: frameItem.data, isKey: frameItem.isKey });
  }
  const bytes = await muxer.finalize();
  if (bytes === undefined || bytes.byteLength === 0) {
    throw new Error("MP4 muxer produced empty segment output.");
  }
  return bytes;
}

export type ClosedGopSegmentRecorderOptions = {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly frameRate: PictureFrameRate;
  readonly bitrate: number;
  readonly gopFrames: number;
  readonly frameCount: number;
  readonly opfsKey: string;
  readonly requireHardwareEncoder: boolean;
  readonly maxQueueDepth: number;
};

export type ClosedGopSegmentRecordSummary = {
  readonly bytesWritten: number;
  readonly codec: string;
  readonly hardwareEncoder: boolean;
  readonly colorimetry?: PictureOutputColorimetry;
};

/**
 * Single-owner closed-GOP H.264 MP4 segment recorder for browser OPFS.
 * Feeds rendered GPU canvases directly into WebCodecs VideoEncoder (zero CPU readback on WebGPU),
 * enforces strict monotonic frame ordering and backpressure aborting, and atomically writes
 * a faststart BT.709 MP4 to OPFS only upon complete unbroken segment completion.
 */
export class ClosedGopSegmentRecorder {
  readonly #options: ClosedGopSegmentRecorderOptions;
  readonly #selected: H264EncoderCandidate;
  readonly #encoder: VideoEncoder;
  readonly #frames: { readonly data: Uint8Array; readonly isKey: boolean }[] = [];
  readonly #i420Scratch: { i420?: Uint8Array } = {};
  #observedColorimetry: PictureOutputColorimetry | undefined;
  #lastChunkTimestamp: number | null = null;
  #encodedCount = 0;
  #submittedCount = 0;
  #failure: unknown = null;
  #aborted = false;
  #finished = false;
  #closePromise: Promise<void> | undefined;

  private constructor(
    options: ClosedGopSegmentRecorderOptions,
    selected: H264EncoderCandidate,
  ) {
    this.#options = options;
    this.#selected = selected;
    this.#encoder = new VideoEncoder({
      output: (chunk, metadata) => {
        if (this.#aborted || this.#failure !== null) return;
        if (this.#observedColorimetry === undefined) {
          this.#observedColorimetry = extractObservedColorimetry(metadata, selected.hardware);
        }
        if (this.#lastChunkTimestamp !== null && chunk.timestamp + 20 < this.#lastChunkTimestamp) {
          this.#failure = new Error("WebCodecs encoder produced non-monotonic timestamps (B-frame reordering).");
          return;
        }
        this.#lastChunkTimestamp = chunk.timestamp;
        const copy = new Uint8Array(chunk.byteLength);
        chunk.copyTo(copy);
        this.#frames.push({ data: copy, isKey: chunk.type === "key" });
        this.#encodedCount += 1;
      },
      error: (err) => {
        if (this.#failure === null) this.#failure = err;
      },
    });
    this.#encoder.configure(selected.config);
  }

  static async create(
    options: ClosedGopSegmentRecorderOptions,
    signal?: AbortSignal,
  ): Promise<ClosedGopSegmentRecorder | null> {
    signal?.throwIfAborted();
    if (options.frameCount <= 0) return null;
    const candidates = await selectH264EncoderCandidates({
      width: options.width,
      height: options.height,
      fps: options.fps,
      bitrate: options.bitrate,
      requireHardware: options.requireHardwareEncoder,
      ...(signal === undefined ? {} : { signal }),
    });
    signal?.throwIfAborted();
    if (candidates.length === 0) return null;
    for (const candidate of candidates) {
      try {
        return new ClosedGopSegmentRecorder(options, candidate);
      } catch {
        // Try next candidate.
      }
    }
    return null;
  }

  get submittedCount(): number {
    return this.#submittedCount;
  }

  get hasError(): boolean {
    return this.#aborted || this.#failure !== null;
  }

  get isHardwareEncoder(): boolean {
    return this.#selected.hardware;
  }

  frameTiming(localFrame: number): { readonly timestamp: number; readonly duration: number } {
    const timestamp = Math.round((localFrame * 1e6) / this.#options.fps);
    const nextTimestamp = Math.round(((localFrame + 1) * 1e6) / this.#options.fps);
    return { timestamp, duration: Math.max(1, nextTimestamp - timestamp) };
  }

  /**
   * Append a CPU-backed `VideoFrame` for `localFrame` (must equal `submittedCount`).
   * Takes ownership of `vf` and always closes it.
   */
  appendVideoFrame(localFrame: number, vf: VideoFrame): boolean {
    try {
      if (this.#aborted || this.#finished || this.#failure !== null) return false;
      if (localFrame !== this.#submittedCount || localFrame < 0 || localFrame >= this.#options.frameCount) return false;
      if (vf.codedWidth !== this.#options.width || vf.codedHeight !== this.#options.height) return false;
      if (this.#encoder.state !== "configured") return false;
      if (this.#encoder.encodeQueueSize > this.#options.maxQueueDepth) return false;
      const gop = Math.max(1, Math.round(this.#options.gopFrames));
      this.#encoder.encode(vf, { keyFrame: localFrame % gop === 0 });
      this.#submittedCount += 1;
      return true;
    } catch (err) {
      this.#failure = err;
      return false;
    } finally {
      try { vf.close(); } catch { /* ignore */ }
    }
  }

  /**
   * Append frame `localFrame` (must equal `submittedCount`).
   * Returns `false` if encoder backpressure, dimension mismatch, or encoder error occurred.
   */
  appendCanvasFrame(localFrame: number, canvas: OffscreenCanvas, isReadback2d: boolean): boolean {
    if (this.#aborted || this.#finished || this.#failure !== null) return false;
    if (localFrame !== this.#submittedCount || localFrame < 0 || localFrame >= this.#options.frameCount) return false;
    if (canvas.width !== this.#options.width || canvas.height !== this.#options.height) return false;
    if (this.#encoder.state !== "configured") return false;
    if (this.#encoder.encodeQueueSize > this.#options.maxQueueDepth) return false;

    const timestamp = Math.round((localFrame * 1e6) / this.#options.fps);
    const nextTimestamp = Math.round(((localFrame + 1) * 1e6) / this.#options.fps);
    const duration = Math.max(1, nextTimestamp - timestamp);
    const gop = Math.max(1, Math.round(this.#options.gopFrames));

    let vf: VideoFrame | undefined;
    try {
      vf = createVideoFrameFromCanvas(canvas, timestamp, duration, !this.#selected.hardware && isReadback2d, this.#i420Scratch);
      this.#encoder.encode(vf, { keyFrame: localFrame % gop === 0 });
      this.#submittedCount += 1;
      return true;
    } catch (err) {
      this.#failure = err;
      return false;
    } finally {
      try { vf?.close(); } catch { /* ignore */ }
    }
  }

  async finish(): Promise<ClosedGopSegmentRecordSummary> {
    if (this.#aborted) throw new DOMException("Segment capture aborted.", "AbortError");
    if (this.#finished) throw new Error("Segment recorder already finished.");
    this.#finished = true;
    try {
      if (this.#failure !== null) throw this.#failure;
      if (this.#submittedCount !== this.#options.frameCount) {
        throw new Error(`Segment recorder submitted ${this.#submittedCount} of ${this.#options.frameCount} frames.`);
      }
      if (this.#encoder.state === "configured") {
        await this.#encoder.flush();
      }
      if (this.#aborted) throw new DOMException("Segment capture aborted.", "AbortError");
      if (this.#failure !== null) throw this.#failure;
      if (this.#encodedCount !== this.#options.frameCount) {
        throw new Error(`Segment recorder encoded ${this.#encodedCount} of ${this.#options.frameCount} frames.`);
      }
      const mp4Bytes = await muxAnnexBFramesToMp4({
        width: this.#options.width,
        height: this.#options.height,
        frameRate: this.#options.frameRate,
        ...(this.#observedColorimetry === undefined ? {} : { colorimetry: this.#observedColorimetry }),
        frames: this.#frames,
      });
      if (this.#aborted) throw new DOMException("Segment capture aborted.", "AbortError");
      await writeOpfsFile(this.#options.opfsKey, mp4Bytes);
      return {
        bytesWritten: mp4Bytes.byteLength,
        codec: this.#selected.config.codec,
        hardwareEncoder: this.#selected.hardware,
        ...(this.#observedColorimetry === undefined ? {} : { colorimetry: this.#observedColorimetry }),
      };
    } finally {
      this.#frames.length = 0;
      await this.#closeEncoder();
    }
  }

  #closeEncoder(): Promise<void> {
    if (this.#closePromise === undefined) {
      this.#closePromise = closeVideoEncoderSafely(this.#encoder, true);
    }
    return this.#closePromise;
  }

  abort(): Promise<void> {
    this.#aborted = true;
    this.#frames.length = 0;
    return this.#closeEncoder();
  }
}
