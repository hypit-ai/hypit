import { computeContactSheetGeometry, ContactSheetPageBuffer } from "../contact-sheet.js";
import { Mp4Muxer } from "../mp4-muxer.js";
import type { PictureOutputColorimetry } from "../types.js";
import type {
  PictureWorkerExportRequest,
  PictureWorkerExportResult,
  PictureWorkerStillExportRequest,
  PictureWorkerStillExportResult,
  PictureWorkerTimings,
} from "../worker-protocol.js";
import { writeOpfsFile } from "./opfs-cache.js";

export type BrowserVisualExportSink = "encoded-h264" | "raw-rgba";
export type BrowserVisualExportRequest = PictureWorkerExportRequest;
export type BrowserVisualExportTimings = PictureWorkerTimings;
export type BrowserVisualExportResult = PictureWorkerExportResult;
export type BrowserStillExportRequest = PictureWorkerStillExportRequest;
export type BrowserStillExportResult = PictureWorkerStillExportResult;

export type BrowserCanvasRenderResult = {
  readonly canvas: OffscreenCanvas;
  readonly isReadback2d?: boolean;
  readonly decodeMs: number;
  readonly renderMs: number;
};

export type BrowserPackRenderResult = {
  readonly decodeMs: number;
  readonly renderMs: number;
};

export type BrowserVisualExportDeps = {
  readonly renderFrameToCanvas: (
    frame: number,
    signal: AbortSignal,
    nextPrefetchFrame?: number,
    packedAlpha?: "vertical-stack",
  ) => Promise<BrowserCanvasRenderResult>;
  readonly renderFrameToPackSlot: (
    frame: number,
    slot: 0 | 1,
    alpha: "opaque" | "straight",
    background: string | undefined,
    allowRecover: boolean,
    signal: AbortSignal,
    nextPrefetchFrame?: number,
  ) => Promise<BrowserPackRenderResult>;
  readonly readPackedSlot: (
    slot: 0 | 1,
    dst: Uint8Array,
    signal: AbortSignal,
  ) => Promise<number>;
  readonly discardPackedSlot: (slot: 0 | 1) => void;
  readonly clearPrefetch?: () => void;
  readonly getStaticSignature: (frame: number) => string | null;
  readonly resetDecodeStats?: () => void;
  readonly getDecodeStats?: () => {
    readonly decoderResets: number;
    readonly decoderMode: "hw" | "sw" | "mixed" | "none";
    readonly peakInFlightSurfaces: number;
  };
  readonly resetRenderStats?: () => void;
  readonly getRenderStats?: () => {
    readonly leafRasterizations: number;
    readonly float16Surfaces?: number;
    readonly canvasInputCpuReadbacks?: number;
    readonly peakWebGlCanvasContexts?: number;
    readonly temporalShutterFastDraws?: number;
    readonly temporalShutterBypassed?: number;
    readonly temporalInvariantHits?: number;
    readonly space3dFastDraws?: number;
    readonly space3dBspDraws?: number;
    readonly fusedColorTransferPasses?: number;
    readonly fusedClearPasses?: number;
    readonly directSurfaceHandoffs?: number;
    readonly builtinEvaluatorCalls?: number;
  };
};

/**
 * Browser visual export driver supporting two orthogonal output sinks over the
 * unified frame preparation, 1-frame decode prefetch, and static-frame reuse loop:
 * - `encoded-h264`: zero-copy `new VideoFrame(canvas)` -> WebCodecs VideoEncoder Annex-B stream
 * - `raw-rgba`: GPU unpremultiply pack pass -> double-buffered WebGPU staging readback ->
 *   streaming raw RGBA frames (with zero-body static-frame repeat signals) straight to FFmpeg.
 */
export function createBrowserVisualExporter(deps: BrowserVisualExportDeps) {
  const MAX_ENCODE_QUEUE = 6;
  const MAX_DOUBLE_BUFFER = 2;
  const MAX_INFLIGHT_H264_BYTES = 16 * 1024 * 1024;
  const CHUNK_BATCH_BYTES = 512 * 1024;
  const CHUNK_BATCH_FRAMES = 16;
  const RAW_BUFFER_POOL_SIZE = 3;
  const MAX_INFLIGHT_RAW_UPLOADS = 2;
  const RAW_STATIC_REPEAT_FLUSH = 16;

  type EncodedH264Request = Extract<BrowserVisualExportRequest, { readonly sink: "encoded-h264" }>;
  type RawRgbaRequest = Extract<BrowserVisualExportRequest, { readonly sink: "raw-rgba" }>;

  type EncoderCandidate = {
    readonly config: VideoEncoderConfig;
    readonly hardware: boolean;
    readonly strategyKey: string;
    readonly label: string;
    readonly quantizer?: number;
  };

  function buildTimings(
    totalFrames: number,
    totalDecodeMs: number,
    totalRenderMs: number,
    totalEncodeMs: number,
    staticReuseFrames: number,
  ): BrowserVisualExportTimings {
    const decodeStats = deps.getDecodeStats?.();
    const renderStats = deps.getRenderStats?.();
    const denom = Math.max(1, totalFrames);
    return {
      decodeMs: Number((totalDecodeMs / denom).toFixed(2)),
      renderMs: Number((totalRenderMs / denom).toFixed(2)),
      encodeMs: Number((totalEncodeMs / denom).toFixed(2)),
      staticReuseFrames,
      ...(decodeStats === undefined ? {} : {
        decoderResets: decodeStats.decoderResets,
        decoderMode: decodeStats.decoderMode,
        peakSurfaces: decodeStats.peakInFlightSurfaces,
      }),
      ...(renderStats === undefined ? {} : {
        leafRasterizations: renderStats.leafRasterizations,
        ...(renderStats.float16Surfaces === undefined ? {} : { float16Surfaces: renderStats.float16Surfaces }),
        ...(renderStats.canvasInputCpuReadbacks === undefined ? {} : { canvasInputCpuReadbacks: renderStats.canvasInputCpuReadbacks }),
        ...(renderStats.peakWebGlCanvasContexts === undefined ? {} : { peakWebGlCanvasContexts: renderStats.peakWebGlCanvasContexts }),
        ...(renderStats.temporalShutterFastDraws === undefined ? {} : { temporalShutterFastDraws: renderStats.temporalShutterFastDraws }),
        ...(renderStats.temporalShutterBypassed === undefined ? {} : { temporalShutterBypassed: renderStats.temporalShutterBypassed }),
        ...(renderStats.temporalInvariantHits === undefined ? {} : { temporalInvariantHits: renderStats.temporalInvariantHits }),
        ...(renderStats.space3dFastDraws === undefined ? {} : { space3dFastDraws: renderStats.space3dFastDraws }),
        ...(renderStats.space3dBspDraws === undefined ? {} : { space3dBspDraws: renderStats.space3dBspDraws }),
        ...(renderStats.fusedColorTransferPasses === undefined ? {} : { fusedColorTransferPasses: renderStats.fusedColorTransferPasses }),
        ...(renderStats.fusedClearPasses === undefined ? {} : { fusedClearPasses: renderStats.fusedClearPasses }),
        ...(renderStats.directSurfaceHandoffs === undefined ? {} : { directSurfaceHandoffs: renderStats.directSurfaceHandoffs }),
        ...(renderStats.builtinEvaluatorCalls === undefined ? {} : { builtinEvaluatorCalls: renderStats.builtinEvaluatorCalls }),
      }),
    };
  }

  function createProgressReporter(progressUrl: string | undefined, totalFrames: number) {
    let lastProgressAt = 0;
    return (completedFrames: number, force = false): void => {
      if (!progressUrl) return;
      const now = performance.now();
      if (!force && now - lastProgressAt < 120) return;
      lastProgressAt = now;
      void fetch(progressUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ completedFrames, totalFrames }),
      }).catch(() => undefined);
    };
  }

  // Strategy-scoped circuit breaker (`"${tier}:cqp"` / `"${tier}:vbr"`) so a runtime CQP failure on a
  // Windows driver falls back cleanly to `"hw:vbr"` without poisoning the entire hardware quality tier.
  const rejectedStrategies = new Set<string>();

  function encodeDims(input: EncodedH264Request): { readonly width: number; readonly height: number } {
    return {
      width: input.width,
      height: input.packedAlpha === "vertical-stack" ? input.height * 2 : input.height,
    };
  }

  function computeQuantizer(bitrate: number, width: number, height: number, fps: number): number {
    const pixelsPerSecond = Math.max(1, width * height * Math.max(1, fps));
    const bpp = Math.max(0.01, bitrate / pixelsPerSecond);
    // H.264 ~6-QP-per-bitrate-doubling law anchored at standard tier (0.2251 bpp -> QP 20):
    // draft (6 Mbps @ 1080p30) -> QP 27, standard (14 Mbps @ 1080p30) -> QP 20, high (26 Mbps @ 1080p30) -> QP 15.
    return Math.max(12, Math.min(34, Math.round(20 - 6 * Math.log2(bpp / 0.2251))));
  }

  function isWindowsExecutionClient(): boolean {
    if (typeof navigator === "undefined") return false;
    const ua = typeof navigator.userAgent === "string" ? navigator.userAgent : "";
    const plat = typeof navigator.platform === "string" ? navigator.platform : "";
    return /\bWindows\b/i.test(ua) || /^Win/i.test(plat);
  }

  async function collectEncoderCandidates(
    input: EncodedH264Request,
    signal?: AbortSignal,
  ): Promise<EncoderCandidate[]> {
    signal?.throwIfAborted();
    if (typeof VideoEncoder !== "function" || typeof VideoFrame !== "function") return [];
    const { width: encWidth, height: encHeight } = encodeDims(input);
    // H.264 4:2:0 requires even dimensions.
    if (encWidth < 2 || encHeight < 2 || (encWidth & 1) !== 0 || (encHeight & 1) !== 0) {
      return [];
    }
    const pixels = encWidth * encHeight;
    // Main profile first for broader Windows MediaFoundation / Intel QSV / AMD AMF reliability,
    // followed by High and Constrained Baseline profiles.
    const codecCandidates = pixels <= 1920 * 1080
      ? (input.fps <= 30.5
        ? ["avc1.4d4028", "avc1.640028", "avc1.42e028", "avc1.64002a", "avc1.640032"]
        : ["avc1.4d402a", "avc1.64002a", "avc1.42e02a", "avc1.640032", "avc1.640034"])
      : ["avc1.4d4033", "avc1.640033", "avc1.640034", "avc1.42e033"];

    const preferWindowsHwCqp = isWindowsExecutionClient();
    const targetQuantizer = computeQuantizer(input.bitrate, encWidth, encHeight, input.fps);

    const accelOrder: readonly { readonly accel: HardwareAcceleration; readonly hardware: boolean; readonly tag: string }[] = [
      { accel: "prefer-hardware", hardware: true, tag: "hw" },
      { accel: "prefer-software", hardware: false, tag: "sw" },
      { accel: "no-preference", hardware: false, tag: "auto" },
    ];
    const supported: EncoderCandidate[] = [];
    for (const tier of accelOrder) {
      let tierQualityCount = 0;
      let tierRealtimeFallback: EncoderCandidate | undefined;
      const cqpStrategyKey = `${tier.tag}:cqp`;
      const vbrStrategyKey = `${tier.tag}:vbr`;
      const realtimeStrategyKey = `${tier.tag}:realtime`;
      const allowCqp = tier.hardware && preferWindowsHwCqp && !rejectedStrategies.has(cqpStrategyKey);
      const allowVbr = !rejectedStrategies.has(vbrStrategyKey);
      const allowAnyQuality = allowCqp || allowVbr;
      for (const codec of codecCandidates) {
        signal?.throwIfAborted();
        let qualityAccepted = false;
        // On Windows MediaFoundation (Intel QSV / Xe-LPG, etc.), bitrate-controlled VBR/CBR modes
        // initialize every GOP at QP ~40 with a -1/frame ramp and clamp min QP, starving short
        // prerender segments and exports to ~3-4 Mbps regardless of target bitrate. Hardware CQP
        // (`bitrateMode: "quantizer"`) bypasses the broken MFT rate controller with exact per-frame QP.
        if (allowCqp) {
          const quantizerConfig: VideoEncoderConfig = {
            codec,
            width: encWidth,
            height: encHeight,
            bitrateMode: "quantizer",
            framerate: input.fps,
            latencyMode: "quality",
            hardwareAcceleration: tier.accel,
            avc: { format: "annexb" },
          };
          try {
            const check = await VideoEncoder.isConfigSupported(quantizerConfig);
            if (check.supported) {
              supported.push({
                config: quantizerConfig,
                hardware: true,
                strategyKey: cqpStrategyKey,
                label: `${tier.tag}:${codec}:cqp${targetQuantizer}`,
                quantizer: targetQuantizer,
              });
              qualityAccepted = true;
            }
          } catch {
            // Fall through to VBR quality candidate.
          }
        }
        if (allowVbr) {
          // Prefer offline VBR quality mode over WebRTC-style realtime rate control, which uses a
          // tight sliding VBV window that can starve frames (QP=51) after high-entropy/grain bursts.
          const qualityConfig: VideoEncoderConfig = {
            codec,
            width: encWidth,
            height: encHeight,
            bitrate: input.bitrate,
            bitrateMode: "variable",
            framerate: input.fps,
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
              qualityAccepted = true;
            }
          } catch {
            // Try realtime fallback / next codec candidate.
          }
        }
        if (qualityAccepted) {
          tierQualityCount += 1;
        }
        // Keep one realtime fallback per tier so drivers that reject quality mode or emit reordered
        // B-frames under quality mode can fall back cleanly within the same acceleration tier.
        if (tierRealtimeFallback === undefined) {
          const realtimeConfig: VideoEncoderConfig = {
            codec,
            width: encWidth,
            height: encHeight,
            bitrate: input.bitrate,
            framerate: input.fps,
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
        if (tier.hardware && (allowAnyQuality ? tierQualityCount >= 2 : tierRealtimeFallback !== undefined)) break;
      }
      if (tierRealtimeFallback !== undefined) {
        supported.push(tierRealtimeFallback);
      }
    }
    return supported;
  }

  async function runEncodedH264Attempt(
    input: EncodedH264Request,
    selected: EncoderCandidate,
    resetStream: boolean,
    signal: AbortSignal,
  ): Promise<BrowserVisualExportResult> {
    const totalFrames = input.endFrameExclusive - input.startFrame;
    const timestampAt = (ordinal: number): number => Math.round((ordinal * 1e6) / input.fps);
    const gop = Math.max(1, Math.round(input.gopFrames));
    const localMp4Mode = input.opfsKey !== undefined || input.returnInlineMp4 === true;
    const { width: encWidth, height: encHeight } = encodeDims(input);

    if (!localMp4Mode && (input.uploadChunkUrl === undefined || input.uploadChunkUrl.length === 0)) {
      throw new Error("encoded-h264 export requires uploadChunkUrl, opfsKey, or returnInlineMp4.");
    }

    if (resetStream && !localMp4Mode) {
      const uploadUrl = input.uploadChunkUrl!;
      const sep = uploadUrl.includes("?") ? "&" : "?";
      const resetRes = await fetch(`${uploadUrl}${sep}reset=1`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: new Uint8Array(0),
        signal,
      });
      if (!resetRes.ok) throw new Error(`Export chunk stream reset failed (${resetRes.status}).`);
    }

    let failure: unknown = null;
    let encodedCount = 0;
    let lastChunkTimestamp: number | null = null;
    let observedColorimetry: PictureOutputColorimetry | undefined;
    let bytesWritten = 0;
    let inFlightUploadBytes = 0;
    let uploadChain: Promise<void> = Promise.resolve();
    const waiters = new Set<() => void>();
    const notify = (): void => {
      for (const wake of waiters) wake();
      waiters.clear();
    };

    const collectedLocalFrames: { readonly data: Uint8Array; readonly isKey: boolean }[] = [];
    let pendingParts: Uint8Array[] = [];
    let pendingBytes = 0;
    let pendingFrames = 0;

    const scheduleUpload = (force = false): void => {
      if (localMp4Mode) return;
      if (pendingParts.length === 0) return;
      if (!force && pendingBytes < CHUNK_BATCH_BYTES && pendingFrames < CHUNK_BATCH_FRAMES) return;
      const parts = pendingParts;
      const batchBytes = pendingBytes;
      pendingParts = [];
      pendingBytes = 0;
      pendingFrames = 0;
      inFlightUploadBytes += batchBytes;
      const merged = parts.length === 1 ? parts[0]! : (() => {
        const out = new Uint8Array(batchBytes);
        let off = 0;
        for (const part of parts) {
          out.set(part, off);
          off += part.byteLength;
        }
        return out;
      })();
      uploadChain = uploadChain.then(async () => {
        if (failure !== null) return;
        signal.throwIfAborted();
        const res = await fetch(input.uploadChunkUrl!, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: merged as unknown as BodyInit,
          signal,
        });
        if (!res.ok) throw new Error(`Export chunk upload failed (${res.status}).`);
        bytesWritten += batchBytes;
      }).catch((err: unknown) => {
        if (failure === null) failure = err;
      }).finally(() => {
        inFlightUploadBytes = Math.max(0, inFlightUploadBytes - batchBytes);
        notify();
      });
    };

    const encoder = new VideoEncoder({
      output(chunk, metadata) {
        if (failure !== null) return;
        if (observedColorimetry === undefined) {
          const cs = metadata?.decoderConfig?.colorSpace;
          if (cs !== undefined && cs !== null) {
            const rawMatrix = cs.matrix;
            if (rawMatrix !== "rgb") {
              const matrix: "bt709" | "bt601" =
                rawMatrix === "smpte170m" || rawMatrix === "bt470bg" ? "bt601" : "bt709";
              const range: "limited" | "full" =
                selected.hardware && cs.fullRange === true ? "full" : "limited";
              observedColorimetry = {
                primaries: "bt709",
                transfer: "bt709",
                matrix,
                range,
                bitDepth: 8,
              };
            }
          }
        }
        // Guard against true B-frame reordering (non-monotonic timestamps), while tolerating
        // Windows MediaFoundation 100ns timestamp rounding (~few microseconds).
        if (lastChunkTimestamp !== null && chunk.timestamp <= lastChunkTimestamp) {
          const err = new Error(
            `WebCodecs encoder emitted out-of-order H.264 frame (prev ${lastChunkTimestamp}us, got ${chunk.timestamp}us).`,
          );
          err.name = "WebCodecsUnavailableError";
          failure = err;
          notify();
          return;
        }
        lastChunkTimestamp = chunk.timestamp;
        encodedCount += 1;
        const buf = new Uint8Array(chunk.byteLength);
        chunk.copyTo(buf);
        if (localMp4Mode) {
          collectedLocalFrames.push({ data: buf, isKey: chunk.type === "key" });
        } else {
          pendingParts.push(buf);
          pendingBytes += buf.byteLength;
          pendingFrames += 1;
          scheduleUpload(false);
        }
        notify();
      },
      error(err) {
        if (failure === null) failure = err;
        notify();
      },
    });
    encoder.addEventListener("dequeue", notify);
    let encoderConfigured = false;
    const ensureEncoderConfigured = (): void => {
      if (encoderConfigured) return;
      encoder.configure(selected.config);
      encoderConfigured = true;
    };

    const abortListener = () => {
      if (failure === null) failure = signal.reason ?? new DOMException("Export aborted.", "AbortError");
      notify();
    };
    signal.addEventListener("abort", abortListener, { once: true });

    const isRealtimeMode = selected.config.latencyMode === "realtime";
    const waitBackpressure = async (): Promise<void> => {
      // Under realtime latency mode, gate cold-start concurrency until frame 0 emits its first
      // chunk so OS media-service creation does not contend with VideoDecoder and broken drivers
      // fail fast. Quality mode encoders may buffer lookahead frames before emitting chunk 0, so
      // allow up to MAX_ENCODE_QUEUE frames in flight to avoid deadlocking on lookahead.
      while (failure === null && !signal.aborted
        && (encoder.encodeQueueSize >= (isRealtimeMode && encodedCount === 0 ? 1 : MAX_ENCODE_QUEUE)
          || inFlightUploadBytes >= MAX_INFLIGHT_H264_BYTES)) {
        await new Promise<void>((resolve) => waiters.add(resolve));
      }
      if (failure !== null) throw failure;
      signal.throwIfAborted();
    };

    const reportProgress = createProgressReporter(input.progressUrl, totalFrames);

    let lastStaticKey: string | null = null;
    let cachedStaticFrame: VideoFrame | null = null;
    let i420Scratch: Uint8Array | null = null;
    const createVideoFrameFromCanvas = (
      canvas: OffscreenCanvas,
      isReadback2d: boolean,
      timestamp: number,
      duration: number,
    ): VideoFrame => {
      // On bare-headless Linux SwiftShader, rendered.canvas is the CPU 2D readback OffscreenCanvas.
      // Feeding a CPU 2D canvas directly to software OpenH264 encodes full-range (0..255) YUV,
      // whereas remuxing emits standard limited-range BT.709 (tv). Packing the already-CPU RGBA
      // pixels straight into limited-range BT.709 I420 yields exact broadcast colorimetry.
      if (!selected.hardware && isReadback2d) {
        const ctx2d = canvas.getContext("2d", { willReadFrequently: true });
        if (ctx2d) {
          const w = canvas.width;
          const h = canvas.height;
          const cw = (w + 1) >> 1;
          const ch = (h + 1) >> 1;
          const ySize = w * h;
          const uSize = cw * ch;
          const total = ySize + uSize * 2;
          if (i420Scratch === null || i420Scratch.length !== total) {
            i420Scratch = new Uint8Array(total);
          }
          const rgba = ctx2d.getImageData(0, 0, w, h).data;
          for (let y = 0; y < h; y++) {
            const row = y * w;
            for (let x = 0; x < w; x++) {
              const p = (row + x) * 4;
              const r = rgba[p]!;
              const g = rgba[p + 1]!;
              const b = rgba[p + 2]!;
              i420Scratch[row + x] = Math.round(16 + (0.182586 * r + 0.614231 * g + 0.062007 * b));
            }
          }
          for (let y = 0; y < ch; y++) {
            const y0 = y * 2;
            const y1 = Math.min(h - 1, y0 + 1);
            for (let x = 0; x < cw; x++) {
              const x0 = x * 2;
              const x1 = Math.min(w - 1, x0 + 1);
              const p00 = (y0 * w + x0) * 4;
              const p01 = (y0 * w + x1) * 4;
              const p10 = (y1 * w + x0) * 4;
              const p11 = (y1 * w + x1) * 4;
              const r = (rgba[p00]! + rgba[p01]! + rgba[p10]! + rgba[p11]!) * 0.25;
              const g = (rgba[p00 + 1]! + rgba[p01 + 1]! + rgba[p10 + 1]! + rgba[p11 + 1]!) * 0.25;
              const b = (rgba[p00 + 2]! + rgba[p01 + 2]! + rgba[p10 + 2]! + rgba[p11 + 2]!) * 0.25;
              const ci = y * cw + x;
              i420Scratch[ySize + ci] = Math.round(128 + (-0.100644 * r - 0.338572 * g + 0.439216 * b));
              i420Scratch[ySize + uSize + ci] = Math.round(128 + (0.439216 * r - 0.398942 * g - 0.040274 * b));
            }
          }
          return new VideoFrame(i420Scratch, {
            format: "I420",
            codedWidth: w,
            codedHeight: h,
            timestamp,
            duration,
            colorSpace: { primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: false },
          });
        }
      }
      return new VideoFrame(canvas, { timestamp, duration, alpha: "discard" });
    };
    let totalDecodeMs = 0;
    let totalRenderMs = 0;
    let totalEncodeMs = 0;
    let staticReuseFrames = 0;
    deps.resetDecodeStats?.();
    deps.resetRenderStats?.();

    type QueuedEncodeFrame = {
      readonly ordinal: number;
      readonly frame: VideoFrame;
      readonly keyFrame: boolean;
    };
    const pendingEncode: QueuedEncodeFrame[] = [];
    let producerDone = false;
    let inFlightSubmit = false;
    let pumpError: unknown = null;

    const waitProducerSlot = async (): Promise<void> => {
      while (failure === null && pumpError === null && !signal.aborted) {
        const coldStartBlocked = isRealtimeMode && encodedCount === 0
          && (pendingEncode.length > 0 || inFlightSubmit || encoder.encodeQueueSize >= 1);
        const bufferFull = pendingEncode.length >= MAX_DOUBLE_BUFFER;
        if (!coldStartBlocked && !bufferFull) break;
        await new Promise<void>((resolve) => waiters.add(resolve));
      }
      if (failure !== null) throw failure;
      if (pumpError !== null) throw pumpError;
      signal.throwIfAborted();
    };

    // Double-buffered async encode pump: decouples frame N+1 GPU/DOM rendering from frame N
    // encoder submission and queue/upload backpressure while preserving strict FIFO frame order.
    const encodePump = (async (): Promise<void> => {
      try {
        while (true) {
          while (pendingEncode.length === 0 && !producerDone && failure === null && !signal.aborted) {
            await new Promise<void>((resolve) => waiters.add(resolve));
          }
          if (failure !== null || signal.aborted) break;
          if (pendingEncode.length === 0) {
            if (producerDone) break;
            continue;
          }
          const encWaitStart = performance.now();
          await waitBackpressure();
          const encWaitMs = performance.now() - encWaitStart;
          if (pendingEncode.length === 0) continue;
          inFlightSubmit = true;
          const item = pendingEncode.shift()!;
          const encSubmitStart = performance.now();
          try {
            ensureEncoderConfigured();
            const encodeOptions: VideoEncoderEncodeOptions & { readonly avc?: { readonly quantizer?: number } } =
              selected.quantizer !== undefined
                ? { keyFrame: item.keyFrame, avc: { quantizer: selected.quantizer } }
                : { keyFrame: item.keyFrame };
            encoder.encode(item.frame, encodeOptions);
          } finally {
            inFlightSubmit = false;
            item.frame.close();
            notify();
          }
          totalEncodeMs += encWaitMs + (performance.now() - encSubmitStart);
          reportProgress(item.ordinal + 1, item.ordinal + 1 === totalFrames);
        }
      } catch (err) {
        if (pumpError === null) pumpError = err;
        if (failure === null) failure = err;
        notify();
      }
    })();

    try {
      for (let ordinal = 0; ordinal < totalFrames; ordinal++) {
        await waitProducerSlot();

        const frame = input.startFrame + ordinal;
        const staticKey = deps.getStaticSignature(frame);
        const timestamp = timestampAt(ordinal);
        const duration = Math.max(1, timestampAt(ordinal + 1) - timestamp);
        if (staticKey !== null && staticKey === lastStaticKey && cachedStaticFrame !== null) {
          staticReuseFrames += 1;
          const vf = new VideoFrame(cachedStaticFrame, { timestamp, duration });
          pendingEncode.push({ ordinal, frame: vf, keyFrame: ordinal % gop === 0 });
          notify();
          continue;
        }
        if (cachedStaticFrame !== null) {
          cachedStaticFrame.close();
          cachedStaticFrame = null;
        }
        const nextFrame = ordinal + 1 < totalFrames ? frame + 1 : undefined;
        const nextStatic = nextFrame !== undefined ? deps.getStaticSignature(nextFrame) : null;
        const prefetchTarget = nextFrame !== undefined && !(staticKey !== null && nextStatic === staticKey)
          ? nextFrame
          : undefined;
        const rendered = await deps.renderFrameToCanvas(frame, signal, prefetchTarget, input.packedAlpha);
        totalDecodeMs += rendered.decodeMs;
        totalRenderMs += rendered.renderMs;
        lastStaticKey = staticKey;
        if (failure !== null) throw failure;
        if (pumpError !== null) throw pumpError;
        signal.throwIfAborted();

        const vf = createVideoFrameFromCanvas(rendered.canvas, rendered.isReadback2d === true, timestamp, duration);
        if (staticKey !== null && nextStatic === staticKey) {
          cachedStaticFrame = vf;
          try {
            const queued = new VideoFrame(cachedStaticFrame, { timestamp, duration });
            pendingEncode.push({ ordinal, frame: queued, keyFrame: ordinal % gop === 0 });
          } catch (err) {
            cachedStaticFrame.close();
            cachedStaticFrame = null;
            throw err;
          }
        } else {
          pendingEncode.push({ ordinal, frame: vf, keyFrame: ordinal % gop === 0 });
        }
        notify();
      }

      producerDone = true;
      notify();
      await encodePump;
      if (failure !== null) throw failure;
      if (pumpError !== null) throw pumpError;
      signal.throwIfAborted();

      const flushStart = performance.now();
      if (encoderConfigured) await encoder.flush();
      totalEncodeMs += performance.now() - flushStart;
      scheduleUpload(true);
      await uploadChain;
      if (failure !== null) throw failure;
      signal.throwIfAborted();

      if (encodedCount !== totalFrames) {
        throw new Error(`WebCodecs encoder produced ${encodedCount} of ${totalFrames} frames.`);
      }
      let inlineMp4: ArrayBuffer | undefined;
      if (localMp4Mode) {
        const frameRate = input.frameRate ?? { numerator: Math.round(input.fps * 1000), denominator: 1000 };
        const muxer = new Mp4Muxer({
          video: {
            width: encWidth,
            height: encHeight,
            frameRate,
            ...(observedColorimetry === undefined ? {} : { colorimetry: observedColorimetry }),
          },
          layout: "faststart",
        });
        for (const frameItem of collectedLocalFrames) {
          await muxer.addAnnexBVideoFrame({ data: frameItem.data, isKey: frameItem.isKey });
        }
        const mp4Bytes = (await muxer.finalize())!;
        bytesWritten = mp4Bytes.byteLength;
        if (input.opfsKey !== undefined) {
          await writeOpfsFile(input.opfsKey, mp4Bytes);
        }
        if (input.returnInlineMp4 === true) {
          inlineMp4 = mp4Bytes.buffer.slice(mp4Bytes.byteOffset, mp4Bytes.byteOffset + mp4Bytes.byteLength) as ArrayBuffer;
        }
      }
      return {
        sink: "encoded-h264",
        encodedFrames: encodedCount,
        codec: selected.config.codec,
        hardwareEncoder: selected.hardware,
        latencyMode: selected.config.latencyMode === "realtime" ? "realtime" : "quality",
        bytesWritten,
        ...(observedColorimetry === undefined ? {} : { colorimetry: observedColorimetry }),
        ...(input.opfsKey === undefined ? {} : { opfsKey: input.opfsKey }),
        ...(inlineMp4 === undefined ? {} : { inlineMp4 }),
        timings: buildTimings(totalFrames, totalDecodeMs, totalRenderMs, totalEncodeMs, staticReuseFrames),
      };
    } finally {
      producerDone = true;
      notify();
      await encodePump.catch(() => undefined);
      while (pendingEncode.length > 0) {
        try { pendingEncode.pop()!.frame.close(); } catch { /* ignore */ }
      }
      if (cachedStaticFrame !== null) {
        try { cachedStaticFrame.close(); } catch { /* ignore */ }
        cachedStaticFrame = null;
      }
      deps.clearPrefetch?.();
      signal.removeEventListener("abort", abortListener);
      encoder.removeEventListener("dequeue", notify);
      try {
        if (encoder.state !== "closed") encoder.close();
      } catch {
        // Ignore close errors after abort/failure.
      }
      await uploadChain.catch(() => undefined);
    }
  }

  async function runRawRgbaAttempt(
    input: RawRgbaRequest,
    signal: AbortSignal,
  ): Promise<BrowserVisualExportResult> {
    const totalFrames = input.endFrameExclusive - input.startFrame;
    const frameBytes = input.width * input.height * 4;
    if (!Number.isSafeInteger(frameBytes) || frameBytes <= 0) {
      throw new Error("Raw RGBA export dimensions are invalid.");
    }

    const freeBuffers: Uint8Array[] = Array.from({ length: RAW_BUFFER_POOL_SIZE }, () => new Uint8Array(frameBytes));
    let failure: unknown = null;
    let inFlightUploads = 0;
    let uploadedFrames = 0;
    let submittedFrames = 0;
    let bytesWritten = 0;
    let uploadChain: Promise<void> = Promise.resolve();
    const waiters = new Set<() => void>();
    const notify = (): void => {
      for (const wake of waiters) wake();
      waiters.clear();
    };

    const abortListener = () => {
      if (failure === null) failure = signal.reason ?? new DOMException("Export aborted.", "AbortError");
      notify();
    };
    signal.addEventListener("abort", abortListener, { once: true });

    const waitUploadSlot = async (requireBuffer: boolean): Promise<void> => {
      while (failure === null && !signal.aborted
        && (inFlightUploads >= MAX_INFLIGHT_RAW_UPLOADS || (requireBuffer && freeBuffers.length === 0))) {
        await new Promise<void>((resolve) => waiters.add(resolve));
      }
      if (failure !== null) throw failure;
      signal.throwIfAborted();
    };

    const enqueueBufferUpload = (buf: Uint8Array, byteLength: number): void => {
      inFlightUploads += 1;
      const payload = byteLength === buf.byteLength ? buf : buf.subarray(0, byteLength);
      uploadChain = uploadChain.then(async () => {
        if (failure !== null) return;
        signal.throwIfAborted();
        const res = await fetch(input.uploadChunkUrl, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: payload as unknown as BodyInit,
          signal,
        });
        if (!res.ok) throw new Error(`Export raw frame upload failed (${res.status}).`);
        bytesWritten += byteLength;
        uploadedFrames += 1;
      }).catch((err: unknown) => {
        if (failure === null) failure = err;
      }).finally(() => {
        freeBuffers.push(buf);
        inFlightUploads = Math.max(0, inFlightUploads - 1);
        notify();
      });
    };

    const enqueueRepeatUpload = (count: number): void => {
      if (count <= 0) return;
      const sep = input.uploadChunkUrl.includes("?") ? "&" : "?";
      inFlightUploads += 1;
      uploadChain = uploadChain.then(async () => {
        if (failure !== null) return;
        signal.throwIfAborted();
        const res = await fetch(`${input.uploadChunkUrl}${sep}repeat=${count}`, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: new Uint8Array(0),
          signal,
        });
        if (!res.ok) throw new Error(`Export static frame repeat failed (${res.status}).`);
        bytesWritten += frameBytes * count;
        uploadedFrames += count;
      }).catch((err: unknown) => {
        if (failure === null) failure = err;
      }).finally(() => {
        inFlightUploads = Math.max(0, inFlightUploads - 1);
        notify();
      });
    };

    const reportProgress = createProgressReporter(input.progressUrl, totalFrames);

    let pendingSlot: (0 | 1) | null = null;
    let nextSlot: 0 | 1 = 0;
    let pendingRepeats = 0;
    let lastStaticKey: string | null = null;
    let hasSentAnyFrame = false;
    let totalDecodeMs = 0;
    let totalRenderMs = 0;
    let totalEncodeMs = 0;
    let staticReuseFrames = 0;
    deps.resetDecodeStats?.();
    deps.resetRenderStats?.();

    const drainPendingSlot = async (): Promise<void> => {
      if (pendingSlot === null) return;
      const slotToDrain = pendingSlot;
      pendingSlot = null;
      const readStart = performance.now();
      await waitUploadSlot(true);
      const buf = freeBuffers.pop()!;
      try {
        const readLen = await deps.readPackedSlot(slotToDrain, buf, signal);
        enqueueBufferUpload(buf, readLen);
      } catch (err) {
        freeBuffers.push(buf);
        throw err;
      }
      totalEncodeMs += performance.now() - readStart;
      hasSentAnyFrame = true;
      submittedFrames += 1;
      reportProgress(submittedFrames, submittedFrames === totalFrames);
    };

    const flushPendingRepeats = async (): Promise<void> => {
      if (pendingRepeats <= 0) return;
      const count = pendingRepeats;
      pendingRepeats = 0;
      const waitStart = performance.now();
      await waitUploadSlot(false);
      enqueueRepeatUpload(count);
      totalEncodeMs += performance.now() - waitStart;
      submittedFrames += count;
      reportProgress(submittedFrames, submittedFrames === totalFrames);
    };

    try {
      for (let ordinal = 0; ordinal < totalFrames; ordinal++) {
        if (failure !== null) throw failure;
        signal.throwIfAborted();

        const frame = input.startFrame + ordinal;
        const staticKey = deps.getStaticSignature(frame);
        if (staticKey !== null && staticKey === lastStaticKey && (hasSentAnyFrame || pendingSlot !== null)) {
          // Ensure the base frame is drained & uploaded before repeating it on the host sink.
          if (pendingSlot !== null) await drainPendingSlot();
          staticReuseFrames += 1;
          pendingRepeats += 1;
          if (pendingRepeats >= RAW_STATIC_REPEAT_FLUSH) {
            await flushPendingRepeats();
          }
          continue;
        }

        if (pendingRepeats > 0) {
          await flushPendingRepeats();
        }

        const nextFrame = ordinal + 1 < totalFrames ? frame + 1 : undefined;
        const nextStatic = nextFrame !== undefined ? deps.getStaticSignature(nextFrame) : null;
        const prefetchTarget = nextFrame !== undefined && !(staticKey !== null && nextStatic === staticKey)
          ? nextFrame
          : undefined;

        const slot: 0 | 1 = nextSlot;
        nextSlot = slot === 0 ? 1 : 0;
        const rendered = await deps.renderFrameToPackSlot(
          frame,
          slot,
          input.alpha,
          input.background,
          pendingSlot === null,
          signal,
          prefetchTarget,
        );
        totalDecodeMs += rendered.decodeMs;
        totalRenderMs += rendered.renderMs;
        if (failure !== null) throw failure;
        signal.throwIfAborted();

        // Previous frame's readback buffer copy ran concurrently with this frame's decode + draw; drain it now.
        if (pendingSlot !== null) {
          await drainPendingSlot();
        }
        pendingSlot = slot;
        lastStaticKey = staticKey;
      }

      if (pendingSlot !== null) {
        await drainPendingSlot();
      }
      if (pendingRepeats > 0) {
        await flushPendingRepeats();
      }
      const flushStart = performance.now();
      await uploadChain;
      totalEncodeMs += performance.now() - flushStart;
      if (failure !== null) throw failure;
      signal.throwIfAborted();

      if (uploadedFrames !== totalFrames) {
        throw new Error(`Raw RGBA export produced ${uploadedFrames} of ${totalFrames} frames.`);
      }
      return {
        sink: "raw-rgba",
        encodedFrames: uploadedFrames,
        hardwareEncoder: false,
        bytesWritten,
        timings: buildTimings(totalFrames, totalDecodeMs, totalRenderMs, totalEncodeMs, staticReuseFrames),
      };
    } finally {
      pendingSlot = null;
      deps.discardPackedSlot(0);
      deps.discardPackedSlot(1);
      deps.clearPrefetch?.();
      signal.removeEventListener("abort", abortListener);
      await uploadChain.catch(() => undefined);
    }
  }

  let stillCanvas: OffscreenCanvas | null = null;
  let stillCtx: OffscreenCanvasRenderingContext2D | null = null;
  let stillImageData: ImageData | null = null;

  async function encodeRgbaBufferToBlob(
    rgba: Uint8Array | Uint8ClampedArray,
    width: number,
    height: number,
    format: "png" | "jpg",
    quality: number,
  ): Promise<Blob> {
    if (!stillCanvas || stillCanvas.width !== width || stillCanvas.height !== height) {
      stillCanvas = new OffscreenCanvas(width, height);
      stillCtx = stillCanvas.getContext("2d");
      stillImageData = null;
    }
    if (!stillCtx) throw new Error("Unable to acquire 2D context on OffscreenCanvas for still encoding.");
    if (!stillImageData || stillImageData.width !== width || stillImageData.height !== height) {
      stillImageData = stillCtx.createImageData(width, height);
    }
    stillImageData.data.set(rgba);
    stillCtx.putImageData(stillImageData, 0, 0);
    return await stillCanvas.convertToBlob({
      type: format === "jpg" ? "image/jpeg" : "image/png",
      ...(format === "jpg" ? { quality } : {}),
    });
  }

  async function exportStills(
    input: BrowserStillExportRequest,
    signal: AbortSignal,
  ): Promise<BrowserStillExportResult> {
    signal.throwIfAborted();
    const totalFrames = input.endFrameExclusive - input.startFrame;
    if (totalFrames <= 0) throw new Error("Still export frame range is empty.");
    const frameBytes = input.width * input.height * 4;
    if (!Number.isSafeInteger(frameBytes) || frameBytes <= 0) {
      throw new Error("Still export dimensions are invalid.");
    }

    const reportProgress = createProgressReporter(input.progressUrl, totalFrames);
    const frameScratch = new Uint8Array(frameBytes);
    const sheet = input.sheet;
    const geometry = sheet === undefined
      ? undefined
      : computeContactSheetGeometry({
          columns: sheet.columns,
          rows: sheet.rows,
          cellWidth: input.width,
          cellHeight: input.height,
          labels: sheet.labels !== false,
        });
    const perPage = sheet === undefined ? 1 : sheet.columns * sheet.rows;
    const composer = geometry === undefined ? undefined : new ContactSheetPageBuffer(geometry, input.alpha);

    let totalDecodeMs = 0;
    let totalRenderMs = 0;
    let totalEncodeMs = 0;
    let staticReuseFrames = 0;
    let bytesWritten = 0;
    let encodedOutputs = 0;
    let slotInPage = 0;
    let pageIndex = 0;
    let lastStaticKey: string | null = null;
    let hasLastFrame = false;
    let cachedStillBlob: Uint8Array | null = null;

    deps.resetDecodeStats?.();
    deps.resetRenderStats?.();

    const uploadStill = async (index: number, bytes: Uint8Array): Promise<void> => {
      signal.throwIfAborted();
      const sep = input.uploadStillUrl.includes("?") ? "&" : "?";
      const contentType = input.format === "jpg" ? "image/jpeg" : "image/png";
      const res = await fetch(`${input.uploadStillUrl}${sep}index=${index}`, {
        method: "POST",
        headers: { "content-type": contentType },
        body: bytes as unknown as BodyInit,
        signal,
      });
      if (!res.ok) throw new Error(`Still image upload failed (${res.status}).`);
      bytesWritten += bytes.byteLength;
      encodedOutputs += 1;
    };

    try {
      for (let ordinal = 0; ordinal < totalFrames; ordinal += 1) {
        signal.throwIfAborted();
        const frame = input.startFrame + ordinal;
        const staticKey = deps.getStaticSignature(frame);
        const reuseStatic = staticKey !== null && staticKey === lastStaticKey && hasLastFrame;
        if (reuseStatic) {
          staticReuseFrames += 1;
        } else {
          const nextFrame = ordinal + 1 < totalFrames ? frame + 1 : undefined;
          const nextStatic = nextFrame !== undefined ? deps.getStaticSignature(nextFrame) : null;
          const prefetchTarget = nextFrame !== undefined && !(staticKey !== null && nextStatic === staticKey)
            ? nextFrame
            : undefined;
          const rendered = await deps.renderFrameToPackSlot(
            frame,
            0,
            input.alpha,
            input.background,
            true,
            signal,
            prefetchTarget,
          );
          totalDecodeMs += rendered.decodeMs;
          totalRenderMs += rendered.renderMs;
          signal.throwIfAborted();
          const readStart = performance.now();
          await deps.readPackedSlot(0, frameScratch, signal);
          totalEncodeMs += performance.now() - readStart;
          hasLastFrame = true;
          lastStaticKey = staticKey;
          cachedStillBlob = null;
        }

        if (composer !== undefined && geometry !== undefined) {
          const encodeStart = performance.now();
          composer.placeFrame(slotInPage, frameScratch, input.stillFrames?.[ordinal]);
          slotInPage += 1;
          if (slotInPage === perPage || ordinal === totalFrames - 1) {
            const blob = await encodeRgbaBufferToBlob(
              composer.pixels,
              geometry.sheetWidth,
              geometry.sheetHeight,
              input.format,
              input.quality,
            );
            const encoded = new Uint8Array(await blob.arrayBuffer());
            totalEncodeMs += performance.now() - encodeStart;
            await uploadStill(pageIndex, encoded);
            pageIndex += 1;
            slotInPage = 0;
            composer.reset();
          } else {
            totalEncodeMs += performance.now() - encodeStart;
          }
        } else {
          let encoded: Uint8Array | null = cachedStillBlob;
          if (encoded === null) {
            const encodeStart = performance.now();
            const blob = await encodeRgbaBufferToBlob(
              frameScratch,
              input.width,
              input.height,
              input.format,
              input.quality,
            );
            encoded = new Uint8Array(await blob.arrayBuffer());
            totalEncodeMs += performance.now() - encodeStart;
            if (staticKey !== null) cachedStillBlob = encoded;
          }
          await uploadStill(ordinal, encoded);
        }
        reportProgress(ordinal + 1, ordinal + 1 === totalFrames);
      }

      return {
        encodedOutputs,
        bytesWritten,
        timings: buildTimings(totalFrames, totalDecodeMs, totalRenderMs, totalEncodeMs, staticReuseFrames),
      };
    } finally {
      deps.discardPackedSlot(0);
      deps.clearPrefetch?.();
    }
  }

  return {
    encodeRgbaBufferToBlob,
    exportStills,
    async exportRange(
      input: BrowserVisualExportRequest,
      signal: AbortSignal,
    ): Promise<BrowserVisualExportResult> {
      signal.throwIfAborted();
      const totalFrames = input.endFrameExclusive - input.startFrame;
      if (totalFrames <= 0) throw new Error("Visual export frame range is empty.");

      if (input.sink === "raw-rgba") {
        return await runRawRgbaAttempt(input, signal);
      }

      const candidates = await collectEncoderCandidates(input, signal);
      if (candidates.length === 0) {
        const err = new Error("WebCodecs H.264 encoder is unavailable for the requested configuration.");
        err.name = "WebCodecsUnavailableError";
        throw err;
      }

      const priorFailures: string[] = [];
      let lastError: unknown;
      let attempts = 0;
      for (let index = 0; index < candidates.length; index++) {
        signal.throwIfAborted();
        const candidate = candidates[index]!;
        if (candidate.config.latencyMode === "quality" && rejectedStrategies.has(candidate.strategyKey)) {
          continue;
        }
        const resetStream = attempts > 0;
        attempts += 1;
        try {
          const result = await runEncodedH264Attempt(input, candidate, resetStream, signal);
          if (priorFailures.length > 0) {
            return { ...result, encoderFallback: priorFailures.join("; ") };
          }
          return result;
        } catch (error) {
          if (signal.aborted) throw error;
          if (candidate.config.latencyMode === "quality"
            && error instanceof Error && error.name === "WebCodecsUnavailableError") {
            rejectedStrategies.add(candidate.strategyKey);
          }
          lastError = error;
          const message = error instanceof Error ? error.message : String(error);
          priorFailures.push(`${candidate.label}: ${message}`);
        }
      }
      throw lastError ?? new Error("All WebCodecs H.264 encoder candidates failed.");
    },
  };
}
