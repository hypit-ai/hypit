export type GatePreemptDetail = {
  /** Target render client ID affected by this preemption; omitted means all clients. */
  readonly clientId?: string;
};
export type GatePreemptListener = (reason: string, detail?: GatePreemptDetail) => void;
export type GateIdleListener = (clientId?: string) => void;

/** Pause state shared with one running background process. */
export type BackgroundPause = {
  readonly paused: boolean;
  subscribe(listener: (paused: boolean) => void): () => void;
};

/** `transcode` encodes whole files one at a time; `sample` covers short thumbnail and waveform reads. */
export type BackgroundLane = "transcode" | "sample";

const PREVIEW_ACTIVITY_TTL_MS = 3_000;

const BACKGROUND_LANE_SLOTS: Readonly<Record<BackgroundLane, number>> = { transcode: 1, sample: 2 };

/**
 * Host-scoped CPU gate for background FFmpeg work. It alone decides when that work may run: background
 * processes are paused, and continue where they stopped, while an export runs or a co-located preview
 * plays. Foreground work such as export encoding never waits here.
 */
export class HostCpuGate {
  #closed = false;
  #priorityWork = 0;
  /** Expiry timers of the previews currently playing, by viewport. */
  readonly #activePreviews = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #priorityPreemptListeners = new Set<GatePreemptListener>();
  readonly #priorityIdleListeners = new Set<GateIdleListener>();
  readonly #pauseListeners = new Set<(paused: boolean) => void>();
  readonly #running: Record<BackgroundLane, number> = { transcode: 0, sample: 0 };
  readonly #waiting: { readonly lane: BackgroundLane; readonly start: () => void }[] = [];

  readonly #pause: BackgroundPause;

  constructor() {
    const paused = () => this.#isPaused();
    const listeners = this.#pauseListeners;
    this.#pause = {
      get paused() { return paused(); },
      subscribe(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    };
  }

  #isPaused(): boolean {
    return this.#priorityWork > 0 || this.#activePreviews.size > 0;
  }

  isPriorityBusy(): boolean {
    return this.#priorityWork > 0;
  }

  onPriorityPreempt(listener: GatePreemptListener): () => void {
    this.#priorityPreemptListeners.add(listener);
    return () => { this.#priorityPreemptListeners.delete(listener); };
  }

  onPriorityIdle(listener: GateIdleListener): () => void {
    this.#priorityIdleListeners.add(listener);
    return () => { this.#priorityIdleListeners.delete(listener); };
  }

  /** Hold host priority CPU work (audio export, FFmpeg encoding and muxing). */
  beginPriorityWork(reason = "Preempted by host priority media work."): () => void {
    if (this.#closed) return () => {};
    this.#change(() => { this.#priorityWork += 1; });
    for (const listener of this.#priorityPreemptListeners) {
      try { listener(reason); } catch { /* Ignore listener errors. */ }
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#change(() => { this.#priorityWork = Math.max(0, this.#priorityWork - 1); });
      if (this.#priorityWork > 0 || this.#closed) return;
      for (const listener of this.#priorityIdleListeners) {
        try { listener(); } catch { /* Ignore listener errors. */ }
      }
    };
  }

  /**
   * Report whether one preview on this machine is playing or being scrubbed. An active report lapses
   * unless it is repeated, so a closed tab cannot keep background work paused.
   */
  setPreviewActive(viewportId: string, active: boolean): void {
    if (this.#closed) return;
    clearTimeout(this.#activePreviews.get(viewportId));
    this.#change(() => {
      if (active) {
        this.#activePreviews.set(viewportId, setTimeout(
          () => this.setPreviewActive(viewportId, false), PREVIEW_ACTIVITY_TTL_MS,
        ).unref());
      } else {
        this.#activePreviews.delete(viewportId);
      }
    });
  }

  /** Run one background operation once its lane and the host are free. */
  async runBackground<T>(
    lane: BackgroundLane,
    operation: (pause: BackgroundPause) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (this.#closed) throw new DOMException("Host CPU gate closed.", "AbortError");
    if (!this.#canStart(lane)) {
      await new Promise<void>((resolve, reject) => {
        const entry = {
          lane,
          start: () => {
            signal?.removeEventListener("abort", abort);
            if (this.#closed) reject(new DOMException("Host CPU gate closed.", "AbortError"));
            else resolve();
          },
        };
        const abort = () => {
          const index = this.#waiting.indexOf(entry);
          if (index >= 0) this.#waiting.splice(index, 1);
          reject(signal?.reason);
        };
        this.#waiting.push(entry);
        signal?.addEventListener("abort", abort, { once: true });
      });
    } else {
      this.#running[lane] += 1;
    }
    try {
      return await operation(this.#pause);
    } finally {
      this.#running[lane] -= 1;
      this.#startWaiting();
    }
  }

  close(): void {
    this.#closed = true;
    this.#priorityPreemptListeners.clear();
    this.#priorityIdleListeners.clear();
    for (const timer of this.#activePreviews.values()) clearTimeout(timer);
    for (const entry of this.#waiting.splice(0)) entry.start();
  }

  #canStart(lane: BackgroundLane): boolean {
    return !this.#isPaused() && this.#running[lane] < BACKGROUND_LANE_SLOTS[lane];
  }

  #startWaiting(): void {
    for (let index = 0; index < this.#waiting.length;) {
      const entry = this.#waiting[index]!;
      if (!this.#canStart(entry.lane)) {
        index += 1;
        continue;
      }
      this.#waiting.splice(index, 1);
      this.#running[entry.lane] += 1;
      entry.start();
    }
  }

  #change(apply: () => void): void {
    const before = this.#isPaused();
    apply();
    const after = this.#isPaused();
    if (before === after) return;
    for (const listener of [...this.#pauseListeners]) listener(after);
    if (!after) this.#startWaiting();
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
