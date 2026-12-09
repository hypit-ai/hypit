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
import { curationItems } from "./curation.js";
import { useI18n, type I18nContextValue, type SupportedLocale } from "./shared/i18n.js";
import { Notice } from "./shared/Notice.js";
import { StudioDialog } from "./shared/StudioDialog.js";
import { resolveLibraryText } from "./nle/api.js";
import { Topbar } from "./Topbar.js";

export type HomePageProps = {
  readonly app: ApplicationProjection;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => void;
  readonly onSetTheme: (theme: ApplicationTheme) => void;
};

type DisplayCurationItem = {
  readonly id: string;
  readonly libraryTemplateId?: string;
  readonly source: "official" | "community";
  readonly title: string;
  readonly description: string;
  readonly spec: string;
  readonly aspectRatio: string;
  readonly imageUrl: string;
  readonly posterUrl?: string;
  readonly defaultMode: WorkspaceMode;
};

function projectMonogram(name: string): string {
  const clean = name.trim();
  if (clean.length === 0) return "H";
  const words = clean.split(/[\s_-]+/u).filter(Boolean);
  if (words.length >= 2) return `${words[0]![0] ?? ""}${words[1]![0] ?? ""}`.toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

function formatRelativeTime(iso: string | undefined, locale: SupportedLocale, t: I18nContextValue["t"]): string {
  if (!iso) return t("home.time.recentlyAdded");
  const diffMs = Date.now() - Date.parse(iso);
  if (!Number.isFinite(diffMs) || diffMs < 60_000) return t("home.time.justNow");
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) return t("home.time.minutesAgo", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("home.time.hoursAgo", { count: hours });
  const days = Math.floor(hours / 24);
  if (days < 30) return t("home.time.daysAgo", { count: days });
  return new Intl.DateTimeFormat(locale).format(new Date(iso));
}

function ProjectCard({
  project,
  locale,
  t,
  localFilesystem,
  onOpen,
  onTogglePin,
  onRemove,
}: {
  readonly project: RegisteredProject;
  readonly locale: SupportedLocale;
  readonly t: I18nContextValue["t"];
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

  const pinLabel = project.pinned ? t("home.project.unpin") : t("home.project.pin");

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
        {project.open && <span className="home-live-pill">{t("home.project.live")}</span>}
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
              ? t("home.project.directoryMissing")
              : `${formatRelativeTime(project.lastOpenedAt, locale, t)}${localFilesystem ? ` / ${project.root.split("/").slice(-2).join("/")}` : ""}`}
          </small>
        </a>
        <div className="home-project-actions">
          <button
            type="button"
            className={`studio-chrome-btn ${project.pinned ? "is-pinned" : "hover-only"}`}
            aria-label={pinLabel}
            title={pinLabel}
            onClick={onTogglePin}
          >
            <Pin size={13} strokeWidth={1.7} />
          </button>
          <button
            type="button"
            className="studio-chrome-btn hover-only"
            aria-label={t("home.project.remove")}
            title={t("home.project.removeTitle")}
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
  const { locale, t } = useI18n();
  const { capabilities, projects } = props.app;

  const [query, setQuery] = useState("");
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

  const [previewItemId, setPreviewItemId] = useState<string>();
  const [previewOpen, setPreviewOpen] = useState(false);
  const [libraryTemplates, setLibraryTemplates] = useState<readonly HomeLibraryTemplate[]>([]);
  const [cloneName, setCloneName] = useState("");
  const [cloneBusy, setCloneBusy] = useState(false);
  const [cloneError, setCloneError] = useState("");

  const [projectError, setProjectError] = useState<string>();

  useEffect(() => {
    let active = true;
    void fetchLibraryTemplates().then((templates) => {
      if (active) setLibraryTemplates(templates);
    });
    return () => { active = false; };
  }, []);

  const allCuration = useMemo<readonly DisplayCurationItem[]>(() => {
    const fallbackImage = curationItems[0]!.imageUrl;
    const officialTemplates: DisplayCurationItem[] = libraryTemplates.map((tpl) => {
      const resolvedTitle = resolveLibraryText(tpl.title, locale) || tpl.id;
      const resolvedDesc = resolveLibraryText(tpl.description, locale) || t("home.curation.officialTemplateFallbackDesc");
      return {
        id: `library-template:${tpl.id}`,
        libraryTemplateId: tpl.id,
        source: "official",
        title: resolvedTitle,
        description: resolvedDesc,
        spec: tpl.category ?? t("home.curation.templateSpecFallback"),
        aspectRatio: "16 / 9",
        imageUrl: tpl.posterUrl ?? fallbackImage,
        ...(tpl.posterUrl === undefined ? {} : { posterUrl: tpl.posterUrl }),
        defaultMode: "timeline",
      };
    });
    const curated: DisplayCurationItem[] = curationItems.map((item) => ({
      id: item.id,
      source: item.source,
      title: t(item.titleKey),
      description: t(item.descriptionKey),
      spec: item.spec,
      aspectRatio: item.aspectRatio,
      imageUrl: item.imageUrl,
      defaultMode: item.defaultMode,
    }));
    return [...officialTemplates, ...curated];
  }, [libraryTemplates, locale, t]);

  const previewItem = useMemo(
    () => (previewItemId ? allCuration.find((item) => item.id === previewItemId) : undefined),
    [allCuration, previewItemId],
  );

  const filteredProjects = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter((p) => p.name.toLowerCase().includes(q) || p.root.toLowerCase().includes(q));
  }, [projects, query]);

  const filteredCuration = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allCuration;
    return allCuration.filter((item) =>
      item.title.toLowerCase().includes(q)
      || item.description.toLowerCase().includes(q)
      || item.spec.toLowerCase().includes(q));
  }, [allCuration, query]);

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
    const name = cloneName.trim() || previewItem.title;
    setCloneBusy(true);
    setCloneError("");
    try {
      const targetMode = previewItem.defaultMode;
      const projectId = previewItem.libraryTemplateId !== undefined
        ? (await materializeTemplate({ templateId: previewItem.libraryTemplateId, name })).id
        : (await createProject({ name })).id;
      setPreviewOpen(false);
      props.onRefresh();
      openProjectWorkspace(projectId, targetMode);
    } catch (error) {
      setCloneError(error instanceof Error ? error.message : String(error));
    } finally {
      setCloneBusy(false);
    }
  };

  return (
    <div className="home-shell">
      <Topbar
        surface="home"
        variant="solid"
        themeSetting={props.app.settings.theme}
        capabilities={capabilities}
        account={props.app.account}
        onNavigate={props.onNavigate}
        onRefresh={props.onRefresh}
        onSetTheme={props.onSetTheme}
      />

      <div className="home-scroll">
        <main className="home-main">
        {/* Section 1: Projects */}
        <section className="home-section" aria-labelledby="home-projects-heading">
          <div className="home-section-head">
            <div className="home-section-title">
              <h2 id="home-projects-heading">{t("home.projects.heading")}</h2>
              <span className="home-section-count">{filteredProjects.length}</span>
            </div>
            <div className="home-toolbar">
              <label className="home-search">
                <Search size={14} strokeWidth={1.65} aria-hidden="true" />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t("home.search.placeholder")}
                />
              </label>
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
                  <span>{t("home.actions.openPath")}</span>
                </button>
              )}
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
                <span>{t("home.actions.newProject")}</span>
              </button>
            </div>
          </div>
          {filteredProjects.length === 0 ? (
            <div className="home-empty-projects">
              <p>{query ? t("home.projects.emptySearch") : t("home.projects.empty")}</p>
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
                  <span>{t("home.actions.newProject")}</span>
                </button>
              )}
            </div>
          ) : (
            <div className="home-projects-grid">
              {filteredProjects.map((project) => (
                <ProjectCard
                  key={project.id}
                  project={project}
                  locale={locale}
                  t={t}
                  localFilesystem={capabilities.localFilesystem}
                  onOpen={() => openProjectWorkspace(project.id, "timeline")}
                  onTogglePin={() => {
                    void patchProjectMeta(project.id, { pinned: !project.pinned })
                      .then(() => props.onRefresh())
                      .catch((error) => setProjectError(error instanceof Error ? error.message : String(error)));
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
        </section>

        {/* Section 2: Curation */}
        <section className="home-section" aria-labelledby="home-curation-heading">
          <div className="home-section-head">
            <h2 id="home-curation-heading">{t("home.curation.heading")}</h2>
          </div>

          <div className="home-curation-grid">
            {filteredCuration.map((item) => (
              <article key={item.id} className="home-curation-card">
                <button
                  type="button"
                  className="home-curation-poster"
                  style={{ aspectRatio: item.aspectRatio }}
                  onClick={() => {
                    setPreviewItemId(item.id);
                    setPreviewOpen(true);
                    setCloneName(item.title);
                    setCloneError("");
                  }}
                >
                  <img
                    className="home-curation-img"
                    src={item.imageUrl}
                    alt={item.title}
                    loading="lazy"
                    decoding="async"
                  />
                  <span className="home-curation-scrim" aria-hidden="true" />
                  <span className="home-curation-spec">{item.spec}</span>
                  <span className="home-curation-cta">{t("home.curation.useTemplate")}</span>
                </button>
                <div className="home-curation-caption">
                  <strong>{item.title}</strong>
                  <span>
                    {item.source === "official"
                      ? t("home.curation.source.official")
                      : t("home.curation.source.community")}
                  </span>
                </div>
              </article>
            ))}
          </div>
        </section>
        </main>
      </div>

      <Notice
        message={projectError}
        closeLabel={t("nav.dismissError")}
        onClose={() => setProjectError(undefined)}
      />

      <StudioDialog
        open={createOpen}
        title={t("home.createDialog.title")}
        className="studio-modal"
        onOpenChange={(open) => { if (!createBusy) setCreateOpen(open); }}
      >
        <header className="studio-modal-header">
          <h3>{t("home.createDialog.title")}</h3>
          <button
            type="button"
            className="studio-chrome-btn"
            onClick={() => setCreateOpen(false)}
            aria-label={t("common.close")}
          >
            <X size={15} />
          </button>
        </header>
        <form onSubmit={(e) => void handleCreateProject(e)}>
          <label className="studio-field">
            <span>{t("home.createDialog.nameLabel")}</span>
            <input
              autoFocus
              value={createName}
              disabled={createBusy}
              onChange={(e) => setCreateName(e.target.value)}
              placeholder={t("home.createDialog.namePlaceholder")}
            />
          </label>
          <div className="studio-field">
            <span>{t("home.createDialog.startIn")}</span>
            <div className="studio-segmented">
              <button type="button" aria-pressed={createMode === "timeline"} onClick={() => setCreateMode("timeline")}>
                {t("home.createDialog.modeTimelineDefault")}
              </button>
              <button type="button" aria-pressed={createMode === "canvas"} onClick={() => setCreateMode("canvas")}>
                {t("nav.mode.canvas")}
              </button>
            </div>
          </div>
          {createError && <p className="studio-field-error">{createError}</p>}
          <footer className="studio-modal-footer">
            <button type="button" className="studio-btn-secondary" disabled={createBusy} onClick={() => setCreateOpen(false)}>
              {t("common.cancel")}
            </button>
            <button type="submit" className="studio-btn-primary" disabled={createBusy || createName.trim().length === 0}>
              {t("home.createDialog.submit")}
            </button>
          </footer>
        </form>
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

      {previewItem && (
        <StudioDialog
          open={previewOpen}
          title={previewItem.title}
          className="studio-modal studio-modal--wide"
          onOpenChange={(open) => { if (!cloneBusy) setPreviewOpen(open); }}
        >
          <header className="studio-modal-header">
            <h3>{previewItem.title}</h3>
            <button
              type="button"
              className="studio-chrome-btn"
              onClick={() => setPreviewOpen(false)}
              aria-label={t("common.close")}
            >
              <X size={15} />
            </button>
          </header>
          <div className="home-preview-stage">
            <img
              className="home-preview-img"
              src={previewItem.imageUrl}
              alt={previewItem.title}
            />
          </div>
          <p className="home-preview-desc">{previewItem.description}</p>
          <form onSubmit={(e) => void handleCloneCuration(e)}>
            <label className="studio-field">
              <span>{t("home.cloneDialog.nameLabel")}</span>
              <input
                value={cloneName}
                disabled={cloneBusy}
                onChange={(e) => setCloneName(e.target.value)}
              />
            </label>
            {cloneError && <p className="studio-field-error">{cloneError}</p>}
            <footer className="studio-modal-footer">
              <button type="button" className="studio-btn-secondary" disabled={cloneBusy} onClick={() => setPreviewOpen(false)}>
                {t("common.cancel")}
              </button>
              <button type="submit" className="studio-btn-primary" disabled={cloneBusy}>
                {t("home.cloneDialog.submit")}
              </button>
            </footer>
          </form>
        </StudioDialog>
      )}
    </div>
  );
}
