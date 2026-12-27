/**
 * Single authoritative reference-counted single-flight coalescer for asynchronous
 * local render/media preparations (`source-frames.ts`, `segment-store.ts`, `inspection.ts`).
 *
 * Multiple callers coalescing on the same key share one underlying execution whose
 * `AbortSignal` is only aborted when ALL attached callers abort (or `cancelMatching` is called).
 */

type ActiveFlight<T> = {
  readonly controller: AbortController;
  readonly promise: Promise<T>;
  waiters: number;
  done: boolean;
};

function abortReasonOf(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Operation aborted.", "AbortError");
}

export class RefCountedSingleFlight<T> {
  readonly #flights = new Map<string, ActiveFlight<T>>();

  run(
    key: string,
    task: (signal: AbortSignal) => Promise<T>,
    callerSignal?: AbortSignal,
  ): Promise<T> {
    if (callerSignal?.aborted) {
      return Promise.reject(abortReasonOf(callerSignal));
    }

    let flight = this.#flights.get(key);
    if (flight === undefined || flight.controller.signal.aborted || flight.done) {
      const controller = new AbortController();
      let rawPromise: Promise<T>;
      try {
        rawPromise = Promise.resolve(task(controller.signal));
      } catch (err) {
        rawPromise = Promise.reject(err);
      }
      const created: ActiveFlight<T> = {
        controller,
        waiters: 0,
        done: false,
        promise: rawPromise,
      };
      this.#flights.set(key, created);
      const cleanup = () => {
        created.done = true;
        if (this.#flights.get(key) === created) {
          this.#flights.delete(key);
        }
      };
      // Consume both fulfillment and rejection on the shared flight promise so detaching
      // all callers before `rawPromise` rejects never triggers an UnhandledPromiseRejection.
      void created.promise.then(cleanup, cleanup);
      flight = created;
    }

    const active = flight;
    active.waiters += 1;

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onCallerAbort = () => {
        if (settled) return;
        settled = true;
        active.waiters = Math.max(0, active.waiters - 1);
        if (active.waiters === 0 && !active.done) {
          if (this.#flights.get(key) === active) {
            this.#flights.delete(key);
          }
          active.controller.abort(abortReasonOf(callerSignal!));
        }
        reject(abortReasonOf(callerSignal!));
      };
      callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

      active.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          callerSignal?.removeEventListener("abort", onCallerAbort);
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          callerSignal?.removeEventListener("abort", onCallerAbort);
          reject(error);
        },
      );
    });
  }

  cancelMatching(predicate: (key: string) => boolean, reason = "Operation cancelled."): void {
    for (const [key, flight] of [...this.#flights.entries()]) {
      if (!predicate(key)) continue;
      this.#flights.delete(key);
      if (!flight.done) {
        flight.controller.abort(new DOMException(reason, "AbortError"));
      }
    }
  }
}
