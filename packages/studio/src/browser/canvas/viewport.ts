/**
 * Viewport placement. Every programmatic move keeps its target inside a safe area (80px top and bottom, 100px at the sides)
 * and eases with outCubic (240ms by default).
 */
import type { CanvasCameraStore, CanvasViewport } from "./canvas-camera.js";

export type Rect = { x: number; y: number; width: number; height: number };
export const minZoom = 0.08, maxZoom = 8, zoomStep = 1.2;
export const clampZoom = (zoom: number) => Math.min(maxZoom, Math.max(minZoom, zoom));

/** The soft curve: x = 1.6t³ − 1.8t² + 1.2t solved for t, then y = smoothstep(t). It equals cubic-bezier(.4,0,.2,1). */
export function softEase(progress: number) {
  if (progress <= 0) return 0;
  if (progress >= 1) return 1;
  let t = progress;
  for (let index = 0; index < 4; index++) t -= (((1.6 * t - 1.8) * t + 1.2) * t - progress) / ((4.8 * t - 3.6) * t + 1.2);
  return t * t * (3 - 2 * t);
}
const outCubic = (progress: number) => progress <= 0 ? 0 : progress >= 1 ? 1 : 1 - (1 - progress) ** 3;
const reducedMotion = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
    : false;
export const moveOptions = (instant = false) => ({
  duration: instant || reducedMotion() ? 0 : 240,
  ease: outCubic,
  interpolate: "linear" as const,
});

/** The content insets narrow together when the canvas is too slim to keep 100px on both sides and 100px of content. */
export function safeArea(width: number, height: number, bottomReserve = 0): Rect {
  const available = width, content = Math.min(100, available), spare = Math.max(0, available - content), scale = Math.min(1, spare / 200);
  const left = 100 * scale, right = 100 * scale, top = 80;
  const maxExtra = Math.max(0, height - top - 80 - 180);
  const bottom = 80 + Math.min(Math.max(0, bottomReserve), maxExtra);
  return { x: left, y: top, width: Math.max(1, width - left - right), height: Math.max(1, height - top - bottom) };
}

const screenRect = (rect: Rect, viewport: CanvasViewport) => ({
  left: rect.x * viewport.zoom + viewport.x,
  right: (rect.x + rect.width) * viewport.zoom + viewport.x,
  top: rect.y * viewport.zoom + viewport.y,
  bottom: (rect.y + rect.height) * viewport.zoom + viewport.y,
});
const fitZoom = (area: Rect, target: Rect, limit = Infinity) => clampZoom(Math.min(area.width / target.width, area.height / target.height, limit));
const same = (a: CanvasViewport, b: CanvasViewport) => Math.abs(a.x - b.x) <= 0.5 && Math.abs(a.y - b.y) <= 0.5 && Math.abs(a.zoom - b.zoom) <= 1e-6;
export const union = (a: Rect, b: Rect): Rect => {
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
};

function inside(target: Rect, area: Rect, viewport: CanvasViewport) {
  const box = screenRect(target, viewport);
  return box.left >= area.x - 0.5 && box.right <= area.x + area.width + 0.5 && box.top >= area.y - 0.5 && box.bottom <= area.y + area.height + 0.5;
}
function centre(target: Rect, area: Rect, zoom: number): CanvasViewport {
  return { x: area.x + area.width / 2 - (target.x + target.width / 2) * zoom, y: area.y + area.height / 2 - (target.y + target.height / 2) * zoom, zoom };
}
/** Moves just far enough that `target` fits inside `area` at `zoom`. */
function nudge(target: Rect, area: Rect, viewport: CanvasViewport, zoom: number): CanvasViewport {
  const box = screenRect(target, { ...viewport, zoom });
  let { x, y } = viewport;
  if (box.left < area.x) x += area.x - box.left;
  if (box.right > area.x + area.width) x -= box.right - (area.x + area.width);
  if (box.top < area.y) y += area.y - box.top;
  if (box.bottom > area.y + area.height) y -= box.bottom - (area.y + area.height);
  return { x, y, zoom };
}
/** Like `nudge`, but a target larger than `area` is centred on that axis instead. */
function nudgeOrCentre(target: Rect, area: Rect, viewport: CanvasViewport): CanvasViewport {
  const box = screenRect(target, viewport);
  const axis = (start: number, end: number, from: number, to: number) => {
    if (end - start > to - from) return from + (to - from) / 2 - (start + (end - start) / 2);
    return start < from ? from - start : end > to ? to - end : 0;
  };
  return {
    x: viewport.x + axis(box.left, box.right, area.x, area.x + area.width),
    y: viewport.y + axis(box.top, box.bottom, area.y, area.y + area.height),
    zoom: viewport.zoom,
  };
}
const result = (next: CanvasViewport, current: CanvasViewport) => same(next, current) ? undefined : next;

/** The canvas rectangle that the safe area shows now. */
export function visibleCanvas(viewport: CanvasViewport, area: Rect): Rect {
  return { x: (area.x - viewport.x) / viewport.zoom, y: (area.y - viewport.y) / viewport.zoom, width: area.width / viewport.zoom, height: area.height / viewport.zoom };
}

/** New content: keep user's current zoom whenever possible; only gently pan if outside the safe area. */
export function incrementalFit(target: Rect, _origin: Rect, area: Rect, viewport: CanvasViewport) {
  if (inside(target, area, viewport)) return undefined;
  const maxFitZoom = fitZoom(area, target, viewport.zoom);
  const zoom = Math.min(viewport.zoom, maxFitZoom);
  const next = zoom < viewport.zoom
    ? centre(target, area, zoom)
    : nudgeOrCentre(target, area, viewport);
  return result(next, viewport);
}

/** Place the first node 100px above the centre when the safe area has room. */
function firstContent(target: Rect, area: Rect, viewport: CanvasViewport) {
  const inner = { x: area.x + area.width * 0.05, y: area.y + area.height * 0.05, width: area.width * 0.9, height: area.height * 0.9 };
  const zoom = Math.min(viewport.zoom, fitZoom(area, target));
  const placed = centre(target, inner, zoom);
  return result(nudge(target, area, { ...placed, y: placed.y - 100 }, zoom), viewport);
}

/** Locating content: centre it at the current zoom, raised to 50% at least, unless it needs less to fit. */
export function locateContent(target: Rect, area: Rect, viewport: CanvasViewport) {
  const zoom = Math.min(clampZoom(Math.max(viewport.zoom, 0.5)), fitZoom(area, target));
  return result(centre(target, area, zoom), viewport);
}

/** Zooms so that the canvas point under `point` (screen coordinates in the canvas) stays put. */
export function zoomAround(viewport: CanvasViewport, point: { x: number; y: number }, zoom: number): CanvasViewport {
  const next = clampZoom(zoom);
  if (next === viewport.zoom) return viewport;
  const ratio = next / viewport.zoom;
  return { x: point.x - (point.x - viewport.x) * ratio, y: point.y - (point.y - viewport.y) * ratio, zoom: next };
}

/** Viewport commands for one canvas backed by `CanvasCameraStore`. */
export function viewportCommands(camera: CanvasCameraStore) {
  const area = (bottomReserve = 0) => {
    const { width, height } = camera.getSurfaceSize();
    return width > 0 && height > 0 ? safeArea(width, height, bottomReserve) : undefined;
  };
  const centrePoint = () => {
    const { width, height } = camera.getSurfaceSize();
    return { x: width / 2, y: height / 2 };
  };
  const rect = (ids: readonly string[]) => {
    const boxes = ids.flatMap(id => {
      const box = camera.getCardBox(id);
      return box && box.width > 0 && box.height > 0 ? [{ x: box.x, y: box.y, width: box.width, height: box.height }] : [];
    });
    return boxes.length ? boxes.reduce(union) : undefined;
  };
  const move = (next: CanvasViewport | undefined, instant = false) => {
    if (next) void camera.setViewport(next, moveOptions(instant));
    return Boolean(next);
  };
  const view = () => camera.getViewport();
  return {
    rect,
    /** The canvas rectangle in view now, used as the origin of a later `reveal`. */
    origin() {
      const current = view(), safe = area();
      return current && safe ? visibleCanvas(current, safe) : undefined;
    },
    zoomTo(zoom: number, point = centrePoint()) {
      const current = view();
      return current ? move(zoomAround(current, point, zoom)) : false;
    },
    zoomBy(factor: number) {
      const current = view();
      return current ? move(zoomAround(current, centrePoint(), current.zoom * factor)) : false;
    },
    fit(ids: readonly string[], instant = false) {
      const current = view(), safe = area(), target = rect(ids);
      return current && safe && target ? move(locateContent(target, safe, current), instant) : false;
    },
    /** New content: keep current zoom and only pan gently if outside the safe area. */
    reveal(ids: readonly string[], origin?: Rect, firstOnCanvas = false, bottomReserve = 0) {
      const current = view(), safe = area(bottomReserve), target = rect(ids);
      if (!current || !safe || !target) return false;
      if (firstOnCanvas) return move(firstContent(target, safe, current));
      return move(incrementalFit(target, origin ?? visibleCanvas(current, safe), safe, current));
    },
    locate(ids: readonly string[], bottomReserve = 0) {
      const current = view(), safe = area(bottomReserve), target = rect(ids);
      return current && safe && target ? move(locateContent(target, safe, current)) : false;
    },
  };
}
export type ViewportCommands = ReturnType<typeof viewportCommands>;
