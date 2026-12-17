import assert from "node:assert/strict";
import test from "node:test";
import { planEligibleSegmentEnqueues } from "../dist/session/prerender-coordinator.js";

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
