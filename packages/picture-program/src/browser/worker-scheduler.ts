/**
 * Single-instance explicit concurrency and hibernation state machine for the Dedicated Picture Worker.
 * with an explicit state model:
 *   `idle` <-> `executing` <-> `parked-at-boundary` -> `hibernated`
 *
 * Invariants:
 * - All mutating/rendering RPC operations serialize through a single promise chain (`runSerialized`).
 * - A capture/export loop paused at a frame boundary (`parked-at-boundary`) yields cleanly to
 *   3s idle auto-hibernation and immediate `gpu.lease` hibernation (`hibernateNow`) without
 *   deadlocking behind the active serialized slot.
 * - Pre-`init` `setPaused(true)` state is preserved across runtime attachment and cleared on `dispose`.
 */

export type WorkerSchedulerState = "idle" | "executing" | "parked-at-boundary" | "hibernated";

export type WorkerSchedulerHandlers = {
  readonly onHibernateIdle: () => void;
  readonly waitGpuQueueIdle: (timeoutMs?: number) => Promise<void>;
};

export type WorkerScheduler = {
  getState(): WorkerSchedulerState;
  isPaused(): boolean;
  hasActiveCapture(): boolean;
  attachHandlers(handlers: WorkerSchedulerHandlers): void;
  detachHandlers(): void;
  runSerialized<T>(task: () => Promise<T> | T, signal?: AbortSignal): Promise<T>;
  runCapture<T>(task: () => Promise<T>, signal: AbortSignal): Promise<T>;
  setPaused(paused: boolean): void;
  waitIfPaused(signal: AbortSignal): Promise<void>;
  hibernateNow(): Promise<boolean>;
  dispose(): void;
};

const BACKGROUND_PAUSE_HIBERNATE_MS = 3_000;

/** Let queued messages in, so a cancelled frame stops between two parts of its work. */
export function yieldToMessages(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); resolve(); };
    port2.postMessage(undefined);
  });
}

export function createWorkerScheduler(
  autoHibernateDelayMs = BACKGROUND_PAUSE_HIBERNATE_MS,
): WorkerScheduler {
  let state: WorkerSchedulerState = "idle";
  let paused = false;
  let hibernateRequested = false;
  let activeOps = 0;
  let activeCaptures = 0;
  let handlers: WorkerSchedulerHandlers | null = null;
  let serialTail: Promise<void> = Promise.resolve();
  let hibernateTimer: ReturnType<typeof setTimeout> | null = null;

  const boundaryWaiters = new Set<() => void>();
  const hibernateWaiters = new Set<() => void>();

  function clearTimer(): void {
    if (hibernateTimer !== null) {
      clearTimeout(hibernateTimer);
      hibernateTimer = null;
    }
  }

  function flushHibernateWaiters(): void {
    if (hibernateWaiters.size === 0) return;
    for (const resolve of [...hibernateWaiters]) resolve();
    hibernateWaiters.clear();
  }

  function refreshActiveState(): void {
    if (boundaryWaiters.size > 0) {
      if (state !== "hibernated") state = "parked-at-boundary";
    } else if (activeOps > 0 || activeCaptures > 0) {
      state = "executing";
    } else if (state !== "hibernated") {
      state = "idle";
    }
  }

  function executeHibernateSync(): void {
    hibernateRequested = false;
    handlers?.onHibernateIdle();
    state = "hibernated";
    flushHibernateWaiters();
  }

  function enqueueSerialized<T>(task: () => Promise<T> | T): Promise<T> {
    const run = async (): Promise<T> => {
      activeOps += 1;
      state = "executing";
      try {
        return await task();
      } finally {
        activeOps = Math.max(0, activeOps - 1);
        refreshActiveState();
      }
    };
    const next = serialTail.then(run, run);
    serialTail = next.then(() => undefined, () => undefined);
    return next;
  }

  function runSerialized<T>(task: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
    return enqueueSerialized(async () => {
      signal?.throwIfAborted();
      return await task();
    });
  }

  function runCapture<T>(task: () => Promise<T>, signal: AbortSignal): Promise<T> {
    return enqueueSerialized(async () => {
      signal.throwIfAborted();
      activeCaptures += 1;
      state = "executing";
      try {
        return await task();
      } finally {
        activeCaptures = Math.max(0, activeCaptures - 1);
        if (activeCaptures === 0 && hibernateRequested) {
          executeHibernateSync();
        } else {
          refreshActiveState();
        }
      }
    });
  }

  function setPaused(nextPaused: boolean): void {
    if (paused === nextPaused) return;
    paused = nextPaused;
    if (nextPaused) {
      clearTimer();
      hibernateTimer = setTimeout(() => {
        hibernateTimer = null;
        if (!paused || handlers === null) return;
        if (boundaryWaiters.size > 0) {
          // Export loop is parked at a frame boundary while holding the serialized slot:
          // hibernate synchronously without queueing behind `serialTail`.
          executeHibernateSync();
          return;
        }
        if (activeCaptures === 0) {
          void enqueueSerialized(() => {
            if (paused && activeCaptures === 0 && handlers !== null) {
              executeHibernateSync();
            }
          });
          return;
        }
        hibernateRequested = true;
      }, autoHibernateDelayMs);
    } else {
      clearTimer();
      hibernateRequested = false;
      flushHibernateWaiters();
      for (const wake of [...boundaryWaiters]) wake();
      boundaryWaiters.clear();
      state = activeOps > 0 || activeCaptures > 0 ? "executing" : "idle";
    }
  }

  async function waitIfPaused(signal: AbortSignal): Promise<void> {
    while (paused) {
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const wake = (): void => {
          boundaryWaiters.delete(wake);
          signal.removeEventListener("abort", onAbort);
          refreshActiveState();
          resolve();
        };
        const onAbort = (): void => {
          boundaryWaiters.delete(wake);
          refreshActiveState();
          reject(signal.reason ?? new DOMException("Picture Worker request aborted while paused.", "AbortError"));
        };
        boundaryWaiters.add(wake);
        if (state !== "hibernated") state = "parked-at-boundary";
        signal.addEventListener("abort", onAbort, { once: true });
        if (hibernateRequested && handlers !== null) {
          executeHibernateSync();
        }
      });
    }
  }

  async function hibernateNow(): Promise<boolean> {
    const activeHandlers = handlers;
    if (activeHandlers === null) return true;
    clearTimer();

    if (boundaryWaiters.size > 0) {
      executeHibernateSync();
      await activeHandlers.waitGpuQueueIdle(400);
      return true;
    }

    if (paused && activeCaptures > 0) {
      // Capture/export is mid-frame inside the serialized slot and will either park at the
      // next frame boundary in `waitIfPaused` or exit `runCapture`. Await that handoff instead
      // of queueing behind `serialTail`.
      hibernateRequested = true;
      await new Promise<void>((resolve) => {
        hibernateWaiters.add(resolve);
      });
      await activeHandlers.waitGpuQueueIdle(400);
      return true;
    }

    return await enqueueSerialized(async () => {
      executeHibernateSync();
      await activeHandlers.waitGpuQueueIdle(400);
      return true;
    });
  }

  function attachHandlers(next: WorkerSchedulerHandlers): void {
    handlers = next;
  }

  function detachHandlers(): void {
    clearTimer();
    hibernateRequested = false;
    handlers = null;
    flushHibernateWaiters();
    state = "idle";
  }

  function dispose(): void {
    setPaused(false);
    detachHandlers();
  }

  return {
    getState: () => state,
    isPaused: () => paused,
    hasActiveCapture: () => activeCaptures > 0,
    attachHandlers,
    detachHandlers,
    runSerialized,
    runCapture,
    setPaused,
    waitIfPaused,
    hibernateNow,
    dispose,
  };
}
