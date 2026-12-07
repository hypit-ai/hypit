import { useState } from "react";
import { RefreshCw } from "lucide-react";
import {
  refreshExecution,
  updateSettings,
  type ApplicationProjection,
  type ApplicationTheme,
} from "./api.js";
import { Topbar } from "./Topbar.js";
import { systemLocaleLabel, type StudioLocaleSetting } from "./locale.js";

export type SettingsPageProps = {
  readonly app: ApplicationProjection;
  readonly locale: string;
  readonly localeSetting: StudioLocaleSetting;
  readonly browserLanguages: readonly string[];
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => void;
  readonly onSetTheme: (theme: ApplicationTheme) => void;
  readonly onSetLocale: (locale: StudioLocaleSetting) => void;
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
      <Topbar
        surface="settings"
        variant="solid"
        themeSetting={settings.theme}
        locale={props.locale}
        localeSetting={props.localeSetting}
        browserLanguages={props.browserLanguages}
        capabilities={capabilities}
        execution={execution}
        onNavigate={props.onNavigate}
        onSetTheme={props.onSetTheme}
        onSetLocale={props.onSetLocale}
      />

      <main className="settings-main">
        <section className="settings-group">
          <h2>{tr("外观与语言", "Appearance & Language")}</h2>
          <div className="settings-row">
            <strong>{tr("主题", "Theme")}</strong>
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
            <strong>{tr("界面语言", "Language")}</strong>
            <div className="studio-segmented">
              <button type="button" aria-pressed={props.localeSetting === "zh-CN"} onClick={() => props.onSetLocale("zh-CN")}>简体中文</button>
              <button type="button" aria-pressed={props.localeSetting === "en"} onClick={() => props.onSetLocale("en")}>English</button>
              <button type="button" aria-pressed={props.localeSetting === "system"} onClick={() => props.onSetLocale("system")}>
                {systemLocaleLabel(false, props.browserLanguages)}
              </button>
            </div>
          </div>
        </section>

        {capabilities.localFilesystem && (
          <section className="settings-group">
            <h2>{tr("本地项目目录", "Local Projects")}</h2>
            <form className="settings-row settings-row--stack" onSubmit={(e) => void saveProjectsDir(e)}>
              <strong>{tr("默认新建目录", "Default parent directory")}</strong>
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
            <strong>{tr("当前引擎", "Active Engine")}</strong>
            <span className="settings-status-tag" data-ok="true">{tr("在线", "Online")}</span>
          </div>
          {execution.map((env) => (
            <div className="settings-row" key={env.id}>
              <strong>{env.title}</strong>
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
