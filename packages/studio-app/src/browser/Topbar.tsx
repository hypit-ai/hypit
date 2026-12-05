import { useEffect, useState } from "react";
import { Download, Globe, Moon, Package, RefreshCw, Settings, Sun, X } from "lucide-react";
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

export type TopbarProps = {
  readonly variant: "floating" | "solid";
  readonly projectId: string;
  readonly projectName: string;
  readonly activeMode: WorkspaceMode;
  readonly resolvedTheme: "light" | "dark";
  readonly themeSetting: ApplicationTheme;
  readonly locale: string;
  readonly capabilities: ApplicationCapabilities;
  readonly execution: readonly ExecutionEnvironmentSummary[];
  readonly onNavigate: (route: string) => void;
  readonly onModeChange: (mode: WorkspaceMode) => void;
  readonly onToggleTheme: () => void;
  readonly onToggleLocale: () => void;
  readonly onProjectRenamed: (nextName: string) => void;
  readonly onExport?: (() => void) | undefined;
};

type EngineVisualState = "ready" | "action-required" | "unavailable";

function deriveEngineState(execution: readonly ExecutionEnvironmentSummary[]): {
  readonly state: EngineVisualState;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly title: string;
} {
  const primary = execution[0];
  if (primary === undefined) {
    return { state: "unavailable", labelZh: "未配置", labelEn: "Unavailable", title: "HypiHub" };
  }
  if (primary.authStatus === "connected" && primary.online !== false) {
    return { state: "ready", labelZh: "已连接", labelEn: "Connected", title: primary.title };
  }
  if (primary.authStatus === "disconnected" || primary.authStatus === "needs-refresh" || primary.authStatus === "reconnect") {
    return { state: "action-required", labelZh: "需要授权", labelEn: "Action required", title: primary.title };
  }
  return { state: "unavailable", labelZh: "不可用", labelEn: "Unavailable", title: primary.title };
}

export function Topbar(props: TopbarProps) {
  const en = /^en(?:-|$)/i.test(props.locale);
  const tr = (zh: string, enText: string) => (en ? enText : zh);
  const engine = deriveEngineState(props.execution);

  const [envOpen, setEnvOpen] = useState(false);
  const [refreshingEnv, setRefreshingEnv] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameDraft, setRenameDraft] = useState(props.projectName);
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState("");
  const [packagesOpen, setPackagesOpen] = useState(false);
  const [packagesDetail, setPackagesDetail] = useState<ProjectPackagesDetail>();
  const [packagesLoading, setPackagesLoading] = useState(false);

  useEffect(() => {
    setRenameDraft(props.projectName);
  }, [props.projectName]);

  useEffect(() => {
    if (!packagesOpen) return;
    let active = true;
    setPackagesLoading(true);
    void fetchProjectPackages(props.projectId)
      .then((detail) => { if (active) setPackagesDetail(detail); })
      .catch(() => undefined)
      .finally(() => { if (active) setPackagesLoading(false); });
    return () => { active = false; };
  }, [packagesOpen, props.projectId]);

  const submitRename = async (event: React.FormEvent) => {
    event.preventDefault();
    const next = renameDraft.trim();
    if (!next || renameBusy) return;
    setRenameBusy(true);
    setRenameError("");
    try {
      const updated = await renameProjectManifest(props.projectId, next);
      props.onProjectRenamed(updated.name);
      setRenameOpen(false);
    } catch (error) {
      setRenameError(error instanceof Error ? error.message : String(error));
    } finally {
      setRenameBusy(false);
    }
  };

  const handleRefreshExecution = async () => {
    if (refreshingEnv) return;
    setRefreshingEnv(true);
    try {
      await refreshExecution();
    } catch { /* ignore */ }
    finally {
      setRefreshingEnv(false);
    }
  };

  const tabs: readonly { readonly id: WorkspaceMode; readonly label: string }[] = [
    { id: "canvas", label: tr("画布", "Canvas") },
    { id: "timeline", label: tr("时间线", "Timeline") },
    { id: "comments", label: tr("评论", "Comments") },
  ];

  return (
    <>
      <header className={`studio-topbar studio-topbar--${props.variant}`} data-studio-topbar>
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
          <button
            type="button"
            className="studio-project-title"
            title={tr("重命名项目", "Rename project")}
            onClick={() => {
              setRenameDraft(props.projectName);
              setRenameError("");
              setRenameOpen(true);
            }}
          >
            {props.projectName}
          </button>
          <button
            type="button"
            className="studio-chrome-btn"
            aria-label={tr("项目组件包", "Project packages")}
            title={tr("项目组件包", "Project packages")}
            onClick={() => setPackagesOpen((open) => !open)}
          >
            <Package size={14} strokeWidth={1.65} />
          </button>
        </div>

        <div className="studio-topbar-right">
          {props.onExport !== undefined && props.activeMode !== "canvas" && (
            <button
              type="button"
              className="studio-export-btn"
              onClick={props.onExport}
              title={tr("导出视频", "Export video")}
            >
              <Download size={13} strokeWidth={1.7} />
              <span>{tr("导出", "Export")}</span>
            </button>
          )}

          <div className="studio-env-wrap" data-engine-state={engine.state}>
            <button
              type="button"
              className="studio-chrome-btn studio-env-trigger"
              aria-expanded={envOpen}
              aria-label={tr(`生成服务：${engine.labelZh}`, `Generation service: ${engine.labelEn}`)}
              title={tr(`生成服务：${engine.labelZh}`, `Generation service: ${engine.labelEn}`)}
              onClick={() => setEnvOpen((open) => !open)}
            >
              <span className="studio-env-dot" aria-hidden="true" />
            </button>
            {envOpen && (
              <>
                <div className="studio-popover-backdrop" onClick={() => setEnvOpen(false)} />
                <div className="studio-env-popover" role="dialog" aria-label={tr("引擎与生成服务", "Engine & Generation")}>
                  <header>
                    <strong>{tr("引擎状态", "Engine status")}</strong>
                    <span className="studio-env-badge">
                      <i aria-hidden="true" />
                      {en ? engine.labelEn : engine.labelZh}
                    </span>
                  </header>
                  <div className="studio-env-card">
                    <HypitBrandMark compact />
                    <div>
                      <strong>{engine.title}</strong>
                      <small>
                        {props.capabilities.deployment === "remote"
                          ? tr("云端沙箱引擎", "Remote Sandbox Engine")
                          : tr("本地单引擎已连接", "Local Engine connected")}
                      </small>
                    </div>
                  </div>
                  {engine.state !== "ready" && (
                    <p className="studio-env-hint">
                      {tr("在终端运行 hypit auth login 或通过桌面端登录以启用云端模型。", "Run hypit auth login or sign in from Desktop to enable cloud models.")}
                    </p>
                  )}
                  <div className="studio-env-actions">
                    <button type="button" className="studio-btn-subtle" disabled={refreshingEnv} onClick={() => void handleRefreshExecution()}>
                      <RefreshCw size={12} className={refreshingEnv ? "spin" : undefined} />
                      <span>{tr("刷新", "Refresh")}</span>
                    </button>
                    <button
                      type="button"
                      className="studio-btn-subtle"
                      onClick={() => {
                        setEnvOpen(false);
                        props.onNavigate("/settings");
                      }}
                    >
                      <Settings size={12} />
                      <span>{tr("设置", "Settings")}</span>
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>

          <button
            type="button"
            className="studio-chrome-btn"
            aria-label={tr("切换到 English", "Switch to Chinese")}
            title={tr("切换到 English", "Switch to Chinese")}
            onClick={props.onToggleLocale}
          >
            <Globe size={14} strokeWidth={1.6} />
          </button>
          <button
            type="button"
            className="studio-chrome-btn"
            aria-label={props.resolvedTheme === "dark" ? tr("切换到浅色模式", "Switch to light mode") : tr("切换到深色模式", "Switch to dark mode")}
            title={props.resolvedTheme === "dark" ? tr("切换到浅色模式", "Switch to light mode") : tr("切换到深色模式", "Switch to dark mode")}
            onClick={props.onToggleTheme}
          >
            {props.resolvedTheme === "dark" ? <Sun size={14} strokeWidth={1.6} /> : <Moon size={14} strokeWidth={1.6} />}
          </button>

          <span className="studio-topbar-divider" aria-hidden="true" />

          <nav className="studio-mode-tabs" aria-label={tr("工作空间模式", "Workspace modes")}>
            {tabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                className="studio-mode-tab"
                aria-current={props.activeMode === tab.id ? "page" : undefined}
                onClick={() => props.onModeChange(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </nav>
        </div>
      </header>

      {renameOpen && (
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

      {packagesOpen && (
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
