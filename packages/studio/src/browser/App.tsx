import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, Copy, LoaderCircle, Lock, RefreshCw } from "lucide-react";
import {
  ApplicationApiError,
  fetchApplication,
  subscribeApplicationEvents,
  updateSettings,
  type ApplicationProjection,
  type ApplicationTheme,
  type WorkspaceMode,
} from "./api.js";
import { HypitBrandMark } from "./brand.js";
import { HomePage } from "./HomePage.js";
import { ProjectWorkspace } from "./ProjectWorkspace.js";
import { SettingsPage } from "./SettingsPage.js";

type ParsedRoute =
  | { readonly kind: "home" }
  | { readonly kind: "settings" }
  | { readonly kind: "workspace"; readonly projectId: string; readonly mode: WorkspaceMode };

function parseRoute(pathname: string): ParsedRoute {
  if (pathname === "/settings" || pathname === "/settings/") return { kind: "settings" };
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

function LocalUnlockView({
  onRetry,
  onSilentCheck,
  retrying,
}: {
  readonly onRetry: () => void;
  readonly onSilentCheck: () => void;
  readonly retrying: boolean;
}) {
  const en = /^en(?:-|$)/i.test(navigator.language);
  const tr = (zh: string, enText: string) => (en ? enText : zh);
  const [copied, setCopied] = useState(false);
  const [pasteValue, setPasteValue] = useState("");
  const [unlocking, setUnlocking] = useState(false);
  const [unlockError, setUnlockError] = useState("");
  const command = "hypit open";

  useEffect(() => {
    const onFocus = () => onSilentCheck();
    const timer = window.setInterval(onSilentCheck, 3000);
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [onSilentCheck]);

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      /* Clipboard may be blocked on non-focused tabs. */
    }
  };

  const submitUnlock = async (event: React.FormEvent) => {
    event.preventDefault();
    const value = pasteValue.trim();
    if (!value || unlocking) return;
    setUnlocking(true);
    setUnlockError("");
    try {
      const response = await fetch("/api/application/auth/unlock", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: value }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { readonly error?: string };
        throw new Error(body.error ?? tr("授权码无效或已过期，请重新运行 hypit open。", "Invalid or expired code. Run hypit open again."));
      }
      setPasteValue("");
      onRetry();
    } catch (error) {
      setUnlockError(error instanceof Error ? error.message : String(error));
    } finally {
      setUnlocking(false);
    }
  };

  return (
    <div className="unlock-shell" role="main">
      <div className="unlock-card">
        <div className="unlock-brand">
          <HypitBrandMark />
          <span className="unlock-lock-pill">
            <Lock size={11} strokeWidth={1.8} aria-hidden="true" />
            <span>{tr("本机安全保护", "Local Guard")}</span>
          </span>
        </div>
        <h1>{tr("连接本地 Hypit 引擎", "Connect Local Hypit Engine")}</h1>
        <p className="unlock-desc">
          {tr(
            "为防止其他网页访问你的本机项目与文件，当前浏览器需要一次性本地授权。在终端运行下方命令即可完成解锁；如果系统默认浏览器不是当前浏览器，可将终端输出的授权链接粘贴到下方直接解锁。",
            "To protect your local projects and files from arbitrary websites, this browser needs a one-time local authorization. Run the command below in your terminal, or paste the printed authorization URL below if this is not your default browser.",
          )}
        </p>
        <div className="unlock-command-box">
          <code>{command}</code>
          <button
            type="button"
            className="studio-btn-secondary"
            onClick={() => void copyCommand()}
            aria-label={tr("复制命令", "Copy command")}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            <span>{copied ? tr("已复制", "Copied") : tr("复制", "Copy")}</span>
          </button>
        </div>
        <form className="unlock-paste-form" onSubmit={(e) => void submitUnlock(e)}>
          <input
            value={pasteValue}
            onChange={(e) => setPasteValue(e.target.value)}
            placeholder={tr("粘贴终端输出的授权链接（非默认浏览器时使用）", "Paste authorization URL for this browser (optional)")}
            disabled={unlocking}
          />
          <button type="submit" className="studio-btn-secondary" disabled={unlocking || !pasteValue.trim()}>
            {tr("解锁", "Unlock")}
          </button>
        </form>
        {unlockError && <p className="studio-field-error">{unlockError}</p>}
        <div className="unlock-actions">
          <button type="button" className="studio-btn-primary" disabled={retrying} onClick={onRetry}>
            <RefreshCw size={13} className={retrying ? "spin" : undefined} />
            <span>{tr("重新检测连接", "Check connection")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

export function App() {
  const [pathname, setPathname] = useState(() => location.pathname);
  const [app, setApp] = useState<ApplicationProjection>();
  const [loadError, setLoadError] = useState<{ readonly message: string; readonly unauthorized: boolean }>();
  const [checking, setChecking] = useState(false);
  const [prefersDark, setPrefersDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);

  const route = useMemo(() => parseRoute(pathname), [pathname]);

  const fetchState = useCallback((silent: boolean) => {
    if (!silent) setChecking(true);
    void fetchApplication()
      .then((data) => {
        setApp(data);
        setLoadError(undefined);
      })
      .catch((error) => {
        const unauthorized = error instanceof ApplicationApiError
          && (error.status === 401 || error.code === "authorization-required");
        setLoadError({
          message: error instanceof Error ? error.message : String(error),
          unauthorized,
        });
      })
      .finally(() => {
        if (!silent) setChecking(false);
      });
  }, []);

  const reload = useCallback(() => fetchState(false), [fetchState]);
  const silentCheck = useCallback(() => fetchState(true), [fetchState]);

  useEffect(() => {
    fetchState(true);
  }, [fetchState]);

  useEffect(() => {
    if (!app) return;
    return subscribeApplicationEvents(silentCheck);
  }, [app !== undefined, silentCheck]);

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
  const locale = app?.settings.locale ?? "zh-CN";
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
    if (route.kind === "home") document.title = "Hypit";
    else if (route.kind === "settings") document.title = /^en(?:-|$)/i.test(locale) ? "Settings — Hypit" : "设置 — Hypit";
  }, [route.kind, locale]);

  const navigate = useCallback((nextRoute: string) => {
    if (nextRoute === location.pathname) return;
    history.pushState(null, "", nextRoute);
    setPathname(nextRoute);
  }, []);

  const setTheme = useCallback((nextTheme: ApplicationTheme) => {
    setApp((prev) => prev ? { ...prev, settings: { ...prev.settings, theme: nextTheme } } : prev);
    void updateSettings({ theme: nextTheme }).catch(() => reload());
  }, [reload]);

  const setLocale = useCallback((nextLocale: string) => {
    setApp((prev) => prev ? { ...prev, settings: { ...prev.settings, locale: nextLocale } } : prev);
    void updateSettings({ locale: nextLocale }).catch(() => reload());
  }, [reload]);

  if (!app) {
    if (loadError?.unauthorized) {
      return <LocalUnlockView onRetry={reload} onSilentCheck={silentCheck} retrying={checking} />;
    }
    return (
      <div className="workspace-status-center" role="status">
        {loadError ? (
          <>
            <p className="studio-field-error">{loadError.message}</p>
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
      onNavigate={navigate}
      onRefresh={reload}
      onSetTheme={setTheme}
      onSetLocale={setLocale}
    />
  );
}
