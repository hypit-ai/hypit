import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openNodeHypitApplication } from "../../../dist/application-node.js";
import { createNleProject, nleLinearTimeMapping, serializeNleProject } from "../dist/index.js";
import { NleCompilationCache } from "../dist/delivery/index.js";
import {
  planEligibleSegmentEnqueues,
  ProjectPrerenderCoordinator,
} from "../dist/session/prerender-coordinator.js";

function makeSegment(index, startFrame, frameCount, kind = "heavy") {
  return {
    index,
    startFrame,
    endFrameExclusive: startFrame + frameCount,
    frameCount,
    kind,
    hasSequential: false,
    spanKey: `span-${index}`,
    signature: `sig-${index}`,
  };
}

test("planEligibleSegmentEnqueues includes all heavy segments beyond +-120s in playhead/forward/backward order", () => {
  // 200 segments * 60 frames = 12,000 frames (400s @ 30fps, well past +-120s)
  const segments = Array.from({ length: 200 }, (_, i) => makeSegment(i, i * 60, 60, i === 5 ? "light" : "heavy"));
  const enqueues = planEligibleSegmentEnqueues({
    segments,
    playheadFrame: 100 * 60, // segment 100
    cachedSignatures: new Set(["sig-101"]),
    runtimeHeavySignatures: new Set(),
  });

  // 200 total - 1 light (idx 5) - 1 cached (idx 101) = 198 eligible segments
  assert.equal(enqueues.length, 198);
  assert.equal(enqueues[0]?.kind, "single");
  assert.equal(enqueues[0]?.segment.index, 100);
  assert.equal(enqueues[0]?.priority, "playhead");

  // Forward ascending through the very last segment (idx 199 at 398s..400s)
  assert.equal(enqueues[1]?.segment.index, 102);
  assert.equal(enqueues[1]?.priority, "forward");
  assert.equal(enqueues[98]?.segment.index, 199);
  assert.equal(enqueues[98]?.priority, "forward");

  // Backward ascending from playhead down to segment 0
  assert.equal(enqueues[99]?.segment.index, 99);
  assert.equal(enqueues[99]?.priority, "backward");
  assert.equal(enqueues.at(-1)?.segment.index, 0);
  assert.equal(enqueues.at(-1)?.priority, "backward");
});

test("ProjectPrerenderCoordinator cancels previous composition prerender work immediately on timeline switch and resumes cleanly on switch back", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "hypit-prerender-switch-"));
  const projRoot = join(workDir, "project");
  const app = openNodeHypitApplication({
    dataRoot: join(workDir, "data"),
    cacheRoot: join(workDir, "cache"),
  });
  const sec = (n) => ({ ticks: String(n), timeBase: { numerator: 1, denominator: 1 } });
  const rate30 = { numerator: 30, denominator: 1 };
  const makeHeavyComp = (id, name, color) => ({
    id,
    name,
    picture: {
      canvas: { width: 640, height: 360 },
      tracks: [
        {
          id: `${id}-v1`,
          kind: "picture",
          enabled: true,
          items: [
            {
              id: `${id}-card-1`,
              kind: "present",
              source: "component",
              component: { package: "@hypit/picture-elements", symbol: "shape" },
              parameters: { kind: "rectangle", fill: color },
              start: sec(0),
              duration: sec(3),
              enabled: true,
              sourceTime: nleLinearTimeMapping(sec(3), sec(0), { numerator: 1, denominator: 1 }),
              picture: {
                frame: { width: 640, height: 360, fit: "cover" },
                opacity: 1,
                animations: {
                  x: {
                    keyframes: [
                      { at: sec(0), value: 0 },
                      { at: sec(3), value: 120 },
                    ],
                  },
                },
                processes: [{
                  id: `${id}-blur-1`,
                  operator: { package: "@hypit/motion-fine", symbol: "blur" },
                  enabled: true,
                  parameters: { radius: 8 },
                }],
              },
            },
            {
              id: `${id}-card-2`,
              kind: "present",
              source: "component",
              component: { package: "@hypit/picture-elements", symbol: "shape" },
              parameters: { kind: "capsule", fill: color },
              start: sec(3),
              duration: sec(3),
              enabled: true,
              sourceTime: nleLinearTimeMapping(sec(3), sec(0), { numerator: 1, denominator: 1 }),
              picture: {
                frame: { width: 640, height: 360, fit: "cover" },
                opacity: 1,
                animations: {
                  x: {
                    keyframes: [
                      { at: sec(0), value: 120 },
                      { at: sec(3), value: 0 },
                    ],
                  },
                },
                processes: [{
                  id: `${id}-blur-2`,
                  operator: { package: "@hypit/motion-fine", symbol: "blur" },
                  enabled: true,
                  parameters: { radius: 12 },
                }],
              },
            },
          ],
        },
      ],
      transitions: [],
    },
    audio: { tracks: [], buses: [], crossfades: [] },
    groups: [],
  });

  try {
    const reg = await app.createProject({ root: projRoot, name: "SwitchCancelTest" });
    const lease = await app.openProject({ id: reg.id });
    const host = lease.host;
    for (const pkg of ["@hypit/picture-elements", "@hypit/motion-fine"]) {
      await app.library.components.adoptToProject(pkg, host);
    }

    const base = createNleProject({ id: "switch-cancel", name: "SwitchCancel", canvas: { width: 640, height: 360 } });
    const snapshot = {
      ...base,
      rootComposition: "comp-a",
      compositions: [
        makeHeavyComp("comp-a", "Comp A", "#ff3333"),
        makeHeavyComp("comp-b", "Comp B", "#3366ff"),
      ],
    };
    await writeFile(join(projRoot, "timeline.svml"), serializeNleProject(snapshot), "utf8");

    const listeners = new Set();
    const enqueued = new Map();
    const cleanArtifacts = new Map();
    const eventsLog = [];
    const emit = (event) => {
      for (const listener of listeners) listener(event);
    };

    const stubStore = {
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async lookup(_scope, signature) {
        return cleanArtifacts.get(signature);
      },
      enqueue(job) {
        eventsLog.push({ op: "enqueue", signature: job.signature });
        enqueued.set(job.signature, job);
        emit({ scope: job.scope, signature: job.signature, status: "queued" });
        return new Promise(() => {});
      },
      cancel(scope, signature) {
        eventsLog.push({ op: "cancel", signature });
        if (enqueued.delete(signature)) {
          emit({ scope, signature, status: "dirty" });
        }
      },
      cancelScope(scope) {
        eventsLog.push({ op: "cancelScope", count: enqueued.size });
        const sigs = [...enqueued.keys()];
        enqueued.clear();
        for (const sig of sigs) {
          emit({ scope, signature: sig, status: "dirty" });
        }
      },
      setForegroundBusy() {},
      releaseForegroundLease() {},
      async clearScope() { enqueued.clear(); cleanArtifacts.clear(); },
      isSoftwareGpu() { return false; },
    };

    let audioCancelIdleCalls = 0;
    const audioPrewarms = [];
    const stubAudioStore = {
      prewarm(_scope, program) { audioPrewarms.push(program); },
      async cancelIdle() { audioCancelIdleCalls += 1; },
      async clearScope() {},
    };

    const coordinator = new ProjectPrerenderCoordinator(
      host,
      new NleCompilationCache(),
      stubStore,
      "test-scope",
      { enabled: () => true, previewQuality: () => "full" },
      stubAudioStore,
    );

    const waitFor = async (predicate, timeoutMs = 4_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise(r => setTimeout(r, 20));
      }
      throw new Error("Timed out waiting for prerender coordinator state");
    };

    try {
      // 1. Activate Comp A -> plans & enqueues A's heavy segments
      coordinator.syncComposition({
        documentPath: "timeline.svml",
        composition: "comp-a",
        snapshot,
        rate: rate30,
        canvas: { width: 640, height: 360 },
        tier: "full",
      });
      await waitFor(() => enqueued.size >= 2);
      const compASigs = [...enqueued.keys()];
      assert.ok(compASigs.length >= 2, `expected >=2 heavy segments for comp-a, got ${compASigs.length}`);
      assert.equal(coordinator.isActiveComposition("timeline.svml", "comp-a"), true);
      assert.equal(coordinator.isActiveComposition("timeline.svml", "comp-b"), false);
      const fakeAudioA = { id: "audio-a" };
      coordinator.syncAudioProgram("comp-a", fakeAudioA);
      assert.equal(audioPrewarms.length, 1);
      assert.equal(audioPrewarms[0], fakeAudioA);

      // Mark Comp A's first segment clean (cached) while the remaining segments stay queued/rendering.
      const finishedSigA = compASigs[0];
      enqueued.delete(finishedSigA);
      const cleanArtA = {
        signature: finishedSigA,
        resource: { address: "/tmp/a0.mp4", mediaType: "video/mp4" },
        width: 640,
        height: 360,
        frameCount: 90,
        frameRate: rate30,
        quality: "standard",
      };
      cleanArtifacts.set(finishedSigA, cleanArtA);
      emit({ scope: "test-scope", signature: finishedSigA, status: "clean", artifact: cleanArtA });

      // 2. Switch to Comp B -> MUST immediately cancel all remaining Comp A jobs & idle audio before B even finishes planning!
      const cancelCallsBefore = eventsLog.filter(e => e.op === "cancelScope").length;
      const audioCancelsBefore = audioCancelIdleCalls;
      coordinator.syncComposition({
        documentPath: "timeline.svml",
        composition: "comp-b",
        snapshot,
        rate: rate30,
        canvas: { width: 640, height: 360 },
        tier: "full",
      });

      // Synchronous immediate stop upon switching:
      assert.equal(eventsLog.filter(e => e.op === "cancelScope").length, cancelCallsBefore + 1);
      assert.equal(audioCancelIdleCalls, audioCancelsBefore + 1);
      assert.equal(enqueued.size, 0, "all queued/active Comp A jobs must be cancelled immediately on switch");
      assert.equal(coordinator.isActiveComposition("timeline.svml", "comp-a"), false);
      assert.equal(coordinator.isActiveComposition("timeline.svml", "comp-b"), true);

      // Stale late audioPlan callback for Comp A must be ignored after switching to Comp B:
      coordinator.syncAudioProgram("comp-a", fakeAudioA);
      assert.equal(audioPrewarms.length, 1, "stale syncAudioProgram for previous composition must not restart audio prewarm");

      // Wait for Comp B to plan and enqueue ONLY Comp B's segments:
      await waitFor(() => enqueued.size >= 2);
      const compBSigs = [...enqueued.keys()];
      for (const sig of compBSigs) {
        assert.ok(!compASigs.includes(sig), `unexpected Comp A signature ${sig} still enqueued while on Comp B`);
      }

      // 3. Switch back B -> A (same snapshot!) -> immediately cancels B, preserves A's clean segment, resumes remaining A segments!
      coordinator.syncComposition({
        documentPath: "timeline.svml",
        composition: "comp-a",
        snapshot,
        rate: rate30,
        canvas: { width: 640, height: 360 },
        tier: "full",
      });
      assert.equal(eventsLog.filter(e => e.op === "cancelScope").length, cancelCallsBefore + 2);
      assert.equal(audioCancelIdleCalls, audioCancelsBefore + 2);
      assert.ok(!enqueued.has(finishedSigA), "already-clean Comp A segment must NOT be re-enqueued");
      for (const sig of compASigs.slice(1)) {
        assert.ok(enqueued.has(sig), `unfinished Comp A segment ${sig} should resume on switch back`);
      }
      for (const sig of compBSigs) {
        assert.ok(!enqueued.has(sig), `Comp B segment ${sig} must not remain queued after switching back to Comp A`);
      }
    } finally {
      coordinator.close();
      await lease.close();
    }
  } finally {
    await app.close();
    await rm(workDir, { recursive: true, force: true });
  }
});
