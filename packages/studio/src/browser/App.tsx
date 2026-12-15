import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import {
  fetchApplication,
  subscribeApplicationEvents,
  updateSettings,
  type ApplicationLocale,
  type ApplicationPreviewQuality,
  type ApplicationPreviewTransport,
  type ApplicationProjection,
  type ApplicationTheme,
  type WorkspaceMode,
} from "./api.js";
import { DiscoverPage } from "./DiscoverPage.js";
import { ProjectsPage } from "./ProjectsPage.js";
import { ProjectWorkspace } from "./ProjectWorkspace.js";
import { SettingsPage } from "./SettingsPage.js";
import { I18nProvider, useI18n } from "./shared/i18n.js";
import { applyStudioTheme, type ResolvedStudioTheme } from "./shared/theme.js";
import { startStudioRenderWorkerHost } from "./render-worker-host.js";
import { useDisableBrowserZoom } from "./useDisableBrowserZoom.js";
import { useForegroundActivityLease } from "./useForegroundActivityLease.js";

type ParsedRoute =
  | { readonly kind: "home" }
  | { readonly kind: "projects" }
  | { readonly kind: "settings" }
  | { readonly kind: "workspace"; readonly projectId: string; readonly mode: WorkspaceMode };

function parseRoute(pathname: string): ParsedRoute {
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
  onSetPrerender,
  onSetPreviewQuality,
  onSetPreviewTransport,
}: {
  readonly app: ApplicationProjection | undefined;
  readonly loadError: string | undefined;
  readonly route: ParsedRoute;
  readonly resolvedTheme: ResolvedStudioTheme;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => Promise<void>;
  readonly onSetTheme: (theme: ApplicationTheme) => void;
  readonly onSetPrerender: (enabled: boolean) => void;
  readonly onSetPreviewQuality: (quality: ApplicationPreviewQuality) => void;
  readonly onSetPreviewTransport: (transport: ApplicationPreviewTransport) => void;
}) {
  const { t } = useI18n();

  useEffect(() => {
    if (route.kind === "home") document.title = "Hypit";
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
        onSetPrerender={onSetPrerender}
        onSetPreviewQuality={onSetPreviewQuality}
        onSetPreviewTransport={onSetPreviewTransport}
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
  useDisableBrowserZoom();
  useForegroundActivityLease();
  const [pathname, setPathname] = useState(() => location.pathname);
  const [app, setApp] = useState<ApplicationProjection>();
  const [loadError, setLoadError] = useState<string>();
  const [prefersDark, setPrefersDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);

  const route = useMemo(() => parseRoute(pathname), [pathname]);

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
    const unsub = subscribeApplicationEvents(() => { void reload(); });
    const workerHost = startStudioRenderWorkerHost();
    return () => {
      unsub();
      workerHost.dispose();
    };
  }, [app !== undefined, reload]);

  useEffect(() => {
    const onPopState = () => setPathname(location.pathname);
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
    if (nextRoute === location.pathname) return;
    history.pushState(null, "", nextRoute);
    setPathname(nextRoute);
  }, []);

  const setTheme = useCallback((nextTheme: ApplicationTheme) => {
    setApp((prev) => prev ? { ...prev, settings: { ...prev.settings, theme: nextTheme } } : prev);
    void updateSettings({ theme: nextTheme }).catch(() => reload());
  }, [reload]);

  const setLocale = useCallback((nextLocale: ApplicationLocale) => {
    setApp((prev) => prev ? { ...prev, settings: { ...prev.settings, locale: nextLocale } } : prev);
    void updateSettings({ locale: nextLocale }).catch(() => reload());
  }, [reload]);

  const setPrerender = useCallback((enabled: boolean) => {
    setApp((prev) => prev ? { ...prev, settings: { ...prev.settings, prerender: enabled } } : prev);
    void updateSettings({ prerender: enabled }).catch(() => reload());
  }, [reload]);

  const setPreviewQuality = useCallback((quality: ApplicationPreviewQuality) => {
    setApp((prev) => prev ? { ...prev, settings: { ...prev.settings, previewQuality: quality } } : prev);
    void updateSettings({ previewQuality: quality }).catch(() => reload());
  }, [reload]);

  const setPreviewTransport = useCallback((transport: ApplicationPreviewTransport) => {
    setApp((prev) => prev ? { ...prev, settings: { ...prev.settings, previewTransport: transport } } : prev);
    void updateSettings({ previewTransport: transport }).catch(() => reload());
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
        onSetPrerender={setPrerender}
        onSetPreviewQuality={setPreviewQuality}
        onSetPreviewTransport={setPreviewTransport}
      />
    </I18nProvider>
  );
}
