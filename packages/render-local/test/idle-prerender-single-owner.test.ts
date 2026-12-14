import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { openApplicationHost, type ApplicationMediaRuntime } from "@hypit/application";
import { openNodeApplicationStateStore } from "@hypit/application/node";
import { compileHtmlPictureProgram } from "@hypit/picture-program";
import { HardwareGate } from "../src/hardware-gate.js";
import { LocalRenderSegmentStore } from "../src/segment-store.js";
import type { HtmlCaptureBackend, HtmlFrameCaptureWorker } from "../src/types.js";
import { LocalWarmRenderWorker } from "../src/warm-worker.js";

function makeMinimalProgram() {
  return compileHtmlPictureProgram({
    id: "test-program",
    frameRate: { numerator: 24, denominator: 1 },
    frameCount: 24,
    canvas: { width: 320, height: 180, background: "#000000" },
    root: {
      id: "root",
      kind: "box",
      spans: [{ startFrame: 0, endFrameExclusive: 24 }],
      style: [],
      children: [],
    },
  });
}

describe("Global single-owner idlePrerender setting", () => {
  it("persists idlePrerender in ApplicationSettings and synchronizes ApplicationMediaRuntime on boot and update", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hypit-app-settings-prerender-"));
    try {
      const store1 = openNodeApplicationStateStore({
        dataRoot: dir,
        defaultProjectsDir: join(dir, "projects"),
      });
      assert.equal(store1.settings().idlePrerender, true, "default idlePrerender must be true");

      const calls: boolean[] = [];
      const runtime1: ApplicationMediaRuntime = {
        hardwareProfile: async () => ({ platform: "darwin", videoEncoder: "libx264", hardwareEncoder: false }),
        clearProjectCache: async () => {},
        setIdlePrerenderEnabled: enabled => { calls.push(enabled); },
        close: async () => {},
      };
      const host1 = openApplicationHost({
        projects: {
          identify: async () => { throw new Error("unused"); },
          open: async () => { throw new Error("unused"); },
        },
        state: store1,
        runtime: runtime1,
      });

      assert.deepEqual(calls, [true], "ApplicationHost must push initial idlePrerender to runtime on boot");

      const events: string[] = [];
      host1.subscribe(ev => events.push(ev.kind));
      const updated = await host1.updateSettings({ idlePrerender: false });
      assert.equal(updated.idlePrerender, false);
      assert.deepEqual(calls, [true, false]);
      assert.ok(events.includes("settings.changed"));
      await host1.close();

      // Reopen from disk and confirm false is restored immediately on boot (no default-true startup race).
      const store2 = openNodeApplicationStateStore({
        dataRoot: dir,
        defaultProjectsDir: join(dir, "projects"),
      });
      assert.equal(store2.settings().idlePrerender, false);
      const calls2: boolean[] = [];
      const runtime2: ApplicationMediaRuntime = {
        hardwareProfile: async () => ({ platform: "darwin", videoEncoder: "libx264", hardwareEncoder: false }),
        clearProjectCache: async () => {},
        setIdlePrerenderEnabled: enabled => { calls2.push(enabled); },
        close: async () => {},
      };
      const host2 = openApplicationHost({
        projects: {
          identify: async () => { throw new Error("unused"); },
          open: async () => { throw new Error("unused"); },
        },
        state: store2,
        runtime: runtime2,
      });
      assert.deepEqual(calls2, [false], "reopened host must apply persisted idlePrerender=false before any project opens");
      await host2.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("LocalRenderSegmentStore.setPrerenderEnabled pauses and resumes jobs across all project scopes globally", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hypit-store-global-prerender-"));
    try {
      const started: string[] = [];
      let abortedCount = 0;
      const fakeBackend: HtmlCaptureBackend = {
        id: "fake-prerender-toggle",
        mode: "frame-buffer",
        createWorker: async () => ({
          gpuInfo: { vendor: "Mock", renderer: "Mock GPU", hardwareAccelerated: true },
          update: async () => {},
          capture: async () => new Uint8Array([0]),
          exportWebCodecs: async (_req, signal) => {
            started.push("started");
            await new Promise<void>((_, reject) => {
              signal?.addEventListener("abort", () => {
                abortedCount += 1;
                reject(new DOMException("aborted", "AbortError"));
              }, { once: true });
            });
            return { encodedFrames: 0, codec: "avc1.4d4028", hardwareEncoder: true, bytesWritten: 0 };
          },
          close: async () => {},
        }),
      };
      const gate = new HardwareGate();
      const warmWorker = new LocalWarmRenderWorker({ backend: fakeBackend });
      const store = new LocalRenderSegmentStore({
        directory: dir,
        gate,
        warmWorker,
        parallelExpandDelayMs: 0,
      });

      // Disable globally BEFORE enqueuing across two different project scopes.
      store.setPrerenderEnabled(false);
      assert.equal(store.isPrerenderEnabled(), false);

      const jobA = store.enqueue({
        scope: "project-a",
        signature: "sig-a",
        kind: "video",
        priority: "playhead",
        order: 0,
        width: 320,
        height: 180,
        frameCount: 24,
        frameRate: { numerator: 24, denominator: 1 },
        quality: "standard",
        compileProgram: async () => makeMinimalProgram(),
      });
      const jobB = store.enqueue({
        scope: "project-b",
        signature: "sig-b",
        kind: "video",
        priority: "playhead",
        order: 0,
        width: 320,
        height: 180,
        frameCount: 24,
        frameRate: { numerator: 24, denominator: 1 },
        quality: "standard",
        compileProgram: async () => makeMinimalProgram(),
      });
      jobA.catch(() => undefined);
      jobB.catch(() => undefined);

      await new Promise(r => setTimeout(r, 150));
      assert.equal(started.length, 0, "neither project-a nor project-b may start rendering while globally disabled");

      // Re-enable globally; queued work across both scopes immediately starts executing.
      store.setPrerenderEnabled(true);
      const deadline = Date.now() + 3_000;
      while (started.length < 2 && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 25));
      }
      assert.equal(started.length, 2, "re-enabling globally must resume queued background rendering across both scopes");

      // Disabling again preempts active rendering across all scopes immediately.
      store.setPrerenderEnabled(false);
      const abortDeadline = Date.now() + 2_000;
      while (abortedCount < 2 && Date.now() < abortDeadline) {
        await new Promise(r => setTimeout(r, 25));
      }
      assert.equal(abortedCount, 2, "disabling globally must preempt active slots across all scopes");

      await store.close();
      await warmWorker.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("removes per-tab localStorage and per-project coordinator prerender state", async () => {
    const studioSrc = await readFile(join(import.meta.dirname, "../../studio/src/browser/nle/Studio.tsx"), "utf8");
    const coordSrc = await readFile(join(import.meta.dirname, "../../nle/src/session/segment-coordinator.ts"), "utf8");
    assert.equal(studioSrc.includes("hypit:nle:preview-prerender"), false);
    assert.equal(coordSrc.includes("prerenderEnabled"), false);
  });
});
