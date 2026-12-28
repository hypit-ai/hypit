import {
  clearOpfsScope,
  deleteOpfsFile,
  isOpfsAvailable,
  listOpfsMetaEntries,
  readOpfsFileBytes,
  RENDER_WORKER_BRIDGE_PROTOCOL_VERSION,
  writeOpfsMeta,
  type OpfsSegmentMetaWire,
  type PictureWorkerDiagnosticsSnapshot,
  type RemoteRenderClientProfileWire,
  type RemoteWorkerGpuInfoWire,
  type RenderWorkerBytesWire,
  type RenderWorkerClientMessage,
  type RenderWorkerHostMessage,
} from "@hypit/picture-program";
import { getTabSurfaceId } from "./api.js";
import {
  createPictureWorkerRpcClient,
  terminatePictureWorkerGracefully,
  type PictureWorkerRpcClient,
} from "./picture-worker-rpc.js";
import {
  probeBrowserGraphicsCapabilities,
  recordStudioRenderDiagnostic,
  registerBridgeDiagnosticsProvider,
} from "./shared/render-diagnostics.js";

export { terminatePictureWorkerGracefully };

type ManagedWorker = {
  readonly workerId: string;
  readonly rpc: PictureWorkerRpcClient;
  inFlightCalls: number;
  disposed: boolean;
};

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunk = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunk) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunk)));
  }
  return btoa(parts.join(""));
}

function resolveSameOriginStageUrl(pathOrUrl: string): string {
  const resolved = new URL(pathOrUrl, window.location.origin);
  if (resolved.origin !== window.location.origin || !resolved.pathname.startsWith("/__render-stage/")) {
    throw new Error(`Rejected non-stage URL in remote render worker: ${pathOrUrl}`);
  }
  return resolved.href;
}

function normalizeErrorPayload(error: unknown): {
  readonly message: string;
  readonly name?: string;
  readonly code?: string;
} {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return {
      message: error.message || "Remote render worker error.",
      ...(error.name ? { name: error.name } : {}),
      ...(typeof code === "string" && code.length > 0 ? { code } : {}),
    };
  }
  return { message: String(error) };
}

/** Probe this browser tab's real WebGPU / WebGL 2, WebCodecs, CPU, and memory capabilities. */
export async function probeBrowserRenderClientProfile(
  clientId = `studio_${getTabSurfaceId()}`,
): Promise<RemoteRenderClientProfileWire> {
  const caps = await probeBrowserGraphicsCapabilities();
  return {
    clientId,
    ...(caps.platform === undefined ? {} : { platform: caps.platform }),
    ...(caps.arch === undefined ? {} : { arch: caps.arch }),
    ...(caps.gpuBackend === undefined ? {} : { gpuBackend: caps.gpuBackend }),
    ...(caps.gpuBackendReason === undefined ? {} : { gpuBackendReason: caps.gpuBackendReason }),
    hasWebGl2: caps.hasWebGl2,
    ...(caps.gpuVendor === undefined ? {} : { gpuVendor: caps.gpuVendor }),
    ...(caps.gpuArchitecture === undefined ? {} : { gpuArchitecture: caps.gpuArchitecture }),
    ...(caps.gpuRenderer === undefined ? {} : { gpuRenderer: caps.gpuRenderer }),
    hardwareGpu: caps.hardwareGpu,
    ...(caps.isFallbackAdapter === undefined ? {} : { isFallbackAdapter: caps.isFallbackAdapter }),
    ...(caps.hardwareConcurrency === undefined ? {} : { hardwareConcurrency: caps.hardwareConcurrency }),
    ...(caps.deviceMemoryGiB === undefined ? {} : { deviceMemoryGiB: caps.deviceMemoryGiB }),
    ...(caps.supportedVideoEncoders.length === 0 ? {} : { supportedVideoEncoders: caps.supportedVideoEncoders }),
    ...(caps.supportedVideoDecoders.length === 0 ? {} : { supportedVideoDecoders: caps.supportedVideoDecoders }),
    opfsAvailable: caps.opfsAvailable,
  };
}

export type GpuHibernationState = {
  readonly hibernated: boolean;
  readonly reason?: string;
};

export type ForegroundPreviewHibernator = {
  setHibernated(hibernated: boolean, reason?: string): Promise<void>;
};

export type StudioRenderWorkerHost = {
  readonly clientId: string;
  setBackgroundPaused(paused: boolean): void;
  syncGpuLeaseState(): void;
  hibernateBridgeWorkers(idleOnly: boolean): Promise<void>;
  dispose(): void;
};

let activeStudioRenderWorkerHost: StudioRenderWorkerHost | undefined;
let backgroundPauseHolders = 0;
let backgroundPausedApplied = false;
let backgroundResumeRaf: number | undefined;
let backgroundResumeTimer: ReturnType<typeof setTimeout> | undefined;

let hostGpuLeaseActive = false;
let hostGpuLeaseRunningOnClient = false;
let hostGpuLeaseReason: string | undefined;
let localExportLeaseHolders = 0;
let localExportLeaseReason: string | undefined;

const foregroundHibernators = new Set<ForegroundPreviewHibernator>();
const hibernationStateListeners = new Set<(state: GpuHibernationState) => void>();
let lastBroadcastHibernated = false;
let lastBroadcastReason: string | undefined;

export function getGpuHibernationState(): GpuHibernationState {
  const hibernated = hostGpuLeaseActive || localExportLeaseHolders > 0;
  const reason = localExportLeaseHolders > 0 ? localExportLeaseReason : hostGpuLeaseReason;
  return {
    hibernated,
    ...(hibernated && reason !== undefined ? { reason } : {}),
  };
}

export function subscribeGpuHibernationState(
  listener: (state: GpuHibernationState) => void,
): () => void {
  hibernationStateListeners.add(listener);
  return () => {
    hibernationStateListeners.delete(listener);
  };
}

function broadcastHibernationState(): void {
  const next = getGpuHibernationState();
  if (next.hibernated === lastBroadcastHibernated && next.reason === lastBroadcastReason) return;
  lastBroadcastHibernated = next.hibernated;
  lastBroadcastReason = next.reason;
  for (const listener of [...hibernationStateListeners]) {
    try { listener(next); } catch { /* ignore listener errors */ }
  }
}

async function applyForegroundHibernation(hibernated: boolean, reason?: string): Promise<void> {
  const tasks: Promise<void>[] = [];
  for (const target of [...foregroundHibernators]) {
    tasks.push(target.setHibernated(hibernated, reason).catch(() => undefined));
  }
  if (tasks.length > 0) await Promise.all(tasks);
}

/** Register an active Studio foreground preview worker so high-priority exports can hibernate it deterministically. */
export function registerForegroundPreviewHibernator(target: ForegroundPreviewHibernator): () => void {
  foregroundHibernators.add(target);
  const current = getGpuHibernationState();
  if (current.hibernated) {
    void target.setHibernated(true, current.reason).catch(() => undefined);
  }
  return () => {
    foregroundHibernators.delete(target);
  };
}

/**
 * Acquire a tab-local high-priority GPU export lease (used by browser-direct MP4 download).
 * Immediately hibernates foreground preview workers and pauses/hibernates background bridge workers
 * so the downloading worker owns 100% of this tab's hardware decoder and WebGPU budget.
 */
export async function acquireLocalExportGpuLease(reason = "Local browser video export."): Promise<() => void> {
  localExportLeaseHolders += 1;
  localExportLeaseReason = reason;
  broadcastHibernationState();
  activeStudioRenderWorkerHost?.syncGpuLeaseState();
  await Promise.all([
    applyForegroundHibernation(true, reason),
    activeStudioRenderWorkerHost?.hibernateBridgeWorkers(false).catch(() => undefined) ?? Promise.resolve(),
  ]);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    localExportLeaseHolders = Math.max(0, localExportLeaseHolders - 1);
    if (localExportLeaseHolders === 0) localExportLeaseReason = undefined;
    broadcastHibernationState();
    activeStudioRenderWorkerHost?.syncGpuLeaseState();
    const state = getGpuHibernationState();
    if (!state.hibernated) {
      void applyForegroundHibernation(false);
    }
  };
}

function cancelScheduledBackgroundResume(): void {
  if (backgroundResumeRaf !== undefined) {
    if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(backgroundResumeRaf);
    backgroundResumeRaf = undefined;
  }
  if (backgroundResumeTimer !== undefined) {
    clearTimeout(backgroundResumeTimer);
    backgroundResumeTimer = undefined;
  }
}

function applyBackgroundPaused(paused: boolean): void {
  if (backgroundPausedApplied === paused) return;
  backgroundPausedApplied = paused;
  activeStudioRenderWorkerHost?.setBackgroundPaused(paused);
}

/**
 * Browser-local frame-boundary pause gate for single-slot background prerender workers in this tab.
 * Acquired exclusively by real foreground GPU consumers (active `ProgrammeWorkerHost` frame
 * renders, continuous playback, and local browser download export). Resumes after one display
 * refresh (`requestAnimationFrame`) with a background-tab timer fallback so switching tabs never
 * leaves prerender permanently frozen when rAF is throttled.
 */
export function acquireBackgroundPrerenderPause(): () => void {
  backgroundPauseHolders += 1;
  cancelScheduledBackgroundResume();
  applyBackgroundPaused(true);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    backgroundPauseHolders = Math.max(0, backgroundPauseHolders - 1);
    if (backgroundPauseHolders === 0 && backgroundPausedApplied && backgroundResumeRaf === undefined && backgroundResumeTimer === undefined) {
      const resumeIfIdle = () => {
        cancelScheduledBackgroundResume();
        if (backgroundPauseHolders === 0) applyBackgroundPaused(false);
      };
      const isHiddenTab = typeof document !== "undefined" && document.visibilityState === "hidden";
      if (!isHiddenTab && typeof requestAnimationFrame === "function") {
        backgroundResumeRaf = requestAnimationFrame(resumeIfIdle);
        // Fallback timer guarantees resume even if the tab becomes hidden before the next rAF fires.
        backgroundResumeTimer = setTimeout(resumeIfIdle, 50);
      } else {
        backgroundResumeTimer = setTimeout(resumeIfIdle, 0);
      }
    }
  };
}

/** Return the active Studio browser render client ID (matching `client-opfs` segment locations). */
export function getActiveStudioRenderClientId(): string | undefined {
  return activeStudioRenderWorkerHost?.clientId;
}

/**
 * Studio-side Dedicated Web Worker pool connecting over same-origin `/api/render-worker`.
 *
 * Executes Host-dispatched GPU renders, WebCodecs exports, discrete stills, and contact sheets
 * inside isolated `Dedicated Web Worker` threads running the identical `picture-worker.js` kernel
 * with zero main-thread DOM blocking and `navigator.locks` background-tab keepalive.
 */
export function startStudioRenderWorkerHost(options: {
  readonly clientId?: string;
} = {}): StudioRenderWorkerHost {
  const noopHandle: StudioRenderWorkerHost = {
    clientId: options.clientId ?? `studio_${getTabSurfaceId()}`,
    setBackgroundPaused() {},
    syncGpuLeaseState() {},
    async hibernateBridgeWorkers() {},
    dispose() {},
  };
  if (typeof window === "undefined" || typeof Worker === "undefined" || typeof WebSocket === "undefined") {
    return noopHandle;
  }
  const hasWebGl2 = (() => {
    try {
      const c = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(1, 1) : document.createElement("canvas");
      const gl = c.getContext("webgl2", { failIfMajorPerformanceCaveat: false }) as WebGL2RenderingContext | null;
      if (!gl) return false;
      try { (gl.getExtension("WEBGL_lose_context") as { loseContext?: () => void } | null)?.loseContext?.(); } catch {}
      return true;
    } catch {
      return false;
    }
  })();
  if (!("gpu" in navigator) && !hasWebGl2) {
    return noopHandle;
  }

  let disposed = false;
  let socket: WebSocket | undefined;
  let reconnectTimer: number | undefined;
  let reconnectAttempts = 0;
  let cachedProfile: RemoteRenderClientProfileWire | undefined;
  const workers = new Map<string, ManagedWorker>();
  const pendingOpens = new Map<string, AbortController>();
  let lockClientId = options.clientId ?? `studio_${getTabSurfaceId()}`;

  // Hold a Web Lock while any render worker is active so browsers do not freeze background export tabs.
  // Scope the lock name per clientId so multiple Studio tabs on one origin do not contend on a single lock.
  let releaseKeepaliveLock: (() => void) | undefined;
  let lockRequested = false;

  const syncKeepaliveLock = () => {
    const navLocks = (navigator as Navigator & {
      readonly locks?: {
        request(name: string, callback: () => Promise<void>): Promise<void>;
      };
    }).locks;
    if (navLocks === undefined) return;
    const needLock = !disposed && workers.size > 0;
    if (needLock && !lockRequested) {
      lockRequested = true;
      void navLocks.request(`hypit-render-worker-active:${lockClientId}`, () => new Promise<void>((resolve) => {
        if (disposed || workers.size === 0) {
          lockRequested = false;
          resolve();
          return;
        }
        releaseKeepaliveLock = () => {
          releaseKeepaliveLock = undefined;
          lockRequested = false;
          resolve();
        };
      })).catch(() => {
        lockRequested = false;
      });
    } else if (!needLock && releaseKeepaliveLock !== undefined) {
      releaseKeepaliveLock();
    }
  };

  const sendMessage = (msg: RenderWorkerClientMessage): boolean => {
    if (disposed || socket === undefined || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(msg));
    return true;
  };

  const effectiveBridgePaused = (): boolean => {
    // When a Host-dispatched high-priority export runs on THIS client's bridge worker,
    // never let foreground activity accidentally pause the active export worker.
    if (hostGpuLeaseActive && hostGpuLeaseRunningOnClient) return false;
    if (hostGpuLeaseActive && !hostGpuLeaseRunningOnClient) return true;
    return backgroundPausedApplied || localExportLeaseHolders > 0;
  };

  const syncPauseToWorkers = () => {
    const paused = effectiveBridgePaused();
    for (const entry of workers.values()) {
      if (entry.disposed) continue;
      entry.rpc.post("setPaused", { paused });
    }
  };

  const hibernateBridgeWorkers = async (idleOnly: boolean): Promise<void> => {
    const tasks: Promise<void>[] = [];
    for (const entry of [...workers.values()]) {
      if (entry.disposed) continue;
      if (idleOnly && entry.inFlightCalls > 0) continue;
      tasks.push(
        Promise.race([
          entry.rpc.call("hibernate", {}).then(() => undefined, () => undefined),
          new Promise<void>((resolve) => { setTimeout(resolve, 900); }),
        ]),
      );
    }
    if (tasks.length > 0) await Promise.all(tasks);
  };

  const updateHostGpuLease = (active: boolean, runningOnClient: boolean, reason?: string): void => {
    hostGpuLeaseActive = active;
    hostGpuLeaseRunningOnClient = active && runningOnClient;
    hostGpuLeaseReason = active ? reason : undefined;
    broadcastHibernationState();
    syncPauseToWorkers();
  };

  let gpuLeaseSerial: Promise<void> = Promise.resolve();

  const enqueueGpuLease = (msg: Extract<RenderWorkerHostMessage, { readonly type: "gpu.lease" }>): void => {
    const next = gpuLeaseSerial.then(
      () => handleGpuLease(msg),
      () => handleGpuLease(msg),
    );
    gpuLeaseSerial = next.then(() => undefined, () => undefined);
  };

  const handleGpuLease = async (msg: Extract<RenderWorkerHostMessage, { readonly type: "gpu.lease" }>) => {
    const runningOnClient = msg.runningOnClient === true;
    if (msg.active) {
      updateHostGpuLease(true, runningOnClient, msg.reason);
      recordStudioRenderDiagnostic("gpu-lease-acquired", msg.reason, { runningOnClient });
      await Promise.race([
        Promise.all([
          applyForegroundHibernation(true, msg.reason),
          hibernateBridgeWorkers(runningOnClient),
        ]),
        new Promise<void>((resolve) => { setTimeout(resolve, 1_100); }),
      ]);
      if (msg.requestId !== undefined) {
        sendMessage({ type: "gpu.lease.ack", requestId: msg.requestId });
      }
      return;
    }
    updateHostGpuLease(false, false);
    recordStudioRenderDiagnostic("gpu-lease-released");
    if (!getGpuHibernationState().hibernated) {
      void applyForegroundHibernation(false);
    }
  };

  const callManagedWorker = <T>(
    entry: ManagedWorker,
    kind: string,
    payload: Record<string, unknown>,
    hostRequestId?: string,
  ): Promise<T> => {
    if (entry.disposed) {
      return Promise.reject(new DOMException("Remote render worker disposed.", "AbortError"));
    }
    return entry.rpc.call<T>(kind, payload, hostRequestId === undefined ? undefined : { requestTag: hostRequestId });
  };

  const disposeWorker = (
    workerId: string,
    notifyHostReason?: string,
    notifyHostCode?: string,
    immediate = false,
  ) => {
    const pendingOpen = pendingOpens.get(workerId);
    if (pendingOpen !== undefined) {
      pendingOpens.delete(workerId);
      pendingOpen.abort(new DOMException(notifyHostReason ?? "Remote render worker closed during open.", "AbortError"));
    }
    const entry = workers.get(workerId);
    if (entry === undefined) return;
    workers.delete(workerId);
    entry.disposed = true;
    entry.rpc.dispose(
      notifyHostReason ?? "Remote render worker closed.",
      immediate || notifyHostCode === "GPU_DEVICE_LOST",
    );
    syncKeepaliveLock();
    if (notifyHostReason !== undefined) {
      sendMessage({
        type: "worker.closed",
        workerId,
        reason: notifyHostReason,
        ...(notifyHostCode === undefined ? {} : { code: notifyHostCode }),
      });
    }
  };

  const disposeAllWorkers = () => {
    for (const [workerId, controller] of [...pendingOpens.entries()]) {
      pendingOpens.delete(workerId);
      controller.abort(new DOMException("Remote render worker bridge disconnected.", "AbortError"));
    }
    for (const workerId of [...workers.keys()]) {
      disposeWorker(workerId);
    }
  };

  const handleWorkerOpen = async (msg: Extract<RenderWorkerHostMessage, { readonly type: "worker.open" }>) => {
    const { requestId, workerId, stagePath, selection } = msg;
    const openController = new AbortController();
    pendingOpens.set(workerId, openController);
    try {
      const baseUrl = resolveSameOriginStageUrl(stagePath);
      const workerUrl = new URL("__hypit_runtime/picture-worker.js", baseUrl).href;
      const stateUrl = new URL("__hypit_runtime/state.json", baseUrl).href;
      const configUrl = new URL("__hypit_runtime/runtime-config.json", baseUrl).href;
      const [stateRes, configRes] = await Promise.all([
        fetch(stateUrl, { cache: "no-store", signal: openController.signal }),
        fetch(configUrl, { cache: "no-store", signal: openController.signal }).catch(() => null),
      ]);
      if (!stateRes.ok) {
        throw new Error(`Failed to load staged programme state (${stateRes.status}).`);
      }
      const state = await stateRes.json();
      const runtimeConfig = configRes && configRes.ok
        ? await configRes.json().catch(() => ({})) as { readonly preferredBackend?: string; readonly hostGpuDriverInfo?: unknown }
        : {};
      if (disposed || openController.signal.aborted) return;

      const rpc = createPictureWorkerRpcClient({
        workerUrl,
        label: "Picture Worker",
        onDeviceState(detail) {
          if (detail.state === "recovering" || detail.state === "failed") {
            recordStudioRenderDiagnostic("bridge-worker-device-lost", detail.reason || detail.message, {
              state: detail.state,
              ...(detail.failureKind === undefined ? {} : { failureKind: detail.failureKind }),
            });
            // Immediately terminate headless background workers whose GPU device was lost so
            // zombie workers do not keep hammering a rebooting GPU process; Host owns re-opening.
            disposeWorker(
              workerId,
              detail.reason || detail.message || "Graphics device lost in render worker.",
              "GPU_DEVICE_LOST",
            );
          }
        },
        onError(error) {
          recordStudioRenderDiagnostic("bridge-worker-error", error);
          disposeWorker(workerId, error.message || "Picture Worker crashed.", undefined, true);
        },
      });
      const entry: ManagedWorker = {
        workerId,
        rpc,
        inFlightCalls: 0,
        disposed: false,
      };
      pendingOpens.delete(workerId);
      workers.set(workerId, entry);
      syncKeepaliveLock();

      await callManagedWorker(entry, "init", {
        state,
        baseUrl,
        mode: "headless",
        ...(typeof runtimeConfig.preferredBackend === "string" ? { preferredBackend: runtimeConfig.preferredBackend } : {}),
        ...(runtimeConfig.hostGpuDriverInfo ? { hostGpuDriverInfo: runtimeConfig.hostGpuDriverInfo } : {}),
      });
      if (effectiveBridgePaused() && !entry.disposed) {
        entry.rpc.post("setPaused", { paused: true });
      }
      await callManagedWorker(entry, "prepare", { selection });
      const leasedAway = hostGpuLeaseActive && !hostGpuLeaseRunningOnClient;
      const rawGpuInfo = leasedAway
        ? undefined
        : await callManagedWorker<unknown>(entry, "ensureGpuReady", {}).catch(() => undefined);
      if (leasedAway && !entry.disposed) {
        entry.rpc.post("setPaused", { paused: true });
        void entry.rpc.call("hibernate", {}).catch(() => undefined);
      }
      const rawBackend = rawGpuInfo !== null && typeof rawGpuInfo === "object"
        ? (rawGpuInfo as { backend?: unknown }).backend
        : undefined;
      const rawBackendReason = rawGpuInfo !== null && typeof rawGpuInfo === "object"
        ? (rawGpuInfo as { backendReason?: unknown }).backendReason
        : undefined;
      const gpuInfo: RemoteWorkerGpuInfoWire | undefined =
        rawGpuInfo !== null
        && typeof rawGpuInfo === "object"
        && typeof (rawGpuInfo as { renderer?: unknown }).renderer === "string"
          ? {
              ...(rawBackend === "webgpu" || rawBackend === "webgl2" ? { backend: rawBackend } : {}),
              ...(typeof rawBackendReason === "string" && rawBackendReason.length > 0 ? { backendReason: rawBackendReason } : {}),
              vendor: String((rawGpuInfo as { vendor?: unknown }).vendor ?? ""),
              renderer: (rawGpuInfo as { renderer: string }).renderer,
              hardwareAccelerated: Boolean((rawGpuInfo as { hardwareAccelerated?: unknown }).hardwareAccelerated),
            }
          : undefined;

      if (entry.disposed) return;
      sendMessage({
        type: "worker.opened",
        requestId,
        workerId,
        ...(gpuInfo === undefined ? {} : { gpuInfo }),
      });
    } catch (error) {
      pendingOpens.delete(workerId);
      disposeWorker(workerId);
      if (openController.signal.aborted) return;
      sendMessage({
        type: "worker.error",
        requestId,
        workerId,
        ...normalizeErrorPayload(error),
      });
    }
  };

  const handleWorkerCall = async (msg: Extract<RenderWorkerHostMessage, { readonly type: "worker.call" }>) => {
    const { requestId, workerId, kind, payload } = msg;
    const entry = workers.get(workerId);
    if (entry === undefined || entry.disposed) {
      sendMessage({
        type: "worker.error",
        requestId,
        workerId,
        message: `Unknown or closed remote render worker ${workerId}.`,
      });
      return;
    }
    try {
      let effectivePayload = payload;
      if (kind === "exportVisualRange" && payload.request !== null && typeof payload.request === "object") {
        const req = payload.request as Record<string, unknown>;
        const rawDest = req.destination;
        const resolvedDest = (rawDest !== null && typeof rawDest === "object"
          && (rawDest as { readonly kind?: unknown }).kind === "upload"
          && typeof (rawDest as { readonly uploadChunkUrl?: unknown }).uploadChunkUrl === "string"
          && (rawDest as { readonly uploadChunkUrl: string }).uploadChunkUrl.length > 0)
          ? {
              kind: "upload",
              uploadChunkUrl: resolveSameOriginStageUrl((rawDest as { readonly uploadChunkUrl: string }).uploadChunkUrl),
            }
          : rawDest;
        effectivePayload = {
          request: {
            ...req,
            ...(rawDest === undefined ? {} : { destination: resolvedDest }),
            ...(typeof req.uploadChunkUrl === "string" && req.uploadChunkUrl.length > 0
              ? { uploadChunkUrl: resolveSameOriginStageUrl(req.uploadChunkUrl) }
              : {}),
            ...(typeof req.progressUrl === "string"
              ? { progressUrl: resolveSameOriginStageUrl(req.progressUrl) }
              : {}),
          },
        };
      } else if (kind === "exportStills" && payload.request !== null && typeof payload.request === "object") {
        const req = payload.request as Record<string, unknown>;
        effectivePayload = {
          request: {
            ...req,
            uploadStillUrl: resolveSameOriginStageUrl(String(req.uploadStillUrl ?? "")),
            ...(typeof req.progressUrl === "string"
              ? { progressUrl: resolveSameOriginStageUrl(req.progressUrl) }
              : {}),
          },
        };
      }

      entry.inFlightCalls += 1;
      let rawValue: unknown;
      try {
        rawValue = await callManagedWorker<unknown>(entry, kind, effectivePayload, requestId);
      } finally {
        entry.inFlightCalls = Math.max(0, entry.inFlightCalls - 1);
      }
      let wireValue: unknown = rawValue;
      if (kind === "captureFrame" && rawValue instanceof ArrayBuffer) {
        const bytesWire: RenderWorkerBytesWire = {
          __hypitKind: "bytes-base64",
          base64: arrayBufferToBase64(rawValue),
        };
        wireValue = bytesWire;
      }
      sendMessage({
        type: "worker.result",
        requestId,
        workerId,
        value: wireValue,
      });
    } catch (error) {
      const normalized = normalizeErrorPayload(error);
      sendMessage({
        type: "worker.error",
        requestId,
        workerId,
        ...normalized,
      });
      if (normalized.code === "GPU_DEVICE_LOST") {
        disposeWorker(workerId, normalized.message, "GPU_DEVICE_LOST");
      }
    }
  };

  const handleOpfsUpload = async (msg: Extract<RenderWorkerHostMessage, { readonly type: "opfs.upload" }>) => {
    try {
      const targetUrl = resolveSameOriginStageUrl(msg.uploadUrl);
      const bytes = await readOpfsFileBytes(msg.opfsKey);
      if (bytes === null) {
        sendMessage({
          type: "opfs.error",
          requestId: msg.requestId,
          message: `OPFS cache entry not found: ${msg.opfsKey}`,
          code: "OPFS_NOT_FOUND",
        });
        return;
      }
      const res = await fetch(targetUrl, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: bytes as unknown as BodyInit,
      });
      if (!res.ok) {
        throw new Error(`OPFS upload failed (${res.status}).`);
      }
      sendMessage({
        type: "opfs.result",
        requestId: msg.requestId,
        value: { bytesWritten: bytes.byteLength },
      });
    } catch (error) {
      const normalized = normalizeErrorPayload(error);
      sendMessage({
        type: "opfs.error",
        requestId: msg.requestId,
        message: normalized.message,
        ...(normalized.code === undefined ? {} : { code: normalized.code }),
      });
    }
  };

  const syncOpfsInventory = async () => {
    if (disposed || !isOpfsAvailable()) return;
    try {
      const entries = await listOpfsMetaEntries<OpfsSegmentMetaWire>();
      if (disposed || socket === undefined || socket.readyState !== WebSocket.OPEN) return;
      const valid: OpfsSegmentMetaWire[] = [];
      for (const entry of entries) {
        const meta = entry.meta;
        if (
          typeof meta.scope === "string" && meta.scope.length > 0
          && typeof meta.signature === "string" && meta.signature.length > 0
          && typeof meta.opfsKey === "string" && meta.opfsKey.length > 0
          && typeof meta.width === "number" && meta.width > 0
          && typeof meta.height === "number" && meta.height > 0
          && typeof meta.frameCount === "number" && meta.frameCount > 0
          && typeof meta.bytesWritten === "number" && meta.bytesWritten === entry.size
          && meta.frameRate !== undefined
          && typeof meta.frameRate.numerator === "number" && meta.frameRate.numerator > 0
          && typeof meta.frameRate.denominator === "number" && meta.frameRate.denominator > 0
        ) {
          valid.push(meta);
        }
      }
      const batchSize = 200;
      for (let i = 0; i < valid.length; i += batchSize) {
        sendMessage({
          type: "opfs.inventory",
          segments: valid.slice(i, i + batchSize),
        });
      }
    } catch {
      // Ignore transient OPFS enumeration errors.
    }
  };

  const handleHostMessage = (msg: RenderWorkerHostMessage) => {
    switch (msg.type) {
      case "welcome":
        reconnectAttempts = 0;
        void syncOpfsInventory();
        return;
      case "ping":
        sendMessage({ type: "pong", timestamp: msg.timestamp });
        return;
      case "worker.open":
        void handleWorkerOpen(msg);
        return;
      case "worker.call":
        void handleWorkerCall(msg);
        return;
      case "worker.cancel": {
        const entry = workers.get(msg.workerId);
        if (entry === undefined || entry.disposed) return;
        entry.rpc.cancelTag(msg.requestId);
        return;
      }
      case "worker.close":
        disposeWorker(msg.workerId);
        return;
      case "opfs.upload":
        void handleOpfsUpload(msg);
        return;
      case "opfs.delete":
        if (typeof msg.opfsKey === "string" && msg.opfsKey.length > 0) {
          void deleteOpfsFile(msg.opfsKey);
        } else if (typeof msg.scopePrefix === "string" && msg.scopePrefix.length > 0) {
          void clearOpfsScope(msg.scopePrefix);
        }
        return;
      case "opfs.meta":
        if (typeof msg.opfsKey === "string" && msg.opfsKey.length > 0 && msg.meta !== undefined) {
          void writeOpfsMeta(msg.opfsKey, msg.meta).catch(() => undefined);
        }
        return;
      case "gpu.lease":
        enqueueGpuLease(msg);
        return;
    }
  };

  const scheduleReconnect = () => {
    if (disposed || reconnectTimer !== undefined) return;
    const delayMs = Math.min(10_000, 1_000 * Math.pow(1.5, Math.min(reconnectAttempts, 6)));
    reconnectAttempts += 1;
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = undefined;
      void connect();
    }, delayMs);
  };

  let useWsTicket = false;
  const connect = async () => {
    if (disposed) return;
    cachedProfile ??= await probeBrowserRenderClientProfile(options.clientId);
    lockClientId = cachedProfile.clientId;
    if (disposed) return;
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    let ticketQuery = "";
    if (useWsTicket) {
      try {
        const res = await fetch("/api/auth/ws-ticket", { method: "POST", credentials: "same-origin" });
        if (res.ok) {
          const data = await res.json() as { readonly ticket?: string };
          if (typeof data.ticket === "string" && data.ticket.length > 0) {
            ticketQuery = `?ticket=${encodeURIComponent(data.ticket)}`;
          }
        }
      } catch { /* fall back to direct connect */ }
    }
    if (disposed) return;
    let opened = false;
    const ws = new WebSocket(`${protocol}//${window.location.host}/api/render-worker${ticketQuery}`);
    socket = ws;

    ws.addEventListener("open", () => {
      opened = true;
      if (disposed || socket !== ws) {
        ws.close();
        return;
      }
      sendMessage({
        type: "hello",
        protocolVersion: RENDER_WORKER_BRIDGE_PROTOCOL_VERSION,
        profile: cachedProfile!,
      });
    });

    ws.addEventListener("message", (event) => {
      try {
        const parsed = JSON.parse(String(event.data)) as RenderWorkerHostMessage;
        if (parsed && typeof parsed === "object" && typeof parsed.type === "string") {
          handleHostMessage(parsed);
        }
      } catch {
        // Ignore malformed host messages.
      }
    });

    ws.addEventListener("close", () => {
      if (socket === ws) socket = undefined;
      if (!opened) useWsTicket = true;
      disposeAllWorkers();
      if (hostGpuLeaseActive) {
        updateHostGpuLease(false, false);
        if (!getGpuHibernationState().hibernated) {
          void applyForegroundHibernation(false);
        }
      }
      scheduleReconnect();
    });

    ws.addEventListener("error", () => {
      ws.close();
    });
  };

  const unregisterDiagnostics = registerBridgeDiagnosticsProvider(async () => {
    const snapshots = await Promise.all(
      [...workers.values()]
        .filter(entry => !entry.disposed)
        .map(async (entry) => {
          const snapshot = await entry.rpc
            .call<PictureWorkerDiagnosticsSnapshot | null>("getDiagnostics", {})
            .catch(() => null);
          return { workerId: entry.workerId, snapshot };
        }),
    );
    return {
      connected: socket !== undefined && socket.readyState === WebSocket.OPEN,
      clientId: lockClientId,
      activeWorkerCount: workers.size,
      backgroundPaused: effectiveBridgePaused(),
      gpuLeaseActive: hostGpuLeaseActive || localExportLeaseHolders > 0,
      workerSnapshots: snapshots,
    };
  });

  void connect();

  const handle: StudioRenderWorkerHost = {
    get clientId(): string {
      return lockClientId;
    },
    setBackgroundPaused(_paused: boolean): void {
      syncPauseToWorkers();
    },
    syncGpuLeaseState(): void {
      syncPauseToWorkers();
    },
    hibernateBridgeWorkers(idleOnly: boolean): Promise<void> {
      return hibernateBridgeWorkers(idleOnly);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      unregisterDiagnostics();
      if (activeStudioRenderWorkerHost === handle) activeStudioRenderWorkerHost = undefined;
      if (hostGpuLeaseActive) {
        updateHostGpuLease(false, false);
        if (!getGpuHibernationState().hibernated) {
          void applyForegroundHibernation(false);
        }
      }
      if (reconnectTimer !== undefined) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      disposeAllWorkers();
      syncKeepaliveLock();
      socket?.close(1000);
      socket = undefined;
    },
  };
  activeStudioRenderWorkerHost = handle;
  return handle;
}
