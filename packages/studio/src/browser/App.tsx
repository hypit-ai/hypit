import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { parseLocalePreference } from "@hypit/project";
import {
  fetchApplication,
  publishSurfaceState,
  removeProjectFromRegistry,
  subscribeApplicationEvents,
  trashProject,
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
import { GpuLeaseProvider, useGpuLeaseCoordinator } from "./gpu-lease-coordinator.js";
import { startStudioRenderWorkerHost } from "./render-worker-host.js";
import { SurfaceBridgeProvider, useSurfaceBridge } from "./surface-bridge.js";
import { useDisableBrowserZoom } from "./useDisableBrowserZoom.js";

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
      mode: (match[2] as WorkspaceMode | undefined) ?? "comments",
    };
  }
  return { kind: "home" };
}

function readInitialTransientTheme(): ResolvedStudioTheme | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const raw = new URLSearchParams(window.location.search).get("theme")?.trim();
    if (raw === "light" || raw === "dark") return raw;
  } catch { /* ignore malformed search */ }
  return undefined;
}

function readInitialTransientLocale(): ApplicationLocale | undefined {
  if (typeof document !== "undefined") {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="hypit-initial-locale"]')?.content?.trim();
    const parsedMeta = parseLocalePreference(meta);
    if (parsedMeta !== undefined) return parsedMeta;
  }
  if (typeof window !== "undefined") {
    try {
      const raw = new URLSearchParams(window.location.search).get("locale")?.trim();
      const parsedQuery = parseLocalePreference(raw);
      if (parsedQuery !== undefined) return parsedQuery;
    } catch { /* ignore malformed search */ }
  }
  return undefined;
}

function resolveTheme(theme: ApplicationTheme, prefersDark: boolean): "light" | "dark" {
  if (theme === "light" || theme === "dark") return theme;
  return prefersDark ? "dark" : "light";
}

function AppContent({
  app,
  loadError,
  pathname,
  route,
  themeSetting,
  resolvedTheme,
  windowFocused,
  onNavigate,
  onRefresh,
  onRemoveProject,
  onSetTheme,
  onSetPrerender,
  onSetPreviewQuality,
  onSetPreviewTransport,
}: {
  readonly app: ApplicationProjection | undefined;
  readonly loadError: string | undefined;
  readonly pathname: string;
  readonly route: ParsedRoute;
  readonly themeSetting: ApplicationTheme;
  readonly resolvedTheme: ResolvedStudioTheme;
  readonly windowFocused: boolean;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => Promise<void>;
  readonly onRemoveProject: (projectId: string, mode: "trash" | "unregister") => Promise<void>;
  readonly onSetTheme: (theme: ApplicationTheme) => void;
  readonly onSetPrerender: (enabled: boolean) => void;
  readonly onSetPreviewQuality: (quality: ApplicationPreviewQuality) => void;
  readonly onSetPreviewTransport: (transport: ApplicationPreviewTransport) => void;
}) {
  const { t } = useI18n();
  const bridge = useSurfaceBridge();

  const workspaceProjectName = route.kind === "workspace"
    ? (app?.projects.find((item) => item.id === route.projectId)?.name ?? route.projectId)
    : undefined;

  const pageTitle = useMemo(() => {
    if (route.kind === "projects") return t("app.title.projects");
    if (route.kind === "settings") return t("app.title.settings");
    if (route.kind === "workspace") {
      const modeLabel = route.mode === "canvas"
        ? t("nav.mode.canvas")
        : route.mode === "comments"
          ? t("nav.mode.comments")
          : t("nav.mode.timeline");
      return `${workspaceProjectName ?? route.projectId} / ${modeLabel} - Hypit`;
    }
    return "Hypit";
  }, [route, workspaceProjectName, t]);

  useEffect(() => {
    if (route.kind !== "workspace") document.title = pageTitle;
  }, [route.kind, pageTitle]);

  useEffect(() => {
    if (!bridge.embedded) return;
    bridge.reportRoute({
      route: pathname,
      title: pageTitle,
    });
  }, [bridge, pathname, pageTitle]);

  useEffect(() => {
    if (app === undefined || route.kind === "workspace") return;
    publishSurfaceState({
      route: pathname,
      focused: windowFocused,
    });
  }, [app !== undefined, pathname, route.kind, windowFocused]);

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
        themeSetting={themeSetting}
        onNavigate={onNavigate}
        onRefresh={onRefresh}
        onRemoveProject={onRemoveProject}
        onSetTheme={onSetTheme}
      />
    );
  }

  if (route.kind === "settings") {
    return (
      <SettingsPage
        app={app}
        themeSetting={themeSetting}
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
        themeSetting={themeSetting}
        projectId={route.projectId}
        mode={route.mode}
        windowFocused={windowFocused}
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
      themeSetting={themeSetting}
      resolvedTheme={resolvedTheme}
      onNavigate={onNavigate}
      onRefresh={onRefresh}
      onRemoveProject={onRemoveProject}
      onSetTheme={onSetTheme}
    />
  );
}

function StudioAppShell() {
  useDisableBrowserZoom();
  const bridge = useSurfaceBridge();
  const gpuLease = useGpuLeaseCoordinator();
  const [pathname, setPathname] = useState(() => location.pathname);
  const [app, setApp] = useState<ApplicationProjection>();
  const [loadError, setLoadError] = useState<string>();
  const [prefersDark, setPrefersDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);
  const [windowFocused, setWindowFocused] = useState(() =>
    typeof document !== "undefined" ? document.hasFocus() && document.visibilityState === "visible" : true,
  );
  const [initialTransientTheme] = useState<ResolvedStudioTheme | undefined>(() => readInitialTransientTheme());
  const [initialTransientLocale] = useState<ApplicationLocale | undefined>(() => readInitialTransientLocale());

  const route = useMemo(() => parseRoute(pathname), [pathname]);

  const reloadSeqRef = useRef(0);
  const appliedSeqRef = useRef(0);
  const pendingRemovedProjectIdsRef = useRef<Set<string>>(new Set());

  const reload = useCallback(async () => {
    const seq = ++reloadSeqRef.current;
    try {
      const data = await fetchApplication();
      if (seq < appliedSeqRef.current) return;
      appliedSeqRef.current = seq;
      const pending = pendingRemovedProjectIdsRef.current;
      setApp(pending.size > 0
        ? { ...data, projects: data.projects.filter((project) => !pending.has(project.id)) }
        : data);
      setLoadError(undefined);
    } catch (error) {
      if (seq < appliedSeqRef.current) return;
      appliedSeqRef.current = seq;
      setLoadError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  const removeProject = useCallback(async (projectId: string, mode: "trash" | "unregister") => {
    pendingRemovedProjectIdsRef.current.add(projectId);
    setApp((prev) => prev ? { ...prev, projects: prev.projects.filter((project) => project.id !== projectId) } : prev);
    try {
      if (mode === "trash") {
        await trashProject(projectId);
      } else {
        await removeProjectFromRegistry(projectId);
      }
      await reload();
      pendingRemovedProjectIdsRef.current.delete(projectId);
    } catch (error) {
      pendingRemovedProjectIdsRef.current.delete(projectId);
      void reload();
      throw error;
    }
  }, [reload]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (!app) return;
    const unsub = subscribeApplicationEvents(() => { void reload(); });
    const workerHost = startStudioRenderWorkerHost({ coordinator: gpuLease });
    return () => {
      unsub();
      workerHost.dispose();
    };
  }, [app !== undefined, reload, gpuLease]);

  useEffect(() => {
    const onPopState = () => setPathname(location.pathname);
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    const syncFocus = () => setWindowFocused(document.hasFocus() && document.visibilityState === "visible");
    window.addEventListener("focus", syncFocus);
    window.addEventListener("blur", syncFocus);
    document.addEventListener("visibilitychange", syncFocus);
    return () => {
      window.removeEventListener("focus", syncFocus);
      window.removeEventListener("blur", syncFocus);
      document.removeEventListener("visibilitychange", syncFocus);
    };
  }, []);

  useEffect(() => {
    const media = matchMedia("(prefers-color-scheme: dark)");
    const listener = () => setPrefersDark(media.matches);
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  }, []);

  const navigate = useCallback((nextRoute: string) => {
    if (nextRoute === location.pathname) return;
    history.pushState(null, "", nextRoute);
    setPathname(nextRoute);
  }, []);

  useEffect(() => {
    return bridge.subscribeNavigate((message) => {
      const targetUrl = new URL(message.route, window.location.origin);
      const nextPath = targetUrl.pathname;
      const fullRoute = `${targetUrl.pathname}${targetUrl.search}${targetUrl.hash}`;
      if (fullRoute !== `${location.pathname}${location.search}${location.hash}`) {
        history.pushState(null, "", fullRoute);
      }
      setPathname(nextPath);
    });
  }, [bridge]);

  const shellLocalePreference = useMemo<ApplicationLocale | undefined>(
    () => (bridge.shellLocale !== undefined ? (parseLocalePreference(bridge.shellLocale) ?? "en") : undefined),
    [bridge.shellLocale],
  );
  const themeSetting: ApplicationTheme = bridge.shellTheme ?? initialTransientTheme ?? app?.settings.theme ?? "system";
  const localePreference: ApplicationLocale = shellLocalePreference ?? initialTransientLocale ?? app?.settings.locale ?? "system";
  const resolvedTheme = resolveTheme(themeSetting, prefersDark);
  const themeReady = app !== undefined || bridge.shellTheme !== undefined || initialTransientTheme !== undefined;
  const themeHydratedRef = useRef(false);

  useLayoutEffect(() => {
    if (!themeReady) return;
    const animate = themeHydratedRef.current;
    themeHydratedRef.current = true;
    applyStudioTheme(resolvedTheme, {
      animate,
      ...(bridge.shellThemeDurationMs === undefined ? {} : { durationMs: bridge.shellThemeDurationMs }),
    });
  }, [themeReady, resolvedTheme, bridge.shellThemeDurationMs]);

  const setTheme = useCallback((nextTheme: ApplicationTheme) => {
    if (bridge.embedded) return;
    setApp((prev) => prev ? { ...prev, settings: { ...prev.settings, theme: nextTheme } } : prev);
    void updateSettings({ theme: nextTheme }).catch(() => reload());
  }, [bridge.embedded, reload]);

  const setLocale = useCallback((nextLocale: ApplicationLocale) => {
    if (bridge.embedded) return;
    setApp((prev) => prev ? { ...prev, settings: { ...prev.settings, locale: nextLocale } } : prev);
    void updateSettings({ locale: nextLocale }).catch(() => reload());
  }, [bridge.embedded, reload]);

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
        pathname={pathname}
        route={route}
        themeSetting={themeSetting}
        resolvedTheme={resolvedTheme}
        windowFocused={windowFocused}
        onNavigate={navigate}
        onRefresh={reload}
        onRemoveProject={removeProject}
        onSetTheme={setTheme}
        onSetPrerender={setPrerender}
        onSetPreviewQuality={setPreviewQuality}
        onSetPreviewTransport={setPreviewTransport}
      />
    </I18nProvider>
  );
}

export function App() {
  return (
    <SurfaceBridgeProvider>
      <GpuLeaseProvider>
        <StudioAppShell />
      </GpuLeaseProvider>
    </SurfaceBridgeProvider>
  );
}
