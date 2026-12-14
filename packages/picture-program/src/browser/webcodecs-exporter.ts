import type { PictureOutputColorimetry } from "../types.js";

export type WebCodecsExportRequest = {
  readonly startFrame: number;
  readonly endFrameExclusive: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly bitrate: number;
  readonly gopFrames: number;
  readonly uploadChunkUrl: string;
  readonly progressUrl?: string;
};

export type WebCodecsExportTimings = {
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
};

export type WebCodecsExportResult = {
  readonly encodedFrames: number;
  readonly codec: string;
  readonly hardwareEncoder: boolean;
  readonly bytesWritten: number;
  readonly timings: WebCodecsExportTimings;
  readonly colorimetry?: PictureOutputColorimetry;
  readonly encoderFallback?: string;
};

export type WebCodecsFrameRenderResult = {
  readonly canvas: HTMLCanvasElement;
  readonly decodeMs: number;
  readonly renderMs: number;
  readonly tierCUsed: boolean;
};

export type WebCodecsExportDeps = {
  readonly renderFrameToCanvas: (
    frame: number,
    signal: AbortSignal,
    nextPrefetchFrame?: number,
  ) => Promise<WebCodecsFrameRenderResult>;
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
  };
};

/**
 * Self-contained browser zero-copy WebCodecs H.264 Annex-B export driver.
 * Pulls frames directly from the unified WebGPU presentation canvas (`new VideoFrame(canvas)`),
 * tries hardware encoding first (VideoToolbox / NVENC / AMF / QSV / MF / VAAPI) with automatic
 * runtime retry across profiles and graceful zero-copy software WebCodecs (`prefer-software`) fallback,
 * streaming compressed Annex-B chunks over local HTTP.
 * Must remain free of outer module-level runtime captures so it can be embedded directly in programme documents.
 */
export function createWebCodecsExporter(deps: WebCodecsExportDeps) {
  const MAX_ENCODE_QUEUE = 6;
  const MAX_DOUBLE_BUFFER = 2;
  const MAX_INFLIGHT_UPLOAD_BYTES = 16 * 1024 * 1024;
  const CHUNK_BATCH_BYTES = 512 * 1024;
  const CHUNK_BATCH_FRAMES = 16;

  type EncoderCandidate = {
    readonly config: VideoEncoderConfig;
    readonly hardware: boolean;
    readonly label: string;
    readonly quantizer?: number;
  };

  function computeQuantizer(input: Pick<WebCodecsExportRequest, "bitrate" | "width" | "height" | "fps">): number {
    const pixelsPerSecond = Math.max(1, input.width * input.height * Math.max(1, input.fps));
    const bpp = Math.max(0.01, input.bitrate / pixelsPerSecond);
    // H.264 ~6-QP-per-bitrate-doubling law anchored at standard tier (0.2251 bpp -> QP 20):
    // draft (6 Mbps @ 1080p30) -> QP 27, standard (14 Mbps @ 1080p30) -> QP 20, high (26 Mbps @ 1080p30) -> QP 15.
    return Math.max(12, Math.min(34, Math.round(20 - 6 * Math.log2(bpp / 0.2251))));
  }

  function isWindowsPlatform(): boolean {
    if (typeof navigator === "undefined") return false;
    const ua = typeof navigator.userAgent === "string" ? navigator.userAgent : "";
    const plat = typeof navigator.platform === "string" ? navigator.platform : "";
    return /\bWindows\b/i.test(ua) || /^Win/i.test(plat);
  }

  async function collectEncoderCandidates(input: WebCodecsExportRequest, signal?: AbortSignal): Promise<EncoderCandidate[]> {
    signal?.throwIfAborted();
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

    const preferWindowsHwCqp = isWindowsPlatform();
    const targetQuantizer = computeQuantizer(input);

    const accelOrder: readonly { readonly accel: HardwareAcceleration; readonly hardware: boolean; readonly tag: string }[] = [
      { accel: "prefer-hardware", hardware: true, tag: "hw" },
      { accel: "prefer-software", hardware: false, tag: "sw" },
      { accel: "no-preference", hardware: false, tag: "auto" },
    ];
    const supported: EncoderCandidate[] = [];
    for (const tier of accelOrder) {
      let tierQualityCount = 0;
      let tierRealtimeFallback: EncoderCandidate | undefined;
      for (const codec of codecCandidates) {
        signal?.throwIfAborted();
        let qualityAccepted = false;
        // On Windows MediaFoundation (Intel QSV / Xe-LPG, etc.), bitrate-controlled VBR/CBR modes
        // initialize every GOP at QP ~40 with a -1/frame ramp and clamp min QP, starving short
        // prerender segments and exports to ~3-4 Mbps regardless of target bitrate. Hardware CQP
        // (`bitrateMode: "quantizer"`) bypasses the broken MFT rate controller with exact per-frame QP.
        if (tier.hardware && preferWindowsHwCqp) {
          const quantizerConfig: VideoEncoderConfig = {
            codec,
            width: input.width,
            height: input.height,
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
                label: `${tier.tag}:${codec}:cqp${targetQuantizer}`,
                quantizer: targetQuantizer,
              });
              qualityAccepted = true;
            }
          } catch {
            // Fall through to VBR quality candidate.
          }
        }
        // Prefer offline VBR quality mode over WebRTC-style realtime rate control, which uses a tight
        // sliding VBV window that starves subsequent frames (QP=51) after high-entropy/grain bursts.
        const qualityConfig: VideoEncoderConfig = {
          codec,
          width: input.width,
          height: input.height,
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
            supported.push({ config: qualityConfig, hardware: tier.hardware, label: `${tier.tag}:${codec}:quality` });
            qualityAccepted = true;
          }
        } catch {
          // Try realtime fallback / next codec candidate.
        }
        if (qualityAccepted) {
          tierQualityCount += 1;
        }
        // Keep one realtime fallback per tier so drivers that reject quality mode or emit reordered
        // B-frames under quality mode can fall back cleanly within the same hardware tier.
        if (tierRealtimeFallback === undefined) {
          const realtimeConfig: VideoEncoderConfig = {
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
            const check = await VideoEncoder.isConfigSupported(realtimeConfig);
            if (check.supported) {
              tierRealtimeFallback = { config: realtimeConfig, hardware: tier.hardware, label: `${tier.tag}:${codec}:realtime` };
            }
          } catch {
            // Try next codec candidate.
          }
        }
        // Keep at most 2 hardware quality codecs (+1 realtime fallback), and 1 quality (+1 realtime) for sw/auto.
        if (!tier.hardware && (tierQualityCount >= 1 || (!qualityAccepted && tierRealtimeFallback !== undefined))) break;
        if (tier.hardware && tierQualityCount >= 2) break;
      }
      if (tierRealtimeFallback !== undefined) {
        supported.push(tierRealtimeFallback);
      }
    }
    return supported;
  }

  async function runAttempt(
    input: WebCodecsExportRequest,
    selected: EncoderCandidate,
    resetStream: boolean,
    signal: AbortSignal,
  ): Promise<WebCodecsExportResult> {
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
          if (cs !== undefined && cs !== null && cs.matrix !== "rgb" && cs.matrix !== null && cs.matrix !== undefined) {
            const rawMatrix = cs.matrix;
            const matrix: "bt709" | "bt601" =
              rawMatrix === "smpte170m" || rawMatrix === "bt470bg" ? "bt601" : "bt709";
            // OpenH264 software encoding converts RGB canvas input to limited-range YUV420 even when
            // Chromium propagates fullRange=true from the RGB canvas VideoFrame on Linux/SwiftShader.
            const range: "limited" | "full" = selected.hardware && cs.fullRange === true ? "full" : "limited";
            observedColorimetry = {
              primaries: "bt709",
              transfer: "bt709",
              matrix,
              range,
              bitDepth: 8,
            };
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
      try {
        if (encoder.state !== "closed") encoder.close();
      } catch {
        // Ignore close errors during abort.
      }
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
          || inFlightUploadBytes >= MAX_INFLIGHT_UPLOAD_BYTES)) {
        await new Promise<void>((resolve) => waiters.add(resolve));
      }
      if (failure !== null) throw failure;
      signal.throwIfAborted();
    };

    let lastProgressAt = 0;
    const reportProgress = (completedFrames: number, force = false): void => {
      if (!input.progressUrl) return;
      const now = performance.now();
      if (!force && now - lastProgressAt < 120) return;
      lastProgressAt = now;
      void fetch(input.progressUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ completedFrames, totalFrames }),
      }).catch(() => undefined);
    };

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
      // exact broadcast colorimetry (diff <= 1) and avoids Chromium's extra RGB->YUV pass.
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
      const decodeStats = deps.getDecodeStats?.();
      const renderStats = deps.getRenderStats?.();
      return {
        encodedFrames: encodedCount,
        codec: selected.config.codec,
        hardwareEncoder: selected.hardware,
        bytesWritten,
        ...(observedColorimetry === undefined ? {} : { colorimetry: observedColorimetry }),
        timings: {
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
          }),
        },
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

  return {
    resolveQuantizer: computeQuantizer,
    async exportRange(
      input: WebCodecsExportRequest,
      signal: AbortSignal,
    ): Promise<WebCodecsExportResult> {
      signal.throwIfAborted();
      const totalFrames = input.endFrameExclusive - input.startFrame;
      if (totalFrames <= 0) throw new Error("WebCodecs export frame range is empty.");

      const candidates = await collectEncoderCandidates(input, signal);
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
          const result = await runAttempt(input, candidate, index > 0, signal);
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
