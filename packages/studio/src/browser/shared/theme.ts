export type ResolvedStudioTheme = "light" | "dark";

export const STUDIO_THEME_TRANSITION_MS = 160;
export const STUDIO_THEME_TRANSITION_EASING = "ease-in-out";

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
  options: { readonly animate: boolean; readonly durationMs?: number } = { animate: true },
): void {
  const root = document.documentElement;
  const current = root.dataset.theme;
  if (current === value && themeAnimation === undefined) return;

  const durationMs = options.durationMs !== undefined && Number.isFinite(options.durationMs)
    ? Math.max(0, options.durationMs)
    : STUDIO_THEME_TRANSITION_MS;
  const reduced = typeof matchMedia === "function"
    && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const smooth = options.animate
    && durationMs > 0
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
      { duration: durationMs, easing: STUDIO_THEME_TRANSITION_EASING, fill: "both" },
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
