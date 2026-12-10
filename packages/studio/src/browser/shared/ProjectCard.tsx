import { useState, type MouseEvent } from "react";
import { ArrowUpRight, Pin, Trash2 } from "lucide-react";
import { shouldInterceptLinkClick, type RegisteredProject } from "../api.js";
import type { I18nContextValue, SupportedLocale } from "./i18n.js";
import { MediaPlaceholder, toneForId } from "./MediaPlaceholder.js";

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

export type ProjectCardProps = {
  readonly project: RegisteredProject;
  readonly locale: SupportedLocale;
  readonly t: I18nContextValue["t"];
  readonly onOpen: () => void;
  readonly onTogglePin: () => void;
  readonly onRemove: () => void;
};

/**
 * Tinted project frame card: 3:2 card shell holding the cover frame (or deterministic tone placeholder),
 * mono title + edited timestamp along the frame foot, floating glass open-arrow disc, and hover pin/remove controls.
 */
export function ProjectCard({
  project,
  locale,
  t,
  onOpen,
  onTogglePin,
  onRemove,
}: ProjectCardProps) {
  const [coverFailed, setCoverFailed] = useState(false);
  const projectHref = `/projects/${encodeURIComponent(project.id)}/timeline`;
  const tone = toneForId(project.id);
  const pinLabel = project.pinned ? t("home.project.unpin") : t("home.project.pin");

  const handleLinkClick = (event: MouseEvent<HTMLAnchorElement>) => {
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
      className="project-card"
      data-pinned={project.pinned || undefined}
      data-missing={!project.exists || undefined}
    >
      <a
        href={project.exists ? projectHref : undefined}
        className="project-card-link"
        aria-label={project.name}
        aria-disabled={!project.exists || undefined}
        onClick={handleLinkClick}
      >
        <span className="project-card-media">
          {project.exists && !coverFailed ? (
            <img
              className="project-card-cover"
              src={`/api/projects/${encodeURIComponent(project.id)}/cover`}
              alt=""
              loading="lazy"
              onError={() => setCoverFailed(true)}
            />
          ) : (
            <MediaPlaceholder tone={tone} />
          )}
        </span>

        <span className="project-card-foot">
          <span className="project-card-name">{project.name}</span>
          <span className="project-card-meta">
            <span>
              {!project.exists
                ? t("home.project.directoryMissing")
                : formatRelativeTime(project.lastOpenedAt, locale, t)}
            </span>
          </span>
        </span>

        {project.exists && (
          <ArrowUpRight className="project-card-open" size={16} strokeWidth={1.8} aria-hidden="true" />
        )}
      </a>

      <div className="project-card-actions">
        <button
          type="button"
          className={`project-card-action${project.pinned ? " is-pinned" : ""}`}
          aria-label={pinLabel}
          title={pinLabel}
          onClick={(event) => {
            event.stopPropagation();
            onTogglePin();
          }}
        >
          <Pin size={13} strokeWidth={1.75} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="project-card-action"
          aria-label={t("home.project.remove")}
          title={t("home.project.removeTitle")}
          onClick={(event) => {
            event.stopPropagation();
            onRemove();
          }}
        >
          <Trash2 size={13} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>
    </article>
  );
}
