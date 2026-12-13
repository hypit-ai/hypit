import assert from "node:assert/strict";
import test from "node:test";
import {
  CANVAS_VIRTUALIZATION_THRESHOLD,
  createRevealedPreviewSet,
  createSnapGuidesStore,
  dotGridStep,
  sameCardData,
  type CardData,
} from "../src/browser/canvas/perf.js";
import { canvasMediaUrl, configureCanvasSession } from "../src/browser/canvas/session.js";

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
