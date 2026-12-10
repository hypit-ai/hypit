import { useSyncExternalStore } from "react";

let themeRevision = 0;
let observerStarted = false;
const listeners = new Set<() => void>();

let cachedCheckerRev = -1;
let cachedCheckerColors: { readonly base: string; readonly contrast: string } | undefined;

let cachedWaveRev = -1;
let cachedWaveColor: string | undefined;

let reducedMotionStarted = false;
let cachedReducedMotion = false;

function ensureObserver(): void {
  if (observerStarted || typeof document === "undefined" || typeof MutationObserver === "undefined") return;
  observerStarted = true;
  const observer = new MutationObserver(() => {
    themeRevision += 1;
    cachedCheckerRev = -1;
    cachedWaveRev = -1;
    for (const listener of listeners) listener();
  });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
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

/** Shared singleton subscription to `document.documentElement[data-theme]` changes. */
export function usePreviewThemeRevision(): number {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** Cached checkerboard theme tokens (read at most once per theme change). */
export function readCheckerThemeColors(fallbackElement: Element): { readonly base: string; readonly contrast: string } {
  ensureObserver();
  if (cachedCheckerRev === themeRevision && cachedCheckerColors !== undefined) return cachedCheckerColors;
  const style = getComputedStyle(document.documentElement);
  let base = style.getPropertyValue("--nle-media-bg").trim();
  let contrast = style.getPropertyValue("--nle-alpha-checker").trim();
  if (!base || !contrast) {
    const local = getComputedStyle(fallbackElement);
    if (!base) base = local.getPropertyValue("--nle-media-bg").trim();
    if (!contrast) contrast = local.getPropertyValue("--nle-alpha-checker").trim();
  }
  cachedCheckerRev = themeRevision;
  cachedCheckerColors = { base, contrast };
  return cachedCheckerColors;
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
