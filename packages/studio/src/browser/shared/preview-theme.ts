import { useSyncExternalStore } from "react";
import { registerGpuCacheInvalidator } from "./gpu-context-recovery.js";

let themeRevision = 0;
let observerStarted = false;
let transitionRaf = 0;
const listeners = new Set<() => void>();

type CheckerColors = { readonly base: string; readonly contrast: string };
type CheckerTokenSpec = {
  readonly baseVar?: string;
  readonly contrastVar?: string;
  readonly fallbackBase?: string;
  readonly fallbackContrast?: string;
};

const checkerColorCache = new Map<string, { readonly rev: number; readonly colors: CheckerColors }>();
const switchingCheckerCache = new Map<string, CheckerColors>();
let switchingCacheQueued = false;
const checkerTileCache = new Map<string, {
  base: string;
  contrast: string;
  readonly canvas: HTMLCanvasElement;
}>();

let cachedWaveRev = -1;
let cachedWaveColor: string | undefined;

let reducedMotionStarted = false;
let cachedReducedMotion = false;

const checkerSize = 6;
let checkerPatterns = new WeakMap<CanvasRenderingContext2D, {
  tile: HTMLCanvasElement;
  base: string;
  contrast: string;
  scaleX: number;
  scaleY: number;
  pattern: CanvasPattern;
}>();

/** Drop cached GPU-backed checkerboard `<canvas>` tiles & `CanvasPattern`s after GPU recovery. */
export function invalidatePreviewThemeSurfaces(): void {
  for (const tile of checkerTileCache.values()) {
    tile.canvas.width = 0;
    tile.canvas.height = 0;
  }
  checkerTileCache.clear();
  checkerPatterns = new WeakMap();
}

registerGpuCacheInvalidator(invalidatePreviewThemeSurfaces);

/** True while `applyStudioTheme` is actively animating `--studio-theme-weight` over 160ms. */
export function isStudioThemeSwitching(): boolean {
  return typeof document !== "undefined"
    && !prefersReducedMotion()
    && document.documentElement.hasAttribute("data-theme-switching");
}

function publishThemeFrame(): void {
  themeRevision += 1;
  checkerColorCache.clear();
  switchingCheckerCache.clear();
  cachedWaveRev = -1;
  for (const listener of listeners) listener();
}

function stepThemeTransition(): void {
  transitionRaf = 0;
  if (!isStudioThemeSwitching()) return;
  publishThemeFrame();
  transitionRaf = requestAnimationFrame(stepThemeTransition);
}

function ensureObserver(): void {
  if (observerStarted || typeof document === "undefined" || typeof MutationObserver === "undefined") return;
  observerStarted = true;
  const observer = new MutationObserver(() => {
    publishThemeFrame();
    if (isStudioThemeSwitching()) {
      if (transitionRaf === 0) transitionRaf = requestAnimationFrame(stepThemeTransition);
    } else if (transitionRaf !== 0) {
      cancelAnimationFrame(transitionRaf);
      transitionRaf = 0;
    }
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

/**
 * Subscribe to unified theme updates — fires on theme switch start, every animation frame
 * while `data-theme-switching` animates `--studio-theme-weight`, and on switch completion.
 */
export function usePreviewThemeRevision(): number {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/**
 * Resolve checkerboard theme tokens.
 * At rest, cached per `themeRevision`; during the 160ms `data-theme-switching` animation,
 * re-sampled live once per paint tick so Canvas checkerboards interpolate in lockstep with CSS.
 */
export function readCheckerThemeColors(
  fallbackElement: Element,
  tokens: CheckerTokenSpec = {},
): CheckerColors {
  ensureObserver();
  const baseVar = tokens.baseVar ?? "--alpha-checker-bg";
  const contrastVar = tokens.contrastVar ?? "--alpha-checker-tile";
  const cacheKey = `${baseVar}\0${contrastVar}`;
  const switching = isStudioThemeSwitching();
  if (switching) {
    const live = switchingCheckerCache.get(cacheKey);
    if (live !== undefined) return live;
  } else {
    const cached = checkerColorCache.get(cacheKey);
    if (cached !== undefined && cached.rev === themeRevision) return cached.colors;
  }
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
  if (switching) {
    switchingCheckerCache.set(cacheKey, colors);
    if (!switchingCacheQueued) {
      switchingCacheQueued = true;
      queueMicrotask(() => {
        switchingCacheQueued = false;
        switchingCheckerCache.clear();
      });
    }
  } else {
    checkerColorCache.set(cacheKey, { rev: themeRevision, colors });
  }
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
  const key = `${tokens?.baseVar ?? "--alpha-checker-bg"}\0${tokens?.contrastVar ?? "--alpha-checker-tile"}`;
  let tile = checkerTileCache.get(key);
  if (tile === undefined || tile.base !== base || tile.contrast !== contrast) {
    const canvas = tile?.canvas ?? document.createElement("canvas");
    if (canvas.width !== checkerSize * 2) canvas.width = checkerSize * 2;
    if (canvas.height !== checkerSize * 2) canvas.height = checkerSize * 2;
    const ctx = canvas.getContext("2d");
    if (ctx === null) return null;
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = contrast;
    ctx.fillRect(0, 0, checkerSize, checkerSize);
    ctx.fillRect(checkerSize, checkerSize, checkerSize, checkerSize);
    if (tile === undefined) {
      tile = { base, contrast, canvas };
      checkerTileCache.set(key, tile);
    } else {
      tile.base = base;
      tile.contrast = contrast;
    }
  }
  const cached = checkerPatterns.get(context);
  if (cached !== undefined && cached.tile === tile.canvas && cached.base === base && cached.contrast === contrast) {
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
  checkerPatterns.set(context, { tile: tile.canvas, base, contrast, scaleX, scaleY, pattern });
  return pattern;
}

/** Cached resolved waveform fill color (sampled live during 160ms theme switches, cached at rest). */
export function readWaveformColor(element: Element): string {
  ensureObserver();
  const switching = isStudioThemeSwitching();
  if (!switching && cachedWaveRev === themeRevision && cachedWaveColor !== undefined) return cachedWaveColor;
  const color = getComputedStyle(element).color;
  if (color && !switching) {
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
