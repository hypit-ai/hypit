import { useRef, useState, type MouseEvent } from "react";
import { Menu } from "@base-ui/react/menu";
import { ArrowUpRight, FolderMinus, MoreHorizontal, Pencil, Pin, Trash2 } from "lucide-react";
import { shouldInterceptLinkClick, type RegisteredProject } from "../api.js";
import type { I18nContextValue, SupportedLocale } from "./i18n.js";
import { RenameInput } from "./RenameInput.js";

function formatRelativeTime(
  iso: string | undefined,
  locale: SupportedLocale,
  t: I18nContextValue["t"],
): string {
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

function EmptyCoverGlyph() {
  return (
    <svg className="project-card-placeholder-glyph" width="28" height="20" viewBox="0 0 28 20" fill="none" aria-hidden="true">
      <rect x="1" y="1" width="26" height="18" rx="3" stroke="currentColor" strokeWidth="1.25" />
      <path d="M11.5 7.2L17.2 10L11.5 12.8V7.2Z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
    </svg>
  );
}

export type ProjectCardProps = {
  readonly project: RegisteredProject;
  readonly locale: SupportedLocale;
  readonly t: I18nContextValue["t"];
  readonly onOpen: () => void;
  readonly onRename: (name: string) => Promise<void>;
  readonly onTogglePin: () => void;
  readonly onDelete: () => void;
  readonly onRemove: () => void;
};

/**
 * Clean 16:9 project card: unobstructed cover stage (`object-fit: contain`, matching NLE media bin cards),
 * crisp title + timestamp footer with subtle inline pin indicator, and a single overflow menu (`···`)
 * on the footer edge so cover imagery stays completely uncluttered.
 */
export function ProjectCard({
  project,
  locale,
  t,
  onOpen,
  onRename,
  onTogglePin,
  onDelete,
  onRemove,
}: ProjectCardProps) {
  const [failedCoverVersion, setFailedCoverVersion] = useState<string>();
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameBusy, setRenameBusy] = useState(false);
  const renameInput = useRef<HTMLInputElement>(null);
  const projectHref = `/projects/${encodeURIComponent(project.id)}/comments`;
  const pinLabel = project.pinned ? t("home.project.unpin") : t("home.project.pin");
  const canTrashManaged = project.managed && project.exists;
  const showCover = project.exists && project.coverVersion !== undefined && failedCoverVersion !== project.coverVersion;
  const coverSrc = showCover
    ? `/api/projects/${encodeURIComponent(project.id)}/cover?v=${encodeURIComponent(project.coverVersion!)}`
    : undefined;

  const commitRename = async (value: string) => {
    setRenaming(false);
    const name = value.trim();
    if (!name || name === project.name) return;
    setRenameBusy(true);
    try {
      await onRename(name);
    } finally {
      setRenameBusy(false);
    }
  };

  const handleLinkClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!project.exists) {
      event.preventDefault();
      return;
    }
    if (!shouldInterceptLinkClick(event)) return;
    event.preventDefault();
    onOpen();
  };

  const details = (
    <>
      <span className="project-card-title-row">
        {renaming ? (
          <RenameInput
            ref={renameInput}
            value={project.name}
            label={t("nav.renameProject")}
            onCommit={(name) => void commitRename(name)}
            onCancel={() => setRenaming(false)}
          />
        ) : (
          <span className="project-card-name">{project.name}</span>
        )}
        {project.pinned && (
          <Pin className="project-card-pin-mark" size={11} strokeWidth={2} aria-hidden="true" />
        )}
      </span>
      <span className={`project-card-meta${!project.exists ? " is-missing" : ""}`}>
        {!project.exists ? t("home.project.directoryMissing") : formatRelativeTime(project.lastOpenedAt, locale, t)}
      </span>
    </>
  );

  return (
    <article
      className="project-card"
      data-pinned={project.pinned || undefined}
      data-missing={!project.exists || undefined}
      data-menu-open={menuOpen || undefined}
    >
      <a
        href={project.exists ? projectHref : undefined}
        className="project-card-cover-link"
        aria-label={project.name}
        aria-disabled={!project.exists || undefined}
        onClick={handleLinkClick}
      >
        <span className="project-card-media">
          {coverSrc ? (
            <>
              <img
                key={`${project.coverVersion}:bg`}
                className="project-card-cover-backdrop"
                src={coverSrc}
                alt=""
                aria-hidden="true"
                loading="lazy"
                decoding="async"
              />
              <img
                key={project.coverVersion}
                className="project-card-cover"
                src={coverSrc}
                alt=""
                loading="lazy"
                decoding="async"
                onError={() => setFailedCoverVersion(project.coverVersion)}
              />
            </>
          ) : (
            <span className="project-card-placeholder" aria-hidden="true">
              <EmptyCoverGlyph />
            </span>
          )}
        </span>
      </a>

      <div className="project-card-foot">
        {renaming ? (
          <div className="project-card-info is-renaming">{details}</div>
        ) : (
          <a
            href={project.exists ? projectHref : undefined}
            className="project-card-info"
            aria-disabled={!project.exists || undefined}
            onClick={handleLinkClick}
          >
            {details}
          </a>
        )}

        <Menu.Root
          modal={false}
          open={menuOpen}
          onOpenChange={setMenuOpen}
        >
          <Menu.Trigger
            className="project-card-menu-btn"
            aria-label={project.name}
          >
            <MoreHorizontal size={15} strokeWidth={1.75} aria-hidden="true" />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Positioner className="dropdown-positioner" sideOffset={4} align="end">
              <Menu.Popup className="dropdown-content dropdown-menu project-card-menu" finalFocus={renameInput}>
                <Menu.Item className="dropdown-item" disabled={!project.exists} onClick={onOpen}>
                  <ArrowUpRight size={13} strokeWidth={1.75} aria-hidden="true" />
                  <span>{t("projects.card.open")}</span>
                </Menu.Item>
                <Menu.Item
                  className="dropdown-item"
                  disabled={!project.exists || renameBusy}
                  onClick={() => setRenaming(true)}
                >
                  <Pencil size={13} strokeWidth={1.75} aria-hidden="true" />
                  <span>{t("nav.renameProject")}</span>
                </Menu.Item>
                <Menu.Item className="dropdown-item" onClick={onTogglePin}>
                  <Pin size={13} strokeWidth={1.75} aria-hidden="true" />
                  <span>{pinLabel}</span>
                </Menu.Item>
                <Menu.Separator className="dropdown-separator" />
                {canTrashManaged ? (
                  <Menu.Item className="dropdown-item danger" onClick={onDelete}>
                    <Trash2 size={13} strokeWidth={1.75} aria-hidden="true" />
                    <span>{t("home.project.delete")}</span>
                  </Menu.Item>
                ) : (
                  <Menu.Item
                    className="dropdown-item danger"
                    title={t("home.project.removeTitle")}
                    onClick={onRemove}
                  >
                    <FolderMinus size={13} strokeWidth={1.75} aria-hidden="true" />
                    <span>{t("home.project.remove")}</span>
                  </Menu.Item>
                )}
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      </div>
    </article>
  );
}
