import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, WifiOff } from "lucide-react";
import {
  createProject,
  openExternalUrl,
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
  resolveDiscoverPromptMode,
  resolveStudioBgHex,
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
};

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
    typeof window !== "undefined" ? readDiscoverTabFromSearch(window.location.search) : null,
  );
  const [notice, setNotice] = useState<DiscoverNotice>();
  const noticeIdRef = useRef(0);
  const showNotice = useCallback((message: string, kind: DiscoverNotice["kind"]) => {
    noticeIdRef.current += 1;
    setNotice({ id: noticeIdRef.current, message, kind });
  }, []);

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const initialTabRef = useRef<string | null>(activeTab);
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
      promptMode: latestContextRef.current.promptMode,
    });
    // Intentionally recomputed only when target URL or retry attempt changes;
    // subsequent theme/locale/tab/promptMode updates sync live over postMessage without reloading the iframe.
  }, [target.url, attempt]);

  const postToEmbed = useCallback((message: ShellToDiscoverMessage) => {
    const contentWindow = iframeRef.current?.contentWindow;
    if (!contentWindow) return;
    contentWindow.postMessage(message, target.origin);
  }, [target.origin]);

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

  // Live-sync theme, locale, and exact resolved background color to the loaded Discover embed.
  // Runs in useLayoutEffect before parent App's applyStudioTheme so the postMessage enters the
  // iframe queue on the same pre-paint frame as the host's 160ms --studio-theme-weight animation.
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

  // Auto-dismiss transient feedback notices (e.g. prompt copied).
  useEffect(() => {
    if (!notice) return;
    const ms = notice.kind === "success" ? 2400 : 4000;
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
              void bridge.sendPrompt({ source: "prompt", text: message.text }).then((outcome) => {
                if (!isSurfacePromptDelivered(outcome) && !message.copied) {
                  // Fall back to host clipboard + Notice when standalone or rejected by the shell and the embed did not copy locally.
                  void copyTextToClipboard(message.text)
                    .then((ok) => {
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
  }, [target.origin, postToEmbed, props.onNavigate, props.onRefresh, showNotice, t, bridge]);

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
      />
    </div>
  );
}
