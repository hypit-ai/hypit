export type DisplaySurfaceState = "idle" | "ready" | "recovering" | "failed";
export type DisplaySurfaceMode = "interactive" | "headless";

export type DisplaySurfaceEvent = {
  readonly state: DisplaySurfaceState;
  readonly epoch: number;
  readonly recovered?: boolean;
  readonly silent?: boolean;
  readonly gpuBusy?: boolean;
  readonly reason?: string;
  readonly message?: string;
};

export type PictureCompositorHandle = {
  isAlive(): boolean;
  dispose(): void;
  getGpuInfo(): unknown;
  clearTables(): void;
  invalidateLeaf(nodeId: string): void;
  invalidateAllLeaves(): void;
  precompileShaders?(): void;
  pruneLive(liveNodeIds: Set<string>, liveSourceIds: Set<string>): void;
  staticSignatureAt(frame: number): string | null;
  presentExternalSource(source: CanvasImageSource, outputDensity?: number): boolean;
  renderFrame(
    frame: number,
    signal: AbortSignal,
    outputDensity?: number,
    policy?: unknown,
    presentToScreen?: boolean,
    overrideTargetSurf?: unknown,
    overrideBgRgba?: readonly [number, number, number, number] | null,
    packOutput?: { readonly alpha: "opaque" | "straight"; readonly background?: string; readonly pboSlot: 0 | 1 } | null,
  ): Promise<unknown>;
  readPackedSlot?(slotIndex: 0 | 1, dst: Uint8Array, signal: AbortSignal): Promise<number>;
  discardPackedSlot?(slotIndex: 0 | 1): void;
};

export type DisplaySurfaceDeps = {
  readonly getCanvasSize: () => { readonly width: number; readonly height: number };
  readonly createCompositor: (canvas: HTMLCanvasElement, epoch: number) => PictureCompositorHandle;
  readonly createContextLostError: (stage: string) => Error & { code: string };
  readonly onInvalidate: () => void;
};

export type DisplaySurface = {
  readonly getEpoch: () => number;
  readonly getState: () => DisplaySurfaceState;
  readonly getError: () => string | null;
  readonly setMode: (mode: DisplaySurfaceMode) => void;
  readonly getEffectiveDensity: (requestedDensity: number) => number;
  readonly getCurrentCompositor: () => PictureCompositorHandle | undefined;
  readonly ensureCompositor: () => PictureCompositorHandle;
  readonly ensureReady: (signal?: AbortSignal, timeoutMs?: number) => Promise<PictureCompositorHandle>;
  readonly hideFallback2d: () => void;
  readonly presentExternalFrame: (source: CanvasImageSource, requestedDensity: number) => boolean;
  readonly markLost: (reason: string) => void;
  readonly recover: () => boolean;
  readonly subscribe: (fn: (event: DisplaySurfaceEvent) => void) => () => void;
};

/**
 * Self-contained browser DisplaySurface factory.
 * Must remain free of outer module-level runtime captures so it can be embedded directly in programme documents.
 */
export function createDisplaySurface(deps: DisplaySurfaceDeps): DisplaySurface {
  let presentation = document.getElementById("hypit-presentation") as HTMLCanvasElement | null;
  let fallback2d: HTMLCanvasElement | null = null;
  let fallback2dCtx: CanvasRenderingContext2D | null = null;
  let compositor: PictureCompositorHandle | undefined;
  let epoch = 0;
  let mode: DisplaySurfaceMode = "interactive";
  let deviceState: DisplaySurfaceState = "idle";
  let lastError: string | null = null;
  let recoveryTimer = 0;
  let noticeTimer = 0;
  let recoveryTimestamps: number[] = [];
  let degradedScale = 1;
  let triedDegradedRescue = false;
  const listeners = new Set<(event: DisplaySurfaceEvent) => void>();
  const restoredWaiters = new Set<() => void>();

  const maxAutoRecoveries = 2;
  const recoveryWindowMs = 30_000;
  const restoreTimeoutMs = 1_800;
  const silentNoticeDelayMs = 1_200;

  function notify(detail: DisplaySurfaceEvent): void {
    for (const fn of [...listeners]) {
      try { fn(detail); } catch { /* ignore listener failure */ }
    }
  }

  function clearTimers(): void {
    if (recoveryTimer) {
      clearTimeout(recoveryTimer);
      recoveryTimer = 0;
    }
    if (noticeTimer) {
      clearTimeout(noticeTimer);
      noticeTimer = 0;
    }
  }

  function hideFallback2d(): void {
    if (fallback2d && fallback2d.style.display !== "none") {
      fallback2d.style.display = "none";
    }
  }

  function ensureFallback2d(): CanvasRenderingContext2D | null {
    if (!fallback2d) {
      const root = document.getElementById("hypit-program");
      if (!root) return null;
      const el = document.createElement("canvas");
      el.id = "hypit-fallback-2d";
      el.style.cssText = "position:absolute;inset:0;width:100%;height:100%;display:none;pointer-events:none;z-index:2;";
      root.appendChild(el);
      fallback2d = el;
      fallback2dCtx = el.getContext("2d", { alpha: false });
    }
    return fallback2dCtx;
  }

  function drawFallback2d(source: CanvasImageSource, requestedDensity: number): boolean {
    const ctx = ensureFallback2d();
    if (!ctx || !fallback2d) return false;
    const size = deps.getCanvasSize();
    const scale = Math.max(0.25, Math.min(1, requestedDensity * degradedScale));
    const pixelW = Math.max(1, Math.round(size.width * scale));
    const pixelH = Math.max(1, Math.round(size.height * scale));
    if (fallback2d.width !== pixelW || fallback2d.height !== pixelH) {
      fallback2d.width = pixelW;
      fallback2d.height = pixelH;
    }
    try {
      ctx.drawImage(source, 0, 0, pixelW, pixelH);
      fallback2d.style.display = "block";
      return true;
    } catch {
      return false;
    }
  }

  function onContextLost(event: Event): void {
    event.preventDefault();
    markLost("webglcontextlost");
  }

  function onContextRestored(): void {
    for (const wake of [...restoredWaiters]) {
      try { wake(); } catch { /* ignore */ }
    }
    if (deviceState === "recovering" || deviceState === "failed") {
      tryRebuild(false, true);
    }
  }

  function attachCanvas(canvas: HTMLCanvasElement | null): void {
    if (!canvas) return;
    canvas.addEventListener("webglcontextlost", onContextLost, false);
    canvas.addEventListener("webglcontextrestored", onContextRestored, false);
  }

  function detachCanvas(canvas: HTMLCanvasElement | null): void {
    if (!canvas) return;
    canvas.removeEventListener("webglcontextlost", onContextLost, false);
    canvas.removeEventListener("webglcontextrestored", onContextRestored, false);
  }

  function replacePresentationCanvas(): void {
    const old = presentation;
    const size = deps.getCanvasSize();
    const next = document.createElement("canvas");
    next.id = old?.id || "hypit-presentation";
    next.width = old?.width || size.width;
    next.height = old?.height || size.height;
    detachCanvas(old);
    if (old) {
      if (old.hasAttribute("content")) next.setAttribute("content", old.getAttribute("content")!);
      while (old.firstChild) next.appendChild(old.firstChild);
    }
    if (old && old.parentNode) old.replaceWith(next);
    presentation = next;
    attachCanvas(next);
  }

  function invalidateEpoch(): void {
    epoch += 1;
    if (compositor) {
      try { compositor.dispose(); } catch { /* ignore dispose errors */ }
      compositor = undefined;
    }
    deps.onInvalidate();
  }

  function tryRebuild(replaceCanvas: boolean, recovered: boolean): PictureCompositorHandle | null {
    clearTimers();
    if (replaceCanvas) replacePresentationCanvas();
    if (!presentation) return null;
    const targetEpoch = epoch;
    try {
      const nextComp = deps.createCompositor(presentation, targetEpoch);
      if (targetEpoch !== epoch || !nextComp.isAlive()) {
        try { nextComp.dispose(); } catch { /* ignore */ }
        throw deps.createContextLostError("rebuild-raced");
      }
      compositor = nextComp;
      deviceState = "ready";
      lastError = null;
      notify({ state: "ready", recovered: Boolean(recovered), gpuBusy: false, epoch });
      return compositor;
    } catch {
      if (!replaceCanvas) {
        return tryRebuild(true, recovered);
      }
      if (mode === "headless") {
        // Headless export/capture must preserve full resolution and never lock into a UI reload state;
        // keep state recovering so `ensureReady()` can cleanly rebuild once the GPU process settles.
        deviceState = "recovering";
        lastError = null;
        return null;
      }
      if (!triedDegradedRescue) {
        triedDegradedRescue = true;
        degradedScale = 0.5;
        return tryRebuild(true, recovered);
      }
      const message = "预览画面暂时中断，请点击重新加载预览。";
      deviceState = "failed";
      lastError = message;
      notify({ state: "failed", silent: false, gpuBusy: true, epoch, message });
      return null;
    }
  }

  function markLost(reason: string): void {
    if (deviceState === "recovering" || deviceState === "failed") return;
    invalidateEpoch();
    if (mode === "headless") {
      deviceState = "recovering";
      lastError = null;
      clearTimers();
      return;
    }
    const now = Date.now();
    recoveryTimestamps = recoveryTimestamps.filter(ts => now - ts < recoveryWindowMs);
    if (recoveryTimestamps.length >= maxAutoRecoveries) {
      if (!triedDegradedRescue) {
        triedDegradedRescue = true;
        degradedScale = 0.5;
        recoveryTimestamps = [now];
      } else {
        deviceState = "failed";
        lastError = "预览画面暂时中断，请点击重新加载预览。";
        notify({ state: "failed", silent: false, gpuBusy: true, epoch, message: lastError });
        return;
      }
    } else {
      recoveryTimestamps.push(now);
    }

    deviceState = "recovering";
    lastError = null;
    // Notify parent silently right away so HardwareGate preempts background rendering without flashing a UI overlay.
    notify({ state: "recovering", silent: true, gpuBusy: true, epoch, reason });

    const targetEpoch = epoch;
    clearTimers();
    noticeTimer = window.setTimeout(() => {
      noticeTimer = 0;
      if (deviceState === "recovering" && epoch === targetEpoch) {
        notify({ state: "recovering", silent: false, gpuBusy: true, epoch, reason, message: "正在恢复预览画面…" });
      }
    }, silentNoticeDelayMs);
    recoveryTimer = window.setTimeout(() => {
      recoveryTimer = 0;
      if (deviceState === "recovering" && epoch === targetEpoch) {
        tryRebuild(true, true);
      }
    }, restoreTimeoutMs);
  }

  function ensureCompositor(): PictureCompositorHandle {
    if (deviceState === "recovering") throw deps.createContextLostError("recovering");
    if (deviceState === "failed") throw new Error(lastError || "预览画面暂时中断。");
    if (compositor) {
      if (!compositor.isAlive()) {
        markLost("detected-stale");
        throw deps.createContextLostError("detected-stale");
      }
      return compositor;
    }
    if (!presentation) throw new Error("Missing preview presentation surface.");
    const targetEpoch = epoch;
    try {
      const nextComp = deps.createCompositor(presentation, targetEpoch);
      compositor = nextComp;
      deviceState = "ready";
      lastError = null;
      return compositor;
    } catch (error) {
      const err = error as { code?: string; message?: string } | null;
      if (mode === "headless" || err?.code === "WEBGL_CONTEXT_LOST") {
        markLost("init-lost");
        throw error;
      }
      deviceState = "failed";
      lastError = "预览画面暂时不可用，请点击重新加载预览。";
      notify({ state: "failed", silent: false, gpuBusy: true, epoch, message: lastError });
      throw error;
    }
  }

  function setMode(nextMode: DisplaySurfaceMode): void {
    mode = nextMode;
    if (nextMode === "headless") {
      clearTimers();
      degradedScale = 1;
      triedDegradedRescue = false;
      if (deviceState === "failed") {
        deviceState = "recovering";
        lastError = null;
      }
    }
  }

  async function ensureReady(signal?: AbortSignal, timeoutMs = 4_000): Promise<PictureCompositorHandle> {
    signal?.throwIfAborted();
    if (compositor && compositor.isAlive()) return compositor;
    const deadline = Date.now() + Math.max(200, timeoutMs);
    let replaceCanvas = false;
    while (true) {
      signal?.throwIfAborted();
      const rebuilt = tryRebuild(replaceCanvas, replaceCanvas);
      if (rebuilt && rebuilt.isAlive()) return rebuilt;
      replaceCanvas = true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`WebGL2 GPU context could not be initialized within ${timeoutMs}ms.`);
      }
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (err?: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          restoredWaiters.delete(onRestored);
          signal?.removeEventListener("abort", onAbort);
          if (err !== undefined) reject(err);
          else resolve();
        };
        const onRestored = () => finish();
        const onAbort = () => finish(signal?.reason);
        restoredWaiters.add(onRestored);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) {
          onAbort();
          return;
        }
        // Wake on either native `webglcontextrestored` or a bounded tick when Chromium replaces the GPU process.
        const timer = window.setTimeout(() => finish(), Math.min(remaining, 80));
      });
    }
  }

  function presentExternalFrame(source: CanvasImageSource, requestedDensity: number): boolean {
    if (deviceState === "recovering" || deviceState === "failed") {
      return drawFallback2d(source, requestedDensity);
    }
    try {
      const comp = ensureCompositor();
      const ok = comp.presentExternalSource(source, Math.max(0.25, requestedDensity * degradedScale));
      if (ok) hideFallback2d();
      return ok;
    } catch (error) {
      const err = error as { code?: string; message?: string } | null;
      if (err?.code === "WEBGL_CONTEXT_LOST") {
        markLost(err.message || "presentExternalFrame");
        // Seamlessly keep showing the pre-rendered WebCodecs frame via 2D canvas while WebGL2 recovers silently.
        if (drawFallback2d(source, requestedDensity)) return true;
      }
      throw error;
    }
  }

  function recover(): boolean {
    recoveryTimestamps = [];
    triedDegradedRescue = false;
    degradedScale = 1;
    invalidateEpoch();
    deviceState = "recovering";
    lastError = null;
    notify({ state: "recovering", silent: false, gpuBusy: true, epoch, reason: "manual-recover", message: "正在重新加载预览画面…" });
    return tryRebuild(true, true) !== null;
  }

  attachCanvas(presentation);
  return {
    getEpoch: () => epoch,
    getState: () => deviceState,
    getError: () => lastError,
    setMode,
    getEffectiveDensity: (requestedDensity: number) => Math.max(0.25, requestedDensity * degradedScale),
    getCurrentCompositor: () => compositor,
    ensureCompositor,
    ensureReady,
    hideFallback2d,
    presentExternalFrame,
    markLost,
    recover,
    subscribe(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
  };
}
