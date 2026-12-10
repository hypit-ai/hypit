import { ProjectCard, type ProjectCardData } from "./shared/ProjectCard.js";
import { MediaPlaceholder, type MediaTone } from "./shared/MediaPlaceholder.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight, ChevronsLeft, ChevronsRight, Plus, X } from "lucide-react";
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

/** The formats the logo page lists; also spelled in the URL so the logo can always return to the landing view. */
export const HYPIT_FORMATS = [
  "launch-video",
  "talking-head",
  "podcast",
  "e-commerce",
  "street-interview",
  "3d-character-skits",
] as const;
export type HypitFormat = (typeof HYPIT_FORMATS)[number];

export type HypitHomeProps = {
  readonly app: ApplicationProjection;
  readonly locale: string;
  readonly localeSetting: StudioLocaleSetting;
  readonly browserLanguages: readonly string[];
  /** The format the URL asks for; left out on the landing view. */
  readonly format?: HypitFormat;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => void;
  readonly onSetTheme: (theme: ApplicationTheme) => void;
  readonly onSetLocale: (locale: StudioLocaleSetting) => void;
};

export function HypitHome(props: HypitHomeProps) {
  const en = /^en(?:-|$)/i.test(props.locale);
  const tr = (zh: string, enText: string) => (en ? enText : zh);
  const { capabilities } = props.app;

  // No dialog: the tile makes the project outright and opens it on the timeline.
  const createMode: WorkspaceMode = "timeline";
  const [createBusy, setCreateBusy] = useState(false);

  const videoRowRef = useRef<HTMLDivElement | null>(null);
  const [videoRowCanScroll, setVideoRowCanScroll] = useState(false);
  const projectRowRef = useRef<HTMLDivElement | null>(null);
  const [projectRowCanScroll, setProjectRowCanScroll] = useState(false);

  // The nav scrolls sideways when the topbar runs out of room; the arrows page through it instead of
  // folding labels into a menu, so every format stays one click away.
  const navScrollRef = useRef<HTMLDivElement | null>(null);
  const [navScroll, setNavScroll] = useState({ left: false, right: false });
  // This page is the logo's landing page, not one of the format tabs: nothing is selected until a tab is clicked.
  const section = props.format ?? "launch-video";

  const homeSections: readonly {
    readonly id: HypitFormat;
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
      label: "Launch Video",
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
      ],
    },
    {
      id: "talking-head",
      label: "Solo Talking Head",
      videos: [
        { id: "talking-head-916", title: tr("出镜口播 / 9:16", "Talking-Head Cut / 9:16"), poster: "vertical-cut" },
      ],
    },
    {
      id: "podcast",
      label: "Podcast",
      videos: [],
    },
    {
      id: "e-commerce",
      label: "E-commerce",
      videos: [],
    },
    {
      id: "street-interview",
      label: "Street Interview",
      videos: [],
    },
    {
      id: "3d-character-skits",
      label: "3D Character Skits",
      videos: [],
    },
  ];
  const activeSection = homeSections.find((item) => item.id === section) ?? homeSections[0]!;

  // Placeholder shelf — three tones cycled across the empty slots.
  const originalSamples: readonly { readonly tone: MediaTone }[] = [
    { tone: "sky" },
    { tone: "plum" },
    { tone: "sand" },
  ];
  // Every third slot stands vertical, so the masonry shelf never settles into rows.
  const originalPlaceholders = Array.from({ length: 8 }, (_, index) => ({
    id: `original-${index + 1}`,
    title: `Original ${String(index + 1).padStart(2, "0")}`,
    // Alternating tall and wide slots keep the masonry columns level as they fill.
    portrait: index % 4 === 0 || index % 4 === 3,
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

  // Placeholder trending shelf: portrait cuts that play on hover until the feed is wired up.
  const trendingVerticals: readonly {
    readonly id: string;
    readonly title: string;
    readonly channel: string;
    readonly tone: MediaTone;
  }[] = [
    { id: "vertical-1", title: "Power Slap Showdown", channel: "Genjutsu", tone: "ember" },
    { id: "vertical-2", title: "Three Projects, Better P...", channel: "Higgsfield Shorts", tone: "moss" },
    { id: "vertical-3", title: "The Red Riders", channel: "Isekai", tone: "rose" },
    { id: "vertical-4", title: "GILT", channel: "Community project", tone: "plum" },
    { id: "vertical-5", title: "Chic Outfit Reveal", channel: "Genjutsu", tone: "sand" },
    { id: "vertical-6", title: "Pixel Night", channel: "Content Factory", tone: "slate" },
    { id: "vertical-7", title: "Executive Commute Cru...", channel: "Genjutsu", tone: "sky" },
  ];

  // Placeholder projects for the home's first row; names, times and prompts are examples until the list is wired up.
  const placeholderProjects: readonly ProjectCardData[] = [
    { id: "project-1", name: "agent (copy)", age: tr("2 小时前", "2 hours ago"), tone: "sky" },
    { id: "project-2", name: tr("未命名", "Untitled"), age: tr("3 天前", "3 days ago"), tone: "slate" },
    { id: "project-3", name: tr("莫奈风格实验", "Monet-Style Experiments"), age: tr("9 个月前", "9 months ago"), tone: "mist" },
    { id: "project-4", name: tr("产品发布切片", "Launch Cut"), age: tr("2 个月前", "2 months ago"), tone: "rose" },
    { id: "project-5", name: tr("播客预告", "Podcast Trailer"), age: tr("5 个月前", "5 months ago"), tone: "moss" },
    { id: "project-6", name: tr("街头采访 01", "Street Interview 01"), age: tr("11 个月前", "11 months ago"), tone: "sand" },
  ];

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

  const syncProjectRow = useCallback(() => {
    const row = projectRowRef.current;
    if (!row) {
      setProjectRowCanScroll(false);
      return;
    }
    // Same rule as the video row: the hint only shows while the list still runs past the right edge.
    setProjectRowCanScroll(row.scrollWidth - row.clientWidth - row.scrollLeft > 4);
  }, []);

  useEffect(() => {
    const row = projectRowRef.current;
    syncProjectRow();
    if (!row) return;
    row.addEventListener("scroll", syncProjectRow, { passive: true });
    const observer = new ResizeObserver(syncProjectRow);
    observer.observe(row);
    if (row.firstElementChild) observer.observe(row.firstElementChild);
    return () => {
      row.removeEventListener("scroll", syncProjectRow);
      observer.disconnect();
    };
  }, [props.format, syncProjectRow]);

  const scrollProjectRow = () => {
    const row = projectRowRef.current;
    if (!row) return;
    row.scrollBy({ left: Math.round(row.clientWidth * 0.9), behavior: "smooth" });
  };

  const syncNavScroll = useCallback(() => {
    const row = navScrollRef.current;
    if (!row) return;
    const left = row.scrollLeft > 4;
    const right = row.scrollLeft + row.clientWidth < row.scrollWidth - 4;
    // Keep the same object when nothing moved so the scroll listener cannot spin renders.
    setNavScroll((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  useEffect(() => {
    const row = navScrollRef.current;
    if (!row) return;
    syncNavScroll();
    row.addEventListener("scroll", syncNavScroll, { passive: true });
    const observer = new ResizeObserver(syncNavScroll);
    observer.observe(row);
    void document.fonts?.ready.then(() => syncNavScroll());
    return () => {
      row.removeEventListener("scroll", syncNavScroll);
      observer.disconnect();
    };
  }, [syncNavScroll]);

  const scrollNav = (direction: -1 | 1) => {
    const row = navScrollRef.current;
    if (!row) return;
    row.scrollBy({ left: direction * Math.round(row.clientWidth * 0.8), behavior: "smooth" });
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
          <div className={`home-nav${navScroll.left ? " is-left" : ""}${navScroll.right ? " is-right" : ""}`}>
            {navScroll.left && (
              <button
                type="button"
                className="home-nav-arrow home-nav-arrow--left"
                aria-label={tr("向左翻", "Scroll left")}
                title={tr("向左翻", "Scroll left")}
                onClick={() => scrollNav(-1)}
              >
                <ChevronsLeft size={13} strokeWidth={2} aria-hidden="true" />
              </button>
            )}
            <nav className="home-nav-scroll" ref={navScrollRef} aria-label={tr("主导航", "Primary navigation")}>
              {homeSections.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="home-nav-item"
                  aria-current={props.format === item.id ? "page" : undefined}
                  onClick={() => props.onNavigate(`/new-tab?page=hypit&format=${item.id}`)}
                >
                  {item.label}
                </button>
              ))}
            </nav>
            {navScroll.right && (
              <button
                type="button"
                className="home-nav-arrow home-nav-arrow--right"
                aria-label={tr("向右翻", "Scroll right")}
                title={tr("向右翻", "Scroll right")}
                onClick={() => scrollNav(1)}
              >
                <ChevronsRight size={13} strokeWidth={2} aria-hidden="true" />
              </button>
            )}
          </div>
        )}
      />

      <main className="home-main">

        {/* The landing page's first row: start a project, then the ones already made. It belongs to the logo page only,
            so it steps aside once a format tab is chosen. Placeholder projects until the list is wired up. */}
        {!props.format && <section className="home-section home-section--bleed home-projects" aria-label={tr("项目", "Projects")}>
          <div className="home-projects-head">
            <h3>{tr("项目", "Projects")}</h3>
            <button type="button" className="home-projects-more" onClick={() => props.onNavigate("/new-tab?page=projects")}>
              <span>{tr("查看全部项目", "View all projects")}</span>
              {/* A long-shaft arrow: the shelf reads as "there is more this way", not a menu caret. */}
              <svg className="home-projects-more-arrow" width="20" height="11" viewBox="0 0 20 11" fill="none" aria-hidden="true">
                <path d="M1.5 5.5h16.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
                <path d="M14.6 1.8 18.2 5.5 14.6 9.2" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          </div>
          <div className={`home-project-scroller${projectRowCanScroll ? " is-right" : ""}`}>
            <div className="home-project-row" ref={projectRowRef}>
              <button
                type="button"
                className="project-new-card"
                onClick={() => void handleCreateProject()}
                disabled={createBusy}
              >
                <span className="project-new-icon">
                  <Plus size={20} strokeWidth={1.5} aria-hidden="true" />
                </span>
                <span>{tr("新建项目", "New Project")}</span>
              </button>
              {placeholderProjects.map((project) => (
                <article key={project.id} className="home-project-tile">
                  <ProjectCard project={project} />
                </article>
              ))}
            </div>
            {projectRowCanScroll && (
              <button
                type="button"
                className="home-project-arrow"
                aria-label={tr("查看更多项目", "See more projects")}
                onClick={scrollProjectRow}
              >
                <ChevronRight size={15} strokeWidth={2} aria-hidden="true" />
              </button>
            )}
          </div>
        </section>}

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
                {/* The Trending heading and its portrait shelf ride with the landing page; the curated
                    shelf underneath belongs to the Launch Video tab too. */}
                {!props.format && (
                  <>
                    <div className="home-community-head">
                      <h3>Trending</h3>
                    </div>
                    <div className="home-verticals">
                      <div className="home-vertical-scroller">
                        <div className="home-vertical-row">
                          {trendingVerticals.map((item) => (
                            <article key={item.id} className="home-vertical-card">
                              <button type="button" className="home-vertical-thumb" aria-label={item.title}>
                                <MediaPlaceholder tone={item.tone} />
                              </button>
                              <strong className="home-vertical-title">{item.title}</strong>
                              <span className="home-vertical-channel">{item.channel}</span>
                            </article>
                          ))}
                        </div>
                      </div>
                    </div>
                  </>
                )}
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
                      <div className={`home-original-thumb${item.portrait ? " is-portrait" : ""}`}>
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
