import { useSyncExternalStore } from "react";

let themeRevision = 0;
let observerStarted = false;
const listeners = new Set<() => void>();

type CheckerColors = { readonly base: string; readonly contrast: string };
type CheckerTokenSpec = {
  readonly baseVar?: string;
  readonly contrastVar?: string;
  readonly fallbackBase?: string;
  readonly fallbackContrast?: string;
};

const checkerColorCache = new Map<string, { readonly rev: number; readonly colors: CheckerColors }>();
const checkerTileCache = new Map<string, { readonly base: string; readonly contrast: string; readonly canvas: HTMLCanvasElement }>();

let cachedWaveRev = -1;
let cachedWaveColor: string | undefined;

let reducedMotionStarted = false;
let cachedReducedMotion = false;

const checkerSize = 6;
const checkerPatterns = new WeakMap<CanvasRenderingContext2D, {
  tile: HTMLCanvasElement;
  scaleX: number;
  scaleY: number;
  pattern: CanvasPattern;
}>();

function ensureObserver(): void {
  if (observerStarted || typeof document === "undefined" || typeof MutationObserver === "undefined") return;
  observerStarted = true;
  const observer = new MutationObserver(() => {
    themeRevision += 1;
    checkerColorCache.clear();
    cachedWaveRev = -1;
    for (const listener of listeners) listener();
  });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-theme-switching"] });
}

function subscribe(listener: () => void): () => void {
  ensureObserver();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function snapshot(): number {
  ensureObserver();
  return themeRevision;
}

/** Invalidate again when the animated theme reaches its final colors. */
export function usePreviewThemeRevision(): number {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** Cached checkerboard theme tokens (read at most once per theme change per token pair). */
export function readCheckerThemeColors(
  fallbackElement: Element,
  tokens: CheckerTokenSpec = {},
): CheckerColors {
  ensureObserver();
  const baseVar = tokens.baseVar ?? "--nle-media-bg";
  const contrastVar = tokens.contrastVar ?? "--nle-alpha-checker";
  const cacheKey = `${baseVar}\0${contrastVar}`;
  const cached = checkerColorCache.get(cacheKey);
  if (cached !== undefined && cached.rev === themeRevision) return cached.colors;
  const rootStyle = getComputedStyle(document.documentElement);
  let base = rootStyle.getPropertyValue(baseVar).trim();
  let contrast = rootStyle.getPropertyValue(contrastVar).trim();
  if (!base || !contrast) {
    const local = getComputedStyle(fallbackElement);
    if (!base) base = local.getPropertyValue(baseVar).trim();
    if (!contrast) contrast = local.getPropertyValue(contrastVar).trim();
  }
  const colors: CheckerColors = {
    base: base || (tokens.fallbackBase ?? ""),
    contrast: contrast || (tokens.fallbackContrast ?? ""),
  };
  checkerColorCache.set(cacheKey, { rev: themeRevision, colors });
  return colors;
}

/** Shared alpha checkerboard CanvasPattern for filmstrip & picture thumbnails. */
export function createTransparencyPattern(
  context: CanvasRenderingContext2D,
  element: HTMLCanvasElement,
  scaleX: number,
  scaleY: number,
  tokens?: CheckerTokenSpec,
): CanvasPattern | null {
  const { base, contrast } = readCheckerThemeColors(element, tokens);
  const key = `${tokens?.baseVar ?? "--nle-media-bg"}\0${tokens?.contrastVar ?? "--nle-alpha-checker"}`;
  let tile = checkerTileCache.get(key);
  if (tile?.base !== base || tile.contrast !== contrast) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = checkerSize * 2;
    const ctx = canvas.getContext("2d");
    if (ctx === null) return null;
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = contrast;
    ctx.fillRect(0, 0, checkerSize, checkerSize);
    ctx.fillRect(checkerSize, checkerSize, checkerSize, checkerSize);
    tile = { base, contrast, canvas };
    checkerTileCache.set(key, tile);
  }
  const cached = checkerPatterns.get(context);
  if (cached !== undefined && cached.tile === tile.canvas) {
    if (cached.scaleX !== scaleX || cached.scaleY !== scaleY) {
      cached.pattern.setTransform(new DOMMatrix([scaleX, 0, 0, scaleY, 0, 0]));
      cached.scaleX = scaleX;
      cached.scaleY = scaleY;
    }
    return cached.pattern;
  }
  const pattern = context.createPattern(tile.canvas, "repeat");
  if (pattern === null) return null;
  pattern.setTransform(new DOMMatrix([scaleX, 0, 0, scaleY, 0, 0]));
  checkerPatterns.set(context, { tile: tile.canvas, scaleX, scaleY, pattern });
  return pattern;
}

/** Cached resolved waveform fill color (read at most once per theme change). */
export function readWaveformColor(element: Element): string {
  ensureObserver();
  if (cachedWaveRev === themeRevision && cachedWaveColor !== undefined) return cachedWaveColor;
  const color = getComputedStyle(element).color;
  if (color) {
    cachedWaveRev = themeRevision;
    cachedWaveColor = color;
  }
  return color;
}

/** Cached prefers-reduced-motion query so hot draw paths never re-evaluate media queries. */
export function prefersReducedMotion(): boolean {
  if (!reducedMotionStarted && typeof window !== "undefined" && typeof window.matchMedia === "function") {
    reducedMotionStarted = true;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    cachedReducedMotion = query.matches;
    query.addEventListener?.("change", event => { cachedReducedMotion = event.matches; });
  }
  return cachedReducedMotion;
}
