import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, WifiOff } from "lucide-react";
import {
  extractPackIdFromJob,
  fetchApplicationJobs,
  fetchPacks,
  openExternalUrl,
  subscribeApplicationEvents,
  type ApplicationProjection,
  type ApplicationTheme,
  type StudioPackStateEntry,
} from "./api.js";
import { forwardCommunityRequest } from "./community/api.js";
import { useCommunityWindows } from "./community/CommunityWindows.js";
import { desktopBridge } from "./desktop-bridge.js";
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
  const target = useMemo(() => resolveClientDiscoverTarget(), []);
  const promptMode = resolveDiscoverPromptMode(desktopBridge !== undefined);

  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<DiscoverStatus>(initialStatus);
  const [topbarOverlayOpen, setTopbarOverlayOpen] = useState(false);

  const [tabs, setTabs] = useState<readonly DiscoverTab[]>(() => readCachedDiscoverTabs(target.origin));
  const [activeTab, setActiveTab] = useState<string | null>(() =>
    typeof window !== "undefined" ? (readDiscoverTabFromSearch(window.location.search) ?? "explore") : "explore",
  );
  const [packsState, setPacksState] = useState<readonly StudioPackStateEntry[]>([]);
  const [installingPackIds, setInstallingPackIds] = useState<readonly string[]>([]);
  const [notice, setNotice] = useState<DiscoverNotice>();
  const noticeIdRef = useRef(0);
  const showNotice = useCallback((message: string, kind: DiscoverNotice["kind"]) => {
    noticeIdRef.current += 1;
    setNotice({ id: noticeIdRef.current, message, kind });
  }, []);
  const windows = useCommunityWindows();

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const initialTabRef = useRef<string | null>(activeTab);
  const initialRouteRef = useRef<string>(
    typeof window !== "undefined" ? readDiscoverRouteFromSearch(window.location.search) : "",
  );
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

  const submittingRef = useRef(false);
  const refreshHostJobs = useCallback(async () => {
    try {
      const jobs = await fetchApplicationJobs();
      setInstallingPackIds(jobs.flatMap(job => extractPackIdFromJob(job) ?? []));
      // An Agent or the command line can also hand in a Pack while the page is open.
      const submitting = jobs.some(job => job.id.startsWith("pack.submit:"));
      if (submittingRef.current && !submitting) postToEmbed({ type: "hypit:community-changed" });
      submittingRef.current = submitting;
    } catch {
      // Ignore transient local host job polling failures.
    }
  }, [postToEmbed]);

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

  useEffect(() => {
    if (status !== "ready") return;
    // The page needs no more than this. The Host also reports folders on this computer.
    const packs = packsState.map(({ id, state, version }) => ({ id, state, ...(version === undefined ? {} : { version }) }));
    postToEmbed({ type: "hypit:packs-state", packs, installingPackIds });
  }, [status, packsState, installingPackIds, postToEmbed]);

  // The page asks who is signed in when it starts, and again after each of these changes.
  const { account } = props.app;
  const accountKey = JSON.stringify([account.status === "signed-in" || account.status === "needs-refresh", account.profile]);
  const reportedAccountRef = useRef(accountKey);
  useEffect(() => {
    if (status !== "ready" || reportedAccountRef.current === accountKey) return;
    reportedAccountRef.current = accountKey;
    postToEmbed({ type: "hypit:community-changed" });
  }, [status, accountKey, postToEmbed]);
  useEffect(() => windows.subscribe(() => postToEmbed({ type: "hypit:community-changed" })), [windows, postToEmbed]);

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
    setStatus(initialStatus());
    setAttempt((value) => value + 1);
  }, []);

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
    postToEmbed({
      type: "hypit:context",
      theme: props.resolvedTheme,
      locale,
      bg: resolveStudioBgHex(props.resolvedTheme),
      promptMode,
      transition: {
        animate,
        durationMs: STUDIO_THEME_TRANSITION_MS,
        easing: STUDIO_THEME_TRANSITION_EASING,
      },
    });
  }, [status, props.resolvedTheme, locale, promptMode, postToEmbed]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(undefined), notice.kind === "success" ? 2400 : 4000);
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
          setStatus("error");
          break;
        case "hypit:ready": {
          setStatus("ready");
          // A tab or the account menu can change the address while the page is still loading.
          const route = readDiscoverRouteFromSearch(window.location.search);
          if (route !== initialRouteRef.current) postToEmbed({ type: "hypit:navigate", route });
          break;
        }
        case "hypit:route": {
          initialRouteRef.current = message.route;
          syncDiscoverRouteToUrl(message.route, { push: !message.replace });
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
        case "hypit:request": {
          const { id, request } = message;
          if (request === undefined) {
            postToEmbed({ type: "hypit:response", id, status: 400, body: null });
            break;
          }
          void forwardCommunityRequest(request).then((response) => {
            postToEmbed({ type: "hypit:response", id, ...response });
            if (response.status === 401 && request.signIn) windows.signIn();
          });
          break;
        }
        case "hypit:action": {
          switch (message.action) {
            case "copyPrompt": {
              const copyPrompt = async () => {
                if (message.copied) return;
                const ok = await copyTextToClipboard(message.text);
                if (latestContextRef.current.promptMode !== "use") return;
                if (ok) showNotice(t("discover.copiedPrompt"), "success");
                else showNotice("Clipboard access was denied.", "error");
              };
              if (desktopBridge) void desktopBridge.submitPrompt({ action: message.send ? "send" : "draft", text: message.text }).catch(copyPrompt);
              else void copyPrompt();
              break;
            }
            case "openExternal": {
              openExternalUrl(message.url);
              break;
            }
            case "installPack": {
              windows.install({
                packId: message.packId,
                ...(message.version === undefined ? {} : { version: message.version }),
              });
              break;
            }
            case "newProjectFromPack": {
              windows.install({ packId: message.packId, project: message.name === undefined ? {} : { name: message.name } });
              break;
            }
            case "openSubmit": {
              windows.submit(message.packId);
              break;
            }
            case "editProfile": {
              windows.editProfile();
              break;
            }
          }
          break;
        }
      }
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [target.origin, postToEmbed, showNotice, windows, t]);

  const handleSelectTab = useCallback((tab: string | null) => {
    const resolved = tab === "community" ? "community" : "explore";
    setActiveTab(resolved);
    initialTabRef.current = resolved;
    syncDiscoverTabToUrl(resolved);
    if (status === "ready") postToEmbed({ type: "hypit:select-tab", tab: resolved });
  }, [status, postToEmbed]);

  const isFallback = status === "offline" || status === "error";

  return (
    <div className="home-shell">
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
            className={`discover-frame${status === "ready" ? " is-ready" : ""}`}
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
