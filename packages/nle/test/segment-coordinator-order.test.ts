import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { NleRenderSegmentDescriptor } from "../src/delivery/index.js";
import { planEligibleSegmentEnqueues } from "../src/session/segment-coordinator.js";

function makeSegment(
  index: number,
  startFrame: number,
  frameCount: number,
  options: {
    readonly kind?: NleRenderSegmentDescriptor["kind"];
    readonly hasSequential?: boolean;
    readonly spanKey?: string;
  } = {},
): NleRenderSegmentDescriptor {
  return {
    index,
    startFrame,
    endFrameExclusive: startFrame + frameCount,
    frameCount,
    signature: `sig-${index}`,
    kind: options.kind ?? "heavy",
    hasSequential: options.hasSequential ?? false,
    spanKey: options.spanKey ?? `span-${index}`,
  };
}

describe("planEligibleSegmentEnqueues", () => {
  it("emits playhead first, then forward ascending, then backward ascending so eager worker pools never steal slots for earlier segments", () => {
    const segments = Array.from({ length: 10 }, (_, i) => makeSegment(i, i * 120, 120));
    // Playhead is inside segment 5 (frame 630).
    const { enqueues, cancelSignatures } = planEligibleSegmentEnqueues({
      segments,
      playheadFrame: 630,
      fps: 24,
      cachedSignatures: new Set(),
      runtimeHeavySignatures: new Set(),
    });

    assert.deepEqual(cancelSignatures, []);
    const ordered = enqueues.map(item => ({
      sig: item.kind === "single" ? item.segment.signature : item.group[0]!.signature,
      priority: item.priority,
      order: item.order,
    }));
    assert.deepEqual(ordered, [
      { sig: "sig-5", priority: "playhead", order: 0 },
      { sig: "sig-6", priority: "forward", order: 1 },
      { sig: "sig-7", priority: "forward", order: 2 },
      { sig: "sig-8", priority: "forward", order: 3 },
      { sig: "sig-9", priority: "forward", order: 4 },
      { sig: "sig-4", priority: "backward", order: 1 },
      { sig: "sig-3", priority: "backward", order: 2 },
      { sig: "sig-2", priority: "backward", order: 3 },
      { sig: "sig-1", priority: "backward", order: 4 },
      { sig: "sig-0", priority: "backward", order: 5 },
    ]);

    // Simulate an eager-pumping 4-slot worker store (like LocalRenderSegmentStore.enqueue -> #pump).
    const claimedSlots: string[] = [];
    for (const item of enqueues) {
      if (claimedSlots.length < 4) {
        claimedSlots.push(item.kind === "single" ? item.segment.signature : item.group[0]!.signature);
      }
    }
    assert.deepEqual(claimedSlots, ["sig-5", "sig-6", "sig-7", "sig-8"]);
  });

  it("prioritizes a grouped sequential span containing the playhead ahead of earlier backward segments", () => {
    const segments = [
      makeSegment(0, 0, 120),
      makeSegment(1, 120, 120),
      makeSegment(2, 240, 120, { hasSequential: true, spanKey: "sim-a" }),
      makeSegment(3, 360, 120, { hasSequential: true, spanKey: "sim-a" }),
      makeSegment(4, 480, 120),
    ];
    // Playhead is in segment 3 (the second slice of sim-a).
    const { enqueues } = planEligibleSegmentEnqueues({
      segments,
      playheadFrame: 400,
      fps: 24,
      cachedSignatures: new Set(),
      runtimeHeavySignatures: new Set(),
    });

    assert.deepEqual(
      enqueues.map(item => ({
        kind: item.kind,
        sigs: item.kind === "sequential" ? item.group.map(s => s.signature) : [item.segment.signature],
        priority: item.priority,
        order: item.order,
      })),
      [
        { kind: "sequential", sigs: ["sig-2", "sig-3"], priority: "playhead", order: 0 },
        { kind: "single", sigs: ["sig-4"], priority: "forward", order: 1 },
        { kind: "single", sigs: ["sig-1"], priority: "backward", order: 2 },
        { kind: "single", sigs: ["sig-0"], priority: "backward", order: 3 },
      ],
    );
  });

  it("cancels out-of-window segments beyond +/-120s and skips cached or light segments", () => {
    // 24 fps -> 120s = 2880 frames
    const segments = [
      makeSegment(0, 0, 240), // far before playhead -> out of window
      makeSegment(1, 3500, 240, { kind: "light" }), // light, not runtime heavy -> skipped
      makeSegment(2, 3740, 240, { kind: "light" }), // promoted runtime-heavy -> included
      makeSegment(3, 3980, 240), // cached -> skipped
      makeSegment(4, 4220, 240), // playhead -> first
      makeSegment(5, 8000, 240), // far after playhead -> out of window
    ];
    const { enqueues, cancelSignatures } = planEligibleSegmentEnqueues({
      segments,
      playheadFrame: 4300,
      fps: 24,
      cachedSignatures: new Set(["sig-3"]),
      runtimeHeavySignatures: new Set(["sig-2"]),
    });

    assert.deepEqual(cancelSignatures, ["sig-0", "sig-5"]);
    assert.deepEqual(
      enqueues.map(item => (item.kind === "single" ? item.segment.signature : item.group[0]!.signature)),
      ["sig-4", "sig-2"],
    );
  });
});
