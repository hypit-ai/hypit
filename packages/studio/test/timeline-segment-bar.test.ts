import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { coalesceRenderSegmentRuns } from "../src/browser/nle/timeline-canvas-renderer.js";

describe("coalesceRenderSegmentRuns", () => {
  it("merges adjacent same-color runs (clean+clean and queued+dirty) while keeping different states and real gaps distinct", () => {
    const runs = coalesceRenderSegmentRuns([
      { index: 0, startFrame: 0, endFrameExclusive: 30, signature: "a", kind: "heavy", status: "clean" },
      { index: 1, startFrame: 30, endFrameExclusive: 60, signature: "b", kind: "heavy", status: "clean" },
      { index: 2, startFrame: 60, endFrameExclusive: 90, signature: "c", kind: "heavy", status: "rendering" },
      { index: 3, startFrame: 90, endFrameExclusive: 120, signature: "d", kind: "heavy", status: "rendering" },
      { index: 4, startFrame: 120, endFrameExclusive: 150, signature: "e", kind: "heavy", status: "queued" },
      { index: 5, startFrame: 150, endFrameExclusive: 180, signature: "f", kind: "heavy", status: "dirty" },
      { index: 6, startFrame: 180, endFrameExclusive: 210, signature: "g", kind: "light", status: "light" },
      { index: 7, startFrame: 210, endFrameExclusive: 240, signature: "h", kind: "heavy", status: "dirty" },
    ]);

    assert.equal(runs.length, 4);
    assert.deepEqual(
      runs.map(({ startFrame, endFrameExclusive, pulsing }) => ({ startFrame, endFrameExclusive, pulsing })),
      [
        { startFrame: 0, endFrameExclusive: 60, pulsing: false },
        { startFrame: 60, endFrameExclusive: 120, pulsing: true },
        { startFrame: 120, endFrameExclusive: 180, pulsing: false },
        { startFrame: 210, endFrameExclusive: 240, pulsing: false },
      ],
    );
    // queued + dirty merged into one continuous yellow run matching the isolated dirty run color
    assert.equal(runs[2]!.color, runs[3]!.color);
  });
});
