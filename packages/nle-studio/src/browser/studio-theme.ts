export type StudioTheme = "light" | "dark";

const storageKey = "hypit:theme";
const themeWeight = "--studio-theme-weight";
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const listeners = new Set<() => void>();

function readStoredTheme(): StudioTheme {
  try {
    const value = localStorage.getItem(storageKey);
    if (value === "dark") return value;
  } catch { /* The current window can still change its appearance. */ }
  return "light";
}

let preference = readStoredTheme();
let themeAnimation: Animation | undefined;
let releaseThemeSwitch: number | undefined;

function applyTheme(): void {
  document.documentElement.dataset.theme = preference;
}

function resumeControlTransitions(root: HTMLElement): void {
  // Paint the final colors before restoring the controls' own transitions.
  releaseThemeSwitch = requestAnimationFrame(() => {
    releaseThemeSwitch = requestAnimationFrame(() => {
      releaseThemeSwitch = undefined;
      root.removeAttribute("data-theme-switching");
    });
  });
}

function updateTheme(value: StudioTheme): void {
  if (value === preference) return;
  const root = document.documentElement;
  const smooth = !reducedMotion.matches && document.visibilityState === "visible"
    && typeof CSS.registerProperty === "function";
  const from = smooth ? getComputedStyle(root).getPropertyValue(themeWeight) : undefined;
  const to = value === "dark" ? "100%" : "0%";
  root.setAttribute("data-theme-switching", "");
  themeAnimation?.cancel();
  themeAnimation = undefined;
  if (releaseThemeSwitch !== undefined) {
    cancelAnimationFrame(releaseThemeSwitch);
    releaseThemeSwitch = undefined;
  }
  preference = value;
  applyTheme();
  if (from !== undefined && from !== to) {
    const animation = root.animate([{ [themeWeight]: from }, { [themeWeight]: to }],
      { duration: 160, easing: "ease-in-out", fill: "both" });
    themeAnimation = animation;
    void animation.finished.then(() => {
      if (themeAnimation !== animation) return;
      themeAnimation = undefined;
      animation.cancel();
      resumeControlTransitions(root);
    }, () => { /* A new theme selection retargets the fade from its visible value. */ });
  } else {
    resumeControlTransitions(root);
  }
  listeners.forEach(listener => listener());
}

export function initializeStudioTheme(): void {
  applyTheme();
  window.addEventListener("storage", event => {
    if (event.key === storageKey || event.key === null) updateTheme(readStoredTheme());
  });
}

export function getStudioTheme(): StudioTheme {
  return preference;
}

export function subscribeStudioTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function setStudioTheme(value: StudioTheme): void {
  updateTheme(value);
  try {
    localStorage.setItem(storageKey, value);
  } catch { /* The current appearance has already been applied. */ }
}
