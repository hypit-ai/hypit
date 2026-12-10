import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LoaderCircle, RefreshCw, Wifi, WifiOff } from "lucide-react";
import {
  createProject,
  type ApplicationProjection,
  type ApplicationTheme,
} from "./api.js";
import {
  buildDiscoverIframeUrl,
  DISCOVER_READY_TIMEOUT_MS,
  parseDiscoverMessage,
  readCachedDiscoverTabs,
  readDiscoverTabFromSearch,
  resolveClientDiscoverTarget,
  resolveStudioBgHex,
  syncDiscoverTabToUrl,
  writeCachedDiscoverTabs,
  type DiscoverTab,
  type ShellToDiscoverMessage,
} from "./discover-bridge.js";
import { ProjectsPage } from "./ProjectsPage.js";
import { useI18n } from "./shared/i18n.js";
import { Notice } from "./shared/Notice.js";
import type { ResolvedStudioTheme } from "./shared/theme.js";
import { Topbar } from "./Topbar.js";

export type DiscoverPageProps = {
  readonly app: ApplicationProjection;
  readonly resolvedTheme: ResolvedStudioTheme;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => void | Promise<void>;
  readonly onSetTheme: (theme: ApplicationTheme) => void;
};

type DiscoverStatus = "loading" | "ready" | "fallback";
type FallbackReason = "offline" | "timeout" | "error";
type SessionReachability = "unknown" | "reachable" | "unreachable";

/**
 * Process-session reachability memory so navigating `/new-tab (fallback)` -> `/settings` -> `/new-tab`
 * while offline or when Discover is unreachable returns to the local Projects fallback instantaneously
 * instead of stalling 3.5s on every route transition.
 */
let sessionReachability: SessionReachability = "unknown";
let sessionFallbackReason: FallbackReason | undefined;

function isNavigatorOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

export function DiscoverPage(props: DiscoverPageProps) {
  const { locale, t } = useI18n();
  const target = useMemo(() => resolveClientDiscoverTarget(), []);

  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<DiscoverStatus>(() => {
    if (isNavigatorOffline()) {
      sessionReachability = "unreachable";
      sessionFallbackReason = "offline";
      return "fallback";
    }
    if (sessionReachability === "unreachable") {
      return "fallback";
    }
    return "loading";
  });
  const [fallbackReason, setFallbackReason] = useState<FallbackReason | undefined>(() => {
    if (isNavigatorOffline()) return "offline";
    if (sessionReachability === "unreachable") return sessionFallbackReason ?? "timeout";
    return undefined;
  });
  const [reconnected, setReconnected] = useState(false);
  const [showSpinner, setShowSpinner] = useState(false);
  const [topbarOverlayOpen, setTopbarOverlayOpen] = useState(false);

  // Only pre-populate cached category tabs when Discover was already confirmed reachable in this session,
  // avoiding a misleading flash of tabs that disappear on an offline/unreachable cold start.
  const [tabs, setTabs] = useState<readonly DiscoverTab[]>(() =>
    sessionReachability === "reachable" ? readCachedDiscoverTabs(target.origin) : [],
  );
  const [activeTab, setActiveTab] = useState<string | null>(() =>
    typeof window !== "undefined" ? readDiscoverTabFromSearch(window.location.search) : null,
  );
  const [notice, setNotice] = useState<string>();

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const initialTabRef = useRef<string | null>(activeTab);
  const pendingTabRef = useRef<string | null | undefined>(undefined);
  const creatingProjectRef = useRef(false);
  const latestContextRef = useRef<{ readonly theme: ResolvedStudioTheme; readonly locale: string }>({
    theme: props.resolvedTheme,
    locale,
  });
  latestContextRef.current = { theme: props.resolvedTheme, locale };

  const enterFallback = useCallback((reason: FallbackReason) => {
    sessionReachability = "unreachable";
    sessionFallbackReason = reason;
    setReconnected(false);
    setFallbackReason(reason);
    setStatus("fallback");
    setTopbarOverlayOpen(false);
  }, []);

  const initialIframeSrc = useMemo(() => {
    const bg = resolveStudioBgHex(latestContextRef.current.theme);
    return buildDiscoverIframeUrl(target.url, {
      theme: latestContextRef.current.theme,
      locale: latestContextRef.current.locale,
      bg,
      tab: initialTabRef.current,
    });
    // Intentionally recomputed only when target URL or retry attempt changes;
    // subsequent theme/locale/tab updates sync live over postMessage without reloading the iframe.
  }, [target.url, attempt]);

  const postToEmbed = useCallback((message: ShellToDiscoverMessage) => {
    const contentWindow = iframeRef.current?.contentWindow;
    if (!contentWindow) return;
    contentWindow.postMessage(message, target.origin);
  }, [target.origin]);

  const handleRetry = useCallback(() => {
    if (isNavigatorOffline()) {
      enterFallback("offline");
      return;
    }
    sessionReachability = "unknown";
    sessionFallbackReason = undefined;
    setReconnected(false);
    setFallbackReason(undefined);
    setStatus("loading");
    setAttempt((value) => value + 1);
  }, [enterFallback]);

  // Track connectivity changes gently: immediately fall back if connection drops while loading,
  // and offer a one-click return banner (never yanking the user off Projects) when back online.
  useEffect(() => {
    const onOffline = () => {
      if (status === "loading") {
        enterFallback("offline");
      } else if (status === "fallback") {
        sessionReachability = "unreachable";
        sessionFallbackReason = "offline";
        setFallbackReason("offline");
        setReconnected(false);
      }
    };
    const onOnline = () => {
      if (status === "fallback") {
        sessionReachability = "unknown";
        sessionFallbackReason = undefined;
        setReconnected(true);
      }
    };
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
    };
  }, [status, enterFallback]);

  // Arm load timeout and delayed spinner while waiting for `hypit:ready`.
  useEffect(() => {
    if (status !== "loading") {
      setShowSpinner(false);
      return;
    }
    const spinnerTimer = window.setTimeout(() => setShowSpinner(true), 350);
    const timeoutTimer = window.setTimeout(() => {
      enterFallback(isNavigatorOffline() ? "offline" : "timeout");
    }, DISCOVER_READY_TIMEOUT_MS);
    return () => {
      window.clearTimeout(spinnerTimer);
      window.clearTimeout(timeoutTimer);
    };
  }, [status, attempt, enterFallback]);

  // Live-sync theme, locale, and exact resolved background color to the loaded Discover embed.
  useEffect(() => {
    if (status !== "ready") return;
    postToEmbed({
      type: "hypit:context",
      theme: props.resolvedTheme,
      locale,
      bg: resolveStudioBgHex(props.resolvedTheme),
    });
  }, [status, props.resolvedTheme, locale, postToEmbed]);

  // Auto-dismiss transient feedback notices (e.g. prompt copied).
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(undefined), 3200);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // Listen for validated messages from the Discover iframe.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== target.origin) return;
      if (iframeRef.current === null || event.source !== iframeRef.current.contentWindow) return;
      const message = parseDiscoverMessage(event.data);
      if (message === undefined) return;

      switch (message.type) {
        case "hypit:ready": {
          sessionReachability = "reachable";
          sessionFallbackReason = undefined;
          setReconnected(false);
          setStatus("ready");
          setFallbackReason(undefined);
          if (pendingTabRef.current !== undefined) {
            postToEmbed({ type: "hypit:select-tab", tab: pendingTabRef.current });
            pendingTabRef.current = undefined;
          } else if (initialTabRef.current !== null) {
            postToEmbed({ type: "hypit:select-tab", tab: initialTabRef.current });
          }
          break;
        }
        case "hypit:home-tabs": {
          setTabs(message.tabs);
          setActiveTab(message.active);
          initialTabRef.current = message.active;
          syncDiscoverTabToUrl(message.active);
          writeCachedDiscoverTabs(target.origin, message.tabs);
          break;
        }
        case "hypit:action": {
          switch (message.action) {
            case "copyPrompt": {
              void navigator.clipboard.writeText(message.text)
                .then(() => setNotice(t("discover.copiedPrompt")))
                .catch((error) => setNotice(error instanceof Error ? error.message : String(error)));
              break;
            }
            case "openExternal": {
              window.open(message.url, "_blank", "noopener,noreferrer");
              break;
            }
            case "createProject": {
              if (creatingProjectRef.current) return;
              creatingProjectRef.current = true;
              const name = message.name ?? t("discover.defaultProjectName");
              const mode = message.mode ?? "timeline";
              void createProject({ name })
                .then(async (created) => {
                  await props.onRefresh();
                  props.onNavigate(`/projects/${encodeURIComponent(created.id)}/${mode}`);
                })
                .catch((error) => {
                  setNotice(error instanceof Error ? error.message : String(error));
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
  }, [target.origin, postToEmbed, props.onNavigate, props.onRefresh, t]);

  const handleSelectTab = useCallback((tab: string | null) => {
    setActiveTab(tab);
    initialTabRef.current = tab;
    syncDiscoverTabToUrl(tab);
    if (status === "ready") {
      postToEmbed({ type: "hypit:select-tab", tab });
    } else if (status === "loading") {
      pendingTabRef.current = tab;
    }
  }, [status, postToEmbed]);

  const isFallback = status === "fallback";
  const showRemoteTabs = !isFallback && tabs.length > 0;

  return (
    <div className="home-shell">
      <Topbar
        surface={isFallback ? "projects" : "home"}
        variant="solid"
        themeSetting={props.app.settings.theme}
        capabilities={props.app.capabilities}
        account={props.app.account}
        onNavigate={props.onNavigate}
        onRefresh={props.onRefresh}
        onSetTheme={props.onSetTheme}
        onOverlayOpenChange={setTopbarOverlayOpen}
        {...(isFallback
          ? {
            onHomeClick: reconnected ? handleRetry : () => undefined,
          }
          : {
            home: {
              tabs: showRemoteTabs ? tabs : [],
              activeTab,
              onSelectTab: handleSelectTab,
            },
          })}
      />

      {isFallback ? (
        <ProjectsPage
          app={props.app}
          onNavigate={props.onNavigate}
          onRefresh={props.onRefresh}
          onSetTheme={props.onSetTheme}
          embedded
          banner={(
            <div className={`discover-fallback-banner${reconnected ? " is-reconnected" : ""}`} role="status">
              <div className="discover-fallback-banner-copy">
                {reconnected
                  ? <Wifi size={14} strokeWidth={1.75} aria-hidden="true" />
                  : <WifiOff size={14} strokeWidth={1.75} aria-hidden="true" />}
                <span>
                  {reconnected
                    ? t("discover.reconnectedBanner")
                    : fallbackReason === "offline"
                      ? t("discover.offlineBanner")
                      : t("discover.unavailableBanner")}
                </span>
              </div>
              <button
                type="button"
                className="projects-sort discover-fallback-retry"
                onClick={handleRetry}
              >
                <RefreshCw size={13} strokeWidth={1.75} aria-hidden="true" />
                <span>{reconnected ? t("discover.openDiscover") : t("discover.retry")}</span>
              </button>
            </div>
          )}
        />
      ) : (
        <main className={`discover-stage${topbarOverlayOpen ? " is-overlay-open" : ""}`}>
          <iframe
            key={`${target.url}:${attempt}`}
            ref={iframeRef}
            className={`discover-frame${status === "ready" ? " is-ready" : ""}`}
            src={initialIframeSrc}
            title={t("discover.frameTitle")}
            allow="clipboard-write"
            onError={() => enterFallback("error")}
          />
          {status === "loading" && showSpinner && (
            <div className="discover-loading" role="status" aria-label={t("discover.frameTitle")}>
              <LoaderCircle size={20} className="spin" />
            </div>
          )}
        </main>
      )}

      <Notice
        message={notice}
        closeLabel={t("notice.dismiss")}
        onClose={() => setNotice(undefined)}
      />
    </div>
  );
}
