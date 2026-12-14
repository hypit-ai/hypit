import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sealLocalTemporalDomain, type ExactTemporalValue, type TemporalMap } from "@hypit/temporal/algebra";
import { planNleRenderSegments } from "../src/delivery/segment-plan.js";
import type { LocalSpatialDomain } from "../src/delivery/compiler/spatial.js";
import type { CompilationGraph, PictureNode, PictureOccurrence } from "../src/delivery/compiler/types.js";

const FPS = { numerator: 24, denominator: 1 } as const;
const CANVAS = { width: 1920, height: 1080, background: "#000000" } as const;
const sec = (n: number): ExactTemporalValue => ({ ticks: String(n), timeBase: { numerator: 1, denominator: 1 } });

function makeSpatialDomain(id: string): LocalSpatialDomain {
  return { id, region: { x: 0, y: 0, width: 1920, height: 1080 } };
}

function makeMediaOccurrence(id: string, parentDurationSec: number, startSec: number, durationSec: number): PictureOccurrence {
  const parent = sealLocalTemporalDomain({ id: "comp", duration: sec(parentDurationSec) });
  const domain = sealLocalTemporalDomain({ id: `${id}:local`, duration: sec(durationSec) });
  const spatialDomain = makeSpatialDomain(`${id}:space`);
  return {
    id,
    content: {
      kind: "media",
      media: {
        resource: { address: `/virtual/${id}.png`, mediaType: "image/png" },
        interpretation: { picture: { kind: "constant", width: 1920, height: 1080 } },
      } as unknown as Extract<PictureOccurrence["content"], { readonly kind: "media" }>["media"],
    },
    domain,
    placement: {
      parent,
      start: sec(startSec),
      active: { start: sec(0), end: sec(durationSec) },
    },
    picture: { kind: "constant", spatialDomain },
  };
}

function makeControlMap(parentDurationSec: number, startSec: number, endSec: number, sourceAtStartSec = 0, rateNum = 1): TemporalMap {
  const target = sealLocalTemporalDomain({ id: "comp", duration: sec(parentDurationSec) });
  const source = sealLocalTemporalDomain({ id: "ctrl", duration: sec(Math.max(1, endSec - startSec)) });
  return {
    stages: [{
      target,
      source,
      pieces: [{
        target: { start: sec(startSec), end: sec(endSec) },
        sourceAtStart: sec(sourceAtStartSec),
        rate: { numerator: rateNum, denominator: 1 },
      }],
    }],
  };
}

function makeGraph(
  durationSec: number,
  nodes: Record<string, PictureNode>,
  occurrences: Record<string, PictureOccurrence>,
  root: string,
): CompilationGraph {
  const domain = sealLocalTemporalDomain({ id: "comp", duration: sec(durationSec) });
  return {
    id: "main",
    domain,
    picture: {
      occurrences,
      nodes,
      root,
    },
  };
}

function plan(graph: CompilationGraph) {
  return planNleRenderSegments(graph, {
    composition: "main",
    frameRate: FPS,
    canvas: CANVAS,
    quality: "high",
    fileFingerprint: addr => `fp:${addr}`,
  });
}

describe("planNleRenderSegments window locality", () => {
  it("preserves all earlier segment signatures when extending timeline duration wraps a full-span effect in restrict and grows controlMapping parent duration", () => {
    const spatialDomain = makeSpatialDomain("space");

    // Before: 10s composition; full-span shader directly applied (no restrict wrapper); controlMapping target duration = 10s
    const occ1Before = makeMediaOccurrence("clip1", 10, 0, 4);
    const occ2Before = makeMediaOccurrence("clip2", 10, 4, 6);
    const beforeGraph = makeGraph(
      10,
      {
        u1: { kind: "use", occurrence: "clip1" },
        u2: { kind: "use", occurrence: "clip2" },
        base: { kind: "over", inputs: ["u1", "u2"] },
        fx: {
          kind: "shader",
          shader: { passes: [{ id: "p0", inputs: { plate: "plate" }, fragment: "fn main() -> vec4<f32> { return vec4<f32>(1.0); }" }] },
          inputs: { plate: "base" },
          controlMappings: { time: makeControlMap(10, 0, 10) },
          spatialDomain,
        },
      },
      { clip1: occ1Before, clip2: occ2Before },
      "fx",
    );

    // After: user drops a new clip at 12s..17s -> total duration becomes 17s;
    // the 0..10s effect is now wrapped in restrict([0, 10s]) + over with [10s, 17s] passthrough,
    // AND controlMapping stage.target.duration grows from 10s to 17s.
    const occ1After = makeMediaOccurrence("clip1", 17, 0, 4);
    const occ2After = makeMediaOccurrence("clip2", 17, 4, 6);
    const occTail = makeMediaOccurrence("tail", 17, 12, 5);
    const afterGraph = makeGraph(
      17,
      {
        u1: { kind: "use", occurrence: "clip1" },
        u2: { kind: "use", occurrence: "clip2" },
        uTail: { kind: "use", occurrence: "tail" },
        base: { kind: "over", inputs: ["u1", "u2", "uTail"] },
        fx: {
          kind: "shader",
          shader: { passes: [{ id: "p0", inputs: { plate: "plate" }, fragment: "fn main() -> vec4<f32> { return vec4<f32>(1.0); }" }] },
          inputs: { plate: "base" },
          controlMappings: { time: makeControlMap(17, 0, 10) },
          spatialDomain,
        },
        fxActive: { kind: "restrict", input: "fx", range: { start: sec(0), end: sec(10) } },
        fxAfter: { kind: "restrict", input: "base", range: { start: sec(10), end: sec(17) } },
        root: { kind: "over", inputs: ["fxActive", "fxAfter"] },
      },
      { clip1: occ1After, clip2: occ2After, tail: occTail },
      "root",
    );

    const pBefore = plan(beforeGraph);
    const pAfter = plan(afterGraph);
    assert.ok(pBefore.segments.length >= 2);
    const afterByRange = new Map(pAfter.segments.map(s => [`${s.startFrame}-${s.endFrameExclusive}`, s.signature]));
    for (const seg of pBefore.segments) {
      const key = `${seg.startFrame}-${seg.endFrameExclusive}`;
      assert.equal(afterByRange.get(key), seg.signature,
        `Segment ${key} must keep the exact same signature when appending content after the timeline end`);
    }
  });

  it("ignores out-of-window restrict/alpha-mix edge edits while still invalidating in-window edits and control rate changes", () => {
    const build = (options: {
      readonly restrictEnd: number;
      readonly alphaRanges: readonly { readonly start: number; readonly end: number }[];
      readonly controlRate: number;
    }) => {
      const occ1 = makeMediaOccurrence("clip1", 12, 0, 4);
      const occ2 = makeMediaOccurrence("clip2", 12, 4, 8);
      return makeGraph(
        12,
        {
          u1: { kind: "use", occurrence: "clip1" },
          u2: { kind: "use", occurrence: "clip2" },
          u: { kind: "over", inputs: ["u1", "u2"] },
          blur: {
            kind: "gaussian-blur",
            blur: { radius: 8 },
            controlMappings: { time: makeControlMap(12, 0, 12, 0, options.controlRate) },
            input: "u",
          },
          r: { kind: "restrict", input: "blur", range: { start: sec(0), end: sec(options.restrictEnd) } },
          mix: {
            kind: "alpha-mix",
            mode: "alpha",
            invert: false,
            opacity: 1,
            ranges: options.alphaRanges.map(r => ({ start: sec(r.start), end: sec(r.end) })),
            input: "u",
            effect: "r",
            matte: "u",
          },
        },
        { clip1: occ1, clip2: occ2 },
        "mix",
      );
    };

    const base = plan(build({ restrictEnd: 6, alphaRanges: [{ start: 0, end: 6 }], controlRate: 1 }));
    // Out-of-window edits past 6s (restrictEnd 6->10, second alpha-mix range at 8..10) must NOT change segment 0..4s (frames 0..96)
    const outOfWindow = plan(build({
      restrictEnd: 10,
      alphaRanges: [{ start: 0, end: 10 }, { start: 10, end: 12 }],
      controlRate: 1,
    }));
    const sigBase0 = base.segments.find(s => s.startFrame === 0 && s.endFrameExclusive === 96)?.signature;
    const sigOut0 = outOfWindow.segments.find(s => s.startFrame === 0 && s.endFrameExclusive === 96)?.signature;
    assert.ok(sigBase0 !== undefined);
    assert.equal(sigOut0, sigBase0, "out-of-window restrict/alpha-mix edits must not invalidate segment [0..4s]");

    // In-window control rate change MUST invalidate segment [0..4s]
    const rateChanged = plan(build({ restrictEnd: 6, alphaRanges: [{ start: 0, end: 6 }], controlRate: 2 }));
    const sigRate0 = rateChanged.segments.find(s => s.startFrame === 0 && s.endFrameExclusive === 96)?.signature;
    assert.notEqual(sigRate0, sigBase0, "in-window controlMapping rate change must invalidate segment [0..4s]");

    // In-window restrict boundary change (6s -> 2s) MUST invalidate segment covering 0..4s
    const inWindow = plan(build({ restrictEnd: 2, alphaRanges: [{ start: 0, end: 6 }], controlRate: 1 }));
    const sigIn0 = inWindow.segments.find(s => s.startFrame === 0)?.signature;
    assert.notEqual(sigIn0, sigBase0, "in-window restrict boundary change must produce a different signature");
  });

  it("preserves downstream segment signatures across upstream ripple shifts when controlMappings are local to the clip", () => {
    const buildShifted = (shiftSec: number) => {
      const total = shiftSec + 4;
      const occ = makeMediaOccurrence("clip", total, shiftSec, 4);
      return makeGraph(
        total,
        {
          u: { kind: "use", occurrence: "clip" },
          blur: {
            kind: "gaussian-blur",
            blur: { radius: 6 },
            controlMappings: { time: makeControlMap(total, shiftSec, shiftSec + 4, 0, 1) },
            input: "u",
          },
        },
        { clip: occ },
        "blur",
      );
    };

    const at0 = plan(buildShifted(0));
    const at5 = plan(buildShifted(5));
    const segAt0 = at0.segments.find(s => s.startFrame === 0 && s.endFrameExclusive === 96);
    const segAt5 = at5.segments.find(s => s.startFrame === 120 && s.endFrameExclusive === 216);
    assert.ok(segAt0 !== undefined && segAt5 !== undefined);
    assert.equal(segAt5.signature, segAt0.signature,
      "ripple-shifting a clip + its controlMapping downstream must preserve its segment signature");
  });
});
