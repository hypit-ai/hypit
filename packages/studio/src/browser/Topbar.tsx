import { useEffect, useState } from "react";
import { ChevronDown, Coins, ExternalLink, LogIn, LogOut, Package, Pencil, RefreshCw, Settings, User, X } from "lucide-react";
import {
  beginAccountLogin,
  cancelAccountLogin,
  completeAccountLogin,
  fetchProjectPackages,
  logoutAccount,
  refreshAccount,
  renameProjectManifest,
  shouldInterceptLinkClick,
  type ApplicationAccountProjection,
  type ApplicationCapabilities,
  type ApplicationTheme,
  type ProjectPackagesDetail,
  type WorkspaceMode,
} from "./api.js";
import { HypitBrandMark } from "./brand.js";

export type TopbarWorkspaceProps = {
  readonly projectId: string;
  readonly projectName: string;
  readonly activeMode: WorkspaceMode;
  readonly onModeChange: (mode: WorkspaceMode) => void;
  readonly onProjectRenamed: (nextName: string) => void;
};

export type TopbarProps = {
  readonly surface: "home" | "workspace" | "settings";
  readonly variant?: "floating" | "solid";
  readonly themeSetting: ApplicationTheme;
  readonly locale: string;
  readonly capabilities: ApplicationCapabilities;
  readonly account: ApplicationAccountProjection;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh?: () => void;
  readonly onSetTheme: (theme: ApplicationTheme) => void;
  readonly onSetLocale: (locale: string) => void;
  readonly workspace?: TopbarWorkspaceProps;
};

function formatCredits(value: number | undefined, locale: string): string | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value);
}

function accountSummary(account: ApplicationAccountProjection): {
  readonly signedIn: boolean;
  readonly initial: string;
  readonly title: string;
  readonly subtitleZh: string;
  readonly subtitleEn: string;
} {
  const signedIn = account.status === "signed-in" || account.status === "needs-refresh";
  const title = signedIn ? (account.profile?.name?.trim() || "Hypit 账号") : "Hypit";
  const initial = (title.match(/[A-Za-z0-9\u4e00-\u9fff]/u)?.[0] ?? "H").toUpperCase();
  if (signedIn) {
    const email = account.profile?.email;
    return {
      signedIn: true,
      initial,
      title,
      subtitleZh: email ?? "已登录 Hypit 账号",
      subtitleEn: email ?? "Signed in to Hypit",
    };
  }
  if (account.status === "reconnect") {
    return { signedIn: false, initial: "H", title: "Hypit", subtitleZh: "登录已过期，请重新登录", subtitleEn: "Session expired" };
  }
  return { signedIn: false, initial: "H", title: "Hypit", subtitleZh: "未登录（可自由编辑本地项目）", subtitleEn: "Not signed in (local editing ready)" };
}

export function Topbar(props: TopbarProps) {
  const en = /^en(?:-|$)/i.test(props.locale);
  const tr = (zh: string, enText: string) => (en ? enText : zh);
  const summary = accountSummary(props.account);
  const creditsLabel = formatCredits(props.account.balance?.credits, props.locale);
  const pendingLogin = props.account.pendingLogin;
  const variant = props.variant ?? "solid";
  const workspace = props.workspace;

  const [accountOpen, setAccountOpen] = useState(false);
  const [refreshingAccount, setRefreshingAccount] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState("");
  const [manualCode, setManualCode] = useState("");
  const [showManual, setShowManual] = useState(false);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameDraft, setRenameDraft] = useState(workspace?.projectName ?? "");
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState("");
  const [packagesOpen, setPackagesOpen] = useState(false);
  const [packagesDetail, setPackagesDetail] = useState<ProjectPackagesDetail>();
  const [packagesLoading, setPackagesLoading] = useState(false);

  useEffect(() => {
    setRenameDraft(workspace?.projectName ?? "");
  }, [workspace?.projectName]);

  useEffect(() => {
    if (!packagesOpen || !workspace) return;
    let active = true;
    setPackagesLoading(true);
    void fetchProjectPackages(workspace.projectId)
      .then((detail) => { if (active) setPackagesDetail(detail); })
      .catch(() => undefined)
      .finally(() => { if (active) setPackagesLoading(false); });
    return () => { active = false; };
  }, [packagesOpen, workspace?.projectId]);

  const submitRename = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!workspace) return;
    const next = renameDraft.trim();
    if (!next || renameBusy) return;
    setRenameBusy(true);
    setRenameError("");
    try {
      const updated = await renameProjectManifest(workspace.projectId, next);
      workspace.onProjectRenamed(updated.name);
      setRenameOpen(false);
    } catch (error) {
      setRenameError(error instanceof Error ? error.message : String(error));
    } finally {
      setRenameBusy(false);
    }
  };

  const handleRefreshAccount = async () => {
    if (refreshingAccount) return;
    setRefreshingAccount(true);
    setAuthError("");
    try {
      await refreshAccount();
      props.onRefresh?.();
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      setRefreshingAccount(false);
    }
  };

  const handleStartLogin = async () => {
    if (authBusy) return;
    setAuthBusy(true);
    setAuthError("");
    try {
      const { attempt } = await beginAccountLogin();
      window.open(attempt.authorizationUrl, "_blank", "noopener,noreferrer");
      props.onRefresh?.();
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSubmitManualCode = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!pendingLogin || !manualCode.trim() || authBusy) return;
    setAuthBusy(true);
    setAuthError("");
    try {
      await completeAccountLogin(pendingLogin.id, manualCode.trim());
      setManualCode("");
      setShowManual(false);
      props.onRefresh?.();
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      setAuthBusy(false);
    }
  };

  const handleCancelLogin = async () => {
    if (authBusy) return;
    setAuthBusy(true);
    setAuthError("");
    try {
      await cancelAccountLogin(pendingLogin?.id);
      setManualCode("");
      setShowManual(false);
      props.onRefresh?.();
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
      props.onRefresh?.();
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      setAuthBusy(false);
    }
  };

  const tabs: readonly { readonly id: WorkspaceMode; readonly label: string }[] = [
    { id: "canvas", label: tr("画布", "Canvas") },
    { id: "timeline", label: tr("时间线", "Timeline") },
    { id: "comments", label: tr("评论", "Comments") },
  ];

  return (
    <>
      <header className={`studio-topbar studio-topbar--${variant}`} data-studio-topbar data-surface={props.surface}>
        <div className="studio-topbar-left">
          <a
            className="studio-brand-link"
            href="/new-tab"
            aria-label={tr("返回首页", "Back to Home")}
            title={tr("返回首页", "Back to Home")}
            onClick={(event) => {
              if (!shouldInterceptLinkClick(event)) return;
              event.preventDefault();
              props.onNavigate("/new-tab");
            }}
          >
            <HypitBrandMark />
          </a>

          {props.surface === "workspace" && workspace && (
            <div className="studio-project-menu-wrap">
              <button
                type="button"
                className="studio-project-title"
                aria-expanded={projectMenuOpen}
                aria-haspopup="menu"
                title={workspace.projectName}
                onClick={() => setProjectMenuOpen((open) => !open)}
              >
                <span className="studio-project-title-text">{workspace.projectName}</span>
                <ChevronDown size={12} strokeWidth={1.8} aria-hidden="true" />
              </button>
              {projectMenuOpen && (
                <>
                  <div className="studio-popover-backdrop" onClick={() => setProjectMenuOpen(false)} />
                  <div className="studio-project-popover" role="menu" aria-label={tr("项目操作", "Project actions")}>
                    <button
                      type="button"
                      role="menuitem"
                      className="studio-menu-item"
                      onClick={() => {
                        setProjectMenuOpen(false);
                        setRenameDraft(workspace.projectName);
                        setRenameError("");
                        setRenameOpen(true);
                      }}
                    >
                      <Pencil size={13} strokeWidth={1.65} />
                      <span>{tr("重命名项目", "Rename project")}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="studio-menu-item"
                      onClick={() => {
                        setProjectMenuOpen(false);
                        setPackagesOpen(true);
                      }}
                    >
                      <Package size={13} strokeWidth={1.65} />
                      <span>{tr("项目组件包", "Project packages")}</span>
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          {props.surface === "settings" && (
            <span className="studio-topbar-crumb">{tr("设置", "Settings")}</span>
          )}
        </div>

        <div className="studio-topbar-center">
          {props.surface === "workspace" && workspace && (
            <nav className="studio-mode-tabs" aria-label={tr("工作空间模式", "Workspace modes")}>
              {tabs.map((tab) => {
                const href = `/projects/${encodeURIComponent(workspace.projectId)}/${tab.id}`;
                return (
                  <a
                    key={tab.id}
                    href={href}
                    className="studio-mode-tab"
                    aria-current={workspace.activeMode === tab.id ? "page" : undefined}
                    onClick={(event) => {
                      if (!shouldInterceptLinkClick(event)) return;
                      event.preventDefault();
                      workspace.onModeChange(tab.id);
                    }}
                  >
                    {tab.label}
                  </a>
                );
              })}
            </nav>
          )}
        </div>

        <div className="studio-topbar-right">
          <div className="studio-account-wrap">
            <button
              type="button"
              className={`studio-avatar-btn${summary.signedIn ? " is-connected" : ""}${accountOpen ? " is-open" : ""}`}
              aria-expanded={accountOpen}
              aria-haspopup="dialog"
              aria-label={tr("账号与设置", "Account & Settings")}
              title={summary.signedIn ? `${summary.title} · ${tr("账号与设置", "Account & Settings")}` : tr("账号与设置", "Account & Settings")}
              onClick={() => setAccountOpen((open) => !open)}
            >
              {summary.signedIn ? (
                <span className="studio-avatar-initial" aria-hidden="true">{summary.initial}</span>
              ) : (
                <User size={13} strokeWidth={1.75} aria-hidden="true" />
              )}
            </button>

            {accountOpen && (
              <>
                <div className="studio-popover-backdrop" onClick={() => setAccountOpen(false)} />
                <div className="studio-account-popover" role="dialog" aria-label={tr("账号与设置", "Account & Settings")}>
                  <div className="studio-account-header">
                    <span className={`studio-avatar-badge${summary.signedIn ? " is-connected" : ""}`} aria-hidden="true">
                      {summary.signedIn ? summary.initial : <User size={14} strokeWidth={1.7} />}
                    </span>
                    <div className="studio-account-meta">
                      <strong>{summary.title}</strong>
                      <small>{en ? summary.subtitleEn : summary.subtitleZh}</small>
                    </div>
                    <button
                      type="button"
                      className="studio-chrome-btn"
                      disabled={refreshingAccount}
                      aria-label={tr("刷新账号状态", "Refresh account status")}
                      title={tr("刷新", "Refresh")}
                      onClick={() => void handleRefreshAccount()}
                    >
                      <RefreshCw size={13} className={refreshingAccount ? "spin" : undefined} />
                    </button>
                  </div>

                  {summary.signedIn && creditsLabel !== undefined && (
                    <div className="studio-account-balance">
                      <Coins size={13} aria-hidden="true" />
                      <span>{tr("积分余额", "Credits")}</span>
                      <strong>{creditsLabel}</strong>
                    </div>
                  )}

                  {!summary.signedIn && !pendingLogin && (
                    <div className="studio-account-auth-box">
                      <p className="studio-account-hint">
                        {tr("登录 Hypit 账号以启用 AI 生成与云端积分抵扣；本地剪辑无需登录。", "Sign in to Hypit for AI generation and credit billing; local editing works offline.")}
                      </p>
                      <button
                        type="button"
                        className="studio-btn-primary studio-account-cta"
                        disabled={authBusy}
                        onClick={() => void handleStartLogin()}
                      >
                        <LogIn size={13} strokeWidth={1.8} />
                        <span>{authBusy ? tr("正在打开登录页…", "Opening sign-in…") : tr("登录 Hypit 账号", "Sign in to Hypit")}</span>
                      </button>
                    </div>
                  )}

                  {pendingLogin && (
                    <div className="studio-account-auth-box">
                      <p className="studio-account-hint">
                        {tr("请在浏览器新标签页中完成 Hypit 授权，授权后将自动同步。", "Complete authorization in the opened browser tab; status updates automatically.")}
                      </p>
                      <div className="studio-account-pending-actions">
                        <a
                          className="studio-btn-secondary"
                          href={pendingLogin.authorizationUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          <ExternalLink size={12} />
                          <span>{tr("重新打开授权页", "Open auth page")}</span>
                        </a>
                        <button type="button" className="studio-btn-secondary" disabled={authBusy} onClick={() => void handleCancelLogin()}>
                          {tr("取消", "Cancel")}
                        </button>
                      </div>
                      <button type="button" className="studio-text-link" onClick={() => setShowManual((v) => !v)}>
                        {showManual ? tr("隐藏手动授权码", "Hide manual code") : tr("无法自动回调？手动粘贴 code#state", "Paste code#state manually")}
                      </button>
                      {showManual && (
                        <form className="studio-account-manual" onSubmit={(e) => void handleSubmitManualCode(e)}>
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
                      )}
                    </div>
                  )}

                  {summary.signedIn && (
                    <button
                      type="button"
                      className="studio-menu-item"
                      disabled={authBusy}
                      onClick={() => void handleLogout()}
                    >
                      <LogOut size={13} strokeWidth={1.65} />
                      <span>{tr("退出 Hypit 账号", "Sign out")}</span>
                    </button>
                  )}

                  {authError && <p className="studio-field-error">{authError}</p>}

                  <div className="studio-account-divider" />

                  <div className="studio-account-row">
                    <span>{tr("外观", "Appearance")}</span>
                    <div className="studio-mini-seg" role="group" aria-label={tr("外观", "Appearance")}>
                      {(["light", "dark", "system"] as const).map((choice) => (
                        <button
                          key={choice}
                          type="button"
                          aria-pressed={props.themeSetting === choice}
                          onClick={() => props.onSetTheme(choice)}
                        >
                          {choice === "light" ? tr("浅色", "Light") : choice === "dark" ? tr("深色", "Dark") : tr("系统", "Auto")}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="studio-account-row">
                    <span>{tr("语言", "Language")}</span>
                    <div className="studio-mini-seg" role="group" aria-label={tr("语言", "Language")}>
                      <button type="button" aria-pressed={!en} onClick={() => props.onSetLocale("zh-CN")}>中文</button>
                      <button type="button" aria-pressed={en} onClick={() => props.onSetLocale("en")}>EN</button>
                    </div>
                  </div>

                  <div className="studio-account-divider" />

                  <a
                    href="/settings"
                    className="studio-menu-item"
                    onClick={(event) => {
                      if (!shouldInterceptLinkClick(event)) return;
                      event.preventDefault();
                      setAccountOpen(false);
                      props.onNavigate("/settings");
                    }}
                  >
                    <Settings size={13} strokeWidth={1.65} />
                    <span>{tr("全部设置…", "All settings…")}</span>
                  </a>
                </div>
              </>
            )}
          </div>
        </div>
      </header>

      {renameOpen && workspace && (
        <div className="studio-modal-backdrop" onClick={() => !renameBusy && setRenameOpen(false)}>
          <div className="studio-modal" role="dialog" aria-label={tr("重命名项目", "Rename project")} onClick={(e) => e.stopPropagation()}>
            <header className="studio-modal-header">
              <h3>{tr("重命名项目", "Rename project")}</h3>
              <button type="button" className="studio-chrome-btn" onClick={() => setRenameOpen(false)} aria-label={tr("关闭", "Close")}>
                <X size={15} />
              </button>
            </header>
            <form onSubmit={(e) => void submitRename(e)}>
              <label className="studio-field">
                <span>{tr("项目名称", "Project name")}</span>
                <input
                  autoFocus
                  value={renameDraft}
                  disabled={renameBusy}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  placeholder={tr("输入项目名称", "Enter project name")}
                />
              </label>
              {renameError && <p className="studio-field-error">{renameError}</p>}
              <footer className="studio-modal-footer">
                <button type="button" className="studio-btn-secondary" disabled={renameBusy} onClick={() => setRenameOpen(false)}>
                  {tr("取消", "Cancel")}
                </button>
                <button type="submit" className="studio-btn-primary" disabled={renameBusy || renameDraft.trim().length === 0}>
                  {tr("保存", "Save")}
                </button>
              </footer>
            </form>
          </div>
        </div>
      )}

      {packagesOpen && workspace && (
        <div className="studio-drawer-backdrop" onClick={() => setPackagesOpen(false)}>
          <aside className="studio-drawer" role="dialog" aria-label={tr("项目组件包", "Project packages")} onClick={(e) => e.stopPropagation()}>
            <header className="studio-modal-header">
              <h3>{tr("组件包与项目概况", "Packages & project")}</h3>
              <button type="button" className="studio-chrome-btn" onClick={() => setPackagesOpen(false)} aria-label={tr("关闭", "Close")}>
                <X size={15} />
              </button>
            </header>
            {packagesLoading || !packagesDetail ? (
              <p className="studio-muted">{tr("正在读取项目组件包…", "Loading project packages…")}</p>
            ) : (
              <div className="studio-drawer-body">
                <div className="studio-drawer-section">
                  <span className="studio-eyebrow">{tr("标准库基线", "Standard Library")}</span>
                  <div className="studio-kv">
                    <strong>{packagesDetail.standardLibrary === "default" ? tr("Hypit 标准库（已启用）", "Hypit Standard Library (enabled)") : tr("已禁用", "Disabled")}</strong>
                    <span>{tr(`${packagesDetail.catalog.length} 个可用条目`, `${packagesDetail.catalog.length} catalog offerings`)}</span>
                  </div>
                </div>
                <div className="studio-drawer-section">
                  <span className="studio-eyebrow">{tr("已激活包", "Active packages")}</span>
                  {packagesDetail.packages.length === 0 ? (
                    <p className="studio-muted">{tr("当前仅使用内置标准库。", "Using bundled Standard Library only.")}</p>
                  ) : (
                    <ul className="studio-package-list">
                      {packagesDetail.packages.map((pkg) => (
                        <li key={pkg}><code>{pkg}</code></li>
                      ))}
                    </ul>
                  )}
                </div>
                <div className="studio-drawer-section">
                  <span className="studio-eyebrow">{tr("规范文件", "Canonical files")}</span>
                  <div className="studio-file-pills">
                    <span data-present={packagesDetail.canonicalFiles.timeline}>timeline.svml</span>
                    <span data-present={packagesDetail.canonicalFiles.canvas}>canvas.json</span>
                    <span data-present={packagesDetail.canonicalFiles.comments}>comments.json</span>
                  </div>
                </div>
                {props.capabilities.localFilesystem && (
                  <div className="studio-drawer-section">
                    <span className="studio-eyebrow">{tr("目录路径", "Directory")}</span>
                    <code className="studio-path-code">{packagesDetail.root}</code>
                  </div>
                )}
              </div>
            )}
          </aside>
        </div>
      )}
    </>
  );
}
