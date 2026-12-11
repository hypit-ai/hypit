import type { PictureOutputColorimetry } from "../types.js";

export type BrowserVisualExportSink = "encoded-h264" | "raw-rgba";

export type BrowserVisualExportRequest =
  | {
      readonly sink: "encoded-h264";
      readonly startFrame: number;
      readonly endFrameExclusive: number;
      readonly width: number;
      readonly height: number;
      readonly fps: number;
      readonly bitrate: number;
      readonly gopFrames: number;
      readonly uploadChunkUrl: string;
      readonly progressUrl?: string;
    }
  | {
      readonly sink: "raw-rgba";
      readonly startFrame: number;
      readonly endFrameExclusive: number;
      readonly width: number;
      readonly height: number;
      readonly fps: number;
      readonly alpha: "opaque" | "straight";
      readonly background?: string;
      readonly uploadChunkUrl: string;
      readonly progressUrl?: string;
    };

export type BrowserVisualExportTimings = {
  readonly decodeMs: number;
  readonly renderMs: number;
  readonly encodeMs: number;
  readonly tierCFrames: number;
  readonly staticReuseFrames: number;
  readonly decoderResets?: number;
  readonly decoderMode?: "hw" | "sw" | "mixed" | "none";
  readonly peakSurfaces?: number;
  readonly tierCSpawns?: number;
  readonly htmlLeafRasterizations?: number;
  readonly float16Surfaces?: number;
  readonly canvasInputCpuReadbacks?: number;
  readonly peakWebGlCanvasContexts?: number;
};

export type BrowserVisualExportResult = {
  readonly sink: BrowserVisualExportSink;
  readonly encodedFrames: number;
  readonly codec?: string;
  readonly hardwareEncoder: boolean;
  readonly bytesWritten: number;
  readonly timings: BrowserVisualExportTimings;
  readonly colorimetry?: PictureOutputColorimetry;
  readonly encoderFallback?: string;
};

export type BrowserCanvasRenderResult = {
  readonly canvas: HTMLCanvasElement;
  readonly decodeMs: number;
  readonly renderMs: number;
  readonly tierCUsed: boolean;
};

export type BrowserPackRenderResult = {
  readonly decodeMs: number;
  readonly renderMs: number;
  readonly tierCUsed: boolean;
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
    readonly htmlLeafRasterizations: number;
    readonly float16Surfaces?: number;
    readonly canvasInputCpuReadbacks?: number;
    readonly peakWebGlCanvasContexts?: number;
  };
};

/**
 * Self-contained browser visual export driver supporting two orthogonal output sinks over the
 * unified frame preparation, 1-frame decode prefetch, and static-frame reuse loop:
 * - `encoded-h264`: zero-copy `new VideoFrame(canvas)` -> WebCodecs VideoEncoder Annex-B stream
 * - `raw-rgba`: GPU unpremultiply pack pass -> double-buffered WebGPU staging readback ->
 *   streaming raw RGBA frames (with zero-body static-frame repeat signals) straight to FFmpeg.
 * Must remain free of outer module-level runtime captures so it can be embedded directly in programme documents.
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
    readonly label: string;
  };

  function buildTimings(
    totalFrames: number,
    totalDecodeMs: number,
    totalRenderMs: number,
    totalEncodeMs: number,
    tierCFrames: number,
    staticReuseFrames: number,
  ): BrowserVisualExportTimings {
    const decodeStats = deps.getDecodeStats?.();
    const renderStats = deps.getRenderStats?.();
    return {
      decodeMs: Number((totalDecodeMs / totalFrames).toFixed(2)),
      renderMs: Number((totalRenderMs / totalFrames).toFixed(2)),
      encodeMs: Number((totalEncodeMs / totalFrames).toFixed(2)),
      tierCFrames,
      staticReuseFrames,
      ...(decodeStats === undefined ? {} : {
        decoderResets: decodeStats.decoderResets,
        decoderMode: decodeStats.decoderMode,
        peakSurfaces: decodeStats.peakInFlightSurfaces,
      }),
      ...(renderStats === undefined ? {} : {
        htmlLeafRasterizations: renderStats.htmlLeafRasterizations,
        ...(renderStats.float16Surfaces === undefined ? {} : { float16Surfaces: renderStats.float16Surfaces }),
        ...(renderStats.canvasInputCpuReadbacks === undefined ? {} : { canvasInputCpuReadbacks: renderStats.canvasInputCpuReadbacks }),
        ...(renderStats.peakWebGlCanvasContexts === undefined ? {} : { peakWebGlCanvasContexts: renderStats.peakWebGlCanvasContexts }),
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

  async function collectEncoderCandidates(input: EncodedH264Request): Promise<EncoderCandidate[]> {
    if (typeof VideoEncoder !== "function" || typeof VideoFrame !== "function") return [];
    // H.264 4:2:0 requires even dimensions.
    if (input.width < 2 || input.height < 2 || (input.width & 1) !== 0 || (input.height & 1) !== 0) {
      return [];
    }
    const pixels = input.width * input.height;
    // Main profile first for broader Windows MediaFoundation / Intel QSV / AMD AMF reliability,
    // followed by High and Constrained Baseline profiles.
    const codecCandidates = pixels <= 1920 * 1080
      ? (input.fps <= 30.5
        ? ["avc1.4d4028", "avc1.640028", "avc1.42e028", "avc1.64002a", "avc1.640032"]
        : ["avc1.4d402a", "avc1.64002a", "avc1.42e02a", "avc1.640032", "avc1.640034"])
      : ["avc1.4d4033", "avc1.640033", "avc1.640034", "avc1.42e033"];

    const accelOrder: readonly { readonly accel: HardwareAcceleration; readonly hardware: boolean; readonly tag: string }[] = [
      { accel: "prefer-hardware", hardware: true, tag: "hw" },
      { accel: "prefer-software", hardware: false, tag: "sw" },
      { accel: "no-preference", hardware: false, tag: "auto" },
    ];
    const supported: EncoderCandidate[] = [];
    for (const tier of accelOrder) {
      for (const codec of codecCandidates) {
        const candidate: VideoEncoderConfig = {
          codec,
          width: input.width,
          height: input.height,
          bitrate: input.bitrate,
          framerate: input.fps,
          latencyMode: "realtime",
          hardwareAcceleration: tier.accel,
          avc: { format: "annexb" },
        };
        try {
          const check = await VideoEncoder.isConfigSupported(candidate);
          if (check.supported) {
            supported.push({ config: candidate, hardware: tier.hardware, label: `${tier.tag}:${codec}` });
            // Keep at most 2 hardware codecs + 1 software + 1 auto to bound retry time.
            if (!tier.hardware) break;
            if (supported.filter(item => item.hardware).length >= 2) break;
          }
        } catch {
          // Try next codec candidate.
        }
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

    if (resetStream) {
      const sep = input.uploadChunkUrl.includes("?") ? "&" : "?";
      const resetRes = await fetch(`${input.uploadChunkUrl}${sep}reset=1`, {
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

    let pendingParts: Uint8Array[] = [];
    let pendingBytes = 0;
    let pendingFrames = 0;

    const scheduleUpload = (force = false): void => {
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
        const res = await fetch(input.uploadChunkUrl, {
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
        pendingParts.push(buf);
        pendingBytes += buf.byteLength;
        pendingFrames += 1;
        scheduleUpload(false);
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

    const waitBackpressure = async (): Promise<void> => {
      // Gate pipeline concurrency until the hardware/software encoder produces its first chunk.
      // This prevents one-time OS media-service cold-start (VideoToolbox / MediaFoundation session
      // creation) from overlapping with VideoDecoder requests on the same GPU media thread, and
      // lets broken hardware encoders fail fast on frame 0 without wasting decoded frames.
      while (failure === null && !signal.aborted
        && (encoder.encodeQueueSize >= (encodedCount === 0 ? 1 : MAX_ENCODE_QUEUE)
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
      canvas: HTMLCanvasElement,
      timestamp: number,
      duration: number,
    ): VideoFrame => {
      // On bare-headless Linux SwiftShader, rendered.canvas is the CPU 2D readback canvas
      // (#hypit-readback-2d). Feeding a CPU 2D canvas directly to software OpenH264 encodes
      // full-range (0..255) YUV, whereas remuxing emits standard limited-range BT.709 (tv).
      // Packing the already-CPU RGBA pixels straight into limited-range BT.709 I420 yields
      // exact broadcast colorimetry and avoids Chromium's extra RGB->YUV pass.
      if (!selected.hardware && canvas.id === "hypit-readback-2d") {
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
    let tierCFrames = 0;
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
        const coldStartBlocked = encodedCount === 0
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
            encoder.encode(item.frame, { keyFrame: item.keyFrame });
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
        const rendered = await deps.renderFrameToCanvas(frame, signal, prefetchTarget);
        totalDecodeMs += rendered.decodeMs;
        totalRenderMs += rendered.renderMs;
        if (rendered.tierCUsed) tierCFrames += 1;
        lastStaticKey = staticKey;
        if (failure !== null) throw failure;
        if (pumpError !== null) throw pumpError;
        signal.throwIfAborted();

        const vf = createVideoFrameFromCanvas(rendered.canvas, timestamp, duration);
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
      return {
        sink: "encoded-h264",
        encodedFrames: encodedCount,
        codec: selected.config.codec,
        hardwareEncoder: selected.hardware,
        bytesWritten,
        ...(observedColorimetry === undefined ? {} : { colorimetry: observedColorimetry }),
        timings: buildTimings(totalFrames, totalDecodeMs, totalRenderMs, totalEncodeMs, tierCFrames, staticReuseFrames),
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
    let tierCFrames = 0;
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
        if (rendered.tierCUsed) tierCFrames += 1;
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
        timings: buildTimings(totalFrames, totalDecodeMs, totalRenderMs, totalEncodeMs, tierCFrames, staticReuseFrames),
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

  return {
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

      const candidates = await collectEncoderCandidates(input);
      if (candidates.length === 0) {
        const err = new Error("WebCodecs H.264 encoder is unavailable for the requested configuration.");
        err.name = "WebCodecsUnavailableError";
        throw err;
      }

      const priorFailures: string[] = [];
      let lastError: unknown;
      for (let index = 0; index < candidates.length; index++) {
        signal.throwIfAborted();
        const candidate = candidates[index]!;
        try {
          const result = await runEncodedH264Attempt(input, candidate, index > 0, signal);
          if (priorFailures.length > 0) {
            return { ...result, encoderFallback: priorFailures.join("; ") };
          }
          return result;
        } catch (error) {
          if (signal.aborted) throw error;
          lastError = error;
          const message = error instanceof Error ? error.message : String(error);
          priorFailures.push(`${candidate.label}: ${message}`);
        }
      }
      throw lastError ?? new Error("All WebCodecs H.264 encoder candidates failed.");
    },
  };
}
