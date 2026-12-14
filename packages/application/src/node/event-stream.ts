import type { ServerResponse } from "node:http";

const SSE_HEARTBEAT_MS = 25_000;

/** Bridge live invalidations to HTTP. A slow client reconnects and observes current state. */
export function serveApplicationEventStream<Event>(
  response: ServerResponse,
  signal: AbortSignal,
  subscribe: (listener: (event: Event) => void) => () => void,
  onReady?: (emit: (event: Event) => void) => void,
): void {
  signal.throwIfAborted();
  response.setTimeout(0);
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const emit = (event: Event) => {
    if (closed || response.destroyed || response.writableEnded) return;
    if (!response.write(`event: change\ndata: ${JSON.stringify(event)}\n\n`)) {
      response.destroy();
    }
  };
  const unsubscribe = subscribe(emit);
  const cleanup = () => {
    if (closed) return;
    closed = true;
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
  response.write("event: ready\ndata: {}\n\n");
  onReady?.(emit);
  heartbeat = setInterval(() => {
    if (closed || response.destroyed || response.writableEnded) {
      cleanup();
      return;
    }
    if (!response.write(": keepalive\n\n")) {
      response.destroy();
    }
  }, SSE_HEARTBEAT_MS);
  heartbeat.unref();
}
