import { useEffect, useMemo, useState } from "react";
import { FolderOpen, Pin, Plus, Search, Trash2, X } from "lucide-react";
import {
  createProject,
  fetchLibraryTemplates,
  initializeProject,
  materializeTemplate,
  patchProjectMeta,
  registerProject,
  removeProjectFromRegistry,
  shouldInterceptLinkClick,
  type ApplicationProjection,
  type ApplicationTheme,
  type HomeLibraryTemplate,
  type RegisteredProject,
  type WorkspaceMode,
} from "./api.js";
import { CurationPoster } from "./brand.js";
import { curationItems, type CurationCategory, type CurationItem } from "./curation.js";
import { Topbar } from "./Topbar.js";

export type HomePageProps = {
  readonly app: ApplicationProjection;
  readonly locale: string;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => void;
  readonly onSetTheme: (theme: ApplicationTheme) => void;
  readonly onSetLocale: (locale: string) => void;
};

function projectMonogram(name: string): string {
  const clean = name.trim();
  if (clean.length === 0) return "H";
  const words = clean.split(/[\s_-]+/u).filter(Boolean);
  if (words.length >= 2) return `${words[0]![0] ?? ""}${words[1]![0] ?? ""}`.toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

function formatRelativeTime(iso: string | undefined, en: boolean): string {
  if (!iso) return en ? "Recently added" : "刚加入";
  const diffMs = Date.now() - Date.parse(iso);
  if (!Number.isFinite(diffMs) || diffMs < 60_000) return en ? "Just now" : "刚刚";
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) return en ? `${minutes}m ago` : `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return en ? `${hours}h ago` : `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return en ? `${days}d ago` : `${days} 天前`;
  return new Date(iso).toLocaleDateString(en ? "en-US" : "zh-CN");
}

function ProjectCard({
  project,
  en,
  localFilesystem,
  onOpen,
  onTogglePin,
  onRemove,
}: {
  readonly project: RegisteredProject;
  readonly en: boolean;
  readonly localFilesystem: boolean;
  readonly onOpen: () => void;
  readonly onTogglePin: () => void;
  readonly onRemove: () => void;
}) {
  const [coverFailed, setCoverFailed] = useState(false);
  const projectHref = `/projects/${encodeURIComponent(project.id)}/timeline`;
  const handleLinkClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (!project.exists) {
      event.preventDefault();
      return;
    }
    if (!shouldInterceptLinkClick(event)) return;
    event.preventDefault();
    onOpen();
  };

  return (
    <article
      className="home-project-card"
      data-pinned={project.pinned || undefined}
      data-missing={!project.exists || undefined}
    >
      <a
        href={project.exists ? projectHref : undefined}
        className="home-project-cover"
        aria-disabled={!project.exists || undefined}
        onClick={handleLinkClick}
        aria-label={project.name}
      >
        {project.exists && !coverFailed ? (
          <img
            src={`/api/projects/${encodeURIComponent(project.id)}/cover`}
            alt=""
            loading="lazy"
            onError={() => setCoverFailed(true)}
          />
        ) : (
          <div className="home-project-monogram" aria-hidden="true">
            <span>{projectMonogram(project.name)}</span>
          </div>
        )}
        {project.open && <span className="home-live-pill">{en ? "Live" : "运行中"}</span>}
      </a>

      <div className="home-project-meta">
        <a
          href={project.exists ? projectHref : undefined}
          className="home-project-name"
          aria-disabled={!project.exists || undefined}
          onClick={handleLinkClick}
        >
          <strong>{project.name}</strong>
          <small>
            {!project.exists
              ? (en ? "Directory missing" : "目录不存在")
              : `${formatRelativeTime(project.lastOpenedAt, en)}${localFilesystem ? ` · ${project.root.split("/").slice(-2).join("/")}` : ""}`}
          </small>
        </a>
        <div className="home-project-actions">
          <button
            type="button"
            className={`studio-chrome-btn ${project.pinned ? "is-pinned" : "hover-only"}`}
            aria-label={project.pinned ? (en ? "Unpin" : "取消置顶") : (en ? "Pin" : "置顶")}
            title={project.pinned ? (en ? "Unpin" : "取消置顶") : (en ? "Pin" : "置顶")}
            onClick={onTogglePin}
          >
            <Pin size={13} strokeWidth={1.7} />
          </button>
          <button
            type="button"
            className="studio-chrome-btn hover-only"
            aria-label={en ? "Remove from list" : "从列表移除"}
            title={en ? "Remove from list (keeps files on disk)" : "从列表移除（不删磁盘文件）"}
            onClick={onRemove}
          >
            <Trash2 size={13} strokeWidth={1.7} />
          </button>
        </div>
      </div>
    </article>
  );
}

export function HomePage(props: HomePageProps) {
  const en = /^en(?:-|$)/i.test(props.locale);
  const tr = (zh: string, enText: string) => (en ? enText : zh);
  const { capabilities, projects } = props.app;

  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<CurationCategory>("all");
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createMode, setCreateMode] = useState<WorkspaceMode>("timeline");
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState("");

  const [openPathModal, setOpenPathModal] = useState(false);
  const [folderPath, setFolderPath] = useState("");
  const [initIfMissing, setInitIfMissing] = useState(false);
  const [openPathBusy, setOpenPathBusy] = useState(false);
  const [openPathError, setOpenPathError] = useState("");

  const [previewItem, setPreviewItem] = useState<(CurationItem & { readonly libraryTemplateId?: string; readonly posterUrl?: string })>();
  const [libraryTemplates, setLibraryTemplates] = useState<readonly HomeLibraryTemplate[]>([]);
  const [cloneName, setCloneName] = useState("");
  const [cloneBusy, setCloneBusy] = useState(false);
  const [cloneError, setCloneError] = useState("");

  const [toast, setToast] = useState("");

  useEffect(() => {
    let active = true;
    void fetchLibraryTemplates().then(templates => {
      if (active) setLibraryTemplates(templates);
    });
    return () => { active = false; };
  }, []);

  const allCuration = useMemo(() => {
    const officialTemplates: (CurationItem & { readonly libraryTemplateId: string; readonly posterUrl?: string })[] = libraryTemplates.map(tpl => ({
      id: `library-template:${tpl.id}`,
      libraryTemplateId: tpl.id,
      category: "template",
      source: "official",
      title: tpl.title,
      titleEn: tpl.title,
      description: tpl.description ?? "官方项目快照模板，一键解压为独立项目并自动拉取依赖组件。",
      descriptionEn: tpl.description ?? "Official project snapshot template materialized locally with automatic component paging.",
      spec: tpl.category ?? "Template · ZIP",
      poster: "keynote-open",
      ...(tpl.posterUrl === undefined ? {} : { posterUrl: tpl.posterUrl }),
      defaultMode: "timeline",
    }));
    return [...officialTemplates, ...curationItems];
  }, [libraryTemplates]);

  const filteredProjects = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter((p) => p.name.toLowerCase().includes(q) || p.root.toLowerCase().includes(q));
  }, [projects, query]);

  const filteredCuration = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allCuration.filter((item) => {
      if (category !== "all" && item.category !== category) return false;
      if (!q) return true;
      return item.title.toLowerCase().includes(q)
        || item.titleEn.toLowerCase().includes(q)
        || item.description.toLowerCase().includes(q)
        || item.descriptionEn.toLowerCase().includes(q);
    });
  }, [allCuration, category, query]);

  const openProjectWorkspace = (projectId: string, mode: WorkspaceMode = "timeline") => {
    props.onNavigate(`/projects/${encodeURIComponent(projectId)}/${mode}`);
  };

  const handleCreateProject = async (event: React.FormEvent) => {
    event.preventDefault();
    const name = createName.trim();
    if (!name || createBusy) return;
    setCreateBusy(true);
    setCreateError("");
    try {
      const created = await createProject({ name });
      setCreateOpen(false);
      setCreateName("");
      props.onRefresh();
      openProjectWorkspace(created.id, createMode);
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : String(error));
    } finally {
      setCreateBusy(false);
    }
  };

  const handleOpenFolder = async (event: React.FormEvent) => {
    event.preventDefault();
    const root = folderPath.trim();
    if (!root || openPathBusy) return;
    setOpenPathBusy(true);
    setOpenPathError("");
    try {
      const result = initIfMissing ? await initializeProject(root) : await registerProject(root);
      setOpenPathModal(false);
      setFolderPath("");
      props.onRefresh();
      openProjectWorkspace(result.id, "timeline");
    } catch (error) {
      setOpenPathError(error instanceof Error ? error.message : String(error));
    } finally {
      setOpenPathBusy(false);
    }
  };

  const handleCloneCuration = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!previewItem || cloneBusy) return;
    const name = cloneName.trim() || (en ? previewItem.titleEn : previewItem.title);
    setCloneBusy(true);
    setCloneError("");
    try {
      const targetMode = previewItem.defaultMode;
      const projectId = previewItem.libraryTemplateId !== undefined
        ? (await materializeTemplate({ templateId: previewItem.libraryTemplateId, name })).id
        : (await createProject({ name })).id;
      setPreviewItem(undefined);
      props.onRefresh();
      openProjectWorkspace(projectId, targetMode);
    } catch (error) {
      setCloneError(error instanceof Error ? error.message : String(error));
    } finally {
      setCloneBusy(false);
    }
  };

  const categories: readonly { readonly id: CurationCategory; readonly label: string }[] = [
    { id: "all", label: tr("全部", "All") },
    { id: "template", label: tr("项目模板", "Templates") },
    { id: "canvas", label: tr("画布配方", "Canvas") },
    { id: "component", label: tr("动效组件", "Components") },
  ];

  return (
    <div className="home-shell">
      <Topbar
        surface="home"
        variant="solid"
        themeSetting={props.app.settings.theme}
        locale={props.locale}
        capabilities={capabilities}
        account={props.app.account}
        onNavigate={props.onNavigate}
        onRefresh={props.onRefresh}
        onSetTheme={props.onSetTheme}
        onSetLocale={props.onSetLocale}
      />

      <main className="home-main">
        {/* Section 1: Projects */}
        <section className="home-section" aria-labelledby="home-projects-heading">
          <div className="home-section-head">
            <div className="home-section-title">
              <h2 id="home-projects-heading">{tr("我的项目", "Projects")}</h2>
              <span className="home-section-count">{filteredProjects.length}</span>
            </div>
            <div className="home-toolbar">
              <label className="home-search">
                <Search size={14} strokeWidth={1.65} aria-hidden="true" />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={tr("搜索项目或策展…", "Search projects or curation…")}
                />
              </label>
              <button
                type="button"
                className="studio-btn-primary"
                onClick={() => {
                  setCreateName("");
                  setCreateMode("timeline");
                  setCreateError("");
                  setCreateOpen(true);
                }}
              >
                <Plus size={14} strokeWidth={2} />
                <span>{tr("新建项目", "New project")}</span>
              </button>
              {capabilities.localFilesystem && (
                <button
                  type="button"
                  className="studio-btn-secondary"
                  onClick={() => {
                    setFolderPath("");
                    setInitIfMissing(false);
                    setOpenPathError("");
                    setOpenPathModal(true);
                  }}
                >
                  <FolderOpen size={14} strokeWidth={1.7} />
                  <span>{tr("打开路径", "Open path")}</span>
                </button>
              )}
            </div>
          </div>
          {filteredProjects.length === 0 ? (
            <div className="home-empty-projects">
              <p>{query ? tr("没有匹配的项目。", "No matching projects.") : tr("还没有项目。新建一个项目，立刻进入工作台。", "No projects yet. Create one to enter the workspace.")}</p>
              {!query && (
                <button
                  type="button"
                  className="studio-btn-primary"
                  onClick={() => {
                    setCreateName("");
                    setCreateError("");
                    setCreateOpen(true);
                  }}
                >
                  <Plus size={14} />
                  <span>{tr("新建项目", "New project")}</span>
                </button>
              )}
            </div>
          ) : (
            <div className="home-projects-grid">
              {filteredProjects.map((project) => (
                <ProjectCard
                  key={project.id}
                  project={project}
                  en={en}
                  localFilesystem={capabilities.localFilesystem}
                  onOpen={() => openProjectWorkspace(project.id, "timeline")}
                  onTogglePin={() => {
                    void patchProjectMeta(project.id, { pinned: !project.pinned })
                      .then(() => props.onRefresh())
                      .catch((error) => setToast(error instanceof Error ? error.message : String(error)));
                  }}
                  onRemove={() => {
                    void removeProjectFromRegistry(project.id)
                      .then(() => props.onRefresh())
                      .catch((error) => setToast(error instanceof Error ? error.message : String(error)));
                  }}
                />
              ))}
            </div>
          )}
        </section>

        {/* Section 2: Curation */}
        <section className="home-section" aria-labelledby="home-curation-heading">
          <div className="home-section-head">
            <h2 id="home-curation-heading">{tr("策展与灵感", "Curation")}</h2>
            <div className="home-filter-pills" role="tablist" aria-label={tr("策展分类", "Curation filters")}>
              {categories.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={category === item.id}
                  className="home-filter-pill"
                  onClick={() => setCategory(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          <div className="home-curation-grid">
            {filteredCuration.map((item) => (
              <article key={item.id} className="home-curation-card">
                <button
                  type="button"
                  className="home-curation-poster"
                  onClick={() => {
                    setPreviewItem(item);
                    setCloneName(en ? item.titleEn : item.title);
                    setCloneError("");
                  }}
                >
                  <CurationPoster poster={item.poster} />
                  <span className="home-curation-spec">{item.spec}</span>
                  <span className="home-curation-cta">{tr("以此新建", "Use template")}</span>
                </button>
                <div className="home-curation-caption">
                  <strong>{en ? item.titleEn : item.title}</strong>
                  <span>{item.source === "official" ? tr("官方", "Official") : tr("社区", "Community")}</span>
                </div>
              </article>
            ))}
          </div>
        </section>
      </main>

      {toast && (
        <div className="studio-toast" role="status">
          <span>{toast}</span>
          <button type="button" onClick={() => setToast("")} aria-label={tr("关闭", "Close")}>×</button>
        </div>
      )}

      {createOpen && (
        <div className="studio-modal-backdrop" onClick={() => !createBusy && setCreateOpen(false)}>
          <div className="studio-modal" role="dialog" aria-label={tr("新建项目", "New project")} onClick={(e) => e.stopPropagation()}>
            <header className="studio-modal-header">
              <h3>{tr("新建项目", "New project")}</h3>
              <button type="button" className="studio-chrome-btn" onClick={() => setCreateOpen(false)} aria-label={tr("关闭", "Close")}>
                <X size={15} />
              </button>
            </header>
            <form onSubmit={(e) => void handleCreateProject(e)}>
              <label className="studio-field">
                <span>{tr("项目名称", "Project name")}</span>
                <input
                  autoFocus
                  value={createName}
                  disabled={createBusy}
                  onChange={(e) => setCreateName(e.target.value)}
                  placeholder={tr("例如：品牌短片 01", "e.g. Launch Film 01")}
                />
              </label>
              <div className="studio-field">
                <span>{tr("打开后进入", "Start in")}</span>
                <div className="studio-segmented">
                  <button type="button" aria-pressed={createMode === "timeline"} onClick={() => setCreateMode("timeline")}>
                    {tr("时间线（默认）", "Timeline (default)")}
                  </button>
                  <button type="button" aria-pressed={createMode === "canvas"} onClick={() => setCreateMode("canvas")}>
                    {tr("画布", "Canvas")}
                  </button>
                </div>
              </div>
              {createError && <p className="studio-field-error">{createError}</p>}
              <footer className="studio-modal-footer">
                <button type="button" className="studio-btn-secondary" disabled={createBusy} onClick={() => setCreateOpen(false)}>
                  {tr("取消", "Cancel")}
                </button>
                <button type="submit" className="studio-btn-primary" disabled={createBusy || createName.trim().length === 0}>
                  {tr("创建并打开", "Create & open")}
                </button>
              </footer>
            </form>
          </div>
        </div>
      )}

      {openPathModal && capabilities.localFilesystem && (
        <div className="studio-modal-backdrop" onClick={() => !openPathBusy && setOpenPathModal(false)}>
          <div className="studio-modal" role="dialog" aria-label={tr("打开本地路径", "Open local path")} onClick={(e) => e.stopPropagation()}>
            <header className="studio-modal-header">
              <h3>{tr("打开本地项目目录", "Open local project folder")}</h3>
              <button type="button" className="studio-chrome-btn" onClick={() => setOpenPathModal(false)} aria-label={tr("关闭", "Close")}>
                <X size={15} />
              </button>
            </header>
            <form onSubmit={(e) => void handleOpenFolder(e)}>
              <label className="studio-field">
                <span>{tr("绝对目录路径", "Absolute directory path")}</span>
                <input
                  autoFocus
                  value={folderPath}
                  disabled={openPathBusy}
                  onChange={(e) => setFolderPath(e.target.value)}
                  placeholder="/Users/.../my-project"
                />
              </label>
              <label className="studio-checkbox">
                <input
                  type="checkbox"
                  checked={initIfMissing}
                  onChange={(e) => setInitIfMissing(e.target.checked)}
                />
                <span>{tr("如果尚无 hypit.project.json，自动初始化为新项目", "Initialize directory if hypit.project.json is missing")}</span>
              </label>
              {openPathError && <p className="studio-field-error">{openPathError}</p>}
              <footer className="studio-modal-footer">
                <button type="button" className="studio-btn-secondary" disabled={openPathBusy} onClick={() => setOpenPathModal(false)}>
                  {tr("取消", "Cancel")}
                </button>
                <button type="submit" className="studio-btn-primary" disabled={openPathBusy || folderPath.trim().length === 0}>
                  {tr("打开项目", "Open project")}
                </button>
              </footer>
            </form>
          </div>
        </div>
      )}

      {previewItem && (
        <div className="studio-modal-backdrop" onClick={() => !cloneBusy && setPreviewItem(undefined)}>
          <div className="studio-modal studio-modal--wide" role="dialog" aria-label={en ? previewItem.titleEn : previewItem.title} onClick={(e) => e.stopPropagation()}>
            <header className="studio-modal-header">
              <h3>{en ? previewItem.titleEn : previewItem.title}</h3>
              <button type="button" className="studio-chrome-btn" onClick={() => setPreviewItem(undefined)} aria-label={tr("关闭", "Close")}>
                <X size={15} />
              </button>
            </header>
            <div className="home-preview-stage">
              <CurationPoster poster={previewItem.poster} />
            </div>
            <p className="home-preview-desc">{en ? previewItem.descriptionEn : previewItem.description}</p>
            <form onSubmit={(e) => void handleCloneCuration(e)}>
              <label className="studio-field">
                <span>{tr("新项目名称", "New project name")}</span>
                <input
                  value={cloneName}
                  disabled={cloneBusy}
                  onChange={(e) => setCloneName(e.target.value)}
                />
              </label>
              {cloneError && <p className="studio-field-error">{cloneError}</p>}
              <footer className="studio-modal-footer">
                <button type="button" className="studio-btn-secondary" disabled={cloneBusy} onClick={() => setPreviewItem(undefined)}>
                  {tr("取消", "Cancel")}
                </button>
                <button type="submit" className="studio-btn-primary" disabled={cloneBusy}>
                  {tr("新建项目并打开", "Create project & open")}
                </button>
              </footer>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
