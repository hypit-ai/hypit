export type ResolvedStudioLocale = "zh-CN" | "en";
export type StudioLocaleSetting = "system" | ResolvedStudioLocale;

export function readBrowserLanguages(): readonly string[] {
  if (typeof navigator === "undefined") return ["en"];
  if (Array.isArray(navigator.languages) && navigator.languages.length > 0) {
    return navigator.languages;
  }
  return navigator.language ? [navigator.language] : ["en"];
}

export function detectBrowserLocale(
  languages: readonly string[] = readBrowserLanguages(),
): ResolvedStudioLocale {
  for (const raw of languages) {
    const lower = raw.trim().toLowerCase().replace(/_/gu, "-");
    if (!lower) continue;
    if (lower.startsWith("zh")) return "zh-CN";
    if (lower.startsWith("en")) return "en";
  }
  return "en";
}

export function normalizeStudioLocaleSetting(raw: string | undefined | null): StudioLocaleSetting {
  if (!raw) return "system";
  const lower = raw.trim().toLowerCase().replace(/_/gu, "-");
  if (!lower || lower === "system" || lower === "auto") return "system";
  if (lower.startsWith("zh")) return "zh-CN";
  return "en";
}

export function resolveStudioLocale(
  setting: string | undefined | null,
  languages: readonly string[] = readBrowserLanguages(),
): ResolvedStudioLocale {
  const normalized = normalizeStudioLocaleSetting(setting);
  if (normalized === "system") return detectBrowserLocale(languages);
  return normalized;
}

/**
 * Label for the "Follow system" language option, written in the current system/browser
 * language so users can always recognize it regardless of the active UI language.
 */
export function systemLocaleLabel(
  compact = false,
  languages: readonly string[] = readBrowserLanguages(),
): string {
  const primary = (languages.find((item) => item.trim().length > 0) ?? "en")
    .trim()
    .toLowerCase()
    .replace(/_/gu, "-");
  if (
    primary === "zh-tw" ||
    primary === "zh-hk" ||
    primary === "zh-mo" ||
    primary.startsWith("zh-hant")
  ) {
    return compact ? "系統" : "跟隨系統";
  }
  if (primary.startsWith("zh")) return compact ? "系统" : "跟随系统";
  if (primary.startsWith("ja")) return compact ? "システム" : "システムに従う";
  if (primary.startsWith("ko")) return compact ? "시스템" : "시스템 설정 따름";
  if (primary.startsWith("es")) return compact ? "Sistema" : "Seguir al sistema";
  if (primary.startsWith("fr")) return compact ? "Système" : "Suivre le système";
  if (primary.startsWith("de")) return compact ? "System" : "Systemsprache";
  return compact ? "System" : "Follow system";
}
