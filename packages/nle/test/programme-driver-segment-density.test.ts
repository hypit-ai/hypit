import assert from "node:assert/strict";
import { describe, it } from "node:test";
import vm from "node:vm";
import { renderProgrammeDriverScript } from "../src/session/programme-driver.js";

describe("programme-driver cached segment playback density", () => {
  it("presents clean cached prerender segments at density 1 even when preview tier is 1/4, while live frames keep 0.25", async () => {
    const segmentCalls: Array<{ readonly signature: string; readonly localFrame: number; readonly density: number }> = [];
    const liveCalls: Array<{ readonly frame: number; readonly density: number }> = [];
    const listeners = new Map<string, Array<(event: unknown) => void>>();

    const origin = "http://127.0.0.1:41730";
    const location = { href: `${origin}/api/programme/gen-1/document`, origin };
    const parent = { postMessage() {} };
    const addEventListener = (type: string, fn: (event: unknown) => void) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    };
    const mockWindow: Record<string, unknown> = {
      location,
      parent,
      innerWidth: 960,
      innerHeight: 540,
      addEventListener,
      requestAnimationFrame(cb: () => void) {
        setTimeout(cb, 0);
        return 1;
      },
      __hypitFrameProgram: {
        frameCount: 48,
        revision: 1,
        supportsSegmentDecode: true,
        update() {},
        async presentSegmentFrame(signature: string, _url: string, localFrame: number, density: number) {
          segmentCalls.push({ signature, localFrame, density });
          return true;
        },
        async seekFrame(frame: number, options: { readonly density: number }) {
          liveCalls.push({ frame, density: options.density });
          return { presented: true };
        },
        async playFrame(frame: number, options: { readonly density: number }) {
          liveCalls.push({ frame, density: options.density });
          return { presented: true };
        },
      },
    };
    const rootEl = { style: { cssText: "", transform: "" } };
    const mockDocument = {
      documentElement: { style: {} },
      body: { style: {} },
      getElementById(id: string) { return id === "hypit-program" ? rootEl : null; },
    };

    const html = renderProgrammeDriverScript({
      generation: "gen-1",
      background: "#000000",
      presentation: {
        width: 1920,
        height: 1080,
        density: 0.25,
        draft: false,
        sourceRenditions: {},
        lookAhead: 1,
        samples: [],
        itemNodes: {},
        window: "w0",
        start: 0,
        end: 48,
        frameCount: 48,
        fps: 24,
      },
    });
    const script = html.replace(/^<script>/u, "").replace(/<\/script>$/u, "");

    const ctx = vm.createContext({
      window: mockWindow,
      document: mockDocument,
      location,
      parent,
      innerWidth: 960,
      innerHeight: 540,
      addEventListener,
      requestAnimationFrame: mockWindow.requestAnimationFrame,
      __name: <T>(fn: T) => fn,
      fetch: async () => ({ ok: true, json: async () => ({}) }),
      URL,
      AbortController,
      performance,
      console,
      setTimeout,
      clearTimeout,
    });
    vm.runInContext(script, ctx);

    const dispatch = (data: unknown) => {
      for (const fn of listeners.get("message") ?? []) {
        fn({ source: parent, origin, data });
      }
    };

    dispatch({
      kind: "programme-segments",
      generation: "gen-1",
      segments: {
        composition: "main",
        totalFrames: 48,
        revision: 1,
        segments: [
          { index: 0, startFrame: 0, endFrameExclusive: 24, signature: "seg-clean", kind: "heavy", status: "clean", url: "api/programme-segments/seg-clean.mp4" },
          { index: 1, startFrame: 24, endFrameExclusive: 48, signature: "seg-dirty", kind: "heavy", status: "dirty" },
        ],
      },
    });

    // Seek inside cached green segment -> density MUST be 1.
    dispatch({ kind: "programme-seek", generation: "gen-1", frame: 10, sequence: 1 });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(segmentCalls, [{ signature: "seg-clean", localFrame: 10, density: 1 }]);
    assert.deepEqual(liveCalls, []);

    // Seek inside uncached yellow segment -> live render MUST keep 1/4 density (0.25).
    dispatch({ kind: "programme-seek", generation: "gen-1", frame: 30, sequence: 2 });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(liveCalls, [{ frame: 30, density: 0.25 }]);
  });
});
