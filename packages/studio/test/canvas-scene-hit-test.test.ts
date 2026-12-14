import assert from "node:assert/strict";
import test from "node:test";
import { worldToScreen, type CanvasViewport } from "../src/browser/canvas/canvas-camera.js";
import {
  CONNECTOR_HIT_HALF_HEIGHT_PX,
  CONNECTOR_HIT_WIDTH_PX,
  HEADER_GAP_WORLD,
  HEADER_HEIGHT_WORLD,
  RESIZE_GRIP_HALF_PX,
  cursorForCanvasHit,
  hitTestCanvas,
  hitTestCardAtWorld,
  nodesIntersectingMarquee,
  normalizeWorldRect,
  type CanvasHitTarget,
} from "../src/browser/canvas/canvas-hit-test.js";
import {
  buildCanvasScene,
  computeBezierGeometry,
  distancePointToEdge,
  evalCubicBezier,
  rectsOverlap,
  wireId,
  type BuildCanvasSceneCardInput,
  type CanvasSceneSnapshot,
} from "../src/browser/canvas/canvas-scene.js";
import type { Wire } from "../src/browser/canvas/wiring.js";

function makeCardInput(overrides: Partial<BuildCanvasSceneCardInput> & { id: string }): BuildCanvasSceneCardInput {
  const isRecipe = overrides.node ? "recipe" in overrides.node : false;
  return {
    node: overrides.node ?? { id: overrides.id, media: { path: `assets/${overrides.id}.png` } },
    title: overrides.title ?? overrides.id,
    iconKind: overrides.iconKind ?? "image",
    x: overrides.x ?? 0,
    y: overrides.y ?? 0,
    width: overrides.width ?? 320,
    height: overrides.height ?? 180,
    idealAspect: overrides.idealAspect ?? 16 / 9,
    zIndex: overrides.zIndex ?? 1,
    isAudio: overrides.isAudio ?? false,
    accepts: overrides.accepts ?? isRecipe,
    supplies: overrides.supplies ?? true,
    files: overrides.files ?? [],
    selection: overrides.selection,
    activeFileIndex: overrides.activeFileIndex ?? -1,
    runsCount: overrides.runsCount ?? 0,
    run: overrides.run,
    awaiting: overrides.awaiting ?? false,
    backgroundRunning: overrides.backgroundRunning ?? false,
    runningLabel: overrides.runningLabel ?? "Running",
    specHint: overrides.specHint,
    mediaSpec: overrides.mediaSpec,
    audioCaption: overrides.audioCaption,
    mediaMissing: overrides.mediaMissing,
    preview: overrides.preview,
    previewLoadFailed: overrides.previewLoadFailed ?? false,
    selected: overrides.selected ?? false,
    singleSelected: overrides.singleSelected ?? false,
    renaming: overrides.renaming ?? false,
    historyOpen: overrides.historyOpen ?? false,
    fresh: overrides.fresh ?? false,
    canReplaceMedia: overrides.canReplaceMedia ?? !isRecipe,
    canRetry: overrides.canRetry ?? isRecipe,
    canCancelRun: overrides.canCancelRun ?? false,
    traceRole: overrides.traceRole ?? "none",
    pickRole: overrides.pickRole ?? "none",
    dragging: overrides.dragging ?? false,
  };
}

function makeScene(): CanvasSceneSnapshot {
  const a = makeCardInput({ id: "a", x: 100, y: 100, width: 320, height: 180, zIndex: 1, selected: true, singleSelected: true, accepts: true, supplies: true });
  const b = makeCardInput({ id: "b", x: 600, y: 120, width: 320, height: 180, zIndex: 2, accepts: true, supplies: true });
  const c = makeCardInput({ id: "c", x: 250, y: 160, width: 320, height: 180, zIndex: 3, accepts: true, supplies: true });
  const audio = makeCardInput({ id: "audio", x: 100, y: 500, width: 320, height: 84, zIndex: 4, isAudio: true, selected: true, accepts: false, supplies: true });
  const links: Wire[] = [
    { source: { node: "a", output: "image" }, target: "b", input: "image", index: 0 },
    { source: { node: "a", output: "image" }, target: "b", input: "reference", index: 1 },
  ];
  return buildCanvasScene({
    cards: [c, a, audio, b],
    links,
    pickedIds: new Set(["a"]),
    selectedWireId: undefined,
    canDisconnect: true,
  });
}

test("buildCanvasScene sorts cards ascending by zIndex and assigns multi-lane Bézier geometry", () => {
  const scene = makeScene();
  assert.deepEqual(scene.cards.map(c => c.id), ["a", "b", "c", "audio"]);
  assert.equal(scene.edges.length, 2);

  const [e0, e1] = scene.edges;
  assert.equal(e0!.lane, 0);
  assert.equal(e0!.lanes, 2);
  assert.equal(e1!.lane, 1);
  assert.equal(e1!.lanes, 2);
  // Different lanes produce distinct control points so parallel wires fan apart cleanly
  assert.notEqual(e0!.cp1x, e1!.cp1x);
  assert.equal(e0!.endpointActive, true);
  assert.equal(e0!.active, true);
  assert.equal(e0!.dimmed, false);

  // Live overrides update both card geometry and connected edge endpoints
  const overridden = buildCanvasScene({
    cards: [
      makeCardInput({ id: "a", x: 0, y: 0, width: 200, height: 100, zIndex: 1 }),
      makeCardInput({ id: "b", x: 400, y: 0, width: 200, height: 100, zIndex: 2 }),
    ],
    links: [{ source: { node: "a", output: "image" }, target: "b", input: "image", index: 0 }],
    pickedIds: new Set(),
    canDisconnect: true,
    liveOverrides: new Map([["a", { x: 50, y: 80, dragging: true }]]),
  });
  const cardA = overridden.cardById.get("a")!;
  assert.equal(cardA.x, 50);
  assert.equal(cardA.y, 80);
  assert.equal(cardA.dragging, true);
  assert.equal(overridden.edges[0]!.sourceX, 250);
  assert.equal(overridden.edges[0]!.sourceY, 130);
});

test("computeBezierGeometry, evalCubicBezier, and distancePointToEdge handle forward and backward curves", () => {
  const fwd = computeBezierGeometry(100, 100, 500, 200);
  assert.equal(fwd.cp1x, 200);
  assert.equal(fwd.cp2x, 400);
  const mid = evalCubicBezier(100, 100, fwd.cp1x, fwd.cp1y, fwd.cp2x, fwd.cp2y, 500, 200, 0.5);
  assert.ok(Math.abs(mid.x - fwd.labelX) < 1e-9);
  assert.ok(Math.abs(mid.y - fwd.labelY) < 1e-9);

  // Backward edge (target left of source) uses sqrt curvature offset matching ReactFlow getBezierPath
  const bwd = computeBezierGeometry(500, 100, 100, 200);
  assert.ok(bwd.cp1x > 500);
  assert.ok(bwd.cp2x < 100);
  assert.ok(bwd.bounds.x <= 100 && bwd.bounds.x + bwd.bounds.width >= 500);

  const edge = {
    id: "e",
    wire: { source: { node: "a", output: "o" }, target: "b", input: "i", index: 0 },
    sourceId: "a",
    targetId: "b",
    sourceX: 100,
    sourceY: 100,
    targetX: 500,
    targetY: 200,
    ...fwd,
    lane: 0,
    lanes: 1,
    selected: false,
    endpointActive: false,
    active: false,
    dimmed: false,
    traceGhost: false,
    canDisconnect: true,
  };
  assert.ok(distancePointToEdge(edge, fwd.labelX, fwd.labelY) < 0.5);
  assert.ok(distancePointToEdge(edge, fwd.labelX, fwd.labelY + 25) > 20);
  assert.equal(rectsOverlap({ x: 0, y: 0, width: 10, height: 10 }, { x: 10, y: 10, width: 5, height: 5 }), true);
  assert.equal(rectsOverlap({ x: 0, y: 0, width: 10, height: 10 }, { x: 11, y: 0, width: 5, height: 5 }), false);
});

test("hitTestCanvas enforces exact priority order across zooms 8%–400%", () => {
  const scene = makeScene();
  const zooms = [0.08, 0.25, 0.5, 1, 2, 4];

  for (const zoom of zooms) {
    const vp: CanvasViewport = { x: 120, y: 80, zoom };
    const cardA = scene.cardById.get("a")!;
    const cardC = scene.cardById.get("c")!;
    const cardAudio = scene.cardById.get("audio")!;

    // 1. Hand mode ALWAYS hits pane, even over card bodies, resize grips, connectors, and edges
    const bodyPt = worldToScreen(vp, cardC.x + 20, cardC.y + 20);
    assert.deepEqual(
      hitTestCanvas(scene, vp, bodyPt.x, bodyPt.y, { hand: true, pick: false, connecting: false, adjusting: false }),
      { kind: "pane" },
    );

    // 2. Selected non-audio resize grip wins over overlapping card C at card A's bottom-right corner
    const cornerA = worldToScreen(vp, cardA.x + cardA.width, cardA.y + cardA.height);
    assert.deepEqual(
      hitTestCanvas(scene, vp, cornerA.x + RESIZE_GRIP_HALF_PX - 2, cornerA.y + RESIZE_GRIP_HALF_PX - 2, {
        hand: false, pick: false, connecting: false, adjusting: false,
      }),
      { kind: "resize-grip", nodeId: "a" },
    );

    // Audio cards NEVER expose a resize grip even when selected
    const cornerAudio = worldToScreen(vp, cardAudio.x + cardAudio.width, cardAudio.y + cardAudio.height);
    assert.notEqual(
      hitTestCanvas(scene, vp, cornerAudio.x + 2, cornerAudio.y + 2, {
        hand: false, pick: false, connecting: false, adjusting: false,
      }).kind,
      "resize-grip",
    );

    // 3. Connector hitboxes stay constant 40x80 screen px at every zoom level
    const rightC = worldToScreen(vp, cardC.x + cardC.width, cardC.y + cardC.height / 2);
    assert.deepEqual(
      hitTestCanvas(scene, vp, rightC.x + CONNECTOR_HIT_WIDTH_PX - 4, rightC.y + CONNECTOR_HIT_HALF_HEIGHT_PX - 4, {
        hand: false, pick: false, connecting: false, adjusting: false,
      }),
      { kind: "connector", nodeId: "c", side: "source" },
    );
    const leftA = worldToScreen(vp, cardA.x, cardA.y + cardA.height / 2);
    assert.deepEqual(
      hitTestCanvas(scene, vp, leftA.x - CONNECTOR_HIT_WIDTH_PX + 4, leftA.y, {
        hand: false, pick: false, connecting: false, adjusting: false,
      }),
      { kind: "connector", nodeId: "a", side: "target" },
    );

    // Pick / adjusting / connecting suppress resize grips and connectors
    assert.notEqual(
      hitTestCanvas(scene, vp, rightC.x + 12, rightC.y, {
        hand: false, pick: true, connecting: false, adjusting: false,
      }).kind,
      "connector",
    );

    // 4. Higher zIndex card (c: z=3) wins over lower zIndex card (a: z=1) in overlap region
    // (skip 0.08x where card A's 14px screen-space resize grip covers the entire 25×14px card)
    if (zoom >= 0.25) {
      const overlap = worldToScreen(vp, 300, 200);
      assert.deepEqual(
        hitTestCanvas(scene, vp, overlap.x, overlap.y, { hand: false, pick: false, connecting: false, adjusting: false }),
        { kind: "card-body", nodeId: "c" },
      );
    }

    // 5. Card title band sits directly above card body
    if (zoom >= 0.5) {
      const titleA = worldToScreen(vp, cardA.x + 40, cardA.y - HEADER_GAP_WORLD - HEADER_HEIGHT_WORLD / 2);
      assert.deepEqual(
        hitTestCanvas(scene, vp, titleA.x, titleA.y, { hand: false, pick: false, connecting: false, adjusting: false }),
        { kind: "card-title", nodeId: "a" },
      );
    }
  }
});

test("hitTestCanvas prioritizes active edges over inactive edges and resolves marquee partial overlap", () => {
  const link1: Wire = { source: { node: "s", output: "o1" }, target: "t", input: "i1", index: 0 };
  const link2: Wire = { source: { node: "s", output: "o2" }, target: "t", input: "i2", index: 1 };
  const id2 = wireId(link2);
  const scene = buildCanvasScene({
    cards: [
      makeCardInput({ id: "s", x: 0, y: 100, width: 200, height: 100, zIndex: 1 }),
      makeCardInput({ id: "t", x: 600, y: 100, width: 200, height: 100, zIndex: 2 }),
    ],
    links: [link1, link2],
    pickedIds: new Set(),
    selectedWireId: id2,
    canDisconnect: true,
  });
  const vp: CanvasViewport = { x: 0, y: 0, zoom: 1 };
  const edge2 = scene.edgeById.get(id2)!;
  const hit = hitTestCanvas(scene, vp, edge2.labelX, edge2.labelY, {
    hand: false, pick: false, connecting: false, adjusting: false,
  });
  assert.deepEqual(hit, { kind: "edge", edgeId: id2 });

  // Marquee partial overlap & hitTestCardAtWorld excludeId
  const rect = normalizeWorldRect({ x: 190, y: 190 }, { x: 150, y: 150 });
  assert.deepEqual(nodesIntersectingMarquee(scene, rect), ["s"]);
  assert.equal(hitTestCardAtWorld(scene, 50, 150)?.id, "s");
  assert.equal(hitTestCardAtWorld(scene, 50, 150, "s"), undefined);
});

test("cursorForCanvasHit exhaustively maps every hit target and active gesture mode", () => {
  const targets: readonly CanvasHitTarget[] = [
    { kind: "resize-grip", nodeId: "a" },
    { kind: "connector", nodeId: "a", side: "source" },
    { kind: "card-title", nodeId: "a" },
    { kind: "card-body", nodeId: "a" },
    { kind: "edge", edgeId: "e1" },
    { kind: "pane" },
  ];
  const idleMode = { hand: false, pick: false, panning: false, draggingNodes: false, resizing: false, connecting: false };
  assert.equal(cursorForCanvasHit(targets[0]!, idleMode), "nwse-resize");
  assert.equal(cursorForCanvasHit(targets[1]!, idleMode), "crosshair");
  assert.equal(cursorForCanvasHit(targets[2]!, idleMode), "text");
  assert.equal(cursorForCanvasHit(targets[3]!, idleMode), "default");
  assert.equal(cursorForCanvasHit(targets[4]!, idleMode), "pointer");
  assert.equal(cursorForCanvasHit(targets[5]!, idleMode), "default");

  assert.equal(cursorForCanvasHit(targets[3]!, { ...idleMode, hand: true }), "grab");
  assert.equal(cursorForCanvasHit(targets[3]!, { ...idleMode, panning: true }), "grabbing");
  assert.equal(cursorForCanvasHit(targets[3]!, { ...idleMode, draggingNodes: true }), "grabbing");
  assert.equal(cursorForCanvasHit(targets[3]!, { ...idleMode, resizing: true }), "nwse-resize");
  assert.equal(cursorForCanvasHit(targets[3]!, { ...idleMode, connecting: true }), "crosshair");
  assert.equal(cursorForCanvasHit(targets[3]!, { ...idleMode, pick: true, pickEligible: true }), "crosshair");
  assert.equal(cursorForCanvasHit(targets[3]!, { ...idleMode, pick: true, pickEligible: false }), "not-allowed");
});
