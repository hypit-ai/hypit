import { ArrowUpRight } from "lucide-react";
import { MediaPlaceholder, type MediaTone } from "./MediaPlaceholder.js";

/** One project entry, whichever shelf renders it: the landing row or the projects index. */
export type ProjectCardData = {
  readonly id: string;
  readonly name: string;
  /** "2 hours ago" / "2 小时前" — already localised by the caller. */
  readonly age: string;
  readonly video?: string;
  readonly still?: string;
  /** Stand-in tone shown while the project has no clip to play. */
  readonly tone?: MediaTone | undefined;
  /** Folder-style entries carry how many projects they hold, shown after the timestamp. */
  readonly count?: string;
};

/**
 * The project card shared by the landing shelf and the projects index: a grey frame around the
 * project's video, the name and timestamp on the frame, and the open arrow on a grey disc so it
 * stays legible over a white frame. Hovering plays the video; leaving pauses it.
 */
export function ProjectCard(props: {
  readonly project: ProjectCardData;
  readonly onOpen?: () => void;
}) {
  const { project } = props;
  return (
    <button
      type="button"
      className="project-card"
      aria-label={project.name}
      {...(props.onOpen ? { onClick: props.onOpen } : {})}
      onPointerEnter={(event) => { void event.currentTarget.querySelector("video")?.play().catch(() => {}); }}
      onPointerLeave={(event) => event.currentTarget.querySelector("video")?.pause()}
    >
      <span className="project-card-media">
        {project.video ? (
          <video
            className="project-card-video"
            src={project.video}
            {...(project.still ? { poster: project.still } : {})}
            muted
            loop
            playsInline
            preload="none"
            aria-hidden="true"
          />
        ) : (
          <MediaPlaceholder tone={project.tone} />
        )}
      </span>
      <span className="project-card-foot">
        <span className="project-card-name">{project.name}</span>
        <span className="project-card-meta">
          <span>{project.age}</span>
          {project.count ? <span>{project.count}</span> : null}
        </span>
      </span>
      <ArrowUpRight className="project-card-open" size={16} strokeWidth={1.8} aria-hidden="true" />
    </button>
  );
}
