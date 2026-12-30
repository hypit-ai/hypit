import type { PictureProgramUpdate } from "@hypit/picture-program";
import type { GpuRendererInfo } from "./hardware.js";
import {
  RemoteRawRgbaDisallowedError,
  type PictureFrameCaptureWorker,
  type WorkerStillExportResult,
  type WorkerVisualExportResult,
} from "./types.js";

/** How long a cancelled worker may take to stop before it is terminated. */
const CANCEL_SETTLE_MS = 5_000;
const UPDATE_TIMEOUT_MS = 30_000;
const CAPTURE_TIMEOUT_MS = 90_000;

export type PictureWorkerRequestKind = "update" | "captureFrame" | "exportVisualRange" | "exportStills";

/** Message delivery to one Picture Worker. Everything about waiting for it belongs to the session. */
export type PictureWorkerTransport = {
  readonly gpuInfo?: GpuRendererInfo;
  /** Whether uncompressed frames may travel over this connection. */
  readonly allowsRawFrames: boolean;
  /** Rewrite a stage URL into the form the worker's page resolves. */
  stageUrl(url: string): string;
  request(kind: PictureWorkerRequestKind, payload: Record<string, unknown>): {
    readonly result: Promise<unknown>;
    cancel(): void;
  };
  /** Stop the worker. `immediate` skips its graceful shutdown. */
  terminate(immediate: boolean): Promise<void>;
};

function capturedImage(value: unknown): Uint8Array {
  const base64 = typeof value === "string"
    ? value
    : value !== null && typeof value === "object" && typeof (value as { base64?: unknown }).base64 === "string"
      ? (value as { base64: string }).base64
      : "";
  if (base64.length === 0) throw new Error("Picture Worker returned no frame image.");
  return Buffer.from(base64, "base64");
}

/**
 * The one place that waits for a Picture Worker. A cancelled or silent worker is terminated after a
 * fixed time, so it can never hold the render queue; the caller then opens a new one.
 */
export function openPictureWorkerSession(
  transport: PictureWorkerTransport,
  lifetime?: AbortSignal,
): PictureFrameCaptureWorker {
  let ended: Promise<void> | undefined;
  const end = (immediate: boolean): Promise<void> => {
    lifetime?.removeEventListener("abort", endWithLifetime);
    ended ??= transport.terminate(immediate);
    return ended;
  };
  const endWithLifetime = () => { void end(true).catch(() => undefined); };
  lifetime?.addEventListener("abort", endWithLifetime, { once: true });

  const call = async <T>(
    kind: PictureWorkerRequestKind,
    payload: Record<string, unknown>,
    signal: AbortSignal | undefined,
    timeoutMs?: number,
  ): Promise<T> => {
    signal?.throwIfAborted();
    if (ended !== undefined) throw new Error("Picture Worker is closed.");
    const request = transport.request(kind, payload);
    request.result.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    const silent = new Promise<never>((_, reject) => {
      const giveUp = (reason: unknown) => {
        void end(true).catch(() => undefined);
        reject(reason);
      };
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => giveUp(new Error(`Picture Worker did not finish ${kind} within ${timeoutMs / 1000} seconds.`)), timeoutMs);
      }
      abort = () => {
        clearTimeout(timer);
        request.cancel();
        timer = setTimeout(() => giveUp(signal!.reason), CANCEL_SETTLE_MS);
      };
      signal?.addEventListener("abort", abort, { once: true });
    });
    try {
      const value = await Promise.race([request.result, silent]);
      signal?.throwIfAborted();
      return value as T;
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timer);
      if (abort !== undefined) signal?.removeEventListener("abort", abort);
    }
  };

  const withStageUrls = <T extends object>(request: T, keys: readonly string[]): T => {
    const rewritten: Record<string, unknown> = { ...(request as Record<string, unknown>) };
    for (const key of keys) {
      if (typeof rewritten[key] === "string") rewritten[key] = transport.stageUrl(rewritten[key]);
    }
    return rewritten as T;
  };

  return {
    get alive() { return ended === undefined; },
    ...(transport.gpuInfo === undefined ? {} : { gpuInfo: transport.gpuInfo }),
    async update(update: PictureProgramUpdate, signal) {
      const result = await call<{ readonly revision?: number } | undefined>("update", { update }, signal, UPDATE_TIMEOUT_MS);
      if (result?.revision !== update.revision) throw new Error("Picture Worker did not acknowledge the installed program.");
    },
    async capture(frame, transparent, signal, options) {
      const format = options?.format === "jpg" ? "jpg" : "png";
      const quality = options?.quality !== undefined && Number.isFinite(options.quality)
        ? Math.max(0.1, Math.min(1, options.quality))
        : 0.92;
      return capturedImage(await call("captureFrame", { frame, transparent, format, quality }, signal, CAPTURE_TIMEOUT_MS));
    },
    async exportVisualRange(request, signal) {
      if (request.sink === "raw-rgba" && !transport.allowsRawFrames) throw new RemoteRawRgbaDisallowedError();
      const located = withStageUrls(request, ["progressUrl", "uploadChunkUrl"]);
      const result = await call<WorkerVisualExportResult | undefined>("exportVisualRange", {
        request: located.sink === "encoded-h264" && located.destination.kind === "upload"
          ? { ...located, destination: withStageUrls(located.destination, ["uploadChunkUrl"]) }
          : located,
      }, signal);
      if (typeof result?.encodedFrames !== "number") throw new Error("Picture Worker visual export returned no summary.");
      return result;
    },
    async exportStills(request, signal) {
      const result = await call<WorkerStillExportResult | undefined>("exportStills", {
        request: withStageUrls(request, ["progressUrl", "uploadStillUrl"]),
      }, signal);
      if (typeof result?.encodedOutputs !== "number") throw new Error("Picture Worker still export returned no summary.");
      return result;
    },
    close: () => end(false),
  };
}
