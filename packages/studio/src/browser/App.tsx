import { useCallback, useEffect, useMemo, useState } from "react";
import { LoaderCircle } from "lucide-react";
import {
  fetchApplication,
  subscribeApplicationEvents,
  updateSettings,
  type ApplicationProjection,
  type ApplicationTheme,
  type WorkspaceMode,
} from "./api.js";
import { HomePage } from "./HomePage.js";
import { HYPIT_FORMATS, HypitHome, type HypitFormat } from "./HypitHome.js";
import {
  normalizeStudioLocaleSetting,
  readBrowserLanguages,
  resolveStudioLocale,
  type StudioLocaleSetting,
} from "./locale.js";
import { ProjectWorkspace } from "./ProjectWorkspace.js";
import { ProjectsPage } from "./ProjectsPage.js";
import { SettingsPage } from "./SettingsPage.js";

type ParsedRoute =
  | { readonly kind: "home" }
  | { readonly kind: "hypit"; readonly format?: HypitFormat }
  | { readonly kind: "settings" }
  | { readonly kind: "projects" }
  | { readonly kind: "workspace"; readonly projectId: string; readonly mode: WorkspaceMode };

function parseRoute(pathname: string, search: string): ParsedRoute {
  if (pathname === "/settings" || pathname === "/settings/") return { kind: "settings" };
  // The logo's page rides on the new-tab route, which the home server already serves; the query picks the page,
  // and an optional format keeps the chosen tab in the URL so the logo can always come back to the landing view.
  // The projects index rides on the new-tab route too: the host only serves /projects/<id>, not the bare path.
  if (pathname === "/new-tab" && new URLSearchParams(search).get("page") === "projects") {
    return { kind: "projects" };
  }
  if (pathname === "/new-tab" && new URLSearchParams(search).get("page") === "hypit") {
    const format = new URLSearchParams(search).get("format");
    const known = HYPIT_FORMATS.find((id) => id === format);
    return { kind: "hypit", ...(known ? { format: known } : {}) };
  }
  const match = /^\/projects\/([^/]+)(?:\/(canvas|timeline|comments))?\/?$/u.exec(pathname);
  if (match !== null) {
    return {
      kind: "workspace",
      projectId: decodeURIComponent(match[1]!),
      mode: (match[2] as WorkspaceMode | undefined) ?? "timeline",
    };
  }
  return { kind: "home" };
}

function resolveTheme(theme: ApplicationTheme, prefersDark: boolean): "light" | "dark" {
  if (theme === "light" || theme === "dark") return theme;
  return prefersDark ? "dark" : "light";
}

export function App() {
  const [pathname, setPathname] = useState(() => location.pathname);
  const [search, setSearch] = useState(() => location.search);
  const [app, setApp] = useState<ApplicationProjection>();
  const [loadError, setLoadError] = useState<string>();
  const [prefersDark, setPrefersDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);
  const [browserLanguages, setBrowserLanguages] = useState<readonly string[]>(() => readBrowserLanguages());

  const route = useMemo(() => parseRoute(pathname, search), [pathname, search]);

  const reload = useCallback(() => {
    void fetchApplication()
      .then((data) => {
        setApp(data);
        setLoadError(undefined);
      })
      .catch((error) => {
        setLoadError(error instanceof Error ? error.message : String(error));
      });
  }, []);

  useEffect(() => {
    reload();
    return subscribeApplicationEvents(reload);
  }, [reload]);

  useEffect(() => {
    const onPopState = () => { setPathname(location.pathname); setSearch(location.search); };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    const media = matchMedia("(prefers-color-scheme: dark)");
    const listener = () => setPrefersDark(media.matches);
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  }, []);

  useEffect(() => {
    const onLanguageChange = () => setBrowserLanguages(readBrowserLanguages());
    window.addEventListener("languagechange", onLanguageChange);
    return () => window.removeEventListener("languagechange", onLanguageChange);
  }, []);

  const themeSetting: ApplicationTheme = app?.settings.theme ?? "system";
  const localeSetting: StudioLocaleSetting = normalizeStudioLocaleSetting(app?.settings.locale);
  const locale = resolveStudioLocale(localeSetting, browserLanguages);
  const resolvedTheme = resolveTheme(themeSetting, prefersDark);

  useEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme;
    document.documentElement.lang = locale;
    try {
      localStorage.setItem("hypit:theme", resolvedTheme);
      localStorage.setItem("hypit:nle:locale", locale);
    } catch { /* ignore storage errors */ }
  }, [resolvedTheme, locale]);

  useEffect(() => {
    if (route.kind === "home" || route.kind === "hypit") document.title = "Hypit";
    else if (route.kind === "settings") document.title = /^en(?:-|$)/i.test(locale) ? "Settings - Hypit" : "设置 - Hypit";
    else if (route.kind === "projects") document.title = /^en(?:-|$)/i.test(locale) ? "Projects - Hypit" : "项目 - Hypit";
  }, [route.kind, locale]);

  const navigate = useCallback((nextRoute: string) => {
    if (nextRoute === location.pathname + location.search) return;
    history.pushState(null, "", nextRoute);
    setPathname(location.pathname);
    setSearch(location.search);
  }, []);

  const setTheme = useCallback((nextTheme: ApplicationTheme) => {
    setApp((prev) => prev ? { ...prev, settings: { ...prev.settings, theme: nextTheme } } : prev);
    void updateSettings({ theme: nextTheme }).catch(() => reload());
  }, [reload]);

  const setLocale = useCallback((nextLocale: StudioLocaleSetting) => {
    setApp((prev) => prev ? { ...prev, settings: { ...prev.settings, locale: nextLocale } } : prev);
    void updateSettings({ locale: nextLocale }).catch(() => reload());
  }, [reload]);

  if (!app) {
    return (
      <div className="workspace-status-center" role="status">
        {loadError ? (
          <>
            <p className="studio-field-error">{loadError}</p>
            <button type="button" className="studio-btn-primary" onClick={reload}>Retry</button>
          </>
        ) : (
          <LoaderCircle size={22} className="spin" />
        )}
      </div>
    );
  }

  if (route.kind === "settings") {
    return (
      <SettingsPage
        app={app}
        locale={locale}
        localeSetting={localeSetting}
        browserLanguages={browserLanguages}
        onNavigate={navigate}
        onRefresh={reload}
        onSetTheme={setTheme}
        onSetLocale={setLocale}
      />
    );
  }

  if (route.kind === "workspace") {
    return (
      <ProjectWorkspace
        app={app}
        projectId={route.projectId}
        mode={route.mode}
        locale={locale}
        localeSetting={localeSetting}
        browserLanguages={browserLanguages}
        onNavigate={navigate}
        onRefresh={reload}
        onSetTheme={setTheme}
        onSetLocale={setLocale}
      />
    );
  }

  if (route.kind === "projects") {
    return (
      <ProjectsPage
        app={app}
        locale={locale}
        onNavigate={navigate}
        onRefresh={reload}
      />
    );
  }

  if (route.kind === "hypit") {
    return (
      <HypitHome
        app={app}
        {...(route.format ? { format: route.format } : {})}
        locale={locale}
        localeSetting={localeSetting}
        browserLanguages={browserLanguages}
        onNavigate={navigate}
        onRefresh={reload}
        onSetTheme={setTheme}
        onSetLocale={setLocale}
      />
    );
  }

  return (
    <HomePage
      app={app}
      locale={locale}
      localeSetting={localeSetting}
      browserLanguages={browserLanguages}
      onNavigate={navigate}
      onRefresh={reload}
      onSetTheme={setTheme}
      onSetLocale={setLocale}
    />
  );
}
