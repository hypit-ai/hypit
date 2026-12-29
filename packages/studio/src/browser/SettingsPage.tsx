import { Select } from "@base-ui/react/select";
import type { CapabilityProtocolId } from "@hypit/execution/model";
import { useEffect, useRef, useState } from "react";
import {
  AppWindow,
  ArrowLeft,
  Check,
  ChevronDown,
  Coins,
  Copy,
  ExternalLink,
  Boxes,
  LogIn,
  LogOut,
  Minus,
  Monitor,
  Moon,
  Plus,
  RefreshCw,
  Sun,
  User,
  X,
} from "lucide-react";
import {
  cancelAccountLogin,
  completeAccountLogin,
  launchAccountLoginInNewTab,
  logoutAccount,
  refreshAccount,
  fetchAgentModelSettings,
  shouldInterceptLinkClick,
  updateSettings,
  type ApplicationProjection,
  type ApplicationTheme,
  type AgentModelSettings,
} from "./api.js";
import { HypitGuestAvatar } from "./brand.js";
import { useI18n, type StudioMessageKey } from "./shared/i18n.js";
import { LanguageMenu } from "./shared/LanguageMenu.js";
import {
  copyRenderDiagnosticsSnapshot,
  probeBrowserGraphicsCapabilities,
  subscribeVerifiedWorkerGpuInfo,
  type BrowserGraphicsCapabilities,
} from "./shared/render-diagnostics.js";
import { StudioDialog } from "./shared/StudioDialog.js";
import { useSurfaceBridge } from "./surface-bridge.js";
import { Topbar } from "./Topbar.js";

export type SettingsPageProps = {
  readonly app: ApplicationProjection;
  readonly themeSetting?: ApplicationTheme;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => void | Promise<void>;
  readonly onSetTheme: (theme: ApplicationTheme) => void;
};

type SettingsPane = "account" | "general" | "models";

const VALID_PANES: readonly SettingsPane[] = ["account", "general", "models"];

function parsePane(search: string): SettingsPane {
  const value = new URLSearchParams(search).get("pane");
  if (value !== null && (VALID_PANES as readonly string[]).includes(value)) {
    return value as SettingsPane;
  }
  return "account";
}

function buildBillingUrl(origin: string | undefined): string {
  try {
    return new URL("/account", origin || "https://hypit.ai").toString();
  } catch {
    return "https://hypit.ai/account";
  }
}

const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 32;
const DEFAULT_MODEL_VALUE = "__default__";

const PROTOCOL_LABEL_KEYS: Readonly<Record<CapabilityProtocolId, StudioMessageKey>> = {
  "image-generation.v1": "settings.defaults.protocol.image",
  "video-generation.v1": "settings.defaults.protocol.video",
  "speech-generation.v1": "settings.defaults.protocol.speech",
  "music-generation.v1": "settings.defaults.protocol.music",
  "sound-effect.v1": "settings.defaults.protocol.soundEffect",
  "video-matting.v1": "settings.defaults.protocol.matting",
  "video-enhance.v1": "settings.defaults.protocol.videoEnhance",
  "audio-separate.v1": "settings.defaults.protocol.audioSeparate",
  "video-depth.v1": "settings.defaults.protocol.videoDepth",
  "transcription.v1": "settings.defaults.protocol.transcription",
};

export function SettingsPage(props: SettingsPageProps) {
  const { locale, t } = useI18n();
  const bridge = useSurfaceBridge();
  const { settings, capabilities, account } = props.app;
  const managedAccount = account.mode === "managed";
  const signedIn = account.status === "signed-in" || account.status === "needs-refresh";
  const creditsLabel = account.balance?.credits !== undefined
    ? new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(account.balance.credits)
    : undefined;

  const [activePane, setActivePane] = useState<SettingsPane>(() =>
    typeof window !== "undefined" ? parsePane(window.location.search) : "account",
  );
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onPopState = () => setActivePane(parsePane(window.location.search));
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const selectPane = (next: SettingsPane) => {
    setActivePane(next);
    const nextUrl = next === "account" ? "/settings" : `/settings?pane=${next}`;
    if (window.location.pathname + window.location.search !== nextUrl) {
      window.history.replaceState(null, "", nextUrl);
    }
    scrollRef.current?.scrollTo({ top: 0 });
  };

  const [avatarFailed, setAvatarFailed] = useState(false);
  const rawAvatarUrl = account.profile?.avatarUrl;
  useEffect(() => {
    setAvatarFailed(false);
  }, [rawAvatarUrl]);
  const avatarUrl = signedIn && rawAvatarUrl && !avatarFailed
    ? `/api/application/account/avatar?v=${encodeURIComponent(rawAvatarUrl)}`
    : undefined;
  const accountDisplayName = signedIn
    ? (account.profile?.name?.trim() || t("account.defaultName"))
    : t("settings.account.notSignedIn");
  const accountInitial = (accountDisplayName.match(/[A-Za-z0-9\u4e00-\u9fff]/u)?.[0] ?? "H").toUpperCase();

  const [projectsDir, setProjectsDir] = useState(settings.defaultProjectsDir);
  const [savingDir, setSavingDir] = useState(false);
  const [savedDir, setSavedDir] = useState(false);
  const [dirError, setDirError] = useState("");
  useEffect(() => {
    setProjectsDir(settings.defaultProjectsDir);
  }, [settings.defaultProjectsDir]);
  const dirDirty = projectsDir.trim() !== settings.defaultProjectsDir;

  const [gpuCaps, setGpuCaps] = useState<BrowserGraphicsCapabilities | undefined>();
  const [diagCopyState, setDiagCopyState] = useState<"idle" | "copying" | "copied" | "failed">("idle");
  const diagCopyTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (activePane !== "general") return;
    let cancelled = false;
    const syncCaps = () => {
      void probeBrowserGraphicsCapabilities().then((caps) => {
        if (!cancelled) setGpuCaps(caps);
      });
    };
    syncCaps();
    const unsub = subscribeVerifiedWorkerGpuInfo(syncCaps);
    return () => {
      cancelled = true;
      unsub();
    };
  }, [activePane]);
  useEffect(() => () => {
    if (diagCopyTimerRef.current !== undefined) window.clearTimeout(diagCopyTimerRef.current);
  }, []);
  const handleCopyRenderDiagnostics = async () => {
    if (diagCopyState === "copying") return;
    setDiagCopyState("copying");
    const result = await copyRenderDiagnosticsSnapshot();
    setDiagCopyState(result.ok ? "copied" : "failed");
    if (diagCopyTimerRef.current !== undefined) window.clearTimeout(diagCopyTimerRef.current);
    diagCopyTimerRef.current = window.setTimeout(() => {
      diagCopyTimerRef.current = undefined;
      setDiagCopyState("idle");
    }, 2_200);
  };

  const [authBusy, setAuthBusy] = useState(false);
  const [refreshingAccount, setRefreshingAccount] = useState(false);
  const [authError, setAuthError] = useState("");
  const [confirmSignOutOpen, setConfirmSignOutOpen] = useState(false);
  const [manualCode, setManualCode] = useState("");
  const [showManualCode, setShowManualCode] = useState(false);
  const lastSilentAccountRefresh = useRef(0);
  useEffect(() => {
    if (!signedIn) setConfirmSignOutOpen(false);
  }, [signedIn]);

  useEffect(() => {
    if (activePane !== "account") return;
    let cancelled = false;
    const silentRefresh = () => {
      const now = Date.now();
      if (now - lastSilentAccountRefresh.current < 5_000) return;
      lastSilentAccountRefresh.current = now;
      void refreshAccount()
        .then(() => { if (!cancelled) return props.onRefresh(); })
        .catch(() => undefined);
    };
    silentRefresh();
    const onFocus = () => {
      if (document.visibilityState === "visible") silentRefresh();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
    };
  }, [activePane, props.onRefresh]);

  const [agentSettings, setAgentSettings] = useState<AgentModelSettings>();
  const [savingPreference, setSavingPreference] = useState(false);
  const [defaultsError, setDefaultsError] = useState("");
  const preferenceRead = useRef(0);

  const concurrencyValue = settings.executionConcurrency;
  const [concurrencyInput, setConcurrencyInput] = useState(String(concurrencyValue));
  const [savingConcurrency, setSavingConcurrency] = useState(false);
  const [concurrencyError, setConcurrencyError] = useState("");
  useEffect(() => {
    setConcurrencyInput(String(concurrencyValue));
  }, [concurrencyValue]);

  const saveConcurrency = async (next: number) => {
    const clamped = Math.min(MAX_CONCURRENCY, Math.max(MIN_CONCURRENCY, Math.round(next)));
    if (savingConcurrency) return;
    if (clamped === concurrencyValue) {
      setConcurrencyInput(String(clamped));
      setConcurrencyError("");
      return;
    }
    setSavingConcurrency(true);
    setConcurrencyError("");
    setConcurrencyInput(String(clamped));
    try {
      await updateSettings({ executionConcurrency: clamped });
      await props.onRefresh();
    } catch (error) {
      setConcurrencyInput(String(concurrencyValue));
      setConcurrencyError(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingConcurrency(false);
    }
  };

  const commitConcurrencyInput = async () => {
    const trimmed = concurrencyInput.trim();
    if (!/^\d+$/u.test(trimmed)) {
      setConcurrencyInput(String(concurrencyValue));
      return;
    }
    await saveConcurrency(Number(trimmed));
  };

  useEffect(() => {
    if (activePane !== "models") return;
    const refresh = () => {
      const read = ++preferenceRead.current;
      void fetchAgentModelSettings().then(next => {
        if (read !== preferenceRead.current) return;
        setAgentSettings(next);
        setDefaultsError("");
      }, error => {
        if (read === preferenceRead.current) setDefaultsError(error instanceof Error ? error.message : String(error));
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      ++preferenceRead.current;
      window.removeEventListener("focus", refresh);
    };
  }, [activePane, props.app.execution.catalogRevision]);

  const changeDefaultModel = async (protocol: CapabilityProtocolId, model: string) => {
    setSavingPreference(true);
    setDefaultsError("");
    try {
      await updateSettings({ defaultModels: { [protocol]: model || null } });
      const refreshed = await fetchAgentModelSettings();
      ++preferenceRead.current;
      setAgentSettings(refreshed);
    } catch (error) {
      setDefaultsError(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingPreference(false);
    }
  };

  const saveProjectsDir = async (event: React.FormEvent) => {
    event.preventDefault();
    const nextDir = projectsDir.trim();
    if (!nextDir || !dirDirty || savingDir) return;
    setSavingDir(true);
    setSavedDir(false);
    setDirError("");
    try {
      await updateSettings({ defaultProjectsDir: nextDir });
      props.onRefresh();
      setSavedDir(true);
    } catch (error) {
      setDirError(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingDir(false);
    }
  };

  const handleLogin = async () => {
    if (managedAccount || authBusy) return;
    setAuthBusy(true);
    setAuthError("");
    try {
      await launchAccountLoginInNewTab();
      props.onRefresh();
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogout = async () => {
    if (authBusy) return;
    setAuthBusy(true);
    setAuthError("");
    try {
      await logoutAccount();
      setConfirmSignOutOpen(false);
      await props.onRefresh();
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : String(error));
      await props.onRefresh();
    } finally {
      setAuthBusy(false);
    }
  };

  const handleRefreshAccount = async () => {
    if (refreshingAccount || authBusy) return;
    setRefreshingAccount(true);
    setAuthError("");
    lastSilentAccountRefresh.current = Date.now();
    try {
      await refreshAccount();
      await props.onRefresh();
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      setRefreshingAccount(false);
    }
  };

  const handleCompleteManual = async (event: React.FormEvent) => {
    event.preventDefault();
    const pending = account.pendingLogin;
    if (!pending || !manualCode.trim() || authBusy) return;
    setAuthBusy(true);
    setAuthError("");
    try {
      await completeAccountLogin(pending.id, manualCode.trim());
      setManualCode("");
      setShowManualCode(false);
      props.onRefresh();
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      setAuthBusy(false);
    }
  };

  const navItems: readonly {
    readonly id: SettingsPane;
    readonly label: string;
    readonly Icon: typeof User;
  }[] = [
    { id: "account", label: t("settings.nav.account"), Icon: User },
    { id: "general", label: t("settings.nav.general"), Icon: AppWindow },
    { id: "models", label: t("settings.nav.models"), Icon: Boxes },
  ];

  const billingUrl = buildBillingUrl(account.origin);

  return (
    <div className="settings-shell">
      <Topbar
        surface="settings"
        themeSetting={props.themeSetting ?? settings.theme}
        capabilities={capabilities}
        account={account}
        onNavigate={props.onNavigate}
        onRefresh={props.onRefresh}
        onSetTheme={props.onSetTheme}
      />

      <div className="settings-scroll" ref={scrollRef}>
        <div className="settings-layout">
        <aside className="settings-rail">
          <div className="settings-rail-top">
            <a
              href="/new-tab"
              className="settings-rail-back"
              onClick={(event) => {
                if (!shouldInterceptLinkClick(event)) return;
                event.preventDefault();
                props.onNavigate("/new-tab");
              }}
            >
              <ArrowLeft size={15} strokeWidth={1.75} aria-hidden="true" />
              <span>{t("settings.nav.back")}</span>
            </a>
          </div>

          <nav className="settings-rail-nav" aria-label={t("settings.nav.aria")}>
            {navItems.map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                className={`settings-rail-item${activePane === id ? " is-active" : ""}`}
                aria-current={activePane === id ? "page" : undefined}
                onClick={() => selectPane(id)}
              >
                <Icon size={15} strokeWidth={1.75} aria-hidden="true" />
                <span className="settings-rail-label">{label}</span>
              </button>
            ))}
          </nav>

          {signedIn && !managedAccount && (
            <div className="settings-rail-footer">
              <button
                type="button"
                className="settings-rail-signout"
                disabled={authBusy}
                onClick={() => {
                  setAuthError("");
                  setConfirmSignOutOpen(true);
                }}
              >
                <LogOut size={15} strokeWidth={1.75} aria-hidden="true" />
                <span>{t("settings.account.signOut")}</span>
              </button>
            </div>
          )}
        </aside>

        <main className="settings-pane">
          <div className="settings-pane-inner">
            {activePane === "account" && (
              <>
                <header className="settings-pane-head">
                  <h1>{t("settings.account.heading")}</h1>
                </header>

                <section className="settings-card">
                  <div className="settings-identity-row">
                    <div className={`settings-avatar-lg${signedIn ? " is-connected" : ""}`} aria-hidden="true">
                      {avatarUrl ? (
                        <img
                          className="studio-avatar-img"
                          src={avatarUrl}
                          alt=""
                          onError={() => setAvatarFailed(true)}
                        />
                      ) : signedIn ? (
                        <span>{accountInitial}</span>
                      ) : (
                        <HypitGuestAvatar />
                      )}
                    </div>

                    <div className="settings-identity-meta">
                      <div className="settings-identity-title">
                        <strong>{accountDisplayName}</strong>
                        {!signedIn && account.status === "reconnect" && (
                          <span className="settings-status-tag" data-warn="true">
                            {t("account.sessionExpired")}
                          </span>
                        )}
                      </div>
                      {signedIn ? (
                        account.profile?.email && <p>{account.profile.email}</p>
                      ) : (
                        <p>{t("account.signInHint")}</p>
                      )}
                    </div>

                    {signedIn ? (
                      <button
                        type="button"
                        className="icon-button settings-refresh-btn"
                        disabled={refreshingAccount || authBusy}
                        aria-label={t("account.refreshAria")}
                        title={t("account.refresh")}
                        onClick={() => void handleRefreshAccount()}
                      >
                        <RefreshCw size={14} strokeWidth={1.75} className={refreshingAccount ? "spin" : undefined} aria-hidden="true" />
                      </button>
                    ) : !managedAccount && (
                      <div className="settings-row-actions">
                        <button
                          type="button"
                          className="studio-btn-primary"
                          disabled={authBusy}
                          onClick={() => void handleLogin()}
                        >
                          <LogIn size={13} />
                          <span>{t("account.signInButton")}</span>
                        </button>
                      </div>
                    )}
                  </div>

                  {signedIn && creditsLabel !== undefined && (
                    <div className="settings-card-row">
                      <div className="settings-row-copy">
                        <strong>{t("account.credits")}</strong>
                      </div>
                      <div className="settings-balance-value">
                        <Coins size={16} strokeWidth={1.9} className="settings-balance-icon" aria-hidden="true" />
                        <span>{creditsLabel}</span>
                      </div>
                    </div>
                  )}

                  {!managedAccount && account.pendingLogin && (
                    <div className="settings-card-row settings-card-row--stack">
                      <div className="settings-row-copy">
                        <strong>{t("settings.account.pendingTitle")}</strong>
                        <p>{t("settings.account.pendingDescription")}</p>
                      </div>
                      <div className="settings-pending-actions">
                        <a
                          className="studio-btn-secondary"
                          href={account.pendingLogin.authorizationUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          <ExternalLink size={12} />
                          <span>{t("account.openAuthPage")}</span>
                        </a>
                        <button
                          type="button"
                          className="studio-btn-secondary"
                          disabled={authBusy}
                          onClick={() => {
                            setAuthBusy(true);
                            void cancelAccountLogin(account.pendingLogin?.id)
                              .then(() => {
                                setManualCode("");
                                setShowManualCode(false);
                                props.onRefresh();
                              })
                              .finally(() => setAuthBusy(false));
                          }}
                        >
                          {t("account.cancel")}
                        </button>
                        <button
                          type="button"
                          className="studio-text-link"
                          onClick={() => setShowManualCode((prev) => !prev)}
                        >
                          {showManualCode ? t("account.hideManualCode") : t("account.showManualCode")}
                        </button>
                      </div>
                      {showManualCode && (
                        <form className="settings-inline-form" onSubmit={(e) => void handleCompleteManual(e)}>
                          <input
                            className="settings-mono-input"
                            value={manualCode}
                            onChange={(e) => setManualCode(e.target.value)}
                            placeholder="code#state"
                            disabled={authBusy}
                          />
                          <button type="submit" className="studio-btn-primary" disabled={authBusy || !manualCode.trim()}>
                            {t("account.submit")}
                          </button>
                        </form>
                      )}
                    </div>
                  )}
                </section>

                {(authError || account.lastError) && (
                  <p className="studio-field-error">{authError || account.lastError}</p>
                )}

                <section className="settings-card">
                  <div className="settings-card-row">
                    <div className="settings-row-copy">
                      <strong>{t("settings.account.manageBilling")}</strong>
                      <p>{t("settings.account.manageBillingDescription")}</p>
                    </div>
                    <a
                      className={`${signedIn ? "studio-btn-primary" : "studio-btn-secondary"} settings-ext-link`}
                      href={billingUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <span>hypit.ai</span>
                      <ExternalLink size={13} strokeWidth={2} aria-hidden="true" />
                    </a>
                  </div>
                </section>
              </>
            )}

            {activePane === "general" && (
              <>
                <header className="settings-pane-head">
                  <h1>{t("settings.nav.general")}</h1>
                </header>

                {!bridge.embedded && (
                  <section className="settings-card">
                    <div className="settings-card-block">
                      <div className="settings-row-copy">
                        <strong>{t("settings.theme.title")}</strong>
                      </div>

                      <div className="settings-theme-grid" role="group" aria-label={t("settings.theme.title")}>
                        {([
                          { id: "light", label: t("theme.light"), Icon: Sun },
                          { id: "dark", label: t("theme.dark"), Icon: Moon },
                          { id: "system", label: t("theme.system"), Icon: Monitor },
                        ] as const).map((option) => {
                          const selected = settings.theme === option.id;
                          const OptionIcon = option.Icon;
                          return (
                            <button
                              key={option.id}
                              type="button"
                              className={`settings-theme-card${selected ? " is-selected" : ""}`}
                              aria-pressed={selected}
                              onClick={() => props.onSetTheme(option.id)}
                            >
                              <span className="settings-theme-swatch" data-preview={option.id} aria-hidden="true">
                                <span className="settings-swatch-layer" data-tone={option.id === "dark" ? "dark" : "light"}>
                                  <span className="settings-swatch-bar" />
                                  <span className="settings-swatch-body">
                                    <span className="settings-swatch-rail" />
                                    <span className="settings-swatch-stage">
                                      <span className="settings-swatch-card" />
                                      <span className="settings-swatch-card settings-swatch-card--short" />
                                    </span>
                                  </span>
                                </span>
                                {option.id === "system" && (
                                  <span className="settings-swatch-layer settings-swatch-layer--split" data-tone="dark">
                                    <span className="settings-swatch-bar" />
                                    <span className="settings-swatch-body">
                                      <span className="settings-swatch-rail" />
                                      <span className="settings-swatch-stage">
                                        <span className="settings-swatch-card" />
                                        <span className="settings-swatch-card settings-swatch-card--short" />
                                      </span>
                                    </span>
                                  </span>
                                )}
                              </span>
                              <span className="settings-theme-meta">
                                <span className="settings-theme-label">
                                  <OptionIcon size={13} strokeWidth={1.8} aria-hidden="true" />
                                  <span>{option.label}</span>
                                </span>
                                {selected && (
                                  <span className="settings-theme-check" aria-hidden="true">
                                    <Check size={11} strokeWidth={2.5} />
                                  </span>
                                )}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="settings-card-row">
                      <div className="settings-row-copy">
                        <strong>{t("settings.language.title")}</strong>
                      </div>
                      <LanguageMenu variant="button" />
                    </div>
                  </section>
                )}

                {capabilities.localFilesystem && (
                  <section className="settings-card">
                    <form className="settings-card-block" onSubmit={(e) => void saveProjectsDir(e)}>
                      <div className="settings-row-copy">
                        <strong>{t("settings.localProjects.defaultDirTitle")}</strong>
                        <p>{t("settings.localProjects.defaultDirDescription")}</p>
                      </div>
                      <div className="settings-inline-form">
                        <input
                          className="settings-mono-input"
                          value={projectsDir}
                          disabled={savingDir}
                          onChange={(e) => {
                            setProjectsDir(e.target.value);
                            setSavedDir(false);
                            setDirError("");
                          }}
                        />
                        {dirDirty && (
                          <button
                            type="button"
                            className="studio-btn-secondary"
                            disabled={savingDir}
                            onClick={() => {
                              setProjectsDir(settings.defaultProjectsDir);
                              setSavedDir(false);
                              setDirError("");
                            }}
                          >
                            {t("settings.localProjects.reset")}
                          </button>
                        )}
                        <button
                          type="submit"
                          className="studio-btn-primary"
                          disabled={savingDir || !dirDirty || !projectsDir.trim()}
                        >
                          {t("common.save")}
                        </button>
                      </div>
                      {savedDir && !dirDirty && (
                        <span className="settings-inline-saved">
                          <Check size={13} strokeWidth={2.2} aria-hidden="true" />
                          <span>{t("settings.localProjects.saved")}</span>
                        </span>
                      )}
                      {dirError && <p className="studio-field-error">{dirError}</p>}
                    </form>
                  </section>
                )}

                <section className="settings-card">
                  <div className="settings-card-row">
                    <div className="settings-row-copy">
                      <div className="settings-identity-title">
                        <strong>{t("settings.diagnostics.title")}</strong>
                        {gpuCaps !== undefined && (
                          <span
                            className="settings-status-tag"
                            data-warn={!gpuCaps.hardwareGpu ? "true" : undefined}
                          >
                            {gpuCaps.hardwareGpu
                              ? t("settings.diagnostics.hardwareGpu")
                              : gpuCaps.gpuRenderer !== undefined
                                ? t("settings.diagnostics.softwareGpu")
                                : t("settings.diagnostics.gpuUnavailable")}
                          </span>
                        )}
                      </div>
                      <p>
                        {gpuCaps === undefined
                          ? t("settings.diagnostics.description")
                          : gpuCaps.gpuRenderer !== undefined
                            ? (() => {
                                const backendTag = gpuCaps.gpuBackend === "webgl2"
                                  ? "WebGL 2"
                                  : gpuCaps.gpuBackend === "webgpu"
                                    ? "WebGPU"
                                    : undefined;
                                const label = backendTag ? `${gpuCaps.gpuRenderer} (${backendTag})` : gpuCaps.gpuRenderer;
                                return gpuCaps.hardwareGpu
                                  ? label
                                  : `${label} · ${t("settings.diagnostics.softwareFallbackHint")}`;
                              })()
                            : t("settings.diagnostics.gpuUnavailableHint")}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="studio-btn-secondary"
                      disabled={diagCopyState === "copying"}
                      onClick={() => void handleCopyRenderDiagnostics()}
                    >
                      {diagCopyState === "copied" ? (
                        <Check size={13} strokeWidth={2} aria-hidden="true" />
                      ) : (
                        <Copy size={13} strokeWidth={1.8} aria-hidden="true" />
                      )}
                      <span>
                        {diagCopyState === "copied"
                          ? t("settings.diagnostics.copied")
                          : diagCopyState === "failed"
                            ? t("settings.diagnostics.copyFailed")
                            : t("settings.diagnostics.copyButton")}
                      </span>
                    </button>
                  </div>
                </section>
              </>
            )}

            {activePane === "models" && (
              <>
                <header className="settings-pane-head">
                  <h1>{t("settings.nav.models")}</h1>
                </header>

                <section className="settings-card">
                  <div className="settings-card-row">
                    <div className="settings-row-copy">
                      <strong>{t("settings.concurrency.title")}</strong>
                      <p>{t("settings.concurrency.description")}</p>
                    </div>
                    <div className="settings-stepper" role="group" aria-label={t("settings.concurrency.title")}>
                      <button
                        type="button"
                        className="settings-stepper-btn"
                        aria-label={t("settings.concurrency.decrease")}
                        disabled={savingConcurrency || concurrencyValue <= MIN_CONCURRENCY}
                        onClick={() => void saveConcurrency(concurrencyValue - 1)}
                      >
                        <Minus size={13} strokeWidth={2} aria-hidden="true" />
                      </button>
                      <input
                        type="number"
                        inputMode="numeric"
                        className="settings-stepper-input"
                        aria-label={t("settings.concurrency.title")}
                        min={MIN_CONCURRENCY}
                        max={MAX_CONCURRENCY}
                        step={1}
                        value={concurrencyInput}
                        disabled={savingConcurrency}
                        onChange={(event) => {
                          setConcurrencyInput(event.target.value);
                          setConcurrencyError("");
                        }}
                        onBlur={() => void commitConcurrencyInput()}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.currentTarget.blur();
                          } else if (event.key === "Escape") {
                            setConcurrencyInput(String(concurrencyValue));
                            setConcurrencyError("");
                            event.currentTarget.blur();
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="settings-stepper-btn"
                        aria-label={t("settings.concurrency.increase")}
                        disabled={savingConcurrency || concurrencyValue >= MAX_CONCURRENCY}
                        onClick={() => void saveConcurrency(concurrencyValue + 1)}
                      >
                        <Plus size={13} strokeWidth={2} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                </section>
                {concurrencyError && <p role="alert" className="studio-field-error">{concurrencyError}</p>}

                {(!defaultsError || agentSettings) && (
                  <section className="settings-card">
                    <div className="settings-card-row">
                      <div className="settings-row-copy">
                        <strong>{t("settings.defaults.title")}</strong>
                        <p>{t("settings.defaults.description")}</p>
                      </div>
                    </div>
                    {(Object.keys(PROTOCOL_LABEL_KEYS) as CapabilityProtocolId[]).map(protocol => {
                      const label = t(PROTOCOL_LABEL_KEYS[protocol]);
                      if (!agentSettings) {
                        return (
                          <div className="settings-card-row settings-model-row" key={protocol} aria-busy="true">
                            <div className="settings-row-copy">
                              <strong>{label}</strong>
                            </div>
                            <span className="settings-select-skeleton" aria-hidden="true" />
                          </div>
                        );
                      }
                      const models = agentSettings.models.filter(model => model.protocol === protocol);
                      const saved = agentSettings.defaultModels[protocol];
                      if (models.length === 0 && !saved) return null;
                      const officialId = agentSettings.officialDefaults?.[protocol];
                      const officialTitle = officialId ? models.find(model => model.id === officialId)?.title ?? officialId : undefined;
                      const savedTitle = saved ? models.find(model => model.id === saved)?.title ?? saved : undefined;
                      const missing = Boolean(saved && !models.some(model => model.id === saved));
                      const selectValue = saved ?? DEFAULT_MODEL_VALUE;
                      const triggerLabel = savedTitle ?? officialTitle ?? t("settings.defaults.unset");
                      const defaultOptionLabel = officialTitle ? t("settings.defaults.default") : t("settings.defaults.unset");
                      const items = [
                        { value: DEFAULT_MODEL_VALUE, label: defaultOptionLabel },
                        ...(missing && saved ? [{ value: saved, label: saved }] : []),
                        ...models.map(model => ({ value: model.id, label: model.title })),
                      ];
                      return (
                        <div className="settings-card-row settings-model-row" key={protocol}>
                          <div className="settings-row-copy">
                            <strong>{label}</strong>
                            {missing && <p className="settings-default-warning">{t("settings.defaults.missing")}</p>}
                          </div>
                          <Select.Root
                            items={items}
                            value={selectValue}
                            disabled={savingPreference || (!saved && models.length === 0)}
                            modal={false}
                            onValueChange={next => {
                              if (next === null) return;
                              const resolved = next === DEFAULT_MODEL_VALUE ? "" : next;
                              if (resolved === (saved ?? "")) return;
                              void changeDefaultModel(protocol, resolved);
                            }}
                          >
                            <Select.Trigger
                              className="settings-select select-trigger dropdown-trigger"
                              aria-label={label}
                            >
                              <span
                                className={`select-value${!savedTitle && !officialTitle ? " is-muted" : ""}`}
                                title={triggerLabel}
                              >
                                {triggerLabel}
                              </span>
                              {!saved && officialTitle && (
                                <span className="select-value-hint" aria-hidden="true">
                                  {t("settings.defaults.default")}
                                </span>
                              )}
                              <Select.Icon className="dropdown-chevron">
                                <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
                              </Select.Icon>
                            </Select.Trigger>
                            <Select.Portal>
                              <Select.Positioner
                                className="dropdown-positioner"
                                align="end"
                                alignItemWithTrigger={false}
                                sideOffset={6}
                                collisionPadding={12}
                              >
                                <Select.Popup className="dropdown-content settings-select-menu" data-dropdown-content="">
                                  <Select.List className="dropdown-list">
                                    <Select.Item value={DEFAULT_MODEL_VALUE} className="dropdown-item">
                                      <Select.ItemText className="dropdown-item-label">
                                        {defaultOptionLabel}
                                      </Select.ItemText>
                                      {officialTitle && (
                                        <span className="dropdown-item-hint">{officialTitle}</span>
                                      )}
                                      <span className="dropdown-item-check-slot" aria-hidden="true">
                                        <Select.ItemIndicator className="dropdown-item-check">
                                          <Check size={14} strokeWidth={2} />
                                        </Select.ItemIndicator>
                                      </span>
                                    </Select.Item>
                                    {(missing || models.length > 0) && (
                                      <div className="dropdown-separator" aria-hidden="true" />
                                    )}
                                    {missing && saved && (
                                      <Select.Item value={saved} disabled className="dropdown-item">
                                        <Select.ItemText className="dropdown-item-label">{saved}</Select.ItemText>
                                        <span className="dropdown-item-check-slot" aria-hidden="true">
                                          <Select.ItemIndicator className="dropdown-item-check">
                                            <Check size={14} strokeWidth={2} />
                                          </Select.ItemIndicator>
                                        </span>
                                      </Select.Item>
                                    )}
                                    {models.map(model => (
                                      <Select.Item key={model.id} value={model.id} className="dropdown-item">
                                        <Select.ItemText className="dropdown-item-label">{model.title}</Select.ItemText>
                                        <span className="dropdown-item-check-slot" aria-hidden="true">
                                          <Select.ItemIndicator className="dropdown-item-check">
                                            <Check size={14} strokeWidth={2} />
                                          </Select.ItemIndicator>
                                        </span>
                                      </Select.Item>
                                    ))}
                                  </Select.List>
                                </Select.Popup>
                              </Select.Positioner>
                            </Select.Portal>
                          </Select.Root>
                        </div>
                      );
                    })}
                  </section>
                )}
                {defaultsError && <p role="alert" className="studio-field-error">{defaultsError}</p>}
              </>
            )}
          </div>
        </main>
        </div>
      </div>

      <StudioDialog
        open={confirmSignOutOpen}
        title={t("settings.account.signOutDialog.title")}
        className="studio-modal"
        onOpenChange={(open) => {
          if (!open && !authBusy) {
            setConfirmSignOutOpen(false);
            setAuthError("");
          }
        }}
      >
        <header className="studio-modal-header">
          <h3>{t("settings.account.signOutDialog.title")}</h3>
          <button
            type="button"
            className="studio-chrome-btn"
            disabled={authBusy}
            onClick={() => {
              setConfirmSignOutOpen(false);
              setAuthError("");
            }}
            aria-label={t("common.close")}
          >
            <X size={15} />
          </button>
        </header>
        <p className="studio-modal-copy">
          {t("settings.account.signOutDialog.body")}
        </p>
        {authError && <p className="studio-field-error">{authError}</p>}
        <footer className="studio-modal-footer">
          <button
            type="button"
            className="studio-btn-secondary"
            disabled={authBusy}
            onClick={() => {
              setConfirmSignOutOpen(false);
              setAuthError("");
            }}
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="button danger studio-btn-danger"
            disabled={authBusy}
            onClick={() => void handleLogout()}
          >
            <LogOut size={13} strokeWidth={1.8} aria-hidden="true" />
            <span>{t("settings.account.signOutDialog.confirm")}</span>
          </button>
        </footer>
      </StudioDialog>
    </div>
  );
}
