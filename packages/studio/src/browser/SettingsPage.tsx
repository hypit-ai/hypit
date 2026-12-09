import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  Coins,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  LogIn,
  LogOut,
  Monitor,
  Moon,
  Pencil,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Sun,
  Trash2,
  User,
  X,
} from "lucide-react";
import {
  beginAccountLogin,
  cancelAccountLogin,
  completeAccountLogin,
  logoutAccount,
  refreshAccount,
  removeByokOverride,
  shouldInterceptLinkClick,
  updateSettings,
  upsertByokOverride,
  type ApplicationByokOverride,
  type ApplicationByokProvider,
  type ApplicationProjection,
  type ApplicationTheme,
} from "./api.js";
import { useI18n, type StudioMessageKey } from "./shared/i18n.js";
import { LanguageMenu } from "./shared/LanguageMenu.js";
import { StudioDialog } from "./shared/StudioDialog.js";
import { Topbar } from "./Topbar.js";

export type SettingsPageProps = {
  readonly app: ApplicationProjection;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => void;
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

type ProviderOption = {
  readonly id: ApplicationByokProvider;
  readonly chipLabel?: string;
  readonly chipLabelKey?: StudioMessageKey;
  readonly defaultLabel?: string;
  readonly defaultLabelKey?: StudioMessageKey;
  readonly baseUrl: string;
};

const PROVIDER_OPTIONS: readonly ProviderOption[] = [
  { id: "hypihub", chipLabel: "Hypit", defaultLabel: "Hypit API Key", baseUrl: "https://hypit.ai" },
  { id: "openai-compatible", chipLabel: "OpenAI Compatible", defaultLabel: "OpenAI Compatible", baseUrl: "https://api.openai.com/v1" },
  { id: "fal", chipLabel: "fal.ai", defaultLabel: "fal.ai", baseUrl: "https://queue.fal.run" },
  { id: "replicate", chipLabel: "Replicate", defaultLabel: "Replicate", baseUrl: "https://api.replicate.com/v1" },
  {
    id: "custom",
    chipLabelKey: "settings.byok.providerCustom",
    defaultLabelKey: "settings.byok.providerCustomEndpoint",
    baseUrl: "https://api.example.com/v1",
  },
];

function findProviderOption(provider: ApplicationByokProvider): ProviderOption {
  return PROVIDER_OPTIONS.find((item) => item.id === provider) ?? PROVIDER_OPTIONS[0]!;
}

function parseModelList(text: string): string[] {
  return text
    .split(/[,\n]+/u)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function SettingsPage(props: SettingsPageProps) {
  const { locale, t, plural } = useI18n();
  const { settings, capabilities, account, byok } = props.app;
  const signedIn = account.status === "signed-in" || account.status === "needs-refresh";
  const creditsLabel = account.balance?.credits !== undefined
    ? new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(account.balance.credits)
    : undefined;
  const activeByokCount = byok.filter((item) => item.enabled).length;

  const [activePane, setActivePane] = useState<SettingsPane>(() =>
    typeof window !== "undefined" ? parsePane(window.location.search) : "account",
  );
  const paneRef = useRef<HTMLElement>(null);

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
    paneRef.current?.scrollTo({ top: 0 });
    window.scrollTo({ top: 0 });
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

  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState("");
  const [manualCode, setManualCode] = useState("");
  const [showManualCode, setShowManualCode] = useState(false);

  const [byokOpen, setByokOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<ApplicationByokOverride>();
  const [byokLabel, setByokLabel] = useState("");
  const [byokProvider, setByokProvider] = useState<ApplicationByokProvider>("hypihub");
  const [byokBaseUrl, setByokBaseUrl] = useState(findProviderOption("hypihub").baseUrl);
  const [byokModelsText, setByokModelsText] = useState("");
  const [byokApiKey, setByokApiKey] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [byokBusy, setByokBusy] = useState(false);
  const [byokError, setByokError] = useState("");
  const [byokRowBusyId, setByokRowBusyId] = useState<string>();
  const [byokListError, setByokListError] = useState("");

  const resolveProviderChipLabel = (option: ProviderOption): string =>
    option.chipLabelKey !== undefined ? t(option.chipLabelKey) : (option.chipLabel ?? option.id);

  const resolveProviderDefaultLabel = (option: ProviderOption): string =>
    option.defaultLabelKey !== undefined ? t(option.defaultLabelKey) : (option.defaultLabel ?? option.id);

  const resolveProviderName = (provider: ApplicationByokProvider): string =>
    resolveProviderChipLabel(findProviderOption(provider));

  const openNewByok = () => {
    const initial = findProviderOption("hypihub");
    setEditingRule(undefined);
    setByokProvider("hypihub");
    setByokLabel(resolveProviderDefaultLabel(initial));
    setByokBaseUrl(initial.baseUrl);
    setByokModelsText("");
    setByokApiKey("");
    setShowApiKey(false);
    setByokError("");
    setByokOpen(true);
  };

  const openEditByok = (rule: ApplicationByokOverride) => {
    setEditingRule(rule);
    setByokProvider(rule.provider);
    setByokLabel(rule.label);
    setByokBaseUrl(rule.baseUrl);
    setByokModelsText(rule.models.join(", "));
    setByokApiKey("");
    setShowApiKey(false);
    setByokError("");
    setByokOpen(true);
  };

  const selectByokProvider = (next: ApplicationByokProvider) => {
    const prevOpt = findProviderOption(byokProvider);
    const nextOpt = findProviderOption(next);
    setByokProvider(next);
    if (!editingRule) {
      if (byokLabel.trim() === "" || byokLabel.trim() === resolveProviderDefaultLabel(prevOpt)) {
        setByokLabel(resolveProviderDefaultLabel(nextOpt));
      }
      if (byokBaseUrl.trim() === "" || byokBaseUrl.trim() === prevOpt.baseUrl) {
        setByokBaseUrl(nextOpt.baseUrl);
      }
    }
  };

  const submitByok = async (event: React.FormEvent) => {
    event.preventDefault();
    if (byokBusy) return;
    setByokBusy(true);
    setByokError("");
    try {
      const models = parseModelList(byokModelsText);
      await upsertByokOverride({
        ...(editingRule ? { id: editingRule.id, enabled: editingRule.enabled } : { enabled: true }),
        label: byokLabel.trim(),
        provider: byokProvider,
        baseUrl: byokBaseUrl.trim(),
        models,
        ...(byokApiKey.trim().length > 0 ? { apiKey: byokApiKey.trim() } : {}),
      });
      setByokOpen(false);
      props.onRefresh();
    } catch (error) {
      setByokError(error instanceof Error ? error.message : String(error));
    } finally {
      setByokBusy(false);
    }
  };

  const toggleByok = async (rule: ApplicationByokOverride) => {
    if (byokRowBusyId !== undefined) return;
    setByokRowBusyId(rule.id);
    setByokListError("");
    try {
      await upsertByokOverride({
        id: rule.id,
        label: rule.label,
        provider: rule.provider,
        baseUrl: rule.baseUrl,
        models: rule.models,
        enabled: !rule.enabled,
      });
      props.onRefresh();
    } catch (error) {
      setByokListError(error instanceof Error ? error.message : String(error));
    } finally {
      setByokRowBusyId(undefined);
    }
  };

  const deleteByok = async (id: string) => {
    if (byokRowBusyId !== undefined) return;
    setByokRowBusyId(id);
    setByokListError("");
    try {
      await removeByokOverride(id);
      props.onRefresh();
    } catch (error) {
      setByokListError(error instanceof Error ? error.message : String(error));
    } finally {
      setByokRowBusyId(undefined);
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
    if (authBusy) return;
    setAuthBusy(true);
    setAuthError("");
    try {
      const { attempt } = await beginAccountLogin();
      window.open(attempt.authorizationUrl, "_blank", "noopener,noreferrer");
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
      props.onRefresh();
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      setAuthBusy(false);
    }
  };

  const handleRefreshAccount = async () => {
    if (authBusy) return;
    setAuthBusy(true);
    setAuthError("");
    try {
      await refreshAccount();
      props.onRefresh();
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      setAuthBusy(false);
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
    readonly badge?: number | undefined;
  }[] = [
    { id: "account", label: t("settings.nav.account"), Icon: User },
    { id: "general", label: t("settings.nav.general"), Icon: SlidersHorizontal },
    { id: "models", label: t("settings.nav.models"), Icon: KeyRound, badge: activeByokCount > 0 ? activeByokCount : undefined },
  ];

  const billingUrl = buildBillingUrl(account.origin);
  const parsedModelsPreview = parseModelList(byokModelsText);

  return (
    <div className="settings-shell">
      <Topbar
        surface="settings"
        variant="solid"
        themeSetting={settings.theme}
        capabilities={capabilities}
        account={account}
        onNavigate={props.onNavigate}
        onRefresh={props.onRefresh}
        onSetTheme={props.onSetTheme}
      />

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
            {navItems.map(({ id, label, Icon, badge }) => (
              <button
                key={id}
                type="button"
                className={`settings-rail-item${activePane === id ? " is-active" : ""}`}
                aria-current={activePane === id ? "page" : undefined}
                onClick={() => selectPane(id)}
              >
                <Icon size={15} strokeWidth={1.75} aria-hidden="true" />
                <span className="settings-rail-label">{label}</span>
                {badge !== undefined && <span className="settings-rail-badge">{badge}</span>}
              </button>
            ))}
          </nav>

          {signedIn && (
            <div className="settings-rail-footer">
              <button
                type="button"
                className="settings-rail-signout"
                disabled={authBusy}
                onClick={() => void handleLogout()}
              >
                <LogOut size={15} strokeWidth={1.75} aria-hidden="true" />
                <span>{t("settings.account.signOut")}</span>
              </button>
            </div>
          )}
        </aside>

        <main className="settings-pane" ref={paneRef}>
          <div className="settings-pane-inner">
            {activePane === "account" && (
              <>
                <header className="settings-pane-head">
                  <div>
                    <h1>{t("settings.account.heading")}</h1>
                    <p className="settings-pane-sub">{t("settings.account.subtitle")}</p>
                  </div>
                  <button
                    type="button"
                    className="studio-btn-secondary"
                    disabled={authBusy}
                    onClick={() => void handleRefreshAccount()}
                  >
                    <RefreshCw size={13} className={authBusy ? "spin" : undefined} />
                    <span>{t("account.refresh")}</span>
                  </button>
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
                        <User size={20} strokeWidth={1.7} />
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
                      <p>
                        {signedIn
                          ? (account.profile?.email ?? t("settings.account.signedInDescription"))
                          : t("settings.account.signedOutDescription")}
                      </p>
                    </div>

                    {!signedIn && (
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
                        <p>{t("settings.account.signedInDescription")}</p>
                      </div>
                      <div className="settings-balance-value">
                        <Coins size={16} strokeWidth={1.9} className="settings-balance-icon" aria-hidden="true" />
                        <span>{creditsLabel}</span>
                      </div>
                    </div>
                  )}

                  {account.pendingLogin && (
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

                {authError && <p className="studio-field-error">{authError}</p>}

                <section className="settings-card">
                  <div className="settings-card-row">
                    <div className="settings-row-copy">
                      <strong>{t("settings.account.manageBilling")}</strong>
                      <p>{t("settings.account.manageBillingDescription")}</p>
                    </div>
                    <a
                      className="studio-btn-secondary settings-ext-link"
                      href={billingUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <span>hypit.ai</span>
                      <ExternalLink size={12} aria-hidden="true" />
                    </a>
                  </div>
                </section>
              </>
            )}

            {activePane === "general" && (
              <>
                <header className="settings-pane-head">
                  <div>
                    <h1>{t("settings.nav.general")}</h1>
                    <p className="settings-pane-sub">{t("settings.general.subtitle")}</p>
                  </div>
                </header>

                <section className="settings-card">
                  <div className="settings-card-block">
                    <div className="settings-row-copy">
                      <strong>{t("settings.theme.title")}</strong>
                      <p>{t("settings.theme.description")}</p>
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
                      <p>{t("settings.language.description")}</p>
                    </div>
                    <LanguageMenu variant="button" />
                  </div>
                </section>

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
              </>
            )}

            {activePane === "models" && (
              <>
                <header className="settings-pane-head">
                  <div>
                    <h1>{t("settings.nav.models")}</h1>
                    <p className="settings-pane-sub">{t("settings.models.subtitle")}</p>
                  </div>
                  <button type="button" className="studio-btn-primary" onClick={openNewByok}>
                    <Plus size={14} strokeWidth={2} />
                    <span>{t("settings.byok.addOverride")}</span>
                  </button>
                </header>

                <section className="settings-card">
                  <div className="settings-card-row">
                    <div className="settings-row-copy">
                      <strong>{t("settings.byok.defaultOwnershipTitle")}</strong>
                      <p>{t("settings.byok.defaultOwnershipDescription")}</p>
                    </div>
                    <span className="settings-status-tag" data-accent={activeByokCount > 0 ? "true" : undefined}>
                      {activeByokCount > 0
                        ? plural(activeByokCount, {
                            one: t("settings.byok.activeCountOne", { count: activeByokCount }),
                            other: t("settings.byok.activeCount", { count: activeByokCount }),
                          })
                        : t("settings.byok.defaultChannel")}
                    </span>
                  </div>
                </section>

                <section className="settings-card">
                  {byok.length === 0 ? (
                    <div className="settings-empty-state">
                      <span className="settings-empty-icon" aria-hidden="true">
                        <KeyRound size={17} strokeWidth={1.7} />
                      </span>
                      <strong>{t("settings.byok.emptyTitle")}</strong>
                      <p>{t("settings.byok.emptyDescription")}</p>
                    </div>
                  ) : (
                    byok.map((rule) => {
                      const busy = byokRowBusyId === rule.id;
                      return (
                        <div
                          className="settings-card-row settings-byok-rule"
                          data-disabled={!rule.enabled ? "true" : undefined}
                          key={rule.id}
                        >
                          <div className="settings-byok-meta">
                            <div className="settings-byok-title">
                              <strong>{rule.label}</strong>
                              {rule.keyHint && <code className="settings-code-pill">{rule.keyHint}</code>}
                            </div>
                            <p className="settings-byok-endpoint">
                              <span>{resolveProviderName(rule.provider)}</span>
                              <span aria-hidden="true">·</span>
                              <code>{rule.baseUrl}</code>
                            </p>
                            <div className="settings-byok-models">
                              {rule.models.length > 0 ? (
                                rule.models.map((model) => (
                                  <span className="settings-model-tag" key={model}>{model}</span>
                                ))
                              ) : (
                                <span className="settings-model-tag settings-model-tag--all">
                                  {t("settings.byok.allMatchingModels")}
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="settings-row-actions">
                            <button
                              type="button"
                              role="switch"
                              aria-checked={rule.enabled}
                              aria-label={t("settings.byok.toggleRule", { label: rule.label })}
                              title={rule.enabled ? t("settings.byok.enabled") : t("settings.byok.disabled")}
                              className="settings-switch"
                              disabled={busy}
                              onClick={() => void toggleByok(rule)}
                            >
                              <span className="settings-switch-thumb" />
                            </button>
                            <button
                              type="button"
                              className="studio-chrome-btn"
                              aria-label={t("common.edit")}
                              title={t("common.edit")}
                              disabled={busy}
                              onClick={() => openEditByok(rule)}
                            >
                              <Pencil size={13} />
                            </button>
                            <button
                              type="button"
                              className="studio-chrome-btn settings-danger-btn"
                              aria-label={t("settings.byok.deleteRule")}
                              title={t("settings.byok.deleteRule")}
                              disabled={busy}
                              onClick={() => void deleteByok(rule.id)}
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </section>

                {byokListError && <p className="studio-field-error">{byokListError}</p>}
              </>
            )}
          </div>
        </main>
      </div>

      <StudioDialog
        open={byokOpen}
        title={t("settings.byok.dialogTitle")}
        className="byok-modal"
        onOpenChange={(open) => { if (!byokBusy) setByokOpen(open); }}
      >
        <header className="byok-modal-header">
          <div className="byok-modal-title-group">
            <h3>{editingRule ? t("settings.byok.editTitle") : t("settings.byok.addTitle")}</h3>
            <p>{t("settings.byok.dialogSubtitle")}</p>
          </div>
          <button
            type="button"
            className="studio-chrome-btn"
            onClick={() => setByokOpen(false)}
            aria-label={t("common.close")}
          >
            <X size={15} />
          </button>
        </header>

        <form className="byok-form" onSubmit={(e) => void submitByok(e)}>
          <div className="byok-modal-body">
            <div className="byok-field">
              <span className="byok-field-label">{t("settings.byok.providerLabel")}</span>
              <div className="byok-provider-grid" role="radiogroup" aria-label={t("settings.byok.providerLabel")}>
                {PROVIDER_OPTIONS.map((option) => {
                  const selected = byokProvider === option.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`byok-provider-chip${selected ? " is-selected" : ""}`}
                      disabled={byokBusy}
                      onClick={() => selectByokProvider(option.id)}
                    >
                      <span>{resolveProviderChipLabel(option)}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="byok-field-row">
              <label className="byok-field">
                <span className="byok-field-label">{t("settings.byok.labelField")}</span>
                <input
                  value={byokLabel}
                  disabled={byokBusy}
                  onChange={(e) => setByokLabel(e.target.value)}
                  required
                />
              </label>
              <label className="byok-field">
                <span className="byok-field-label">{t("settings.byok.baseUrlField")}</span>
                <input
                  className="settings-mono-input"
                  type="url"
                  value={byokBaseUrl}
                  disabled={byokBusy}
                  onChange={(e) => setByokBaseUrl(e.target.value)}
                  required
                />
              </label>
            </div>

            <label className="byok-field">
              <span className="byok-field-label">{t("settings.byok.modelsField")}</span>
              <input
                className="settings-mono-input"
                value={byokModelsText}
                disabled={byokBusy}
                onChange={(e) => setByokModelsText(e.target.value)}
                placeholder="bytedance/seedance-2-fast, openai/gpt-image-2"
              />
              <span className="byok-field-hint">{t("settings.byok.modelsHint")}</span>
              {parsedModelsPreview.length > 0 && (
                <div className="byok-models-preview">
                  {parsedModelsPreview.map((model, index) => (
                    <span className="settings-model-tag" key={`${model}-${index}`}>{model}</span>
                  ))}
                </div>
              )}
            </label>

            <label className="byok-field">
              <span className="byok-field-head">
                <span className="byok-field-label">{t("settings.byok.apiKeyLabel")}</span>
                {editingRule?.keyHint && (
                  <code className="settings-code-pill">{editingRule.keyHint}</code>
                )}
              </span>
              <div className="byok-secret-wrap">
                <input
                  className="settings-mono-input byok-secret-input"
                  type={showApiKey ? "text" : "password"}
                  value={byokApiKey}
                  disabled={byokBusy}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setByokApiKey(e.target.value)}
                  placeholder={editingRule?.hasApiKey ? t("settings.byok.apiKeyPlaceholderKeep") : "sk-..."}
                />
                <button
                  type="button"
                  className="byok-secret-toggle"
                  aria-label={showApiKey ? t("settings.byok.hideKey") : t("settings.byok.showKey")}
                  title={showApiKey ? t("settings.byok.hideKey") : t("settings.byok.showKey")}
                  disabled={byokBusy}
                  onClick={() => setShowApiKey((prev) => !prev)}
                >
                  {showApiKey ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
            </label>

            {byokError && <p className="studio-field-error">{byokError}</p>}
          </div>

          <footer className="byok-modal-footer">
            <button type="button" className="studio-btn-secondary" disabled={byokBusy} onClick={() => setByokOpen(false)}>
              {t("common.cancel")}
            </button>
            <button
              type="submit"
              className="studio-btn-primary"
              disabled={byokBusy || !byokLabel.trim() || !byokBaseUrl.trim()}
            >
              {t("settings.byok.saveOverride")}
            </button>
          </footer>
        </form>
      </StudioDialog>
    </div>
  );
}
