import assert from "node:assert/strict";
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
import { labelWidth, timelineStartPadding } from "../src/browser/nle/timelineGeometry.js";

describe("TimelineCamera 2D viewport & scrollbar geometry", () => {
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
});
