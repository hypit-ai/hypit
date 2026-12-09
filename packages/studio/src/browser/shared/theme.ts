export type ResolvedStudioTheme = "light" | "dark";

const storageKey = "hypit:theme";
const themeWeight = "--studio-theme-weight";

let themeAnimation: Animation | undefined;
let releaseThemeSwitch: number | undefined;

function resumeControlTransitions(root: HTMLElement): void {
  // Paint the final colors before restoring individual controls' hover transitions.
  releaseThemeSwitch = requestAnimationFrame(() => {
    releaseThemeSwitch = requestAnimationFrame(() => {
      releaseThemeSwitch = undefined;
      root.removeAttribute("data-theme-switching");
    });
  });
}

export function readCachedResolvedTheme(): ResolvedStudioTheme {
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved === "light" || saved === "dark") return saved;
  } catch { /* ignore storage errors */ }
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

/**
 * Applies `resolvedTheme` to `document.documentElement` using the unified
 * `--studio-theme-weight` transition protocol:
 * - Suppresses per-control CSS hover transitions via `data-theme-switching` so
 *   headers, timeline tabs, dropdowns, and inputs never lag behind panels.
 * - Smoothly animates `--studio-theme-weight` (0% <-> 100%) in lockstep over 160ms
 *   when `animate` is true and reduced-motion is off.
 */
export function applyStudioTheme(
  value: ResolvedStudioTheme,
  options: { readonly animate: boolean } = { animate: true },
): void {
  const root = document.documentElement;
  const current = root.dataset.theme;
  try {
    localStorage.setItem(storageKey, value);
  } catch { /* ignore storage errors */ }

  if (current === value && themeAnimation === undefined) return;

  const reduced = typeof matchMedia === "function"
    && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const smooth = options.animate
    && !reduced
    && document.visibilityState === "visible"
    && typeof CSS !== "undefined"
    && typeof CSS.registerProperty === "function";
  const from = smooth ? getComputedStyle(root).getPropertyValue(themeWeight).trim() : undefined;
  const to = value === "dark" ? "100%" : "0%";

  root.setAttribute("data-theme-switching", "");
  themeAnimation?.cancel();
  themeAnimation = undefined;
  if (releaseThemeSwitch !== undefined) {
    cancelAnimationFrame(releaseThemeSwitch);
    releaseThemeSwitch = undefined;
  }

  root.dataset.theme = value;

  if (from && from !== to) {
    const animation = root.animate(
      [{ [themeWeight]: from }, { [themeWeight]: to }],
      { duration: 160, easing: "ease-in-out", fill: "both" },
    );
    themeAnimation = animation;
    void animation.finished.then(
      () => {
        if (themeAnimation !== animation) return;
        themeAnimation = undefined;
        animation.cancel();
        resumeControlTransitions(root);
      },
      () => {
        // Interrupted by a newer theme change which owns cleanup.
      },
    );
  } else {
    resumeControlTransitions(root);
  }
}
