import type { PictureWorkerDeviceFailureKind } from "../worker-protocol.js";
import type { PictureCompositor } from "./compositor/types.js";

export type DisplaySurfaceState = "idle" | "ready" | "recovering" | "failed";
export type DisplaySurfaceFailureKind = PictureWorkerDeviceFailureKind;
export const MIN_RENDER_DENSITY = 0.25;
export const MAX_RENDER_DENSITY = 4;

export type DisplaySurfaceMode = "interactive" | "headless";

export type DisplaySurfaceEvent = {
  readonly state: DisplaySurfaceState;
  readonly epoch: number;
  readonly silent?: boolean;
  readonly gpuBusy?: boolean;
  readonly reason?: string;
  readonly failureKind?: DisplaySurfaceFailureKind;
  readonly message?: string;
};

export type DisplaySurfaceDeps = {
  readonly getCanvasSize: () => { readonly width: number; readonly height: number };
  readonly externalCanvas?: OffscreenCanvas;
  readonly initialMode?: DisplaySurfaceMode;
  readonly createCompositor: (
    canvas: OffscreenCanvas,
    epoch: number,
    onDeviceLost: (reason: string) => void,
  ) => Promise<PictureCompositor>;
  readonly createDeviceLostError: (stage: string) => Error & { code: string };
  readonly onInvalidate: () => void;
};

export type DisplaySurface = {
  readonly getEpoch: () => number;
  readonly getState: () => DisplaySurfaceState;
  readonly getError: () => string | null;
  readonly getMode: () => DisplaySurfaceMode;
  readonly setMode: (mode: DisplaySurfaceMode) => void;
  readonly getEffectiveDensity: (requestedDensity: number) => number;
  readonly getPresentationCanvas: () => OffscreenCanvas;
  readonly getCurrentCompositor: () => PictureCompositor | undefined;
  readonly ensureCompositor: () => PictureCompositor;
  readonly ensureReady: (signal?: AbortSignal, timeoutMs?: number) => Promise<PictureCompositor>;
  readonly presentExternalFrame: (source: CanvasImageSource | VideoFrame, requestedDensity: number) => boolean;
  readonly markLost: (reason: string) => void;
  readonly subscribe: (fn: (event: DisplaySurfaceEvent) => void) => () => void;
  readonly dispose: () => void;
};

/**
 * Worker-native DisplaySurface managing async WebGPU device creation and recovery over an
 * `OffscreenCanvas` (either transferred from a browser `<canvas>` or allocated headlessly).
 */
export function createDisplaySurface(deps: DisplaySurfaceDeps): DisplaySurface {
  const isExternalCanvas = deps.externalCanvas !== undefined;
  const initialSize = deps.getCanvasSize();
  let presentation: OffscreenCanvas = deps.externalCanvas
    ?? new OffscreenCanvas(Math.max(1, initialSize.width), Math.max(1, initialSize.height));
  let compositor: PictureCompositor | undefined;
  let pendingBuild: Promise<PictureCompositor | null> | null = null;
  let epoch = 0;
  let mode: DisplaySurfaceMode = deps.initialMode ?? (isExternalCanvas ? "interactive" : "headless");
  let deviceState: DisplaySurfaceState = "idle";
  let lastError: string | null = null;
  let disposed = false;
  const listeners = new Set<(event: DisplaySurfaceEvent) => void>();

  function notify(detail: DisplaySurfaceEvent): void {
    for (const fn of [...listeners]) {
      try { fn(detail); } catch { /* ignore listener failure */ }
    }
  }

  function replacePresentationCanvas(): void {
    if (isExternalCanvas) return;
    const size = deps.getCanvasSize();
    presentation = new OffscreenCanvas(Math.max(1, size.width), Math.max(1, size.height));
  }

  function invalidateEpoch(): void {
    epoch += 1;
    pendingBuild = null;
    if (compositor) {
      try { compositor.dispose(); } catch { /* ignore dispose errors */ }
      compositor = undefined;
    }
    deps.onInvalidate();
  }

  function classifyUnavailableError(error: unknown): {
    readonly failureKind: DisplaySurfaceFailureKind;
    readonly reason: string;
    readonly message: string;
  } {
    const text = error instanceof Error ? error.message : String(error ?? "");
    if (/secure context|navigator\.gpu/i.test(text)) {
      return {
        failureKind: "secure-context",
        reason: text || "gpu-secure-context",
        message: "Graphics backend (WebGPU / WebGL 2) is unavailable in this browser context. Open Studio over localhost or HTTPS in a supported modern browser.",
      };
    }
    if (/adapter|webgl\s*2.*unavailable|canvas context/i.test(text)) {
      return {
        failureKind: "adapter-unavailable",
        reason: text || "gpu-adapter-unavailable",
        message: "Unable to initialize a WebGPU or WebGL 2 graphics adapter. Check browser hardware acceleration, update GPU drivers, or switch to a discrete GPU.",
      };
    }
    return {
      failureKind: "unknown",
      reason: text || "gpu-init-failed",
      message: "Preview interrupted; click Reload preview.",
    };
  }

  function tryRebuild(replaceCanvas: boolean): Promise<PictureCompositor | null> {
    if (disposed) return Promise.resolve(null);
    if (pendingBuild !== null) return pendingBuild;
    const run = (async (): Promise<PictureCompositor | null> => {
      if (replaceCanvas) replacePresentationCanvas();
      const targetEpoch = epoch;
      try {
        const nextComp = await deps.createCompositor(presentation, targetEpoch, (reason) => {
          if (targetEpoch === epoch) markLost(reason);
        });
        if (disposed || targetEpoch !== epoch || !nextComp.isAlive()) {
          try { nextComp.dispose(); } catch { /* ignore */ }
          throw deps.createDeviceLostError("rebuild-raced");
        }
        compositor = nextComp;
        deviceState = "ready";
        lastError = null;
        notify({ state: "ready", gpuBusy: false, epoch });
        return compositor;
      } catch (error) {
        if (disposed || targetEpoch !== epoch) return null;
        if (mode === "headless") {
          deviceState = "recovering";
          lastError = error instanceof Error ? error.message : String(error ?? "");
          return null;
        }
        const classified = classifyUnavailableError(error);
        deviceState = "failed";
        lastError = classified.message;
        notify({
          state: "failed",
          silent: false,
          gpuBusy: true,
          epoch,
          reason: classified.reason,
          failureKind: classified.failureKind,
          message: classified.message,
        });
        return null;
      }
    })();
    const tracked: Promise<PictureCompositor | null> = run.finally(() => {
      if (pendingBuild === tracked) pendingBuild = null;
    });
    pendingBuild = tracked;
    return tracked;
  }

  function markLost(reason: string): void {
    if (disposed || deviceState === "recovering" || deviceState === "failed") return;
    invalidateEpoch();
    if (mode === "headless") {
      deviceState = "recovering";
      lastError = null;
      notify({ state: "recovering", silent: true, gpuBusy: true, epoch, reason });
      return;
    }
    deviceState = "failed";
    lastError = "Preview interrupted; click Reload preview.";
    notify({
      state: "failed",
      silent: false,
      gpuBusy: true,
      epoch,
      reason,
      failureKind: "device-lost",
      message: lastError,
    });
  }

  function ensureCompositor(): PictureCompositor {
    if (deviceState === "recovering") throw deps.createDeviceLostError("recovering");
    if (deviceState === "failed") throw new Error(lastError || "Preview interrupted.");
    if (compositor) {
      if (!compositor.isAlive()) {
        markLost("detected-stale");
        throw deps.createDeviceLostError("detected-stale");
      }
      return compositor;
    }
    throw deps.createDeviceLostError("not-initialized");
  }

  function setMode(nextMode: DisplaySurfaceMode): void {
    mode = nextMode;
    if (nextMode === "headless" && deviceState === "failed") {
      deviceState = "recovering";
      lastError = null;
    }
  }

  async function ensureReady(signal?: AbortSignal, timeoutMs = 4_000): Promise<PictureCompositor> {
    signal?.throwIfAborted();
    if (compositor && compositor.isAlive()) return compositor;
    if (deviceState === "failed" && mode !== "headless") {
      throw new Error(lastError || "Preview unavailable; click Reload preview.");
    }
    const deadline = Date.now() + Math.max(200, timeoutMs);
    let replaceCanvas = !isExternalCanvas && deviceState === "recovering";
    while (true) {
      signal?.throwIfAborted();
      const rebuilt = await tryRebuild(replaceCanvas);
      signal?.throwIfAborted();
      if (rebuilt && rebuilt.isAlive()) return rebuilt;
      if (deviceState === "failed" && mode !== "headless") {
        throw new Error(lastError || "Preview unavailable; click Reload preview.");
      }
      replaceCanvas = true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const suffix = lastError ? ` (${lastError})` : "";
        throw new Error(`GPU device could not be initialized within ${timeoutMs}ms.${suffix}`);
      }
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (err?: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          if (err !== undefined) reject(err);
          else resolve();
        };
        const onAbort = () => finish(signal?.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) {
          onAbort();
          return;
        }
        const timer = setTimeout(() => finish(), Math.min(remaining, 80));
      });
    }
  }

  function presentExternalFrame(source: CanvasImageSource, requestedDensity: number): boolean {
    if (deviceState === "recovering" || deviceState === "failed") {
      return false;
    }
    if (!compositor || !compositor.isAlive()) {
      void tryRebuild(false);
      return false;
    }
    try {
      return compositor.presentExternalSource(source, Math.max(MIN_RENDER_DENSITY, requestedDensity));
    } catch (error) {
      const err = error as { code?: string; message?: string } | null;
      if (err?.code === "GPU_DEVICE_LOST") {
        markLost(err.message || "presentExternalFrame");
        return false;
      }
      throw error;
    }
  }

  return {
    getEpoch: () => epoch,
    getState: () => deviceState,
    getError: () => lastError,
    getMode: () => mode,
    setMode,
    getEffectiveDensity: (requestedDensity: number) => Math.max(MIN_RENDER_DENSITY, Math.min(MAX_RENDER_DENSITY, requestedDensity)),
    getPresentationCanvas: () => presentation,
    getCurrentCompositor: () => compositor,
    ensureCompositor,
    ensureReady,
    presentExternalFrame,
    markLost,
    subscribe(fn: (event: DisplaySurfaceEvent) => void): () => void {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    dispose(): void {
      disposed = true;
      invalidateEpoch();
      listeners.clear();
    },
  };
}
