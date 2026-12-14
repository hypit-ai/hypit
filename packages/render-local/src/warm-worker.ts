import { diffHtmlProgramState, type HtmlProgram, type HtmlProgramState } from "@hypit/picture-program";
import { chromiumHtmlBackend } from "./chromium/index.js";
import { parallelWebCodecsBudget } from "./concurrency.js";
import type { GpuRendererInfo } from "./hardware.js";
import { openLiveStage } from "./live-stage.js";
import { PreviewSourceCache } from "./preview-sources.js";
import type { HtmlCaptureBackend, HtmlFrameCaptureWorker, LocalHtmlRenderOptions } from "./types.js";

const DEFAULT_WORKER_IDLE_MS = 150_000;
const AUX_WORKER_IDLE_MS = 45_000;

export type WarmLiveStage = Awaited<ReturnType<typeof openLiveStage>>;

export type WarmRenderWorkerLease = {
  readonly worker: HtmlFrameCaptureWorker;
  readonly stage: WarmLiveStage;
};

export type LocalWarmRenderWorkerOptions = LocalHtmlRenderOptions & {
  readonly chromePath?: string;
  readonly backend?: HtmlCaptureBackend;
  readonly workerIdleTimeoutMs?: number;
  readonly onGpuObserved?: (info: GpuRendererInfo) => void;
};

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

class WarmWorkerSlot {
  readonly #idleTimeoutMs: number;
  readonly #options: LocalHtmlRenderOptions;
  readonly #backend: HtmlCaptureBackend;
  readonly #sourceCache: PreviewSourceCache;
  readonly #onGpuObserved: (info: GpuRendererInfo) => void;
  readonly #onLaunch: () => void;
  readonly #onReuse: () => void;

  #lock: Promise<void> = Promise.resolve();
  #pending = 0;
  #closed = false;

  #stage: WarmLiveStage | undefined;
  #worker: HtmlFrameCaptureWorker | undefined;
  #workerController: AbortController | undefined;
  #installedState: HtmlProgramState | undefined;
  #installedRevision = 0;
  #workerDirty = false;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(input: {
    readonly idleTimeoutMs: number;
    readonly options: LocalHtmlRenderOptions;
    readonly backend: HtmlCaptureBackend;
    readonly sourceCache: PreviewSourceCache;
    readonly onGpuObserved: (info: GpuRendererInfo) => void;
    readonly onLaunch: () => void;
    readonly onReuse: () => void;
  }) {
    this.#idleTimeoutMs = input.idleTimeoutMs;
    this.#options = input.options;
    this.#backend = input.backend;
    this.#sourceCache = input.sourceCache;
    this.#onGpuObserved = input.onGpuObserved;
    this.#onLaunch = input.onLaunch;
    this.#onReuse = input.onReuse;
  }

  get gpuInfo(): GpuRendererInfo | undefined {
    return this.#worker?.gpuInfo;
  }

  run<T>(
    program: HtmlProgram,
    signal: AbortSignal,
    operation: (lease: WarmRenderWorkerLease) => Promise<T>,
  ): Promise<T> {
    if (this.#closed) {
      return Promise.reject(new DOMException("Warm render worker is closed.", "AbortError"));
    }
    this.#clearIdleTimer();
    this.#pending += 1;
    const execute = async (): Promise<T> => {
      try {
        if (this.#closed) {
          throw new DOMException("Warm render worker is closed.", "AbortError");
        }
        signal.throwIfAborted();
        const lease = await this.#ensureWarmWorker(program, signal);
        signal.throwIfAborted();
        try {
          return await operation(lease);
        } catch (error) {
          if (!isAbortError(error)) {
            await this.#resetWorker().catch(() => undefined);
          }
          throw error;
        }
      } finally {
        this.#pending = Math.max(0, this.#pending - 1);
        this.#scheduleIdleRelease();
      }
    };
    const next = this.#lock.then(execute, execute);
    this.#lock = next.then(() => undefined, () => undefined);
    return next;
  }

  serialize<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#closed) {
      return Promise.reject(new DOMException("Warm render worker is closed.", "AbortError"));
    }
    this.#clearIdleTimer();
    this.#pending += 1;
    const execute = async (): Promise<T> => {
      try {
        return await operation();
      } finally {
        this.#pending = Math.max(0, this.#pending - 1);
        this.#scheduleIdleRelease();
      }
    };
    const next = this.#lock.then(execute, execute);
    this.#lock = next.then(() => undefined, () => undefined);
    return next;
  }

  async prepareInsideLock(program: HtmlProgram, signal: AbortSignal): Promise<WarmRenderWorkerLease> {
    if (this.#closed) {
      throw new DOMException("Warm render worker is closed.", "AbortError");
    }
    return await this.#ensureWarmWorker(program, signal);
  }

  async resetInsideLock(): Promise<void> {
    await this.#resetWorker();
  }

  releaseWhenIdle(): void {
    this.#clearIdleTimer();
    if (this.#closed || (this.#pending === 0 && this.#worker === undefined && this.#stage === undefined)) return;
    const cleanup = this.#lock.then(async () => {
      if (this.#closed || this.#pending > 0 || (this.#worker === undefined && this.#stage === undefined)) return;
      await this.#resetWorker();
    }, () => undefined);
    this.#lock = cleanup.then(() => undefined, () => undefined);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearIdleTimer();
    await this.#lock.catch(() => undefined);
    await this.#resetWorker().catch(() => undefined);
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer !== undefined) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
  }

  #scheduleIdleRelease(): void {
    this.#clearIdleTimer();
    if (this.#closed || this.#pending > 0 || this.#worker === undefined) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      if (this.#closed || this.#pending > 0 || this.#worker === undefined) return;
      const cleanup = this.#lock.then(async () => {
        if (this.#pending > 0 || this.#worker === undefined) return;
        await this.#resetWorker();
      }, () => undefined);
      this.#lock = cleanup.then(() => undefined, () => undefined);
    }, this.#idleTimeoutMs).unref();
  }

  async #resetWorker(): Promise<void> {
    this.#clearIdleTimer();
    const oldWorker = this.#worker;
    const oldStage = this.#stage;
    this.#workerController?.abort();
    this.#workerController = undefined;
    this.#worker = undefined;
    this.#stage = undefined;
    this.#installedState = undefined;
    this.#installedRevision = 0;
    this.#workerDirty = false;
    try {
      await oldWorker?.close();
    } finally {
      await oldStage?.close();
    }
  }

  async #ensureWarmWorker(program: HtmlProgram, signal: AbortSignal): Promise<WarmRenderWorkerLease> {
    signal.throwIfAborted();
    if (this.#backend.mode !== "frame-buffer") {
      throw new Error("Warm render worker requires a frame-buffer capture backend.");
    }
    const picture = { alpha: "opaque" as const };
    const request = { program, picture, frames: [] };
    if (this.#workerDirty || this.#worker === undefined || this.#stage === undefined || this.#installedState === undefined) {
      await this.#resetWorker();
      this.#stage = await openLiveStage(program, { ...this.#options, signal }, this.#sourceCache);
      signal.throwIfAborted();
      this.#workerController = new AbortController();
      const onCallerAbort = () => { this.#workerController?.abort(signal.reason); };
      signal.addEventListener("abort", onCallerAbort, { once: true });
      try {
        this.#worker = await this.#backend.createWorker(request, this.#stage, {
          ...this.#options,
          signal: this.#workerController.signal,
        });
      } finally {
        signal.removeEventListener("abort", onCallerAbort);
      }
      if (this.#worker.gpuInfo !== undefined) this.#onGpuObserved(this.#worker.gpuInfo);
      this.#installedState = this.#stage.state;
      this.#installedRevision = 0;
      this.#workerDirty = false;
      this.#onLaunch();
      return { worker: this.#worker, stage: this.#stage };
    }
    this.#workerDirty = true;
    const next = await this.#stage.update(program);
    signal.throwIfAborted();
    const update = diffHtmlProgramState(this.#installedState, next.state, this.#installedRevision, this.#installedRevision + 1);
    try {
      await this.#worker.update(update);
    } catch {
      await this.#resetWorker();
      return await this.#ensureWarmWorker(program, signal);
    }
    this.#installedState = next.state;
    this.#installedRevision = update.revision;
    this.#workerDirty = false;
    this.#onReuse();
    return { worker: this.#worker, stage: this.#stage };
  }
}

/**
 * Single host-owned persistent multi-slot warm Chromium + WebGPU + hardware VideoEncoder pool.
 * Shared across idle background pre-rendering, manual pre-rendering, and full video delivery
 * exports (governed by HardwareGate and parallelWebCodecsBudget) so all render paths share one
 * concurrency owner, one learned hardware ceiling, and one pool of warm isolated pages inside
 * a single headless Chromium browser.
 */
export class LocalWarmRenderWorker {
  readonly #idleTimeoutMs: number;
  readonly #options: LocalHtmlRenderOptions;
  readonly #backend: HtmlCaptureBackend;
  readonly #onGpuObserved: ((info: GpuRendererInfo) => void) | undefined;
  readonly #sourceCache = new PreviewSourceCache(64 * 1024 * 1024);
  readonly #slots = new Map<number, WarmWorkerSlot>();

  #closed = false;
  #launches = 0;
  #reuses = 0;
  #observedGpu: GpuRendererInfo | undefined;
  #learnedParallelCeiling: number | undefined;

  constructor(options: LocalWarmRenderWorkerOptions = {}) {
    this.#idleTimeoutMs = Math.max(10_000, options.workerIdleTimeoutMs ?? DEFAULT_WORKER_IDLE_MS);
    this.#options = { ...options };
    this.#backend = options.backend ?? chromiumHtmlBackend(options.chromePath);
    this.#onGpuObserved = options.onGpuObserved;
  }

  get backend(): HtmlCaptureBackend {
    return this.#backend;
  }

  get gpuInfo(): GpuRendererInfo | undefined {
    return this.#slots.get(0)?.gpuInfo ?? this.#observedGpu;
  }

  get learnedParallelCeiling(): number | undefined {
    return this.#learnedParallelCeiling;
  }

  recordParallelCeiling(ceiling: number): void {
    const clamped = Math.max(1, Math.floor(ceiling));
    this.#learnedParallelCeiling = this.#learnedParallelCeiling === undefined
      ? clamped
      : Math.min(this.#learnedParallelCeiling, clamped);
  }

  /** Single concurrency owner for idle pre-rendering, manual pre-rendering, and parallel export. */
  parallelBudget(requested?: number | "auto"): number {
    const observed = this.gpuInfo;
    return parallelWebCodecsBudget({
      ...(requested === undefined ? {} : { requested }),
      ...(observed === undefined ? {} : { hardwareAccelerated: observed.hardwareAccelerated }),
      ...(this.#learnedParallelCeiling === undefined ? {} : { learnedCeiling: this.#learnedParallelCeiling }),
    });
  }

  stats(): { readonly launches: number; readonly reuses: number } {
    return { launches: this.#launches, reuses: this.#reuses };
  }

  #slot(slotIndex: number): WarmWorkerSlot {
    const normalized = Math.max(0, Math.floor(slotIndex));
    let slot = this.#slots.get(normalized);
    if (slot === undefined) {
      slot = new WarmWorkerSlot({
        idleTimeoutMs: normalized === 0
          ? this.#idleTimeoutMs
          : Math.min(this.#idleTimeoutMs, AUX_WORKER_IDLE_MS),
        options: this.#options,
        backend: this.#backend,
        sourceCache: this.#sourceCache,
        onGpuObserved: (info) => {
          this.#observedGpu = info;
          this.#onGpuObserved?.(info);
        },
        onLaunch: () => { this.#launches += 1; },
        onReuse: () => { this.#reuses += 1; },
      });
      this.#slots.set(normalized, slot);
    }
    return slot;
  }

  /** Run an exclusive render operation on the primary warm worker slot (slot 0). */
  run<T>(
    program: HtmlProgram,
    signal: AbortSignal,
    operation: (lease: WarmRenderWorkerLease) => Promise<T>,
  ): Promise<T> {
    return this.runOnSlot(0, program, signal, operation);
  }

  /** Run a render operation on a specific warm pool slot (slot 0..N-1). */
  runOnSlot<T>(
    slotIndex: number,
    program: HtmlProgram,
    signal: AbortSignal,
    operation: (lease: WarmRenderWorkerLease) => Promise<T>,
  ): Promise<T> {
    if (this.#closed) {
      return Promise.reject(new DOMException("Warm render worker is closed.", "AbortError"));
    }
    return this.#slot(slotIndex).run(program, signal, operation);
  }

  /** Acquire the primary slot lock without preparing a program. */
  serialize<T>(operation: () => Promise<T>): Promise<T> {
    return this.serializeSlot(0, operation);
  }

  /** Acquire a specific slot lock without preparing a program. */
  serializeSlot<T>(slotIndex: number, operation: () => Promise<T>): Promise<T> {
    if (this.#closed) {
      return Promise.reject(new DOMException("Warm render worker is closed.", "AbortError"));
    }
    return this.#slot(slotIndex).serialize(operation);
  }

  /** Prepare or update slot 0 inside an existing `serialize(...)` critical section. */
  prepareInsideLock(program: HtmlProgram, signal: AbortSignal): Promise<WarmRenderWorkerLease> {
    return this.prepareInsideSlot(0, program, signal);
  }

  /** Prepare or update a specific slot inside an existing `serializeSlot(slotIndex, ...)` section. */
  prepareInsideSlot(slotIndex: number, program: HtmlProgram, signal: AbortSignal): Promise<WarmRenderWorkerLease> {
    if (this.#closed) {
      return Promise.reject(new DOMException("Warm render worker is closed.", "AbortError"));
    }
    return this.#slot(slotIndex).prepareInsideLock(program, signal);
  }

  /** Reset slot 0 after a non-abort failure inside an existing `serialize(...)` section. */
  resetInsideLock(): Promise<void> {
    return this.resetInsideSlot(0);
  }

  /** Reset a specific slot after a non-abort failure inside an existing `serializeSlot(slotIndex, ...)` section. */
  resetInsideSlot(slotIndex: number): Promise<void> {
    return this.#slot(slotIndex).resetInsideLock();
  }

  /**
   * Release auxiliary worker slots (slots >= 1) as soon as any in-flight unwind completes,
   * keeping slot 0 warm for fast resume while freeing GPU/RAM during foreground playback.
   */
  releaseAuxiliarySlots(): void {
    if (this.#closed) return;
    for (const [slotIndex, slot] of this.#slots) {
      if (slotIndex > 0) slot.releaseWhenIdle();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await Promise.allSettled([...this.#slots.values()].map(slot => slot.close()));
    this.#slots.clear();
    this.#sourceCache.close();
  }
}
