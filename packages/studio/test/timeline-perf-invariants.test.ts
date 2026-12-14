import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  computeHorizontalScrollbarGeometry,
  readHorizontalMaxScrollLeft,
  readHorizontalScrollLeft,
  registerTimelineCamera,
  TimelineCamera,
  writeHorizontalScrollLeft,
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

  it("enforces zero DOM scrollWidth/scrollLeft mutation on zoom and zero flushSync on scroll", async () => {
    const viewportSrc = await readFile(join(import.meta.dirname, "../src/browser/nle/useTimelineViewport.ts"), "utf8");
    const canvasSrc = await readFile(join(import.meta.dirname, "../src/browser/nle/TimelineCanvas.tsx"), "utf8");
    const timelineSrc = await readFile(join(import.meta.dirname, "../src/browser/nle/Timeline.tsx"), "utf8");
    const assetDragSrc = await readFile(join(import.meta.dirname, "../src/browser/nle/useAssetDrag.ts"), "utf8");
    const itemGestureSrc = await readFile(join(import.meta.dirname, "../src/browser/nle/useItemGesture.ts"), "utf8");
    const cssSrc = await readFile(join(import.meta.dirname, "../src/browser/nle/nle.css"), "utf8");

    assert.equal(viewportSrc.includes("flushSync"), false, "useTimelineViewport must not call flushSync");
    assert.equal(viewportSrc.includes("pendingWheel"), false, "wheel zoom must not incur double-rAF lag");
    assert.ok(viewportSrc.includes("TimelineCamera"), "useTimelineViewport must delegate horizontal zoom/pan to TimelineCamera");
    assert.ok(canvasSrc.includes("camera.subscribe(scheduleDraw)"), "TimelineCanvas must subscribe directly to TimelineCamera");
    assert.ok(canvasSrc.includes("zoomChangedThisFrame"), "TimelineCanvas must detect per-frame zoom delta so zoom-to-pan syncs immediately at 0ms");
    assert.equal(timelineSrc.includes("data-frame-pixels"), false, "Timeline must not mutate dead data-frame-pixels attribute on zoom");
    assert.equal(assetDragSrc.includes("framePixels"), false, "useAssetDrag must read live pixels from TimelineCamera/layout, not removed dataset.framePixels");
    assert.ok(assetDragSrc.includes("readTimelineCamera(scroller)"), "useAssetDrag must read live pixels via TimelineCamera");
    assert.ok(timelineSrc.includes("<PendingPlacementOverlays"), "Timeline must track live camera/scroll for pending download placement overlays via isolated subscriber");
    assert.ok(itemGestureSrc.includes("if (submitted.length === 0) return;"), "useItemGesture must subscribe to TimelineCamera only while submitted pending ghosts exist");
    assert.equal(timelineSrc.includes("timelineOrigin + naturalWidth"), false, "Timeline tracks container must stay width: 100% (no DOM width reflow on zoom)");
    assert.ok(timelineSrc.includes("<TimelineHorizontalScrollbar"), "Timeline must mount virtual horizontal scrollbar");
    assert.ok(timelineSrc.includes("<TimelineZoomControls"), "Timeline must mount isolated toolbar zoom controls");
    assert.ok(cssSrc.includes("overflow-x: hidden; overflow-y: auto;"), "Timeline scroller must use native vertical scroll + virtual horizontal camera");
    assert.equal(
      cssSrc.includes('.nle-h-scrollbar[data-hidden="true"] { display: none; }'),
      false,
      "Horizontal scrollbar must use visibility: hidden (never display: none) so clientWidth / ResizeObserver never deadlock at 0",
    );
    assert.ok(
      cssSrc.includes('.nle-h-scrollbar[data-hidden="true"] { visibility: hidden; pointer-events: none; }'),
      "Horizontal scrollbar hidden state must preserve layout geometry",
    );
  });

  it("computes horizontal scrollbar visibility and thumb geometry without deadlocking when measured width is 0", () => {
    const cam = new TimelineCamera({
      zoom: 60,
      scrollLeft: 0,
      viewportWidth: 1000,
      viewportHeight: 300,
      lastClipEnd: 9000,
      fps: 30,
    });

    // Even before first layout paint (measuredTrackWidth === 0), scrollbar must report visible when maxScrollLeft > 0
    const initial = computeHorizontalScrollbarGeometry(cam.getSnapshot(), 0);
    assert.equal(initial.visible, true);
    assert.ok(initial.thumbW >= 28 && initial.thumbW < 1000, `unexpected thumbW=${initial.thumbW}`);
    assert.equal(initial.thumbX, 2);

    // At half scroll with measured track width 990
    const halfScroll = cam.getMaxScrollLeft() / 2;
    cam.setScrollLeft(halfScroll, true);
    const mid = computeHorizontalScrollbarGeometry(cam.getSnapshot(), 990);
    assert.equal(mid.visible, true);
    assert.ok(Math.abs(mid.thumbX - (2 + mid.maxTrackTravel / 2)) < 0.5);

    // At max scroll, thumb sits flush at right end
    cam.setScrollLeft(cam.getMaxScrollLeft(), true);
    const end = computeHorizontalScrollbarGeometry(cam.getSnapshot(), 990);
    assert.equal(end.visible, true);
    assert.ok(Math.abs(end.thumbX - (2 + end.maxTrackTravel)) < 0.5);

    // When fitted so timeline fits viewport (maxScrollLeft <= 0.5), scrollbar hides cleanly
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
