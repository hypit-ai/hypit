import { Mp4Muxer } from "../mp4-muxer.js";
import type { PictureFrameRate, PictureOutputColorimetry } from "../types.js";

export type H264EncoderCandidate = {
  readonly config: VideoEncoderConfig;
  readonly hardware: boolean;
  readonly strategyKey: string;
  readonly label: string;
};

export type H264EncoderSelectionOptions = {
  readonly width: number;
  readonly height: number;
  readonly frameRate: PictureFrameRate;
  readonly bitrate: number;
  readonly preferSoftware?: boolean;
  readonly rejectedStrategies?: ReadonlySet<string>;
  readonly signal?: AbortSignal;
};

/** Exact BigInt microsecond timestamp for `frameIndex` at rational `frameRate` (half-away-from-zero). */
export function frameTimestampUs(frameIndex: number, frameRate: PictureFrameRate): number {
  const num = BigInt(frameIndex) * 1_000_000n * BigInt(frameRate.denominator);
  const den = BigInt(frameRate.numerator);
  if (den === 0n) return 0;
  return Number((num * 2n + den) / (den * 2n));
}

const MAX_H264_CANDIDATE_CACHE = 32;
const h264CandidateCache = new Map<string, readonly H264EncoderCandidate[]>();
const ENCODER_DRAIN_TIMEOUT_MS = 1_000;

/**
 * Drain any already-submitted GPU-backed frames in a WebCodecs `VideoEncoder` before closing it so
 * hardware encoders finish consuming queued SharedImage mailboxes before the owning worker tears down.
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
 * Single-owner WebCodecs H.264 encoder candidate selection for visual export and background
 * closed-GOP segment prerendering (`visual-exporter.ts`).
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
  const fps = options.frameRate.numerator / options.frameRate.denominator;
  const rateKey = `${options.frameRate.numerator}/${options.frameRate.denominator}`;
  const cacheKey = canUseCache
    ? `${encWidth}x${encHeight}@${rateKey}:${options.bitrate}:${options.preferSoftware === true ? 1 : 0}`
    : "";
  if (canUseCache) {
    const cached = h264CandidateCache.get(cacheKey);
    if (cached !== undefined) return [...cached];
  }
  const pixels = encWidth * encHeight;
  const isAtMost30Fps = BigInt(options.frameRate.numerator) <= 30n * BigInt(options.frameRate.denominator);
  const codecCandidates = pixels <= 1920 * 1080
    ? (isAtMost30Fps && options.bitrate <= 20_000_000
      ? ["avc1.4d4028", "avc1.640028", "avc1.42e028", "avc1.64002a", "avc1.640032"]
      : ["avc1.4d402a", "avc1.64002a", "avc1.42e02a", "avc1.640032", "avc1.640034"])
    : ["avc1.4d4033", "avc1.640033", "avc1.640034", "avc1.42e033"];

  const accelOrder: readonly { readonly accel: HardwareAcceleration; readonly hardware: boolean; readonly tag: string }[] =
    options.preferSoftware === true
      ? [
          { accel: "prefer-software", hardware: false, tag: "sw" },
          { accel: "no-preference", hardware: false, tag: "auto" },
          { accel: "prefer-hardware", hardware: true, tag: "hw" },
        ]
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
          framerate: fps,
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
          framerate: fps,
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
  _hardware: boolean,
): PictureOutputColorimetry | undefined {
  const cs = metadata?.decoderConfig?.colorSpace;
  if (cs === undefined || cs === null) return undefined;
  const rawMatrix = cs.matrix;
  if (rawMatrix === "rgb") return undefined;
  const matrix: "bt709" | "bt601" =
    rawMatrix === "smpte170m" || rawMatrix === "bt470bg" ? "bt601" : "bt709";
  const range: "limited" | "full" = cs.fullRange === true ? "full" : "limited";
  return {
    primaries: "bt709",
    transfer: "bt709",
    matrix,
    range,
    bitDepth: 8,
  };
}

function createI420VideoFrameFromRgba(
  rgba: Uint8Array,
  width: number,
  height: number,
  timestamp: number,
  duration: number,
  scratchHolder: { i420?: Uint8Array },
): VideoFrame {
  const cw = width >> 1;
  const ch = height >> 1;
  const ySize = width * height;
  const uSize = cw * ch;
  const total = ySize + uSize * 2;
  if (scratchHolder.i420 === undefined || scratchHolder.i420.byteLength !== total) {
    scratchHolder.i420 = new Uint8Array(total);
  }
  const i420 = scratchHolder.i420;
  const uBase = ySize;
  const vBase = ySize + uSize;
  const rowBytes = width * 4;

  // Single-pass 2x2 block conversion using exact 16-bit fixed-point ITU-R BT.709 limited-range weights.
  for (let cy = 0; cy < ch; cy += 1) {
    const y0 = cy << 1;
    const y1 = y0 + 1;
    const yRow0 = y0 * width;
    const yRow1 = y1 * width;
    const pRow0 = y0 * rowBytes;
    const pRow1 = y1 * rowBytes;
    const cRow = cy * cw;
    for (let cx = 0; cx < cw; cx += 1) {
      const x0 = cx << 1;
      const p00 = pRow0 + (x0 << 2);
      const p01 = p00 + 4;
      const p10 = pRow1 + (x0 << 2);
      const p11 = p10 + 4;

      const r00 = rgba[p00]!;
      const g00 = rgba[p00 + 1]!;
      const b00 = rgba[p00 + 2]!;
      const r01 = rgba[p01]!;
      const g01 = rgba[p01 + 1]!;
      const b01 = rgba[p01 + 2]!;
      const r10 = rgba[p10]!;
      const g10 = rgba[p10 + 1]!;
      const b10 = rgba[p10 + 2]!;
      const r11 = rgba[p11]!;
      const g11 = rgba[p11 + 1]!;
      const b11 = rgba[p11 + 2]!;

      i420[yRow0 + x0] = 16 + ((11966 * r00 + 40254 * g00 + 4064 * b00 + 32768) >> 16);
      i420[yRow0 + x0 + 1] = 16 + ((11966 * r01 + 40254 * g01 + 4064 * b01 + 32768) >> 16);
      i420[yRow1 + x0] = 16 + ((11966 * r10 + 40254 * g10 + 4064 * b10 + 32768) >> 16);
      i420[yRow1 + x0 + 1] = 16 + ((11966 * r11 + 40254 * g11 + 4064 * b11 + 32768) >> 16);

      const sr = r00 + r01 + r10 + r11;
      const sg = g00 + g01 + g10 + g11;
      const sb = b00 + b01 + b10 + b11;
      const ci = cRow + cx;
      i420[uBase + ci] = 128 + ((-1649 * sr - 5547 * sg + 7196 * sb + 32768) >> 16);
      i420[vBase + ci] = 128 + ((7196 * sr - 6536 * sg - 660 * sb + 32768) >> 16);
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
      return createI420VideoFrameFromRgba(
        new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength),
        w,
        h,
        timestamp,
        duration,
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
