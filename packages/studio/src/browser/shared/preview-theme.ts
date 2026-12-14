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

/** Notify all Canvas/Timeline/preview theme subscribers that computed theme tokens updated (e.g. during or at the end of a theme transition). */
export function notifyPreviewThemeUpdated(): void {
  themeRevision += 1;
  checkerColorCache.clear();
  cachedWaveRev = -1;
  for (const listener of listeners) listener();
}

/** Subscribe to computed theme token revisions (used by Canvas, TimelineCanvas, and tests). */
export function subscribePreviewThemeRevision(listener: () => void): () => void {
  ensureObserver();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Current computed theme revision counter. */
export function getPreviewThemeRevision(): number {
  ensureObserver();
  return themeRevision;
}

function ensureObserver(): void {
  if (observerStarted || typeof document === "undefined" || typeof MutationObserver === "undefined") return;
  observerStarted = true;
  const observer = new MutationObserver(() => {
    notifyPreviewThemeUpdated();
  });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
}

/** Shared singleton subscription to `document.documentElement[data-theme]` and `--studio-theme-weight` transition updates. */
export function usePreviewThemeRevision(): number {
  return useSyncExternalStore(subscribePreviewThemeRevision, getPreviewThemeRevision, getPreviewThemeRevision);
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
  const pattern = context.createPattern(tile.canvas, "repeat");
  if (pattern === null) return null;
  pattern.setTransform(new DOMMatrix([scaleX, 0, 0, scaleY, 0, 0]));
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
