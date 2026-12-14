import assert from "node:assert/strict";
import test from "node:test";
import { screenToWorld, worldToScreen, type CanvasViewport } from "../src/browser/canvas/canvas-camera.js";
import {
  DRAG_THRESHOLD_PX,
  MIN_CARD_HEIGHT,
  MIN_CARD_WIDTH,
  finishCanvasPointerUp,
  resolveCanvasContextMenu,
  resolveCanvasDoubleClick,
  resolveCanvasPointerDown,
  resolveCanvasWheel,
  stepCanvasPointerMove,
  type CanvasInteractionContext,
  type CanvasPointerInput,
} from "../src/browser/canvas/canvas-machine.js";
import {
  buildCanvasScene,
  wireId,
  type BuildCanvasSceneCardInput,
  type CanvasSceneSnapshot,
} from "../src/browser/canvas/canvas-scene.js";
import type { Wire } from "../src/browser/canvas/wiring.js";

function cardInput(overrides: Partial<BuildCanvasSceneCardInput> & { id: string }): BuildCanvasSceneCardInput {
  const node = overrides.node ?? { id: overrides.id, media: { path: `assets/${overrides.id}.png` } };
  const isRecipe = "recipe" in node;
  return {
    node,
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
    runningLabel: "Running",
    preview: overrides.preview,
    previewLoadFailed: false,
    selected: overrides.selected ?? false,
    singleSelected: overrides.singleSelected ?? false,
    renaming: false,
    historyOpen: false,
    fresh: false,
    canReplaceMedia: !isRecipe,
    canRetry: isRecipe,
    canCancelRun: false,
    traceRole: "none",
    pickRole: "none",
    dragging: false,
  };
}

function makeBoardScene(picked: readonly string[] = []): { scene: CanvasSceneSnapshot; edgeId: string } {
  const link: Wire = { source: { node: "media1", output: "image" }, target: "recipe1", input: "image", index: 0 };
  const pickedSet = new Set(picked);
  const scene = buildCanvasScene({
    cards: [
      cardInput({
        id: "media1",
        x: 100,
        y: 100,
        width: 320,
        height: 180,
        zIndex: 1,
        selected: pickedSet.has("media1"),
        singleSelected: picked.length === 1 && picked[0] === "media1",
        accepts: false,
        supplies: true,
        preview: { posterUrl: "/p1.jpg", originalUrl: "/p1.jpg", mediaType: "image/jpeg" },
      }),
      cardInput({
        id: "recipe1",
        node: { id: "recipe1", media: "image", recipe: { model: "m1", inputs: {} } },
        x: 600,
        y: 100,
        width: 320,
        height: 180,
        zIndex: 2,
        selected: pickedSet.has("recipe1"),
        singleSelected: picked.length === 1 && picked[0] === "recipe1",
        accepts: true,
        supplies: true,
      }),
      cardInput({
        id: "snapTarget",
        x: 100,
        y: 420,
        width: 320,
        height: 180,
        zIndex: 3,
        selected: pickedSet.has("snapTarget"),
        singleSelected: picked.length === 1 && picked[0] === "snapTarget",
        accepts: true,
        supplies: true,
      }),
    ],
    links: [link],
    pickedIds: pickedSet,
    canDisconnect: true,
  });
  return { scene, edgeId: wireId(link) };
}

function makeCtx(overrides: Partial<CanvasInteractionContext> = {}): CanvasInteractionContext {
  const { scene } = makeBoardScene(overrides.picked ?? []);
  return {
    scene: overrides.scene ?? scene,
    viewport: overrides.viewport ?? { x: 0, y: 0, zoom: 1 },
    surfaceWidth: overrides.surfaceWidth ?? 1440,
    surfaceHeight: overrides.surfaceHeight ?? 900,
    picked: overrides.picked ?? [],
    busy: overrides.busy ?? false,
    hand: overrides.hand ?? false,
    pick: overrides.pick ?? false,
    snap: overrides.snap ?? true,
    canConnectNodes: overrides.canConnectNodes ?? ((anchor, targetId) => anchor.side === "source" && targetId === "recipe1"),
  };
}

function ptr(localX: number, localY: number, extra: Partial<CanvasPointerInput> = {}): CanvasPointerInput {
  return {
    localX,
    localY,
    clientX: localX + 60,
    clientY: localY + 40,
    button: extra.button ?? 0,
    shiftKey: extra.shiftKey ?? false,
    metaKey: extra.metaKey ?? false,
    ctrlKey: extra.ctrlKey ?? false,
    altKey: extra.altKey ?? false,
  };
}

test("FSM pan works in hand mode over cards & edges and with middle mouse button in select mode", () => {
  const { scene, edgeId } = makeBoardScene();
  const edge = scene.edgeById.get(edgeId)!;

  // Hand mode starting directly over an edge MUST pan cleanly (regression guard for PR #664)
  const handCtx = makeCtx({ scene, hand: true });
  const downEdge = resolveCanvasPointerDown(handCtx, ptr(edge.labelX, edge.labelY));
  assert.equal(downEdge.gesture.kind, "pan");
  const moved = stepCanvasPointerMove(handCtx, downEdge.gesture, ptr(edge.labelX + 50, edge.labelY - 30));
  assert.deepEqual(moved.effects, [{ kind: "viewport.set", viewport: { x: 50, y: -30, zoom: 1 }, commit: false }]);
  const up = finishCanvasPointerUp({ ...handCtx, viewport: { x: 50, y: -30, zoom: 1 } }, moved.gesture, ptr(edge.labelX + 50, edge.labelY - 30));
  assert.equal(up.gesture.kind, "idle");
  assert.deepEqual(up.effects, [{ kind: "viewport.set", viewport: { x: 50, y: -30, zoom: 1 }, commit: true }]);

  // Middle mouse button pans in select mode even over a card
  const selectCtx = makeCtx({ scene, hand: false });
  const midDown = resolveCanvasPointerDown(selectCtx, ptr(150, 150, { button: 1 }));
  assert.equal(midDown.gesture.kind, "pan");
});

test("FSM selection, multi-select, marquee, and blank-pane click clear", () => {
  const { scene } = makeBoardScene();
  const ctx = makeCtx({ scene });

  // Clicking recipe selects AND inspects; clicking media selects without inspecting
  const clickRecipe = resolveCanvasPointerDown(ctx, ptr(650, 150));
  assert.equal(clickRecipe.effects[0]?.kind, "selection.set");
  if (clickRecipe.effects[0]?.kind === "selection.set") {
    assert.deepEqual(clickRecipe.effects[0].ids, ["recipe1"]);
    assert.equal(clickRecipe.effects[0].inspectId, "recipe1");
  }
  const clickMedia = resolveCanvasPointerDown(ctx, ptr(150, 150));
  if (clickMedia.effects[0]?.kind === "selection.set") {
    assert.deepEqual(clickMedia.effects[0].ids, ["media1"]);
    assert.equal(clickMedia.effects[0].inspectId, undefined);
  }

  // Shift-click toggles multi-selection
  const multiCtx = makeCtx({ scene, picked: ["media1"] });
  const shiftClick = resolveCanvasPointerDown(multiCtx, ptr(650, 150, { shiftKey: true }));
  if (shiftClick.effects[0]?.kind === "selection.set") {
    assert.deepEqual(shiftClick.effects[0].ids, ["media1", "recipe1"]);
    assert.equal(shiftClick.effects[0].inspectId, undefined);
  }

  // Blank pane click without drag clears selection
  const paneDown = resolveCanvasPointerDown(ctx, ptr(10, 10));
  assert.equal(paneDown.gesture.kind, "marquee");
  const paneUp = finishCanvasPointerUp(ctx, paneDown.gesture, ptr(12, 12));
  assert.deepEqual(paneUp.effects, [{ kind: "selection.clear" }]);

  // Marquee drag selects partially overlapping cards; additive preserves basePicked
  const marqueeMove = stepCanvasPointerMove(ctx, paneDown.gesture, ptr(120, 120));
  assert.equal(marqueeMove.effects[0]?.kind, "selection.set");
  if (marqueeMove.effects[0]?.kind === "selection.set") {
    assert.deepEqual(marqueeMove.effects[0].ids, ["media1"]);
  }

  const addDown = resolveCanvasPointerDown(multiCtx, ptr(580, 80, { shiftKey: true }));
  const addMove = stepCanvasPointerMove(multiCtx, addDown.gesture, ptr(620, 120, { shiftKey: true }));
  if (addMove.effects[0]?.kind === "selection.set") {
    assert.deepEqual(addMove.effects[0].ids, ["media1", "recipe1"]);
  }
});

test("FSM node-drag respects 4px threshold, applies snapping, bypasses snap with Alt, and commits rounded positions", () => {
  const { scene } = makeBoardScene(["media1"]);
  const ctx = makeCtx({ scene, picked: ["media1"], snap: true });

  const down = resolveCanvasPointerDown(ctx, ptr(200, 180));
  assert.equal(down.gesture.kind, "node-drag");

  // Below 4px threshold does NOT start drag
  const micro = stepCanvasPointerMove(ctx, down.gesture, ptr(202, 181));
  assert.equal(micro.effects.length, 0);
  assert.equal(micro.gesture.kind === "node-drag" && micro.gesture.started, false);

  // Move right by 3px and down by 30px: x=103 is within snap threshold of snapTarget (x=100), so snapping pulls x -> 100!
  const snapped = stepCanvasPointerMove(ctx, micro.gesture, ptr(203, 210));
  assert.deepEqual(snapped.effects, [{ kind: "node.dragStart", ids: ["media1"] }]);
  assert.equal(snapped.gesture.kind, "node-drag");
  if (snapped.gesture.kind === "node-drag") {
    assert.equal(snapped.gesture.currentPositions.get("media1")?.x, 100);
    assert.ok(snapped.gesture.guides.length > 0, "snap guides should appear when aligned to snapTarget");
  }

  // Holding Alt bypasses snapping -> x stays exact 103
  const altStep = stepCanvasPointerMove(ctx, snapped.gesture, ptr(203, 210, { altKey: true }));
  if (altStep.gesture.kind === "node-drag") {
    assert.equal(altStep.gesture.currentPositions.get("media1")?.x, 103);
    assert.equal(altStep.gesture.guides.length, 0);
  }

  // Commit emits node.dragCommit with rounded coordinates
  const committed = finishCanvasPointerUp(ctx, altStep.gesture, ptr(203, 210, { altKey: true }));
  assert.deepEqual(committed.effects, [{ kind: "node.dragCommit", moves: [{ id: "media1", x: 103, y: 130 }] }]);
});

test("FSM aspect-locked resize enforces minWidth/minHeight and commits exact dimensions", () => {
  const { scene } = makeBoardScene(["media1"]);
  const ctx = makeCtx({ scene, picked: ["media1"] });

  // Bottom-right corner of media1 is (420, 280)
  const down = resolveCanvasPointerDown(ctx, ptr(420, 280));
  assert.equal(down.gesture.kind, "node-resize");

  // Grow width by +160 -> 480x270 (16:9)
  const grow = stepCanvasPointerMove(ctx, down.gesture, ptr(580, 320));
  assert.deepEqual(grow.effects, [{ kind: "node.resizeStart", nodeId: "media1" }]);
  assert.equal(grow.gesture.kind, "node-resize");
  if (grow.gesture.kind === "node-resize") {
    assert.equal(grow.gesture.currentWidth, 480);
    assert.equal(grow.gesture.currentHeight, 270);
  }

  // Shrink aggressively -> clamped cleanly to MIN_CARD_WIDTH & MIN_CARD_HEIGHT preserving aspect
  const tiny = stepCanvasPointerMove(ctx, grow.gesture, ptr(100, 100));
  if (tiny.gesture.kind === "node-resize") {
    assert.ok(tiny.gesture.currentWidth >= MIN_CARD_WIDTH);
    assert.ok(tiny.gesture.currentHeight >= MIN_CARD_HEIGHT);
  }

  const up = finishCanvasPointerUp(ctx, grow.gesture, ptr(580, 320));
  assert.deepEqual(up.effects, [{ kind: "node.resizeCommit", nodeId: "media1", width: 480, height: 270 }]);
});

test("FSM connector handles click-menu, 38% magnetic pull, blank-pane drop, and target card drop", () => {
  const { scene } = makeBoardScene();
  const ctx = makeCtx({ scene });

  // Source connector hitbox of media1 sits right of (420, 190)
  const down = resolveCanvasPointerDown(ctx, ptr(435, 190));
  assert.equal(down.gesture.kind, "connect");
  assert.deepEqual(down.effects, [{ kind: "connect.start", anchor: { id: "media1", side: "source" } }]);

  // Short click (<= DRAG_THRESHOLD_PX) opens connector menu
  const clicked = finishCanvasPointerUp(ctx, down.gesture, ptr(435 + DRAG_THRESHOLD_PX - 1, 190));
  assert.equal(clicked.effects[0]?.kind, "connect.clickMenu");

  // Drag onto valid target card (recipe1: x=600..920, y=100..280, port=(600, 190))
  const overValid = stepCanvasPointerMove(ctx, down.gesture, ptr(700, 140));
  assert.equal(overValid.gesture.kind, "connect");
  if (overValid.gesture.kind === "connect") {
    assert.equal(overValid.gesture.dragged, true);
    assert.equal(overValid.gesture.targetId, "recipe1");
    assert.equal(overValid.gesture.targetValid, true);
    // Exact 38% magnetic pull toward (600, 190)
    assert.ok(Math.abs(overValid.gesture.pulledWorld.x - (700 * 0.62 + 600 * 0.38)) < 1e-6);
    assert.ok(Math.abs(overValid.gesture.pulledWorld.y - (140 * 0.62 + 190 * 0.38)) < 1e-6);
  }

  // Drag onto invalid target (snapTarget) -> NO magnetic pull
  const overInvalid = stepCanvasPointerMove(ctx, overValid.gesture, ptr(200, 480));
  if (overInvalid.gesture.kind === "connect") {
    assert.equal(overInvalid.gesture.targetId, "snapTarget");
    assert.equal(overInvalid.gesture.targetValid, false);
    assert.deepEqual(overInvalid.gesture.pulledWorld, { x: 200, y: 480 });
  }

  // Drop on card emits connect.dropOnCard
  const dropCard = finishCanvasPointerUp(ctx, overValid.gesture, ptr(700, 140));
  assert.equal(dropCard.effects[0]?.kind, "connect.dropOnCard");
  if (dropCard.effects[0]?.kind === "connect.dropOnCard") {
    assert.equal(dropCard.effects[0].targetId, "recipe1");
  }

  // Drop on blank pane emits connect.dropOnPane
  const dropPane = finishCanvasPointerUp(ctx, overValid.gesture, ptr(1050, 400));
  assert.equal(dropPane.effects[0]?.kind, "connect.dropOnPane");
});

test("FSM double-click, context menu, pick mode, and wheel zoom/pan preserve exact semantics", () => {
  const { scene, edgeId } = makeBoardScene();
  const ctx = makeCtx({ scene });
  const edge = scene.edgeById.get(edgeId)!;

  // Double-click title -> rename; double-click media card -> lightbox; double-click empty recipe -> none; blank pane -> menu
  assert.deepEqual(resolveCanvasDoubleClick(ctx, ptr(150, 84)), [{ kind: "title.startRename", nodeId: "media1" }]);
  assert.deepEqual(resolveCanvasDoubleClick(ctx, ptr(200, 180)), [{ kind: "node.openLightbox", nodeId: "media1" }]);
  assert.deepEqual(resolveCanvasDoubleClick(ctx, ptr(700, 180)), []);
  assert.equal(resolveCanvasDoubleClick(ctx, ptr(10, 10))[0]?.kind, "pane.openMenu");

  // Context menu on card, edge, and pane
  assert.equal(resolveCanvasContextMenu(ctx, ptr(200, 180))[0]?.kind, "node.openContextMenu");
  assert.equal(resolveCanvasContextMenu(ctx, ptr(edge.labelX, edge.labelY))[0]?.kind, "edge.openContextMenu");
  assert.equal(resolveCanvasContextMenu(ctx, ptr(10, 10))[0]?.kind, "pane.openMenu");

  // Pick mode picks reference on card click and ignores blank pane
  const pickCtx = makeCtx({ scene, pick: true });
  assert.deepEqual(resolveCanvasPointerDown(pickCtx, ptr(200, 180)).effects, [{ kind: "node.pickReference", nodeId: "media1" }]);
  assert.deepEqual(resolveCanvasPointerDown(pickCtx, ptr(10, 10)).effects, []);

  // Wheel: 2D pan, Shift horizontal pan, and cursor-anchored pinch zoom
  const vp: CanvasViewport = { x: 100, y: 50, zoom: 1 };
  const panned = resolveCanvasWheel(vp, 1440, 900, {
    localX: 500, localY: 400, deltaX: 20, deltaY: 30, deltaMode: 0, ctrlKey: false, metaKey: false, shiftKey: false,
  });
  assert.deepEqual(panned, { x: 80, y: 20, zoom: 1 });

  const shiftPan = resolveCanvasWheel(vp, 1440, 900, {
    localX: 500, localY: 400, deltaX: 0, deltaY: 40, deltaMode: 0, ctrlKey: false, metaKey: false, shiftKey: true,
  });
  assert.deepEqual(shiftPan, { x: 60, y: 50, zoom: 1 });

  // Pinch zoom keeps the world point under cursor strictly invariant!
  const anchorScreen = { x: 520, y: 310 };
  const worldBefore = screenToWorld(vp, anchorScreen.x, anchorScreen.y);
  const zoomed = resolveCanvasWheel(vp, 1440, 900, {
    localX: anchorScreen.x, localY: anchorScreen.y, deltaX: 0, deltaY: -30, deltaMode: 0, ctrlKey: true, metaKey: false, shiftKey: false,
  });
  assert.ok(zoomed.zoom > vp.zoom);
  const screenAfter = worldToScreen(zoomed, worldBefore.x, worldBefore.y);
  assert.ok(Math.abs(screenAfter.x - anchorScreen.x) < 1e-6);
  assert.ok(Math.abs(screenAfter.y - anchorScreen.y) < 1e-6);
});
