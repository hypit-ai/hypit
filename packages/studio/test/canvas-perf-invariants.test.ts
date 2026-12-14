import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CanvasCameraStore,
  screenToWorld,
  worldRectToScreen,
  worldToScreen,
  type CanvasViewport,
} from "../src/browser/canvas/canvas-camera.js";
import {
  evaluateTerminalFeedback,
  isNearRestMotion,
  pointerMotion,
  projectCardPoint,
  restMotion,
  stepSurfaceMotion,
} from "../src/browser/canvas/canvas-perspective.js";
import {
  dotGridStep,
  solveNodePanelLayout,
  solveSidePanelLayout,
} from "../src/browser/canvas/perf.js";
import { canvasMediaUrl, configureCanvasSession } from "../src/browser/canvas/session.js";

const here = dirname(fileURLToPath(import.meta.url));
const canvasDir = resolve(here, "../src/browser/canvas");

test("CanvasCameraStore maintains exact coordinate round-trips and deduplicates zoomPercent notifications", () => {
  const camera = new CanvasCameraStore({ x: 120, y: -45, zoom: 1 });
  let anyEvents = 0;
  let zoomPercentEvents = 0;
  const unsubAll = camera.subscribe(() => { anyEvents += 1; });
  const unsubZoom = camera.subscribeZoomPercent(() => { zoomPercentEvents += 1; });

  // Panning notifies camera subscribers but MUST NOT notify ZoomControl percent subscribers
  camera.setViewportImmediate({ x: 200, y: 10, zoom: 1 });
  camera.setViewportImmediate({ x: 250, y: 20, zoom: 1.004 });
  assert.equal(anyEvents, 2);
  assert.equal(zoomPercentEvents, 0);
  assert.equal(camera.getZoomPercent(), 100);

  // Integer zoom change notifies ZoomControl once
  camera.setViewportImmediate({ x: 250, y: 20, zoom: 1.5 });
  assert.equal(zoomPercentEvents, 1);
  assert.equal(camera.getZoomPercent(), 150);

  // Structural cardBox deduplication prevents redundant notifications
  const prevEvents = anyEvents;
  camera.setCardBoxes([{ id: "n1", x: 10, y: 20, width: 320, height: 180 }]);
  camera.setCardBoxes([{ id: "n1", x: 10, y: 20, width: 320, height: 180 }]);
  assert.equal(anyEvents, prevEvents + 1);

  // Exact screenToWorld / worldToScreen / worldRectToScreen round-trips across 8%–800% zoom
  for (const zoom of [0.08, 0.25, 0.5, 1, 2.5, 8]) {
    const vp: CanvasViewport = { x: -345.5, y: 812.25, zoom };
    const screen = worldToScreen(vp, 420, -180);
    const back = screenToWorld(vp, screen.x, screen.y);
    assert.ok(Math.abs(back.x - 420) < 1e-9);
    assert.ok(Math.abs(back.y - -180) < 1e-9);
    const sRect = worldRectToScreen(vp, { x: 100, y: 200, width: 320, height: 180 });
    assert.ok(Math.abs(sRect.width - 320 * zoom) < 1e-9);
    assert.ok(Math.abs(sRect.height - 180 * zoom) < 1e-9);
  }

  unsubAll();
  unsubZoom();
  camera.dispose();
});

test("canvas-perspective produces genuine 3D projective foreshortening and bounded confirm/reject/settle feedback", () => {
  const w = 320;
  const h = 180;

  // Identity at rest
  const tlRest = projectCardPoint(0, 0, w, h, restMotion);
  const brRest = projectCardPoint(1, 1, w, h, restMotion);
  assert.ok(Math.abs(tlRest.x) < 1e-9 && Math.abs(tlRest.y) < 1e-9);
  assert.ok(Math.abs(brRest.x - w) < 1e-9 && Math.abs(brRest.y - h) < 1e-9);

  // Positive rotateY tilts left edge toward viewer (height expands) and right edge away (height foreshortens):
  // strictly projective trapezoid, NOT an affine shear!
  const tilt = pointerMotion({ x: 0, y: 0, width: w, height: h }, w, h / 2);
  assert.equal(tilt.rotateY, 7.5);
  assert.equal(tilt.z, 22);
  assert.equal(tilt.scale, 1.024);
  const tl = projectCardPoint(0, 0, w, h, tilt);
  const bl = projectCardPoint(0, 1, w, h, tilt);
  const tr = projectCardPoint(1, 0, w, h, tilt);
  const br = projectCardPoint(1, 1, w, h, tilt);
  const leftHeight = bl.y - tl.y;
  const rightHeight = br.y - tr.y;
  assert.ok(Math.abs(leftHeight - rightHeight) > 4, `expected genuine projective foreshortening, got left=${leftHeight}, right=${rightHeight}`);

  // Settling converges monotonically to restMotion
  let curr = tilt;
  for (let i = 0; i < 60; i += 1) {
    curr = stepSurfaceMotion(curr, restMotion, true);
  }
  assert.equal(isNearRestMotion(curr), true);

  // Terminal animations: settle (200ms), confirm (400ms), reject (800ms)
  const confirmMid = evaluateTerminalFeedback("confirm", tilt, 120);
  assert.equal(confirmMid.done, false);
  assert.ok(confirmMid.motion.y > tilt.y + 5, "confirm must press card downward");
  assert.ok(confirmMid.motion.scale < tilt.scale, "confirm must compress card scale");
  assert.equal(evaluateTerminalFeedback("confirm", tilt, 400).done, true);

  const rejectEarly = evaluateTerminalFeedback("reject", tilt, 178);
  const rejectMid = evaluateTerminalFeedback("reject", tilt, 398);
  assert.equal(rejectEarly.done, false);
  assert.ok(rejectEarly.motion.rotateZ < tilt.rotateZ, "reject first swings negative Z");
  assert.ok(rejectMid.motion.rotateZ > tilt.rotateZ, "reject then swings positive Z");
  assert.equal(evaluateTerminalFeedback("reject", tilt, 800).done, true);
  assert.equal(evaluateTerminalFeedback("settle", tilt, 200).done, true);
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

test("solveNodePanelLayout and solveSidePanelLayout preserve placement, clamping, and hide states", () => {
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

  const nearBottom = solveNodePanelLayout([400, 680, 320, 180, 1440, 900, false], {
    suspended: false,
    expanded: false,
    maxWidth: 680,
    sidePanelOpen: false,
  });
  assert.equal(nearBottom.hidden, false);
  assert.equal(nearBottom.translate, "0 -100%");
  assert.equal(nearBottom.top, 680 - 44);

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

  const sideRight = solveSidePanelLayout([300, 200, 300, 200, 1440, 900, false], { suspended: false });
  assert.equal(sideRight.hidden, false);
  assert.equal(sideRight.side, "right");
  assert.equal(sideRight.origin, "0% 0%");

  const sideLeft = solveSidePanelLayout([1080, 200, 300, 200, 1440, 900, false], { suspended: false });
  assert.equal(sideLeft.hidden, false);
  assert.equal(sideLeft.side, "left");
  assert.equal(sideLeft.origin, "100% 0%");
});

test("Single-Canvas architecture invariants: zero @xyflow/react and zero legacy DOM workarounds", () => {
  const pkgJson = readFileSync(resolve(here, "../package.json"), "utf8");
  assert.ok(!pkgJson.includes("@xyflow/react"), "@xyflow/react must be completely removed from packages/studio/package.json");

  // All 5 legacy DOM/ReactFlow files must be permanently deleted
  for (const legacy of ["ObjectNode.tsx", "CanvasEdges.tsx", "ArrivalLayer.tsx", "connectorGlyph.ts", "connectionMotion.ts"]) {
    assert.equal(existsSync(resolve(canvasDir, legacy)), false, `Legacy file ${legacy} must be deleted`);
  }

  // Zero @xyflow/react imports anywhere in canvas source directory
  for (const file of readdirSync(canvasDir)) {
    if (!file.endsWith(".ts") && !file.endsWith(".tsx")) continue;
    const content = readFileSync(resolve(canvasDir, file), "utf8");
    assert.ok(!content.includes("@xyflow/react"), `${file} must not import @xyflow/react`);
  }

  // Zero .react-flow__ or --canvas-counter-scale in canvas.css
  const css = readFileSync(resolve(canvasDir, "canvas.css"), "utf8");
  assert.ok(!css.includes(".react-flow__"), "canvas.css must not contain .react-flow__ selectors");
  assert.ok(!css.includes("--canvas-counter-scale"), "canvas.css must not contain --canvas-counter-scale workaround");

  // perf.ts must not keep any obsolete DOM/ReactFlow workarounds
  const perfSrc = readFileSync(resolve(canvasDir, "perf.ts"), "utf8");
  for (const obsolete of [
    "sameCardData",
    "createSnapGuidesStore",
    "createRevealedPreviewSet",
    "dotGridPanOffset",
    "CANVAS_VIRTUALIZATION_THRESHOLD",
    "ACTIVE_COUNTER_SCALE_SELECTOR",
  ]) {
    assert.ok(!perfSrc.includes(obsolete), `perf.ts must not contain obsolete DOM workaround: ${obsolete}`);
  }

  // NodePanel must read from single-owner CanvasCameraStore and position with GPU translate3d
  const panelSrc = readFileSync(resolve(canvasDir, "NodePanel.tsx"), "utf8");
  assert.ok(panelSrc.includes("useCanvasCamera("), "NodePanel must read from CanvasCameraStore");
  assert.ok(panelSrc.includes("translate3d("), "NodePanel must position via GPU translate3d");

  // Topbar must be a single unified 42px solid bar across Canvas, Timeline, and Comments (no floating variant split)
  const topbarSrc = readFileSync(resolve(here, "../src/browser/Topbar.tsx"), "utf8");
  const workspaceSrc = readFileSync(resolve(here, "../src/browser/ProjectWorkspace.tsx"), "utf8");
  const shellCss = readFileSync(resolve(here, "../src/browser/style.css"), "utf8");
  assert.equal(topbarSrc.includes("studio-topbar--floating"), false);
  assert.equal(workspaceSrc.includes('"floating"'), false);
  assert.equal(shellCss.includes(".studio-topbar--floating"), false);
});
