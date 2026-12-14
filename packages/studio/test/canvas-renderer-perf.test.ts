import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { CanvasImageCache, CachedCanvasBitmap } from "../src/browser/canvas/canvas-image-cache.js";
import { CanvasRenderer, traceAdaptiveCubicPolyline, type CanvasRenderFrame, type CanvasTheme } from "../src/browser/canvas/canvas-renderer.js";
import type { CanvasSceneCard } from "../src/browser/canvas/canvas-scene.js";

function evalCubic(t: number, x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number) {
  const mt = 1 - t;
  return {
    x: mt * mt * mt * x0 + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * x3,
    y: mt * mt * mt * y0 + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * y3,
  };
}

const mockTheme: CanvasTheme = {
  bg: "#0f0d0e",
  cardBg: "#181516",
  surface: "#181516",
  hover: "rgba(255,255,255,0.06)",
  borderFaint: "rgba(255,255,255,0.08)",
  borderStrong: "rgba(255,255,255,0.18)",
  text: "#f4eff1",
  textSecondary: "#b2aaad",
  muted: "#827b7e",
  accent: "#e83f5f",
  accentHigh: "#ff6b86",
  accentLow: "rgba(232,63,95,0.45)",
  accentSoft: "rgba(232,63,95,0.16)",
  accentGlow: "rgba(232,63,95,0.45)",
  dot: "rgba(255,255,255,0.22)",
  nodeFrameHover: "rgba(255,255,255,0.34)",
  nodeFrameSelected: "#f4eff1",
  danger: "#ef4444",
  fontSans: "sans-serif",
};

function makeCard(id: string, x: number, y: number, url: string): CanvasSceneCard {
  return {
    id,
    x,
    y,
    width: 280,
    height: 160,
    zIndex: 1,
    selected: false,
    singleSelected: false,
    renaming: false,
    title: `Scene Shot ${id} With Long Title`,
    iconKind: "image",
    headerBadge: "v2",
    visualState: "media",
    isVideo: false,
    isAudio: false,
    active: false,
    backgroundRunning: false,
    problem: false,
    preview: { posterUrl: url, durationSeconds: undefined },
    connectors: { source: false, target: false },
  } as unknown as CanvasSceneCard;
}

describe("CanvasRenderer standard graphics optimizations", () => {
  it("traceAdaptiveCubicPolyline stays sub-pixel identical (<0.5px midpoint deviation) across short, medium, and long curves", () => {
    const curves = [
      [0, 0, 30, 0, 30, 60, 60, 60],
      [10, 20, 160, 20, 140, 240, 310, 240],
      [0, 0, 320, 0, 520, 600, 900, 600],
    ] as const;

    for (const [x0, y0, x1, y1, x2, y2, x3, y3] of curves) {
      const pts: Array<{ x: number; y: number }> = [];
      const mockCtx = {
        beginPath: () => { pts.length = 0; },
        moveTo: (x: number, y: number) => { pts.push({ x, y }); },
        lineTo: (x: number, y: number) => { pts.push({ x, y }); },
      } as unknown as CanvasRenderingContext2D;

      traceAdaptiveCubicPolyline(mockCtx, x0, y0, x1, y1, x2, y2, x3, y3);
      assert.ok(pts.length >= 7 && pts.length <= 33, `expected 6..32 segments, got ${pts.length - 1}`);
      assert.deepEqual(pts[0], { x: x0, y: y0 });
      assert.deepEqual(pts.at(-1), { x: x3, y: y3 });

      const steps = pts.length - 1;
      for (let i = 0; i < steps; i += 1) {
        const midX = (pts[i]!.x + pts[i + 1]!.x) / 2;
        const midY = (pts[i]!.y + pts[i + 1]!.y) / 2;
        const exact = evalCubic((i + 0.5) / steps, x0, y0, x1, y1, x2, y2, x3, y3);
        const err = Math.hypot(midX - exact.x, midY - exact.y);
        assert.ok(err < 0.5, `chord midpoint deviation ${err.toFixed(3)}px exceeded 0.5px`);
      }
    }
  });

  it("renders static rounded media cards via CanvasPattern drawRRect (zero clip()) and caches canonical title measureText across zoom", () => {
    const fontsUsed: string[] = [];
    const patternTransforms: Array<{ source: unknown; matrix: unknown }> = [];
    let clipCalls = 0;
    let measureTextCalls = 0;
    let patternFillCalls = 0;
    let mediaDrawImageCalls = 0;
    let iconDrawImageCalls = 0;
    let arcCalls = 0;
    let fillTextCalls = 0;
    let currentFillStyle: unknown = "";

    const origSource = { tag: "orig" } as unknown as CanvasImageSource;
    const midSource = { tag: "mid" } as unknown as CanvasImageSource;
    const lowSource = { tag: "low" } as unknown as CanvasImageSource;
    const mediaSources = new Set<unknown>([origSource, midSource, lowSource]);

    const mockCtx = {
      save: () => {},
      restore: () => {},
      setTransform: () => {},
      translate: () => {},
      scale: () => {},
      beginPath: () => {},
      closePath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      arc: () => { arcCalls += 1; },
      roundRect: () => {},
      bezierCurveTo: () => {},
      clip: () => { clipCalls += 1; },
      fill: () => { if (typeof currentFillStyle === "object" && currentFillStyle !== null) patternFillCalls += 1; },
      stroke: () => {},
      fillRect: () => {},
      clearRect: () => {},
      strokeRect: () => {},
      drawImage: (source: unknown) => {
        if (mediaSources.has(source)) mediaDrawImageCalls += 1;
        else iconDrawImageCalls += 1;
      },
      fillText: () => { fillTextCalls += 1; },
      setLineDash: () => {},
      measureText: (text: string) => {
        measureTextCalls += 1;
        return { width: text.length * 7 };
      },
      createPattern: (source: unknown) => ({
        __source: source,
        setTransform: (matrix: unknown) => {
          patternTransforms.push({ source, matrix });
        },
      }),
      get fillStyle() { return currentFillStyle; },
      set fillStyle(v: unknown) { currentFillStyle = v; },
      get font() { return fontsUsed.at(-1) ?? ""; },
      set font(v: string) { fontsUsed.push(v); },
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "butt",
      lineJoin: "miter",
      globalAlpha: 1,
      textBaseline: "middle",
      textAlign: "left",
      imageSmoothingEnabled: true,
      imageSmoothingQuality: "low",
    } as unknown as CanvasRenderingContext2D;

    const opaqueBitmap: CachedCanvasBitmap = {
      source: origSource,
      width: 1280,
      height: 720,
      hasAlpha: false,
      midMip: { source: midSource, width: 320, height: 180 },
      mip: { source: lowSource, width: 128, height: 72 },
    };

    const images = {
      request: () => opaqueBitmap,
      hasError: () => false,
    } as unknown as CanvasImageCache;

    const cards = Array.from({ length: 12 }, (_, i) => makeCard(`c-${i}`, i * 320, 40, `https://local/p-${i}.jpg`));
    const scene = { cards, edges: [], bounds: { x: 0, y: 0, width: 4000, height: 400 } } as unknown as CanvasRenderFrame["scene"];
    const renderer = new CanvasRenderer("");
    const origDocument = (globalThis as { document?: unknown }).document;
    let offscreenIconStrokes = 0;
    const makeOffscreenCtx = () => ({
      save: () => {},
      restore: () => {},
      setTransform: () => {},
      translate: () => {},
      scale: () => {},
      beginPath: () => {},
      closePath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      arc: () => {},
      roundRect: () => {},
      fill: () => {},
      stroke: () => { offscreenIconStrokes += 1; },
      clearRect: () => {},
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "butt",
      lineJoin: "miter",
    });
    (globalThis as { document?: unknown }).document = {
      createElement: () => ({ width: 0, height: 0, getContext: () => makeOffscreenCtx() }),
    };

    try {
      const drawAtZoom = (zoom: number) => {
        renderer.draw(mockCtx, {} as HTMLCanvasElement, {
          scene,
          viewport: { x: 20, y: 80, zoom },
          viewWidth: 1920,
          viewHeight: 1080,
          dpr: 1.5,
          now: 1000,
          theme: mockTheme,
          images,
          labels: { mediaMissing: "", previewUnavailable: "", savingResult: "", generating: "", phaseLabel: p => p },
          hoveredHit: { kind: "pane" },
          activeMediaNodeIds: new Set(),
          activeStatusNodeIds: new Set(),
          snapGuides: [],
          freshStartedAt: new Map(),
          hand: false,
          connecting: false,
          adjusting: false,
        });
      };

      // Frame 0 at mid-far zoom (0.20x): titles are illegible (< 5px), so entire header row (including orphan icons) is skipped!
      drawAtZoom(0.20);
      assert.equal(arcCalls, 0, "mid-far zoom must not draw orphan header vector icons on main canvas");
      assert.equal(offscreenIconStrokes, 0, "mid-far zoom must not rasterize header icon sprites");
      assert.equal(iconDrawImageCalls, 0, "mid-far zoom must skip header icon sprites");
      assert.equal(fillTextCalls, 0, "mid-far zoom must skip illegible header titles");

      // Frame 1 at mid zoom (0.55x): 280 * 0.55 * 1.5 = 231px -> selects midMip (320px) + CanvasPattern drawRRect (0 clip!)
      patternTransforms.length = 0;
      patternFillCalls = 0;
      drawAtZoom(0.55);
      assert.equal(clipCalls, 0, "static rounded media cards must not invoke ctx.clip()");
      assert.equal(mediaDrawImageCalls, 0, "static rounded media cards must render via CanvasPattern fill");
      assert.equal(arcCalls, 0, "visible headers must blit cached sprites instead of stroking icon vectors on main canvas");
      assert.ok(iconDrawImageCalls >= 10, "visible headers must blit cached category icon sprites");
      assert.equal(offscreenIconStrokes, 3, "image icon sprite (3 strokes) should rasterize only once for all 12 cards");
      assert.ok(patternFillCalls >= 10, "expected CanvasPattern fill for every visible card");
      assert.ok(patternTransforms.every(t => t.source === midSource), "231px physical card must select 320px midMip");
      assert.ok(fontsUsed.every(f => f.includes("13px") || f.includes("11px")), "fonts must stay canonical 13px/11px");

      // Frame 2 at another zoom (0.62x): 0 measureText calls AND 0 new icon rasterizations!
      const measuresAfterFrame1 = measureTextCalls;
      const iconStrokesAfterFrame1 = offscreenIconStrokes;
      patternTransforms.length = 0;
      drawAtZoom(0.62);
      assert.equal(measureTextCalls, measuresAfterFrame1, "zooming must perform 0 measureText calls once cached");
      assert.equal(offscreenIconStrokes, iconStrokesAfterFrame1, "zooming must reuse cached category icon sprites without re-stroking vectors");
      assert.equal(clipCalls, 0);

      // Frame 3 at close zoom (1.2x): 280 * 1.2 * 1.5 = 504px > 360px -> selects full-res origSource!
      patternTransforms.length = 0;
      drawAtZoom(1.2);
      assert.ok(patternTransforms.length > 0 && patternTransforms.every(t => t.source === origSource), "504px physical card must select full-res source");
    } finally {
      if (origDocument === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = origDocument;
    }
  });

  it("eliminates double-rAF wheelFrameRef lag in CanvasStage.tsx", async () => {
    const stageSrc = await readFile(join(import.meta.dirname, "../src/browser/canvas/CanvasStage.tsx"), "utf8");
    assert.equal(stageSrc.includes("wheelFrameRef"), false);
    assert.equal(stageSrc.includes("pendingWheelViewportRef"), false);
  });
});
