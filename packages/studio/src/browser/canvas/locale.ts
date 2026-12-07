import { detectBrowserLocale } from "../locale.js";

let activeLocale = typeof document !== "undefined" && document.documentElement.lang
  ? document.documentElement.lang
  : detectBrowserLocale();

export let zh = /^zh\b/i.test(activeLocale);

export function setCanvasLocale(locale: string): void {
  activeLocale = locale;
  zh = /^zh\b/i.test(locale);
}

export function getCanvasLocale(): string {
  return activeLocale;
}

export const t = (en: string, cn: string) => zh ? cn : en;
