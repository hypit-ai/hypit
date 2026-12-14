import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { Menu } from "@base-ui/react/menu";
import { ChevronDown, FolderOpen, LayoutGrid, List, Plus, Search, Trash2, X } from "lucide-react";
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
import { useI18n } from "./shared/i18n.js";
import { Notice } from "./shared/Notice.js";
import { ProjectCard } from "./shared/ProjectCard.js";
import { StudioDialog } from "./shared/StudioDialog.js";
import { Topbar } from "./Topbar.js";

export type ProjectsPageProps = {
  readonly app: ApplicationProjection;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => void | Promise<void>;
  readonly onSetTheme: (theme: ApplicationTheme) => void;
  /** Omit the outer shell and Topbar when rendered as an in-place fallback inside DiscoverPage. */
  readonly embedded?: boolean;
  /** Optional status banner rendered above the Projects toolbar (e.g. offline/retry notice). */
  readonly banner?: ReactNode;
};

type ProjectsSort = "all" | "recent" | "name";
type ProjectsView = "grid" | "list";

function parseTimestamp(iso: string | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function ProjectsPage(props: ProjectsPageProps) {
  const { locale, t } = useI18n();
  const { capabilities, projects } = props.app;

  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<ProjectsSort>("all");
  const [view, setView] = useState<ProjectsView>("grid");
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
    const filtered = q
      ? projects.filter((p) => p.name.toLowerCase().includes(q) || p.root.toLowerCase().includes(q))
      : [...projects];
    if (sort === "name") {
      filtered.sort((a, b) => a.name.localeCompare(b.name, locale));
    } else if (sort === "recent") {
      filtered.sort((a, b) => {
        const diff = parseTimestamp(b.lastOpenedAt) - parseTimestamp(a.lastOpenedAt);
        return diff !== 0 ? diff : a.name.localeCompare(b.name, locale);
      });
    }
    return filtered;
  }, [projects, trimmedQuery, sort, locale]);

  const openProjectWorkspace = (projectId: string, mode: WorkspaceMode = "timeline") => {
    props.onNavigate(`/projects/${encodeURIComponent(projectId)}/${mode}`);
  };

  // Direct create: immediately creates a new project and opens Timeline.
  const handleCreateDirect = async () => {
    if (createBusy) return;
    setCreateBusy(true);
    setProjectError(undefined);
    try {
      const created = await createProject({ name: t("discover.defaultProjectName") });
      await props.onRefresh();
      openProjectWorkspace(created.id, "timeline");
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
      openProjectWorkspace(result.id, "timeline");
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

  const sortLabel = sort === "recent"
    ? t("projects.list.lastOpened")
    : sort === "name"
      ? t("projects.sort.name")
      : t("projects.sort.all");

  const body = (
    <>
      <div className="home-scroll">
        <main className="projects-main" aria-label={t("home.projects.heading")}>
          {props.banner}

          <header className="projects-head">
            <label className="projects-search">
              <Search size={14} strokeWidth={1.7} aria-hidden="true" />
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
                  <X size={13} strokeWidth={1.8} aria-hidden="true" />
                </button>
              )}
            </label>

            <div className="projects-tools">
              <Menu.Root modal={false}>
                <Menu.Trigger className="projects-sort" aria-label={t("projects.sort.aria")}>
                  <span>{sortLabel}</span>
                  <ChevronDown size={13} strokeWidth={1.8} aria-hidden="true" />
                </Menu.Trigger>
                <Menu.Portal>
                  <Menu.Positioner className="dropdown-positioner" sideOffset={6} align="end">
                    <Menu.Popup className="dropdown-content dropdown-menu projects-sort-menu" aria-label={t("projects.sort.aria")}>
                      {([
                        ["all", t("projects.sort.all")],
                        ["recent", t("projects.list.lastOpened")],
                        ["name", t("projects.sort.name")],
                      ] as const).map(([id, label], index) => (
                        <Fragment key={id}>
                          {index > 0 && <Menu.Separator className="dropdown-separator" />}
                          <Menu.Item
                            className="dropdown-item"
                            data-selected={sort === id ? "true" : undefined}
                            onClick={() => setSort(id)}
                          >
                            <span>{label}</span>
                          </Menu.Item>
                        </Fragment>
                      ))}
                    </Menu.Popup>
                  </Menu.Positioner>
                </Menu.Portal>
              </Menu.Root>

              <div className="projects-view" role="group" aria-label={t("projects.view.aria")}>
                <button
                  type="button"
                  aria-pressed={view === "grid"}
                  onClick={() => setView("grid")}
                  aria-label={t("projects.view.grid")}
                  title={t("projects.view.grid")}
                >
                  <LayoutGrid size={15} strokeWidth={1.7} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-pressed={view === "list"}
                  onClick={() => setView("list")}
                  aria-label={t("projects.view.list")}
                  title={t("projects.view.list")}
                >
                  <List size={15} strokeWidth={1.7} aria-hidden="true" />
                </button>
              </div>

              {capabilities.localFilesystem && (
                <button
                  type="button"
                  className="projects-sort"
                  onClick={() => {
                    setFolderPath("");
                    setInitIfMissing(false);
                    setOpenPathError("");
                    setOpenPathModal(true);
                  }}
                >
                  <FolderOpen size={14} strokeWidth={1.7} aria-hidden="true" />
                  <span>{t("home.actions.openPath")}</span>
                </button>
              )}

              <button
                type="button"
                className="projects-new"
                disabled={createBusy}
                onClick={() => void handleCreateDirect()}
              >
                <Plus size={15} strokeWidth={2} aria-hidden="true" />
                <span>{t("home.actions.newProject")}</span>
              </button>
            </div>
          </header>

          {trimmedQuery.length > 0 && visibleProjects.length === 0 ? (
            <div className="projects-empty">
              <strong>{t("home.projects.emptySearch")}</strong>
            </div>
          ) : (
            <div className={`projects-grid${view === "list" ? " is-list" : ""}`}>
              {view === "list" && visibleProjects.length > 0 && (
                <div className="projects-list-head">
                  <span>{t("projects.list.preview")}</span>
                  <span>{t("projects.sort.name")}</span>
                  <span>{t("projects.list.lastOpened")}</span>
                </div>
              )}
              {trimmedQuery.length === 0 && (view === "grid" || visibleProjects.length === 0) && (
                <button
                  type="button"
                  className="project-new-card"
                  disabled={createBusy}
                  onClick={() => void handleCreateDirect()}
                >
                  <span className="project-new-icon">
                    <Plus size={20} strokeWidth={1.6} aria-hidden="true" />
                  </span>
                  <span>{t("home.actions.newProject")}</span>
                </button>
              )}
              {visibleProjects.map((project) => (
                <ProjectCard
                  key={project.id}
                  project={project}
                  locale={locale}
                  t={t}
                  onOpen={() => openProjectWorkspace(project.id, "timeline")}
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
            <p className="studio-modal-path" title={deleteTarget.root}>{deleteTarget.root}</p>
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
        variant="solid"
        themeSetting={props.app.settings.theme}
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
