import { DitherVideo } from "./shared/DitherVideo.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight, Plus } from "lucide-react";
import launchShowreel from "./assets/launch/showreel-handwritten.mp4";
import launchShowreelStill from "./assets/launch/showreel-handwritten.jpg";
import launchTryholo from "./assets/launch/tryholo-launch.mp4";
import launchTryholoStill from "./assets/launch/tryholo-launch.jpg";
import launchAutoTournament from "./assets/launch/auto-tournament.mp4";
import launchAutoTournamentStill from "./assets/launch/auto-tournament.jpg";
import originalApple from "./assets/originals/apple-360.mp4";
import originalAppleStill from "./assets/originals/apple-360-still.jpg";
import originalBrand from "./assets/originals/brand-concept.mp4";
import originalBrandStill from "./assets/originals/brand-concept-still.jpg";
import originalNotion from "./assets/originals/notion-saas.mp4";
import originalNotionStill from "./assets/originals/notion-saas-still.jpg";
import communityRowGrok from "./assets/community/grok-bot.mp4";
import communityRowSaas from "./assets/community/saas-product.mp4";
import communityRowShowreel from "./assets/community/showreel-3d.mp4";
import communityStillShowreel from "./assets/community/showreel-3d-still.jpg";
import communityStillSaas from "./assets/community/saas-product-still.jpg";
import communityStillGrok from "./assets/community/grok-bot-still.jpg";
import talkPlatformHack from "./assets/talking-head/platform-hack.mp4";
import talkPlatformHackStill from "./assets/talking-head/platform-hack.jpg";
import talkHotTakeBoys from "./assets/talking-head/hot-take-boys.mp4";
import talkHotTakeBoysStill from "./assets/talking-head/hot-take-boys.jpg";
import talkHotTakeNpvic from "./assets/talking-head/hot-take-npvic.mp4";
import talkHotTakeNpvicStill from "./assets/talking-head/hot-take-npvic.jpg";
import talkExplainer from "./assets/talking-head/explainer-101.mp4";
import talkExplainerStill from "./assets/talking-head/explainer-101.jpg";
import {
  createProject,
  type ApplicationProjection,
  type ApplicationTheme,
  type WorkspaceMode,
} from "./api.js";
import { CurationPoster } from "./brand.js";
import { curationItems, type CurationItem } from "./curation.js";
import { STUDIO_SHOWCASE_HREF, Topbar } from "./Topbar.js";
import { useI18n } from "./shared/i18n.js";
import "./hypit-home.css";

type TemplatePreview = Pick<CurationItem, "id" | "title" | "titleEn"> & (
  | { readonly poster: CurationItem["poster"] }
  | { readonly still: string }
);

const templateItems: readonly TemplatePreview[] = [
  ...curationItems.filter((item) => item.category === "template"),
  { id: "hand-drawn-notes", title: "手绘笔记", titleEn: "Hand-drawn Notes", still: launchShowreelStill },
  { id: "tryholo-launch", title: "Tryholo Launch", titleEn: "Tryholo Launch", still: launchTryholoStill },
  { id: "auto-tournament", title: "Auto Tournament", titleEn: "Auto Tournament", still: launchAutoTournamentStill },
  { id: "apple-360", title: "Apple 360", titleEn: "Apple 360", still: originalAppleStill },
  { id: "brand-concept", title: "品牌概念", titleEn: "Brand Concept", still: originalBrandStill },
  { id: "notion-saas", title: "Notion SaaS", titleEn: "Notion SaaS", still: originalNotionStill },
];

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
  /** The format the URL asks for; left out on the landing view. */
  readonly format?: HypitFormat;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => Promise<void>;
  readonly onSetTheme: (theme: ApplicationTheme) => void;
};

type VerticalItem = {
  readonly id: string;
  readonly title: string;
  readonly channel: string;
  readonly still: string;
  readonly video: string;
};

/** A shelf heading's right-hand way out to the page that holds the whole list. */
function SectionMore(props: { readonly label: string; readonly onClick: () => void }) {
  return (
    <button type="button" className="home-section-more" onClick={props.onClick}>
      <span>{props.label}</span>
      {/* A long-shaft arrow: the link reads as "there is more this way", not a menu caret. */}
      <svg className="home-section-more-arrow" width="20" height="11" viewBox="0 0 20 11" fill="none" aria-hidden="true">
        <path d="M1.5 5.5h16.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
        <path d="M14.6 1.8 18.2 5.5 14.6 9.2" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  );
}

/** One portrait tile: the still gives way to its cut on hover, and a bottom scrim brings in Recreate. */
function VerticalCard(props: { readonly item: VerticalItem; readonly recreate: string }) {
  const { item } = props;
  return (
    <article className="home-vertical-card">
      <div className="home-vertical-stage">
        <button type="button" className="home-vertical-thumb" aria-label={item.title}>
          {/* The cut runs on its own like the launch row; its first frame doubles as the poster. */}
          <video
            className="home-vertical-video"
            src={item.video}
            poster={item.still}
            muted
            loop
            playsInline
            autoPlay
            aria-hidden="true"
          />
        </button>
        <span className="home-vertical-scrim" aria-hidden="true" />
        <button type="button" className="home-vertical-recreate">{props.recreate}</button>
      </div>
      <strong className="home-vertical-title">{item.title}</strong>
      <span className="home-vertical-channel">{item.channel}</span>
    </article>
  );
}

/** One portrait shelf: its heading, the way out to that format, then the row of cuts. */
function PortraitShelf(props: {
  readonly label: string;
  readonly format: HypitFormat;
  readonly items: readonly VerticalItem[];
  readonly recreate: string;
  readonly moreLabel: string;
  readonly onNavigate: (route: string) => void;
}) {
  return (
    <section className="home-section home-section--bleed" aria-label={props.label}>
      <div className="home-video-head">
        <h3>{props.label}</h3>
        <SectionMore
          label={props.moreLabel}
          onClick={() => props.onNavigate(`${STUDIO_SHOWCASE_HREF}&format=${props.format}`)}
        />
      </div>
      <div className="home-verticals">
        <div className="home-vertical-scroller">
          <div className="home-vertical-row">
            {props.items.map((item) => (
              <VerticalCard key={item.id} item={item} recreate={props.recreate} />
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

export function HypitHome(props: HypitHomeProps) {
  const { locale } = useI18n();
  const tr = (zh: string, en: string) => (locale === "zh-CN" ? zh : en);
  const { capabilities } = props.app;

  // No dialog: the tile makes the project outright and opens it on the timeline.
  const createMode: WorkspaceMode = "timeline";
  const [createBusy, setCreateBusy] = useState(false);

  const videoRowRef = useRef<HTMLDivElement | null>(null);
  const [videoRowCanScroll, setVideoRowCanScroll] = useState(false);
  const trendingRowRef = useRef<HTMLDivElement | null>(null);
  const [trendingRowCanScroll, setTrendingRowCanScroll] = useState(false);

  // This page is the logo's landing page, not one of the format tabs: nothing is selected until a tab is clicked.
  const section = props.format ?? "launch-video";

  const homeSections: readonly {
    readonly id: HypitFormat;
    readonly label: string;
    readonly videos: readonly {
      readonly id: string;
      readonly title: string;
      readonly poster?: CurationItem["poster"];
      readonly file?: string;
      readonly still?: string;
    }[];
  }[] = [
    {
      id: "launch-video",
      label: "Launch Video",
      videos: [
        {
          id: "launch-01",
          title: tr("手绘笔记 Showreel", "Hand-drawn Notes Showreel"),
          file: launchShowreel,
          still: launchShowreelStill,
        },
        {
          id: "launch-02",
          title: "Tryholo Launch",
          file: launchTryholo,
          still: launchTryholoStill,
        },
        {
          id: "launch-03",
          title: "AUTO TOURNAMENT 2K17",
          file: launchAutoTournament,
          still: launchAutoTournamentStill,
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

  // Placeholder community shelf — the feed behind it does not exist yet. It rides with the
  // Launch Video tab; the landing page shows only the heading and the portrait shelf.
  const communityPlaceholders = [
    { id: "community-1", title: "Paper Crane", meta: "miru.studio · 1:43 · 12.9K views", still: communityStillShowreel, file: communityRowShowreel },
    { id: "community-2", title: "Night Shift", meta: "arewehuman · 1:01 · 3.5K views", still: communityStillSaas, file: communityRowSaas },
    { id: "community-3", title: "Dust Riders", meta: "babrou · 6:07 · 21.7K views", still: communityStillGrok, file: communityRowGrok },
  ];
  const [communityActive, setCommunityActive] = useState(0);
  const communityFeatured = communityPlaceholders[communityActive] ?? communityPlaceholders[0]!;

  // Placeholder trending shelf: portrait cuts that play on hover until the feed is wired up.
  const trendingVerticals: readonly VerticalItem[] = [
    { id: "vertical-hack", title: "平台 Hack 口播", channel: "Hypit Studio", still: talkPlatformHackStill, video: talkPlatformHack },
    { id: "vertical-boys", title: "热点解读 05 · boys", channel: "Hypit Studio", still: talkHotTakeBoysStill, video: talkHotTakeBoys },
    { id: "vertical-npvic", title: "热点解读 04 · NPVIC", channel: "Hypit Studio", still: talkHotTakeNpvicStill, video: talkHotTakeNpvic },
    { id: "vertical-explainer", title: "科普概念讲解 01", channel: "Hypit Studio", still: talkExplainerStill, video: talkExplainer },
    { id: "vertical-1", title: "Power Slap Showdown", channel: "Genjutsu", still: communityStillGrok, video: communityRowGrok },
    { id: "vertical-2", title: "Three Projects, Better P...", channel: "Higgsfield Shorts", still: communityStillSaas, video: communityRowSaas },
    { id: "vertical-3", title: "The Red Riders", channel: "Isekai", still: launchAutoTournamentStill, video: launchAutoTournament },
    { id: "vertical-4", title: "GILT", channel: "Community project", still: communityStillShowreel, video: communityRowShowreel },
    { id: "vertical-5", title: "Chic Outfit Reveal", channel: "Genjutsu", still: originalBrandStill, video: originalBrand },
    { id: "vertical-6", title: "Pixel Night", channel: "Content Factory", still: launchTryholoStill, video: launchTryholo },
    { id: "vertical-7", title: "Executive Commute Cru...", channel: "Genjutsu", still: originalAppleStill, video: originalApple },
  ];

  // Placeholder podcast shelf: every card uses the shelf's portrait frame, so an episode shot
  // landscape is cropped to it rather than leaving a short card in the row.
  const podcastShelf: readonly VerticalItem[] = [
    { id: "podcast-1", title: "Founders on Camera", channel: "Hypit Studio", still: originalNotionStill, video: originalNotion },
    { id: "podcast-2", title: "Two Chairs", channel: "Night Shift", still: communityStillSaas, video: communityRowSaas },
    { id: "podcast-3", title: "The Long Take", channel: "Isekai", still: launchAutoTournamentStill, video: launchAutoTournament },
    { id: "podcast-4", title: "Studio Notes", channel: "Genjutsu", still: communityStillGrok, video: communityRowGrok },
    { id: "podcast-5", title: "After Hours", channel: "babrou", still: originalAppleStill, video: originalApple },
    { id: "podcast-6", title: "Open Mic", channel: "Content Factory", still: launchShowreelStill, video: launchShowreel },
  ];

  // One placeholder shelf per remaining format, so the landing page mirrors the nav order.
  const commerceShelf: readonly VerticalItem[] = [
    { id: "commerce-1", title: "Checkout Flow", channel: "Hypit Studio", still: communityStillSaas, video: communityRowSaas },
    { id: "commerce-2", title: "Bundle Reveal", channel: "Night Shift", still: originalBrandStill, video: originalBrand },
    { id: "commerce-3", title: "Cart Recovery", channel: "Content Factory", still: communityStillShowreel, video: communityRowShowreel },
    { id: "commerce-4", title: "Spring Drop", channel: "Genjutsu", still: launchTryholoStill, video: launchTryholo },
    { id: "commerce-5", title: "Unboxing Loop", channel: "babrou", still: originalAppleStill, video: originalApple },
    { id: "commerce-6", title: "Storefront Tour", channel: "Isekai", still: originalNotionStill, video: originalNotion },
  ];

  const streetShelf: readonly VerticalItem[] = [
    { id: "street-1", title: "街角提问 01", channel: "Hypit Studio", still: communityStillGrok, video: communityRowGrok },
    { id: "street-2", title: "地铁口 02", channel: "Night Shift", still: communityStillShowreel, video: communityRowShowreel },
    { id: "street-3", title: "夜市摊 03", channel: "Isekai", still: originalBrandStill, video: originalBrand },
    { id: "street-4", title: "雨天街访 04", channel: "babrou", still: originalAppleStill, video: originalApple },
    { id: "street-5", title: "通勤路上 05", channel: "Genjutsu", still: launchAutoTournamentStill, video: launchAutoTournament },
    { id: "street-6", title: "周末市集 06", channel: "Content Factory", still: originalNotionStill, video: originalNotion },
  ];

  const skitShelf: readonly VerticalItem[] = [
    { id: "skit-1", title: "Low-poly Chef", channel: "Hypit Studio", still: communityStillShowreel, video: communityRowShowreel },
    { id: "skit-2", title: "Clay Robot", channel: "Genjutsu", still: communityStillGrok, video: communityRowGrok },
    { id: "skit-3", title: "Toy Soldier", channel: "Isekai", still: launchTryholoStill, video: launchTryholo },
    { id: "skit-4", title: "Cardboard Hero", channel: "Night Shift", still: originalBrandStill, video: originalBrand },
    { id: "skit-5", title: "Puppet Interlude", channel: "babrou", still: originalAppleStill, video: originalApple },
    { id: "skit-6", title: "Sprite Standoff", channel: "Content Factory", still: launchAutoTournamentStill, video: launchAutoTournament },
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

  const syncTrendingRow = useCallback(() => {
    const row = trendingRowRef.current;
    if (!row) {
      setTrendingRowCanScroll(false);
      return;
    }
    // The shelf only fades its cut edge while portraits still run past it.
    setTrendingRowCanScroll(row.scrollWidth - row.clientWidth - row.scrollLeft > 4);
  }, []);

  useEffect(() => {
    const row = trendingRowRef.current;
    syncTrendingRow();
    if (!row) return;
    row.addEventListener("scroll", syncTrendingRow, { passive: true });
    const observer = new ResizeObserver(syncTrendingRow);
    observer.observe(row);
    if (row.firstElementChild) observer.observe(row.firstElementChild);
    return () => {
      row.removeEventListener("scroll", syncTrendingRow);
      observer.disconnect();
    };
  }, [props.format, trendingVerticals.length, syncTrendingRow]);

  const scrollTrendingRow = () => {
    const row = trendingRowRef.current;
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
      void props.onRefresh();
      openProjectWorkspace(created.id, createMode);
    } catch {
      // Without a dialog there is nowhere to report this.
    } finally {
      setCreateBusy(false);
    }
  };

  return (
    <div className="home-shell hypit-showcase">
      <Topbar
        surface="home"
        variant="solid"
        showcase
        themeSetting={props.app.settings.theme}
        capabilities={capabilities}
        account={props.app.account}
        onNavigate={props.onNavigate}
        onRefresh={props.onRefresh}
        onSetTheme={props.onSetTheme}
        home={{
          tabs: homeSections.map(({ id, label }) => ({ id, label })),
          activeTab: props.format ?? null,
          onSelectTab: (id) => props.onNavigate(id === null ? STUDIO_SHOWCASE_HREF : `${STUDIO_SHOWCASE_HREF}&format=${id}`),
        }}
      />

      <main className="home-main home-scroll">

          <section className="home-section home-section--bleed" aria-label={activeSection.label}>
            {activeSection.videos.length > 0 ? (
              <>
              <div className="home-video-head">
                <h3>{activeSection.label}</h3>
                {!props.format && (
                  <SectionMore
                    label={tr("查看全部", "View all")}
                    onClick={() => props.onNavigate(`${STUDIO_SHOWCASE_HREF}&format=${activeSection.id}`)}
                  />
                )}
              </div>
              <div className="home-video-scroller">
                <div className="home-video-row" ref={videoRowRef}>
                  {activeSection.videos.map((video) => (
                    <article key={video.id} className="home-video-card">
                      {video.file ? (
                        <DitherVideo src={video.file} {...(video.still ? { poster: video.still } : {})} />
                      ) : (
                        <button type="button" className="home-video-poster" aria-label={video.title}>
                          {video.still ? (
                            <img className="home-video-still" src={video.still} alt="" />
                          ) : video.poster ? (
                            <CurationPoster poster={video.poster} />
                          ) : (
                            <span className="home-video-placeholder" aria-hidden="true" />
                          )}
                        </button>
                      )}
                      <div className="home-video-caption">
                        <strong className="home-video-title">{video.title}</strong>
                        <button type="button" className="home-video-recreate">
                          {tr("重新创作", "Recreate")}
                        </button>
                      </div>
                    </article>
                  ))}
                </div>
                {videoRowCanScroll && (
                  <>
                    <span className="home-video-fade" aria-hidden="true" />
                    <button
                      type="button"
                      className="home-row-arrow"
                      aria-label={tr("查看更多", "See more")}
                      onClick={scrollVideoRow}
                    >
                      <ChevronRight size={15} strokeWidth={2} aria-hidden="true" />
                    </button>
                  </>
                )}
              </div>
              </>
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
                {/* The heading and its portrait shelf ride with the landing page; the curated
                    shelf underneath belongs to the Launch Video tab only. */}
                {!props.format && (
                  <>
                    <div className="home-community-head">
                      <h3>Solo Talking Head</h3>
                      <SectionMore
                        label={tr("查看全部", "View all")}
                        onClick={() => props.onNavigate(`${STUDIO_SHOWCASE_HREF}&format=talking-head`)}
                      />
                    </div>
                    <div className="home-verticals">
                      <div className={`home-vertical-scroller${trendingRowCanScroll ? " is-right" : ""}`}>
                        <div className="home-vertical-row" ref={trendingRowRef}>
                          {trendingVerticals.map((item) => (
                            <VerticalCard key={item.id} item={item} recreate={tr("重新创作", "Recreate")} />
                          ))}
                        </div>
                        {trendingRowCanScroll && (
                          <button
                            type="button"
                            className="home-row-arrow"
                            aria-label={tr("查看更多", "See more")}
                            onClick={scrollTrendingRow}
                          >
                            <ChevronRight size={15} strokeWidth={2} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    </div>
                  </>
                )}
                {props.format && (
                <div className="home-community-body">
                  <article className="home-community-feature">
                    <DitherVideo
                      key={communityFeatured.id}
                      src={communityFeatured.file}
                      radius={12}
                    />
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
                          <img
                            className="home-community-shot"
                            src={item.still}
                            alt=""
                          />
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
                )}
              </div>
            )}

            {!props.format && (
              <>
                <PortraitShelf
                  label={tr("播客", "Podcast")}
                  format="podcast"
                  items={podcastShelf}
                  recreate={tr("重新创作", "Recreate")}
                  moreLabel={tr("查看全部", "View all")}
                  onNavigate={props.onNavigate}
                />
                <PortraitShelf
                  label="E-commerce"
                  format="e-commerce"
                  items={commerceShelf}
                  recreate={tr("重新创作", "Recreate")}
                  moreLabel={tr("查看全部", "View all")}
                  onNavigate={props.onNavigate}
                />
                <PortraitShelf
                  label="Street Interview"
                  format="street-interview"
                  items={streetShelf}
                  recreate={tr("重新创作", "Recreate")}
                  moreLabel={tr("查看全部", "View all")}
                  onNavigate={props.onNavigate}
                />
                <PortraitShelf
                  label="3D Character Skits"
                  format="3d-character-skits"
                  items={skitShelf}
                  recreate={tr("重新创作", "Recreate")}
                  moreLabel={tr("查看全部", "View all")}
                  onNavigate={props.onNavigate}
                />
              </>
            )}
          </section>
          {props.format === "launch-video" && (
            <section className="home-section" aria-labelledby="launch-templates-title">
              <div className="home-video-head">
                <h3 id="launch-templates-title">{tr("全部模板", "All Templates")}</h3>
              </div>
              <div className="home-curation-grid home-template-grid">
                {templateItems.map((item) => (
                  <article key={item.id} className="home-curation-card">
                    <div className="home-curation-poster">
                      {"still" in item ? (
                        <img className="home-video-still" src={item.still} alt="" loading="lazy" />
                      ) : (
                        <CurationPoster poster={item.poster} />
                      )}
                      <button
                        type="button"
                        className="home-video-recreate"
                        aria-label={tr(`重新创作：${item.title}`, `Recreate: ${item.titleEn}`)}
                        aria-disabled="true"
                      >
                        {tr("重新创作", "Recreate")}
                      </button>
                    </div>
                    <div className="home-video-caption">
                      <strong className="home-video-title">{tr(item.title, item.titleEn)}</strong>
                    </div>
                  </article>
                ))}
              </div>
            </section>
          )}
      </main>


    </div>
  );
}
