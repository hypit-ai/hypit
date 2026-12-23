/**
 * Single-owner Canvas 2D painter for the Hypit Canvas workspace.
 * - Renders 1:1 physical-pixel dyadic dot lattice + Hypit arrival ripple.
 * - Renders viewport-culled Skia-friendly Bézier edges + 7-layer active transmission pulses.
 * - Renders viewport-culled cards (headers with protocol icons, 128px mipmap images, real cached
 *   @hypit/media waveforms on static audio cards, free header-probed video duration pills,
 *   theme-safe generating/problem overlays, `--error` missing indicators with overview visibility,
 *   trace & pick outer rings, constant-screen-px selection chrome, resize arc, magnetic connectors,
 *   and 6×6 projective 3D triangle mesh for connection target tilt).
 */
import {
  computeBezierGeometry,
  dotGridStep,
  isNearRestMotion,
  PERSPECTIVE_DISTANCE_PX,
  projectCardPoint,
  worldRectToScreen,
  worldToScreen,
  type ActiveCardPerspective,
  type CanvasHitTarget,
  type CanvasSceneCard,
  type CanvasSceneEdge,
  type CanvasSceneSnapshot,
  type CanvasViewport,
  type CardIconKind,
  type ConnectorSide,
  type SnapGuide,
  type SurfaceMotion,
  type WorldRect,
  type XYPosition,
} from "@hypit/canvas/board";
import { measureCapBaselineOffset } from "../shared/canvas-text.js";
import { createTransparencyPattern, prefersReducedMotion } from "../shared/preview-theme.js";
import { readCachedPreviewBlocks } from "../shared/source-preview.js";
import { fullClipWaveformSelection, rasterizeWaveform, selectWaveformTier } from "../shared/waveform.js";
import type { CanvasImageCache } from "./canvas-image-cache.js";
import type { CanvasTheme } from "./canvas-theme.js";

export type LiveConnectionOverlay = {
  readonly sourceX: number;
  readonly sourceY: number;
  readonly targetX: number;
  readonly targetY: number;
};

export type ConnectorGlyphState = {
  readonly nodeId: string;
  readonly side: ConnectorSide;
  readonly dx: number;
  readonly dy: number;
  readonly hovered: boolean;
};

export type ArrivalPulse = {
  readonly originWorld: XYPosition;
  readonly startedAt: number;
  readonly scale: number;
};

export type CanvasRenderLabels = {
  readonly mediaMissing: string;
  readonly previewUnavailable: string;
  readonly savingResult: string;
  readonly generating: string;
  readonly phaseLabel: (phase: string) => string;
};

export type CanvasRenderFrame = {
  readonly scene: CanvasSceneSnapshot;
  readonly viewport: CanvasViewport;
  readonly viewWidth: number;
  readonly viewHeight: number;
  readonly dpr: number;
  readonly now: number;
  readonly theme: CanvasTheme;
  readonly images: CanvasImageCache;
  readonly labels: CanvasRenderLabels;
  readonly hoveredHit: CanvasHitTarget;
  readonly activeMediaNodeIds: ReadonlySet<string>;
  readonly activeStatusNodeIds?: ReadonlySet<string> | undefined;
  readonly toolbarReservedWidth?: number | undefined;
  readonly connectorGlyph?: ConnectorGlyphState | undefined;
  readonly liveConnection?: LiveConnectionOverlay | undefined;
  readonly pendingConnection?: LiveConnectionOverlay | undefined;
  readonly marqueeScreen?: WorldRect | undefined;
  readonly snapGuides: readonly SnapGuide[];
  readonly perspective?: ActiveCardPerspective | undefined;
  readonly arrival?: ArrivalPulse | undefined;
  readonly freshStartedAt: ReadonlyMap<string, number>;
  readonly hand: boolean;
  readonly connecting: boolean;
  readonly adjusting: boolean;
};

const canvasCheckerTokens = {
  baseVar: "--canvas-media-bg",
  contrastVar: "--canvas-alpha-checker",
  fallbackBase: "#111111",
  fallbackContrast: "#202020",
} as const;

const AUDIO_WAVE_BAR_COUNT = 36;

const emptyAudioBars = [
  0.22, 0.34, 0.26, 0.44, 0.32, 0.52, 0.38, 0.26, 0.46, 0.56,
  0.36, 0.24, 0.42, 0.30, 0.48, 0.34, 0.24, 0.38, 0.28, 0.22,
] as const;

const generatingAudioBars = [
  0.35, 0.62, 0.45, 0.82, 0.55, 0.90, 0.48, 0.72, 0.40, 0.85, 0.58, 0.42,
] as const;

const pulseLayerSpecs = [
  { width: 2.4, opacity: 0.10, len: 56, from: 56, to: -98 },
  { width: 2.2, opacity: 0.14, len: 48, from: 48, to: -106 },
  { width: 2.05, opacity: 0.22, len: 38, from: 38, to: -116 },
  { width: 1.95, opacity: 0.34, len: 28, from: 28, to: -126 },
  { width: 1.9, opacity: 0.50, len: 18, from: 18, to: -136 },
  { width: 1.85, opacity: 0.70, len: 10, from: 10, to: -144 },
  { width: 1.8, opacity: 0.94, len: 4, from: 4, to: -150 },
] as const;

const MASK_W = 716;
const MASK_H = 707;
let cachedArrivalMask: Uint8ClampedArray | null | undefined;
let cachedArrivalSource = "";

function arrivalSymbolMask(svgMarkup: string): Uint8ClampedArray | null {
  if (cachedArrivalMask !== undefined && cachedArrivalSource === svgMarkup) return cachedArrivalMask;
  if (typeof document === "undefined" || !svgMarkup) return cachedArrivalMask = null;
  cachedArrivalSource = svgMarkup;
  const path = /\sd="([^"]+)"/.exec(svgMarkup)?.[1];
  const view = /viewBox="([^"]+)"/.exec(svgMarkup)?.[1]?.split(/\s+/).map(Number);
  const canvas = document.createElement("canvas");
  canvas.width = MASK_W;
  canvas.height = MASK_H;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!path || !view || view.length !== 4 || !context) return cachedArrivalMask = null;
  const [left = 0, top = 0, width = 0, height = 0] = view;
  const scale = Math.min(561 / width, 550 / height);
  context.filter = "blur(40px)";
  context.fillStyle = context.strokeStyle = "white";
  context.lineJoin = "round";
  context.lineWidth = 24;
  context.setTransform(scale, 0, 0, scale, MASK_W / 2 - (left + width / 2) * scale, MASK_H / 2 - (top + height / 2) * scale);
  for (const contour of path.split(/(?=M)/)) {
    const shape = new Path2D(contour);
    context.fill(shape);
    context.stroke(shape);
  }
  return cachedArrivalMask = context.getImageData(0, 0, MASK_W, MASK_H).data;
}

const easeOutCubic = (t: number) => 1 - (1 - t) ** 3;
const pseudoRandom = (x: number, y: number) => Math.abs((43758.5453 * Math.sin(x * 12.9898 + y * 78.233)) % 1);

function formatCompactDuration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return "";
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

function roundedRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, rad);
}

function drawTexturedTriangle(
  ctx: CanvasRenderingContext2D,
  source: HTMLCanvasElement,
  u0: number, v0: number,
  u1: number, v1: number,
  u2: number, v2: number,
  x0: number, y0: number,
  x1: number, y1: number,
  x2: number, y2: number,
): void {
  const det = (u1 - u0) * (v2 - v0) - (u2 - u0) * (v1 - v0);
  if (Math.abs(det) < 1e-8) return;

  const cx = (x0 + x1 + x2) / 3;
  const cy = (y0 + y1 + y2) / 3;
  const expand = (px: number, py: number): readonly [number, number] => {
    const dx = px - cx;
    const dy = py - cy;
    const len = Math.hypot(dx, dy);
    if (len < 1e-4) return [px, py];
    return [px + (dx / len) * 0.45, py + (dy / len) * 0.45];
  };
  const [ex0, ey0] = expand(x0, y0);
  const [ex1, ey1] = expand(x1, y1);
  const [ex2, ey2] = expand(x2, y2);

  const invDet = 1 / det;
  const du1 = u1 - u0;
  const dv1 = v1 - v0;
  const du2 = u2 - u0;
  const dv2 = v2 - v0;
  const dx1 = x1 - x0;
  const dy1 = y1 - y0;
  const dx2 = x2 - x0;
  const dy2 = y2 - y0;

  const a = (dx1 * dv2 - dx2 * dv1) * invDet;
  const c = (dx2 * du1 - dx1 * du2) * invDet;
  const b = (dy1 * dv2 - dy2 * dv1) * invDet;
  const d = (dy2 * du1 - dy1 * du2) * invDet;
  const e = x0 - a * u0 - c * v0;
  const f = y0 - b * u0 - d * v0;

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(ex0, ey0);
  ctx.lineTo(ex1, ey1);
  ctx.lineTo(ex2, ey2);
  ctx.closePath();
  ctx.clip();
  ctx.transform(a, b, c, d, e, f);
  ctx.drawImage(source, 0, 0);
  ctx.restore();
}

function drawPerspectiveMesh(
  ctx: CanvasRenderingContext2D,
  source: HTMLCanvasElement,
  destRect: WorldRect,
  motion: SurfaceMotion,
  gridSize = 6,
  perspective = PERSPECTIVE_DISTANCE_PX,
): void {
  const sw = source.width;
  const sh = source.height;
  if (sw <= 0 || sh <= 0 || destRect.width <= 0 || destRect.height <= 0) return;

  const cols = gridSize + 1;
  const rows = gridSize + 1;
  const projX = new Float64Array(cols * rows);
  const projY = new Float64Array(cols * rows);

  for (let r = 0; r < rows; r += 1) {
    const v = r / gridSize;
    for (let c = 0; c < cols; c += 1) {
      const u = c / gridSize;
      const pt = projectCardPoint(u, v, destRect.width, destRect.height, motion, perspective);
      const idx = r * cols + c;
      projX[idx] = destRect.x + pt.x;
      projY[idx] = destRect.y + pt.y;
    }
  }

  for (let r = 0; r < gridSize; r += 1) {
    const v0 = (r / gridSize) * sh;
    const v1 = ((r + 1) / gridSize) * sh;
    for (let c = 0; c < gridSize; c += 1) {
      const u0 = (c / gridSize) * sw;
      const u1 = ((c + 1) / gridSize) * sw;
      const i00 = r * cols + c;
      const i10 = i00 + 1;
      const i01 = i00 + cols;
      const i11 = i01 + 1;
      drawTexturedTriangle(
        ctx, source,
        u0, v0, u1, v0, u1, v1,
        projX[i00]!, projY[i00]!, projX[i10]!, projY[i10]!, projX[i11]!, projY[i11]!,
      );
      drawTexturedTriangle(
        ctx, source,
        u0, v0, u1, v1, u0, v1,
        projX[i00]!, projY[i00]!, projX[i11]!, projY[i11]!, projX[i01]!, projY[i01]!,
      );
    }
  }
}

function drawCategoryIcon(ctx: CanvasRenderingContext2D, kind: CardIconKind, x: number, y: number, size: number, color: string): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(1.1, size * 0.11);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const s = size / 24;
  ctx.translate(x, y);
  ctx.scale(s, s);
  if (kind === "image") {
    ctx.beginPath();
    ctx.roundRect(3, 3, 18, 18, 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(9, 9, 2, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(21, 15);
    ctx.lineTo(16, 10);
    ctx.lineTo(5, 21);
    ctx.stroke();
  } else if (kind === "video") {
    ctx.beginPath();
    ctx.roundRect(2, 6, 14, 12, 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(16, 10.5);
    ctx.lineTo(22, 7.5);
    ctx.lineTo(22, 16.5);
    ctx.lineTo(16, 13.5);
    ctx.closePath();
    ctx.stroke();
  } else if (kind === "mic") {
    ctx.beginPath();
    ctx.roundRect(9, 2, 6, 11, 3);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(12, 10, 7, 0, Math.PI);
    ctx.moveTo(12, 17);
    ctx.lineTo(12, 22);
    ctx.moveTo(8, 22);
    ctx.lineTo(16, 22);
    ctx.stroke();
  } else if (kind === "music") {
    ctx.beginPath();
    ctx.moveTo(9, 18);
    ctx.lineTo(9, 5);
    ctx.lineTo(21, 3);
    ctx.lineTo(21, 16);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(6, 18, 3, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(18, 16, 3, 0, Math.PI * 2);
    ctx.stroke();
  } else if (kind === "audio") {
    const bars: ReadonlyArray<readonly [number, number, number]> = [
      [2, 10, 13], [6, 6, 17], [10, 3, 21], [14, 8, 15], [18, 5, 18], [22, 10, 13],
    ];
    ctx.beginPath();
    for (const [bx, y1, y2] of bars) {
      ctx.moveTo(bx, y1);
      ctx.lineTo(bx, y2);
    }
    ctx.stroke();
  } else {
    ctx.beginPath();
    ctx.moveTo(12, 3);
    ctx.lineTo(21, 8);
    ctx.lineTo(21, 16);
    ctx.lineTo(12, 21);
    ctx.lineTo(3, 16);
    ctx.lineTo(3, 8);
    ctx.closePath();
    ctx.moveTo(12, 21);
    ctx.lineTo(12, 12);
    ctx.lineTo(21, 8);
    ctx.moveTo(12, 12);
    ctx.lineTo(3, 8);
    ctx.stroke();
  }
  ctx.restore();
}

function drawAlertIcon(ctx: CanvasRenderingContext2D, cx: number, cy: number, radius: number, color: string): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = Math.max(1.2, radius * 0.22);
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(cx, cy - radius * 0.42);
  ctx.lineTo(cx, cy + radius * 0.12);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy + radius * 0.46, radius * 0.12, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function truncateEllipsis(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (maxWidth <= 4) return "";
  if (ctx.measureText(text).width <= maxWidth) return text;
  const ell = "…";
  const ellW = ctx.measureText(ell).width;
  if (ellW >= maxWidth) return "";
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(text.slice(0, mid)).width + ellW <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo) + ell;
}

/** Precomputed cubic Bézier Bernstein basis weights for adaptive polyline tessellation (sub-pixel < 0.5px, hits Skia AA polyline GPU fast path). */
const BEZIER_MIN_STEPS = 6;
const BEZIER_MAX_STEPS = 32;
const bezierBasisTable: readonly Float32Array[] = Array.from({ length: BEZIER_MAX_STEPS + 1 }, (_, steps) => {
  if (steps < BEZIER_MIN_STEPS) return new Float32Array(0);
  const weights = new Float32Array((steps - 1) * 4);
  for (let s = 1; s < steps; s += 1) {
    const t = s / steps;
    const mt = 1 - t;
    const base = (s - 1) * 4;
    weights[base] = mt * mt * mt;
    weights[base + 1] = 3 * mt * mt * t;
    weights[base + 2] = 3 * mt * t * t;
    weights[base + 3] = t * t * t;
  }
  return weights;
});

export function traceAdaptiveCubicPolyline(
  ctx: CanvasRenderingContext2D,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x3: number,
  y3: number,
): void {
  // Exact Wang's formula for cubic Bézier flatness (0.5px chord tolerance):
  // deviation <= (3 / (4 * N^2)) * max(||P0 - 2P1 + P2||, ||P1 - 2P2 + P3||)
  const maxAccel = Math.max(
    Math.hypot(x0 - 2 * x1 + x2, y0 - 2 * y1 + y2),
    Math.hypot(x1 - 2 * x2 + x3, y1 - 2 * y2 + y3),
  );
  const steps = Math.max(BEZIER_MIN_STEPS, Math.min(BEZIER_MAX_STEPS, Math.ceil(Math.sqrt(maxAccel * 1.5))));
  const w = bezierBasisTable[steps]!;
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  for (let i = 0; i < w.length; i += 4) {
    const a = w[i]!, b = w[i + 1]!, c = w[i + 2]!, d = w[i + 3]!;
    ctx.lineTo(a * x0 + b * x1 + c * x2 + d * x3, a * y0 + b * y1 + c * y2 + d * y3);
  }
  ctx.lineTo(x3, y3);
}

const ICON_SPRITE_PX = 48;
const ICON_SPRITE_BASE_SIZE = 15;
const ICON_SPRITE_MAX_DRAW_SIZE = 32;

/**
 * Pure Canvas 2D painter for the Hypit Canvas board.
 * Returns `true` when another animation frame is needed (edge pulse, generating sheen,
 * arrival ripple, fresh scale-in, or 3D perspective tilt/bounce/shake), `false` when idle.
 */
export class CanvasRenderer {
  #offscreenCard: HTMLCanvasElement | null = null;
  #dotTile: HTMLCanvasElement | null = null;
  #dotTileKey = "";
  #dotPattern: CanvasPattern | null = null;
  #dotPatternCtx: CanvasRenderingContext2D | null = null;
  #frameCheckerPattern: CanvasPattern | null = null;
  #imagePatterns = new WeakMap<CanvasRenderingContext2D, WeakMap<CanvasImageSource, CanvasPattern>>();
  #iconSprites = new Map<string, HTMLCanvasElement>();
  #textCacheFont = "";
  #titleTruncCache = new Map<string, string>();
  #textWidthCache = new Map<string, number>();
  readonly #logoMarkSvg: string;

  constructor(logoMarkSvg = "") {
    this.#logoMarkSvg = logoMarkSvg;
  }

  #drawCategoryIconCached(ctx: CanvasRenderingContext2D, kind: CardIconKind, x: number, y: number, size: number, color: string): void {
    if (size > ICON_SPRITE_MAX_DRAW_SIZE || typeof document === "undefined") {
      drawCategoryIcon(ctx, kind, x, y, size, color);
      return;
    }
    const key = `${kind}|${color}`;
    let sprite = this.#iconSprites.get(key);
    if (sprite === undefined) {
      if (this.#iconSprites.size >= 32) this.#iconSprites.clear();
      const canvas = document.createElement("canvas");
      canvas.width = ICON_SPRITE_PX;
      canvas.height = ICON_SPRITE_PX;
      const sctx = canvas.getContext("2d");
      if (!sctx) {
        drawCategoryIcon(ctx, kind, x, y, size, color);
        return;
      }
      const scale = ICON_SPRITE_PX / ICON_SPRITE_BASE_SIZE;
      sctx.scale(scale, scale);
      drawCategoryIcon(sctx, kind, 0, 0, ICON_SPRITE_BASE_SIZE, color);
      sprite = canvas;
      this.#iconSprites.set(key, sprite);
    }
    ctx.drawImage(sprite, x, y, size, size);
  }

  #getImagePattern(ctx: CanvasRenderingContext2D, source: CanvasImageSource): CanvasPattern | null {
    let perCtx = this.#imagePatterns.get(ctx);
    if (perCtx === undefined) {
      perCtx = new WeakMap();
      this.#imagePatterns.set(ctx, perCtx);
    }
    let pattern = perCtx.get(source);
    if (pattern === undefined) {
      const created = ctx.createPattern(source, "no-repeat");
      if (created === null) return null;
      pattern = created;
      perCtx.set(source, pattern);
    }
    return pattern;
  }

  #ensureTextCaches(fontSans: string): void {
    if (this.#textCacheFont !== fontSans) {
      this.#textCacheFont = fontSans;
      this.#titleTruncCache.clear();
      this.#textWidthCache.clear();
    }
  }

  #measureCanonicalText(ctx: CanvasRenderingContext2D, font: string, text: string): number {
    const key = `${font}\0${text}`;
    const cached = this.#textWidthCache.get(key);
    if (cached !== undefined) return cached;
    ctx.font = font;
    const width = ctx.measureText(text).width;
    if (this.#textWidthCache.size > 2048) this.#textWidthCache.clear();
    this.#textWidthCache.set(key, width);
    return width;
  }

  #truncateCanonicalTitle(ctx: CanvasRenderingContext2D, font: string, title: string, worldMaxW: number): string {
    const bucketW = Math.max(0, Math.floor(worldMaxW));
    const key = `${title}\0${bucketW}`;
    const cached = this.#titleTruncCache.get(key);
    if (cached !== undefined) return cached;
    ctx.font = font;
    const truncated = truncateEllipsis(ctx, title, bucketW);
    if (this.#titleTruncCache.size > 2048) this.#titleTruncCache.clear();
    this.#titleTruncCache.set(key, truncated);
    return truncated;
  }

  dispose(): void {
    if (this.#offscreenCard !== null) {
      this.#offscreenCard.width = 0;
      this.#offscreenCard.height = 0;
    }
    if (this.#dotTile !== null) {
      this.#dotTile.width = 0;
      this.#dotTile.height = 0;
    }
    for (const sprite of this.#iconSprites.values()) {
      sprite.width = 0;
      sprite.height = 0;
    }
    this.#offscreenCard = null;
    this.#dotTile = null;
    this.#dotTileKey = "";
    this.#dotPattern = null;
    this.#dotPatternCtx = null;
    this.#frameCheckerPattern = null;
    this.#imagePatterns = new WeakMap();
    this.#iconSprites.clear();
    this.#textCacheFont = "";
    this.#titleTruncCache.clear();
    this.#textWidthCache.clear();
  }

  draw(ctx: CanvasRenderingContext2D, canvasEl: HTMLCanvasElement, frame: CanvasRenderFrame): boolean {
    const { viewWidth, viewHeight, dpr, theme } = frame;
    this.#frameCheckerPattern = null;
    let needsNextFrame = false;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = theme.bg;
    ctx.fillRect(0, 0, viewWidth, viewHeight);
    if (this.#drawDotGridAndArrival(ctx, frame)) needsNextFrame = true;

    if (this.#drawEdges(ctx, frame)) needsNextFrame = true;
    if (this.#drawCards(ctx, canvasEl, frame)) needsNextFrame = true;

    this.#drawLiveConnections(ctx, frame);
    this.#drawMarquee(ctx, frame);
    this.#drawSnapGuides(ctx, frame);

    ctx.restore();
    return needsNextFrame;
  }

  #drawDotGridAndArrival(ctx: CanvasRenderingContext2D, frame: CanvasRenderFrame): boolean {
    const { viewport, viewWidth, viewHeight, theme, arrival, now } = frame;
    const { minorScreen, majorScreen, minorOpacity, overallOpacity, radius } = dotGridStep(viewport.zoom);
    const mod = (val: number, period: number) => ((val % period) + period) % period;
    const q = majorScreen / 4;

    const tileW = Math.max(4, Math.round(majorScreen * frame.dpr));
    const tileKey = `${tileW}|${minorScreen.toFixed(3)}|${majorScreen.toFixed(3)}|${minorOpacity.toFixed(3)}|${overallOpacity.toFixed(3)}|${radius.toFixed(3)}|${theme.dot}|${frame.dpr}`;
    if (this.#dotTile === null || this.#dotTileKey !== tileKey) {
      if (this.#dotTile === null) this.#dotTile = document.createElement("canvas");
      this.#dotTile.width = tileW;
      this.#dotTile.height = tileW;
      const tctx = this.#dotTile.getContext("2d");
      if (tctx) {
        const scale = tileW / majorScreen;
        tctx.setTransform(scale, 0, 0, scale, 0, 0);
        tctx.clearRect(0, 0, majorScreen, majorScreen);
        tctx.fillStyle = theme.dot;

        tctx.globalAlpha = overallOpacity;
        tctx.beginPath();
        tctx.arc(q, q, radius, 0, Math.PI * 2);
        tctx.fill();

        if (minorOpacity > 0.005) {
          tctx.globalAlpha = minorOpacity * overallOpacity;
          tctx.beginPath();
          tctx.arc(q + minorScreen, q, radius, 0, Math.PI * 2);
          tctx.fill();
          tctx.beginPath();
          tctx.arc(q, q + minorScreen, radius, 0, Math.PI * 2);
          tctx.fill();
          tctx.beginPath();
          tctx.arc(q + minorScreen, q + minorScreen, radius, 0, Math.PI * 2);
          tctx.fill();
        }
        tctx.globalAlpha = 1;
      }
      this.#dotTileKey = tileKey;
      this.#dotPattern = null;
    }

    if (this.#dotPattern === null || this.#dotPatternCtx !== ctx) {
      this.#dotPattern = ctx.createPattern(this.#dotTile, "repeat");
      this.#dotPatternCtx = ctx;
    }
    const pattern = this.#dotPattern;
    if (pattern) {
      const oxPhys = Math.round(mod(viewport.x - q, majorScreen) * frame.dpr);
      const oyPhys = Math.round(mod(viewport.y - q, majorScreen) * frame.dpr);
      const physW = Math.ceil(viewWidth * frame.dpr);
      const physH = Math.ceil(viewHeight * frame.dpr);
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, oxPhys, oyPhys);
      ctx.fillStyle = pattern;
      ctx.fillRect(-oxPhys, -oyPhys, physW, physH);
      ctx.restore();
    }

    if (!arrival) return false;
    const elapsed = Math.max(0, now - arrival.startedAt) / arrival.scale;
    if (elapsed >= 700) return false;
    const data = arrivalSymbolMask(this.#logoMarkSvg);
    if (!data) return false;

    const origin = worldToScreen(viewport, arrival.originWorld.x, arrival.originWorld.y);
    const star = Math.min(1, elapsed / 420);
    const ripple = Math.min(1, elapsed / 700);
    const base = Math.min(viewWidth * 0.5, MASK_W);
    const intensity = (x: number, y: number, z: number, scale: number) => {
      const w = base * scale;
      const u = (x - origin.x) / w + 0.5;
      const v = (y - origin.y) / (w * MASK_H / MASK_W) + 0.5;
      if (u < 0 || u >= 1 || v < 0 || v >= 1) return 0;
      const idx = (MASK_W * Math.min(MASK_H - 1, Math.floor(MASK_H * v)) + Math.min(MASK_W - 1, Math.floor(MASK_W * u))) * 4 + 3;
      return (data[idx]! / 255) ** 0.82 * (0.9 + 0.14 * z);
    };
    const eStar = easeOutCubic(star);
    const eRipple = easeOutCubic(ripple);
    const burstScale = 0.62 + 1.42 * eStar;
    const waveScale = 0.16 + 2.22 * eRipple;
    const burstAlpha = 0.24 * Math.sin(Math.PI * star);
    const envelope = Math.sin(Math.PI * ripple);
    const gap = minorOpacity >= 0.35 ? minorScreen : majorScreen;
    const reach = 2.4 * base;
    const reachY = reach * MASK_H / MASK_W;
    const offsetX = mod(viewport.x, gap);
    const offsetY = mod(viewport.y, gap);

    const rowMin = Math.max(0, Math.floor((origin.y - reachY / 2 - offsetY) / gap));
    const rowMax = Math.min(Math.ceil((origin.y + reachY / 2 - offsetY) / gap), Math.floor((viewHeight - offsetY) / gap));
    const colMin = Math.max(0, Math.floor((origin.x - reach / 2 - offsetX) / gap));
    const colMax = Math.min(Math.ceil((origin.x + reach / 2 - offsetX) / gap), Math.floor((viewWidth - offsetX) / gap));

    ctx.save();
    for (let row = rowMin; row <= rowMax; row += 1) {
      for (let col = colMin; col <= colMax; col += 1) {
        const x = offsetX + col * gap;
        const y = offsetY + row * gap;
        const z = pseudoRandom((x - viewport.x) / viewport.zoom, (y - viewport.y) / viewport.zoom);
        const burst = 2.5 * Math.max(0, intensity(x, y, z, burstScale) - intensity(x, y, z, Math.max(0.2, burstScale - 0.34)))
          + intensity(x, y, z, 0.72) * (1 - eStar) * 0.42;
        const pulse = 3.05 * Math.max(0, intensity(x, y, z, waveScale) - intensity(x, y, z, Math.max(0.05, waveScale - 0.3)));
        const glow = intensity(x, y, z, 0.32) * (1 - eRipple);
        const lit = Math.max(burst * burstAlpha, pulse * envelope);
        if (lit <= 0.012 && glow <= 0.001) continue;
        const alpha = 0.2 + 0.018 * z + burst * burstAlpha + pulse * (0.38 + 0.62 * envelope) * (0.86 + 0.2 * z) * 0.34 + 0.048 * glow;
        ctx.beginPath();
        ctx.arc(x, y, 0.5 + burst * Math.sin(Math.PI * star) * 0.28 + pulse * envelope * 0.26, 0, Math.PI * 2);
        ctx.fillStyle = lit > 0.012 ? theme.accent : theme.text;
        ctx.globalAlpha = lit > 0.012 ? Math.min(alpha + 0.24 * lit, 0.78) : Math.min(alpha, 0.62);
        ctx.fill();
      }
    }
    ctx.restore();
    return true;
  }

  #drawEdges(ctx: CanvasRenderingContext2D, frame: CanvasRenderFrame): boolean {
    const { scene, viewport, viewWidth, viewHeight, theme, hoveredHit, now } = frame;
    if (scene.edges.length === 0) return false;
    const hoveredEdgeId = hoveredHit.kind === "edge" ? hoveredHit.edgeId : undefined;
    const reduced = prefersReducedMotion();
    let hasActiveAnimation = false;
    const pad = 40;
    const activeEdges: CanvasSceneEdge[] = [];

    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    const widthScale = Math.min(1, 0.52 + viewport.zoom * 0.65);

    const idleEdges: CanvasSceneEdge[] = [];
    const dimmedEdges: CanvasSceneEdge[] = [];
    const ghostEdges: CanvasSceneEdge[] = [];
    for (const edge of scene.edges) {
      const sBounds = worldRectToScreen(viewport, edge.bounds);
      if (
        sBounds.x + sBounds.width < -pad
        || sBounds.x > viewWidth + pad
        || sBounds.y + sBounds.height < -pad
        || sBounds.y > viewHeight + pad
      ) {
        continue;
      }
      const isHovered = edge.id === hoveredEdgeId;
      if (edge.active || isHovered) {
        activeEdges.push(edge);
        continue;
      }
      if (edge.traceGhost) ghostEdges.push(edge);
      else if (edge.dimmed) dimmedEdges.push(edge);
      else idleEdges.push(edge);
    }

    // Stroke each idle edge independently as an adaptive polyline (sub-pixel < 0.5px to cubic Bézier,
    // hits Skia's hardware AA polyline fast path instead of multi-subpath SW path fallback).
    const vx = viewport.x;
    const vy = viewport.y;
    const vz = viewport.zoom;
    const strokeBatch = (batch: readonly CanvasSceneEdge[], alpha: number) => {
      if (batch.length === 0) return;
      ctx.strokeStyle = theme.text;
      ctx.lineWidth = 1.6 * widthScale;
      ctx.lineCap = "butt";
      ctx.lineJoin = "miter";
      ctx.globalAlpha = alpha;
      for (const edge of batch) {
        traceAdaptiveCubicPolyline(
          ctx,
          edge.sourceX * vz + vx, edge.sourceY * vz + vy,
          edge.cp1x * vz + vx, edge.cp1y * vz + vy,
          edge.cp2x * vz + vx, edge.cp2y * vz + vy,
          edge.targetX * vz + vx, edge.targetY * vz + vy,
        );
        ctx.stroke();
      }
    };
    strokeBatch(ghostEdges, 0.18 * 0.28);
    strokeBatch(dimmedEdges, 0.12);
    strokeBatch(idleEdges, 0.24);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    for (const edge of activeEdges) {
      const isHovered = edge.id === hoveredEdgeId;
      const p0 = worldToScreen(viewport, edge.sourceX, edge.sourceY);
      const p1 = worldToScreen(viewport, edge.cp1x, edge.cp1y);
      const p2 = worldToScreen(viewport, edge.cp2x, edge.cp2y);
      const p3 = worldToScreen(viewport, edge.targetX, edge.targetY);

      ctx.strokeStyle = theme.accent;
      ctx.lineWidth = (edge.selected ? 2.1 : edge.active ? 1.85 : 2) * widthScale;
      ctx.globalAlpha = edge.selected ? 0.92 : isHovered && !edge.active ? 0.80 : 0.68;
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.bezierCurveTo(p1.x, p1.y, p2.x, p2.y, p3.x, p3.y);
      ctx.stroke();

      if (edge.active && !reduced) {
        hasActiveAnimation = true;
        const chord = Math.hypot(p3.x - p0.x, p3.y - p0.y);
        const ctrl = Math.hypot(p1.x - p0.x, p1.y - p0.y) + Math.hypot(p2.x - p1.x, p2.y - p1.y) + Math.hypot(p3.x - p2.x, p3.y - p2.y);
        const approxLen = Math.max(12, (chord + ctrl) * 0.5);
        const phase = (now % 2400) / 2400;
        const unit = approxLen / 100;

        for (const layer of pulseLayerSpecs) {
          const offsetUnits = layer.from + (layer.to - layer.from) * phase;
          ctx.strokeStyle = theme.accent;
          ctx.lineWidth = layer.width;
          ctx.globalAlpha = layer.opacity;
          ctx.setLineDash([layer.len * unit, (200 - layer.len) * unit]);
          ctx.lineDashOffset = offsetUnits * unit;
          ctx.beginPath();
          ctx.moveTo(p0.x, p0.y);
          ctx.bezierCurveTo(p1.x, p1.y, p2.x, p2.y, p3.x, p3.y);
          ctx.stroke();
        }
        ctx.setLineDash([]);
        ctx.lineDashOffset = 0;
      }
    }

    ctx.restore();
    return hasActiveAnimation;
  }

  #drawCards(ctx: CanvasRenderingContext2D, canvasEl: HTMLCanvasElement, frame: CanvasRenderFrame): boolean {
    const {
      scene, viewport, viewWidth, viewHeight, hoveredHit,
      perspective, freshStartedAt, now, images,
    } = frame;
    const overscan = 160;
    const hoveredNodeId =
      hoveredHit.kind === "card-body"
      || hoveredHit.kind === "card-title"
      || hoveredHit.kind === "connector"
      || hoveredHit.kind === "resize-grip"
        ? hoveredHit.nodeId
        : undefined;
    let needsNextFrame = false;

    for (const card of scene.cards) {
      const sRect = worldRectToScreen(viewport, card);
      const headerTop = sRect.y - 34 * viewport.zoom;
      const inView =
        sRect.x + sRect.width >= -overscan
        && sRect.x <= viewWidth + overscan
        && sRect.y + sRect.height >= -overscan
        && headerTop <= viewHeight + overscan;

      if (!inView) {
        const nearOverscan = 600;
        if (
          card.preview?.posterUrl
          && !card.isAudio
          && sRect.x + sRect.width >= -nearOverscan
          && sRect.x <= viewWidth + nearOverscan
          && sRect.y + sRect.height >= -nearOverscan
          && sRect.y <= viewHeight + nearOverscan
        ) {
          images.request(card.preview.posterUrl, 1);
        }
        continue;
      }

      const isHovered = card.id === hoveredNodeId && !frame.adjusting && !frame.hand;
      const cardPerspective = perspective && perspective.nodeId === card.id ? perspective : undefined;

      let freshAlpha = 1;
      let freshScale = 1;
      const freshAt = freshStartedAt.get(card.id);
      if (freshAt !== undefined && !prefersReducedMotion()) {
        const p = Math.max(0, Math.min(1, (now - freshAt) / 180));
        if (p < 1) {
          needsNextFrame = true;
          const e = easeOutCubic(p);
          freshAlpha = e;
          freshScale = 0.95 + 0.05 * e;
        }
      }

      let cardAlpha = freshAlpha;
      if (card.pickRole === "ineligible") cardAlpha *= 0.18;
      else if (card.traceRole === "ghost" && !isHovered && !card.selected) cardAlpha *= 0.48;

      if (card.active || card.backgroundRunning) needsNextFrame = true;

      if (cardPerspective && !isNearRestMotion(cardPerspective.motion)) {
        needsNextFrame = true;
        this.#drawCardWithPerspective(ctx, canvasEl, card, sRect, cardAlpha, isHovered, cardPerspective, frame);
        continue;
      }

      if (cardAlpha !== 1 || freshScale !== 1) {
        ctx.save();
        ctx.globalAlpha = cardAlpha;
        if (freshScale !== 1) {
          const cx = sRect.x + sRect.width / 2;
          const cy = sRect.y + sRect.height / 2;
          ctx.translate(cx, cy);
          ctx.scale(freshScale, freshScale);
          ctx.translate(-cx, -cy);
        }
        this.#drawCardHeader(ctx, card, sRect, isHovered, frame);
        this.#drawCardBody(ctx, canvasEl, card, sRect, frame);
        this.#drawCardChrome(ctx, card, sRect, isHovered, cardPerspective, frame);
        ctx.restore();
      } else {
        this.#drawCardHeader(ctx, card, sRect, isHovered, frame);
        this.#drawCardBody(ctx, canvasEl, card, sRect, frame);
        this.#drawCardChrome(ctx, card, sRect, isHovered, cardPerspective, frame);
      }
    }

    return needsNextFrame;
  }

  #drawCardWithPerspective(
    ctx: CanvasRenderingContext2D,
    canvasEl: HTMLCanvasElement,
    card: CanvasSceneCard,
    sRect: WorldRect,
    cardAlpha: number,
    isHovered: boolean,
    cardPerspective: ActiveCardPerspective,
    frame: CanvasRenderFrame,
  ): void {
    const pad = 8;
    const boxW = Math.max(1, sRect.width + pad * 2);
    const boxH = Math.max(1, sRect.height + pad * 2);
    const pixelW = Math.max(1, Math.min(2048, Math.ceil(boxW * frame.dpr)));
    const pixelH = Math.max(1, Math.min(2048, Math.ceil(boxH * frame.dpr)));

    if (this.#offscreenCard === null) this.#offscreenCard = document.createElement("canvas");
    if (this.#offscreenCard.width !== pixelW) this.#offscreenCard.width = pixelW;
    if (this.#offscreenCard.height !== pixelH) this.#offscreenCard.height = pixelH;

    const octx = this.#offscreenCard.getContext("2d");
    if (octx) {
      const sx = pixelW / boxW;
      const sy = pixelH / boxH;
      octx.setTransform(sx, 0, 0, sy, 0, 0);
      octx.clearRect(0, 0, boxW, boxH);
      const localRect: WorldRect = { x: pad, y: pad, width: sRect.width, height: sRect.height };
      this.#drawCardBody(octx, canvasEl, card, localRect, frame);
      this.#drawCardChrome(octx, card, localRect, isHovered, cardPerspective, frame);
    }

    ctx.save();
    ctx.globalAlpha = cardAlpha;
    this.#drawCardHeader(ctx, card, sRect, isHovered, frame);
    drawPerspectiveMesh(
      ctx,
      this.#offscreenCard,
      { x: sRect.x - pad, y: sRect.y - pad, width: boxW, height: boxH },
      cardPerspective.motion,
      6,
    );
    ctx.restore();
  }

  #drawCardHeader(
    ctx: CanvasRenderingContext2D,
    card: CanvasSceneCard,
    sRect: WorldRect,
    isHovered: boolean,
    frame: CanvasRenderFrame,
  ): void {
    const { viewport, theme } = frame;
    const zoom = viewport.zoom;
    const titleFontPx = 13 * zoom;
    // Skip the entire header row (icon + title + badge) while titles are illegible (< 5px, zoom < 0.385)
    // so icon and title appear together cleanly instead of drawing 2–5px orphan vector icons at mid-far zoom.
    if (titleFontPx < 5 && !card.renaming) return;
    const headerH = 24 * zoom;

    this.#ensureTextCaches(theme.fontSans);
    const headerY = sRect.y - (6 + 24) * zoom;
    const showToolbar = card.selected && card.singleSelected && !card.renaming;
    const toolbarReserve = showToolbar
      ? Math.min((frame.toolbarReservedWidth ?? 120) + 8 * zoom, sRect.width * 0.75)
      : 0;
    const availableW = Math.max(0, sRect.width - toolbarReserve);
    if (availableW <= 6) return;

    const iconSize = 15 * zoom;
    const gap = 6 * zoom;
    const textColor = card.selected || isHovered ? theme.textSecondary : theme.muted;

    this.#drawCategoryIconCached(ctx, card.iconKind, sRect.x, headerY + (headerH - iconSize) / 2, iconSize, textColor);

    if (card.renaming) return;

    const worldAvailableW = availableW / zoom;
    let worldBadgeW = 0;
    const badgeFontPx = 11 * zoom;
    const badgeFont = `500 11px ${theme.fontSans}`;
    if (card.headerBadge && badgeFontPx >= 6) {
      const worldTextW = this.#measureCanonicalText(ctx, badgeFont, card.headerBadge);
      const worldDotSpace = card.backgroundRunning ? 11 : 0;
      const worldPadX = 6;
      const worldPillW = worldTextW + worldDotSpace + worldPadX * 2;
      const worldPillH = 18;
      if (worldPillW + 15 + 12 < worldAvailableW) {
        const pillW = worldPillW * zoom;
        const pillH = worldPillH * zoom;
        const pillX = sRect.x + availableW - pillW;
        const pillY = headerY + (headerH - pillH) / 2;
        roundedRectPath(ctx, pillX, pillY, pillW, pillH, pillH / 2);
        ctx.fillStyle = theme.surface;
        ctx.fill();
        ctx.strokeStyle = theme.borderFaint;
        ctx.lineWidth = Math.max(0.75, 1 * zoom);
        ctx.stroke();

        let tx = pillX + worldPadX * zoom;
        if (card.backgroundRunning) {
          const pulse = 0.45 + 0.55 * (0.5 + 0.5 * Math.sin((frame.now / 1800) * Math.PI * 2));
          ctx.save();
          ctx.globalAlpha *= pulse;
          ctx.fillStyle = theme.accent;
          ctx.beginPath();
          ctx.arc(tx + 3 * zoom, pillY + pillH / 2, 3 * zoom, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
          tx += worldDotSpace * zoom;
        }
        ctx.save();
        ctx.translate(tx, pillY + pillH / 2);
        ctx.scale(zoom, zoom);
        ctx.font = badgeFont;
        ctx.fillStyle = theme.muted;
        ctx.textBaseline = "alphabetic";
        ctx.textAlign = "left";
        ctx.fillText(card.headerBadge, 0, measureCapBaselineOffset(ctx, badgeFont, 11));
        ctx.restore();
        worldBadgeW = worldPillW + 6;
      }
    }

    const worldTitleMaxW = worldAvailableW - 15 - 6 - worldBadgeW;
    if (worldTitleMaxW * zoom <= 6) return;
    const titleFont = `500 13px ${theme.fontSans}`;
    const label = this.#truncateCanonicalTitle(ctx, titleFont, card.title, worldTitleMaxW);
    if (!label) return;
    // Render canonical 13px world-space font scaled by zoom so OS glyph atlas stays hot across zoom frames.
    ctx.save();
    ctx.translate(sRect.x + iconSize + gap, headerY + headerH / 2);
    ctx.scale(zoom, zoom);
    ctx.font = titleFont;
    ctx.fillStyle = textColor;
    ctx.textBaseline = "alphabetic";
    ctx.textAlign = "left";
    ctx.fillText(label, 0, measureCapBaselineOffset(ctx, titleFont, 13));
    ctx.restore();
  }

  #drawCardBody(
    ctx: CanvasRenderingContext2D,
    canvasEl: HTMLCanvasElement,
    card: CanvasSceneCard,
    sRect: WorldRect,
    frame: CanvasRenderFrame,
  ): void {
    const { viewport, theme, images, labels, activeMediaNodeIds, now } = frame;
    const zoom = viewport.zoom;
    const radius = 8 * zoom;
    const useRoundedClip = radius >= 1.25;
    const hasDomMediaOverlay = activeMediaNodeIds.has(card.id);
    const hasDomStatusOverlay = frame.activeStatusNodeIds?.has(card.id) ?? false;
    const hasCanvasStatusOverlay = !hasDomStatusOverlay && (card.active || Boolean(card.problem));
    const readyBitmap = !hasDomMediaOverlay && card.visualState === "media" && card.preview && !card.isAudio
      ? images.request(card.preview.posterUrl, 0)
      : undefined;
    const resolvedBitmap = readyBitmap !== undefined && readyBitmap !== "loading" && readyBitmap !== "error"
      ? readyBitmap
      : undefined;

    const selectMip = (bmp: NonNullable<typeof resolvedBitmap>) => {
      const physMax = Math.max(sRect.width, sRect.height) * frame.dpr;
      if (bmp.mip && physMax <= 144) return bmp.mip;
      if (bmp.midMip && physMax <= 360) return bmp.midMip;
      return bmp;
    };

    const drawVideoDurationPill = (bmp: NonNullable<typeof resolvedBitmap>) => {
      if (!card.isVideo || card.selected || sRect.width < 56 || sRect.height < 40 || !card.preview) return;
      this.#ensureTextCaches(theme.fontSans);
      const durText = formatCompactDuration(card.preview.durationSeconds ?? bmp.durationSeconds);
      const durScale = Math.max(7 / 11, zoom);
      const durFont = `500 11px ${theme.fontSans}`;
      const textW = durText ? this.#measureCanonicalText(ctx, durFont, durText) * durScale : 0;
      const padX = 6 * zoom;
      const padY = 2 * zoom;
      const triSize = 9 * zoom;
      const gap = durText ? 4 * zoom : 0;
      const pillW = padX * 2 + triSize + gap + textW;
      const pillH = Math.max(14 * zoom, 11 * durScale + padY * 2 + 2 * zoom);
      const px = sRect.x + sRect.width - 8 * zoom - pillW;
      const py = sRect.y + sRect.height - 8 * zoom - pillH;
      roundedRectPath(ctx, px, py, pillW, pillH, 6 * zoom);
      ctx.fillStyle = "rgba(0,0,0,0.58)";
      ctx.fill();
      const tx = px + padX;
      const ty = py + pillH / 2;
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.moveTo(tx + triSize * 0.15, ty - triSize * 0.42);
      ctx.lineTo(tx + triSize * 0.88, ty);
      ctx.lineTo(tx + triSize * 0.15, ty + triSize * 0.42);
      ctx.closePath();
      ctx.fill();
      if (durText) {
        ctx.save();
        ctx.translate(tx + triSize + gap, ty);
        ctx.scale(durScale, durScale);
        ctx.font = durFont;
        ctx.textBaseline = "alphabetic";
        ctx.textAlign = "left";
        ctx.fillText(durText, 0, measureCapBaselineOffset(ctx, durFont, 11));
        ctx.restore();
      }
    };

    // Fast standard path: draw static rounded media cards via Skia drawRRect(SkImageShader)
    // using CanvasPattern.setTransform — pixel-exact analytic rounded corners with zero ctx.clip()/save()/restore().
    if (resolvedBitmap !== undefined && !hasCanvasStatusOverlay) {
      const img = selectMip(resolvedBitmap);
      const pattern = useRoundedClip ? this.#getImagePattern(ctx, img.source) : null;
      if (useRoundedClip && pattern !== null && typeof pattern.setTransform === "function") {
        roundedRectPath(ctx, sRect.x, sRect.y, sRect.width, sRect.height, radius);
        if (resolvedBitmap.hasAlpha) {
          ctx.fillStyle = theme.cardBg;
          ctx.fill();
          if (sRect.width >= 40 && sRect.height >= 40) {
            const checker = this.#frameCheckerPattern ??= createTransparencyPattern(ctx, canvasEl, zoom, zoom, canvasCheckerTokens);
            if (checker) {
              ctx.fillStyle = checker;
              ctx.fill();
            }
          }
        }
        const scale = Math.max(sRect.width / img.width, sRect.height / img.height);
        const drawX = sRect.x + (sRect.width - img.width * scale) / 2;
        const drawY = sRect.y + (sRect.height - img.height * scale) / 2;
        pattern.setTransform({ a: scale, b: 0, c: 0, d: scale, e: drawX, f: drawY });
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = img !== resolvedBitmap || zoom < 0.6 ? "low" : "high";
        ctx.fillStyle = pattern;
        ctx.fill();
        drawVideoDurationPill(resolvedBitmap);
        roundedRectPath(ctx, sRect.x + 0.5, sRect.y + 0.5, Math.max(0, sRect.width - 1), Math.max(0, sRect.height - 1), radius);
        ctx.strokeStyle = theme.borderFaint;
        ctx.lineWidth = 1;
        ctx.stroke();
        return;
      }
      if (!useRoundedClip) {
        if (resolvedBitmap.hasAlpha) {
          ctx.fillStyle = theme.cardBg;
          ctx.fillRect(sRect.x, sRect.y, sRect.width, sRect.height);
        }
        const srcAspect = img.width / img.height;
        const dstAspect = sRect.width / Math.max(1e-4, sRect.height);
        let sx = 0, sy = 0, sw = img.width, sh = img.height;
        if (srcAspect > dstAspect) {
          sw = img.height * dstAspect;
          sx = (img.width - sw) / 2;
        } else {
          sh = img.width / dstAspect;
          sy = (img.height - sh) / 2;
        }
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "low";
        ctx.drawImage(img.source, sx, sy, sw, sh, sRect.x, sRect.y, sRect.width, sRect.height);
        drawVideoDurationPill(resolvedBitmap);
        ctx.strokeStyle = theme.borderFaint;
        ctx.lineWidth = 1;
        ctx.strokeRect(sRect.x + 0.5, sRect.y + 0.5, Math.max(0, sRect.width - 1), Math.max(0, sRect.height - 1));
        return;
      }
    }

    // General path for active overlays, audio, empty, missing, loading, or environments without pattern.setTransform
    if (useRoundedClip) {
      ctx.save();
      roundedRectPath(ctx, sRect.x, sRect.y, sRect.width, sRect.height, radius);
      ctx.fillStyle = theme.cardBg;
      ctx.fill();
      ctx.clip();
    } else {
      ctx.fillStyle = theme.cardBg;
      ctx.fillRect(sRect.x, sRect.y, sRect.width, sRect.height);
    }

    if (!hasDomMediaOverlay) {
      if (card.visualState === "media" && card.preview) {
        if (card.isAudio) {
          this.#drawAudioStaticCard(ctx, card, sRect, frame);
        } else if (resolvedBitmap !== undefined) {
          if (resolvedBitmap.hasAlpha && sRect.width >= 40 && sRect.height >= 40) {
            const checker = this.#frameCheckerPattern ??= createTransparencyPattern(ctx, canvasEl, zoom, zoom, canvasCheckerTokens);
            if (checker) {
              ctx.fillStyle = checker;
              ctx.fillRect(sRect.x, sRect.y, sRect.width, sRect.height);
            }
          }
          const img = selectMip(resolvedBitmap);
          const srcAspect = img.width / img.height;
          const dstAspect = sRect.width / Math.max(1e-4, sRect.height);
          let sx = 0;
          let sy = 0;
          let sw = img.width;
          let sh = img.height;
          if (srcAspect > dstAspect) {
            sw = img.height * dstAspect;
            sx = (img.width - sw) / 2;
          } else {
            sh = img.width / dstAspect;
            sy = (img.height - sh) / 2;
          }
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = img !== resolvedBitmap || zoom < 0.6 ? "low" : "high";
          ctx.drawImage(img.source, sx, sy, sw, sh, sRect.x, sRect.y, sRect.width, sRect.height);
          drawVideoDurationPill(resolvedBitmap);
        }
      } else if (card.visualState === "missing") {
        this.#drawMissingCard(ctx, card, sRect, theme, labels, zoom);
      } else if (card.visualState === "empty") {
        this.#drawEmptyCard(ctx, card, sRect, theme, zoom);
      }
    }

    if (!hasDomStatusOverlay && card.active) {
      ctx.fillStyle = "rgba(0,0,0,0.28)";
      ctx.fillRect(sRect.x, sRect.y, sRect.width, sRect.height);
      if (!card.isAudio && !prefersReducedMotion()) {
        const phase = ((now % 1800) / 1800) * 2 - 0.5;
        const gx0 = sRect.x + phase * sRect.width;
        const grad = ctx.createLinearGradient(gx0, sRect.y, gx0 + sRect.width * 0.45, sRect.y + sRect.height * 0.35);
        grad.addColorStop(0, "rgba(255,255,255,0)");
        grad.addColorStop(0.5, "rgba(255,255,255,0.12)");
        grad.addColorStop(1, "rgba(255,255,255,0)");
        ctx.fillStyle = grad;
        ctx.fillRect(sRect.x, sRect.y, sRect.width, sRect.height);
      } else if (card.isAudio) {
        this.#drawGeneratingAudioEq(ctx, sRect, theme, now);
      }
      this.#drawStatusPill(ctx, card, sRect, theme, labels, zoom, now);
    } else if (!hasDomStatusOverlay && card.problem) {
      this.#drawProblemOverlay(ctx, card, sRect, theme, labels, zoom);
    }

    if (useRoundedClip) {
      ctx.restore();
    }

    if (card.visualState === "empty" && !card.active && !card.problem) {
      ctx.save();
      if (useRoundedClip) {
        roundedRectPath(ctx, sRect.x + 0.5, sRect.y + 0.5, Math.max(0, sRect.width - 1), Math.max(0, sRect.height - 1), radius);
        ctx.strokeStyle = theme.borderStrong;
        ctx.lineWidth = Math.max(0.75, 1 * zoom);
        ctx.setLineDash([4 * zoom, 3 * zoom]);
        ctx.stroke();
      } else {
        ctx.strokeStyle = theme.borderStrong;
        ctx.lineWidth = 1;
        ctx.strokeRect(sRect.x + 0.5, sRect.y + 0.5, Math.max(0, sRect.width - 1), Math.max(0, sRect.height - 1));
      }
      ctx.restore();
    } else if (useRoundedClip) {
      roundedRectPath(ctx, sRect.x + 0.5, sRect.y + 0.5, Math.max(0, sRect.width - 1), Math.max(0, sRect.height - 1), radius);
      ctx.strokeStyle = theme.borderFaint;
      ctx.lineWidth = 1;
      ctx.stroke();
    } else {
      ctx.strokeStyle = theme.borderFaint;
      ctx.lineWidth = 1;
      ctx.strokeRect(sRect.x + 0.5, sRect.y + 0.5, Math.max(0, sRect.width - 1), Math.max(0, sRect.height - 1));
    }
  }

  #drawAudioStaticCard(ctx: CanvasRenderingContext2D, card: CanvasSceneCard, sRect: WorldRect, frame: CanvasRenderFrame): void {
    const { theme, viewport } = frame;
    const zoom = viewport.zoom;
    ctx.fillStyle = theme.surface;
    ctx.fillRect(sRect.x, sRect.y, sRect.width, sRect.height);

    const padX = 12 * zoom;
    const caption = card.audioCaption;
    const captionFontPx = 11 * zoom;
    const showCaption = caption !== undefined && caption.length > 0 && captionFontPx >= 6;
    const captionBandH = showCaption ? 18 * zoom : 0;

    if (showCaption) {
      ctx.font = `400 ${captionFontPx}px ${theme.fontSans}`;
      ctx.fillStyle = theme.textSecondary;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      const text = truncateEllipsis(ctx, caption, Math.max(0, sRect.width - padX * 2));
      if (text) ctx.fillText(text, sRect.x + padX, sRect.y + 13 * zoom);
    }

    const rowTop = sRect.y + captionBandH;
    const rowH = Math.max(1, sRect.height - captionBandH);
    const rowCy = rowTop + rowH / 2;

    const playR = Math.min(14 * zoom, rowH * 0.34);
    const playCx = sRect.x + padX + playR;
    if (playR >= 4) {
      ctx.fillStyle = theme.cardBg;
      ctx.beginPath();
      ctx.arc(playCx, rowCy, playR, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = theme.borderStrong;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = theme.text;
      ctx.beginPath();
      ctx.moveTo(playCx - playR * 0.25, rowCy - playR * 0.38);
      ctx.lineTo(playCx + playR * 0.42, rowCy);
      ctx.lineTo(playCx - playR * 0.25, rowCy + playR * 0.38);
      ctx.closePath();
      ctx.fill();
    }

    const durText = formatCompactDuration(card.preview?.durationSeconds);
    const durFontPx = 10.5 * zoom;
    let durReserve = 0;
    if (durText && durFontPx >= 6 && sRect.width >= 110) {
      ctx.font = `500 ${durFontPx}px ${theme.fontSans}`;
      const durW = ctx.measureText(durText).width;
      const durCapOffset = measureCapBaselineOffset(ctx, `500 11px ${theme.fontSans}`, 11) * (durFontPx / 11);
      ctx.fillStyle = theme.muted;
      ctx.textAlign = "right";
      ctx.textBaseline = "alphabetic";
      ctx.fillText(durText, sRect.x + sRect.width - padX, rowCy + durCapOffset);
      durReserve = durW + 8 * zoom;
    }

    const waveX = playCx + playR + 10 * zoom;
    const waveW = Math.max(0, sRect.x + sRect.width - padX - durReserve - waveX);
    const waveH = rowH * 0.52;
    const waveY = rowCy - waveH / 2;
    if (waveW >= 20) {
      let bars: readonly number[] | Float32Array = emptyAudioBars;
      const wf = card.preview?.waveformSource;
      if (wf !== undefined) {
        const selection = fullClipWaveformSelection(wf.durationSeconds, AUDIO_WAVE_BAR_COUNT);
        const blocks = readCachedPreviewBlocks(
          {
            projectId: wf.projectId,
            media: wf.media,
            generation: wf.generation,
            ...(wf.version === undefined ? {} : { version: wf.version }),
          },
          selection,
        );
        const tier = selectWaveformTier(blocks, 0, wf.durationSeconds);
        if (tier !== undefined) {
          bars = rasterizeWaveform(tier, 0, wf.durationSeconds, AUDIO_WAVE_BAR_COUNT);
        }
      }
      const count = bars.length;
      const step = waveW / count;
      const barW = Math.max(1.5, step * 0.56);
      ctx.save();
      ctx.fillStyle = theme.muted;
      ctx.globalAlpha *= 0.72;
      for (let i = 0; i < count; i += 1) {
        const amp = Math.max(0.14, Math.min(1, bars[i]!));
        const bh = Math.max(2, amp * waveH);
        const bx = waveX + i * step;
        const by = waveY + (waveH - bh) / 2;
        roundedRectPath(ctx, bx, by, barW, bh, barW / 2);
        ctx.fill();
      }
      ctx.restore();
    }
  }

  #drawEmptyCard(ctx: CanvasRenderingContext2D, card: CanvasSceneCard, sRect: WorldRect, theme: CanvasTheme, zoom: number): void {
    if (card.isAudio) {
      const count = emptyAudioBars.length;
      const padX = 18 * zoom;
      const waveW = Math.max(0, sRect.width - padX * 2);
      const waveH = sRect.height * 0.42;
      const startY = sRect.y + (sRect.height - waveH) / 2;
      if (waveW >= 16) {
        const step = waveW / count;
        const barW = Math.max(1.5, step * 0.48);
        ctx.fillStyle = theme.borderStrong;
        for (let i = 0; i < count; i += 1) {
          const bh = Math.max(2, emptyAudioBars[i]! * waveH);
          roundedRectPath(ctx, sRect.x + padX + i * step, startY + (waveH - bh) / 2, barW, bh, barW / 2);
          ctx.fill();
        }
      }
      return;
    }

    const iconSize = 22 * zoom;
    if (iconSize >= 5) {
      this.#drawCategoryIconCached(
        ctx,
        card.iconKind,
        sRect.x + (sRect.width - iconSize) / 2,
        sRect.y + (sRect.height - iconSize) / 2 - (card.specHint ? 8 * zoom : 0),
        iconSize,
        theme.muted,
      );
    }
    const fontPx = 11 * zoom;
    if (card.specHint && fontPx >= 6) {
      ctx.font = `500 ${fontPx}px ${theme.fontSans}`;
      ctx.fillStyle = theme.muted;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(truncateEllipsis(ctx, card.specHint, sRect.width - 16 * zoom), sRect.x + sRect.width / 2, sRect.y + sRect.height / 2 + 14 * zoom);
    }
  }

  #drawMissingCard(
    ctx: CanvasRenderingContext2D,
    card: CanvasSceneCard,
    sRect: WorldRect,
    theme: CanvasTheme,
    labels: CanvasRenderLabels,
    zoom: number,
  ): void {
    const cx = sRect.x + sRect.width / 2;
    const cy = sRect.y + sRect.height / 2;
    const titlePx = 14 * zoom;

    if (titlePx < 6) {
      const miniR = Math.max(3.5, Math.min(sRect.height * 0.28, 9 * zoom));
      drawAlertIcon(ctx, cx, cy, miniR, theme.danger);
      return;
    }

    const heading = card.mediaMissing ? labels.mediaMissing : labels.previewUnavailable;
    const detail = card.mediaMissing?.reason || card.mediaMissing?.name || "";
    const detailPx = 12 * zoom;
    const hasDetail = detail.length > 0 && detailPx >= 7;

    const iconR = Math.max(5.5, 9 * zoom);
    const iconDiam = iconR * 2;
    const gap = Math.max(6, 9 * zoom);
    const padX = Math.max(10, 14 * zoom);
    const maxTextW = Math.max(0, sRect.width - padX * 2 - iconDiam - gap);

    ctx.font = `600 ${titlePx}px ${theme.fontSans}`;
    const label = truncateEllipsis(ctx, heading, maxTextW);
    const textW = label ? ctx.measureText(label).width : 0;

    const headY = hasDetail ? cy - 10 * zoom : cy;
    const totalW = label ? iconDiam + gap + textW : iconDiam;
    const startX = cx - totalW / 2;

    drawAlertIcon(ctx, startX + iconR, headY, iconR, theme.danger);
    if (label) {
      const headCapOffset = measureCapBaselineOffset(ctx, `600 14px ${theme.fontSans}`, 14) * (titlePx / 14);
      ctx.fillStyle = theme.danger;
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      ctx.fillText(label, startX + iconDiam + gap, headY + headCapOffset);
    }

    if (hasDetail) {
      ctx.font = `400 ${detailPx}px ${theme.fontSans}`;
      ctx.fillStyle = theme.muted;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(truncateEllipsis(ctx, detail, sRect.width - padX * 2), cx, cy + 14 * zoom);
    }
  }

  #drawGeneratingAudioEq(ctx: CanvasRenderingContext2D, sRect: WorldRect, theme: CanvasTheme, now: number): void {
    const count = generatingAudioBars.length;
    const w = sRect.width * 0.55;
    const startX = sRect.x + (sRect.width - w) / 2;
    const step = w / count;
    const barW = Math.max(2, step * 0.5);
    ctx.fillStyle = theme.accent;
    for (let i = 0; i < count; i += 1) {
      const peak = generatingAudioBars[i]!;
      const wave = prefersReducedMotion() ? 0.6 : 0.35 + 0.65 * Math.abs(Math.sin((now + i * 90) * 0.005));
      const bh = Math.max(3, sRect.height * 0.45 * peak * wave);
      roundedRectPath(ctx, startX + i * step, sRect.y + (sRect.height - bh) / 2, barW, bh, barW / 2);
      ctx.fill();
    }
  }

  #drawStatusPill(
    ctx: CanvasRenderingContext2D,
    card: CanvasSceneCard,
    sRect: WorldRect,
    theme: CanvasTheme,
    labels: CanvasRenderLabels,
    zoom: number,
    now: number,
  ): void {
    const fontPx = Math.max(10, Math.min(12, 12 * zoom));
    if (sRect.width < 48 || sRect.height < 24) return;
    const text = card.awaiting
      ? labels.savingResult
      : card.run
        ? labels.phaseLabel(card.run.phase)
        : labels.generating;
    const full = card.progress ? `${text} ${card.progress}` : text;
    ctx.font = `500 ${fontPx}px ${theme.fontSans}`;
    const label = truncateEllipsis(ctx, full, sRect.width - 36);
    const pillW = Math.min(sRect.width - 12, ctx.measureText(label).width + 30);
    const pillH = 24;
    const px = sRect.x + (sRect.width - pillW) / 2;
    const py = sRect.y + (sRect.height - pillH) / 2;

    roundedRectPath(ctx, px, py, pillW, pillH, pillH / 2);
    ctx.fillStyle = theme.surface;
    ctx.fill();
    ctx.strokeStyle = theme.borderFaint;
    ctx.lineWidth = 1;
    ctx.stroke();

    const spinX = px + 13;
    const spinY = py + pillH / 2;
    const angle = prefersReducedMotion() ? 0 : (now * 0.006) % (Math.PI * 2);
    ctx.strokeStyle = theme.accent;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(spinX, spinY, 5, angle, angle + Math.PI * 1.35);
    ctx.stroke();

    const statusCapOffset = measureCapBaselineOffset(ctx, `500 12px ${theme.fontSans}`, 12) * (fontPx / 12);
    ctx.fillStyle = theme.text;
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(label, px + 23, spinY + statusCapOffset);
  }

  #drawProblemOverlay(
    ctx: CanvasRenderingContext2D,
    card: CanvasSceneCard,
    sRect: WorldRect,
    theme: CanvasTheme,
    labels: CanvasRenderLabels,
    zoom: number,
  ): void {
    ctx.save();
    ctx.fillStyle = theme.surface;
    ctx.globalAlpha = 0.94;
    ctx.fillRect(sRect.x, sRect.y, sRect.width, sRect.height);
    ctx.restore();

    const cx = sRect.x + sRect.width / 2;
    const cy = sRect.y + sRect.height / 2;
    const accentColor = card.isNeutralProblem ? theme.textSecondary : theme.danger;
    const fontPx = 12 * zoom;
    if (fontPx < 6) {
      drawAlertIcon(ctx, cx, cy, Math.max(3.5, Math.min(sRect.height * 0.28, 8 * zoom)), accentColor);
      return;
    }

    drawAlertIcon(ctx, cx, cy - 10 * zoom, 7 * zoom, accentColor);
    const heading = card.run ? labels.phaseLabel(card.run.phase) : "";
    ctx.font = `600 ${fontPx}px ${theme.fontSans}`;
    ctx.fillStyle = theme.text;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(truncateEllipsis(ctx, heading, sRect.width - 20 * zoom), cx, cy + 6 * zoom);
    if (card.issue && 11 * zoom >= 6) {
      ctx.font = `400 ${11 * zoom}px ${theme.fontSans}`;
      ctx.fillStyle = theme.textSecondary;
      ctx.fillText(truncateEllipsis(ctx, card.issue, sRect.width - 24 * zoom), cx, cy + 22 * zoom);
    }
  }

  #drawCardChrome(
    ctx: CanvasRenderingContext2D,
    card: CanvasSceneCard,
    sRect: WorldRect,
    isHovered: boolean,
    cardPerspective: ActiveCardPerspective | undefined,
    frame: CanvasRenderFrame,
  ): void {
    const { viewport, theme, connectorGlyph } = frame;
    const zoom = viewport.zoom;
    const cardRadius = 8 * zoom;

    if (cardPerspective?.receiving) {
      ctx.save();
      roundedRectPath(ctx, sRect.x - 1, sRect.y - 1, sRect.width + 2, sRect.height + 2, cardRadius + 1);
      ctx.strokeStyle = cardPerspective.rejected ? theme.accentLow : theme.accentHigh;
      ctx.lineWidth = 2;
      if (cardPerspective.rejected) ctx.setLineDash([6, 4]);
      ctx.stroke();
      ctx.restore();
      return;
    }

    // Outer constant-screen-px ring: selected / trace-terminal / pick-eligible / trace-member / hovered
    const ringColor = card.dragging
      ? undefined
      : card.pickRole === "eligible" || card.traceRole === "terminal"
        ? theme.accent
        : card.selected
          ? theme.nodeFrameSelected
          : card.traceRole === "member" || isHovered
            ? theme.nodeFrameHover
            : undefined;

    if (ringColor !== undefined) {
      const gap = 3;
      ctx.save();
      roundedRectPath(
        ctx,
        sRect.x - gap - 0.5,
        sRect.y - gap - 0.5,
        sRect.width + gap * 2 + 1,
        sRect.height + gap * 2 + 1,
        cardRadius + gap,
      );
      ctx.strokeStyle = ringColor;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.restore();
    }

    if (card.selected && !card.isAudio && !card.dragging && !frame.hand && !frame.connecting) {
      const cx = sRect.x + sRect.width - 8 * zoom;
      const cy = sRect.y + sRect.height - 8 * zoom;
      const r = 8 * zoom + 6.5;
      const halfAngle = Math.min(Math.PI / 4, 11 / r);
      const a1 = Math.PI / 4 - halfAngle;
      const a2 = Math.PI / 4 + halfAngle;
      const gripHovered = frame.hoveredHit.kind === "resize-grip" && frame.hoveredHit.nodeId === card.id;
      ctx.save();
      ctx.strokeStyle = gripHovered ? theme.text : theme.muted;
      ctx.lineWidth = 1.75;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(cx, cy, r, a1, a2);
      ctx.stroke();
      ctx.restore();
    }

    if ((card.selected || isHovered) && !card.dragging && !frame.connecting && !frame.adjusting && !frame.hand) {
      const drawConnector = (side: ConnectorSide) => {
        const edgeX = side === "source" ? sRect.x + sRect.width : sRect.x;
        const edgeY = sRect.y + sRect.height / 2;
        const activeGlyph = connectorGlyph && connectorGlyph.nodeId === card.id && connectorGlyph.side === side
          ? connectorGlyph
          : undefined;
        const cx = edgeX + (activeGlyph ? activeGlyph.dx : (side === "source" ? 22 : -22));
        const cy = edgeY + (activeGlyph ? activeGlyph.dy : 0);
        const color = activeGlyph?.hovered ? theme.text : theme.muted;

        ctx.save();
        ctx.fillStyle = theme.surface;
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(cx, cy, 11, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(cx - 4, cy);
        ctx.lineTo(cx + 4, cy);
        ctx.moveTo(cx, cy - 4);
        ctx.lineTo(cx, cy + 4);
        ctx.stroke();
        ctx.restore();
      };
      if (card.accepts) drawConnector("target");
      if (card.supplies) drawConnector("source");
    }
  }

  #drawLiveConnections(ctx: CanvasRenderingContext2D, frame: CanvasRenderFrame): void {
    const line = frame.liveConnection ?? frame.pendingConnection;
    if (!line) return;
    const { viewport, theme } = frame;
    const geom = computeBezierGeometry(line.sourceX, line.sourceY, line.targetX, line.targetY);
    const p0 = worldToScreen(viewport, line.sourceX, line.sourceY);
    const p1 = worldToScreen(viewport, geom.cp1x, geom.cp1y);
    const p2 = worldToScreen(viewport, geom.cp2x, geom.cp2y);
    const p3 = worldToScreen(viewport, line.targetX, line.targetY);

    ctx.save();
    ctx.strokeStyle = theme.accent;
    ctx.lineWidth = 1.85;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(p0.x, p0.y);
    ctx.bezierCurveTo(p1.x, p1.y, p2.x, p2.y, p3.x, p3.y);
    ctx.stroke();
    ctx.restore();
  }

  #drawMarquee(ctx: CanvasRenderingContext2D, frame: CanvasRenderFrame): void {
    const m = frame.marqueeScreen;
    if (!m || (m.width < 1 && m.height < 1)) return;
    const { theme } = frame;
    ctx.save();
    ctx.fillStyle = theme.accentSoft;
    ctx.strokeStyle = theme.accent;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.rect(Math.round(m.x) + 0.5, Math.round(m.y) + 0.5, Math.round(m.width), Math.round(m.height));
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  #drawSnapGuides(ctx: CanvasRenderingContext2D, frame: CanvasRenderFrame): void {
    const { snapGuides, viewport, dpr, theme } = frame;
    if (snapGuides.length === 0) return;
    const stroke = Math.max(1, Math.round(dpr)) / dpr;
    const align = (val: number) => Math.round((val - stroke / 2) * dpr) / dpr + stroke / 2;
    const overhang = 24;

    ctx.save();
    ctx.strokeStyle = theme.accent;
    ctx.globalAlpha = 0.82;
    ctx.lineWidth = stroke;
    ctx.lineCap = "butt";
    ctx.beginPath();
    for (const guide of snapGuides) {
      const vertical = guide.axis === "x";
      const coord = align(guide.coordinate * viewport.zoom + (vertical ? viewport.x : viewport.y));
      const start = guide.start * viewport.zoom + (vertical ? viewport.y : viewport.x) - overhang;
      const end = guide.end * viewport.zoom + (vertical ? viewport.y : viewport.x) + overhang;
      if (vertical) {
        ctx.moveTo(coord, start);
        ctx.lineTo(coord, end);
      } else {
        ctx.moveTo(start, coord);
        ctx.lineTo(end, coord);
      }
    }
    ctx.stroke();
    ctx.restore();
  }
}
