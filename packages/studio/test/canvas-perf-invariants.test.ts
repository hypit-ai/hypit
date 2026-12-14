import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ACTIVE_COUNTER_SCALE_SELECTOR,
  CANVAS_COUNTER_SCALE_SETTLE_MS,
  CANVAS_DOT_GRID_OVERSCAN_PX,
  CANVAS_VIRTUALIZATION_THRESHOLD,
  createRevealedPreviewSet,
  createSnapGuidesStore,
  dotGridPanOffset,
  dotGridStep,
  sameCardData,
  solveNodePanelLayout,
  solveSidePanelLayout,
  type CardData,
} from "../src/browser/canvas/perf.js";
import { canvasMediaUrl, configureCanvasSession } from "../src/browser/canvas/session.js";

const here = dirname(fileURLToPath(import.meta.url));

function baseCardData(): CardData {
  return {
    node: { id: "n1", media: { path: "assets/a.media.json" } },
    catalog: {
      kind: "catalog",
      models: [],
      environments: [],
      media: { generation: 1, entries: [] },
      mediaLibrary: { state: "available", revision: "r1", folders: [], assignments: {} },
      derivedViews: true,
      removeAssets: true,
    } as unknown as CardData["catalog"],
    accepts: false,
    supplies: true,
    run: undefined,
    runsCount: 0,
    backgroundRunning: false,
    files: [],
    selection: undefined,
    specHint: "16:9",
    mediaSpec: "1920×1080",
    audioCaption: undefined,
    mediaMissing: undefined,
    awaiting: false,
    singleSelected: false,
    historyOpen: false,
    fresh: false,
    renaming: false,
    revision: "rev-1",
    busy: false,
    canReplaceMedia: true,
    canRetry: false,
    canCancelRun: false,
    lazyPreview: false,
    idealAspect: 16 / 9,
  };
}

test("sameCardData returns true for structurally equal CardData and false when ANY single field changes", () => {
  const a = baseCardData();
  const b = { ...a };
  assert.equal(sameCardData(a, b), true);
  assert.equal(sameCardData(undefined, a), false);

  const mutations: ReadonlyArray<[string, Partial<CardData>]> = [
    ["node", { node: { id: "n1", name: "Renamed", media: { path: "assets/a.media.json" } } }],
    ["catalog", { catalog: { ...a.catalog } }],
    ["accepts", { accepts: true }],
    ["supplies", { supplies: false }],
    ["run", { run: { phase: "running" } as unknown as CardData["run"] }],
    ["runsCount", { runsCount: 1 }],
    ["backgroundRunning", { backgroundRunning: true }],
    ["files", { files: [] }],
    ["selection", { selection: { address: { environment: "e", invocation: "i" }, output: "o", resource: "r" } }],
    ["specHint", { specHint: "9:16" }],
    ["mediaSpec", { mediaSpec: "1280×720" }],
    ["audioCaption", { audioCaption: "narration" }],
    ["mediaMissing.name", { mediaMissing: { name: "x.png" } }],
    ["mediaMissing.reason", { mediaMissing: { name: "x.png", reason: "deleted" } }],
    ["awaiting", { awaiting: true }],
    ["singleSelected", { singleSelected: true }],
    ["historyOpen", { historyOpen: true }],
    ["fresh", { fresh: true }],
    ["renaming", { renaming: true }],
    ["revision", { revision: "rev-2" }],
    ["busy", { busy: true }],
    ["canReplaceMedia", { canReplaceMedia: false }],
    ["canRetry", { canRetry: true }],
    ["canCancelRun", { canCancelRun: true }],
    ["lazyPreview", { lazyPreview: true }],
    ["idealAspect", { idealAspect: 1 }],
  ];

  for (const [label, patch] of mutations) {
    assert.equal(sameCardData(a, { ...a, ...patch }), false, `sameCardData MUST detect change to ${label}`);
  }
  // Equivalent mediaMissing values must stay equal
  const m1 = { ...a, mediaMissing: { name: "a.png", reason: "missing" } };
  const m2 = { ...a, mediaMissing: { name: "a.png", reason: "missing" } };
  assert.equal(sameCardData(m1, m2), true);
});

test("createSnapGuidesStore suppresses redundant empty/identical notifications during drag", () => {
  const store = createSnapGuidesStore();
  let notifications = 0;
  const unsub = store.subscribe(() => { notifications += 1; });

  assert.deepEqual(store.get(), []);
  // Repeated empty arrays MUST NOT notify (prevents Canvas re-render storm!)
  store.set([]);
  store.set([]);
  assert.equal(notifications, 0);

  // First non-empty guide notifies once
  store.set([{ id: "g1", axis: "x", coordinate: 100, start: 0, end: 200 }]);
  assert.equal(notifications, 1);

  // Equivalent new array instance MUST NOT notify
  store.set([{ id: "g1", axis: "x", coordinate: 100, start: 0, end: 200 }]);
  assert.equal(notifications, 1);

  // Changed coordinate notifies
  store.set([{ id: "g1", axis: "x", coordinate: 120, start: 0, end: 200 }]);
  assert.equal(notifications, 2);

  // Clearing notifies once, repeated clears notify 0
  store.set([]);
  assert.equal(notifications, 3);
  store.set([]);
  assert.equal(notifications, 3);

  unsub();
  store.set([{ id: "g2", axis: "y", coordinate: 50, start: 0, end: 100 }]);
  assert.equal(notifications, 3);
});

test("dotGridStep maintains smooth bounded screen spacing across 8%–800% zoom", () => {
  for (const zoom of [0.08, 0.15, 0.25, 0.35, 0.5, 0.75, 1, 1.5, 2, 4, 8]) {
    const step = dotGridStep(zoom);
    assert.ok(step.minorScreen >= 12 - 1e-6 && step.minorScreen < 24 + 1e-6, `minorScreen out of [12,24) at zoom=${zoom}: ${step.minorScreen}`);
    assert.ok(Math.abs(step.majorScreen - step.minorScreen * 2) < 1e-9);
    assert.ok(step.minorOpacity >= 0 && step.minorOpacity <= 1);
    assert.ok(step.overallOpacity >= 0.55 - 1e-9 && step.overallOpacity <= 1);
    assert.ok(step.radius >= 0.55 - 1e-9 && step.radius <= 0.65 + 1e-9);
  }
});

test("canvasMediaUrl builds deterministic cacheable URLs for media and AI outputs", () => {
  configureCanvasSession({ apiBase: "/sessions/test-s1/" });
  const mediaPoster = canvasMediaUrl({ kind: "media", path: "assets/hero.media.json", version: "v123", variant: "poster" });
  assert.equal(mediaPoster, "/sessions/test-s1/api/canvas-media?kind=media&variant=poster&path=assets%2Fhero.media.json&v=v123");

  const outputPoster = canvasMediaUrl({
    kind: "output",
    node: "card-1",
    selection: { address: { environment: "env-a", invocation: "inv-1" }, output: "image", resource: "image-1" },
    variant: "poster",
  });
  assert.equal(outputPoster, "/sessions/test-s1/api/canvas-media?kind=output&variant=poster&node=card-1&env=env-a&inv=inv-1&out=image&res=image-1");

  const outputOriginal = canvasMediaUrl({
    kind: "output",
    node: "card-1",
    selection: { address: { environment: "env-a", invocation: "inv-1" }, output: "video", resource: "video-1" },
    variant: "original",
  });
  assert.equal(outputOriginal, "/sessions/test-s1/api/canvas-media?kind=output&variant=original&node=card-1&env=env-a&inv=inv-1&out=video&res=video-1");
});

test("createRevealedPreviewSet tracks revealed URLs with bounded LRU-FIFO eviction and threshold >= 200", () => {
  assert.ok(CANVAS_VIRTUALIZATION_THRESHOLD >= 200, "typical boards must stay mounted without zoom-out unmount flash");
  const set = createRevealedPreviewSet(3);
  assert.equal(set.has(""), false);
  set.mark("");
  assert.equal(set.size, 0);

  set.mark("a");
  set.mark("b");
  set.mark("c");
  assert.equal(set.size, 3);
  assert.equal(set.has("a"), true);

  // Duplicate mark does not evict
  set.mark("b");
  assert.equal(set.has("a"), true);

  // 4th distinct key evicts oldest ("a")
  set.mark("d");
  assert.equal(set.size, 3);
  assert.equal(set.has("a"), false);
  assert.equal(set.has("d"), true);

  set.clear();
  assert.equal(set.size, 0);
});

test("dotGridPanOffset keeps exact world-origin lattice alignment within GPU overscan bounds", () => {
  const mod = (value: number, period: number) => ((value % period) + period) % period;
  for (const zoom of [0.08, 0.15, 0.25, 0.35, 0.5, 0.75, 1, 1.5, 2, 4, 8]) {
    const { majorScreen } = dotGridStep(zoom);
    assert.ok(majorScreen < CANVAS_DOT_GRID_OVERSCAN_PX, `majorScreen (${majorScreen}) must fit within overscan (${CANVAS_DOT_GRID_OVERSCAN_PX})`);
    const q = majorScreen / 4;
    for (const pan of [-5432.75, -100, -0.25, 0, 0.1, 13.7, 999.9, 12345.6]) {
      const { tx, ty } = dotGridPanOffset(pan, -pan * 0.7, majorScreen);
      // Must stay within (-overscan, 0] so an SVG oversized by +overscan covers 100% of the viewport
      assert.ok(tx > -CANVAS_DOT_GRID_OVERSCAN_PX && tx <= 0, `tx=${tx} out of (-${CANVAS_DOT_GRID_OVERSCAN_PX}, 0]`);
      assert.ok(ty > -CANVAS_DOT_GRID_OVERSCAN_PX && ty <= 0, `ty=${ty} out of (-${CANVAS_DOT_GRID_OVERSCAN_PX}, 0]`);
      // Subpixel equivalence with pattern x/y = mod(pan - q, majorScreen)
      const screenDotX = mod(tx + q, majorScreen);
      const expectedDotX = mod(pan, majorScreen);
      const diffX = Math.min(Math.abs(screenDotX - expectedDotX), majorScreen - Math.abs(screenDotX - expectedDotX));
      assert.ok(diffX < 1e-9, `dot X mismatch at zoom=${zoom}, pan=${pan}: ${diffX}`);

      const panY = -pan * 0.7;
      const screenDotY = mod(ty + q, majorScreen);
      const expectedDotY = mod(panY, majorScreen);
      const diffY = Math.min(Math.abs(screenDotY - expectedDotY), majorScreen - Math.abs(screenDotY - expectedDotY));
      assert.ok(diffY < 1e-9, `dot Y mismatch at zoom=${zoom}, panY=${panY}: ${diffY}`);
    }
  }
});

test("solveNodePanelLayout and solveSidePanelLayout preserve placement, clamping, and hide states", () => {
  // Centered card in a 1440x900 viewport: composer places below, side panel on right
  const normal = solveNodePanelLayout([400, 180, 320, 180, 1440, 900, false], {
    suspended: false,
    expanded: false,
    maxWidth: 680,
    sidePanelOpen: false,
  });
  assert.equal(normal.hidden, false);
  assert.equal(normal.translate, "0 0%");
  assert.equal(normal.top, 180 + 180 + 16);
  assert.equal(normal.width, 680);

  // Near bottom of viewport: composer flips above card
  const nearBottom = solveNodePanelLayout([400, 680, 320, 180, 1440, 900, false], {
    suspended: false,
    expanded: false,
    maxWidth: 680,
    sidePanelOpen: false,
  });
  assert.equal(nearBottom.hidden, false);
  assert.equal(nearBottom.translate, "0 -100%");
  assert.equal(nearBottom.top, 680 - 44);

  // Dragging or off-screen hides panel unless expanded
  assert.equal(
    solveNodePanelLayout([400, 180, 320, 180, 1440, 900, true], {
      suspended: false, expanded: false, maxWidth: 680, sidePanelOpen: false,
    }).hidden,
    true,
  );
  assert.equal(
    solveNodePanelLayout([-500, 180, 320, 180, 1440, 900, false], {
      suspended: false, expanded: false, maxWidth: 680, sidePanelOpen: false,
    }).hidden,
    true,
  );
  assert.equal(
    solveNodePanelLayout([-500, 180, 320, 180, 1440, 900, false], {
      suspended: false, expanded: true, maxWidth: 680, sidePanelOpen: false,
    }).hidden,
    false,
  );

  // Side panel docks right when space permits, flips left near right edge
  const sideRight = solveSidePanelLayout([300, 200, 300, 200, 1440, 900, false], { suspended: false });
  assert.equal(sideRight.hidden, false);
  assert.equal(sideRight.side, "right");
  assert.equal(sideRight.origin, "0% 0%");

  const sideLeft = solveSidePanelLayout([1080, 200, 300, 200, 1440, 900, false], { suspended: false });
  assert.equal(sideLeft.hidden, false);
  assert.equal(sideLeft.side, "left");
  assert.equal(sideLeft.origin, "100% 0%");
});

test("canvas pan/zoom hot paths avoid full-tree style invalidation, forced wheel layout, and viewport will-change", () => {
  const overlays = readFileSync(resolve(here, "../src/browser/canvas/CanvasOverlays.tsx"), "utf8");
  const board = readFileSync(resolve(here, "../src/browser/canvas/board.tsx"), "utf8");
  const panel = readFileSync(resolve(here, "../src/browser/canvas/NodePanel.tsx"), "utf8");
  const css = readFileSync(resolve(here, "../src/browser/canvas/canvas.css"), "utf8");

  assert.ok(CANVAS_COUNTER_SCALE_SETTLE_MS >= 80 && CANVAS_COUNTER_SCALE_SETTLE_MS <= 300);
  assert.ok(ACTIVE_COUNTER_SCALE_SELECTOR.includes(".graph-object.selected"));
  assert.ok(overlays.includes("ACTIVE_COUNTER_SCALE_SELECTOR"), "CanvasZoom must target active elements during live zoom");
  assert.ok(overlays.includes("dotGridPanOffset("), "CanvasDots must GPU-translate instead of mutating pattern x/y during pan");
  assert.ok(!overlays.includes("pattern.setAttribute('x'"), "CanvasDots must not mutate SVG pattern x during pan");
  assert.ok(board.includes("cachedRect"), "board wheel handler must cache stage DOMRect via ResizeObserver");
  assert.ok(!panel.includes("useNodeRect("), "NodePanel must not subscribe to viewport transform via React useStore");
  assert.ok(panel.includes("translate3d("), "NodePanel must position via GPU translate3d");
  assert.ok(!/\.react-flow__viewport\s*\{[^}]*will-change:\s*transform/.test(css), "must not add will-change: transform on .react-flow__viewport (triggers severe Layerize regression)");
});
