import { diffPictureProgramState, type PictureProgram, type PictureProgramState } from "@hypit/picture-program";
import { localChromiumPictureBackend } from "./chromium/index.js";
import type { GpuRendererInfo } from "./hardware.js";
import { openLiveStage } from "./live-stage.js";
import type { PictureFrameCaptureWorker, LocalPictureRenderOptions, PictureWorkerBackend } from "./types.js";

const DEFAULT_WORKER_IDLE_MS = 150_000;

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
  /** The Programme object the worker holds. Several segments of one export share it. */
  #installedProgram: PictureProgram | undefined;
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
    runOptions?: { readonly targetClientId?: string },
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
        const lease = await this.#ensureWarmWorker(program, signal, runOptions?.targetClientId);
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

  async prepareInsideLock(
    program: PictureProgram,
    signal: AbortSignal,
    targetClientId?: string,
  ): Promise<WarmRenderWorkerLease> {
    if (this.#closed) {
      throw new DOMException("Warm render worker is closed.", "AbortError");
    }
    return await this.#ensureWarmWorker(program, signal, targetClientId);
  }

  async resetInsideLock(): Promise<void> {
    await this.#resetWorker();
  }

  /** Release the worker once idle if the browser it runs in is gone. Other browsers coming and going do not matter. */
  releaseIfClientGone(): void {
    if (this.#closed || this.#installedClientId === undefined) return;
    if (this.#backend.clientProfileFor?.(this.#installedClientId) !== undefined) return;
    this.#clearIdleTimer();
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
    this.#installedProgram = undefined;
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

  async #ensureWarmWorker(
    program: PictureProgram,
    signal: AbortSignal,
    targetClientId?: string,
  ): Promise<WarmRenderWorkerLease> {
    signal.throwIfAborted();
    const picture = { alpha: "opaque" as const };
    const request = { program, picture, frames: [] };
    const currentBackendId = this.#backend.id;
    const requestedClientId = targetClientId ?? this.#options.targetClientId;
    const currentProfile = requestedClientId !== undefined
      ? (this.#backend.clientProfileFor?.(requestedClientId) ?? this.#backend.clientProfile())
      : this.#backend.clientProfile();
    const currentClientId = requestedClientId ?? currentProfile?.clientId;
    const allowHevcDirect = this.#options.allowHevcDirect
      ?? (currentProfile?.platform !== undefined ? currentProfile.platform === "darwin" : process.platform === "darwin");
    if (
      this.#workerDirty
      || this.#worker?.alive !== true
      || this.#stage === undefined
      || this.#installedState === undefined
      || this.#installedBackendId !== currentBackendId
      || this.#installedClientId !== currentClientId
    ) {
      await this.#resetWorker();
      try {
        this.#stage = await openLiveStage(program, { ...this.#options, allowHevcDirect, signal });
        signal.throwIfAborted();
        this.#workerController = new AbortController();
        const onCallerAbort = () => { this.#workerController?.abort(signal.reason); };
        signal.addEventListener("abort", onCallerAbort, { once: true });
        try {
          this.#worker = await this.#backend.createWorker(request, this.#stage, {
            ...this.#options,
            ...(currentClientId === undefined ? {} : { targetClientId: currentClientId }),
            allowHevcDirect,
            signal: this.#workerController.signal,
          });
        } finally {
          signal.removeEventListener("abort", onCallerAbort);
        }
      } catch (err) {
        await this.#resetWorker().catch(() => undefined);
        throw err;
      }
      if (this.#worker.gpuInfo !== undefined) this.#onGpuObserved(this.#worker.gpuInfo);
      this.#installedProgram = program;
      this.#installedState = this.#stage.state;
      this.#installedRevision = 0;
      this.#installedBackendId = currentBackendId;
      this.#installedClientId = currentClientId;
      this.#workerDirty = false;
      this.#onLaunch();
      return { worker: this.#worker, stage: this.#stage };
    }
    if (this.#installedProgram === program) {
      this.#onReuse();
      return { worker: this.#worker, stage: this.#stage };
    }
    const next = await this.#stage.update(program, signal);
    signal.throwIfAborted();
    const update = diffPictureProgramState(this.#installedState, next.state, this.#installedRevision, this.#installedRevision + 1);
    this.#workerDirty = true;
    this.#installedProgram = undefined;
    try {
      await this.#worker.update(update, signal);
    } catch {
      await this.#resetWorker();
      signal.throwIfAborted();
      return await this.#ensureWarmWorker(program, signal, targetClientId);
    }
    this.#installedProgram = program;
    this.#installedState = next.state;
    this.#installedRevision = update.revision;
    this.#workerDirty = false;
    this.#onReuse();
    return { worker: this.#worker, stage: this.#stage };
  }
}

/**
 * Persistent single-slot warm WebGPU + WebCodecs worker over a `PictureWorkerBackend`.
 * Shared across idle background pre-rendering and full video delivery exports (governed by
 * `RenderClientGpuGate`) so the entire render runtime maintains one warm `GPUDevice`,
 * one hardware encoder session, and one shader pipeline cache.
 */
export class LocalWarmRenderWorker {
  readonly #backend: PictureWorkerBackend;
  readonly #ownsBackend: boolean;
  readonly #unsubTopology: (() => void) | undefined;
  readonly #slot: WarmWorkerSlot;

  #closed = false;
  #launches = 0;
  #reuses = 0;
  #observedGpu: GpuRendererInfo | undefined;

  constructor(options: LocalWarmRenderWorkerOptions = {}) {
    const idleTimeoutMs = Math.max(10_000, options.workerIdleTimeoutMs ?? DEFAULT_WORKER_IDLE_MS);
    this.#ownsBackend = options.backend === undefined;
    this.#backend = options.backend ?? localChromiumPictureBackend(
      options.chromePath === undefined ? {} : { chromePath: options.chromePath },
    );
    this.#slot = new WarmWorkerSlot({
      idleTimeoutMs,
      options: { ...options },
      backend: this.#backend,
      onGpuObserved: (info) => {
        this.#observedGpu = info;
        options.onGpuObserved?.(info);
      },
      onLaunch: () => {
        this.#launches += 1;
      },
      onReuse: () => {
        this.#reuses += 1;
      },
    });
    this.#unsubTopology = this.#backend.onTopologyChanged?.(() => {
      this.#observedGpu = undefined;
      this.#slot.releaseIfClientGone();
    });
  }

  get backend(): PictureWorkerBackend {
    return this.#backend;
  }

  get gpuInfo(): GpuRendererInfo | undefined {
    return this.#slot.gpuInfo ?? this.#observedGpu;
  }

  stats(): {
    readonly launches: number;
    readonly reuses: number;
    readonly backend?: "webgpu" | "webgl2";
  } {
    const backend = this.gpuInfo?.backend;
    return {
      launches: this.#launches,
      reuses: this.#reuses,
      ...(backend === undefined ? {} : { backend }),
    };
  }

  /** Run an exclusive render operation on the warm worker. */
  run<T>(
    program: PictureProgram,
    signal: AbortSignal,
    operation: (lease: WarmRenderWorkerLease) => Promise<T>,
    runOptions?: { readonly targetClientId?: string },
  ): Promise<T> {
    if (this.#closed) {
      return Promise.reject(new DOMException("Warm render worker is closed.", "AbortError"));
    }
    return this.#slot.run(program, signal, operation, runOptions);
  }

  /** Acquire the warm worker lock without preparing a program. */
  serialize<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#closed) {
      return Promise.reject(new DOMException("Warm render worker is closed.", "AbortError"));
    }
    return this.#slot.serialize(operation);
  }

  /** Prepare or update the warm worker inside an existing `serialize(...)` critical section. */
  prepareInsideLock(
    program: PictureProgram,
    signal: AbortSignal,
    targetClientId?: string,
  ): Promise<WarmRenderWorkerLease> {
    if (this.#closed) {
      return Promise.reject(new DOMException("Warm render worker is closed.", "AbortError"));
    }
    return this.#slot.prepareInsideLock(program, signal, targetClientId);
  }

  /** Reset the warm worker after a non-abort failure inside an existing `serialize(...)` section. */
  resetInsideLock(): Promise<void> {
    return this.#slot.resetInsideLock();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubTopology?.();
    await this.#slot.close().catch(() => undefined);
    if (this.#ownsBackend) {
      await this.#backend.close?.();
    }
  }
}
