import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  computeHorizontalScrollbarGeometry,
  computeScrollbarGeometry,
  readHorizontalMaxScrollLeft,
  readHorizontalScrollLeft,
  readVerticalMaxScrollTop,
  readVerticalScrollTop,
  registerTimelineCamera,
  subscribeScrollContainer,
  TimelineCamera,
  writeHorizontalScrollLeft,
  writeVerticalScrollTop,
} from "../src/browser/nle/timeline-camera.js";
import { TimelineCanvasRenderer, type TimelineCanvasTheme } from "../src/browser/nle/timeline-canvas-renderer.js";
import type { TimelineLayout } from "../src/browser/nle/timeline-layout.js";
import { labelWidth, timelineStartPadding } from "../src/browser/nle/timelineGeometry.js";

const mockTheme: TimelineCanvasTheme = {
  surface: "#1a1718",
  band: "#1a1718",
  border: "rgba(255,255,255,0.12)",
  borderFaint: "rgba(255,255,255,0.06)",
  muted: "#9c9498",
  text: "#f4eff1",
  pink: "#f24872",
  line: "#f4eff1",
  lineWash: "rgba(255,245,248,0.07)",
  frameWash: "rgba(255,245,248,0.09)",
  tick: "rgba(255,245,248,0.28)",
  tickMinor: "rgba(255,245,248,0.14)",
  mediaBg: "#141213",
  alphaChecker: "#262224",
  stampBg: "#110f10",
  dropFill: "rgba(255,255,255,0.15)",
  trackDropFill: "rgba(255,255,255,0.15)",
  clipSelection: "#f4eff1",
  trimFill: "#f4eff1",
  trimRing: "rgba(0,0,0,0)",
  trimShadow: "rgba(0,0,0,0.28)",
  chipInk: "#f4eff1",
  chipMediaBg: "rgba(14,12,13,0.68)",
  chipBarBg: "rgba(255,255,255,0.15)",
  audioWave: "#4fa6b5",
  roleClipBg: {
    picture: "#141213",
    audio: "#141213",
    component: "#141213",
    text: "#5b6d8a",
    subtitle: "#667896",
    sticker: "#6e5c8a",
    shape: "#7c6596",
    filter: "#5a7c6e",
    effect: "#658678",
  },
  fontFamily: "sans-serif",
};

describe("TimelineCamera virtual horizontal camera & regression invariants", () => {
  it("preserves exact anchor frame under cursor during continuous wheel zoom and clamps scrollLeft cleanly", () => {
    const cam = new TimelineCamera({
      zoom: 60,
      scrollLeft: 240,
      viewportWidth: 1200,
      viewportHeight: 300,
      lastClipEnd: 9000,
      fps: 30,
    });

    const scrollerLeft = 100;
    const cursorClientX = scrollerLeft + labelWidth + 520;
    const localX = cursorClientX - scrollerLeft - labelWidth;
    const frameUnderCursor = () => (cam.getScrollLeft() + localX - timelineStartPadding) / cam.getPixels();

    const frameBefore = frameUnderCursor();
    let allNotifies = 0;
    let zoomNotifies = 0;
    let userHorizNotifies = 0;
    cam.subscribe(() => { allNotifies += 1; });
    cam.subscribeZoom(() => { zoomNotifies += 1; });
    cam.subscribeUserHorizontalChange(() => { userHorizNotifies += 1; });

    // Zoom in smoothly across 10 wheel steps
    for (let i = 0; i < 10; i += 1) {
      assert.equal(cam.zoomByWheelDelta(-20, cursorClientX, scrollerLeft), true);
    }
    const frameAfterIn = frameUnderCursor();
    assert.ok(Math.abs(frameAfterIn - frameBefore) < 1e-4, `anchor frame drifted: ${frameBefore} -> ${frameAfterIn}`);
    assert.equal(zoomNotifies, 10);
    assert.equal(allNotifies, 10);
    assert.equal(userHorizNotifies, 10);

    // Horizontal pan fires subscribe + userHoriz, NOT subscribeZoom
    const zoomCountBeforePan = zoomNotifies;
    const appliedDx = cam.panBy(185, true);
    assert.ok(Math.abs(appliedDx - 185) < 1e-6);
    assert.equal(zoomNotifies, zoomCountBeforePan, "panning must not fire zoom listeners");

    // Programmatic scroll (e.g. playback follow) must NOT fire userHorizontalChange
    const userBeforeProg = userHorizNotifies;
    cam.setScrollLeft(cam.getScrollLeft() + 50, false);
    assert.equal(userHorizNotifies, userBeforeProg, "programmatic scrollLeft must not detach playback follow");

    // Clamping at boundaries
    cam.setScrollLeft(-999, true);
    assert.equal(cam.getScrollLeft(), 0);
    cam.setScrollLeft(Number.MAX_SAFE_INTEGER, true);
    assert.equal(cam.getScrollLeft(), cam.getMaxScrollLeft());

    // Fit resets scrollLeft to 0 and fits the full timeline
    cam.fit();
    assert.equal(cam.getScrollLeft(), 0);
    assert.ok(cam.getZoom() > 0 && cam.getZoom() >= cam.getSnapshot().minZoom);
  });

  it("bridges scroller registry helpers (readHorizontalScrollLeft / writeHorizontalScrollLeft) without touching DOM scrollLeft", () => {
    const cam = new TimelineCamera({
      zoom: 120,
      scrollLeft: 300,
      viewportWidth: 1000,
      viewportHeight: 280,
      lastClipEnd: 6000,
      fps: 30,
    });
    const fakeEl = { scrollLeft: 0, scrollWidth: 1000, clientWidth: 1124 } as unknown as HTMLElement;
    const unregister = registerTimelineCamera(fakeEl, cam);
    try {
      assert.equal(readHorizontalScrollLeft(fakeEl), 300);
      assert.equal(readHorizontalMaxScrollLeft(fakeEl), cam.getMaxScrollLeft());
      const dx = writeHorizontalScrollLeft(fakeEl, 450, true);
      assert.equal(dx, 150);
      assert.equal(cam.getScrollLeft(), 450);
      assert.equal(fakeEl.scrollLeft, 0, "virtual camera writes must never mutate DOM element.scrollLeft");
    } finally {
      unregister();
    }
    // After unregister, falls back to native DOM element properties
    assert.equal(readHorizontalScrollLeft(fakeEl), 0);
  });

  it("manages 2D vertical scrollTop, atomic panByXY, contentHeight clamping, and vertical registry bridges", () => {
    const cam = new TimelineCamera({
      zoom: 60,
      scrollLeft: 100,
      scrollTop: 50,
      viewportWidth: 1000,
      viewportHeight: 300,
      contentHeight: 900,
      lastClipEnd: 6000,
      fps: 30,
    });
    assert.equal(cam.getScrollTop(), 50);
    assert.equal(cam.getMaxScrollTop(), 600);

    let notifications = 0;
    let userHorizontalNotifications = 0;
    cam.subscribe(() => { notifications += 1; });
    cam.subscribeUserHorizontalChange(() => { userHorizontalNotifications += 1; });

    // Pure vertical pan notifies subscribers once and does NOT detach horizontal playhead follow
    assert.equal(cam.panByY(120, true), 120);
    assert.equal(cam.getScrollTop(), 170);
    assert.equal(notifications, 1);
    assert.equal(userHorizontalNotifications, 0);

    // Diagonal panByXY updates both axes in a SINGLE atomic notification
    notifications = 0;
    userHorizontalNotifications = 0;
    const delta = cam.panByXY(80, 130, true);
    assert.deepEqual(delta, { dx: 80, dy: 130 });
    assert.equal(cam.getScrollLeft(), 180);
    assert.equal(cam.getScrollTop(), 300);
    assert.equal(notifications, 1, "diagonal panByXY must fire exactly one notification");
    assert.equal(userHorizontalNotifications, 1);

    // Shrinking contentHeight automatically clamps scrollTop
    cam.configure({ contentHeight: 400 }); // maxScrollTop = 100
    assert.equal(cam.getMaxScrollTop(), 100);
    assert.equal(cam.getScrollTop(), 100);

    // Reset restores both scrollLeft and scrollTop
    cam.configure({ contentHeight: 900 });
    cam.reset({ zoom: 60, scrollLeft: 20, scrollTop: 220 });
    assert.equal(cam.getScrollLeft(), 20);
    assert.equal(cam.getScrollTop(), 220);

    // Registry bridge delegates vertical reads/writes/subscriptions without touching DOM scrollTop
    const fakeEl = { scrollLeft: 0, scrollTop: 0, scrollWidth: 1000, scrollHeight: 500, clientWidth: 1124, clientHeight: 300 } as unknown as HTMLElement;
    const unregister = registerTimelineCamera(fakeEl, cam);
    let subCalls = 0;
    const unsub = subscribeScrollContainer(fakeEl, () => { subCalls += 1; });
    try {
      assert.equal(readVerticalScrollTop(fakeEl), 220);
      assert.equal(readVerticalMaxScrollTop(fakeEl), 600);
      assert.equal(writeVerticalScrollTop(fakeEl, 310, true), 90);
      assert.equal(cam.getScrollTop(), 310);
      assert.equal(fakeEl.scrollTop, 0, "virtual camera writes must never mutate DOM element.scrollTop");
      assert.equal(subCalls, 1);
    } finally {
      unsub();
      unregister();
    }
    assert.equal(readVerticalScrollTop(fakeEl), 0);
    assert.equal(readVerticalMaxScrollTop(fakeEl), 200);
  });

  it("enforces zero native DOM scrollTop/scrollLeft mutation and zero native scroll listeners across timeline modules", async () => {
    const nleDir = join(import.meta.dirname, "../src/browser/nle");
    const [
      viewportSrc,
      canvasSrc,
      timelineSrc,
      assetDragSrc,
      itemGestureSrc,
      marqueeSrc,
      mediaSrc,
      reorderSrc,
      cssSrc,
    ] = await Promise.all([
      readFile(join(nleDir, "useTimelineViewport.ts"), "utf8"),
      readFile(join(nleDir, "TimelineCanvas.tsx"), "utf8"),
      readFile(join(nleDir, "Timeline.tsx"), "utf8"),
      readFile(join(nleDir, "useAssetDrag.ts"), "utf8"),
      readFile(join(nleDir, "useItemGesture.ts"), "utf8"),
      readFile(join(nleDir, "useMarqueeSelection.ts"), "utf8"),
      readFile(join(nleDir, "TimelineMedia.tsx"), "utf8"),
      readFile(join(nleDir, "useTrackReorder.ts"), "utf8"),
      readFile(join(nleDir, "nle.css"), "utf8"),
    ]);

    for (const [name, src] of [
      ["Timeline.tsx", timelineSrc],
      ["TimelineCanvas.tsx", canvasSrc],
      ["useItemGesture.ts", itemGestureSrc],
      ["useAssetDrag.ts", assetDragSrc],
      ["useMarqueeSelection.ts", marqueeSrc],
      ["useTimelineViewport.ts", viewportSrc],
      ["TimelineMedia.tsx", mediaSrc],
      ["useTrackReorder.ts", reorderSrc],
    ] as const) {
      assert.doesNotMatch(src, /\.scrollTop\b/, `${name} must not touch .scrollTop (single-owner TimelineCamera owns vertical scroll)`);
      assert.doesNotMatch(src, /\.addEventListener\s*\(\s*["']scroll["']/, `${name} must not attach native scroll listeners`);
    }

    assert.equal(viewportSrc.includes("flushSync"), false, "useTimelineViewport must not call flushSync");
    assert.equal(viewportSrc.includes("pendingWheel"), false, "wheel zoom must not incur double-rAF lag");
    assert.ok(viewportSrc.includes("camera.panByXY("), "useTimelineViewport must route 2D wheel panning through atomic camera.panByXY");
    assert.ok(canvasSrc.includes("camera.subscribe(scheduleDraw)"), "TimelineCanvas must subscribe directly to TimelineCamera");
    assert.ok(canvasSrc.includes("zoomChangedThisFrame"), "TimelineCanvas must detect per-frame zoom delta so zoom-to-pan syncs immediately at 0ms");
    assert.equal(timelineSrc.includes("data-frame-pixels"), false, "Timeline must not mutate dead data-frame-pixels attribute on zoom");
    assert.equal(assetDragSrc.includes("framePixels"), false, "useAssetDrag must read live pixels from TimelineCamera/layout, not removed dataset.framePixels");
    assert.ok(assetDragSrc.includes("readTimelineCamera(scroller)"), "useAssetDrag must read live pixels via TimelineCamera");
    assert.ok(timelineSrc.includes("<PendingPlacementOverlays"), "Timeline must track live camera for pending download placement overlays via isolated subscriber");
    assert.ok(itemGestureSrc.includes("if (submitted.length === 0) return;"), "useItemGesture must subscribe to TimelineCamera only while submitted pending ghosts exist");
    assert.equal(timelineSrc.includes("timelineOrigin + naturalWidth"), false, "Timeline tracks container must stay width: 100% (no DOM width reflow on zoom)");
    assert.ok(timelineSrc.includes("<TimelineHorizontalScrollbar"), "Timeline must mount virtual horizontal scrollbar");
    assert.ok(timelineSrc.includes("<TimelineVerticalScrollbar"), "Timeline must mount virtual vertical scrollbar");
    assert.ok(timelineSrc.includes("<TimelineZoomControls"), "Timeline must mount isolated toolbar zoom controls");
    assert.ok(cssSrc.includes(".nle-timeline-scroll { position: relative; flex: 1; min-height: 0; overflow: clip;"), "Timeline scroller must use overflow: clip to completely prohibit native browser scroll/focus-scroll");
    assert.ok(cssSrc.includes(".nle-tracks { position: relative; width: 100%; height: 100%; overflow: clip; }"), "Timeline tracks container must use overflow: clip so browser focus-scroll can never shift .nle-tracks.scrollTop");
    assert.doesNotMatch(cssSrc, /\.nle-timeline-scroll\s*\{[^}]*overflow-y:\s*auto/, "Timeline scroller must not enable native vertical scroll");
    assert.ok(
      cssSrc.includes('.nle-h-scrollbar[data-hidden="true"], .nle-v-scrollbar[data-hidden="true"] { visibility: hidden; pointer-events: none; }'),
      "Horizontal & vertical scrollbars must use visibility: hidden (never display: none) so track measurements never deadlock at 0",
    );
  });

  it("computes unified 1D scrollbar visibility and thumb geometry for both horizontal and vertical axes", () => {
    const cam = new TimelineCamera({
      zoom: 60,
      scrollLeft: 0,
      scrollTop: 0,
      viewportWidth: 1000,
      viewportHeight: 300,
      contentHeight: 900,
      lastClipEnd: 9000,
      fps: 30,
    });

    // Horizontal: even before first paint (measuredTrackWidth === 0), scrollbar reports visible
    const initial = computeHorizontalScrollbarGeometry(cam.getSnapshot(), 0);
    assert.equal(initial.visible, true);
    assert.ok(initial.thumbW >= 28 && initial.thumbW < 1000, `unexpected thumbW=${initial.thumbW}`);
    assert.equal(initial.thumbX, 2);

    const halfScroll = cam.getMaxScrollLeft() / 2;
    cam.setScrollLeft(halfScroll, true);
    const mid = computeHorizontalScrollbarGeometry(cam.getSnapshot(), 990);
    assert.equal(mid.visible, true);
    assert.ok(Math.abs(mid.thumbX - (2 + mid.maxTrackTravel / 2)) < 0.5);

    cam.setScrollLeft(cam.getMaxScrollLeft(), true);
    const end = computeHorizontalScrollbarGeometry(cam.getSnapshot(), 990);
    assert.equal(end.visible, true);
    assert.ok(Math.abs(end.thumbX - (2 + end.maxTrackTravel)) < 0.5);

    // Vertical: shared 1D computeScrollbarGeometry
    const vInitial = computeScrollbarGeometry(0, 900, 300, 0);
    assert.equal(vInitial.visible, true);
    assert.ok(vInitial.thumbSize >= 28 && vInitial.thumbSize < 300);
    assert.equal(vInitial.thumbOffset, 2);

    const vEnd = computeScrollbarGeometry(600, 900, 300, 260);
    assert.equal(vEnd.visible, true);
    assert.ok(Math.abs(vEnd.thumbOffset - (2 + vEnd.maxTrackTravel)) < 0.5);

    const vHidden = computeScrollbarGeometry(0, 300, 300, 260);
    assert.equal(vHidden.visible, false);

    // Horizontal hidden when fitted
    const shortCam = new TimelineCamera({
      zoom: 2,
      scrollLeft: 0,
      viewportWidth: 1000,
      viewportHeight: 300,
      lastClipEnd: 300,
      fps: 30,
    });
    const hidden = computeHorizontalScrollbarGeometry(shortCam.getSnapshot(), 990);
    assert.equal(hidden.visible, false);
  });

  it("memoizes coalesced renderSegments runs and skips ctx.clip() on solid clips", () => {
    const renderer = new TimelineCanvasRenderer();
    let fillRectCalls = 0;
    let clipCalls = 0;
    const mockCtx = {
      save: () => {},
      restore: () => {},
      scale: () => {},
      translate: () => {},
      beginPath: () => {},
      closePath: () => {},
      rect: () => {},
      clip: () => { clipCalls += 1; },
      moveTo: () => {},
      lineTo: () => {},
      roundRect: () => {},
      fill: () => {},
      stroke: () => {},
      fillRect: () => { fillRectCalls += 1; },
      strokeRect: () => {},
      fillText: () => {},
      measureText: () => ({ width: 20 }),
      drawImage: () => {},
      createPattern: () => ({}),
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "butt",
      lineJoin: "miter",
      globalAlpha: 1,
      font: "",
      textAlign: "left",
      textBaseline: "top",
      imageSmoothingQuality: "high",
      shadowColor: "transparent",
      shadowBlur: 0,
      shadowOffsetY: 0,
    } as unknown as CanvasRenderingContext2D;

    const layout: TimelineLayout = {
      viewport: { left: 0, top: 0, width: 1000, height: 240 },
      pixels: 2,
      fps: 30,
      contentWidth: 2000,
      totalWidth: 2132,
      trackPadding: 40,
      totalContentHeight: 240,
      tracks: [],
      trackById: new Map(),
      clipById: new Map(),
      transitionById: new Map(),
      clipTransitions: new Map(),
      pendingClips: [],
      tool: "select",
      ruler: {
        height: 24,
        scaleLeft: 132,
        scaleRight: 2132,
        scaleBottom: 24,
        frameStep: 30,
        ticks: [],
        frameHighlight: { visible: false, left: 0, width: 0 },
      },
      playhead: {
        frame: 0,
        contentX: 132,
        viewportX: 132,
        visible: true,
        adsorbed: false,
        handleViewportRect: undefined,
      },
    };

    const renderSegments = {
      composition: "main",
      projectRevision: "r1",
      revision: 1,
      totalFrames: 180,
      segments: [
        { index: 0, startFrame: 0, endFrameExclusive: 60, signature: "s0", kind: "heavy" as const, status: "clean" as const },
        { index: 1, startFrame: 60, endFrameExclusive: 120, signature: "s1", kind: "heavy" as const, status: "clean" as const },
        { index: 2, startFrame: 120, endFrameExclusive: 180, signature: "s2", kind: "heavy" as const, status: "dirty" as const },
      ],
    };

    const input = {
      layout,
      previewSources: {},
      previewTrims: new Map(),
      generation: 1,
      editRate: { numerator: 30, denominator: 1 },
      hoveredHit: undefined,
      marqueeBox: undefined,
      insertionTop: undefined,
      guideFrame: undefined,
      emptyHint: "",
      fileDropHint: undefined,
      renderSegments,
      reducedMotion: true,
      nowMs: 1000,
    };

    renderer.render(mockCtx, 1000, 240, 2, mockTheme, input);
    const firstFrameFills = fillRectCalls;
    assert.ok(clipCalls <= 3, `expected minimal structural clips only, got ${clipCalls}`);
    fillRectCalls = 0;
    renderer.render(mockCtx, 1000, 240, 2, mockTheme, input);
    assert.equal(fillRectCalls, firstFrameFills, "memoized renderSegments must draw identical coalesced runs");
  });

  it("pauses/unmounts active Canvas media overlays when switching away from Canvas pane", async () => {
    const boardSrc = await readFile(join(import.meta.dirname, "../src/browser/canvas/board.tsx"), "utf8");
    const stageSrc = await readFile(join(import.meta.dirname, "../src/browser/canvas/CanvasStage.tsx"), "utf8");

    assert.ok(boardSrc.includes("active={active}"), "CanvasBoard must pass active prop to CanvasStage");
    assert.ok(stageSrc.includes("if (!active || adjusting || connecting || pick)"), "CanvasStage must unmount active media overlays when inactive");
  });
});
