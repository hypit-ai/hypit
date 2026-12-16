import type { DetachedGpuVideoFrame, PlatformGpuPolicies } from "./compositor/types.js";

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
  readonly platformPolicies?: PlatformGpuPolicies;
  isAlive(): boolean;
  dispose(): void;
  getGpuInfo(): unknown;
  clearTables(): void;
  invalidateLeaf(nodeId: string): void;
  invalidateAllLeaves(): void;
  saveCanvasCheckpoint?(nodeId: string, leaf: unknown): void;
  precompileShaders?(): void;
  pruneLive(liveNodeIds: Set<string>, liveSourceIds: Set<string>): void;
  clearSurfacePool?(releaseCachedAssets?: boolean): void;
  staticSignatureAt(frame: number): string | null;
  presentExternalSource(source: CanvasImageSource | DetachedGpuVideoFrame, outputDensity?: number): boolean;
  detachVideoFrame?(frame: VideoFrame): unknown;
  waitSubmittedWorkDone?(): Promise<void>;
  getOutputCanvas?(): OffscreenCanvas;
  isCpuReadbackOutput?(): boolean;
  renderFrame(
    frame: number,
    signal: AbortSignal,
    outputDensity?: number,
    policy?: unknown,
    presentToScreen?: boolean,
    overrideTargetSurf?: unknown,
    overrideBgRgba?: readonly [number, number, number, number] | null,
    packOutput?: {
      readonly alpha: "opaque" | "straight";
      readonly background?: string;
      readonly readbackSlot: 0 | 1;
      readonly format?: "rgba" | "nv12";
    } | null,
  ): Promise<unknown>;
  readPackedSlot?(slotIndex: 0 | 1, dst: Uint8Array, signal?: AbortSignal): Promise<number>;
  readPackedSlotToVideoFrame?(
    slotIndex: 0 | 1,
    timestamp: number,
    duration: number,
    convertToI420: boolean,
    signal?: AbortSignal,
  ): Promise<VideoFrame>;
  discardPackedSlot?(slotIndex: 0 | 1): void;
  resetRenderStats?(): void;
  getRenderStats?(): {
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

export type DisplaySurfaceDeps = {
  readonly getCanvasSize: () => { readonly width: number; readonly height: number };
  readonly externalCanvas?: OffscreenCanvas;
  readonly initialMode?: DisplaySurfaceMode;
  readonly createCompositor: (
    canvas: OffscreenCanvas,
    epoch: number,
    onDeviceLost: (reason: string) => void,
  ) => Promise<PictureCompositorHandle>;
  readonly createDeviceLostError: (stage: string) => Error & { code: string };
  readonly onInvalidate: () => void;
};

export type DisplaySurface = {
  readonly getEpoch: () => number;
  readonly getState: () => DisplaySurfaceState;
  readonly getError: () => string | null;
  readonly setMode: (mode: DisplaySurfaceMode) => void;
  readonly getEffectiveDensity: (requestedDensity: number) => number;
  readonly getPresentationCanvas: () => OffscreenCanvas;
  readonly getCurrentCompositor: () => PictureCompositorHandle | undefined;
  readonly ensureCompositor: () => PictureCompositorHandle;
  readonly ensureReady: (signal?: AbortSignal, timeoutMs?: number) => Promise<PictureCompositorHandle>;
  readonly presentExternalFrame: (source: CanvasImageSource | DetachedGpuVideoFrame, requestedDensity: number) => boolean;
  readonly markLost: (reason: string) => void;
  readonly recover: () => Promise<boolean>;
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
  let compositor: PictureCompositorHandle | undefined;
  let pendingBuild: Promise<PictureCompositorHandle | null> | null = null;
  let epoch = 0;
  let mode: DisplaySurfaceMode = deps.initialMode ?? (isExternalCanvas ? "interactive" : "headless");
  let deviceState: DisplaySurfaceState = "idle";
  let lastError: string | null = null;
  let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;
  let recoveryTimestamps: number[] = [];
  let degradedScale = 1;
  let triedDegradedRescue = false;
  let hasBeenReady = false;
  let disposed = false;
  const listeners = new Set<(event: DisplaySurfaceEvent) => void>();

  const maxAutoRecoveries = 2;
  const recoveryWindowMs = 30_000;
  const initialRecoveryDelayMs = 600;
  const recoveryRetryDelaysMs = [1_000, 1_500, 2_000, 2_500] as const;
  const silentNoticeDelayMs = 1_200;

  function notify(detail: DisplaySurfaceEvent): void {
    for (const fn of [...listeners]) {
      try { fn(detail); } catch { /* ignore listener failure */ }
    }
  }

  function clearTimers(): void {
    if (recoveryTimer !== null) {
      clearTimeout(recoveryTimer);
      recoveryTimer = null;
    }
    if (noticeTimer !== null) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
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

  function isNonRecoverableWebGpuError(error: unknown): boolean {
    const text = error instanceof Error ? error.message : String(error ?? "");
    return /secure context|navigator\.gpu/i.test(text);
  }

  function formatUnavailableMessage(error: unknown, recovered: boolean): string {
    const text = error instanceof Error ? error.message : String(error ?? "");
    if (/secure context|navigator\.gpu/i.test(text)) {
      return "当前浏览器上下文不支持 WebGPU（请使用 localhost / HTTPS 及支持 WebGPU 的现代浏览器）。";
    }
    if (/adapter/i.test(text)) {
      return recovered
        ? "GPU 进程重启后未能恢复 WebGPU 图形适配器，请点击重新加载预览；若浏览器已限制当前站点使用 WebGPU，请重启浏览器。"
        : "无法初始化 WebGPU 图形适配器，请检查浏览器硬件加速设置。";
    }
    return "预览画面暂时中断，请点击重新加载预览。";
  }

  function tryRebuild(
    replaceCanvas: boolean,
    recovered: boolean,
    recoveryAttempt = 0,
  ): Promise<PictureCompositorHandle | null> {
    if (disposed) return Promise.resolve(null);
    if (pendingBuild !== null) return pendingBuild;
    const run = (async (): Promise<PictureCompositorHandle | null> => {
      clearTimers();
      let shouldReplace = replaceCanvas;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (disposed) return null;
        if (shouldReplace) replacePresentationCanvas();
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
          const wasRecovered = Boolean(recovered && hasBeenReady);
          hasBeenReady = true;
          notify({ state: "ready", recovered: wasRecovered, gpuBusy: false, epoch });
          return compositor;
        } catch (error) {
          if (disposed || targetEpoch !== epoch) return null;
          if (!shouldReplace) {
            shouldReplace = true;
            continue;
          }
          if (mode === "headless") {
            deviceState = "recovering";
            lastError = error instanceof Error ? error.message : String(error ?? "");
            return null;
          }
          if (!triedDegradedRescue && (error as { code?: string } | null)?.code === "GPU_DEVICE_LOST") {
            triedDegradedRescue = true;
            degradedScale = 0.5;
            shouldReplace = true;
            continue;
          }
          // During GPU process respawn, requestAdapter() transiently returns null until the new GPU
          // process finishes initializing (~1.5–3s). Keep recovering with bounded backoff before failing.
          if (
            recovered
            && !isNonRecoverableWebGpuError(error)
            && recoveryAttempt < recoveryRetryDelaysMs.length
          ) {
            const delayMs = recoveryRetryDelaysMs[recoveryAttempt]!;
            deviceState = "recovering";
            lastError = null;
            notify({ state: "recovering", silent: false, gpuBusy: true, epoch, message: "正在恢复预览画面…" });
            recoveryTimer = setTimeout(() => {
              recoveryTimer = null;
              if (!disposed && deviceState === "recovering" && epoch === targetEpoch) {
                void tryRebuild(true, true, recoveryAttempt + 1);
              }
            }, delayMs);
            return null;
          }
          const message = formatUnavailableMessage(error, recovered);
          deviceState = "failed";
          lastError = message;
          notify({ state: "failed", silent: false, gpuBusy: true, epoch, message });
          return null;
        }
      }
      return null;
    })();
    const tracked: Promise<PictureCompositorHandle | null> = run.finally(() => {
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
      clearTimers();
      notify({ state: "recovering", silent: true, gpuBusy: true, epoch, reason });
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
    notify({ state: "recovering", silent: true, gpuBusy: true, epoch, reason });

    const targetEpoch = epoch;
    clearTimers();
    noticeTimer = setTimeout(() => {
      noticeTimer = null;
      if (!disposed && deviceState === "recovering" && epoch === targetEpoch) {
        notify({ state: "recovering", silent: false, gpuBusy: true, epoch, reason, message: "正在恢复预览画面…" });
      }
    }, silentNoticeDelayMs);
    recoveryTimer = setTimeout(() => {
      recoveryTimer = null;
      if (!disposed && deviceState === "recovering" && epoch === targetEpoch) {
        void tryRebuild(true, true, 0);
      }
    }, initialRecoveryDelayMs);
  }

  function ensureCompositor(): PictureCompositorHandle {
    if (deviceState === "recovering") throw deps.createDeviceLostError("recovering");
    if (deviceState === "failed") throw new Error(lastError || "预览画面暂时中断。");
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
    if (deviceState === "failed" && mode !== "headless") {
      throw new Error(lastError || "预览画面暂时不可用，请点击重新加载预览。");
    }
    const deadline = Date.now() + Math.max(200, timeoutMs);
    let replaceCanvas = false;
    while (true) {
      signal?.throwIfAborted();
      const rebuilt = await tryRebuild(replaceCanvas, replaceCanvas);
      signal?.throwIfAborted();
      if (rebuilt && rebuilt.isAlive()) return rebuilt;
      if (deviceState === "failed" && mode !== "headless") {
        throw new Error(lastError || "预览画面暂时不可用，请点击重新加载预览。");
      }
      replaceCanvas = true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const suffix = lastError ? ` (${lastError})` : "";
        throw new Error(`WebGPU device could not be initialized within ${timeoutMs}ms.${suffix}`);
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

  function presentExternalFrame(source: CanvasImageSource | DetachedGpuVideoFrame, requestedDensity: number): boolean {
    if (deviceState === "recovering" || deviceState === "failed") {
      return false;
    }
    if (!compositor || !compositor.isAlive()) {
      void tryRebuild(false, false);
      return false;
    }
    try {
      return compositor.presentExternalSource(source, Math.max(0.25, requestedDensity * degradedScale));
    } catch (error) {
      const err = error as { code?: string; message?: string } | null;
      if (err?.code === "GPU_DEVICE_LOST") {
        markLost(err.message || "presentExternalFrame");
        return false;
      }
      throw error;
    }
  }

  async function recover(): Promise<boolean> {
    recoveryTimestamps = [];
    triedDegradedRescue = false;
    degradedScale = 1;
    invalidateEpoch();
    deviceState = "recovering";
    lastError = null;
    notify({ state: "recovering", silent: false, gpuBusy: true, epoch, reason: "manual-recover", message: "正在重新加载预览画面…" });
    return (await tryRebuild(true, true)) !== null;
  }

  return {
    getEpoch: () => epoch,
    getState: () => deviceState,
    getError: () => lastError,
    setMode,
    getEffectiveDensity: (requestedDensity: number) => Math.max(0.25, Math.min(4, requestedDensity * degradedScale)),
    getPresentationCanvas: () => presentation,
    getCurrentCompositor: () => compositor,
    ensureCompositor,
    ensureReady,
    presentExternalFrame,
    markLost,
    recover,
    subscribe(fn: (event: DisplaySurfaceEvent) => void): () => void {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    dispose(): void {
      disposed = true;
      clearTimers();
      invalidateEpoch();
      listeners.clear();
    },
  };
}
