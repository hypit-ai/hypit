import { diffHtmlProgramState, type HtmlProgram, type HtmlProgramState } from "@hypit/picture-program";
import { chromiumHtmlBackend } from "./chromium/index.js";
import type { GpuRendererInfo } from "./hardware.js";
import { openLiveStage } from "./live-stage.js";
import { PreviewSourceCache } from "./preview-sources.js";
import type { HtmlCaptureBackend, HtmlFrameCaptureWorker, LocalHtmlRenderOptions } from "./types.js";

const DEFAULT_WORKER_IDLE_MS = 150_000;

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

/**
 * Single host-owned persistent warm Chromium + WebGPU + hardware VideoEncoder worker.
 * Shared serially between background/immediate segment caching and full video delivery exports
 * so repeated renders and exports amortize Chromium launch, GPU init, and OS hardware encoder
 * session cold-start down to near zero while keeping at most one headless browser alive.
 */
export class LocalWarmRenderWorker {
  readonly #idleTimeoutMs: number;
  readonly #options: LocalHtmlRenderOptions;
  readonly #backend: HtmlCaptureBackend;
  readonly #onGpuObserved: ((info: GpuRendererInfo) => void) | undefined;
  readonly #sourceCache = new PreviewSourceCache(64 * 1024 * 1024);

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
  #launches = 0;
  #reuses = 0;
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
    return this.#worker?.gpuInfo;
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

  stats(): { readonly launches: number; readonly reuses: number } {
    return { launches: this.#launches, reuses: this.#reuses };
  }

  /**
   * Run an exclusive render operation on the warm worker, transparently opening or updating
   * the hosted HTML program before invoking `operation`.
   */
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

  /** Acquire the exclusive worker lock without preparing a program (e.g. cache lookup before render). */
  serialize<T>(operation: () => Promise<T>): Promise<T> {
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

  /** Prepare or update the warm worker inside an existing `serialize(...)` critical section. */
  async prepareInsideLock(program: HtmlProgram, signal: AbortSignal): Promise<WarmRenderWorkerLease> {
    if (this.#closed) {
      throw new DOMException("Warm render worker is closed.", "AbortError");
    }
    return await this.#ensureWarmWorker(program, signal);
  }

  /** Reset the underlying worker after a non-abort failure inside an existing `serialize(...)` section. */
  async resetInsideLock(): Promise<void> {
    await this.#resetWorker();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearIdleTimer();
    await this.#lock.catch(() => undefined);
    await this.#resetWorker().catch(() => undefined);
    this.#sourceCache.close();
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
      this.#worker = await this.#backend.createWorker(request, this.#stage, {
        ...this.#options,
        signal: this.#workerController.signal,
      });
      if (this.#worker.gpuInfo !== undefined) this.#onGpuObserved?.(this.#worker.gpuInfo);
      this.#installedState = this.#stage.state;
      this.#installedRevision = 0;
      this.#workerDirty = false;
      this.#launches += 1;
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
    this.#reuses += 1;
    return { worker: this.#worker, stage: this.#stage };
  }
}
