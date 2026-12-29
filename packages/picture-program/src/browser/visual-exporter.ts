import { computeContactSheetGeometry, ContactSheetPageBuffer } from "../contact-sheet.js";
import { isFatalGpuRenderError } from "../wgsl-params.js";
import type { PictureFrameRate, PictureOutputColorimetry } from "../types.js";
import type {
  PictureWorkerExportRequest,
  PictureWorkerExportResult,
  PictureWorkerStillExportRequest,
  PictureWorkerStillExportResult,
  PictureWorkerTimings,
} from "../worker-protocol.js";
import { writeOpfsFile } from "./opfs-cache.js";
import {
  closeVideoEncoderSafely,
  createVideoFrameFromCanvas,
  extractObservedColorimetry,
  frameTimestampUs,
  muxAnnexBFramesToMp4,
  selectH264EncoderCandidates,
  type H264EncoderCandidate,
} from "./h264-encoder.js";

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
  ) => Promise<BrowserCanvasRenderResult>;
  readonly renderFrameToPackSlot: (
    frame: number,
    slot: 0 | 1,
    alpha: "opaque" | "straight",
    bitDepth: 8 | 16,
    background: string | undefined,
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
  readonly waitSubmittedWorkDone?: () => Promise<void>;
  readonly isPaused?: () => boolean;
  readonly waitIfPaused?: (signal: AbortSignal) => Promise<void>;
  readonly preferSoftware?: () => boolean;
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
    readonly activeFramebuffers?: number;
    readonly gpuLedgerPeakBytes?: number;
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

  type EncoderCandidate = H264EncoderCandidate;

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
        ...(renderStats.activeFramebuffers === undefined ? {} : { activeFramebuffers: renderStats.activeFramebuffers }),
        ...(renderStats.gpuLedgerPeakBytes === undefined ? {} : { gpuLedgerPeakBytes: renderStats.gpuLedgerPeakBytes }),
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

  type ExportFrameStep = {
    readonly ordinal: number;
    readonly frame: number;
    readonly staticKey: string | null;
    readonly nextStaticKey: string | null;
    readonly isStaticReuse: boolean;
    readonly prefetchTarget: number | undefined;
  };

  /**
   * Shared export frame-loop driver across `encoded-h264`, `raw-rgba`, and `exportStills`:
   * resets decode/render counters, handles background pause + 30s stall-watchdog heartbeats,
   * detects consecutive static-signature reuse, computes 1-frame decode lookahead prefetch
   * targets, and collects decode/render/encode timings.
   */
  async function driveExportFrames(opts: {
    readonly totalFrames: number;
    readonly frameAt: (ordinal: number) => number;
    readonly isBackground: boolean;
    readonly progressUrl: string | undefined;
    readonly reportProgress: (completedFrames: number, force?: boolean) => void;
    readonly getCompletedForHeartbeat: () => number;
    readonly signal: AbortSignal;
    readonly beforeFrame?: () => Promise<void>;
    readonly canReuseStatic: () => boolean;
    readonly onFrame: (
      step: ExportFrameStep,
      metrics: { readonly addDecodeMs: (ms: number) => void; readonly addRenderMs: (ms: number) => void; readonly addEncodeMs: (ms: number) => void },
    ) => Promise<void>;
  }): Promise<{
    readonly addEncodeMs: (ms: number) => void;
    readonly toTimings: () => BrowserVisualExportTimings;
  }> {
    let totalDecodeMs = 0;
    let totalRenderMs = 0;
    let totalEncodeMs = 0;
    let staticReuseFrames = 0;
    let lastStaticKey: string | null = null;
    deps.resetDecodeStats?.();
    deps.resetRenderStats?.();

    const metrics = {
      addDecodeMs: (ms: number) => { totalDecodeMs += ms; },
      addRenderMs: (ms: number) => { totalRenderMs += ms; },
      addEncodeMs: (ms: number) => { totalEncodeMs += ms; },
    };

    for (let ordinal = 0; ordinal < opts.totalFrames; ordinal += 1) {
      if (opts.isBackground && deps.waitIfPaused !== undefined && deps.isPaused?.() === true) {
        // Keep Host stall watchdog alive while legitimately paused during long foreground playback.
        const heartbeat = opts.progressUrl
          ? setInterval(() => { opts.reportProgress(opts.getCompletedForHeartbeat(), true); }, 30_000)
          : undefined;
        try {
          await deps.waitIfPaused(opts.signal);
        } finally {
          if (heartbeat !== undefined) clearInterval(heartbeat);
        }
      }
      if (opts.beforeFrame !== undefined) await opts.beforeFrame();
      opts.signal.throwIfAborted();

      const frame = opts.frameAt(ordinal);
      const staticKey = deps.getStaticSignature(frame);
      const nextFrame = ordinal + 1 < opts.totalFrames ? opts.frameAt(ordinal + 1) : undefined;
      const nextStaticKey = nextFrame !== undefined ? deps.getStaticSignature(nextFrame) : null;
      const isStaticReuse = staticKey !== null && staticKey === lastStaticKey && opts.canReuseStatic();
      const prefetchTarget = !isStaticReuse && !opts.isBackground && nextFrame !== undefined && !(staticKey !== null && nextStaticKey === staticKey)
        ? nextFrame
        : undefined;

      if (isStaticReuse) staticReuseFrames += 1;
      await opts.onFrame({ ordinal, frame, staticKey, nextStaticKey, isStaticReuse, prefetchTarget }, metrics);
      if (!isStaticReuse) lastStaticKey = staticKey;
    }

    return {
      addEncodeMs: metrics.addEncodeMs,
      toTimings: () => buildTimings(opts.totalFrames, totalDecodeMs, totalRenderMs, totalEncodeMs, staticReuseFrames),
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

  // Strategy-scoped circuit breaker (`"${tier}:vbr"`) so a runtime VBR quality failure on a
  // driver falls back cleanly to realtime within the same tier without repeating failed probes.
  const rejectedStrategies = new Set<string>();

  function encodeDims(input: EncodedH264Request): { readonly width: number; readonly height: number } {
    return {
      width: input.width,
      height: input.height,
    };
  }

  async function collectEncoderCandidates(
    input: EncodedH264Request,
    signal?: AbortSignal,
  ): Promise<EncoderCandidate[]> {
    const { width: encWidth, height: encHeight } = encodeDims(input);
    return selectH264EncoderCandidates({
      width: encWidth,
      height: encHeight,
      frameRate: input.frameRate,
      bitrate: input.bitrate,
      ...(deps.preferSoftware?.() === true ? { preferSoftware: true } : {}),
      rejectedStrategies,
      ...(signal === undefined ? {} : { signal }),
    });
  }

  async function runEncodedH264Attempt(
    input: EncodedH264Request,
    selected: EncoderCandidate,
    resetStream: boolean,
    signal: AbortSignal,
  ): Promise<BrowserVisualExportResult> {
    const totalFrames = input.endFrameExclusive - input.startFrame;
    const timestampAt = (ordinal: number): number => frameTimestampUs(ordinal, input.frameRate);
    const gop = Math.max(1, Math.round(input.gopFrames));
    const dest = input.destination;
    const localMp4Mode = dest.kind === "opfs" || dest.kind === "inline";
    const uploadUrl = dest.kind === "upload" ? dest.uploadChunkUrl : null;
    const { width: encWidth, height: encHeight } = encodeDims(input);

    if (dest.kind === "upload" && uploadUrl!.length === 0) {
      throw new Error("encoded-h264 upload destination requires a non-empty uploadChunkUrl.");
    }

    if (resetStream && uploadUrl !== null) {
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
        const res = await fetch(uploadUrl!, {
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

    const tagEncoderError = (err: unknown): Error => {
      if (err instanceof Error) {
        if (err.name !== "WebCodecsUnavailableError" && err.name !== "AbortError") {
          err.name = "WebCodecsEncoderError";
        }
        return err;
      }
      const wrapped = new Error(String(err));
      wrapped.name = "WebCodecsEncoderError";
      return wrapped;
    };

    const encoder = new VideoEncoder({
      output(chunk, metadata) {
        if (failure !== null) return;
        if (observedColorimetry === undefined) {
          observedColorimetry = extractObservedColorimetry(metadata, selected.hardware);
        }
        // Guard against true B-frame reordering (non-monotonic timestamps), while tolerating
        // Windows MediaFoundation 100ns timestamp rounding (~few microseconds).
        if (lastChunkTimestamp !== null && chunk.timestamp + 20 < lastChunkTimestamp) {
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
        if (failure === null) failure = tagEncoderError(err);
        notify();
      },
    });
    encoder.addEventListener("dequeue", notify);
    let encoderConfigured = false;
    const ensureEncoderConfigured = (): void => {
      if (encoderConfigured) return;
      try {
        encoder.configure(selected.config);
      } catch (err) {
        throw tagEncoderError(err);
      }
      encoderConfigured = true;
    };

    const abortListener = () => {
      if (failure === null) failure = signal.reason ?? new DOMException("Export aborted.", "AbortError");
      notify();
    };
    signal.addEventListener("abort", abortListener, { once: true });

    const ENCODER_BACKPRESSURE_TIMEOUT_MS = 20_000;
    const ENCODER_FLUSH_TIMEOUT_MS = 30_000;
    const waitForNotify = (timeoutMs?: number, timeoutMessage?: string): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const wake = (): void => {
          if (timer !== undefined) clearTimeout(timer);
          resolve();
        };
        waiters.add(wake);
        if (timeoutMs !== undefined && timeoutMessage !== undefined) {
          timer = setTimeout(() => {
            waiters.delete(wake);
            const stallErr = tagEncoderError(new Error(timeoutMessage));
            if (failure === null) failure = stallErr;
            try { if (encoder.state !== "closed") encoder.close(); } catch { /* ignore */ }
            notify();
            reject(stallErr);
          }, timeoutMs);
        }
      });

    const isBackground = input.pacing === "background";
    const maxEncodeQueue = isBackground ? 2 : MAX_ENCODE_QUEUE;
    const maxDoubleBuffer = isBackground ? 1 : MAX_DOUBLE_BUFFER;
    const isRealtimeMode = selected.config.latencyMode === "realtime";
    const waitBackpressure = async (): Promise<void> => {
      // Under realtime latency mode, gate cold-start concurrency until frame 0 emits its first
      // chunk so OS media-service creation does not contend with VideoDecoder and broken drivers
      // fail fast. Quality mode encoders may buffer lookahead frames before emitting chunk 0, so
      // allow up to maxEncodeQueue frames in flight to avoid deadlocking on lookahead.
      while (failure === null && !signal.aborted
        && (encoder.encodeQueueSize >= (isRealtimeMode && encodedCount === 0 ? 1 : maxEncodeQueue)
          || inFlightUploadBytes >= MAX_INFLIGHT_H264_BYTES)) {
        const encoderBusy = encoder.encodeQueueSize >= (isRealtimeMode && encodedCount === 0 ? 1 : maxEncodeQueue);
        await waitForNotify(
          encoderBusy ? ENCODER_BACKPRESSURE_TIMEOUT_MS : undefined,
          encoderBusy ? `WebCodecs encoder stalled under backpressure (queue=${encoder.encodeQueueSize}).` : undefined,
        );
      }
      if (failure !== null) throw failure;
      signal.throwIfAborted();
    };

    const reportProgress = createProgressReporter(input.progressUrl, totalFrames);

    const staticCache: { frame: VideoFrame | null } = { frame: null };
    const closeCachedStatic = (): void => {
      if (staticCache.frame !== null) {
        try { staticCache.frame.close(); } catch { /* ignore */ }
        staticCache.frame = null;
      }
    };
    const i420Scratch: { i420?: Uint8Array } = {};
    let pumpEncodeMs = 0;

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
        const bufferFull = pendingEncode.length >= maxDoubleBuffer;
        if (!coldStartBlocked && !bufferFull) break;
        const encoderBusy = coldStartBlocked || encoder.encodeQueueSize > 0;
        await waitForNotify(
          encoderBusy ? ENCODER_BACKPRESSURE_TIMEOUT_MS : undefined,
          encoderBusy ? `WebCodecs encoder stalled waiting for producer slot (queue=${encoder.encodeQueueSize}).` : undefined,
        );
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
            encoder.encode(item.frame, { keyFrame: item.keyFrame });
          } finally {
            inFlightSubmit = false;
            item.frame.close();
            notify();
          }
          pumpEncodeMs += encWaitMs + (performance.now() - encSubmitStart);
          reportProgress(item.ordinal + 1, item.ordinal + 1 === totalFrames);
        }
      } catch (err) {
        if (pumpError === null) pumpError = err;
        if (failure === null) failure = err;
        notify();
      }
    })();

    try {
      const driver = await driveExportFrames({
        totalFrames,
        frameAt: ordinal => input.startFrame + ordinal,
        isBackground,
        progressUrl: input.progressUrl,
        reportProgress,
        getCompletedForHeartbeat: () => encodedCount,
        signal,
        beforeFrame: waitProducerSlot,
        canReuseStatic: () => staticCache.frame !== null,
        async onFrame(step, metrics) {
          const timestamp = timestampAt(step.ordinal);
          const duration = Math.max(1, timestampAt(step.ordinal + 1) - timestamp);
          if (step.isStaticReuse) {
            const vf = new VideoFrame(staticCache.frame!, { timestamp, duration });
            pendingEncode.push({ ordinal: step.ordinal, frame: vf, keyFrame: step.ordinal % gop === 0 });
            notify();
            return;
          }
          closeCachedStatic();
          const rendered = await deps.renderFrameToCanvas(step.frame, signal, step.prefetchTarget);
          metrics.addDecodeMs(rendered.decodeMs);
          metrics.addRenderMs(rendered.renderMs);
          if (failure !== null) throw failure;
          if (pumpError !== null) throw pumpError;
          signal.throwIfAborted();

          const vf = createVideoFrameFromCanvas(
            rendered.canvas,
            timestamp,
            duration,
            rendered.isReadback2d === true,
            i420Scratch,
          );
          if (step.staticKey !== null && step.nextStaticKey === step.staticKey) {
            staticCache.frame = vf;
            try {
              const queued = new VideoFrame(staticCache.frame, { timestamp, duration });
              pendingEncode.push({ ordinal: step.ordinal, frame: queued, keyFrame: step.ordinal % gop === 0 });
            } catch (err) {
              closeCachedStatic();
              throw err;
            }
          } else {
            pendingEncode.push({ ordinal: step.ordinal, frame: vf, keyFrame: step.ordinal % gop === 0 });
          }
          notify();
          if (isBackground) {
            // Bound shared GPU queue depth to 1 frame so Chromium's UI/Timeline compositor never starves.
            await deps.waitSubmittedWorkDone?.();
          }
        },
      });

      producerDone = true;
      notify();
      await encodePump;
      if (failure !== null) throw failure;
      if (pumpError !== null) throw pumpError;
      signal.throwIfAborted();

      const flushStart = performance.now();
      if (encoderConfigured) {
        await new Promise<void>((resolveFlush, rejectFlush) => {
          let settled = false;
          let flushTimer: ReturnType<typeof setTimeout> | undefined;
          const finish = (cb: () => void) => {
            if (settled) return;
            settled = true;
            if (flushTimer !== undefined) clearTimeout(flushTimer);
            signal.removeEventListener("abort", onFlushAbort);
            cb();
          };
          const onFlushAbort = () => {
            finish(() => {
              try { if (encoder.state !== "closed") encoder.close(); } catch { /* ignore */ }
              rejectFlush(signal.reason ?? new DOMException("Export aborted during encoder flush.", "AbortError"));
            });
          };
          if (signal.aborted) {
            onFlushAbort();
            return;
          }
          signal.addEventListener("abort", onFlushAbort, { once: true });
          flushTimer = setTimeout(() => {
            finish(() => {
              try { if (encoder.state !== "closed") encoder.close(); } catch { /* ignore */ }
              rejectFlush(tagEncoderError(new Error(`WebCodecs encoder flush timed out after ${ENCODER_FLUSH_TIMEOUT_MS}ms.`)));
            });
          }, ENCODER_FLUSH_TIMEOUT_MS);
          encoder.flush().then(
            () => {
              finish(() => resolveFlush());
            },
            (err: unknown) => {
              finish(() => rejectFlush(signal.aborted ? (signal.reason ?? err) : tagEncoderError(err)));
            },
          );
        });
      }
      driver.addEncodeMs(pumpEncodeMs + (performance.now() - flushStart));
      scheduleUpload(true);
      await uploadChain;
      await deps.waitSubmittedWorkDone?.();
      if (failure !== null) throw failure;
      signal.throwIfAborted();

      if (encodedCount !== totalFrames) {
        const err = new Error(`WebCodecs encoder produced ${encodedCount} of ${totalFrames} frames.`);
        err.name = "WebCodecsEncoderError";
        throw err;
      }
      let inlineMp4: ArrayBuffer | undefined;
      if (localMp4Mode) {
        const mp4Bytes = await muxAnnexBFramesToMp4({
          width: encWidth,
          height: encHeight,
          frameRate: input.frameRate,
          ...(observedColorimetry === undefined ? {} : { colorimetry: observedColorimetry }),
          frames: collectedLocalFrames,
        });
        bytesWritten = mp4Bytes.byteLength;
        if (dest.kind === "opfs") {
          await writeOpfsFile(dest.opfsKey, mp4Bytes);
        } else {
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
        ...(dest.kind === "opfs" ? { opfsKey: dest.opfsKey } : {}),
        ...(inlineMp4 === undefined ? {} : { inlineMp4 }),
        timings: driver.toTimings(),
      };
    } finally {
      producerDone = true;
      notify();
      await encodePump.catch(() => undefined);
      while (pendingEncode.length > 0) {
        try { pendingEncode.pop()!.frame.close(); } catch { /* ignore */ }
      }
      closeCachedStatic();
      deps.clearPrefetch?.();
      signal.removeEventListener("abort", abortListener);
      encoder.removeEventListener("dequeue", notify);
      await closeVideoEncoderSafely(encoder, encoderConfigured);
      await deps.waitSubmittedWorkDone?.().catch(() => undefined);
      await uploadChain.catch(() => undefined);
    }
  }

  async function runRawRgbaAttempt(
    input: RawRgbaRequest,
    signal: AbortSignal,
  ): Promise<BrowserVisualExportResult> {
    const totalFrames = input.endFrameExclusive - input.startFrame;
    const bytesPerPixel = input.bitDepth === 16 ? 8 : 4;
    const frameBytes = input.width * input.height * bytesPerPixel;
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
    let hasSentAnyFrame = false;
    let rawEncodeMs = 0;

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
      rawEncodeMs += performance.now() - readStart;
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
      rawEncodeMs += performance.now() - waitStart;
      submittedFrames += count;
      reportProgress(submittedFrames, submittedFrames === totalFrames);
    };

    const isBackground = input.pacing === "background";
    try {
      const driver = await driveExportFrames({
        totalFrames,
        frameAt: ordinal => input.startFrame + ordinal,
        isBackground,
        progressUrl: input.progressUrl,
        reportProgress,
        getCompletedForHeartbeat: () => submittedFrames,
        signal,
        beforeFrame: async () => { if (failure !== null) throw failure; },
        canReuseStatic: () => hasSentAnyFrame || pendingSlot !== null,
        async onFrame(step, metrics) {
          if (step.isStaticReuse) {
            // Ensure the base frame is drained & uploaded before repeating it on the host sink.
            if (pendingSlot !== null) await drainPendingSlot();
            pendingRepeats += 1;
            if (pendingRepeats >= RAW_STATIC_REPEAT_FLUSH) {
              await flushPendingRepeats();
            }
            return;
          }

          if (pendingRepeats > 0) {
            await flushPendingRepeats();
          }

          const slot: 0 | 1 = nextSlot;
          nextSlot = slot === 0 ? 1 : 0;
          const rendered = await deps.renderFrameToPackSlot(
            step.frame,
            slot,
            input.alpha,
            input.bitDepth,
            input.background,
            signal,
            step.prefetchTarget,
          );
          metrics.addDecodeMs(rendered.decodeMs);
          metrics.addRenderMs(rendered.renderMs);
          if (failure !== null) throw failure;
          signal.throwIfAborted();

          // Previous frame's readback buffer copy ran concurrently with this frame's decode + draw; drain it now.
          if (pendingSlot !== null) {
            await drainPendingSlot();
          }
          pendingSlot = slot;
          if (isBackground) {
            await drainPendingSlot();
          }
        },
      });

      if (pendingSlot !== null) {
        await drainPendingSlot();
      }
      if (pendingRepeats > 0) {
        await flushPendingRepeats();
      }
      const flushStart = performance.now();
      await uploadChain;
      await deps.waitSubmittedWorkDone?.();
      driver.addEncodeMs(rawEncodeMs + (performance.now() - flushStart));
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
        timings: driver.toTimings(),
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
    const explicitFrames = input.frames;
    const totalFrames = explicitFrames !== undefined ? explicitFrames.length : input.endFrameExclusive - input.startFrame;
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

    let bytesWritten = 0;
    let encodedOutputs = 0;
    let slotInPage = 0;
    let pageIndex = 0;
    let hasLastFrame = false;
    let cachedStillBlob: Uint8Array | null = null;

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
      const driver = await driveExportFrames({
        totalFrames,
        frameAt: ordinal => (explicitFrames !== undefined ? explicitFrames[ordinal]! : input.startFrame + ordinal),
        isBackground: false,
        progressUrl: input.progressUrl,
        reportProgress,
        getCompletedForHeartbeat: () => encodedOutputs,
        signal,
        canReuseStatic: () => hasLastFrame,
        async onFrame(step, metrics) {
          if (!step.isStaticReuse) {
            const rendered = await deps.renderFrameToPackSlot(
              step.frame,
              0,
              input.alpha,
              8,
              input.background,
              signal,
              step.prefetchTarget,
            );
            metrics.addDecodeMs(rendered.decodeMs);
            metrics.addRenderMs(rendered.renderMs);
            signal.throwIfAborted();
            const readStart = performance.now();
            await deps.readPackedSlot(0, frameScratch, signal);
            metrics.addEncodeMs(performance.now() - readStart);
            hasLastFrame = true;
            cachedStillBlob = null;
          }

          if (composer !== undefined && geometry !== undefined) {
            const encodeStart = performance.now();
            composer.placeFrame(slotInPage, frameScratch, input.stillFrames?.[step.ordinal]);
            slotInPage += 1;
            if (slotInPage === perPage || step.ordinal === totalFrames - 1) {
              const blob = await encodeRgbaBufferToBlob(
                composer.pixels,
                geometry.sheetWidth,
                geometry.sheetHeight,
                input.format,
                input.quality,
              );
              const encoded = new Uint8Array(await blob.arrayBuffer());
              metrics.addEncodeMs(performance.now() - encodeStart);
              await uploadStill(pageIndex, encoded);
              pageIndex += 1;
              slotInPage = 0;
              composer.reset();
            } else {
              metrics.addEncodeMs(performance.now() - encodeStart);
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
              metrics.addEncodeMs(performance.now() - encodeStart);
              if (step.staticKey !== null) cachedStillBlob = encoded;
            }
            await uploadStill(step.ordinal, encoded);
          }
          reportProgress(step.ordinal + 1, step.ordinal + 1 === totalFrames);
        },
      });

      await deps.waitSubmittedWorkDone?.();
      return {
        encodedOutputs,
        bytesWritten,
        timings: driver.toTimings(),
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
          const isEncoderError = error instanceof Error
            && (error.name === "WebCodecsUnavailableError" || error.name === "WebCodecsEncoderError");
          if (signal.aborted || isFatalGpuRenderError(error) || !isEncoderError) throw error;
          if (candidate.config.latencyMode === "quality"
            && error instanceof Error
            && (error.name === "WebCodecsUnavailableError" || error.name === "WebCodecsEncoderError")) {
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
