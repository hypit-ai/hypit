import assert from "node:assert/strict";
import { describe, it } from "node:test";

describe("Canvas startSession single initial board fetch", () => {
  it("fetches board and fresh catalog exactly once on initial SSE ready, and re-syncs once on reconnect", async () => {
    type Listener = (event: { data?: string }) => void;
    const listeners = new Map<string, Set<Listener>>();
    let closed = false;

    class FakeEventSource {
      constructor(readonly url: string) {}
      addEventListener(type: string, fn: Listener): void {
        const set = listeners.get(type) ?? new Set<Listener>();
        set.add(fn);
        listeners.set(type, set);
      }
      close(): void {
        closed = true;
      }
    }

    const observeCalls: Array<Record<string, unknown>> = [];
    const origEventSource = globalThis.EventSource;
    const origFetch = globalThis.fetch;
    const origWindow = (globalThis as { window?: unknown }).window;

    const windowListeners = new Map<string, Set<() => void>>();
    (globalThis as { window?: unknown }).window = {
      location: { pathname: "/projects/test/canvas" },
      addEventListener: (type: string, fn: () => void) => {
        const set = windowListeners.get(type) ?? new Set();
        set.add(fn);
        windowListeners.set(type, set);
      },
      removeEventListener: (type: string, fn: () => void) => {
        windowListeners.get(type)?.delete(fn);
      },
      setTimeout,
      clearTimeout,
    };
    (globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      observeCalls.push(body);
      const payload = body.kind === "board"
        ? { kind: "board", revision: "rev-1", document: { id: "c1", name: "Test", nodes: [], edges: [] }, results: {} }
        : { kind: "catalog", models: [], media: { entries: [] }, mediaLibrary: { state: "available", folders: [], assets: {} } };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const { configureCanvasSession, startSession } = await import("../src/browser/canvas/session.js");
      configureCanvasSession({ apiBase: "/sessions/test-canvas", manageDocumentTitle: false });

      const stop = startSession();
      // Before SSE `ready` arrives, zero redundant board/catalog fetches are fired.
      assert.equal(observeCalls.length, 0);

      // First SSE `ready`: exactly one fresh catalog + one board fetch.
      for (const fn of listeners.get("ready") ?? []) fn({});
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.deepEqual(observeCalls, [
        { kind: "catalog", refresh: true },
        { kind: "board" },
      ]);

      // Subsequent SSE `ready` (reconnect): exactly one catch-up catalog + board fetch.
      observeCalls.length = 0;
      for (const fn of listeners.get("ready") ?? []) fn({});
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.deepEqual(observeCalls, [
        { kind: "catalog" },
        { kind: "board" },
      ]);

      stop();
      assert.equal(closed, true);
    } finally {
      (globalThis as { EventSource?: unknown }).EventSource = origEventSource;
      globalThis.fetch = origFetch;
      if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = origWindow;
    }
  });
});
