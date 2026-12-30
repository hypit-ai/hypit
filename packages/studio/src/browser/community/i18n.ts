import { createNamespaceI18n } from "../shared/i18n.js";
import { communityEn } from "../shared/locales/community/en.js";

const communityI18n = createNamespaceI18n(communityEn, {
  "zh-CN": () => import("../shared/locales/community/zh-CN.js"),
  "zh-TW": () => import("../shared/locales/community/zh-TW.js"),
  ja: () => import("../shared/locales/community/ja.js"),
  ko: () => import("../shared/locales/community/ko.js"),
  es: () => import("../shared/locales/community/es.js"),
  fr: () => import("../shared/locales/community/fr.js"),
  de: () => import("../shared/locales/community/de.js"),
  pt: () => import("../shared/locales/community/pt.js"),
});

export type CommunityMessageKey = keyof typeof communityEn;
export const useCommunityT = communityI18n.useT;
export type CommunityT = ReturnType<typeof useCommunityT>;
