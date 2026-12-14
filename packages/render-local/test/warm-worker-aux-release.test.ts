import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { HtmlProgram } from "@hypit/picture-program";
import { HardwareGate } from "../src/hardware-gate.js";
import { LocalRenderSegmentStore } from "../src/segment-store.js";
import type { HtmlCaptureBackend, HtmlFrameCaptureWorker } from "../src/types.js";
import { LocalWarmRenderWorker } from "../src/warm-worker.js";

function makeMinimalProgram(): HtmlProgram {
  return {
    frameRate: { numerator: 24, denominator: 1 },
    frameCount: 24,
    canvas: { width: 320, height: 180, background: "#000000" },
    artifacts: [],
    videoSources: [],
    document: {
      root: "root",
      outputFrameCount: 24,
      outputFrames: null,
      nodes: {
        root: { html: "<div></div>", children: [] },
      },
      spans: {},
      styles: {},
      transforms: {},
      compositor: {
        nodes: {},
        frames: [],
      },
      entries: [],
    },
  } as unknown as HtmlProgram;
}

function makeMockBackend() {
  let nextId = 0;
  const openIds = new Set<number>();
  const closedIds: number[] = [];

  const backend: HtmlCaptureBackend = {
    id: "mock-frame-buffer",
    mode: "frame-buffer",
    async createWorker() {
      const id = ++nextId;
      openIds.add(id);
      const worker: HtmlFrameCaptureWorker = {
        gpuInfo: { vendor: "Mock", renderer: "Mock Hardware GPU", hardwareAccelerated: true },
        async update() {},
        async capture() { return new Uint8Array(0); },
        async exportWebCodecs() {
          return { encodedFrames: 0, codec: "avc1", hardwareEncoder: true, bytesWritten: 0 };
        },
        async close() {
          openIds.delete(id);
          closedIds.push(id);
        },
      };
      return worker;
    },
  };

  return { backend, openIds, closedIds };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

describe("LocalWarmRenderWorker auxiliary slot early release on foreground busy", () => {
  it("releases auxiliary slots (1..N) when foreground playback starts while keeping slot 0 warm", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hypit-aux-release-"));
    const { backend, openIds, closedIds } = makeMockBackend();
    const gate = new HardwareGate();
    const warmWorker = new LocalWarmRenderWorker({ backend });
    const store = new LocalRenderSegmentStore({ directory: dir, gate, warmWorker });
    const program = makeMinimalProgram();
    const signal = new AbortController().signal;

    try {
      // Warm up primary slot 0 and auxiliary slots 1 & 2.
      await warmWorker.runOnSlot(0, program, signal, async () => {});
      await warmWorker.runOnSlot(1, program, signal, async () => {});
      await warmWorker.runOnSlot(2, program, signal, async () => {});
      assert.deepEqual([...openIds].sort((a, b) => a - b), [1, 2, 3]);

      // Short cooldown without foreground busy (e.g. single playhead click) keeps all slots warm.
      store.setForegroundBusy("preview-1", false, 1_200);
      await flushMicrotasks();
      assert.deepEqual([...openIds].sort((a, b) => a - b), [1, 2, 3]);
      assert.deepEqual(closedIds, []);

      // Active foreground playback (`busy: true`) immediately releases auxiliary slots 1 & 2,
      // while keeping primary slot 0 warm.
      store.setForegroundBusy("preview-1", true);
      await flushMicrotasks();
      assert.deepEqual([...openIds], [1]);
      assert.deepEqual([...closedIds].sort((a, b) => a - b), [2, 3]);

      // Repeated playback heartbeats are idempotent no-ops.
      store.setForegroundBusy("preview-1", true);
      await flushMicrotasks();
      assert.deepEqual([...openIds], [1]);
      assert.deepEqual([...closedIds].sort((a, b) => a - b), [2, 3]);
    } finally {
      await store.close();
      await warmWorker.close();
      gate.close();
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("never releases auxiliary slots while an export lock is active", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hypit-aux-export-"));
    const { backend, openIds, closedIds } = makeMockBackend();
    const gate = new HardwareGate();
    const warmWorker = new LocalWarmRenderWorker({ backend });
    const store = new LocalRenderSegmentStore({ directory: dir, gate, warmWorker });
    const program = makeMinimalProgram();
    const signal = new AbortController().signal;

    try {
      await warmWorker.runOnSlot(0, program, signal, async () => {});
      await warmWorker.runOnSlot(1, program, signal, async () => {});
      assert.deepEqual([...openIds].sort((a, b) => a - b), [1, 2]);

      const endExport = store.beginExport();
      store.setForegroundBusy("preview-1", true);
      await flushMicrotasks();
      assert.deepEqual([...openIds].sort((a, b) => a - b), [1, 2]);
      assert.deepEqual(closedIds, []);
      endExport();
    } finally {
      await store.close();
      await warmWorker.close();
      gate.close();
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("waits for an in-flight auxiliary slot unwind before closing it, and skips closing if new work claims the slot", async () => {
    const { backend, openIds, closedIds } = makeMockBackend();
    const warmWorker = new LocalWarmRenderWorker({ backend });
    const program = makeMinimalProgram();
    const signal = new AbortController().signal;

    try {
      await warmWorker.runOnSlot(0, program, signal, async () => {});
      await warmWorker.runOnSlot(1, program, signal, async () => {});
      assert.deepEqual([...openIds].sort((a, b) => a - b), [1, 2]);

      // Start an in-flight operation on slot 1, then request releaseAuxiliarySlots().
      let releaseFlight!: () => void;
      let markFlightStarted!: () => void;
      const flightStarted = new Promise<void>(resolve => { markFlightStarted = resolve; });
      const inFlight = warmWorker.serializeSlot(1, () => new Promise<void>(resolve => {
        releaseFlight = resolve;
        markFlightStarted();
      }));
      await flightStarted;

      warmWorker.releaseAuxiliarySlots();
      await flushMicrotasks();
      // Must NOT close while in-flight operation holds slot 1.
      assert.deepEqual([...openIds].sort((a, b) => a - b), [1, 2]);

      // Once the in-flight operation unwinds, slot 1 closes immediately while slot 0 stays open.
      releaseFlight();
      await inFlight;
      await flushMicrotasks();
      assert.deepEqual([...openIds], [1]);
      assert.deepEqual(closedIds, [2]);

      // Re-warm slot 1 (worker id 3), hold it busy, call releaseAuxiliarySlots(), then queue new work before unwind.
      await warmWorker.runOnSlot(1, program, signal, async () => {});
      assert.deepEqual([...openIds].sort((a, b) => a - b), [1, 3]);

      let releaseFirst!: () => void;
      let markFirstStarted!: () => void;
      const firstStarted = new Promise<void>(resolve => { markFirstStarted = resolve; });
      const firstOp = warmWorker.serializeSlot(1, () => new Promise<void>(resolve => {
        releaseFirst = resolve;
        markFirstStarted();
      }));
      await firstStarted;
      warmWorker.releaseAuxiliarySlots();
      const secondOp = warmWorker.serializeSlot(1, async () => {
        assert.ok(openIds.has(3), "queued work must preserve warm worker 3");
      });
      releaseFirst();
      await Promise.all([firstOp, secondOp]);
      await flushMicrotasks();
      assert.ok(openIds.has(3), "slot 1 should remain open after queued work completed");
    } finally {
      await warmWorker.close();
    }
  });

  it("aborts in-flight createWorker immediately when caller signal cancels, without killing warm workers on later aborts", async () => {
    let createCount = 0;
    let workerClosed = 0;
    let firstCreateAborted = false;
    const backend: HtmlCaptureBackend = {
      id: "mock-abort-frame-buffer",
      mode: "frame-buffer",
      async createWorker(_req, _staged, options) {
        createCount += 1;
        if (createCount === 1) {
          return await new Promise<HtmlFrameCaptureWorker>((_resolve, reject) => {
            const onAbort = () => {
              firstCreateAborted = true;
              reject(options.signal?.reason ?? new DOMException("Aborted", "AbortError"));
            };
            if (options.signal?.aborted) {
              onAbort();
              return;
            }
            options.signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        return {
          gpuInfo: { vendor: "Mock", renderer: "Mock Hardware GPU", hardwareAccelerated: true },
          async update() {},
          async capture() { return new Uint8Array(0); },
          async exportWebCodecs() {
            return { encodedFrames: 0, codec: "avc1", hardwareEncoder: true, bytesWritten: 0 };
          },
          async close() { workerClosed += 1; },
        };
      },
    };
    const warmWorker = new LocalWarmRenderWorker({ backend });
    const program = makeMinimalProgram();
    try {
      const startupAbort = new AbortController();
      const firstRun = warmWorker.runOnSlot(0, program, startupAbort.signal, async () => {});
      await flushMicrotasks();
      startupAbort.abort(new DOMException("Cancelled during launch", "AbortError"));
      await assert.rejects(firstRun, (err: unknown) => err instanceof Error && err.name === "AbortError");
      assert.equal(firstCreateAborted, true, "caller abort must propagate into createWorker");

      // Next call launches worker 2 cleanly; aborting its signal AFTER createWorker succeeds
      // must NOT close the warm worker.
      const laterAbort = new AbortController();
      await warmWorker.runOnSlot(0, program, laterAbort.signal, async () => {});
      laterAbort.abort(new DOMException("Late abort", "AbortError"));
      await flushMicrotasks();
      assert.equal(workerClosed, 0, "post-startup abort must not close reusable warm worker");
    } finally {
      await warmWorker.close();
    }
  });
});
