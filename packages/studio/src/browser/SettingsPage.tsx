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
import { Topbar } from "./Topbar.js";

export type SettingsPageProps = {
  readonly app: ApplicationProjection;
  readonly locale: string;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => void;
  readonly onSetTheme: (theme: ApplicationTheme) => void;
  readonly onSetLocale: (locale: string) => void;
};

const providerDefaults: Record<ApplicationByokProvider, { readonly label: string; readonly baseUrl: string }> = {
  hypihub: { label: "HypiHub API Key", baseUrl: "https://hypit.ai" },
  "openai-compatible": { label: "OpenAI Compatible", baseUrl: "https://api.openai.com/v1" },
  fal: { label: "fal.ai", baseUrl: "https://queue.fal.run" },
  replicate: { label: "Replicate", baseUrl: "https://api.replicate.com/v1" },
  custom: { label: "Custom Endpoint", baseUrl: "https://api.example.com/v1" },
};

export function SettingsPage(props: SettingsPageProps) {
  const en = /^en(?:-|$)/i.test(props.locale);
  const tr = (zh: string, enText: string) => (en ? enText : zh);
  const { settings, capabilities, execution, account, byok } = props.app;
  const signedIn = account.status === "signed-in" || account.status === "needs-refresh";
  const creditsLabel = account.balance?.credits !== undefined
    ? new Intl.NumberFormat(props.locale, { maximumFractionDigits: 2 }).format(account.balance.credits)
    : undefined;

  const [projectsDir, setProjectsDir] = useState(settings.defaultProjectsDir);
  const [savingDir, setSavingDir] = useState(false);
  const [savedNotice, setSavedNotice] = useState("");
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

  const openNewByok = () => {
    setEditingRule(undefined);
    setByokProvider("hypihub");
    setByokLabel(providerDefaults.hypihub.label);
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
    setSavedNotice("");
    try {
      await updateSettings({ defaultProjectsDir: projectsDir.trim() });
      props.onRefresh();
      setSavedNotice(tr("已保存", "Saved"));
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
        locale={props.locale}
        capabilities={capabilities}
        account={account}
        onNavigate={props.onNavigate}
        onRefresh={props.onRefresh}
        onSetTheme={props.onSetTheme}
        onSetLocale={props.onSetLocale}
      />

      <main className="settings-main">
        <section className="settings-group">
          <div className="settings-group-head">
            <h2>{tr("Hypit 账号", "Hypit Account")}</h2>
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
              <span>{tr("刷新", "Refresh")}</span>
            </button>
          </div>
          <div className="settings-row">
            <div>
              <strong>{signedIn ? (account.profile?.name ?? tr("已登录 Hypit 账号", "Signed in to Hypit")) : tr("未登录", "Not signed in")}</strong>
              <p>
                {signedIn
                  ? (account.profile?.email ?? tr("默认 AI 生成通道会自动复用你的 Hypit 系统账号身份。", "Default AI generation automatically reuses your Hypit account identity."))
                  : tr("本地剪辑与画布编排无需登录；登录 Hypit 账号后即可调用官方 AI 生成通道并查看免费额度与积分余额。", "Local editing works without signing in. Sign in to Hypit for AI generation, free allowances, and balance.")}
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
                  <span>{tr("退出登录", "Sign out")}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="studio-btn-primary"
                  disabled={authBusy}
                  onClick={() => void handleLogin()}
                >
                  <LogIn size={13} />
                  <span>{tr("登录 Hypit 账号", "Sign in to Hypit")}</span>
                </button>
              )}
            </div>
          </div>

          {account.pendingLogin && (
            <div className="settings-row settings-row--stack">
              <div>
                <strong>{tr("等待浏览器完成授权…", "Waiting for browser authorization…")}</strong>
                <p>{tr("如未自动弹出或处于无头环境，可重新打开链接或粘贴页面给出的 code#state。", "Re-open the link or paste code#state from the hosted callback page.")}</p>
              </div>
              <div className="settings-inline-form">
                <a
                  className="studio-btn-secondary"
                  href={account.pendingLogin.authorizationUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <ExternalLink size={12} />
                  <span>{tr("打开授权页", "Open auth page")}</span>
                </a>
                <form className="settings-inline-form" style={{ flex: 1 }} onSubmit={(e) => void handleCompleteManual(e)}>
                  <input
                    value={manualCode}
                    onChange={(e) => setManualCode(e.target.value)}
                    placeholder="code#state"
                    disabled={authBusy}
                  />
                  <button type="submit" className="studio-btn-primary" disabled={authBusy || !manualCode.trim()}>
                    {tr("提交", "Submit")}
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
                  {tr("取消", "Cancel")}
                </button>
              </div>
            </div>
          )}
          {authError && <p className="studio-field-error">{authError}</p>}
        </section>

        <section className="settings-group">
          <div className="settings-group-head">
            <h2>{tr("自定义供应商（BYOK 显式接管）", "Custom Providers (Explicit BYOK Override)")}</h2>
            <button type="button" className="studio-btn-secondary" onClick={openNewByok}>
              <Plus size={13} />
              <span>{tr("添加接管规则", "Add override")}</span>
            </button>
          </div>
          <div className="settings-row">
            <div>
              <strong>{tr("默认执行所有权：Hypit 官方通道", "Default execution ownership: Hypit")}</strong>
              <p>
                {tr(
                  "所有 AI 模型默认由 Hypit 负责调度并复用你的 Hypit 账号；添加并启用下方 BYOK 规则后，仅命中的模型显式切换为你的外部供应商与 API Key，不影响系统账号。",
                  "All AI generation routes through Hypit by default using your Hypit account. Enabled BYOK rules explicitly override matching models with your own provider key without altering system identity.",
                )}
              </p>
            </div>
            <span className="settings-status-tag" data-ok={byok.some((item) => item.enabled) ? "true" : undefined}>
              {byok.some((item) => item.enabled)
                ? tr(`${byok.filter((item) => item.enabled).length} 条生效`, `${byok.filter((item) => item.enabled).length} active`)
                : tr("默认通道", "Default")}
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
                  {rule.models.length > 0 ? ` · ${rule.models.join(", ")}` : tr(" · 匹配全部支持模型", " · All matching models")}
                </p>
              </div>
              <div className="settings-row-actions">
                <button
                  type="button"
                  className="studio-btn-secondary"
                  onClick={() => openEditByok(rule)}
                >
                  <KeyRound size={12} />
                  <span>{tr("编辑", "Edit")}</span>
                </button>
                <button
                  type="button"
                  className="studio-btn-secondary"
                  onClick={() => void toggleByok(rule)}
                >
                  {rule.enabled ? tr("已启用", "Enabled") : tr("已停用", "Disabled")}
                </button>
                <button
                  type="button"
                  className="studio-chrome-btn"
                  aria-label={tr("删除规则", "Delete rule")}
                  onClick={() => void deleteByok(rule.id)}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          ))}
        </section>

        <section className="settings-group">
          <h2>{tr("外观与语言", "Appearance & Language")}</h2>
          <div className="settings-row">
            <div>
              <strong>{tr("主题", "Theme")}</strong>
              <p>{tr("自动同步至所有打开的首页与工作台。", "Synced across Home and every open workspace.")}</p>
            </div>
            <div className="studio-segmented">
              {(["light", "dark", "system"] as const).map((choice) => (
                <button
                  key={choice}
                  type="button"
                  aria-pressed={settings.theme === choice}
                  onClick={() => props.onSetTheme(choice)}
                >
                  {choice === "light" ? tr("浅色", "Light") : choice === "dark" ? tr("深色", "Dark") : tr("跟随系统", "System")}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-row">
            <div>
              <strong>{tr("界面语言", "Language")}</strong>
              <p>{tr("应用至顶栏、首页、画布与时间线。", "Applied to Topbar, Home, Canvas and Timeline.")}</p>
            </div>
            <div className="studio-segmented">
              <button type="button" aria-pressed={!en} onClick={() => props.onSetLocale("zh-CN")}>简体中文</button>
              <button type="button" aria-pressed={en} onClick={() => props.onSetLocale("en")}>English</button>
            </div>
          </div>
        </section>

        {capabilities.localFilesystem && (
          <section className="settings-group">
            <h2>{tr("本地项目目录", "Local Projects")}</h2>
            <form className="settings-row settings-row--stack" onSubmit={(e) => void saveProjectsDir(e)}>
              <div>
                <strong>{tr("默认新建目录", "Default parent directory")}</strong>
                <p>{tr("在首页点击「新建项目」时默认创建的父级文件夹。", "Parent folder used when creating new projects from Home.")}</p>
              </div>
              <div className="settings-inline-form">
                <input value={projectsDir} onChange={(e) => setProjectsDir(e.target.value)} />
                <button type="submit" className="studio-btn-primary" disabled={savingDir}>
                  {tr("保存", "Save")}
                </button>
                {savedNotice && <span className="studio-muted">{savedNotice}</span>}
              </div>
            </form>
          </section>
        )}

        <section className="settings-group">
          <div className="settings-group-head">
            <h2>{tr("引擎与执行环境", "Engine & Execution")}</h2>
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
              <span>{tr("刷新状态", "Refresh")}</span>
            </button>
          </div>
          <div className="settings-row">
            <div>
              <strong>{tr("当前引擎", "Active Engine")}</strong>
              <p>{capabilities.deployment === "remote" ? tr("云端隔离沙箱后端", "Remote isolated sandbox backend") : tr("本机统一单进程 ApplicationHost", "Unified single local ApplicationHost engine")}</p>
            </div>
            <span className="settings-status-tag" data-ok="true">{tr("在线", "Online")}</span>
          </div>
          {execution.map((env) => (
            <div className="settings-row" key={env.id}>
              <div>
                <strong>{env.title}</strong>
                <p>{env.id} · {env.kind}</p>
              </div>
              <span className="settings-status-tag" data-ok={env.online !== false ? "true" : undefined}>
                {env.online !== false ? tr("就绪", "Ready") : tr("离线", "Offline")}
              </span>
            </div>
          ))}
        </section>
      </main>

      {byokOpen && (
        <div className="studio-modal-backdrop" onClick={() => !byokBusy && setByokOpen(false)}>
          <div className="studio-modal" role="dialog" aria-label={tr("BYOK 接管规则", "BYOK Override Rule")} onClick={(e) => e.stopPropagation()}>
            <header className="studio-modal-header">
              <h3>{editingRule ? tr("编辑 BYOK 接管规则", "Edit BYOK Override") : tr("添加 BYOK 接管规则", "Add BYOK Override")}</h3>
              <button type="button" className="studio-chrome-btn" onClick={() => setByokOpen(false)} aria-label={tr("关闭", "Close")}>
                <X size={15} />
              </button>
            </header>
            <form onSubmit={(e) => void submitByok(e)}>
              <label className="studio-field">
                <span>{tr("供应商协议", "Provider")}</span>
                <select
                  value={byokProvider}
                  disabled={byokBusy}
                  onChange={(e) => {
                    const next = e.target.value as ApplicationByokProvider;
                    setByokProvider(next);
                    if (!editingRule) {
                      setByokLabel(providerDefaults[next].label);
                      setByokBaseUrl(providerDefaults[next].baseUrl);
                    }
                  }}
                >
                  <option value="hypihub">HypiHub (API Key)</option>
                  <option value="openai-compatible">OpenAI Compatible</option>
                  <option value="fal">fal.ai</option>
                  <option value="replicate">Replicate</option>
                  <option value="custom">{tr("自定义协议", "Custom")}</option>
                </select>
              </label>
              <label className="studio-field">
                <span>{tr("规则名称", "Label")}</span>
                <input value={byokLabel} disabled={byokBusy} onChange={(e) => setByokLabel(e.target.value)} required />
              </label>
              <label className="studio-field">
                <span>Base URL</span>
                <input value={byokBaseUrl} disabled={byokBusy} onChange={(e) => setByokBaseUrl(e.target.value)} required />
              </label>
              <label className="studio-field">
                <span>{tr("接管模型（逗号分隔，留空表示匹配全部）", "Target models (comma-separated, blank for all)")}</span>
                <input
                  value={byokModelsText}
                  disabled={byokBusy}
                  onChange={(e) => setByokModelsText(e.target.value)}
                  placeholder="bytedance/seedance-2-fast, openai/gpt-image-2"
                />
              </label>
              <label className="studio-field">
                <span>{editingRule?.hasApiKey ? tr("API Key（留空保持不变）", "API Key (leave blank to keep current)") : "API Key"}</span>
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
                  {tr("取消", "Cancel")}
                </button>
                <button type="submit" className="studio-btn-primary" disabled={byokBusy || !byokLabel.trim() || !byokBaseUrl.trim()}>
                  {tr("保存规则", "Save override")}
                </button>
              </footer>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
