import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  formatLocalizedMessage,
  localeMetadata,
  parseLocalePreference,
  resolveSupportedLocale,
  selectPluralMessage,
  type LocalePreference,
  type SupportedLocale,
} from "@hypit/project";
import { en, type PartialStudioMessages, type StudioMessageKey, type StudioMessages } from "./locales/en.js";

export { localeMetadata, type LocalePreference, type SupportedLocale };
export type { StudioMessageKey, StudioMessages };

/** Display order for language pickers in Topbar and Settings. */
export const displayLocaleOrder: readonly SupportedLocale[] = [
  "zh-CN",
  "zh-TW",
  "en",
  "ja",
  "ko",
  "es",
  "fr",
  "de",
  "pt",
];

type LocaleLoader = () => Promise<{ readonly default: PartialStudioMessages }>;

const localeLoaders: Readonly<Record<Exclude<SupportedLocale, "en">, LocaleLoader>> = {
  "zh-CN": () => import("./locales/zh-CN.js"),
  "zh-TW": () => import("./locales/zh-TW.js"),
  ja: () => import("./locales/ja.js"),
  ko: () => import("./locales/ko.js"),
  es: () => import("./locales/es.js"),
  fr: () => import("./locales/fr.js"),
  de: () => import("./locales/de.js"),
  pt: () => import("./locales/pt.js"),
};

const loadedDictionaries = new Map<SupportedLocale, PartialStudioMessages>([["en", en]]);
const inflightLoads = new Map<SupportedLocale, Promise<PartialStudioMessages>>();

async function loadLocaleDictionary(locale: SupportedLocale): Promise<PartialStudioMessages> {
  const cached = loadedDictionaries.get(locale);
  if (cached !== undefined) return cached;
  const inflight = inflightLoads.get(locale);
  if (inflight !== undefined) return inflight;
  if (locale === "en") return en;
  const pending = localeLoaders[locale]()
    .then((mod) => {
      loadedDictionaries.set(locale, mod.default);
      inflightLoads.delete(locale);
      return mod.default;
    })
    .catch(() => {
      inflightLoads.delete(locale);
      return {};
    });
  inflightLoads.set(locale, pending);
  return pending;
}

function readBrowserLanguages(): readonly string[] {
  if (typeof navigator === "undefined") return [];
  if (Array.isArray(navigator.languages) && navigator.languages.length > 0) {
    return navigator.languages;
  }
  return typeof navigator.language === "string" && navigator.language.length > 0 ? [navigator.language] : [];
}

export function detectSystemLocale(): SupportedLocale {
  return resolveSupportedLocale("system", readBrowserLanguages(), "en");
}

// ── Single shared browser locale store (for imperative APIs & React hooks) ──

let activeLocale: SupportedLocale = resolveSupportedLocale(
  typeof document !== "undefined" && document.documentElement.lang ? document.documentElement.lang : "system",
  readBrowserLanguages(),
  "en",
);
const localeListeners = new Set<() => void>();

export function getActiveLocale(): SupportedLocale {
  return activeLocale;
}

export function subscribeActiveLocale(listener: () => void): () => void {
  localeListeners.add(listener);
  return () => { localeListeners.delete(listener); };
}

export function syncActiveLocale(preference: LocalePreference | string | undefined): SupportedLocale {
  const parsed = parseLocalePreference(preference) ?? "system";
  const resolved = resolveSupportedLocale(parsed, readBrowserLanguages(), "en");
  if (typeof document !== "undefined" && document.documentElement.lang !== resolved) {
    document.documentElement.lang = resolved;
  }
  if (resolved !== activeLocale) {
    activeLocale = resolved;
    localeListeners.forEach((listener) => listener());
  }
  return resolved;
}

// ── React Context & Hooks ───────────────────────────────────────────────────

export type I18nContextValue = {
  /** User's saved preference (`"system"` or one of the 9 supported locales). */
  readonly preference: LocalePreference;
  /** Resolved concrete BCP-47 locale currently active in the UI & server projections. */
  readonly locale: SupportedLocale;
  /** Concrete supported locale detected from the browser/OS (`navigator.languages`). */
  readonly systemLocale: SupportedLocale;
  /** Translates a typed Studio message key with optional `{param}` interpolation. */
  readonly t: (key: StudioMessageKey, params?: Readonly<Record<string, string | number>>) => string;
  /** Selects an LDML plural form using `Intl.PluralRules` for the active locale. */
  readonly plural: (
    count: number,
    forms: Partial<Record<Intl.LDMLPluralRule, string>> & { readonly other: string },
    params?: Readonly<Record<string, string | number>>,
  ) => string;
  /** Updates the user's locale preference (persisted via ApplicationHost). */
  readonly setPreference: (next: LocalePreference) => void;
};

const defaultContext: I18nContextValue = {
  preference: "system",
  locale: "en",
  systemLocale: "en",
  t: (key, params) => formatLocalizedMessage(en[key], params),
  plural: (count, forms, params) => selectPluralMessage("en", count, forms, params),
  setPreference: () => undefined,
};

const I18nContext = createContext<I18nContextValue>(defaultContext);

export type I18nProviderProps = {
  readonly preference: LocalePreference;
  readonly onPreferenceChange: (next: LocalePreference) => void;
  readonly children: ReactNode;
};

export function I18nProvider({ preference, onPreferenceChange, children }: I18nProviderProps) {
  const [systemLocale, setSystemLocale] = useState<SupportedLocale>(() => detectSystemLocale());
  const locale = useMemo<SupportedLocale>(
    () => (preference === "system" ? systemLocale : preference),
    [preference, systemLocale],
  );
  const [dictionaryVersion, setDictionaryVersion] = useState(0);

  // Sync imperative store & <html lang="..."> synchronously during render/effect.
  if (activeLocale !== locale) {
    activeLocale = locale;
    if (typeof document !== "undefined") document.documentElement.lang = locale;
    // Notify external stores on a microtask so we never mutate another component mid-render.
    queueMicrotask(() => {
      localeListeners.forEach((listener) => listener());
    });
  } else if (typeof document !== "undefined" && document.documentElement.lang !== locale) {
    document.documentElement.lang = locale;
  }

  useEffect(() => {
    const onLanguageChange = () => setSystemLocale(detectSystemLocale());
    window.addEventListener("languagechange", onLanguageChange);
    return () => window.removeEventListener("languagechange", onLanguageChange);
  }, []);

  useEffect(() => {
    let alive = true;
    const needed: SupportedLocale[] = locale === "zh-TW" ? ["zh-TW", "zh-CN"] : [locale];
    const missing = needed.filter((code) => !loadedDictionaries.has(code));
    if (missing.length === 0) return;
    void Promise.all(missing.map((code) => loadLocaleDictionary(code))).then(() => {
      if (alive) setDictionaryVersion((v) => v + 1);
    });
    return () => { alive = false; };
  }, [locale]);

  const t = useCallback(
    (key: StudioMessageKey, params?: Readonly<Record<string, string | number>>): string => {
      void dictionaryVersion;
      const primary = loadedDictionaries.get(locale);
      const raw = primary?.[key]
        ?? (locale === "zh-TW" ? loadedDictionaries.get("zh-CN")?.[key] : undefined)
        ?? en[key];
      return formatLocalizedMessage(raw, params);
    },
    [locale, dictionaryVersion],
  );

  const plural = useCallback(
    (
      count: number,
      forms: Partial<Record<Intl.LDMLPluralRule, string>> & { readonly other: string },
      params?: Readonly<Record<string, string | number>>,
    ): string => selectPluralMessage(locale, count, forms, params),
    [locale],
  );

  const value = useMemo<I18nContextValue>(
    () => ({
      preference,
      locale,
      systemLocale,
      t,
      plural,
      setPreference: onPreferenceChange,
    }),
    [preference, locale, systemLocale, t, plural, onPreferenceChange],
  );

  return createElement(I18nContext.Provider, { value }, children);
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

export function useLocale(): SupportedLocale {
  return useContext(I18nContext).locale;
}

export function useT(): I18nContextValue["t"] {
  return useContext(I18nContext).t;
}

export type NamespaceLoaders<Key extends string> = Readonly<
  Record<Exclude<SupportedLocale, "en">, () => Promise<{ readonly default: Readonly<Partial<Record<Key, string>>> }>>
>;

/**
 * Creates a lazy-loaded, type-safe translation namespace (e.g. `nle` or `canvas`)
 * synchronized to the single Studio active locale store with 4-tier fallback (`zh-TW → zh-CN → en`).
 */
export function createNamespaceI18n<const Base extends Readonly<Record<string, string>>>(
  enBase: Base,
  loaders: NamespaceLoaders<keyof Base & string>,
) {
  type Key = keyof Base & string;
  const cache = new Map<SupportedLocale, Readonly<Partial<Record<Key, string>>>>([["en", enBase]]);
  const inflight = new Map<SupportedLocale, Promise<void>>();
  let version = 0;
  const nsListeners = new Set<() => void>();

  const notify = () => {
    version += 1;
    nsListeners.forEach((listener) => listener());
  };

  const loadOne = (locale: SupportedLocale): Promise<void> => {
    if (locale === "en" || cache.has(locale)) return Promise.resolve();
    const existing = inflight.get(locale);
    if (existing !== undefined) return existing;
    const pending = loaders[locale]()
      .then((mod) => {
        cache.set(locale, mod.default);
        inflight.delete(locale);
        notify();
      })
      .catch(() => {
        inflight.delete(locale);
      });
    inflight.set(locale, pending);
    return pending;
  };

  const ensureLoaded = (locale: SupportedLocale = getActiveLocale()): void => {
    if (locale === "zh-TW") {
      void loadOne("zh-TW");
      void loadOne("zh-CN");
    } else if (locale !== "en") {
      void loadOne(locale);
    }
  };

  const subscribe = (listener: () => void): (() => void) => {
    nsListeners.add(listener);
    const unsubLocale = subscribeActiveLocale(listener);
    return () => {
      nsListeners.delete(listener);
      unsubLocale();
    };
  };

  const snapshot = (): string => `${getActiveLocale()}:${version}`;

  const translate = (
    locale: SupportedLocale,
    key: Key,
    params?: Readonly<Record<string, string | number>>,
  ): string => {
    const primary = cache.get(locale);
    const raw = primary?.[key]
      ?? (locale === "zh-TW" ? cache.get("zh-CN")?.[key] : undefined)
      ?? enBase[key]
      ?? "";
    return formatLocalizedMessage(raw, params);
  };

  const t = (key: Key, params?: Readonly<Record<string, string | number>>): string => {
    const locale = getActiveLocale();
    ensureLoaded(locale);
    return translate(locale, key, params);
  };

  const plural = (
    count: number,
    forms: Partial<Record<Intl.LDMLPluralRule, string>> & { readonly other: string },
    params?: Readonly<Record<string, string | number>>,
  ): string => selectPluralMessage(getActiveLocale(), count, forms, params);

  const useNamespaceT = () => {
    const state = useSyncExternalStore(subscribe, snapshot, snapshot);
    const locale = getActiveLocale();
    useEffect(() => {
      ensureLoaded(locale);
    }, [locale]);
    return useCallback(
      (key: Key, params?: Readonly<Record<string, string | number>>): string => {
        void state;
        return translate(locale, key, params);
      },
      [locale, state],
    );
  };

  return {
    t,
    plural,
    ensureLoaded,
    useT: useNamespaceT,
  };
}
