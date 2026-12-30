import type { HypitComponentLocalization } from "./types.js";

/** Canonical BCP-47 locales shipped by Hypit Studio and standard libraries. */
export const supportedLocales = [
  "zh-CN",
  "zh-TW",
  "ja",
  "ko",
  "es",
  "fr",
  "de",
  "pt",
  "en",
] as const;

export type SupportedLocale = (typeof supportedLocales)[number];

/** User locale setting owned by ApplicationHost: an explicit supported locale or `"system"`. */
export type LocalePreference = SupportedLocale | "system";

export type LocaleMetadata = {
  readonly code: SupportedLocale;
  readonly nativeName: string;
  readonly englishName: string;
};

export const localeMetadata: Readonly<Record<SupportedLocale, LocaleMetadata>> = {
  "zh-CN": { code: "zh-CN", nativeName: "简体中文", englishName: "Simplified Chinese" },
  "zh-TW": { code: "zh-TW", nativeName: "繁體中文", englishName: "Traditional Chinese" },
  en: { code: "en", nativeName: "English", englishName: "English" },
  ja: { code: "ja", nativeName: "日本語", englishName: "Japanese" },
  ko: { code: "ko", nativeName: "한국어", englishName: "Korean" },
  es: { code: "es", nativeName: "Español", englishName: "Spanish" },
  fr: { code: "fr", nativeName: "Français", englishName: "French" },
  de: { code: "de", nativeName: "Deutsch", englishName: "German" },
  pt: { code: "pt", nativeName: "Português", englishName: "Portuguese" },
};

/**
 * Author-supplied localized text: either a single literal string (used as-is across locales)
 * or an inline BCP-47 locale map (e.g. `{ "zh-CN": "宽度", en: "Width", ja: "幅" }`).
 */
export type LocalizedText = string | Readonly<Record<string, string>>;

/** Reference to a key in a package's `localization.messages` table with a fallback string or map. */
export type LocalizedMessageRef = {
  readonly kind: "hypit.message";
  readonly key: string;
  readonly fallback: LocalizedText;
};

/** Any author-facing label accepted by Hypit SDK schemas and descriptors. */
export type LocalizedLabel = LocalizedText | LocalizedMessageRef;

export function msg(key: string, fallback: LocalizedText): LocalizedMessageRef {
  return { kind: "hypit.message", key, fallback };
}

export function isLocalizedMessageRef(value: unknown): value is LocalizedMessageRef {
  return value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && (value as { readonly kind?: unknown }).kind === "hypit.message"
    && typeof (value as { readonly key?: unknown }).key === "string"
    && (value as { readonly key: string }).key.trim().length > 0
    && "fallback" in value;
}

/** Canonicalizes a BCP-47 locale tag via `Intl.Locale`, returning `undefined` when invalid. */
export function normalizeLocaleTag(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  try {
    return new Intl.Locale(trimmed).baseName;
  } catch {
    return undefined;
  }
}

export function isValidLocaleTag(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return new Intl.Locale(value).baseName === value;
  } catch {
    return false;
  }
}

const traditionalChineseRegions = new Set(["TW", "HK", "MO"]);
const simplifiedChineseRegions = new Set(["CN", "SG", "MY"]);

function chineseScriptGroup(tag: string): "hans" | "hant" | undefined {
  try {
    const parsed = new Intl.Locale(tag);
    if (parsed.language !== "zh") return undefined;
    if (parsed.script === "Hant") return "hant";
    if (parsed.script === "Hans") return "hans";
    if (parsed.region !== undefined) {
      if (traditionalChineseRegions.has(parsed.region)) return "hant";
      if (simplifiedChineseRegions.has(parsed.region)) return "hans";
    }
    return "hans";
  } catch {
    return undefined;
  }
}

function languageSubtag(tag: string): string | undefined {
  try {
    return new Intl.Locale(tag).language;
  } catch {
    return undefined;
  }
}

function pushUnique(target: string[], candidate: string | undefined): void {
  if (candidate !== undefined && candidate.length > 0 && !target.includes(candidate)) {
    target.push(candidate);
  }
}

/**
 * Expands one requested BCP-47 locale into its ordered negotiation candidates:
 * 1. Exact tag & progressive subtag truncation (`zh-Hans-CN` → `zh-Hans` → `zh`, `pt-BR` → `pt`);
 * 2. Script/region family peers (`zh-HK`/`zh-MO`/`zh-Hant` → `zh-TW`, `zh-SG`/`zh-Hans`/`zh` → `zh-CN`);
 * 3. Chinese mutual bridge (`zh-TW` ↔ `zh-CN`) before falling back to English.
 */
function expandRequestedTag(raw: string): readonly string[] {
  const normalized = normalizeLocaleTag(raw);
  if (normalized === undefined) return [];
  const candidates: string[] = [];
  pushUnique(candidates, normalized);

  const zhGroup = chineseScriptGroup(normalized);
  if (zhGroup === "hant") {
    pushUnique(candidates, "zh-TW");
    pushUnique(candidates, "zh-Hant");
    pushUnique(candidates, "zh-HK");
    pushUnique(candidates, "zh-MO");
    // Bridge Traditional Chinese to Simplified Chinese before falling back to English.
    pushUnique(candidates, "zh-CN");
    pushUnique(candidates, "zh-Hans");
    pushUnique(candidates, "zh");
    return candidates;
  }
  if (zhGroup === "hans") {
    pushUnique(candidates, "zh-CN");
    pushUnique(candidates, "zh-Hans");
    pushUnique(candidates, "zh");
    // Bridge Simplified Chinese to Traditional Chinese if a package only ships Traditional Chinese.
    pushUnique(candidates, "zh-TW");
    pushUnique(candidates, "zh-Hant");
    return candidates;
  }

  const parts = normalized.split("-");
  while (parts.length > 1) {
    parts.pop();
    pushUnique(candidates, parts.join("-"));
  }
  return candidates;
}

/**
 * Negotiates the best matching locale key from `available` using Hypit's 4-tier fallback protocol:
 * 1. Exact match & subtag truncation;
 * 2. Language/script family match (including `zh-TW` ↔ `zh-CN` bridge and same-language regional match);
 * 3. Canonical English (`en` / `en-*`) pivot when available;
 * 4. `defaultLocale` (when provided and available), else `undefined`.
 */
export function negotiateLocale(
  requested: string | readonly string[] | undefined,
  available: readonly string[],
  defaultLocale?: string,
): string | undefined {
  if (available.length === 0) return undefined;

  const byCanonical = new Map<string, string>();
  const byLanguage = new Map<string, string>();
  for (const entry of available) {
    const canonical = normalizeLocaleTag(entry) ?? entry;
    if (!byCanonical.has(canonical)) byCanonical.set(canonical, entry);
    const lang = languageSubtag(canonical);
    if (lang !== undefined && !byLanguage.has(lang)) byLanguage.set(lang, entry);
  }

  const requestedList = requested === undefined
    ? []
    : typeof requested === "string"
      ? [requested]
      : requested;

  // Tiers 1 & 2: exact, subtag truncation, script/region peers, Chinese bridge, and same-language peer.
  for (const item of requestedList) {
    const expanded = expandRequestedTag(item);
    for (const candidate of expanded) {
      const hit = byCanonical.get(candidate);
      if (hit !== undefined) return hit;
    }
    const normalized = normalizeLocaleTag(item);
    if (normalized !== undefined) {
      const lang = languageSubtag(normalized);
      if (lang !== undefined && lang !== "zh") {
        const peer = byLanguage.get(lang);
        if (peer !== undefined) return peer;
      }
    }
  }

  // Tier 3: English pivot when present in the dictionary.
  const english = byCanonical.get("en") ?? byLanguage.get("en");
  if (english !== undefined) return english;

  // Tier 4: explicit defaultLocale.
  if (defaultLocale !== undefined) {
    for (const candidate of expandRequestedTag(defaultLocale)) {
      const hit = byCanonical.get(candidate);
      if (hit !== undefined) return hit;
    }
  }

  return undefined;
}

/**
 * Validates and canonicalizes a persisted or API-supplied locale preference.
 * Accepts `"system"` or any BCP-47 tag that maps to one of Hypit's 9 supported locales.
 */
export function parseLocalePreference(value: unknown): LocalePreference | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.toLowerCase() === "system") return "system";
  const normalized = normalizeLocaleTag(trimmed);
  if (normalized === undefined) return undefined;
  const lang = languageSubtag(normalized);
  if (lang === undefined) return undefined;
  // Only match supported language families — do not coerce e.g. "ru" into "en" when validating an explicit setting.
  if (lang === "zh") {
    return chineseScriptGroup(normalized) === "hant" ? "zh-TW" : "zh-CN";
  }
  const supported = supportedLocales.find(code => code === lang);
  return supported;
}

/**
 * Resolves a user locale preference (`"system"` or explicit locale) into one of the 9 supported locales.
 */
export function resolveSupportedLocale(
  preference: LocalePreference | string | undefined,
  systemLanguages?: readonly string[],
  fallback: SupportedLocale = "en",
): SupportedLocale {
  if (preference !== undefined && preference !== "system") {
    const parsed = parseLocalePreference(preference);
    if (parsed !== undefined && parsed !== "system") return parsed;
    const negotiated = negotiateLocale(preference, supportedLocales, fallback);
    if (negotiated !== undefined) return negotiated as SupportedLocale;
  }
  if (systemLanguages !== undefined && systemLanguages.length > 0) {
    const negotiated = negotiateLocale(systemLanguages, supportedLocales, fallback);
    if (negotiated !== undefined) return negotiated as SupportedLocale;
  }
  return fallback;
}

/**
 * Resolves a key from a locale-keyed dictionary (`messages[locale][key]`) using the 4-tier fallback protocol,
 * skipping locales that do not contain the requested key.
 */
export function resolveDictionaryMessage(
  messages: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined,
  locale: string | readonly string[] | undefined,
  key: string,
  fallback: string,
  defaultLocale?: string,
): string {
  if (messages === undefined) return fallback;
  const availableWithKey: string[] = [];
  for (const [tag, table] of Object.entries(messages)) {
    if (table !== undefined && Object.hasOwn(table, key)) {
      availableWithKey.push(tag);
    }
  }
  if (availableWithKey.length === 0) return fallback;
  const matched = negotiateLocale(locale, availableWithKey, defaultLocale);
  if (matched !== undefined) return messages[matched]![key]!;
  return messages[availableWithKey[0]!]![key] ?? fallback;
}

/** Resolves a message key from a `HypitComponentLocalization` table using the 4-tier fallback protocol. */
export function resolveComponentMessage(
  localization: HypitComponentLocalization | undefined,
  locale: string | readonly string[] | undefined,
  key: string,
  fallback: string,
): string {
  if (localization === undefined) return fallback;
  return resolveDictionaryMessage(localization.messages, locale, key, fallback, localization.defaultLocale);
}

/** Resolves an inline `LocalizedText` (`string` or `{ [locale]: string }`) for the active locale. */
export function resolveLocalizedText(
  text: LocalizedText,
  locale?: string | readonly string[],
  defaultLocale?: string,
): string {
  if (typeof text === "string") return text;
  const available = Object.keys(text).filter(tag => {
    const value = text[tag];
    return typeof value === "string" && value.trim().length > 0;
  });
  if (available.length === 0) return "";
  const matched = negotiateLocale(locale, available, defaultLocale);
  if (matched !== undefined) return text[matched]!;
  return text[available[0]!]!;
}

/** Resolves any `LocalizedLabel` (`string`, inline locale map, or `msg(key, fallback)`). */
export function resolveLocalizedLabel(
  label: LocalizedLabel,
  locale: string | undefined,
  lookupMessage?: (key: string, fallback: string) => string,
  defaultLocale?: string,
): string {
  if (isLocalizedMessageRef(label)) {
    const fallback = resolveLocalizedText(label.fallback, locale, defaultLocale);
    return lookupMessage ? lookupMessage(label.key, fallback) : fallback;
  }
  return resolveLocalizedText(label, locale, defaultLocale);
}

/** Interpolates `{param}` tokens in a localized message template. */
export function formatLocalizedMessage(
  template: string,
  params?: Readonly<Record<string, string | number>>,
): string {
  if (params === undefined) return template;
  return template.replace(/\{([A-Za-z0-9_.-]+)\}/gu, (whole, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : whole);
}

/** Selects the LDML plural rule form for `count` in `locale` and formats `{count}` / extra params. */
export function selectPluralMessage(
  locale: string,
  count: number,
  forms: Partial<Record<Intl.LDMLPluralRule, string>> & { readonly other: string },
  params?: Readonly<Record<string, string | number>>,
): string {
  let category: Intl.LDMLPluralRule = "other";
  try {
    category = new Intl.PluralRules(locale).select(count);
  } catch {
    category = count === 1 ? "one" : "other";
  }
  const template = (count === 0 && forms.zero !== undefined)
    ? forms.zero
    : (forms[category] ?? forms.other);
  return formatLocalizedMessage(template, { count, ...params });
}

/** Parses an inline `LocalizedText` (non-empty string or non-empty `{ [locale]: string }` map). */
export function parseLocalizedText(raw: unknown, label: string): LocalizedText {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) throw new Error(`${label} must be non-empty.`);
    return trimmed;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${label} must be a string or localized text map.`);
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0) throw new Error(`${label} must include at least one locale entry.`);
  const out: Record<string, string> = {};
  for (const [locale, text] of entries) {
    if (typeof text !== "string" || text.trim().length === 0) {
      throw new Error(`${label}.${locale} must be a non-empty string.`);
    }
    out[locale.trim()] = text.trim();
  }
  return out;
}
