import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, WifiOff } from "lucide-react";
import {
  ApplicationApiError,
  createProject,
  createProjectFromPack,
  extractPackIdFromJob,
  fetchApplicationJobs,
  fetchPacks,
  installHostPack,
  isPackAuthError,
  launchAccountLoginInNewTab,
  openExternalUrl,
  packUnlockUrl,
  subscribeApplicationEvents,
  type ApplicationProjection,
  type ApplicationTheme,
  type StudioPackInstallJob,
  type StudioPackStateEntry,
} from "./api.js";
import {
  buildDiscoverIframeUrl,
  DISCOVER_READY_TIMEOUT_MS,
  parseDiscoverMessage,
  readCachedDiscoverTabs,
  readDiscoverRouteFromSearch,
  readDiscoverTabFromSearch,
  resolveClientDiscoverTarget,
  resolveDiscoverPromptMode,
  resolveStudioBgHex,
  syncDiscoverRouteToUrl,
  syncDiscoverTabToUrl,
  writeCachedDiscoverTabs,
  type DiscoverTab,
  type ShellToDiscoverMessage,
} from "./discover-bridge.js";
import { ProjectsPage } from "./ProjectsPage.js";
import { useI18n } from "./shared/i18n.js";
import { Notice } from "./shared/Notice.js";
import {
  STUDIO_THEME_TRANSITION_EASING,
  STUDIO_THEME_TRANSITION_MS,
  type ResolvedStudioTheme,
} from "./shared/theme.js";
import { isSurfacePromptDelivered, useSurfaceBridge } from "./surface-bridge.js";
import { Topbar } from "./Topbar.js";

export type DiscoverPageProps = {
  readonly app: ApplicationProjection;
  readonly themeSetting?: ApplicationTheme;
  readonly resolvedTheme: ResolvedStudioTheme;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => void | Promise<void>;
  readonly onRemoveProject: (projectId: string, mode: "trash" | "unregister") => Promise<void>;
  readonly onSetTheme: (theme: ApplicationTheme) => void;
};

type DiscoverStatus = "loading" | "ready" | "offline" | "error";

type DiscoverNotice = {
  readonly id: number;
  readonly message: string;
  readonly kind: "success" | "error";
  readonly action?: { readonly label: string; readonly onClick: () => void };
};

const PACKS_EVENT_KINDS = new Set(["packs.changed"]);
const JOBS_EVENT_KINDS = new Set(["jobs.changed"]);

function initialStatus(): DiscoverStatus {
  return typeof navigator !== "undefined" && navigator.onLine === false ? "offline" : "loading";
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back when the parent document does not hold focus (e.g. click inside cross-origin iframe).
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    area.style.pointerEvents = "none";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function DiscoverPage(props: DiscoverPageProps) {
  const { locale, t } = useI18n();
  const bridge = useSurfaceBridge();
  const target = useMemo(() => resolveClientDiscoverTarget(), []);
  const promptMode = resolveDiscoverPromptMode(bridge.embedded);

  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<DiscoverStatus>(initialStatus);
  const [topbarOverlayOpen, setTopbarOverlayOpen] = useState(false);
  const [embedOverlayOpen, setEmbedOverlayOpen] = useState(false);

  const [tabs, setTabs] = useState<readonly DiscoverTab[]>(() => readCachedDiscoverTabs(target.origin));
  const [activeTab, setActiveTab] = useState<string | null>(() =>
    typeof window !== "undefined" ? (readDiscoverTabFromSearch(window.location.search) ?? "explore") : "explore",
  );
  const [packsState, setPacksState] = useState<readonly StudioPackStateEntry[]>([]);
  const [localInstallingPackIds, setLocalInstallingPackIds] = useState<readonly string[]>([]);
  const [hostPackJobs, setHostPackJobs] = useState<ReadonlyMap<string, StudioPackInstallJob>>(() => new Map());
  const [notice, setNotice] = useState<DiscoverNotice>();
  const noticeIdRef = useRef(0);
  const showNotice = useCallback((
    message: string,
    kind: DiscoverNotice["kind"],
    action?: DiscoverNotice["action"],
  ) => {
    noticeIdRef.current += 1;
    setNotice({ id: noticeIdRef.current, message, kind, ...(action === undefined ? {} : { action }) });
  }, []);

  const handlePackError = useCallback((error: unknown) => {
    if (isPackAuthError(error)) {
      showNotice(t("discover.packError.signIn"), "error", {
        label: t("discover.packError.signInAction"),
        onClick: () => {
          setNotice(undefined);
          void launchAccountLoginInNewTab().catch((loginError) => {
            showNotice(loginError instanceof Error ? loginError.message : String(loginError), "error");
          });
        },
      });
      return;
    }
    if (error instanceof ApplicationApiError && error.code === "entitlement_required") {
      const unlockUrl = packUnlockUrl(error);
      showNotice(
        unlockUrl !== undefined ? t("discover.packError.unlock") : error.message,
        "error",
        unlockUrl === undefined ? undefined : {
          label: t("discover.packError.unlockAction"),
          onClick: () => {
            setNotice(undefined);
            openExternalUrl(unlockUrl);
          },
        },
      );
      return;
    }
    showNotice(error instanceof Error ? error.message : String(error), "error");
  }, [showNotice, t]);

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const initialTabRef = useRef<string | null>(activeTab);
  const initialRouteRef = useRef<string>(
    typeof window !== "undefined" ? readDiscoverRouteFromSearch(window.location.search) : "",
  );
  const pendingTabRef = useRef<string | null | undefined>(undefined);
  const creatingProjectRef = useRef(false);
  const readySyncedRef = useRef(false);
  const lastPostedThemeRef = useRef<ResolvedStudioTheme>(props.resolvedTheme);
  const latestContextRef = useRef<{
    readonly theme: ResolvedStudioTheme;
    readonly locale: string;
    readonly promptMode: "copy" | "use";
  }>({
    theme: props.resolvedTheme,
    locale,
    promptMode,
  });
  latestContextRef.current = { theme: props.resolvedTheme, locale, promptMode };

  const initialIframeSrc = useMemo(() => {
    const bg = resolveStudioBgHex(latestContextRef.current.theme);
    return buildDiscoverIframeUrl(target.url, {
      theme: latestContextRef.current.theme,
      locale: latestContextRef.current.locale,
      bg,
      tab: initialTabRef.current,
      route: initialRouteRef.current,
      promptMode: latestContextRef.current.promptMode,
    });
  }, [target.url, attempt]);

  const postToEmbed = useCallback((message: ShellToDiscoverMessage) => {
    const contentWindow = iframeRef.current?.contentWindow;
    if (!contentWindow) return;
    contentWindow.postMessage(message, target.origin);
  }, [target.origin]);

  const refreshHostPacks = useCallback(async () => {
    try {
      const next = await fetchPacks();
      setPacksState(next);
    } catch {
      // Ignore transient local host pack polling failures.
    }
  }, []);

  const refreshHostJobs = useCallback(async () => {
    try {
      const jobs = await fetchApplicationJobs();
      const next = new Map<string, StudioPackInstallJob>();
      for (const job of jobs) {
        const packId = extractPackIdFromJob(job);
        if (packId === undefined) continue;
        next.set(packId, {
          id: job.id,
          packId,
          title: job.title,
          status: job.status,
          ...(job.progress === undefined ? {} : { progress: job.progress }),
          cancellable: job.cancellable,
        });
      }
      setHostPackJobs(next);
    } catch {
      // Ignore transient local host job polling failures.
    }
  }, []);

  useEffect(() => {
    void refreshHostPacks();
  }, [refreshHostPacks, props.app]);

  useEffect(() => {
    void refreshHostJobs();
    const unsubPacks = subscribeApplicationEvents(() => {
      void refreshHostPacks();
    }, { kinds: PACKS_EVENT_KINDS });
    const unsubJobs = subscribeApplicationEvents(() => {
      void refreshHostJobs();
    }, { kinds: JOBS_EVENT_KINDS });
    return () => {
      unsubPacks();
      unsubJobs();
    };
  }, [refreshHostPacks, refreshHostJobs]);

  const installingPackIds = useMemo(() => {
    const merged = new Set(localInstallingPackIds);
    for (const packId of hostPackJobs.keys()) merged.add(packId);
    return [...merged];
  }, [localInstallingPackIds, hostPackJobs]);

  const installingProgress = useMemo(() => {
    const out: Record<string, number> = {};
    for (const [packId, job] of hostPackJobs) {
      if (job.progress !== undefined) out[packId] = job.progress;
    }
    return out;
  }, [hostPackJobs]);

  useEffect(() => {
    if (status !== "ready") return;
    postToEmbed({
      type: "hypit:packs-state",
      packs: packsState,
      installingPackIds,
      ...(Object.keys(installingProgress).length > 0 ? { installingProgress } : {}),
    });
  }, [status, packsState, installingPackIds, installingProgress, postToEmbed]);

  useEffect(() => {
    if (status !== "ready") return;
    const onPopState = () => {
      const routeQuery = readDiscoverRouteFromSearch(window.location.search);
      const nextTab = readDiscoverTabFromSearch(window.location.search);
      if (nextTab !== null) setActiveTab(nextTab);
      postToEmbed({ type: "hypit:navigate", route: routeQuery });
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [status, postToEmbed]);

  const handleRetry = useCallback(() => {
    setTopbarOverlayOpen(false);
    setEmbedOverlayOpen(false);
    setStatus(initialStatus());
    setAttempt((value) => value + 1);
  }, []);

  useEffect(() => {
    if (status !== "ready") setEmbedOverlayOpen(false);
  }, [status]);

  useEffect(() => {
    if (status === "ready") return;
    const onOffline = () => setStatus("offline");
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", handleRetry);
    return () => {
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", handleRetry);
    };
  }, [status, handleRetry]);

  useEffect(() => {
    if (status !== "loading") return;
    const timer = window.setTimeout(() => setStatus("error"), DISCOVER_READY_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [status, attempt]);

  useLayoutEffect(() => {
    if (status !== "ready") {
      readySyncedRef.current = false;
      return;
    }
    const animate = readySyncedRef.current && lastPostedThemeRef.current !== props.resolvedTheme;
    readySyncedRef.current = true;
    lastPostedThemeRef.current = props.resolvedTheme;
    const topbarEl = document.querySelector<HTMLElement>(".home-shell > .studio-topbar");
    const topInset = topbarEl ? Math.round(topbarEl.getBoundingClientRect().height) : 64;
    postToEmbed({
      type: "hypit:context",
      theme: props.resolvedTheme,
      locale,
      bg: resolveStudioBgHex(props.resolvedTheme),
      promptMode,
      topInset,
      transition: {
        animate,
        durationMs: STUDIO_THEME_TRANSITION_MS,
        easing: STUDIO_THEME_TRANSITION_EASING,
      },
    });
  }, [status, props.resolvedTheme, locale, promptMode, postToEmbed]);

  useEffect(() => {
    if (!notice) return;
    const ms = notice.action !== undefined ? 8000 : notice.kind === "success" ? 2400 : 4000;
    const timer = window.setTimeout(() => setNotice(undefined), ms);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useLayoutEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== target.origin) return;
      if (iframeRef.current === null || event.source !== iframeRef.current.contentWindow) return;
      const message = parseDiscoverMessage(event.data);
      if (message === undefined) return;

      switch (message.type) {
        case "hypit:error":
          setEmbedOverlayOpen(false);
          setStatus("error");
          break;
        case "hypit:overlay":
          setEmbedOverlayOpen(message.open);
          break;
        case "hypit:ready": {
          setStatus("ready");
          if (pendingTabRef.current !== undefined) {
            postToEmbed({ type: "hypit:select-tab", tab: pendingTabRef.current });
            pendingTabRef.current = undefined;
          }
          break;
        }
        case "hypit:route": {
          initialRouteRef.current = message.route;
          syncDiscoverRouteToUrl(message.route, { push: true });
          break;
        }
        case "hypit:home-tabs": {
          setTabs(message.tabs);
          const resolvedActive = message.active ?? message.tabs[0]?.id ?? "explore";
          setActiveTab(resolvedActive);
          initialTabRef.current = resolvedActive;
          writeCachedDiscoverTabs(target.origin, message.tabs);
          break;
        }
        case "hypit:action": {
          switch (message.action) {
            case "copyPrompt": {
              void bridge.sendPrompt({ source: "prompt", text: message.text }).then((outcome) => {
                if (!isSurfacePromptDelivered(outcome) && !message.copied) {
                  void copyTextToClipboard(message.text)
                    .then((ok) => {
                      if (latestContextRef.current.promptMode !== "use") return;
                      if (ok) showNotice(t("discover.copiedPrompt"), "success");
                      else showNotice("Clipboard access was denied.", "error");
                    });
                }
              });
              break;
            }
            case "openExternal": {
              openExternalUrl(message.url);
              break;
            }
            case "createProject": {
              if (creatingProjectRef.current) return;
              creatingProjectRef.current = true;
              const name = message.name ?? t("discover.defaultProjectName");
              const mode = message.mode ?? "comments";
              void createProject({ name })
                .then(async (created) => {
                  await props.onRefresh();
                  props.onNavigate(`/projects/${encodeURIComponent(created.id)}/${mode}`);
                })
                .catch((error) => {
                  showNotice(error instanceof Error ? error.message : String(error), "error");
                })
                .finally(() => {
                  creatingProjectRef.current = false;
                });
              break;
            }
            case "installPack": {
              const { packId, claimCode } = message;
              setLocalInstallingPackIds((prev) => (prev.includes(packId) ? prev : [...prev, packId]));
              void installHostPack({
                packId,
                ...(claimCode === undefined ? {} : { claimCode }),
              })
                .then(async (result) => {
                  await refreshHostPacks();
                  showNotice(result.packId, "success");
                })
                .catch((error) => {
                  handlePackError(error);
                })
                .finally(() => {
                  setLocalInstallingPackIds((prev) => prev.filter((id) => id !== packId));
                });
              break;
            }
            case "newProjectFromPack": {
              if (creatingProjectRef.current) return;
              creatingProjectRef.current = true;
              const { packId, name, mode } = message;
              const runCreate = async () => {
                try {
                  return await createProjectFromPack(packId, name === undefined ? {} : { name });
                } catch (error) {
                  if (error instanceof ApplicationApiError && error.code === "pack-not-installed") {
                    setLocalInstallingPackIds((prev) => (prev.includes(packId) ? prev : [...prev, packId]));
                    try {
                      await installHostPack({ packId });
                      await refreshHostPacks();
                    } finally {
                      setLocalInstallingPackIds((prev) => prev.filter((id) => id !== packId));
                    }
                    return await createProjectFromPack(packId, name === undefined ? {} : { name });
                  }
                  throw error;
                }
              };
              void runCreate()
                .then(async (created) => {
                  await props.onRefresh();
                  const targetMode = mode ?? (created.hasTimeline ? "timeline" : created.hasCanvas ? "canvas" : "comments");
                  props.onNavigate(`/projects/${encodeURIComponent(created.project.id)}/${targetMode}`);
                })
                .catch((error) => {
                  handlePackError(error);
                })
                .finally(() => {
                  creatingProjectRef.current = false;
                });
              break;
            }
            case "navigate": {
              props.onNavigate(message.route);
              break;
            }
          }
          break;
        }
      }
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [target.origin, postToEmbed, props.onNavigate, props.onRefresh, refreshHostPacks, showNotice, handlePackError, t, bridge]);

  const handleSelectTab = useCallback((tab: string | null) => {
    const resolved = tab === "community" ? "community" : "explore";
    setActiveTab(resolved);
    initialTabRef.current = resolved;
    syncDiscoverTabToUrl(resolved);
    if (status === "ready") {
      postToEmbed({ type: "hypit:select-tab", tab: resolved });
    } else if (status === "loading") {
      pendingTabRef.current = resolved;
    }
  }, [status, postToEmbed]);

  const isFallback = status === "offline" || status === "error";
  const isEmbedOverlay = !isFallback && embedOverlayOpen && status === "ready";

  return (
    <div className={`home-shell${isEmbedOverlay ? " is-embed-overlay" : ""}`}>
      <Topbar
        surface={isFallback ? "projects" : "home"}
        themeSetting={props.themeSetting ?? props.app.settings.theme}
        capabilities={props.app.capabilities}
        account={props.app.account}
        onNavigate={props.onNavigate}
        onRefresh={props.onRefresh}
        onSetTheme={props.onSetTheme}
        onOverlayOpenChange={setTopbarOverlayOpen}
        {...(isFallback
          ? {
            onHomeClick: handleRetry,
          }
          : {
            home: {
              tabs,
              activeTab,
              onSelectTab: handleSelectTab,
            },
          })}
      />

      {isFallback ? (
        <ProjectsPage
          app={props.app}
          themeSetting={props.themeSetting ?? props.app.settings.theme}
          onNavigate={props.onNavigate}
          onRefresh={props.onRefresh}
          onRemoveProject={props.onRemoveProject}
          onSetTheme={props.onSetTheme}
          embedded
          banner={(
            <div className="discover-fallback-banner" role="status">
              <div className="discover-fallback-banner-copy">
                <WifiOff size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>{status === "offline" ? t("discover.offlineBanner") : t("discover.unavailableBanner")}</span>
              </div>
              <button
                type="button"
                className="studio-btn-secondary discover-fallback-retry"
                onClick={handleRetry}
              >
                <RefreshCw size={13} strokeWidth={1.75} aria-hidden="true" />
                <span>{t("discover.retry")}</span>
              </button>
            </div>
          )}
        />
      ) : (
        <main className={`discover-stage${topbarOverlayOpen ? " is-overlay-open" : ""}`}>
          <iframe
            key={`${target.url}:${attempt}`}
            ref={iframeRef}
            className={`discover-frame${status === "ready" ? " is-ready" : ""}${embedOverlayOpen && status === "ready" ? " is-embed-overlay" : ""}`}
            src={initialIframeSrc}
            title={t("discover.frameTitle")}
            allow="clipboard-write"
            onError={() => setStatus("error")}
            inert={status !== "ready"}
          />
          <div
            className="discover-loading"
            role="status"
            aria-label={t("discover.frameTitle")}
            aria-hidden={status === "ready"}
          >
            {[0, 1, 2].map((row) => (
              <div key={row}><span /><span /><span /></div>
            ))}
          </div>
        </main>
      )}

      <Notice
        message={notice?.message}
        kind={notice?.kind ?? "status"}
        noticeKey={notice?.id}
        closeLabel={t("notice.dismiss")}
        onClose={() => setNotice(undefined)}
      >
        {notice?.action !== undefined && (
          <button
            type="button"
            className="button primary"
            onClick={notice.action.onClick}
          >
            {notice.action.label}
          </button>
        )}
      </Notice>
    </div>
  );
}
