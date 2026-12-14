import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expandTemporalSupportFrames } from "../src/delivery/compiler/compile-picture.js";
import type { CompilationGraph } from "../src/delivery/compiler/types.js";

function makeGraph(temporal?: { readonly shutter: number; readonly samples: number; readonly anchor?: "centered" | "trailing" | "leading" }): CompilationGraph {
  const leaf = {
    kind: "use" as const,
    occurrence: "occ-1",
  };
  const nodes: Record<string, any> = { leaf };
  if (temporal !== undefined) {
    nodes.root = {
      kind: "temporal",
      input: "leaf",
      temporal,
    };
  } else {
    nodes.root = leaf;
  }
  return {
    id: "comp-1",
    domain: { duration: { ticks: "300", timeBase: { numerator: 1, denominator: 24 } } },
    pictureDomain: { region: { x: 0, y: 0, width: 1920, height: 1080 } },
    picture: {
      root: "root",
      nodes,
      occurrences: {},
    },
  } as unknown as CompilationGraph;
}

describe("expandTemporalSupportFrames", () => {
  const rate = { numerator: 24, denominator: 1 };

  it("returns requested frames untouched when no temporal node exists", () => {
    const graph = makeGraph(undefined);
    const input = [240, 246, 252];
    assert.deepEqual(expandTemporalSupportFrames(graph, rate, input), [240, 246, 252]);
  });

  it("expands centered 174-degree shutter sparse requests to include ±1 bracketing frames", () => {
    const graph = makeGraph({ samples: 7, shutter: 174 / 360, anchor: "centered" });
    assert.deepEqual(
      expandTemporalSupportFrames(graph, rate, [240, 246, 252]),
      [239, 240, 241, 245, 246, 247, 251, 252, 253],
    );
  });

  it("respects trailing/leading anchors and clamps to [0, totalFrames - 1]", () => {
    const trailing = makeGraph({ samples: 5, shutter: 1.5, anchor: "trailing" });
    assert.deepEqual(expandTemporalSupportFrames(trailing, rate, [1, 10]), [0, 1, 8, 9, 10]);

    const leading = makeGraph({ samples: 5, shutter: 1.5, anchor: "leading" });
    assert.deepEqual(expandTemporalSupportFrames(leading, rate, [298]), [298, 299]);
  });
});
