export type GatePreemptDetail = {
  /** Target render client ID affected by this preemption; omitted means all clients. */
  readonly clientId?: string;
};
export type GatePreemptListener = (reason: string, detail?: GatePreemptDetail) => void;
export type GateIdleListener = (clientId?: string) => void;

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
    while (this.#proxyActive) {
      if (this.#closed) throw new DOMException("Host CPU gate closed.", "AbortError");
      signal?.throwIfAborted();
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
    if (this.#closed) throw new DOMException("Host CPU gate closed.", "AbortError");
    signal?.throwIfAborted();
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
    this.#notifyPreempt("Host CPU gate closed.");
    this.#notifyPriorityPreempt("Host CPU gate closed.");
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

/**
 * Per-render-client GPU & video-encoder gate isolated by `clientId`.
 * Priority: EXPORTING > IDLE_BACKGROUND.
 * Coordinates explicit visual exports against background segment pre-rendering.
 * Foreground interactive preview coordination runs locally inside the browser tab via frame-boundary
 * pause/resume rather than host-side cancel round-trips or cooldown timers.
 */
export class RenderClientGpuGate {
  #closed = false;
  readonly #activeExports = new Map<string, number>();
  readonly #preemptListeners = new Set<GatePreemptListener>();
  readonly #idleListeners = new Set<GateIdleListener>();
  readonly #idleWaiters = new Set<() => void>();

  constructor() {}

  isExporting(clientId?: string): boolean {
    if (clientId === undefined) {
      for (const count of this.#activeExports.values()) {
        if (count > 0) return true;
      }
      return false;
    }
    return (this.#activeExports.get("*") ?? 0) > 0 || (this.#activeExports.get(clientId) ?? 0) > 0;
  }

  canRunBackground(clientId?: string): boolean {
    return !this.#closed && !this.isExporting(clientId);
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

  /** Wait until no explicit export is holding this GPU client. */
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
    this.#activeExports.clear();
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
}
