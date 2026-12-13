import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { playProgramme } from "../src/browser/nle/programme-playback.js";
import { nleEn } from "../src/browser/shared/locales/nle/en.js";
import nleZhCN from "../src/browser/shared/locales/nle/zh-CN.js";

describe("render-locked playback (muted)", () => {
  it("presents every frame in order at <= project FPS without touching audio or fetch", async () => {
    const presented: number[] = [];
    const timestamps: number[] = [];
    let fetchCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      fetchCalls += 1;
      throw new Error("render-locked mode must not fetch audio plans or WAV chunks");
    }) as typeof fetch;

    const poisonAudio = new Proxy({}, {
      get() {
        throw new Error("render-locked mode must not touch AudioContext or GainNode");
      },
    }) as { readonly context: AudioContext; readonly output: GainNode };

    try {
      await new Promise<void>((resolve, reject) => {
        playProgramme({
          document: "/api/programme/doc",
          start: 10,
          end: 14,
          fps: 50, // 20ms per frame
          mode: "render-locked",
          audio: poisonAudio,
          async present(frame) {
            presented.push(frame);
            timestamps.push(performance.now());
            // Simulate a heavy stall on frame 11 (> 2x frame budget).
            if (frame === 11) {
              await new Promise(r => setTimeout(r, 55));
            }
          },
          finish: resolve,
          fail: reject,
        });
      });
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert.deepEqual(presented, [10, 11, 12, 13]);
    assert.equal(fetchCalls, 0);
    // Frame 10 -> 11 was capped to ~20ms; frame 12 -> 13 after the stall was also capped to ~20ms (no catch-up burst).
    assert.ok(timestamps[1]! - timestamps[0]! >= 14, `expected FPS cap on fast frame, got ${timestamps[1]! - timestamps[0]!}ms`);
    assert.ok(timestamps[3]! - timestamps[2]! >= 14, `expected no catch-up burst after stall, got ${timestamps[3]! - timestamps[2]!}ms`);
  });

  it("aborts cleanly when stop() is called mid-playback", async () => {
    const presented: number[] = [];
    let finished = false;
    let failed: unknown;
    let stop: (() => void) | undefined;

    await new Promise<void>(resolve => {
      stop = playProgramme({
        document: "/api/programme/doc",
        start: 0,
        end: 10,
        fps: 24,
        mode: "render-locked",
        audio: undefined,
        async present(frame) {
          presented.push(frame);
          if (frame === 1) {
            stop?.();
            resolve();
          }
        },
        finish: () => { finished = true; },
        fail: error => { failed = error; },
      });
    });

    await new Promise(r => setTimeout(r, 60));
    assert.deepEqual(presented, [0, 1]);
    assert.equal(finished, false);
    assert.equal(failed, undefined);
  });

  it("labels render-locked mode as muted in locales", () => {
    assert.equal(nleZhCN["monitor.transport.renderLocked"], "逐帧渲染（静音）");
    assert.equal(nleEn["monitor.transport.renderLocked"], "Frame-locked (muted)");
  });
});
