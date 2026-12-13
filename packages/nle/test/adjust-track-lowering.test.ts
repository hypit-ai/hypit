import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyNleTransaction, snapshotNleProject, type NleAdjustItem, type NlePictureTrack, type NleProject } from "../src/index.js";
import { lowerNleProject } from "../src/delivery/compiler/lower.js";
import type { NleRenderResolver } from "../src/delivery/compiler/resolve.js";
import { compilePicture } from "../src/delivery/compiler/compile-picture.js";
import { NleIncrementalLowering, type NleLoweringUnit } from "../src/delivery/compiler/incremental-lowering.js";
import { planNleRenderSegments } from "../src/delivery/segment-plan.js";
import type { PictureNode } from "../src/delivery/compiler/types.js";

const frame = (n: number) => ({ ticks: String(n), timeBase: { numerator: 1, denominator: 24 } });
const linearFrames = (frames: number) => ({
  pieces: [{
    target: { start: frame(0), end: frame(frames) },
    sourceAtStart: frame(0),
    rate: { numerator: 1, denominator: 1 },
  }],
});

const fullLayout = { x: 0, y: 0, width: 1280, height: 720, fit: "contain" as const };

function makeResolver(): NleRenderResolver {
  return {
    componentDefinitions: { resolve: () => undefined },
    resolveMedia: () => ({
      resource: { address: "/virtual/base.png", mediaType: "image/png" },
      interpretation: {
        picture: {
          kind: "constant",
          streamIndex: 0,
          interpretation: {
            codedWidth: 1280,
            codedHeight: 720,
            sampleAspectRatio: { numerator: 1, denominator: 1 },
            rotationDegrees: 0,
            picture: {
              colorPrimaries: "bt709",
              colorTransfer: "srgb",
              colorMatrix: "rgb",
              colorRange: "full",
              bitDepth: 8,
              alphaMode: "opaque",
            },
          },
        },
      },
    }),
    resolveAsset: () => { throw new Error("unused"); },
    resolveComponent: () => { throw new Error("unused"); },
    resolvePictureOperator: (process: { readonly parameters: Readonly<Record<string, unknown>> }) => ({
      shader: {
        passes: [{
          id: "grade",
          fragment: `
            struct Params { gain: f32 };
            @group(0) @binding(0) var<uniform> params: Params;
            @group(0) @binding(1) var s: sampler;
            @group(0) @binding(2) var signal: texture_2d<f32>;
            @fragment fn main(in: FullOut) -> @location(0) vec4<f32> {
              let c = textureSample(signal, s, in.uv);
              return vec4<f32>(c.rgb * params.gain, c.a);
            }
          `,
          inputs: { signal: "signal" },
        }],
        data: { gain: (process.parameters as { gain?: number }).gain ?? 1 },
        evaluate: "return () => ({ uniforms: { gain: data.gain } });",
      },
    }),
    resolveAudioOperator: () => { throw new Error("unused"); },
    resolveTransition: () => { throw new Error("unused"); },
    resolvePictureReconstruction: () => { throw new Error("unused"); },
  } as unknown as NleRenderResolver;
}

function makeAdjustItem(id: string, startFrame: number, durationFrames: number, gain: number): NleAdjustItem {
  return {
    id,
    kind: "adjust",
    start: frame(startFrame),
    duration: frame(durationFrames),
    enabled: true,
    operator: { package: "local/adjust", symbol: "grade" },
    parameters: { gain },
    controlTime: linearFrames(durationFrames),
  };
}

function makeProjectWithAdjustTracks(totalFrames: number, adjustTracks: readonly NlePictureTrack[]): NleProject {
  return {
    format: "hypit.nle-project",
    id: "proj-adjust",
    name: "Adjust Stress",
    rootComposition: "root",
    editRate: { numerator: 24, denominator: 1 },
    compositions: [
      {
        id: "root",
        name: "Root",
        picture: {
          canvas: { width: 1280, height: 720 },
          tracks: [
            {
              id: "track-base",
              name: "Base",
              role: "picture",
              enabled: true,
              items: [
                {
                  id: "base-img",
                  kind: "present",
                  source: "media",
                  asset: { path: "media/base.media.json" },
                  start: frame(0),
                  duration: frame(totalFrames),
                  enabled: true,
                  sourceTime: linearFrames(totalFrames),
                  picture: { layout: fullLayout },
                },
              ],
            },
            ...adjustTracks,
          ],
          transitions: [],
        },
        audio: { tracks: [], buses: [], crossfades: [] },
        groups: [],
      },
    ],
  };
}

function maxAdjustOverDepth(nodes: Readonly<Record<string, PictureNode>>, rootId: string): number {
  const memo = new Map<string, number>();
  const depth = (id: string): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    const node = nodes[id];
    if (!node) return 0;
    let d = 0;
    if (node.kind === "over") {
      const childMax = Math.max(0, ...node.inputs.map(depth));
      d = (id.endsWith(":adjusted-picture") ? 1 : 0) + childMax;
    } else if (node.kind === "restrict") {
      d = depth(node.input);
    } else if (node.kind === "shader") {
      d = Math.max(0, ...Object.values(node.inputs).map(depth));
    }
    memo.set(id, d);
    return d;
  };
  return depth(rootId);
}

describe("adjust-track flat lowering & bounded DAG segment planning", () => {
  it("flattens 50 sequential split adjust clips into 1 level without OOM and preserves incremental updates", () => {
    const clipCount = 50;
    const clipFrames = 12; // 0.5s each -> buildNaturalSpans coalesces up to 8 clips into each 4s span!
    const totalFrames = clipCount * clipFrames;
    const items: NleAdjustItem[] = [];
    for (let i = 0; i < clipCount; i += 1) {
      items.push(makeAdjustItem(`adj-${i}`, i * clipFrames, clipFrames, 1 + i * 0.02));
    }
    const project = snapshotNleProject(makeProjectWithAdjustTracks(totalFrames, [
      { id: "track-adj", name: "Adjust 50", role: "effect", enabled: true, items },
    ]));
    const resolver = makeResolver();

    const t0 = performance.now();
    const units = new Map<string, NleLoweringUnit>();
    const graph = lowerNleProject(
      project,
      resolver,
      project.compositions[0]!,
      { picture: true, audio: false },
      (composition, track, item, context, value) => {
        units.set(item.id, { composition, track, item, context, value });
      },
    );
    assert.ok(graph.picture, "expected lowered picture graph");

    // 1. Flat 1-level over (NOT 50 nested adjusted-picture wrappers!)
    const adjustDepth = maxAdjustOverDepth(graph.picture.nodes, graph.picture.root);
    assert.equal(adjustDepth, 1, `50 non-overlapping adjust clips on 1 track MUST flatten to depth 1, got ${adjustDepth}`);

    // 2. Segment planning finishes linearly without exponential OOM
    const plan = planNleRenderSegments(graph, {
      composition: "root",
      frameRate: { numerator: 24, denominator: 1 },
      canvas: { width: 1280, height: 720, background: "#000000" },
      quality: "standard",
      fileFingerprint: () => "fp-1",
    });
    const planMs = performance.now() - t0;
    assert.ok(plan.segments.length > 0, "expected planned segments");
    assert.ok(planMs < 2_000, `50-clip lower + segment plan must stay linear (<2000ms), took ${planMs.toFixed(1)}ms`);

    // 3. HTML picture program compiles cleanly for a multi-clip window
    const compiled = compilePicture(graph, {
      frameRate: { numerator: 24, denominator: 1 },
      frames: Array.from({ length: 96 }, (_, i) => i),
      canvas: { width: 1280, height: 720, background: "#000000" },
    });
    assert.ok(Object.keys(compiled.document.nodes).length < 1_000, `compiled node count must stay bounded, got ${Object.keys(compiled.document.nodes).length}`);

    // 4. Incremental lowering updates 1 clip in-place and invalidates ONLY its segment signature
    const incremental = new NleIncrementalLowering(project, graph);
    incremental.install(units);
    const targetItem = project.compositions[0]!.picture.tracks[1]!.items[10] as NleAdjustItem;
    const edited = applyNleTransaction(project, {
      commands: [{
        kind: "picture-item.replace",
        item: { ...targetItem, parameters: { gain: 3.5 } },
      }],
    });

    const affected = incremental.affected(edited);
    assert.deepEqual(affected, ["adj-10"]);
    const updated = incremental.update(edited, affected!, resolver);
    assert.ok(updated, "incremental update for single adjust parameter MUST succeed");

    const planAfter = planNleRenderSegments(updated.graph, {
      composition: "root",
      frameRate: { numerator: 24, denominator: 1 },
      canvas: { width: 1280, height: 720, background: "#000000" },
      quality: "standard",
      fileFingerprint: () => "fp-1",
    });
    assert.equal(planAfter.segments.length, plan.segments.length);
    let changedCount = 0;
    for (let i = 0; i < plan.segments.length; i += 1) {
      if (plan.segments[i]!.signature !== planAfter.segments[i]!.signature) changedCount += 1;
    }
    assert.equal(changedCount, 1, `editing adj-10 must invalidate exactly 1 segment, invalidated ${changedCount}`);
  });

  it("handles 2 stacked adjust tracks with 40 split clips each (80 total) linearly", () => {
    const clipCount = 40;
    const clipFrames = 12;
    const totalFrames = clipCount * clipFrames;
    const track1Items = Array.from({ length: clipCount }, (_, i) =>
      makeAdjustItem(`t1-${i}`, i * clipFrames, clipFrames, 1 + i * 0.01));
    // Stagger track 2 by 6 frames with gaps so intervals cross-cut track 1
    const track2Items = Array.from({ length: clipCount - 1 }, (_, i) =>
      makeAdjustItem(`t2-${i}`, i * clipFrames + 6, clipFrames - 2, 1.5 + i * 0.01));

    const project = makeProjectWithAdjustTracks(totalFrames, [
      { id: "track-adj-1", name: "Adjust 1", role: "effect", enabled: true, items: track1Items },
      { id: "track-adj-2", name: "Adjust 2", role: "effect", enabled: true, items: track2Items },
    ]);
    const resolver = makeResolver();

    const t0 = performance.now();
    const graph = lowerNleProject(project, resolver, project.compositions[0]!, { picture: true, audio: false });
    assert.ok(graph.picture);
    assert.equal(maxAdjustOverDepth(graph.picture.nodes, graph.picture.root), 2, "2 stacked adjust tracks must have depth 2 (not 79)");

    const plan = planNleRenderSegments(graph, {
      composition: "root",
      frameRate: { numerator: 24, denominator: 1 },
      canvas: { width: 1280, height: 720, background: "#000000" },
      quality: "standard",
      fileFingerprint: () => "fp-1",
    });
    const elapsedMs = performance.now() - t0;
    assert.ok(plan.segments.length > 0);
    assert.ok(elapsedMs < 2_000, `2 stacked 40-clip tracks must plan linearly (<2000ms), took ${elapsedMs.toFixed(1)}ms`);
  });

  it("never explodes exponentially even across 30 stacked overlapping adjust tracks (30-level diamond DAG)", () => {
    // 30 stacked adjust tracks each with a partial-span clip create a 30-level diamond DAG (3^30 = 2e14 without restrict narrowing + Merkle memo!)
    const trackCount = 30;
    const totalFrames = 96; // 4 seconds total -> all 30 tracks overlap the SAME coalesced 4s span!
    const tracks: NlePictureTrack[] = Array.from({ length: trackCount }, (_, i) => ({
      id: `track-overlap-${i}`,
      name: `Overlap ${i}`,
      role: "effect",
      enabled: true,
      items: [makeAdjustItem(`ov-${i}`, i * 2, 24, 1 + i * 0.05)],
    }));
    const project = makeProjectWithAdjustTracks(totalFrames, tracks);
    const resolver = makeResolver();

    const t0 = performance.now();
    const graph = lowerNleProject(project, resolver, project.compositions[0]!, { picture: true, audio: false });
    const plan = planNleRenderSegments(graph, {
      composition: "root",
      frameRate: { numerator: 24, denominator: 1 },
      canvas: { width: 1280, height: 720, background: "#000000" },
      quality: "standard",
      fileFingerprint: () => "fp-1",
    });
    const elapsedMs = performance.now() - t0;
    assert.ok(plan.segments.length > 0);
    assert.ok(elapsedMs < 1_000, `30 stacked overlapping adjust tracks must finish in <1000ms with Merkle memo, took ${elapsedMs.toFixed(1)}ms`);
  });

  it("keeps full-span single global adjust clip on direct fast path (0 restrict wrappers)", () => {
    const totalFrames = 240;
    const project = makeProjectWithAdjustTracks(totalFrames, [
      {
        id: "track-global",
        name: "Global Adjust",
        role: "effect",
        enabled: true,
        items: [makeAdjustItem("global-1", 0, totalFrames, 1.25)],
      },
    ]);
    const resolver = makeResolver();
    const graph = lowerNleProject(project, resolver, project.compositions[0]!, { picture: true, audio: false });
    assert.ok(graph.picture);
    assert.equal(maxAdjustOverDepth(graph.picture.nodes, graph.picture.root), 0, "single full-span adjust clip keeps direct fast path");
    assert.equal(graph.picture.nodes[graph.picture.root]!.kind, "shader");
  });
});
