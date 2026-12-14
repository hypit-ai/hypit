export type HardwareGatePreemptListener = (reason: string) => void;
export type HardwareGateIdleListener = () => void;

type ForegroundLease = {
  busy: boolean;
  cooldownUntil: number;
};

export const DEFAULT_FOREGROUND_COOLDOWN_MS = 2_000;

/**
 * ApplicationHost-scoped single gate for scarce, non-OS-preemptible local GPU & video encoder resources.
 * Priority: EXPORTING > FOREGROUND_BUSY > IDLE_BACKGROUND (multi-slot warm pool governed by parallelWebCodecsBudget).
 *
 * Ordinary short CPU/IO operations (ffprobe, waveforms, thumbnails, file reads) bypass this gate
 * and remain governed directly by the OS scheduler and AbortSignal.
 */
export class HardwareGate {
  #closed = false;
  #activeExports = 0;
  readonly #foregroundLeases = new Map<string, ForegroundLease>();
  #cooldownTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #preemptListeners = new Set<HardwareGatePreemptListener>();
  readonly #idleListeners = new Set<HardwareGateIdleListener>();
  readonly #idleWaiters = new Set<() => void>();

  // 1-slot FIFO lock for background media proxy encoding so multi-file imports never storm CPU/GPU.
  #proxyActive = false;
  readonly #proxyQueue: Array<() => void> = [];

  isExporting(): boolean {
    return this.#activeExports > 0;
  }

  isForegroundBusy(): boolean {
    const now = Date.now();
    for (const lease of this.#foregroundLeases.values()) {
      if (lease.busy || lease.cooldownUntil > now) return true;
    }
    return false;
  }

  canRunBackground(): boolean {
    return !this.#closed && this.#activeExports === 0 && !this.isForegroundBusy();
  }

  onPreempt(listener: HardwareGatePreemptListener): () => void {
    this.#preemptListeners.add(listener);
    return () => { this.#preemptListeners.delete(listener); };
  }

  onIdle(listener: HardwareGateIdleListener): () => void {
    this.#idleListeners.add(listener);
    return () => { this.#idleListeners.delete(listener); };
  }

  /** Acquire the top-priority export lock. Immediately preempts background work. */
  beginExport(reason = "Preempted by active video export."): () => void {
    if (this.#closed) return () => {};
    this.#activeExports += 1;
    this.#notifyPreempt(reason);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#activeExports = Math.max(0, this.#activeExports - 1);
      if (this.canRunBackground()) this.#notifyIdle();
    };
  }

  /** Update a foreground interactive lease (playback, scrubbing, edit cooldown, or WebGPU recovery). */
  setForegroundBusy(leaseId: string, busy: boolean, cooldownMs?: number): void {
    if (this.#closed) return;
    const now = Date.now();
    const resolvedCooldownMs = cooldownMs === undefined
      ? DEFAULT_FOREGROUND_COOLDOWN_MS
      : Math.max(0, cooldownMs);
    const cooldown = busy
      ? now + Math.max(DEFAULT_FOREGROUND_COOLDOWN_MS, resolvedCooldownMs)
      : (resolvedCooldownMs > 0 ? now + resolvedCooldownMs : 0);
    const existing = this.#foregroundLeases.get(leaseId);
    if (existing !== undefined) {
      existing.busy = busy;
      existing.cooldownUntil = busy
        ? Math.max(existing.cooldownUntil, cooldown)
        : cooldown;
    } else {
      this.#foregroundLeases.set(leaseId, { busy, cooldownUntil: cooldown });
    }
    if (busy || cooldown > now) {
      this.#notifyPreempt("Preempted by foreground preview activity.");
    }
    this.#scheduleCooldownCheck();
  }

  releaseForegroundLease(leaseId: string): void {
    if (!this.#foregroundLeases.delete(leaseId)) return;
    this.#scheduleCooldownCheck();
  }

  /** Wait until neither export nor foreground interactive activity is holding the gate. */
  async waitForBackgroundWindow(signal?: AbortSignal): Promise<void> {
    while (!this.canRunBackground()) {
      if (this.#closed) throw new DOMException("Hardware gate closed.", "AbortError");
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
   * Run a background proxy transcode serially when the gate is idle.
   * Immediately preempts active work when foreground playback or export begins,
   * and automatically resumes once the hardware gate returns to idle.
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
        const unsubscribe = this.onPreempt((reason) => {
          preempted = true;
          preemptController.abort(new DOMException(reason, "AbortError"));
        });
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
          unsubscribe();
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
    if (this.#cooldownTimer !== undefined) {
      clearTimeout(this.#cooldownTimer);
      this.#cooldownTimer = undefined;
    }
    this.#foregroundLeases.clear();
    for (const wake of this.#idleWaiters) wake();
    this.#idleWaiters.clear();
    while (this.#proxyQueue.length > 0) this.#proxyQueue.shift()?.();
    this.#preemptListeners.clear();
    this.#idleListeners.clear();
  }

  #notifyPreempt(reason: string): void {
    for (const listener of this.#preemptListeners) {
      try { listener(reason); } catch { /* Ignore listener errors. */ }
    }
  }

  #notifyIdle(): void {
    for (const wake of this.#idleWaiters) wake();
    this.#idleWaiters.clear();
    for (const listener of this.#idleListeners) {
      try { listener(); } catch { /* Ignore listener errors. */ }
    }
  }

  #scheduleCooldownCheck(): void {
    if (this.#cooldownTimer !== undefined) {
      clearTimeout(this.#cooldownTimer);
      this.#cooldownTimer = undefined;
    }
    if (this.#closed) return;
    if (this.canRunBackground()) {
      this.#notifyIdle();
      return;
    }
    const now = Date.now();
    let maxCooldown = 0;
    for (const lease of this.#foregroundLeases.values()) {
      if (lease.busy) return;
      if (lease.cooldownUntil > maxCooldown) maxCooldown = lease.cooldownUntil;
    }
    if (maxCooldown > now) {
      this.#cooldownTimer = setTimeout(() => {
        this.#cooldownTimer = undefined;
        this.#scheduleCooldownCheck();
      }, maxCooldown - now + 20).unref();
    }
  }
}
