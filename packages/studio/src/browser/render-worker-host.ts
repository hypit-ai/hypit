import {
  clearOpfsScope,
  deleteOpfsFile,
  isOpfsAvailable,
  listOpfsMetaEntries,
  readOpfsFileBytes,
  RENDER_WORKER_BRIDGE_PROTOCOL_VERSION,
  writeOpfsMeta,
  type OpfsSegmentMetaWire,
  type PictureWorkerRpcMessage,
  type PictureOutputColorimetry,
  type RemoteRenderClientProfileWire,
  type RemoteWorkerGpuInfoWire,
  type RenderWorkerBytesWire,
  type RenderWorkerClientMessage,
  type RenderWorkerForegroundPressure,
  type RenderWorkerHostMessage,
} from "@hypit/picture-program";
import { getTabSurfaceId } from "./api.js";

type PendingWorkerRpc = {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
};

type ManagedWorker = {
  readonly workerId: string;
  readonly worker: Worker;
  nextRpcId: number;
  readonly pending: Map<number, PendingWorkerRpc>;
  readonly hostRequestToRpcId: Map<string, number>;
  readonly preemptibleRpcIds: Set<number>;
  releaseDecoderBudget?: (() => void) | undefined;
  disposed: boolean;
};

/** Default idle cooldown after foreground scrubbing/timeline interaction before resuming background prerendering. */
export const FOREGROUND_INTERACTION_COOLDOWN_MS = 8_000;

const WORKER_GRACEFUL_DISPOSE_TIMEOUT_MS = 2_000;

/**
 * Single authoritative owner of the browser-tab hardware `VideoDecoder` budget across ALL
 * Picture Workers in this tab (foreground interactive preview, remote background prerender /
 * thumbnail capture workers, and local download export workers).
 * Keeps total active hardware decoders strictly within `TAB_HARDWARE_DECODER_BUDGET` (6)
 * so concurrent workers cannot exhaust D3D11/DXVA hardware decoder sessions.
 */
const TAB_HARDWARE_DECODER_BUDGET = 6;

type DecoderBudgetRole = "foreground" | "background";
type DecoderBudgetConsumer = {
  readonly role: DecoderBudgetRole;
  readonly sendBudget: (maxActiveDecoders: number) => void;
  initialized: boolean;
  targetBudget: number;
  lastSentBudget: number | undefined;
};

const activeDecoderBudgetConsumers = new Set<DecoderBudgetConsumer>();

function computeTabDecoderBudgets(fgCount: number, bgCount: number): { readonly fg: number; readonly bg: number } {
  if (bgCount <= 0) {
    return { fg: Math.max(1, Math.floor(TAB_HARDWARE_DECODER_BUDGET / Math.max(1, fgCount))), bg: TAB_HARDWARE_DECODER_BUDGET };
  }
  if (fgCount <= 0) {
    return { fg: TAB_HARDWARE_DECODER_BUDGET, bg: Math.max(1, Math.floor(TAB_HARDWARE_DECODER_BUDGET / bgCount)) };
  }
  const fg = Math.max(1, Math.min(2, Math.floor((TAB_HARDWARE_DECODER_BUDGET - bgCount) / fgCount)));
  const bg = Math.max(1, Math.floor((TAB_HARDWARE_DECODER_BUDGET - fg * fgCount) / bgCount));
  return { fg, bg };
}

function rebalanceTabDecoderBudgets(): void {
  let fgCount = 0;
  let bgCount = 0;
  for (const consumer of activeDecoderBudgetConsumers) {
    if (consumer.role === "foreground") fgCount += 1;
    else bgCount += 1;
  }
  const budgets = computeTabDecoderBudgets(fgCount, bgCount);
  for (const consumer of activeDecoderBudgetConsumers) {
    const next = consumer.role === "foreground" ? budgets.fg : budgets.bg;
    consumer.targetBudget = next;
    if (!consumer.initialized || consumer.lastSentBudget === next) continue;
    consumer.lastSentBudget = next;
    try { consumer.sendBudget(next); } catch { /* ignore */ }
  }
}

export function registerPictureWorkerDecoderConsumer(
  role: DecoderBudgetRole,
  sendBudget: (maxActiveDecoders: number) => void,
): {
  readonly currentBudget: () => number;
  readonly markInitialized: (appliedBudget: number) => void;
  readonly dispose: () => void;
} {
  const consumer: DecoderBudgetConsumer = {
    role,
    sendBudget,
    initialized: false,
    targetBudget: TAB_HARDWARE_DECODER_BUDGET,
    lastSentBudget: undefined,
  };
  activeDecoderBudgetConsumers.add(consumer);
  rebalanceTabDecoderBudgets();
  let released = false;
  return {
    currentBudget: () => consumer.targetBudget,
    markInitialized(appliedBudget: number) {
      if (released || consumer.initialized) return;
      consumer.initialized = true;
      consumer.lastSentBudget = appliedBudget;
      if (consumer.targetBudget !== appliedBudget) {
        consumer.lastSentBudget = consumer.targetBudget;
        try { consumer.sendBudget(consumer.targetBudget); } catch { /* ignore */ }
      }
    },
    dispose() {
      if (released) return;
      released = true;
      if (activeDecoderBudgetConsumers.delete(consumer)) {
        rebalanceTabDecoderBudgets();
      }
    },
  };
}

/**
 * Gracefully shut down a Picture Worker by letting its `dispose` RPC drain any in-flight
 * VideoEncoder/VideoDecoder/GPUQueue work before calling `worker.terminate()`.
 * Pass `immediate = true` only when the worker has already crashed or lost its GPU device.
 */
export function terminatePictureWorkerGracefully(
  worker: Worker,
  disposeRpcId: number,
  immediate = false,
): void {
  if (immediate) {
    try { worker.terminate(); } catch { /* ignore */ }
    return;
  }
  let finished = false;
  let timer: number | undefined;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timer = undefined;
    }
    worker.removeEventListener("message", onMessage);
    worker.removeEventListener("error", onError);
    try { worker.terminate(); } catch { /* ignore */ }
  };
  const onMessage = (event: MessageEvent<PictureWorkerRpcMessage>) => {
    const data = event.data;
    if (!data || typeof data !== "object") return;
    if ((data.kind === "result" || data.kind === "error") && data.id === disposeRpcId) {
      finish();
    }
  };
  const onError = () => finish();
  worker.addEventListener("message", onMessage);
  worker.addEventListener("error", onError);
  timer = window.setTimeout(finish, WORKER_GRACEFUL_DISPOSE_TIMEOUT_MS);
  try {
    worker.postMessage({ id: disposeRpcId, kind: "dispose" });
  } catch {
    finish();
  }
}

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

async function detectPlatformAndArch(gpuRenderer: string | undefined): Promise<{
  readonly platform?: string;
  readonly arch?: string;
}> {
  const nav = navigator as Navigator & {
    readonly userAgentData?: {
      readonly platform?: string;
      getHighEntropyValues?(hints: readonly string[]): Promise<{ readonly architecture?: string; readonly platform?: string }>;
    };
  };
  let rawPlatform = nav.userAgentData?.platform ?? navigator.platform ?? navigator.userAgent;
  let arch: string | undefined;
  try {
    const high = await nav.userAgentData?.getHighEntropyValues?.(["architecture", "platform"]);
    if (typeof high?.platform === "string" && high.platform.length > 0) rawPlatform = high.platform;
    if (typeof high?.architecture === "string" && high.architecture.length > 0) {
      const lowerArch = high.architecture.toLowerCase();
      arch = lowerArch === "arm" || lowerArch === "arm64" ? "arm64" : lowerArch === "x86" ? "x64" : lowerArch;
    }
  } catch {
    // High-entropy UA hints are optional.
  }
  const lower = rawPlatform.toLowerCase();
  const platform = lower.includes("mac") || lower.includes("darwin")
    ? "darwin"
    : lower.includes("win")
      ? "win32"
      : lower.includes("linux")
        ? "linux"
        : undefined;
  if (arch === undefined && platform === "darwin" && gpuRenderer !== undefined && /apple|metal/iu.test(gpuRenderer)) {
    arch = "arm64";
  }
  return {
    ...(platform === undefined ? {} : { platform }),
    ...(arch === undefined ? {} : { arch }),
  };
}

async function probeSupportedVideoEncoders(): Promise<readonly string[]> {
  if (typeof VideoEncoder === "undefined" || typeof VideoEncoder.isConfigSupported !== "function") return [];
  const candidates = ["avc1.4d4028", "avc1.640028", "vp09.00.31.08", "hvc1.1.6.L120.90"] as const;
  const supported: string[] = [];
  for (const codec of candidates) {
    try {
      const check = await VideoEncoder.isConfigSupported({
        codec,
        width: 1280,
        height: 720,
        framerate: 30,
        bitrate: 6_000_000,
      });
      if (check?.supported === true) supported.push(codec);
    } catch {
      // Ignore unsupported codec configs.
    }
  }
  return supported;
}

/** Probe this browser tab's real WebGPU, WebCodecs, CPU, and memory capabilities. */
export async function probeBrowserRenderClientProfile(
  clientId = `studio_${getTabSurfaceId()}`,
): Promise<RemoteRenderClientProfileWire> {
  let gpuVendor: string | undefined;
  let gpuRenderer: string | undefined;
  let hardwareGpu: boolean | undefined;

  const gpu = (navigator as Navigator & {
    readonly gpu?: {
      requestAdapter(options?: { readonly powerPreference?: "high-performance" | "low-power" }): Promise<{
        readonly info?: { readonly vendor?: string; readonly description?: string; readonly architecture?: string };
        readonly isFallbackAdapter?: boolean;
      } | null>;
    };
  }).gpu;

  if (gpu !== undefined) {
    try {
      const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
      if (adapter !== null) {
        const info = adapter.info;
        gpuVendor = info?.vendor && info.vendor.length > 0 ? info.vendor : undefined;
        const parts = [info?.description, info?.architecture, info?.vendor].filter(
          (part): part is string => typeof part === "string" && part.trim().length > 0,
        );
        gpuRenderer = parts.length > 0 ? parts.join(" ") : "webgpu";
        const isSoftware = adapter.isFallbackAdapter === true
          || /(swiftshader|llvmpipe|softpipe|software|basic render)/iu.test(gpuRenderer);
        hardwareGpu = !isSoftware;
      } else {
        hardwareGpu = false;
      }
    } catch {
      hardwareGpu = false;
    }
  } else {
    hardwareGpu = false;
  }

  const [{ platform, arch }, supportedVideoEncoders] = await Promise.all([
    detectPlatformAndArch(gpuRenderer),
    probeSupportedVideoEncoders(),
  ]);

  const hardwareConcurrency = typeof navigator.hardwareConcurrency === "number" && navigator.hardwareConcurrency > 0
    ? Math.floor(navigator.hardwareConcurrency)
    : undefined;
  const rawMem = (navigator as Navigator & { readonly deviceMemory?: number }).deviceMemory;
  const deviceMemoryGiB = typeof rawMem === "number" && Number.isFinite(rawMem) && rawMem > 0
    ? rawMem
    : undefined;

  return {
    clientId,
    ...(platform === undefined ? {} : { platform }),
    ...(arch === undefined ? {} : { arch }),
    ...(gpuVendor === undefined ? {} : { gpuVendor }),
    ...(gpuRenderer === undefined ? {} : { gpuRenderer }),
    ...(hardwareGpu === undefined ? {} : { hardwareGpu }),
    ...(hardwareConcurrency === undefined ? {} : { hardwareConcurrency }),
    ...(deviceMemoryGiB === undefined ? {} : { deviceMemoryGiB }),
    ...(supportedVideoEncoders.length === 0 ? {} : { supportedVideoEncoders }),
    opfsAvailable: isOpfsAvailable(),
  };
}

export type StudioRenderWorkerHost = {
  readonly clientId: string;
  reportForegroundBusy(
    leaseId: string,
    busy: boolean,
    options?: {
      readonly cooldownMs?: number;
      readonly pressure?: RenderWorkerForegroundPressure;
    },
  ): void;
  releaseForegroundLease(leaseId: string): void;
  reportSegmentCaptureDone(receipt: {
    readonly ticketId: string;
    readonly bytesWritten: number;
    readonly codec: string;
    readonly hardwareEncoder: boolean;
    readonly colorimetry?: PictureOutputColorimetry;
  }): void;
  dispose(): void;
};

let activeStudioRenderWorkerHost: StudioRenderWorkerHost | undefined;

/** Return the active Studio browser render client ID (matching `client-opfs` segment locations). */
export function getActiveStudioRenderClientId(): string | undefined {
  return activeStudioRenderWorkerHost?.clientId;
}

/**
 * Notify the active Studio Render Worker host that a foreground GPU consumer (live playback,
 * scrubbing, local browser download, or GPU recovery) is active so `RenderClientGpuGate` yields
 * background GPU work on this client.
 */
export function reportStudioRenderForegroundBusy(
  leaseId: string,
  busy: boolean,
  options?: {
    readonly cooldownMs?: number;
    readonly pressure?: RenderWorkerForegroundPressure;
  },
): void {
  activeStudioRenderWorkerHost?.reportForegroundBusy(leaseId, busy, options);
}

/** Immediately release a foreground lease on the active Studio Render Worker connection. */
export function releaseStudioRenderForegroundLease(leaseId: string): void {
  activeStudioRenderWorkerHost?.releaseForegroundLease(leaseId);
}

/** Report a completed foreground OPFS segment capture ticket to Host `LocalRenderSegmentStore`. */
export function reportStudioSegmentCaptureDone(receipt: {
  readonly ticketId: string;
  readonly bytesWritten: number;
  readonly codec: string;
  readonly hardwareEncoder: boolean;
  readonly colorimetry?: PictureOutputColorimetry;
}): void {
  activeStudioRenderWorkerHost?.reportSegmentCaptureDone(receipt);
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
    reportForegroundBusy() {},
    releaseForegroundLease() {},
    reportSegmentCaptureDone() {},
    dispose() {},
  };
  if (typeof window === "undefined" || typeof Worker === "undefined" || typeof WebSocket === "undefined") {
    return noopHandle;
  }
  if (!("gpu" in navigator)) {
    return noopHandle;
  }

  let disposed = false;
  let socket: WebSocket | undefined;
  let reconnectTimer: number | undefined;
  let reconnectAttempts = 0;
  let cachedProfile: RemoteRenderClientProfileWire | undefined;
  const workers = new Map<string, ManagedWorker>();
  const pendingOpens = new Map<string, AbortController>();
  const activeBusyLeases = new Set<string>();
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

  const preemptLocalBackgroundWorkers = () => {
    for (const entry of workers.values()) {
      if (entry.disposed || entry.preemptibleRpcIds.size === 0) continue;
      for (const rpcId of [...entry.preemptibleRpcIds]) {
        entry.preemptibleRpcIds.delete(rpcId);
        try {
          entry.worker.postMessage({ id: entry.nextRpcId++, kind: "cancel", targetId: rpcId });
        } catch { /* ignore */ }
      }
    }
  };

  const callManagedWorker = <T>(
    entry: ManagedWorker,
    kind: string,
    payload: Record<string, unknown>,
    hostRequestId?: string,
    preemptible = false,
  ): Promise<T> => {
    if (entry.disposed) {
      return Promise.reject(new DOMException("Remote render worker disposed.", "AbortError"));
    }
    const id = entry.nextRpcId++;
    if (hostRequestId !== undefined) {
      entry.hostRequestToRpcId.set(hostRequestId, id);
    }
    if (preemptible) {
      entry.preemptibleRpcIds.add(id);
    }
    return new Promise<T>((resolve, reject) => {
      entry.pending.set(id, {
        resolve: (value) => {
          if (hostRequestId !== undefined) entry.hostRequestToRpcId.delete(hostRequestId);
          entry.preemptibleRpcIds.delete(id);
          resolve(value as T);
        },
        reject: (err) => {
          if (hostRequestId !== undefined) entry.hostRequestToRpcId.delete(hostRequestId);
          entry.preemptibleRpcIds.delete(id);
          reject(err);
        },
      });
      entry.worker.postMessage({ id, kind, ...payload });
    });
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
    const err = new DOMException(notifyHostReason ?? "Remote render worker closed.", "AbortError");
    for (const pending of entry.pending.values()) pending.reject(err);
    entry.pending.clear();
    entry.hostRequestToRpcId.clear();
    entry.preemptibleRpcIds.clear();
    terminatePictureWorkerGracefully(
      entry.worker,
      entry.nextRpcId++,
      immediate || notifyHostCode === "GPU_DEVICE_LOST",
    );
    syncKeepaliveLock();
    entry.releaseDecoderBudget?.();
    entry.releaseDecoderBudget = undefined;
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
      const stateRes = await fetch(stateUrl, { cache: "no-store", signal: openController.signal });
      if (!stateRes.ok) {
        throw new Error(`Failed to load staged programme state (${stateRes.status}).`);
      }
      const state = await stateRes.json();
      if (disposed || openController.signal.aborted) return;

      const worker = new Worker(workerUrl, { type: "module" });
      const entry: ManagedWorker = {
        workerId,
        worker,
        nextRpcId: 1,
        pending: new Map(),
        hostRequestToRpcId: new Map(),
        preemptibleRpcIds: new Set(),
        disposed: false,
      };
      pendingOpens.delete(workerId);
      workers.set(workerId, entry);
      syncKeepaliveLock();

      worker.addEventListener("message", (event: MessageEvent<PictureWorkerRpcMessage>) => {
        const data = event.data;
        if (!data || typeof data !== "object" || data.kind === "segment-capture-done") return;
        if (data.kind === "device-state") {
          if (data.detail.state === "recovering" || data.detail.state === "failed") {
            // Immediately terminate headless background workers whose GPU device was lost so
            // zombie workers do not keep hammering a rebooting GPU process; Host owns re-opening.
            disposeWorker(
              workerId,
              data.detail.reason || data.detail.message || "WebGPU device lost in render worker.",
              "GPU_DEVICE_LOST",
            );
          }
          return;
        }
        const pending = entry.pending.get(data.id);
        if (pending === undefined) return;
        entry.pending.delete(data.id);
        if (data.kind === "error") {
          const err = data.name === "AbortError"
            ? new DOMException(data.message || "Picture Worker request aborted.", "AbortError")
            : new Error(data.message || "Picture Worker request failed.");
          if (data.name && err.name !== data.name) {
            try { (err as { name: string }).name = data.name; } catch { /* ignore */ }
          }
          if (data.code) (err as { code?: string }).code = data.code;
          pending.reject(err);
        } else {
          pending.resolve(data.value);
        }
      });

      worker.addEventListener("error", (event) => {
        disposeWorker(workerId, event.message || "Picture Worker crashed.", undefined, true);
      });

      const decoderBudget = registerPictureWorkerDecoderConsumer("background", (perWorker) => {
        if (entry.disposed) return;
        try {
          entry.worker.postMessage({ id: entry.nextRpcId++, kind: "setMaxActiveDecoders", maxActiveDecoders: perWorker });
        } catch { /* ignore */ }
      });
      entry.releaseDecoderBudget = decoderBudget.dispose;
      const initBudget = decoderBudget.currentBudget();
      await callManagedWorker(entry, "init", { state, baseUrl, mode: "headless", maxActiveDecoders: initBudget });
      decoderBudget.markInitialized(initBudget);
      await callManagedWorker(entry, "prepare", { selection });
      const rawGpuInfo = await callManagedWorker<unknown>(entry, "ensureGpuReady", {}).catch(() => undefined);
      const gpuInfo: RemoteWorkerGpuInfoWire | undefined =
        rawGpuInfo !== null
        && typeof rawGpuInfo === "object"
        && typeof (rawGpuInfo as { renderer?: unknown }).renderer === "string"
          ? {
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
      let preemptible = false;
      if (kind === "exportVisualRange" && payload.request !== null && typeof payload.request === "object") {
        const req = payload.request as Record<string, unknown>;
        preemptible = req.preemptible === true;
        effectivePayload = {
          request: {
            ...req,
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

      if (preemptible && activeBusyLeases.size > 0) {
        // A foreground busy lease was already transmitted over this WebSocket before this
        // in-flight background prerender call arrived; reject immediately without starting GPU work.
        sendMessage({
          type: "worker.error",
          requestId,
          workerId,
          name: "AbortError",
          message: "Preempted by foreground interactive activity.",
        });
        return;
      }

      const rawValue = await callManagedWorker<unknown>(entry, kind, effectivePayload, requestId, preemptible);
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
        const targetId = msg.requestId !== undefined ? entry.hostRequestToRpcId.get(msg.requestId) : undefined;
        entry.worker.postMessage({
          id: entry.nextRpcId++,
          kind: "cancel",
          ...(targetId === undefined ? {} : { targetId }),
        });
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
      activeBusyLeases.clear();
      disposeAllWorkers();
      scheduleReconnect();
    });

    ws.addEventListener("error", () => {
      ws.close();
    });
  };

  void connect();

  const handle: StudioRenderWorkerHost = {
    get clientId(): string {
      return lockClientId;
    },
    reportForegroundBusy(
      leaseId: string,
      busy: boolean,
      leaseOptions?: {
        readonly cooldownMs?: number;
        readonly pressure?: RenderWorkerForegroundPressure;
      },
    ): void {
      // Send `foreground` FIRST on the single WebSocket so FIFO ordering guarantees Host marks
      // active background entries as `preempted` before any locally cancelled `worker.error` arrives.
      const sent = sendMessage({
        type: "foreground",
        leaseId,
        busy,
        ...(leaseOptions?.pressure === undefined ? {} : { pressure: leaseOptions.pressure }),
        ...(leaseOptions?.cooldownMs === undefined ? {} : { cooldownMs: leaseOptions.cooldownMs }),
      });
      if (!sent) return;
      const wasBusy = activeBusyLeases.has(leaseId);
      if (busy) activeBusyLeases.add(leaseId);
      else activeBusyLeases.delete(leaseId);
      if (busy || (!wasBusy && (leaseOptions?.cooldownMs ?? 0) > 0)) {
        // Zero-RTT local preemption: immediately cancel in-flight preemptible background prerender
        // calls on local workers without waiting for the Host WS cancel round-trip.
        preemptLocalBackgroundWorkers();
      }
    },
    releaseForegroundLease(leaseId: string): void {
      activeBusyLeases.delete(leaseId);
      sendMessage({
        type: "foreground",
        leaseId,
        release: true,
      });
    },
    reportSegmentCaptureDone(receipt): void {
      sendMessage({
        type: "segment.capture-done",
        ticketId: receipt.ticketId,
        bytesWritten: receipt.bytesWritten,
        codec: receipt.codec,
        hardwareEncoder: receipt.hardwareEncoder,
        ...(receipt.colorimetry === undefined ? {} : { colorimetry: receipt.colorimetry }),
      });
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (activeStudioRenderWorkerHost === handle) activeStudioRenderWorkerHost = undefined;
      if (reconnectTimer !== undefined) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      activeBusyLeases.clear();
      disposeAllWorkers();
      syncKeepaliveLock();
      socket?.close(1000);
      socket = undefined;
    },
  };
  activeStudioRenderWorkerHost = handle;
  return handle;
}
