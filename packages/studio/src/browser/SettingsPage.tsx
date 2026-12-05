import { useState } from "react";
import { ArrowLeft, RefreshCw } from "lucide-react";
import {
  refreshExecution,
  updateSettings,
  type ApplicationProjection,
  type ApplicationTheme,
} from "./api.js";
import { HypitBrandMark } from "./brand.js";

export type SettingsPageProps = {
  readonly app: ApplicationProjection;
  readonly locale: string;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => void;
  readonly onSetTheme: (theme: ApplicationTheme) => void;
  readonly onSetLocale: (locale: string) => void;
};

export function SettingsPage(props: SettingsPageProps) {
  const en = /^en(?:-|$)/i.test(props.locale);
  const tr = (zh: string, enText: string) => (en ? enText : zh);
  const { settings, capabilities, execution } = props.app;

  const [projectsDir, setProjectsDir] = useState(settings.defaultProjectsDir);
  const [savingDir, setSavingDir] = useState(false);
  const [savedNotice, setSavedNotice] = useState("");
  const [refreshing, setRefreshing] = useState(false);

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

  return (
    <div className="settings-shell">
      <header className="home-header">
        <div className="home-header-inner">
          <div className="home-header-left">
            <button
              type="button"
              className="studio-btn-secondary"
              onClick={() => props.onNavigate("/new-tab")}
            >
              <ArrowLeft size={14} />
              <span>{tr("返回首页", "Home")}</span>
            </button>
            <HypitBrandMark compact />
            <span className="settings-breadcrumb">{tr("设置与引擎诊断", "Settings & Diagnostics")}</span>
          </div>
        </div>
      </header>

      <main className="settings-main">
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
              <span className="settings-status-tag" data-ok={env.authStatus === "connected" ? "true" : undefined}>
                {env.authStatus === "connected" ? tr("已授权", "Connected") : env.authStatus ?? tr("待连接", "Disconnected")}
              </span>
            </div>
          ))}
        </section>
      </main>
    </div>
  );
}
