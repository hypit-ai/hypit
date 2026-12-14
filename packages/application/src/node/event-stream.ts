import type { ServerResponse } from "node:http";

const SSE_HEARTBEAT_MS = 25_000;
/**
 * Maximum queued bytes allowed on an SSE socket before treating the client as stalled.
 * Node's default `ServerResponse` `writableHighWaterMark` is 16 KiB, so any legitimate
 * large event (such as an 86-segment `segment-cache` snapshot) causes `write()` to return
 * `false` even on a healthy localhost socket that drains immediately.
 */
const DEFAULT_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const DEFAULT_DRAIN_TIMEOUT_MS = 10_000;

export type ApplicationEventStreamOptions = {
  /** Maximum buffered bytes before destroying a slow client immediately. */
  readonly maxBufferedBytes?: number;
  /** Maximum time to wait for a backpressured socket to emit `drain` before destroying it. */
  readonly drainTimeoutMs?: number;
};

/** Bridge live invalidations to HTTP. A slow client reconnects and observes current state. */
export function serveApplicationEventStream<Event>(
  response: ServerResponse,
  signal: AbortSignal,
  subscribe: (listener: (event: Event) => void) => () => void,
  onReady?: (emit: (event: Event) => void) => void,
  options?: ApplicationEventStreamOptions,
): void {
  signal.throwIfAborted();
  response.setTimeout(0);
  const maxBufferedBytes = Math.max(1, Math.floor(options?.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES));
  const drainTimeoutMs = Math.max(1, Math.floor(options?.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS));
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;

  const clearDrainWatch = () => {
    if (drainTimer !== undefined) {
      clearTimeout(drainTimer);
      drainTimer = undefined;
    }
    response.off?.("drain", clearDrainWatch);
  };

  const writeChunk = (chunk: string) => {
    if (closed || response.destroyed || response.writableEnded) return;
    if (response.write(chunk)) {
      clearDrainWatch();
      return;
    }
    if (response.writableLength > maxBufferedBytes) {
      response.destroy();
      return;
    }
    if (drainTimer === undefined) {
      response.once?.("drain", clearDrainWatch);
      drainTimer = setTimeout(() => {
        drainTimer = undefined;
        if (!closed && !response.destroyed && !response.writableEnded) {
          response.destroy();
        }
      }, drainTimeoutMs);
      drainTimer.unref?.();
    }
  };

  const emit = (event: Event) => {
    writeChunk(`event: change\ndata: ${JSON.stringify(event)}\n\n`);
  };
  const unsubscribe = subscribe(emit);
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearDrainWatch();
    if (heartbeat !== undefined) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    unsubscribe();
    signal.removeEventListener("abort", close);
  };
  const close = () => {
    cleanup();
    if (!response.destroyed && !response.writableEnded) response.end();
  };
  response.once("close", cleanup);
  signal.addEventListener("abort", close, { once: true });
  response.writeHead(200, {
    "cache-control": "no-cache, no-store",
    "content-type": "text/event-stream; charset=utf-8",
    "x-accel-buffering": "no",
    "x-content-type-options": "nosniff",
  });
  response.flushHeaders?.();
  writeChunk("event: ready\ndata: {}\n\n");
  onReady?.(emit);
  heartbeat = setInterval(() => {
    if (closed || response.destroyed || response.writableEnded) {
      cleanup();
      return;
    }
    writeChunk(": keepalive\n\n");
  }, SSE_HEARTBEAT_MS);
  heartbeat.unref();
}
