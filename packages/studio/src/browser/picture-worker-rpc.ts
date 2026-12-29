import type {
  PictureWorkerDeviceStateEvent,
  PictureWorkerRpcMessage,
} from "@hypit/picture-program";

const WORKER_GRACEFUL_DISPOSE_TIMEOUT_MS = 2_000;

/**
 * Gracefully shut down a Picture Worker by letting its `dispose` RPC drain any in-flight
 * VideoEncoder/VideoDecoder/GPUQueue work before calling `worker.terminate()`.
 * Pass `immediate = true` only when the worker has already crashed or lost its GPU device.
 */
export function terminatePictureWorkerGracefully(
  worker: Worker,
  disposeRpcId: number,
  immediate = false,
): void {
  if (immediate) {
    try { worker.terminate(); } catch { /* ignore */ }
    return;
  }
  let finished = false;
  let timer: number | undefined;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timer = undefined;
    }
    worker.removeEventListener("message", onMessage);
    worker.removeEventListener("error", onError);
    try { worker.terminate(); } catch { /* ignore */ }
  };
  const onMessage = (event: MessageEvent<PictureWorkerRpcMessage>) => {
    const data = event.data;
    if (!data || typeof data !== "object") return;
    if ((data.kind === "result" || data.kind === "error") && data.id === disposeRpcId) {
      finish();
    }
  };
  const onError = () => finish();
  worker.addEventListener("message", onMessage);
  worker.addEventListener("error", onError);
  timer = window.setTimeout(finish, WORKER_GRACEFUL_DISPOSE_TIMEOUT_MS);
  try {
    worker.postMessage({ id: disposeRpcId, kind: "dispose" });
  } catch {
    finish();
  }
}

export type PictureWorkerRpcClient = {
  readonly worker: Worker;
  readonly isDisposed: () => boolean;
  call<T>(
    kind: string,
    payload: Record<string, unknown>,
    options?: {
      readonly signal?: AbortSignal | undefined;
      readonly transfer?: Transferable[] | undefined;
      readonly requestTag?: string | undefined;
    },
  ): Promise<T>;
  post(kind: string, payload?: Record<string, unknown>): void;
  cancelTag(requestTag?: string): void;
  dispose(reason?: string, immediate?: boolean): void;
};

/**
 * Single authoritative main-thread RPC client for a Stage 3 Dedicated Picture Worker.
 * Shared identically by interactive Studio preview (`programme-worker-host`),
 * Host remote render bridge (`render-worker-host`), and local MP4 download (`client-download`).
 */
export function createPictureWorkerRpcClient(input: {
  readonly workerUrl: string;
  readonly label: string;
  readonly onDeviceState?: (detail: PictureWorkerDeviceStateEvent) => void;
  readonly onError?: (error: Error) => void;
}): PictureWorkerRpcClient {
  const worker = new Worker(input.workerUrl, { type: "module" });
  let disposed = false;
  let fatalError: Error | undefined;
  let nextRpcId = 1;
  const pending = new Map<number, { readonly resolve: (value: unknown) => void; readonly reject: (reason: unknown) => void }>();
  const tagToRpcId = new Map<string, number>();

  worker.addEventListener("message", (event: MessageEvent<PictureWorkerRpcMessage>) => {
    const data = event.data;
    if (!data || typeof data !== "object") return;
    if (data.kind === "device-state") {
      input.onDeviceState?.(data.detail);
      return;
    }
    const entry = pending.get(data.id);
    if (entry === undefined) return;
    pending.delete(data.id);
    if (data.kind === "error") {
      const err = data.name === "AbortError"
        ? new DOMException(data.message || `${input.label} aborted.`, "AbortError")
        : new Error(data.message || `${input.label} failed.`);
      if (data.name && err.name !== data.name) {
        try { (err as { name: string }).name = data.name; } catch { /* ignore */ }
      }
      if (data.code) (err as { code?: string }).code = data.code;
      entry.reject(err);
    } else {
      entry.resolve(data.value);
    }
  });

  worker.addEventListener("error", (event: ErrorEvent) => {
    const err = new Error(event.message || `${input.label} terminated unexpectedly.`);
    fatalError ??= err;
    for (const entry of pending.values()) entry.reject(err);
    pending.clear();
    tagToRpcId.clear();
    input.onError?.(err);
  });

  const post = (kind: string, payload?: Record<string, unknown>): void => {
    if (disposed) return;
    try {
      worker.postMessage({ id: nextRpcId++, kind, ...(payload ?? {}) });
    } catch { /* ignore */ }
  };

  const call = <T>(
    kind: string,
    payload: Record<string, unknown>,
    options?: {
      readonly signal?: AbortSignal | undefined;
      readonly transfer?: Transferable[] | undefined;
      readonly requestTag?: string | undefined;
    },
  ): Promise<T> => {
    if (disposed) {
      return Promise.reject(fatalError ?? new DOMException(`${input.label} disposed.`, "AbortError"));
    }
    const signal = options?.signal;
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException("Aborted.", "AbortError"));
    }
    const id = nextRpcId++;
    const tag = options?.requestTag;
    if (tag !== undefined) tagToRpcId.set(tag, id);
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        if (!disposed) post("cancel", { targetId: id });
      };
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
        if (tag !== undefined && tagToRpcId.get(tag) === id) tagToRpcId.delete(tag);
      };
      pending.set(id, {
        resolve: (value) => {
          cleanup();
          resolve(value as T);
        },
        reject: (reason) => {
          cleanup();
          reject(reason);
        },
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const message = { id, kind, ...payload };
        const transfer = options?.transfer;
        if (transfer && transfer.length > 0) worker.postMessage(message, transfer);
        else worker.postMessage(message);
      } catch (error) {
        pending.delete(id);
        cleanup();
        reject(error);
      }
    });
  };

  const cancelTag = (requestTag?: string): void => {
    if (disposed) return;
    if (requestTag !== undefined) {
      const targetId = tagToRpcId.get(requestTag);
      if (targetId === undefined) return;
      post("cancel", { targetId });
      return;
    }
    post("cancel", {});
  };

  const dispose = (reason?: string, immediate = false): void => {
    if (disposed) return;
    disposed = true;
    const err = fatalError ?? new DOMException(reason ?? `${input.label} disposed.`, "AbortError");
    for (const entry of pending.values()) entry.reject(err);
    pending.clear();
    tagToRpcId.clear();
    terminatePictureWorkerGracefully(worker, nextRpcId++, immediate);
  };

  return {
    worker,
    isDisposed: () => disposed,
    call,
    post,
    cancelTag,
    dispose,
  };
}
