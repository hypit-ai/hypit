import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import {
  fetchApplication,
  subscribeApplicationEvents,
  updateSettings,
  type ApplicationLocale,
  type ApplicationProjection,
  type ApplicationTheme,
  type WorkspaceMode,
} from "./api.js";
import { DiscoverPage } from "./DiscoverPage.js";
import { HYPIT_FORMATS, HypitHome, type HypitFormat } from "./HypitHome.js";
import { ProjectsPage } from "./ProjectsPage.js";
import { ProjectWorkspace } from "./ProjectWorkspace.js";
import { SettingsPage } from "./SettingsPage.js";
import { I18nProvider, useI18n } from "./shared/i18n.js";
import { applyStudioTheme, type ResolvedStudioTheme } from "./shared/theme.js";

type ParsedRoute =
  | { readonly kind: "home" }
  | { readonly kind: "showcase"; readonly format?: HypitFormat }
  | { readonly kind: "projects" }
  | { readonly kind: "settings" }
  | { readonly kind: "workspace"; readonly projectId: string; readonly mode: WorkspaceMode };

function parseRoute(pathname: string, search: string): ParsedRoute {
  const query = new URLSearchParams(search);
  if ((pathname === "/new-tab" || pathname === "/new-tab/") && query.get("page") === "hypit") {
    const format = HYPIT_FORMATS.find((candidate) => candidate === query.get("format"));
    return { kind: "showcase", ...(format === undefined ? {} : { format }) };
  }
  if (pathname === "/settings" || pathname === "/settings/") return { kind: "settings" };
  if (pathname === "/projects" || pathname === "/projects/") return { kind: "projects" };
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

function AppContent({
  app,
  loadError,
  route,
  resolvedTheme,
  onNavigate,
  onRefresh,
  onSetTheme,
}: {
  readonly app: ApplicationProjection | undefined;
  readonly loadError: string | undefined;
  readonly route: ParsedRoute;
  readonly resolvedTheme: ResolvedStudioTheme;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => Promise<void>;
  readonly onSetTheme: (theme: ApplicationTheme) => void;
}) {
  const { t } = useI18n();

  useEffect(() => {
    if (route.kind === "home" || route.kind === "showcase") document.title = "Hypit";
    else if (route.kind === "projects") document.title = t("app.title.projects");
    else if (route.kind === "settings") document.title = t("app.title.settings");
  }, [route.kind, t]);

  if (!app) {
    return (
      <div className="workspace-status-center" role="status">
        {loadError ? (
          <>
            <p className="studio-field-error">{loadError}</p>
            <button type="button" className="studio-btn-primary" onClick={() => void onRefresh()}>{t("app.retry")}</button>
          </>
        ) : (
          <LoaderCircle size={22} className="spin" />
        )}
      </div>
    );
  }

  if (route.kind === "projects") {
    return (
      <ProjectsPage
        app={app}
        onNavigate={onNavigate}
        onRefresh={onRefresh}
        onSetTheme={onSetTheme}
      />
    );
  }

  if (route.kind === "settings") {
    return (
      <SettingsPage
        app={app}
        onNavigate={onNavigate}
        onRefresh={onRefresh}
        onSetTheme={onSetTheme}
      />
    );
  }

  if (route.kind === "workspace") {
    return (
      <ProjectWorkspace
        app={app}
        projectId={route.projectId}
        mode={route.mode}
        onNavigate={onNavigate}
        onRefresh={onRefresh}
        onSetTheme={onSetTheme}
      />
    );
  }

  if (route.kind === "showcase") {
    return (
      <HypitHome
        app={app}
        {...(route.format === undefined ? {} : { format: route.format })}
        onNavigate={onNavigate}
        onRefresh={onRefresh}
        onSetTheme={onSetTheme}
      />
    );
  }

  return (
    <DiscoverPage
      app={app}
      resolvedTheme={resolvedTheme}
      onNavigate={onNavigate}
      onRefresh={onRefresh}
      onSetTheme={onSetTheme}
    />
  );
}

export function App() {
  const [routeUrl, setRouteUrl] = useState(() => location.pathname + location.search);
  const [app, setApp] = useState<ApplicationProjection>();
  const [loadError, setLoadError] = useState<string>();
  const [prefersDark, setPrefersDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);

  const route = useMemo(() => {
    const url = new URL(routeUrl, location.origin);
    return parseRoute(url.pathname, url.search);
  }, [routeUrl]);

  const reloadSeqRef = useRef(0);
  const appliedSeqRef = useRef(0);

  const reload = useCallback(async () => {
    const seq = ++reloadSeqRef.current;
    try {
      const data = await fetchApplication();
      if (seq < appliedSeqRef.current) return;
      appliedSeqRef.current = seq;
      setApp(data);
      setLoadError(undefined);
    } catch (error) {
      if (seq < appliedSeqRef.current) return;
      appliedSeqRef.current = seq;
      setLoadError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (!app) return;
    return subscribeApplicationEvents(() => { void reload(); });
  }, [app !== undefined, reload]);

  useEffect(() => {
    const onPopState = () => setRouteUrl(location.pathname + location.search);
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    const media = matchMedia("(prefers-color-scheme: dark)");
    const listener = () => setPrefersDark(media.matches);
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  }, []);

  const themeSetting: ApplicationTheme = app?.settings.theme ?? "system";
  const localePreference: ApplicationLocale = app?.settings.locale ?? "system";
  const resolvedTheme = resolveTheme(themeSetting, prefersDark);
  const themeHydratedRef = useRef(false);

  useEffect(() => {
    if (app === undefined) return;
    const animate = themeHydratedRef.current;
    themeHydratedRef.current = true;
    applyStudioTheme(resolvedTheme, { animate });
  }, [app !== undefined, resolvedTheme]);

  const navigate = useCallback((nextRoute: string) => {
    if (nextRoute === location.pathname + location.search) return;
    history.pushState(null, "", nextRoute);
    setRouteUrl(location.pathname + location.search);
  }, []);

  const setTheme = useCallback((nextTheme: ApplicationTheme) => {
    setApp((prev) => prev ? { ...prev, settings: { ...prev.settings, theme: nextTheme } } : prev);
    void updateSettings({ theme: nextTheme }).catch(() => reload());
  }, [reload]);

  const setLocale = useCallback((nextLocale: ApplicationLocale) => {
    setApp((prev) => prev ? { ...prev, settings: { ...prev.settings, locale: nextLocale } } : prev);
    void updateSettings({ locale: nextLocale }).catch(() => reload());
  }, [reload]);

  return (
    <I18nProvider preference={localePreference} onPreferenceChange={setLocale}>
      <AppContent
        app={app}
        loadError={loadError}
        route={route}
        resolvedTheme={resolvedTheme}
        onNavigate={navigate}
        onRefresh={reload}
        onSetTheme={setTheme}
      />
    </I18nProvider>
  );
}
