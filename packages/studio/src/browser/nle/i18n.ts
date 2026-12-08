import { createNamespaceI18n } from "../shared/i18n.js";
import { nleEn } from "../shared/locales/nle/en.js";

const nleI18n = createNamespaceI18n(nleEn, {
  "zh-CN": () => import("../shared/locales/nle/zh-CN.js"),
  "zh-TW": () => import("../shared/locales/nle/zh-TW.js"),
  ja: () => import("../shared/locales/nle/ja.js"),
  ko: () => import("../shared/locales/nle/ko.js"),
  es: () => import("../shared/locales/nle/es.js"),
  fr: () => import("../shared/locales/nle/fr.js"),
  de: () => import("../shared/locales/nle/de.js"),
  pt: () => import("../shared/locales/nle/pt.js"),
});

export type NleMessageKey = keyof typeof nleEn;
export const nleT = nleI18n.t;
export const nlePlural = nleI18n.plural;
export const useNleT = nleI18n.useT;
export const ensureNleLocaleLoaded = nleI18n.ensureLoaded;
