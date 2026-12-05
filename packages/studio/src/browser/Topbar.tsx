import { useEffect, useState } from "react";
import { ChevronDown, Package, Pencil, RefreshCw, Settings, User, X } from "lucide-react";
import {
  fetchProjectPackages,
  refreshExecution,
  renameProjectManifest,
  type ApplicationCapabilities,
  type ApplicationTheme,
  type ExecutionEnvironmentSummary,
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
  readonly execution: readonly ExecutionEnvironmentSummary[];
  readonly onNavigate: (route: string) => void;
  readonly onSetTheme: (theme: ApplicationTheme) => void;
  readonly onSetLocale: (locale: string) => void;
  readonly workspace?: TopbarWorkspaceProps;
};

function deriveAccount(execution: readonly ExecutionEnvironmentSummary[]): {
  readonly connected: boolean;
  readonly initial: string;
  readonly title: string;
  readonly statusZh: string;
  readonly statusEn: string;
} {
  const primary = execution[0];
  const title = primary?.title?.trim() || "HypiHub";
  const initial = (title.match(/[A-Za-z0-9\u4e00-\u9fff]/u)?.[0] ?? "H").toUpperCase();
  if (primary?.authStatus === "connected" && primary.online !== false) {
    return { connected: true, initial, title, statusZh: "已连接", statusEn: "Connected" };
  }
  if (primary?.authStatus === "disconnected" || primary?.authStatus === "needs-refresh" || primary?.authStatus === "reconnect") {
    return { connected: false, initial, title, statusZh: "未登录", statusEn: "Not signed in" };
  }
  return { connected: false, initial, title, statusZh: "本地模式", statusEn: "Local mode" };
}

export function Topbar(props: TopbarProps) {
  const en = /^en(?:-|$)/i.test(props.locale);
  const tr = (zh: string, enText: string) => (en ? enText : zh);
  const account = deriveAccount(props.execution);
  const variant = props.variant ?? "solid";
  const workspace = props.workspace;

  const [accountOpen, setAccountOpen] = useState(false);
  const [refreshingAccount, setRefreshingAccount] = useState(false);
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
    try {
      await refreshExecution();
    } catch { /* ignore */ }
    finally {
      setRefreshingAccount(false);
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
              {tabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  className="studio-mode-tab"
                  aria-current={workspace.activeMode === tab.id ? "page" : undefined}
                  onClick={() => workspace.onModeChange(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </nav>
          )}
        </div>

        <div className="studio-topbar-right">
          <div className="studio-account-wrap">
            <button
              type="button"
              className={`studio-avatar-btn${account.connected ? " is-connected" : ""}${accountOpen ? " is-open" : ""}`}
              aria-expanded={accountOpen}
              aria-haspopup="dialog"
              aria-label={tr("账号与设置", "Account & Settings")}
              title={account.connected ? `${account.title} · ${tr("账号与设置", "Account & Settings")}` : tr("账号与设置", "Account & Settings")}
              onClick={() => setAccountOpen((open) => !open)}
            >
              {account.connected ? (
                <span className="studio-avatar-initial" aria-hidden="true">{account.initial}</span>
              ) : (
                <User size={13} strokeWidth={1.75} aria-hidden="true" />
              )}
            </button>

            {accountOpen && (
              <>
                <div className="studio-popover-backdrop" onClick={() => setAccountOpen(false)} />
                <div className="studio-account-popover" role="dialog" aria-label={tr("账号与设置", "Account & Settings")}>
                  <div className="studio-account-header">
                    <span className={`studio-avatar-badge${account.connected ? " is-connected" : ""}`} aria-hidden="true">
                      {account.connected ? account.initial : <User size={14} strokeWidth={1.7} />}
                    </span>
                    <div className="studio-account-meta">
                      <strong>{account.title}</strong>
                      <small>{en ? account.statusEn : account.statusZh}</small>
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

                  {!account.connected && (
                    <p className="studio-account-hint">
                      {tr("运行 hypit auth login 登录 HypiHub 账号以启用云端模型。", "Run hypit auth login to sign in to HypiHub for cloud models.")}
                    </p>
                  )}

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

                  <button
                    type="button"
                    className="studio-menu-item"
                    onClick={() => {
                      setAccountOpen(false);
                      props.onNavigate("/settings");
                    }}
                  >
                    <Settings size={13} strokeWidth={1.65} />
                    <span>{tr("全部设置…", "All settings…")}</span>
                  </button>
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
