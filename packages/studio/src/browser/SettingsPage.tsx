import { useState } from "react";
import { Coins, ExternalLink, KeyRound, LogIn, LogOut, Plus, RefreshCw, Trash2, X } from "lucide-react";
import {
  beginAccountLogin,
  cancelAccountLogin,
  completeAccountLogin,
  logoutAccount,
  refreshAccount,
  refreshExecution,
  removeByokOverride,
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

type ProviderDefault =
  | { readonly label: string; readonly labelKey?: undefined; readonly baseUrl: string }
  | { readonly label?: undefined; readonly labelKey: StudioMessageKey; readonly baseUrl: string };

const providerDefaults: Record<ApplicationByokProvider, ProviderDefault> = {
  hypihub: { label: "HypiHub API Key", baseUrl: "https://hypit.ai" },
  "openai-compatible": { label: "OpenAI Compatible", baseUrl: "https://api.openai.com/v1" },
  fal: { label: "fal.ai", baseUrl: "https://queue.fal.run" },
  replicate: { label: "Replicate", baseUrl: "https://api.replicate.com/v1" },
  custom: { labelKey: "settings.byok.providerCustomEndpoint", baseUrl: "https://api.example.com/v1" },
};

export function SettingsPage(props: SettingsPageProps) {
  const { locale, t, plural } = useI18n();
  const { settings, capabilities, execution, account, byok } = props.app;
  const signedIn = account.status === "signed-in" || account.status === "needs-refresh";
  const creditsLabel = account.balance?.credits !== undefined
    ? new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(account.balance.credits)
    : undefined;
  const activeByokCount = byok.filter((item) => item.enabled).length;

  const [projectsDir, setProjectsDir] = useState(settings.defaultProjectsDir);
  const [savingDir, setSavingDir] = useState(false);
  const [savedDir, setSavedDir] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState("");
  const [manualCode, setManualCode] = useState("");

  const [byokOpen, setByokOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<ApplicationByokOverride>();
  const [byokLabel, setByokLabel] = useState("");
  const [byokProvider, setByokProvider] = useState<ApplicationByokProvider>("hypihub");
  const [byokBaseUrl, setByokBaseUrl] = useState(providerDefaults.hypihub.baseUrl);
  const [byokModelsText, setByokModelsText] = useState("");
  const [byokApiKey, setByokApiKey] = useState("");
  const [byokBusy, setByokBusy] = useState(false);
  const [byokError, setByokError] = useState("");

  const resolveProviderLabel = (provider: ApplicationByokProvider): string => {
    const def = providerDefaults[provider];
    return def.labelKey !== undefined ? t(def.labelKey) : def.label;
  };

  const openNewByok = () => {
    setEditingRule(undefined);
    setByokProvider("hypihub");
    setByokLabel(resolveProviderLabel("hypihub"));
    setByokBaseUrl(providerDefaults.hypihub.baseUrl);
    setByokModelsText("");
    setByokApiKey("");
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
    setByokError("");
    setByokOpen(true);
  };

  const submitByok = async (event: React.FormEvent) => {
    event.preventDefault();
    if (byokBusy) return;
    setByokBusy(true);
    setByokError("");
    try {
      const models = byokModelsText
        .split(/[,\n]+/u)
        .map((item) => item.trim())
        .filter(Boolean);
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
    await upsertByokOverride({
      id: rule.id,
      label: rule.label,
      provider: rule.provider,
      baseUrl: rule.baseUrl,
      models: rule.models,
      enabled: !rule.enabled,
    });
    props.onRefresh();
  };

  const deleteByok = async (id: string) => {
    await removeByokOverride(id);
    props.onRefresh();
  };

  const saveProjectsDir = async (event: React.FormEvent) => {
    event.preventDefault();
    setSavingDir(true);
    setSavedDir(false);
    try {
      await updateSettings({ defaultProjectsDir: projectsDir.trim() });
      props.onRefresh();
      setSavedDir(true);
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

  const handleCompleteManual = async (event: React.FormEvent) => {
    event.preventDefault();
    const pending = account.pendingLogin;
    if (!pending || !manualCode.trim() || authBusy) return;
    setAuthBusy(true);
    setAuthError("");
    try {
      await completeAccountLogin(pending.id, manualCode.trim());
      setManualCode("");
      props.onRefresh();
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      setAuthBusy(false);
    }
  };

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

      <main className="settings-main">
        <section className="settings-group">
          <div className="settings-group-head">
            <h2>{t("settings.account.heading")}</h2>
            <button
              type="button"
              className="studio-btn-secondary"
              disabled={authBusy}
              onClick={() => {
                setAuthBusy(true);
                setAuthError("");
                void refreshAccount()
                  .then(() => props.onRefresh())
                  .catch((error) => setAuthError(error instanceof Error ? error.message : String(error)))
                  .finally(() => setAuthBusy(false));
              }}
            >
              <RefreshCw size={13} className={authBusy ? "spin" : undefined} />
              <span>{t("account.refresh")}</span>
            </button>
          </div>
          <div className="settings-row">
            <div>
              <strong>
                {signedIn
                  ? (account.profile?.name ?? t("account.signedInSubtitle"))
                  : t("settings.account.notSignedIn")}
              </strong>
              <p>
                {signedIn
                  ? (account.profile?.email ?? t("settings.account.signedInDescription"))
                  : t("settings.account.signedOutDescription")}
              </p>
            </div>
            <div className="settings-row-actions">
              {signedIn && creditsLabel !== undefined && (
                <span className="settings-credit-pill">
                  <Coins size={12} aria-hidden="true" />
                  <span>{creditsLabel}</span>
                </span>
              )}
              {signedIn ? (
                <button
                  type="button"
                  className="studio-btn-secondary"
                  disabled={authBusy}
                  onClick={() => {
                    setAuthBusy(true);
                    setAuthError("");
                    void logoutAccount()
                      .then(() => props.onRefresh())
                      .catch((error) => setAuthError(error instanceof Error ? error.message : String(error)))
                      .finally(() => setAuthBusy(false));
                  }}
                >
                  <LogOut size={13} />
                  <span>{t("settings.account.signOut")}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="studio-btn-primary"
                  disabled={authBusy}
                  onClick={() => void handleLogin()}
                >
                  <LogIn size={13} />
                  <span>{t("account.signInButton")}</span>
                </button>
              )}
            </div>
          </div>

          {account.pendingLogin && (
            <div className="settings-row settings-row--stack">
              <div>
                <strong>{t("settings.account.pendingTitle")}</strong>
                <p>{t("settings.account.pendingDescription")}</p>
              </div>
              <div className="settings-inline-form">
                <a
                  className="studio-btn-secondary"
                  href={account.pendingLogin.authorizationUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <ExternalLink size={12} />
                  <span>{t("account.openAuthPage")}</span>
                </a>
                <form className="settings-inline-form" style={{ flex: 1 }} onSubmit={(e) => void handleCompleteManual(e)}>
                  <input
                    value={manualCode}
                    onChange={(e) => setManualCode(e.target.value)}
                    placeholder="code#state"
                    disabled={authBusy}
                  />
                  <button type="submit" className="studio-btn-primary" disabled={authBusy || !manualCode.trim()}>
                    {t("account.submit")}
                  </button>
                </form>
                <button
                  type="button"
                  className="studio-btn-secondary"
                  disabled={authBusy}
                  onClick={() => {
                    setAuthBusy(true);
                    void cancelAccountLogin(account.pendingLogin?.id)
                      .then(() => props.onRefresh())
                      .finally(() => setAuthBusy(false));
                  }}
                >
                  {t("account.cancel")}
                </button>
              </div>
            </div>
          )}
          {authError && <p className="studio-field-error">{authError}</p>}
        </section>

        <section className="settings-group">
          <div className="settings-group-head">
            <h2>{t("settings.byok.heading")}</h2>
            <button type="button" className="studio-btn-secondary" onClick={openNewByok}>
              <Plus size={13} />
              <span>{t("settings.byok.addOverride")}</span>
            </button>
          </div>
          <div className="settings-row">
            <div>
              <strong>{t("settings.byok.defaultOwnershipTitle")}</strong>
              <p>{t("settings.byok.defaultOwnershipDescription")}</p>
            </div>
            <span className="settings-status-tag" data-ok={activeByokCount > 0 ? "true" : undefined}>
              {activeByokCount > 0
                ? plural(activeByokCount, {
                    one: t("settings.byok.activeCountOne", { count: activeByokCount }),
                    other: t("settings.byok.activeCount", { count: activeByokCount }),
                  })
                : t("settings.byok.defaultChannel")}
            </span>
          </div>

          {byok.map((rule) => (
            <div className="settings-row" key={rule.id}>
              <div>
                <strong>
                  {rule.label}
                  {rule.keyHint && <span className="settings-key-hint"> · {rule.keyHint}</span>}
                </strong>
                <p>
                  {rule.provider} · {rule.baseUrl}
                  {rule.models.length > 0
                    ? ` · ${rule.models.join(", ")}`
                    : ` · ${t("settings.byok.allMatchingModels")}`}
                </p>
              </div>
              <div className="settings-row-actions">
                <button
                  type="button"
                  className="studio-btn-secondary"
                  onClick={() => openEditByok(rule)}
                >
                  <KeyRound size={12} />
                  <span>{t("common.edit")}</span>
                </button>
                <button
                  type="button"
                  className="studio-btn-secondary"
                  onClick={() => void toggleByok(rule)}
                >
                  {rule.enabled ? t("settings.byok.enabled") : t("settings.byok.disabled")}
                </button>
                <button
                  type="button"
                  className="studio-chrome-btn"
                  aria-label={t("settings.byok.deleteRule")}
                  onClick={() => void deleteByok(rule.id)}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          ))}
        </section>

        <section className="settings-group">
          <h2>{t("settings.appearance.heading")}</h2>
          <div className="settings-row">
            <div>
              <strong>{t("settings.theme.title")}</strong>
              <p>{t("settings.theme.description")}</p>
            </div>
            <div className="studio-segmented">
              {(["light", "dark", "system"] as const).map((choice) => (
                <button
                  key={choice}
                  type="button"
                  aria-pressed={settings.theme === choice}
                  onClick={() => props.onSetTheme(choice)}
                >
                  {choice === "light" ? t("theme.light") : choice === "dark" ? t("theme.dark") : t("theme.system")}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-row">
            <div>
              <strong>{t("settings.language.title")}</strong>
              <p>{t("settings.language.description")}</p>
            </div>
            <LanguageMenu variant="button" />
          </div>
        </section>

        {capabilities.localFilesystem && (
          <section className="settings-group">
            <h2>{t("settings.localProjects.heading")}</h2>
            <form className="settings-row settings-row--stack" onSubmit={(e) => void saveProjectsDir(e)}>
              <div>
                <strong>{t("settings.localProjects.defaultDirTitle")}</strong>
                <p>{t("settings.localProjects.defaultDirDescription")}</p>
              </div>
              <div className="settings-inline-form">
                <input
                  value={projectsDir}
                  onChange={(e) => {
                    setProjectsDir(e.target.value);
                    setSavedDir(false);
                  }}
                />
                <button type="submit" className="studio-btn-primary" disabled={savingDir}>
                  {t("common.save")}
                </button>
                {savedDir && <span className="studio-muted">{t("settings.localProjects.saved")}</span>}
              </div>
            </form>
          </section>
        )}

        <section className="settings-group">
          <div className="settings-group-head">
            <h2>{t("settings.execution.heading")}</h2>
            <button
              type="button"
              className="studio-btn-secondary"
              disabled={refreshing}
              onClick={() => {
                setRefreshing(true);
                void refreshExecution()
                  .then(() => props.onRefresh())
                  .finally(() => setRefreshing(false));
              }}
            >
              <RefreshCw size={13} className={refreshing ? "spin" : undefined} />
              <span>{t("settings.execution.refresh")}</span>
            </button>
          </div>
          <div className="settings-row">
            <div>
              <strong>{t("settings.execution.activeEngine")}</strong>
              <p>
                {capabilities.deployment === "remote"
                  ? t("settings.execution.remoteBackend")
                  : t("settings.execution.localBackend")}
              </p>
            </div>
            <span className="settings-status-tag" data-ok="true">{t("settings.execution.online")}</span>
          </div>
          {execution.map((env) => (
            <div className="settings-row" key={env.id}>
              <div>
                <strong>{env.title}</strong>
                <p>{env.id} / {env.kind}</p>
              </div>
              <span className="settings-status-tag" data-ok={env.online !== false ? "true" : undefined}>
                {env.online !== false ? t("settings.execution.ready") : t("settings.execution.offline")}
              </span>
            </div>
          ))}
        </section>
      </main>

      <StudioDialog
        open={byokOpen}
        title={t("settings.byok.dialogTitle")}
        className="studio-modal"
        onOpenChange={(open) => { if (!byokBusy) setByokOpen(open); }}
      >
        <header className="studio-modal-header">
          <h3>{editingRule ? t("settings.byok.editTitle") : t("settings.byok.addTitle")}</h3>
          <button
            type="button"
            className="studio-chrome-btn"
            onClick={() => setByokOpen(false)}
            aria-label={t("common.close")}
          >
            <X size={15} />
          </button>
        </header>
        <form onSubmit={(e) => void submitByok(e)}>
          <label className="studio-field">
            <span>{t("settings.byok.providerLabel")}</span>
            <select
              value={byokProvider}
              disabled={byokBusy}
              onChange={(e) => {
                const next = e.target.value as ApplicationByokProvider;
                setByokProvider(next);
                if (!editingRule) {
                  setByokLabel(resolveProviderLabel(next));
                  setByokBaseUrl(providerDefaults[next].baseUrl);
                }
              }}
            >
              <option value="hypihub">HypiHub (API Key)</option>
              <option value="openai-compatible">OpenAI Compatible</option>
              <option value="fal">fal.ai</option>
              <option value="replicate">Replicate</option>
              <option value="custom">{t("settings.byok.providerCustom")}</option>
            </select>
          </label>
          <label className="studio-field">
            <span>{t("settings.byok.labelField")}</span>
            <input value={byokLabel} disabled={byokBusy} onChange={(e) => setByokLabel(e.target.value)} required />
          </label>
          <label className="studio-field">
            <span>{t("settings.byok.baseUrlField")}</span>
            <input value={byokBaseUrl} disabled={byokBusy} onChange={(e) => setByokBaseUrl(e.target.value)} required />
          </label>
          <label className="studio-field">
            <span>{t("settings.byok.modelsField")}</span>
            <input
              value={byokModelsText}
              disabled={byokBusy}
              onChange={(e) => setByokModelsText(e.target.value)}
              placeholder="bytedance/seedance-2-fast, openai/gpt-image-2"
            />
          </label>
          <label className="studio-field">
            <span>{editingRule?.hasApiKey ? t("settings.byok.apiKeyKeepCurrent") : t("settings.byok.apiKeyLabel")}</span>
            <input
              type="password"
              value={byokApiKey}
              disabled={byokBusy}
              onChange={(e) => setByokApiKey(e.target.value)}
              placeholder={editingRule?.keyHint ?? "sk-..."}
            />
          </label>
          {byokError && <p className="studio-field-error">{byokError}</p>}
          <footer className="studio-modal-footer">
            <button type="button" className="studio-btn-secondary" disabled={byokBusy} onClick={() => setByokOpen(false)}>
              {t("common.cancel")}
            </button>
            <button type="submit" className="studio-btn-primary" disabled={byokBusy || !byokLabel.trim() || !byokBaseUrl.trim()}>
              {t("settings.byok.saveOverride")}
            </button>
          </footer>
        </form>
      </StudioDialog>
    </div>
  );
}
