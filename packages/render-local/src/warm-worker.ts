import { diffPictureProgramState, type PictureProgram, type PictureProgramState } from "@hypit/picture-program";
import { localChromiumPictureBackend } from "./chromium/index.js";
import {
  parallelExportBudget,
  probeLocalGpuMemoryBudgets,
  resolveLocalGpuMemoryBudgetMiB,
  type GpuRendererInfo,
  type RenderClientProfile,
} from "./hardware.js";
import { openLiveStage } from "./live-stage.js";
import type { PictureFrameCaptureWorker, LocalPictureRenderOptions, PictureWorkerBackend } from "./types.js";

const DEFAULT_WORKER_IDLE_MS = 150_000;
const AUX_WORKER_IDLE_MS = 45_000;

export type WarmLiveStage = Awaited<ReturnType<typeof openLiveStage>>;

export type WarmRenderWorkerLease = {
  readonly worker: PictureFrameCaptureWorker;
  readonly stage: WarmLiveStage;
};

export type LocalWarmRenderWorkerOptions = LocalPictureRenderOptions & {
  readonly chromePath?: string;
  readonly backend?: PictureWorkerBackend;
  readonly workerIdleTimeoutMs?: number;
  readonly onGpuObserved?: (info: GpuRendererInfo) => void;
};

function isAbortError(error: unknown): boolean {
  return error !== null && typeof error === "object" && (error as { name?: unknown }).name === "AbortError";
}

class WarmWorkerSlot {
  readonly #idleTimeoutMs: number;
  readonly #options: LocalPictureRenderOptions;
  readonly #backend: PictureWorkerBackend;
  readonly #onGpuObserved: (info: GpuRendererInfo) => void;
  readonly #onLaunch: () => void;
  readonly #onReuse: () => void;

  #lock: Promise<void> = Promise.resolve();
  #pending = 0;
  #closed = false;

  #stage: WarmLiveStage | undefined;
  #worker: PictureFrameCaptureWorker | undefined;
  #workerController: AbortController | undefined;
  #installedState: PictureProgramState | undefined;
  #installedRevision = 0;
  #installedBackendId: string | undefined;
  #installedClientId: string | undefined;
  #workerDirty = false;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(input: {
    readonly idleTimeoutMs: number;
    readonly options: LocalPictureRenderOptions;
    readonly backend: PictureWorkerBackend;
    readonly onGpuObserved: (info: GpuRendererInfo) => void;
    readonly onLaunch: () => void;
    readonly onReuse: () => void;
  }) {
    this.#idleTimeoutMs = input.idleTimeoutMs;
    this.#options = input.options;
    this.#backend = input.backend;
    this.#onGpuObserved = input.onGpuObserved;
    this.#onLaunch = input.onLaunch;
    this.#onReuse = input.onReuse;
  }

  get gpuInfo(): GpuRendererInfo | undefined {
    return this.#worker?.gpuInfo;
  }

  run<T>(
    program: PictureProgram,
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

  async prepareInsideLock(program: PictureProgram, signal: AbortSignal): Promise<WarmRenderWorkerLease> {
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
    this.#installedBackendId = undefined;
    this.#installedClientId = undefined;
    this.#workerDirty = false;
    try {
      await oldWorker?.close();
    } finally {
      await oldStage?.close();
    }
  }

  async #ensureWarmWorker(program: PictureProgram, signal: AbortSignal): Promise<WarmRenderWorkerLease> {
    signal.throwIfAborted();
    const picture = { alpha: "opaque" as const };
    const request = { program, picture, frames: [] };
    const currentBackendId = this.#backend.id;
    const currentClientId = this.#backend.clientProfile()?.clientId;
    if (
      this.#workerDirty
      || this.#worker === undefined
      || this.#stage === undefined
      || this.#installedState === undefined
      || this.#installedBackendId !== currentBackendId
      || this.#installedClientId !== currentClientId
    ) {
      await this.#resetWorker();
      this.#stage = await openLiveStage(program, { ...this.#options, signal });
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
      this.#installedBackendId = currentBackendId;
      this.#installedClientId = currentClientId;
      this.#workerDirty = false;
      this.#onLaunch();
      return { worker: this.#worker, stage: this.#stage };
    }
    const next = await this.#stage.update(program, signal);
    signal.throwIfAborted();
    const update = diffPictureProgramState(this.#installedState, next.state, this.#installedRevision, this.#installedRevision + 1);
    this.#workerDirty = true;
    try {
      await this.#worker.update(update);
    } catch {
      await this.#resetWorker();
      signal.throwIfAborted();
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
 * Persistent multi-slot warm WebGPU + WebCodecs worker pool over a `PictureWorkerBackend`.
 * Shared across idle background pre-rendering and full video delivery exports (governed by
 * `RenderClientGpuGate` and `parallelExportBudget`) so all render paths share one concurrency
 * owner, one learned hardware ceiling, and one pool of warm isolated workers.
 */
export class LocalWarmRenderWorker {
  readonly #idleTimeoutMs: number;
  readonly #options: LocalPictureRenderOptions;
  readonly #backend: PictureWorkerBackend;
  readonly #ownsBackend: boolean;
  readonly #onGpuObserved: ((info: GpuRendererInfo) => void) | undefined;
  readonly #unsubTopology: (() => void) | undefined;
  readonly #slots = new Map<number, WarmWorkerSlot>();

  #closed = false;
  #launches = 0;
  #reuses = 0;
  #auxiliaryLaunches = 0;
  #auxiliaryReuses = 0;
  #observedGpu: GpuRendererInfo | undefined;
  #learnedParallelCeiling: number | undefined;

  constructor(options: LocalWarmRenderWorkerOptions = {}) {
    this.#idleTimeoutMs = Math.max(10_000, options.workerIdleTimeoutMs ?? DEFAULT_WORKER_IDLE_MS);
    this.#options = { ...options };
    this.#ownsBackend = options.backend === undefined;
    this.#backend = options.backend ?? localChromiumPictureBackend(
      options.chromePath === undefined ? {} : { chromePath: options.chromePath },
    );
    this.#onGpuObserved = options.onGpuObserved;
    this.#unsubTopology = this.#backend.onTopologyChanged?.(() => {
      this.#observedGpu = undefined;
      this.#learnedParallelCeiling = undefined;
      for (const slot of this.#slots.values()) slot.releaseWhenIdle();
    });
    // Non-blocking startup warmup: probe host DEVICE_LOCAL GPU memory budget once per process.
    void probeLocalGpuMemoryBudgets();
  }

  get backend(): PictureWorkerBackend {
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

  /** Single concurrency owner for idle pre-rendering and parallel export, computed from the client profile. */
  parallelBudget(options?: number | "auto" | {
    readonly requested?: number | "auto";
    readonly canvasPixels?: number;
  }): number {
    const requested = typeof options === "object" ? options.requested : options;
    const canvasPixels = typeof options === "object" ? options.canvasPixels : undefined;
    const baseClient = this.#backend.clientProfile();
    const observed = this.gpuInfo;
    const mergedClient: RenderClientProfile | undefined = baseClient === undefined
      ? undefined
      : observed === undefined
        ? baseClient
        : {
            ...baseClient,
            gpuVendor: observed.vendor,
            gpuRenderer: observed.renderer,
            hardwareGpu: observed.hardwareAccelerated,
          };
    const probedBudget = mergedClient !== undefined
      && mergedClient.locality === "loopback"
      && mergedClient.gpuMemoryBudgetMiB === undefined
      ? resolveLocalGpuMemoryBudgetMiB(mergedClient)
      : undefined;
    const client: RenderClientProfile | undefined = mergedClient === undefined || probedBudget === undefined
      ? mergedClient
      : { ...mergedClient, gpuMemoryBudgetMiB: probedBudget };
    return parallelExportBudget({
      ...(requested === undefined ? {} : { requested }),
      ...(client === undefined ? {} : { client }),
      ...(this.#learnedParallelCeiling === undefined ? {} : { learnedCeiling: this.#learnedParallelCeiling }),
      ...(canvasPixels === undefined ? {} : { canvasPixels }),
    });
  }

  stats(): {
    readonly launches: number;
    readonly reuses: number;
    readonly auxiliaryLaunches: number;
    readonly auxiliaryReuses: number;
  } {
    return {
      launches: this.#launches,
      reuses: this.#reuses,
      auxiliaryLaunches: this.#auxiliaryLaunches,
      auxiliaryReuses: this.#auxiliaryReuses,
    };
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
        onGpuObserved: (info) => {
          this.#observedGpu = info;
          if (this.#backend.clientProfile()?.locality === "loopback") {
            void probeLocalGpuMemoryBudgets({
              locality: "loopback",
              gpuVendor: info.vendor,
              gpuRenderer: info.renderer,
            });
          }
          this.#onGpuObserved?.(info);
        },
        onLaunch: () => {
          if (normalized === 0) this.#launches += 1;
          else this.#auxiliaryLaunches += 1;
        },
        onReuse: () => {
          if (normalized === 0) this.#reuses += 1;
          else this.#auxiliaryReuses += 1;
        },
      });
      this.#slots.set(normalized, slot);
    }
    return slot;
  }

  /** Run an exclusive render operation on the primary warm worker slot (slot 0). */
  run<T>(
    program: PictureProgram,
    signal: AbortSignal,
    operation: (lease: WarmRenderWorkerLease) => Promise<T>,
  ): Promise<T> {
    return this.runOnSlot(0, program, signal, operation);
  }

  /** Run a render operation on a specific warm pool slot (slot 0..N-1). */
  runOnSlot<T>(
    slotIndex: number,
    program: PictureProgram,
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
  prepareInsideLock(program: PictureProgram, signal: AbortSignal): Promise<WarmRenderWorkerLease> {
    return this.prepareInsideSlot(0, program, signal);
  }

  /** Prepare or update a specific slot inside an existing `serializeSlot(slotIndex, ...)` section. */
  prepareInsideSlot(slotIndex: number, program: PictureProgram, signal: AbortSignal): Promise<WarmRenderWorkerLease> {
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

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubTopology?.();
    await Promise.allSettled([...this.#slots.values()].map(slot => slot.close()));
    this.#slots.clear();
    if (this.#ownsBackend) {
      await this.#backend.close?.();
    }
  }
}
