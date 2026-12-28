import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ArrowRight, FolderOpen, Plus, Search, Trash2, X } from "lucide-react";
import {
  createProject,
  initializeProject,
  patchProjectMeta,
  registerProject,
  removeProjectFromRegistry,
  renameProjectManifest,
  trashProject,
  type ApplicationProjection,
  type ApplicationTheme,
  type RegisteredProject,
  type WorkspaceMode,
} from "./api.js";
import { HYPIT_SYMBOL_PATH } from "./brand.js";
import { useI18n } from "./shared/i18n.js";
import { Notice } from "./shared/Notice.js";
import { ProjectCard } from "./shared/ProjectCard.js";
import { StudioDialog } from "./shared/StudioDialog.js";
import { Topbar } from "./Topbar.js";

export type ProjectsPageProps = {
  readonly app: ApplicationProjection;
  readonly themeSetting?: ApplicationTheme;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => void | Promise<void>;
  readonly onSetTheme: (theme: ApplicationTheme) => void;
  /** Omit the outer shell and Topbar when rendered as an in-place fallback inside DiscoverPage. */
  readonly embedded?: boolean;
  /** Optional status banner rendered above the Projects toolbar (e.g. offline/retry notice). */
  readonly banner?: ReactNode;
};

export function ProjectsPage(props: ProjectsPageProps) {
  const { locale, t } = useI18n();
  const { capabilities, projects } = props.app;

  const [query, setQuery] = useState("");
  const [createBusy, setCreateBusy] = useState(false);

  const [openPathModal, setOpenPathModal] = useState(false);
  const [folderPath, setFolderPath] = useState("");
  const [initIfMissing, setInitIfMissing] = useState(false);
  const [openPathBusy, setOpenPathBusy] = useState(false);
  const [openPathError, setOpenPathError] = useState("");

  const [deleteTarget, setDeleteTarget] = useState<RegisteredProject | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState("");

  const [projectError, setProjectError] = useState<string>();

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && query && !openPathModal && !deleteTarget) {
        setQuery("");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [query, openPathModal, deleteTarget]);

  const trimmedQuery = query.trim();

  const visibleProjects = useMemo(() => {
    const q = trimmedQuery.toLowerCase();
    return q
      ? projects.filter((p) =>
          p.name.toLowerCase().includes(q)
          || (capabilities.localFilesystem && p.root.toLowerCase().includes(q)))
      : projects;
  }, [projects, trimmedQuery, capabilities.localFilesystem]);

  const openProjectWorkspace = (projectId: string, mode: WorkspaceMode = "comments") => {
    props.onNavigate(`/projects/${encodeURIComponent(projectId)}/${mode}`);
  };

  // Direct create: immediately creates a new project and opens Comments.
  const handleCreateDirect = async () => {
    if (createBusy) return;
    setCreateBusy(true);
    setProjectError(undefined);
    try {
      const created = await createProject({ name: t("discover.defaultProjectName") });
      await props.onRefresh();
      openProjectWorkspace(created.id);
    } catch (error) {
      setProjectError(error instanceof Error ? error.message : String(error));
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
      await props.onRefresh();
      openProjectWorkspace(result.id);
    } catch (error) {
      setOpenPathError(error instanceof Error ? error.message : String(error));
    } finally {
      setOpenPathBusy(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError("");
    try {
      await trashProject(deleteTarget.id);
      await props.onRefresh();
      setDeleteTarget(null);
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : String(error));
    } finally {
      setDeleteBusy(false);
    }
  };

  const body = (
    <>
      <div className="home-scroll">
        <main className="projects-main" aria-label={t("home.projects.heading")}>
          {props.banner}

          <header className="projects-head">
            <label className="projects-search">
              <Search size={15} strokeWidth={1.75} aria-hidden="true" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("home.search.placeholder")}
                aria-label={t("home.search.placeholder")}
              />
              {query && (
                <button
                  type="button"
                  className="projects-search-clear"
                  onClick={() => setQuery("")}
                  aria-label={t("projects.search.clear")}
                >
                  <X size={14} strokeWidth={1.8} aria-hidden="true" />
                </button>
              )}
            </label>

            {capabilities.localFilesystem && (
              <div className="projects-tools">
                <button
                  type="button"
                  className="studio-btn-secondary projects-open-path"
                  title={t("home.actions.openPath")}
                  aria-label={t("home.actions.openPath")}
                  onClick={() => {
                    setFolderPath("");
                    setInitIfMissing(false);
                    setOpenPathError("");
                    setOpenPathModal(true);
                  }}
                >
                  <FolderOpen size={15} strokeWidth={1.75} aria-hidden="true" />
                  <span>{t("home.actions.openPath")}</span>
                </button>
              </div>
            )}
          </header>

          {trimmedQuery.length > 0 && visibleProjects.length === 0 ? (
            <div className="projects-empty">
              <strong>{t("home.projects.emptySearch")}</strong>
            </div>
          ) : (
            <div className="projects-grid">
              {trimmedQuery.length === 0 && (
                <button
                  type="button"
                  className="project-card project-new-card"
                  disabled={createBusy}
                  onClick={() => void handleCreateDirect()}
                >
                  <span className="project-card-media project-new-media" aria-hidden="true">
                    <svg
                      className="project-new-bands"
                      viewBox="0 0 320 180"
                      preserveAspectRatio="xMidYMid slice"
                    >
                      <rect width="320" height="180" className="project-new-band-1" />
                      <polygon points="158,0 360,0 360,180 92.5,180" className="project-new-band-2" />
                      <polygon points="216,0 360,0 360,180 150.5,180" className="project-new-band-3" />
                    </svg>
                    <svg
                      className="project-new-emblem"
                      viewBox="0 0 320 276"
                      fill="none"
                      shapeRendering="geometricPrecision"
                    >
                      <path d={HYPIT_SYMBOL_PATH} fill="#ffffff" />
                    </svg>
                    <span className="project-new-plus">
                      <Plus strokeWidth={2.4} />
                    </span>
                  </span>
                  <span className="project-card-foot">
                    <span className="project-card-info">
                      <span className="project-card-title-row">
                        <span className="project-card-name">{t("home.actions.newProject")}</span>
                      </span>
                      <span className="project-card-meta">{t("home.projects.newCardMeta")}</span>
                    </span>
                    <span className="project-new-arrow" aria-hidden="true">
                      <ArrowRight size={15} strokeWidth={1.85} />
                    </span>
                  </span>
                </button>
              )}
              {visibleProjects.map((project) => (
                <ProjectCard
                  key={project.id}
                  project={project}
                  locale={locale}
                  t={t}
                  canTrash={capabilities.localFilesystem}
                  onOpen={() => openProjectWorkspace(project.id)}
                  onRename={async (name) => {
                    setProjectError(undefined);
                    try {
                      await renameProjectManifest(project.id, name);
                      await props.onRefresh();
                    } catch (error) {
                      setProjectError(error instanceof Error ? error.message : String(error));
                    }
                  }}
                  onTogglePin={() => {
                    void patchProjectMeta(project.id, { pinned: !project.pinned })
                      .then(() => props.onRefresh())
                      .catch((error) => setProjectError(error instanceof Error ? error.message : String(error)));
                  }}
                  onDelete={() => {
                    setDeleteError("");
                    setDeleteTarget(project);
                  }}
                  onRemove={() => {
                    void removeProjectFromRegistry(project.id)
                      .then(() => props.onRefresh())
                      .catch((error) => setProjectError(error instanceof Error ? error.message : String(error)));
                  }}
                />
              ))}
            </div>
          )}
        </main>
      </div>

      <Notice
        message={projectError}
        closeLabel={t("nav.dismissError")}
        onClose={() => setProjectError(undefined)}
      />

      <StudioDialog
        open={deleteTarget !== null}
        title={t("home.project.deleteDialog.title")}
        className="studio-modal"
        onOpenChange={(open) => {
          if (!open && !deleteBusy) {
            setDeleteTarget(null);
            setDeleteError("");
          }
        }}
      >
        {deleteTarget && (
          <>
            <header className="studio-modal-header">
              <h3>{t("home.project.deleteDialog.title")}</h3>
              <button
                type="button"
                className="studio-chrome-btn"
                disabled={deleteBusy}
                onClick={() => { setDeleteTarget(null); setDeleteError(""); }}
                aria-label={t("common.close")}
              >
                <X size={15} />
              </button>
            </header>
            <p className="studio-modal-copy">
              {t("home.project.deleteDialog.body", { name: deleteTarget.name })}
            </p>
            {capabilities.localFilesystem && (
              <p className="studio-modal-path" title={deleteTarget.root}>{deleteTarget.root}</p>
            )}
            {deleteError && <p className="studio-field-error">{deleteError}</p>}
            <footer className="studio-modal-footer">
              <button
                type="button"
                className="studio-btn-secondary"
                disabled={deleteBusy}
                onClick={() => { setDeleteTarget(null); setDeleteError(""); }}
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className="button danger studio-btn-danger"
                disabled={deleteBusy}
                onClick={() => void handleConfirmDelete()}
              >
                <Trash2 size={13} strokeWidth={1.8} aria-hidden="true" />
                <span>{t("home.project.deleteDialog.confirm")}</span>
              </button>
            </footer>
          </>
        )}
      </StudioDialog>

      {capabilities.localFilesystem && (
        <StudioDialog
          open={openPathModal}
          title={t("home.openPathDialog.title")}
          className="studio-modal"
          onOpenChange={(open) => { if (!openPathBusy) setOpenPathModal(open); }}
        >
          <header className="studio-modal-header">
            <h3>{t("home.openPathDialog.heading")}</h3>
            <button
              type="button"
              className="studio-chrome-btn"
              onClick={() => setOpenPathModal(false)}
              aria-label={t("common.close")}
            >
              <X size={15} />
            </button>
          </header>
          <form onSubmit={(e) => void handleOpenFolder(e)}>
            <label className="studio-field">
              <span>{t("home.openPathDialog.pathLabel")}</span>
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
              <span>{t("home.openPathDialog.initIfMissing")}</span>
            </label>
            {openPathError && <p className="studio-field-error">{openPathError}</p>}
            <footer className="studio-modal-footer">
              <button type="button" className="studio-btn-secondary" disabled={openPathBusy} onClick={() => setOpenPathModal(false)}>
                {t("common.cancel")}
              </button>
              <button type="submit" className="studio-btn-primary" disabled={openPathBusy || folderPath.trim().length === 0}>
                {t("home.openPathDialog.submit")}
              </button>
            </footer>
          </form>
        </StudioDialog>
      )}
    </>
  );

  if (props.embedded) {
    return body;
  }

  return (
    <div className="home-shell">
      <Topbar
        surface="projects"
        themeSetting={props.themeSetting ?? props.app.settings.theme}
        capabilities={capabilities}
        account={props.app.account}
        onNavigate={props.onNavigate}
        onRefresh={props.onRefresh}
        onSetTheme={props.onSetTheme}
      />
      {body}
    </div>
  );
}
