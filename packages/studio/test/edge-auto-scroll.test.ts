import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  advanceEdgeScrollAxis,
  computeEdgeScrollTargetVelocity,
  startEdgeAutoScroll,
} from "../src/browser/nle/edge-auto-scroll.js";

const verticalDefaults = { minSpeed: 90, maxSpeed: 720 } as const;

describe("computeEdgeScrollTargetVelocity", () => {
  it("returns 0 inside the safe center zone", () => {
    const v = computeEdgeScrollTargetVelocity(200, 0, 400, { insetStart: 32, zonePx: 48 }, verticalDefaults);
    assert.equal(v, 0);
  });

  it("ramps monotonically with quadratic ease from edge band entry to boundary and caps overshoot", () => {
    const axis = { insetStart: 32, zonePx: 48 };
    const atEntry = computeEdgeScrollTargetVelocity(400 - 48 + 1, 0, 400, axis, verticalDefaults);
    const midBand = computeEdgeScrollTargetVelocity(400 - 24, 0, 400, axis, verticalDefaults);
    const atEdge = computeEdgeScrollTargetVelocity(400, 0, 400, axis, verticalDefaults);
    const pastEdge = computeEdgeScrollTargetVelocity(430, 0, 400, axis, verticalDefaults);
    const farPast = computeEdgeScrollTargetVelocity(900, 0, 400, axis, verticalDefaults);

    assert.ok(atEntry > 90 && atEntry < 110, `expected gentle entry near minSpeed, got ${atEntry}`);
    assert.ok(midBand > atEntry && midBand < atEdge, `expected monotonic ramp: ${atEntry} < ${midBand} < ${atEdge}`);
    assert.equal(atEdge, 720);
    assert.ok(pastEdge > atEdge, `expected smooth overshoot acceleration: ${pastEdge} > ${atEdge}`);
    assert.equal(farPast, 90 + (720 - 90) * 1.6);
  });

  it("clamps zone width on small viewports so leading and trailing bands never overlap", () => {
    // Usable span = 100px -> clamped zone = 22px (not 48px), center [22, 78] stays quiet.
    assert.equal(computeEdgeScrollTargetVelocity(50, 0, 100, { zonePx: 48 }, verticalDefaults), 0);
    assert.equal(computeEdgeScrollTargetVelocity(30, 0, 100, { zonePx: 48 }, verticalDefaults), 0);
    assert.ok(computeEdgeScrollTargetVelocity(10, 0, 100, { zonePx: 48 }, verticalDefaults) < 0);
    assert.ok(computeEdgeScrollTargetVelocity(90, 0, 100, { zonePx: 48 }, verticalDefaults) > 0);
  });
});

describe("advanceEdgeScrollAxis", () => {
  it("accelerates smoothly and brakes to rest when target returns to zero", () => {
    let v = 0;
    for (let i = 0; i < 10; i++) {
      const next = advanceEdgeScrollAxis(v, 0, 600, 1 / 60, true);
      assert.ok(next.velocity > v, "velocity should increase toward target");
      v = next.velocity;
    }
    assert.ok(v > 450 && v < 600, `expected damped velocity near target, got ${v}`);

    let stepsToStop = 0;
    while (v !== 0 && stepsToStop < 60) {
      const next = advanceEdgeScrollAxis(v, 0, 0, 1 / 60, false);
      v = next.velocity;
      stepsToStop++;
    }
    assert.equal(v, 0);
    assert.ok(stepsToStop > 1 && stepsToStop < 30, `expected smooth quick braking, took ${stepsToStop} frames`);
  });
});

describe("startEdgeAutoScroll", () => {
  function createMockViewport(opts: {
    scrollHeight: number;
    clientHeight: number;
    scrollWidth?: number;
    clientWidth?: number;
    integerScroll?: boolean;
  }) {
    let _scrollTop = 0;
    let _scrollLeft = 0;
    const maxTop = Math.max(0, opts.scrollHeight - opts.clientHeight);
    const scrollWidth = opts.scrollWidth ?? 1000;
    const clientWidth = opts.clientWidth ?? 1000;
    const maxLeft = Math.max(0, scrollWidth - clientWidth);
    const quantize = (value: number) => (opts.integerScroll ? Math.trunc(value) : value);
    return {
      clientLeft: 0,
      clientTop: 0,
      clientWidth,
      clientHeight: opts.clientHeight,
      scrollWidth,
      scrollHeight: opts.scrollHeight,
      get scrollTop() {
        return _scrollTop;
      },
      set scrollTop(value: number) {
        _scrollTop = Math.max(0, Math.min(maxTop, quantize(value)));
      },
      get scrollLeft() {
        return _scrollLeft;
      },
      set scrollLeft(value: number) {
        _scrollLeft = Math.max(0, Math.min(maxLeft, quantize(value)));
      },
      getBoundingClientRect: () => ({
        left: 0,
        top: 100,
        right: clientWidth,
        bottom: 100 + opts.clientHeight,
        width: clientWidth,
        height: opts.clientHeight,
      }),
    } as unknown as HTMLElement;
  }

  function withManualRaf(fn: (tick: (dtMs: number) => void) => void) {
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCancel = globalThis.cancelAnimationFrame;
    let nextId = 1;
    let now = 1000;
    const pending = new Map<number, FrameRequestCallback>();
    globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
      const id = nextId++;
      pending.set(id, cb);
      return id;
    };
    globalThis.cancelAnimationFrame = (id: number) => {
      pending.delete(id);
    };
    try {
      fn((dtMs: number) => {
        now += dtMs;
        const batch = [...pending.entries()];
        pending.clear();
        for (const [, cb] of batch) cb(now);
      });
    } finally {
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCancel;
    }
  }

  it("accumulates sub-pixel deltas so integer-rounding 1x DPR viewports never stall at slow speeds", () => {
    withManualRaf(tick => {
      const viewport = createMockViewport({ scrollHeight: 2000, clientHeight: 300, integerScroll: true });
      let pointerY = 100 + 300 - 44; // Just inside bottom 48px zone (~95 px/s -> < 0.8 px/frame at 120Hz)
      let onScrollCount = 0;
      const stop = startEdgeAutoScroll({
        viewport: () => viewport,
        pointer: () => ({ x: 200, y: pointerY }),
        horizontal: false,
        vertical: { insetStart: 32 },
        onScroll: () => {
          onScrollCount++;
        },
      });
      for (let i = 0; i < 60; i++) tick(1000 / 120); // 0.5s at 120Hz
      stop();
      assert.ok(viewport.scrollTop >= 35, `expected smooth non-stalling scroll on 1x DPR, got ${viewport.scrollTop}px`);
      assert.ok(onScrollCount >= 30, `expected frequent steady scroll steps, got ${onScrollCount}`);
    });
  });

  it("produces frame-rate independent scroll distance at 60Hz vs 120Hz", () => {
    const runAtFps = (hz: number) => {
      let traveled = 0;
      withManualRaf(tick => {
        const viewport = createMockViewport({ scrollHeight: 4000, clientHeight: 300, integerScroll: true });
        const stop = startEdgeAutoScroll({
          viewport: () => viewport,
          pointer: () => ({ x: 200, y: 100 + 300 }), // Bottom boundary
          horizontal: false,
          vertical: { insetStart: 32 },
        });
        const frames = Math.round(hz * 0.5);
        for (let i = 0; i < frames; i++) tick(1000 / hz);
        stop();
        traveled = viewport.scrollTop;
      });
      return traveled;
    };
    const dist60 = runAtFps(60);
    const dist120 = runAtFps(120);
    const ratio = dist120 / dist60;
    assert.ok(ratio > 0.92 && ratio < 1.08, `expected 60Hz (${dist60}px) and 120Hz (${dist120}px) to match within 8%`);
  });

  it("stops firing onScroll once a scroll wall is reached and respects requireInsideBounds", () => {
    withManualRaf(tick => {
      const viewport = createMockViewport({ scrollHeight: 350, clientHeight: 300, integerScroll: true });
      let pointer = { x: 200, y: 40 }; // Above viewport (e.g. Media Bin)
      let onScrollCount = 0;
      const stop = startEdgeAutoScroll({
        viewport: () => viewport,
        pointer: () => pointer,
        horizontal: false,
        vertical: { insetStart: 32 },
        requireInsideBounds: true,
        onScroll: () => {
          onScrollCount++;
        },
      });
      for (let i = 0; i < 10; i++) tick(16.67);
      assert.equal(viewport.scrollTop, 0);
      assert.equal(onScrollCount, 0, "dragging outside viewport must not scroll when requireInsideBounds is true");

      // Move to bottom edge and hit the 50px scroll wall.
      pointer = { x: 200, y: 100 + 300 };
      for (let i = 0; i < 30; i++) tick(16.67);
      assert.equal(viewport.scrollTop, 50);
      const countAtWall = onScrollCount;

      // Hold pointer at bottom edge for 30 more frames: zero extra onScroll calls.
      for (let i = 0; i < 30; i++) tick(16.67);
      assert.equal(onScrollCount, countAtWall, "must not fire onScroll after hitting scroll wall");
      stop();
    });
  });
});
