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

export type WebCodecsExportResult = {
  readonly encodedFrames: number;
  readonly codec: string;
  readonly hardwareEncoder: boolean;
  readonly bytesWritten: number;
};

export type WebCodecsExportDeps = {
  readonly renderFrameToCanvas: (
    frame: number,
    signal: AbortSignal,
  ) => Promise<HTMLCanvasElement>;
  readonly getStaticSignature: (frame: number) => string | null;
  readonly hasDynamicVisualAt: (frame: number) => boolean;
};

/**
 * Self-contained browser zero-copy WebCodecs H.264 Annex-B export driver.
 * Pulls frames directly from the unified WebGL2 presentation canvas (`new VideoFrame(canvas)`),
 * encodes on hardware (macOS VideoToolbox, Windows NVENC/AMF/QSV/MF, Linux VAAPI) with graceful
 * software WebCodecs fallback, and streams compressed Annex-B chunks over local HTTP.
 * Must remain free of outer module-level runtime captures so it can be embedded directly in programme documents.
 */
export function createWebCodecsExporter(deps: WebCodecsExportDeps) {
  const MAX_ENCODE_QUEUE = 6;
  const MAX_INFLIGHT_UPLOAD_BYTES = 16 * 1024 * 1024;
  const CHUNK_BATCH_BYTES = 512 * 1024;
  const CHUNK_BATCH_FRAMES = 16;

  async function selectEncoderConfig(input: WebCodecsExportRequest): Promise<{
    readonly config: VideoEncoderConfig;
    readonly hardware: boolean;
  } | null> {
    if (typeof VideoEncoder !== "function" || typeof VideoFrame !== "function") return null;
    // H.264 4:2:0 requires even dimensions.
    if (input.width < 2 || input.height < 2 || (input.width & 1) !== 0 || (input.height & 1) !== 0) {
      return null;
    }
    const pixels = input.width * input.height;
    const codecCandidates = pixels <= 1920 * 1080
      ? (input.fps <= 30.5
        ? ["avc1.640028", "avc1.64002a", "avc1.640032", "avc1.640034", "avc1.4d4028", "avc1.42e028"]
        : ["avc1.64002a", "avc1.640032", "avc1.640034", "avc1.4d402a", "avc1.42e02a"])
      : ["avc1.640033", "avc1.640034", "avc1.640032", "avc1.4d4033", "avc1.42e033"];

    // Try hardware acceleration first with realtime latency (avoids B-frame reordering in Annex-B),
    // then allow browser-selected software/hybrid WebCodecs (still zero-copy from canvas).
    const accelOrder: readonly { readonly accel: HardwareAcceleration; readonly hardware: boolean }[] = [
      { accel: "prefer-hardware", hardware: true },
      { accel: "no-preference", hardware: false },
    ];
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
            return { config: candidate, hardware: tier.hardware };
          }
        } catch {
          // Try next codec candidate.
        }
      }
    }
    return null;
  }

  return {
    async exportRange(
      input: WebCodecsExportRequest,
      signal: AbortSignal,
    ): Promise<WebCodecsExportResult> {
      signal.throwIfAborted();
      const totalFrames = input.endFrameExclusive - input.startFrame;
      if (totalFrames <= 0) throw new Error("WebCodecs export frame range is empty.");

      const selected = await selectEncoderConfig(input);
      if (selected === null) {
        const err = new Error("WebCodecs H.264 encoder is unavailable for the requested configuration.");
        err.name = "WebCodecsUnavailableError";
        throw err;
      }

      const timestampAt = (ordinal: number): number => Math.round((ordinal * 1e6) / input.fps);
      const gop = Math.max(1, Math.round(input.gopFrames));

      let failure: unknown = null;
      let encodedCount = 0;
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
        output(chunk) {
          if (failure !== null) return;
          const expectedTs = timestampAt(encodedCount);
          if (Math.abs(chunk.timestamp - expectedTs) > 2) {
            const err = new Error(
              `WebCodecs encoder emitted out-of-order H.264 frame (expected ${expectedTs}us, got ${chunk.timestamp}us).`,
            );
            err.name = "WebCodecsUnavailableError";
            failure = err;
            notify();
            return;
          }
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
      encoder.configure(selected.config);

      const abortListener = () => {
        if (failure === null) failure = signal.reason ?? new DOMException("Export aborted.", "AbortError");
        notify();
      };
      signal.addEventListener("abort", abortListener, { once: true });

      const waitBackpressure = async (): Promise<void> => {
        while (failure === null && !signal.aborted
          && (encoder.encodeQueueSize >= MAX_ENCODE_QUEUE || inFlightUploadBytes >= MAX_INFLIGHT_UPLOAD_BYTES)) {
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
      let lastCanvas: HTMLCanvasElement | null = null;

      try {
        for (let ordinal = 0; ordinal < totalFrames; ordinal++) {
          await waitBackpressure();
          const frame = input.startFrame + ordinal;
          const staticKey = deps.getStaticSignature(frame);
          const dynamic = deps.hasDynamicVisualAt(frame);
          let canvas: HTMLCanvasElement;
          if (staticKey !== null && !dynamic && staticKey === lastStaticKey && lastCanvas !== null) {
            canvas = lastCanvas;
          } else {
            canvas = await deps.renderFrameToCanvas(frame, signal);
            lastStaticKey = !dynamic ? staticKey : null;
            lastCanvas = canvas;
          }
          if (failure !== null) throw failure;
          signal.throwIfAborted();

          const timestamp = timestampAt(ordinal);
          const duration = Math.max(1, timestampAt(ordinal + 1) - timestamp);
          const vf = new VideoFrame(canvas, { timestamp, duration, alpha: "discard" });
          try {
            encoder.encode(vf, { keyFrame: ordinal % gop === 0 });
          } finally {
            vf.close();
          }
          reportProgress(ordinal + 1, ordinal + 1 === totalFrames);
        }

        await encoder.flush();
        scheduleUpload(true);
        await uploadChain;
        if (failure !== null) throw failure;
        signal.throwIfAborted();

        if (encodedCount !== totalFrames) {
          throw new Error(`WebCodecs encoder produced ${encodedCount} of ${totalFrames} frames.`);
        }
        return {
          encodedFrames: encodedCount,
          codec: selected.config.codec,
          hardwareEncoder: selected.hardware,
          bytesWritten,
        };
      } finally {
        signal.removeEventListener("abort", abortListener);
        try {
          if (encoder.state !== "closed") encoder.close();
        } catch {
          // Ignore close errors.
        }
      }
    },
  };
}
