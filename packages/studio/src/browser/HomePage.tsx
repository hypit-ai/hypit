import { MediaPlaceholder, type MediaTone } from "./shared/MediaPlaceholder.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight, Plus, X } from "lucide-react";
import {
  createProject,
  type ApplicationProjection,
  type ApplicationTheme,
  type WorkspaceMode,
} from "./api.js";
import { CurationPoster } from "./brand.js";
import type { CurationItem } from "./curation.js";
import { Topbar } from "./Topbar.js";
import type { StudioLocaleSetting } from "./locale.js";

type HomeSection = "launch-video" | "talking-head" | "podcast";

export type HomePageProps = {
  readonly app: ApplicationProjection;
  readonly locale: string;
  readonly localeSetting: StudioLocaleSetting;
  readonly browserLanguages: readonly string[];
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => void;
  readonly onSetTheme: (theme: ApplicationTheme) => void;
  readonly onSetLocale: (locale: StudioLocaleSetting) => void;
};

export function HomePage(props: HomePageProps) {
  const en = /^en(?:-|$)/i.test(props.locale);
  const tr = (zh: string, enText: string) => (en ? enText : zh);
  const { capabilities } = props.app;

  // No dialog: the button makes the project outright and opens it on the timeline.
  const createMode: WorkspaceMode = "timeline";
  const [createBusy, setCreateBusy] = useState(false);

  const videoRowRef = useRef<HTMLDivElement | null>(null);
  const [videoRowCanScroll, setVideoRowCanScroll] = useState(false);
  const [section, setSection] = useState<HomeSection>("launch-video");

  const homeSections: readonly {
    readonly id: HomeSection;
    readonly label: string;
    readonly videos: readonly {
      readonly id: string;
      readonly title: string;
      readonly poster?: CurationItem["poster"];
      readonly tone?: MediaTone;
    }[];
  }[] = [
    {
      id: "launch-video",
      label: "LAUNCH VIDEO",
      videos: [
        {
          id: "launch-01",
          title: tr("手绘笔记 Showreel", "Hand-drawn Notes Showreel"),
          tone: "sky",
        },
        {
          id: "launch-02",
          title: "Tryholo Launch",
          tone: "moss",
        },
        {
          id: "launch-03",
          title: "AUTO TOURNAMENT 2K17",
          tone: "ember",
        },
        {
          id: "launch-04",
          title: tr("分镜草稿 04", "Storyboard Draft 04"),
          tone: "sky",
        },
        {
          id: "launch-05",
          title: tr("分镜草稿 05", "Storyboard Draft 05"),
          tone: "slate",
        },
        {
          id: "launch-06",
          title: tr("分镜草稿 06", "Storyboard Draft 06"),
          tone: "mist",
        },
      ],
    },
    {
      id: "talking-head",
      label: "SOLO TALKING HEAD",
      videos: [
        { id: "talking-head-916", title: tr("出镜口播 / 9:16", "Talking-Head Cut / 9:16"), poster: "vertical-cut" },
      ],
    },
    {
      id: "podcast",
      label: "PODCAST",
      videos: [],
    },
  ];
  const activeSection = homeSections.find((item) => item.id === section) ?? homeSections[0]!;

  // Placeholder shelf — three sample pieces cycled across the empty slots.
  const originalSamples: readonly { readonly tone: MediaTone }[] = [
    { tone: "sky" },
    { tone: "plum" },
    { tone: "sand" },
  ];
  const originalPlaceholders = Array.from({ length: 8 }, (_, index) => ({
    id: `original-${index + 1}`,
    title: `Original ${String(index + 1).padStart(2, "0")}`,
    ...originalSamples[index % originalSamples.length]!,
  }));

  // Placeholder community shelf — the feed behind it does not exist yet.
  const communityPlaceholders: readonly {
    readonly id: string;
    readonly title: string;
    readonly meta: string;
    readonly tone: MediaTone;
  }[] = [
    { id: "community-1", title: "Paper Crane", meta: "miru.studio · 1:43 · 12.9K views", tone: "plum" },
    { id: "community-2", title: "Night Shift", meta: "arewehuman · 1:01 · 3.5K views", tone: "moss" },
    { id: "community-3", title: "Dust Riders", meta: "babrou · 6:07 · 21.7K views", tone: "ember" },
  ];
  const [communityActive, setCommunityActive] = useState(0);
  const communityFeatured = communityPlaceholders[communityActive] ?? communityPlaceholders[0]!;

  const syncVideoRow = useCallback(() => {
    const row = videoRowRef.current;
    if (!row) {
      setVideoRowCanScroll(false);
      return;
    }
    setVideoRowCanScroll(row.scrollWidth - row.clientWidth - row.scrollLeft > 4);
  }, []);

  useEffect(() => {
    const row = videoRowRef.current;
    syncVideoRow();
    if (!row) return;
    row.addEventListener("scroll", syncVideoRow, { passive: true });
    const observer = new ResizeObserver(syncVideoRow);
    observer.observe(row);
    if (row.firstElementChild) observer.observe(row.firstElementChild);
    return () => {
      row.removeEventListener("scroll", syncVideoRow);
      observer.disconnect();
    };
  }, [section, activeSection.videos.length, syncVideoRow]);

  const scrollVideoRow = () => {
    const row = videoRowRef.current;
    if (!row) return;
    row.scrollBy({ left: Math.round(row.clientWidth * 0.9), behavior: "smooth" });
  };

  const openProjectWorkspace = (projectId: string, mode: WorkspaceMode = "timeline") => {
    props.onNavigate(`/projects/${encodeURIComponent(projectId)}/${mode}`);
  };

  const handleCreateProject = async () => {
    if (createBusy) return;
    setCreateBusy(true);
    try {
      const created = await createProject({ name: tr("未命名项目", "Untitled project") });
      props.onRefresh();
      openProjectWorkspace(created.id, createMode);
    } catch {
      // Without a dialog there is nowhere to report this.
    } finally {
      setCreateBusy(false);
    }
  };

  return (
    <div className="home-shell">
      <Topbar
        surface="home"
        variant="solid"
        locale={props.locale}
        capabilities={capabilities}
        execution={props.app.execution}
        onNavigate={props.onNavigate}
        homeNav={(
          <nav className="home-nav" aria-label={tr("主导航", "Primary navigation")}>
            {homeSections.map((item) => (
              <button
                key={item.id}
                type="button"
                className="home-nav-item"
                aria-current={section === item.id ? "page" : undefined}
                onClick={() => setSection(item.id)}
              >
                {item.label}
              </button>
            ))}
          </nav>
        )}
      />

      <main className="home-main">

          <section className="home-section home-section--bleed" aria-label={activeSection.label}>
            {activeSection.videos.length > 0 ? (
              <div className="home-video-scroller">
                <div className="home-video-row" ref={videoRowRef}>
                  {activeSection.videos.map((video) => (
                    <article key={video.id} className="home-video-card">
                      <button type="button" className="home-video-poster" aria-label={video.title}>
                        {video.poster ? (
                          <CurationPoster poster={video.poster} />
                        ) : (
                          <MediaPlaceholder tone={video.tone} />
                        )}
                      </button>
                      <strong className="home-video-title">{video.title}</strong>
                    </article>
                  ))}
                </div>
                {videoRowCanScroll && (
                  <>
                    <span className="home-video-fade" aria-hidden="true" />
                    <button
                      type="button"
                      className="home-video-arrow"
                      aria-label={tr("查看更多", "See more")}
                      onClick={scrollVideoRow}
                    >
                      <ChevronRight size={15} strokeWidth={2} aria-hidden="true" />
                    </button>
                  </>
                )}
              </div>
            ) : (
              <div className="home-empty-projects">
                <p>{tr("这个形态还没有内容。", "Nothing here for this format yet.")}</p>
                <button
                  type="button"
                  className="studio-btn-primary"
                  onClick={() => void handleCreateProject()}
                  disabled={createBusy}
                >
                  <Plus size={14} />
                  <span>{tr("新建项目", "New project")}</span>
                </button>
              </div>
            )}
            {section === "launch-video" && (
              <div className="home-community">
                <div className="home-community-head">
                  <h3>Trending Launch Video</h3>
                </div>
                <div className="home-community-body">
                  <article className="home-community-feature">
                    <MediaPlaceholder key={communityFeatured.id} tone={communityFeatured.tone} />
                  </article>
                  <div className="home-community-side">
                    <div className="home-community-list">
                      {communityPlaceholders.map((item, index) => (
                        <button
                          key={item.id}
                          type="button"
                          className={
                            index === communityActive
                              ? "home-community-row is-active"
                              : "home-community-row"
                          }
                          aria-pressed={index === communityActive}
                          onClick={() => setCommunityActive(index)}
                        >
                          <MediaPlaceholder className="home-community-shot" tone={item.tone} />
                          <div className="home-community-text">
                            <strong>{item.title}</strong>
                            <span>{item.meta}</span>
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                  <article className="home-community-promo" aria-label="Promotion">
                    <p className="home-community-promo-title">
                      UNLIMITED
                      <br />
                      GENERATIONS
                    </p>
                    <p className="home-community-promo-sub">
                      WITH <mark>EXTRA CREDITS</mark>
                    </p>
                    <button type="button" className="home-community-promo-cta">
                      Get started
                    </button>
                  </article>
                </div>
              </div>
            )}

            {section === "launch-video" && (
              <div className="home-originals">
                <div className="home-originals-head">
                  <h3>Hypit Templates</h3>
                  <button type="button" className="home-originals-more">View all</button>
                </div>
                <div className="home-originals-grid">
                  {originalPlaceholders.map((item) => (
                    <article key={item.id} className="home-original-card">
                      <div className="home-original-thumb">
                        <MediaPlaceholder tone={item.tone} />
                      </div>
                      <div className="home-original-meta">
                        <span className="home-original-avatar" aria-hidden="true" />
                        <div className="home-original-text">
                          <strong className="home-original-title">{item.title}</strong>
                          <span className="home-original-sub">hypit.studio · draft</span>
                        </div>
                        <button type="button" className="home-original-recreate">Recreate</button>
                      </div>
                    </article>
                  ))}
                </div>
              </div>
            )}
          </section>
      </main>


    </div>
  );
}
