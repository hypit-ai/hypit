const storageKey = "hypit:nle:locale";
const listeners = new Set<() => void>();
const launchLocale = new URLSearchParams(location.search).get("lang");

function normalize(value: string | null): string | undefined {
  if (value === null) return undefined;
  try { return new Intl.Locale(value).baseName; }
  catch { return undefined; }
}

function readStoredLocale(): string | undefined {
  try { return normalize(localStorage.getItem(storageKey)); }
  catch { return undefined; }
}

const defaultLocale = document.documentElement.lang
  || (typeof navigator !== "undefined" && /^zh\b/i.test(navigator.language) ? "zh-CN" : "en");
let locale = normalize(launchLocale) ?? readStoredLocale() ?? defaultLocale;

function updateLocale(value: string): void {
  if (value === locale) return;
  locale = value;
  document.documentElement.lang = value;
  listeners.forEach(listener => listener());
}

export function initializeStudioLocale(): void {
  document.documentElement.lang = locale;
  window.addEventListener("storage", event => {
    if (event.key === storageKey || event.key === null) {
      const explicit = new URLSearchParams(location.search).get("lang");
      updateLocale(normalize(explicit) ?? readStoredLocale() ?? defaultLocale);
    }
  });
}

export function getStudioLocale(): string {
  return locale;
}

export function subscribeStudioLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function syncStudioLocale(value: string): void {
  const normalized = normalize(value);
  if (normalized === undefined) return;
  updateLocale(normalized);
}

export function setStudioLocale(value: string): void {
  if (value !== "zh-CN" && value !== "en") return;
  updateLocale(value);
  const url = new URL(location.href);
  if (url.searchParams.has("lang")) {
    url.searchParams.set("lang", value);
    history.replaceState(history.state, "", url);
  }
  try { localStorage.setItem(storageKey, value); }
  catch { /* The current window already uses the selected language. */ }
}

export function studioText(chinese: string, english: string): string {
  return /^en(?:-|$)/i.test(locale) ? english : chinese;
}
