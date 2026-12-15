export type RenderClientForegroundPressure = "interactive" | "sustained";
export type GatePreemptDetail = {
  readonly sustained?: boolean;
  /** Target render client ID affected by this preemption; omitted means all clients. */
  readonly clientId?: string;
};
export type GatePreemptListener = (reason: string, detail?: GatePreemptDetail) => void;
export type GateIdleListener = (clientId?: string) => void;

type ForegroundLease = {
  busy: boolean;
  cooldownUntil: number;
  readonly clientId: string | undefined;
};

export const DEFAULT_FOREGROUND_COOLDOWN_MS = 500;

/**
 * Host-scoped CPU/RAM gate governing background FFmpeg proxy transcoding on the host machine.
 * Prevents multi-file imports from saturating host CPU/RAM (e.g. a 2 vCPU / 4 GB cloud container),
 * preempts background proxies during host-side high-priority CPU work (audio/FFmpeg export or mux),
 * and optionally yields when a co-located loopback GPU client is busy.
 */
export class HostCpuGate {
  #closed = false;
  #priorityWork = 0;
  #externalBusy = false;
  readonly #preemptListeners = new Set<GatePreemptListener>();
  readonly #priorityPreemptListeners = new Set<GatePreemptListener>();
  readonly #priorityIdleListeners = new Set<GateIdleListener>();
  readonly #idleWaiters = new Set<() => void>();

  // 1-slot FIFO lock for background media proxy encoding so multi-file imports never storm host CPU/RAM.
  #proxyActive = false;
  readonly #proxyQueue: Array<() => void> = [];

  isPriorityBusy(): boolean {
    return this.#priorityWork > 0;
  }

  canRunBackground(): boolean {
    return !this.#closed && this.#priorityWork === 0 && !this.#externalBusy;
  }

  onPriorityPreempt(listener: GatePreemptListener): () => void {
    this.#priorityPreemptListeners.add(listener);
    return () => { this.#priorityPreemptListeners.delete(listener); };
  }

  onPriorityIdle(listener: GateIdleListener): () => void {
    this.#priorityIdleListeners.add(listener);
    return () => { this.#priorityIdleListeners.delete(listener); };
  }

  /** Acquire host priority CPU work (audio export, FFmpeg encoding/muxing). Immediately preempts background CPU work. */
  beginPriorityWork(reason = "Preempted by host priority media work."): () => void {
    if (this.#closed) return () => {};
    this.#priorityWork += 1;
    this.#notifyPreempt(reason);
    this.#notifyPriorityPreempt(reason);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#priorityWork = Math.max(0, this.#priorityWork - 1);
      if (this.#priorityWork === 0 && !this.#closed) {
        this.#notifyPriorityIdle();
      }
      if (this.canRunBackground()) this.#wakeIdle();
    };
  }

  /**
   * Optional loopback co-location hint: when Host FFmpeg and the GPU renderer share one physical machine,
   * yield background proxy transcoding while the local GPU client is actively playing/scrubbing.
   * Disabled for remote browser clients so remote scrubbing never stalls host-side proxy generation.
   */
  setExternalBusy(busy: boolean, reason = "Preempted by co-located preview activity."): void {
    if (this.#closed || this.#externalBusy === busy) return;
    this.#externalBusy = busy;
    if (busy) {
      this.#notifyPreempt(reason);
    } else if (this.canRunBackground()) {
      this.#wakeIdle();
    }
  }

  async waitForBackgroundWindow(signal?: AbortSignal): Promise<void> {
    while (!this.canRunBackground()) {
      if (this.#closed) throw new DOMException("Host CPU gate closed.", "AbortError");
      signal?.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          this.#idleWaiters.delete(wake);
          reject(signal?.reason);
        };
        this.#idleWaiters.add(wake);
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
  }

  /**
   * Run a background proxy transcode serially when host CPU is idle.
   * Immediately preempts active proxy work on priority host work and automatically resumes once idle.
   */
  async runBackgroundProxy<T>(
    operation: (preemptSignal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (this.#proxyActive) {
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          const idx = this.#proxyQueue.indexOf(wake);
          if (idx >= 0) this.#proxyQueue.splice(idx, 1);
          reject(signal?.reason);
        };
        this.#proxyQueue.push(wake);
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
    this.#proxyActive = true;
    try {
      while (true) {
        await this.waitForBackgroundWindow(signal);
        signal?.throwIfAborted();
        const preemptController = new AbortController();
        let preempted = false;
        const onPreempt: GatePreemptListener = (reason) => {
          preempted = true;
          preemptController.abort(new DOMException(reason, "AbortError"));
        };
        this.#preemptListeners.add(onPreempt);
        const combinedSignal = signal === undefined
          ? preemptController.signal
          : AbortSignal.any([signal, preemptController.signal]);
        try {
          return await operation(combinedSignal);
        } catch (error) {
          if (preempted && !signal?.aborted && !this.#closed) {
            continue;
          }
          throw error;
        } finally {
          this.#preemptListeners.delete(onPreempt);
        }
      }
    } finally {
      this.#proxyActive = false;
      const next = this.#proxyQueue.shift();
      if (next !== undefined) next();
    }
  }

  close(): void {
    this.#closed = true;
    for (const wake of this.#idleWaiters) wake();
    this.#idleWaiters.clear();
    while (this.#proxyQueue.length > 0) this.#proxyQueue.shift()?.();
    this.#preemptListeners.clear();
    this.#priorityPreemptListeners.clear();
    this.#priorityIdleListeners.clear();
  }

  #notifyPreempt(reason: string, detail?: GatePreemptDetail): void {
    for (const listener of this.#preemptListeners) {
      try { listener(reason, detail); } catch { /* Ignore listener errors. */ }
    }
  }

  #notifyPriorityPreempt(reason: string): void {
    for (const listener of this.#priorityPreemptListeners) {
      try { listener(reason); } catch { /* Ignore listener errors. */ }
    }
  }

  #notifyPriorityIdle(): void {
    for (const listener of this.#priorityIdleListeners) {
      try { listener(); } catch { /* Ignore listener errors. */ }
    }
  }

  #wakeIdle(): void {
    for (const wake of this.#idleWaiters) wake();
    this.#idleWaiters.clear();
  }
}

function leaseMatchesClient(leaseClientId: string | undefined, targetClientId: string | undefined): boolean {
  if (targetClientId === undefined || leaseClientId === undefined) return true;
  return leaseClientId === targetClientId;
}

/**
 * Per-render-client GPU & video-encoder gate isolated by `clientId`.
 * Priority: EXPORTING > FOREGROUND_BUSY > IDLE_BACKGROUND.
 * Coordinates interactive preview playback/scrubbing, active canvas/timeline drags,
 * background segment pre-rendering, and visual exports without coupling to host CPU/FFmpeg proxy work.
 * Foreground leases scoped to a `clientId` only preempt/gate that render client, so activity on
 * one connected browser tab never stalls another client or local fallback rendering.
 */
export class RenderClientGpuGate {
  readonly clientId: string;
  #closed = false;
  readonly #activeExports = new Map<string, number>();
  readonly #foregroundLeases = new Map<string, ForegroundLease>();
  #cooldownTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #preemptListeners = new Set<GatePreemptListener>();
  readonly #idleListeners = new Set<GateIdleListener>();
  readonly #idleWaiters = new Set<() => void>();

  constructor(clientId = "local") {
    this.clientId = clientId;
  }

  isExporting(clientId?: string): boolean {
    if (clientId === undefined) {
      for (const count of this.#activeExports.values()) {
        if (count > 0) return true;
      }
      return false;
    }
    return (this.#activeExports.get("*") ?? 0) > 0 || (this.#activeExports.get(clientId) ?? 0) > 0;
  }

  isForegroundBusy(clientId?: string): boolean {
    const now = Date.now();
    for (const lease of this.#foregroundLeases.values()) {
      if ((lease.busy || lease.cooldownUntil > now) && leaseMatchesClient(lease.clientId, clientId)) {
        return true;
      }
    }
    return false;
  }

  canRunBackground(clientId?: string): boolean {
    return !this.#closed && !this.isExporting(clientId) && !this.isForegroundBusy(clientId);
  }

  onPreempt(listener: GatePreemptListener): () => void {
    this.#preemptListeners.add(listener);
    return () => { this.#preemptListeners.delete(listener); };
  }

  onIdle(listener: GateIdleListener): () => void {
    this.#idleListeners.add(listener);
    return () => { this.#idleListeners.delete(listener); };
  }

  /** Acquire the top-priority GPU export lock. Immediately preempts idle background GPU work. */
  beginExport(reason = "Preempted by active video export.", clientId?: string): () => void {
    if (this.#closed) return () => {};
    const key = clientId ?? "*";
    this.#activeExports.set(key, (this.#activeExports.get(key) ?? 0) + 1);
    this.#notifyPreempt(reason, clientId === undefined ? undefined : { clientId });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.#activeExports.get(key) ?? 1) - 1;
      if (next <= 0) this.#activeExports.delete(key);
      else this.#activeExports.set(key, next);
      if (this.canRunBackground(clientId)) this.#notifyIdle(clientId);
    };
  }

  /**
   * Update a foreground interactive lease (live playback, scrubbing, active drag draft,
   * local browser download, or GPU device recovery).
   *
   * Passing `busy: false` without `cooldownMs` applies the gate's single-authority default cooldown
   * (`DEFAULT_FOREGROUND_COOLDOWN_MS`); pass `cooldownMs: 0` or call `releaseForegroundLease` to
   * release immediately. `pressure: "sustained"` signals continuous foreground GPU consumers so
   * the runtime can shed auxiliary warm worker slots while `pressure: "interactive"` preserves them.
   * When `clientId` is provided, preemption and cooldown gating isolate strictly to that client.
   */
  setForegroundBusy(
    leaseId: string,
    busy: boolean,
    cooldownMs?: number,
    pressure: RenderClientForegroundPressure = "interactive",
    clientId?: string,
  ): void {
    if (this.#closed) return;
    const now = Date.now();
    const resolvedCooldownMs = cooldownMs === undefined
      ? DEFAULT_FOREGROUND_COOLDOWN_MS
      : Math.max(0, cooldownMs);
    const cooldown = busy
      ? now + Math.max(DEFAULT_FOREGROUND_COOLDOWN_MS, resolvedCooldownMs)
      : (resolvedCooldownMs > 0 ? now + resolvedCooldownMs : 0);
    const existing = this.#foregroundLeases.get(leaseId);
    const wasBusy = existing?.busy === true;
    if (existing !== undefined && existing.clientId === clientId) {
      existing.busy = busy;
      existing.cooldownUntil = busy
        ? Math.max(existing.cooldownUntil, cooldown)
        : cooldown;
    } else {
      this.#foregroundLeases.set(leaseId, { busy, cooldownUntil: cooldown, clientId });
    }
    if (busy || (!wasBusy && cooldown > now)) {
      const sustained = busy && pressure === "sustained";
      const detail: GatePreemptDetail | undefined =
        sustained || clientId !== undefined
          ? {
              ...(sustained ? { sustained: true } : {}),
              ...(clientId === undefined ? {} : { clientId }),
            }
          : undefined;
      this.#notifyPreempt(
        sustained
          ? "Preempted by sustained foreground media activity."
          : "Preempted by foreground interactive activity.",
        detail,
      );
    }
    this.#scheduleCooldownCheck(clientId, clientId === undefined);
  }

  releaseForegroundLease(leaseId: string): void {
    const existing = this.#foregroundLeases.get(leaseId);
    if (existing === undefined) return;
    this.#foregroundLeases.delete(leaseId);
    this.#scheduleCooldownCheck(existing.clientId, existing.clientId === undefined);
  }

  /** Wait until neither export nor foreground interactive activity is holding this GPU client. */
  async waitForBackgroundWindow(signal?: AbortSignal, clientId?: string): Promise<void> {
    while (!this.canRunBackground(clientId)) {
      if (this.#closed) throw new DOMException("Render client GPU gate closed.", "AbortError");
      signal?.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          this.#idleWaiters.delete(wake);
          reject(signal?.reason);
        };
        this.#idleWaiters.add(wake);
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
  }

  close(): void {
    this.#closed = true;
    if (this.#cooldownTimer !== undefined) {
      clearTimeout(this.#cooldownTimer);
      this.#cooldownTimer = undefined;
    }
    this.#activeExports.clear();
    this.#foregroundLeases.clear();
    for (const wake of this.#idleWaiters) wake();
    this.#idleWaiters.clear();
    this.#preemptListeners.clear();
    this.#idleListeners.clear();
  }

  #notifyPreempt(reason: string, detail?: GatePreemptDetail): void {
    for (const listener of this.#preemptListeners) {
      try { listener(reason, detail); } catch { /* Ignore listener errors. */ }
    }
  }

  #notifyIdle(clientId?: string): void {
    for (const wake of this.#idleWaiters) wake();
    this.#idleWaiters.clear();
    for (const listener of this.#idleListeners) {
      try { listener(clientId); } catch { /* Ignore listener errors. */ }
    }
  }

  #scheduleCooldownCheck(affectedClientId?: string, checkGlobal = false): void {
    if (this.#cooldownTimer !== undefined) {
      clearTimeout(this.#cooldownTimer);
      this.#cooldownTimer = undefined;
    }
    if (this.#closed) return;
    const now = Date.now();
    let nextExpiry = Number.POSITIVE_INFINITY;
    let sawGlobalExpired = checkGlobal;
    const idleCandidates = new Set<string>();
    if (affectedClientId !== undefined) idleCandidates.add(affectedClientId);

    for (const [id, lease] of [...this.#foregroundLeases.entries()]) {
      if (lease.busy) continue;
      if (lease.cooldownUntil <= now) {
        this.#foregroundLeases.delete(id);
        if (lease.clientId === undefined) sawGlobalExpired = true;
        else idleCandidates.add(lease.clientId);
      } else if (lease.cooldownUntil < nextExpiry) {
        nextExpiry = lease.cooldownUntil;
      }
    }

    if (sawGlobalExpired) {
      this.#notifyIdle(undefined);
    }
    for (const cid of idleCandidates) {
      if (this.canRunBackground(cid)) {
        this.#notifyIdle(cid);
      }
    }

    if (Number.isFinite(nextExpiry)) {
      this.#cooldownTimer = setTimeout(() => {
        this.#cooldownTimer = undefined;
        this.#scheduleCooldownCheck();
      }, Math.max(1, nextExpiry - now + 20)).unref();
    }
  }
}
