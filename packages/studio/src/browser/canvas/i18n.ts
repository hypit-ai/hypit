import { createNamespaceI18n } from "../shared/i18n.js";
import { canvasEn } from "../shared/locales/canvas/en.js";

const canvasI18n = createNamespaceI18n(canvasEn, {
  "zh-CN": () => import("../shared/locales/canvas/zh-CN.js"),
  "zh-TW": () => import("../shared/locales/canvas/zh-TW.js"),
  ja: () => import("../shared/locales/canvas/ja.js"),
  ko: () => import("../shared/locales/canvas/ko.js"),
  es: () => import("../shared/locales/canvas/es.js"),
  fr: () => import("../shared/locales/canvas/fr.js"),
  de: () => import("../shared/locales/canvas/de.js"),
  pt: () => import("../shared/locales/canvas/pt.js"),
});

export type CanvasMessageKey = keyof typeof canvasEn;
export const canvasT = canvasI18n.t;
export const canvasPlural = canvasI18n.plural;
export const useCanvasT = canvasI18n.useT;
export const ensureCanvasLocaleLoaded = canvasI18n.ensureLoaded;
