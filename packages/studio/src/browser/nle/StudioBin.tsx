import { mediaFileLabel } from "@hypit/nle/session/shared";
import { ContextMenu } from "@base-ui/react/context-menu";
import { AlertDialog } from "@base-ui/react/alert-dialog";
import type { ProjectMediaAssetChange, ProjectMediaLibraryChange, ProjectMediaLibraryFolder } from "@hypit/media/asset/service";
import { ArrowDownToLine, ChevronRight, LoaderCircle, Pause, Play, Plus, Search } from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent, type RefObject } from "react";
import { exactTemporalRational, type ExactTemporalValue, type TemporalRate } from "@hypit/temporal/algebra";
import type {
  NleStudioCatalogEntry,
  NleStudioCatalogProjection,
  NleStudioMediaEntry,
  NleStudioMediaLibraryProjection,
  NleStudioMediaProjection,
} from "@hypit/nle/session/protocol";
import { useLocale } from "../shared/i18n.js";
import {
  cardToActivation,
  catalogDragId,
  defaultCatalogTab,
  libraryCardToDragActivation,
  stockAssetToDragEntry,
  type StudioCatalogActivation,
  type StudioCatalogTab,
} from "./catalogDrag.js";
import { IconButton } from "./common.js";
import { useNleT, type NleMessageKey } from "./i18n.js";
import { MediaThumbnail } from "./MediaThumbnail.js";
import type { BinTab } from "./StudioBinTabs.js";
import { EditorDialog } from "./EditorDialog.js";
import { LibraryDisplayOptions } from "./LibraryDisplayOptions.js";
import { arrangeLibraryItems, filterLibraryFolders, type LibraryFilter, type LibrarySort } from "./library-media.js";
import { useMarqueeSelection } from "./useMarqueeSelection.js";
import {
  resolveLibraryText,
  resolveStudioUrl,
  type StudioGlobalLibraryAssetCard,
  type StudioGlobalLibraryPackageCard,
  type StudioGlobalLibraryProjection,
} from "./api.js";
import { studioIcons } from "./studio-icons.js";

type ProcessSignals = {
  readonly picture: boolean;
  readonly audio: boolean;
  readonly audioTrack?: boolean;
  readonly audioBus?: boolean;
  readonly audioBusName?: string;
};

const fileNameSegments = new Intl.Segmenter(undefined, { granularity: "grapheme" });
function mediaDuration(duration: ExactTemporalValue): string {
  const { numerator, denominator } = exactTemporalRational(duration);
  const seconds = (numerator + denominator / 2n) / denominator;
  const minutes = seconds / 60n;
  const parts = minutes < 60n ? [minutes, seconds % 60n] : [minutes / 60n, minutes % 60n, seconds % 60n];
  return parts.map(part => String(part).padStart(2, "0")).join(":");
}

function secondsDuration(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function MediaCardName({ name, extensionLength }: { readonly name: string; readonly extensionLength: number }) {
  const stem = name.slice(0, name.length - extensionLength);
  const suffix = useMemo(() => [...fileNameSegments.segment(stem)].at(-6)?.index ?? 0, [stem]);
  return <span className="library-card-name" title={name}>
    <span className="library-card-name-prefix">{name.slice(0, suffix)}</span>
    <span className="library-card-name-suffix">{name.slice(suffix)}</span>
  </span>;
}

function BinCategories({ choices, current, onSelect, dividerAfter }: {
  readonly choices: readonly { readonly id: string; readonly label: string }[];
  readonly current: string;
  readonly onSelect?: ((id: string) => void) | undefined;
  readonly dividerAfter?: string | undefined;
}) {
  const t = useNleT();
  const [marquee, setMarquee] = useState<{ readonly id: string; readonly distance: number; readonly duration: number }>();

  const handleEnter = (id: string, element: HTMLElement) => {
    const clip = element.querySelector<HTMLElement>(".nle-bin-category-clip");
    if (clip === null) return;
    const overflow = Math.ceil(clip.scrollWidth - clip.clientWidth);
    if (overflow <= 1) {
      setMarquee(prev => (prev?.id === id ? undefined : prev));
      return;
    }
    const travelSeconds = Math.max(0.5, overflow / 40);
    const duration = Number((travelSeconds / 0.35).toFixed(2));
    setMarquee({ id, distance: overflow, duration });
  };

  const handleLeave = (id: string) => {
    setMarquee(prev => (prev?.id === id ? undefined : prev));
  };

  return <nav className="nle-bin-categories" aria-label={t("bin.categoriesAria")}>
    {choices.map(({ id, label }) => {
      const active = marquee?.id === id ? marquee : undefined;
      const marqueeStyle = active === undefined
        ? undefined
        : { "--nle-marquee-distance": `${-active.distance}px`, "--nle-marquee-duration": `${active.duration}s` } as CSSProperties;
      const content = <span className="nle-bin-category-clip">
        <span className="nle-bin-category-text">{label}</span>
      </span>;
      return <Fragment key={id}>
        {onSelect === undefined
          ? <span aria-current={id === current ? "page" : undefined} title={label}
              data-marquee={active === undefined ? undefined : ""} style={marqueeStyle}
              onPointerEnter={event => handleEnter(id, event.currentTarget)}
              onPointerLeave={() => handleLeave(id)}>{content}</span>
          : <button type="button" aria-current={id === current ? "page" : undefined} title={label}
              data-marquee={active === undefined ? undefined : ""} style={marqueeStyle}
              onPointerEnter={event => handleEnter(id, event.currentTarget)}
              onPointerLeave={() => handleLeave(id)}
              onClick={() => onSelect(id)}>{content}</button>}
        {dividerAfter === id && <div className="nle-bin-categories-divider" aria-hidden="true"/>}
      </Fragment>;
    })}
  </nav>;
}

const defaultCategoryLabelKeys: Readonly<Record<StudioCatalogTab, NleMessageKey>> = {
  text: "bin.tab.text",
  subtitle: "bin.tab.subtitle",
  sticker: "bin.tab.sticker",
  shape: "bin.tab.shape",
  component: "bin.tab.component",
  filter: "bin.tab.filter",
  effect: "bin.tab.effect",
  style: "bin.tab.style",
  animation: "bin.tab.animation",
  transition: "bin.tab.transition",
};

function useSectionScrollSpy(
  containerRef: RefObject<HTMLDivElement | null>,
  sectionIds: readonly string[],
) {
  const [activeId, setActiveId] = useState(sectionIds[0] ?? "");
  const sectionRefs = useRef(new Map<string, HTMLElement>());
  const clickLockedRef = useRef(false);
  const key = sectionIds.join("\0");

  useEffect(() => {
    clickLockedRef.current = false;
    setActiveId(current => (sectionIds.includes(current) ? current : (sectionIds[0] ?? "")));
  }, [key]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || sectionIds.length <= 1) return;
    const stickyOffset = () => {
      const toolbar = container.querySelector<HTMLElement>(":scope > .nle-bin-toolbar");
      return toolbar ? toolbar.offsetHeight : 0;
    };
    const sectionTop = (el: HTMLElement) =>
      el.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
    const unlock = () => {
      clickLockedRef.current = false;
    };
    const update = () => {
      if (clickLockedRef.current) return;
      if (container.scrollHeight <= container.clientHeight + 4) return;
      const top = container.scrollTop;
      const atBottom = top > 0 && top + container.clientHeight >= container.scrollHeight - 4;
      if (atBottom) {
        setActiveId(sectionIds[sectionIds.length - 1]!);
        return;
      }
      const threshold = top + stickyOffset() + 12;
      let current = sectionIds[0]!;
      for (const id of sectionIds) {
        const el = sectionRefs.current.get(id);
        if (el && sectionTop(el) <= threshold) current = id;
      }
      setActiveId(current);
    };
    container.addEventListener("wheel", unlock, { passive: true });
    container.addEventListener("pointerdown", unlock, { passive: true });
    container.addEventListener("touchstart", unlock, { passive: true });
    container.addEventListener("scroll", update, { passive: true });
    update();
    return () => {
      container.removeEventListener("wheel", unlock);
      container.removeEventListener("pointerdown", unlock);
      container.removeEventListener("touchstart", unlock);
      container.removeEventListener("scroll", update);
    };
  }, [containerRef, key]);

  const registerSection = (id: string) => (el: HTMLElement | null) => {
    if (el) sectionRefs.current.set(id, el);
    else sectionRefs.current.delete(id);
  };

  const jumpTo = (id: string) => {
    clickLockedRef.current = true;
    setActiveId(id);
    const container = containerRef.current;
    const target = sectionRefs.current.get(id);
    if (!container || !target) return;
    const toolbar = container.querySelector<HTMLElement>(":scope > .nle-bin-toolbar");
    const offset = toolbar ? toolbar.offsetHeight : 0;
    const targetTop = target.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    container.scrollTo({
      top: Math.max(0, targetTop - offset),
      behavior: reduced ? "instant" : "smooth",
    });
  };

  return { activeId: sectionIds.includes(activeId) ? activeId : (sectionIds[0] ?? ""), registerSection, jumpTo };
}

function CatalogMotionPreview({ source }: { readonly source: string }) {
  const [playing, setPlaying] = useState(false);
  return <video className={playing ? "is-playing" : undefined} src={resolveStudioUrl(source)} autoPlay muted loop playsInline
    onPlaying={() => setPlaying(true)} onError={() => setPlaying(false)}/>;
}

type UnifiedCatalogCardItem = {
  readonly key: string;
  readonly package: string;
  readonly offering: string;
  readonly title: string;
  readonly category: StudioCatalogTab | "audio";
  readonly subcategories: readonly string[];
  readonly isLocal: boolean;
  readonly resident: boolean;
  readonly incompatible?: boolean;
  readonly activation?: StudioCatalogActivation;
  /** Defined whenever the card is compatible (whether already downloaded, resident, or still remote). */
  readonly dragActivation?: StudioCatalogActivation;
  readonly card?: StudioGlobalLibraryPackageCard;
};

function CatalogCard({ item, disabled, unavailable, loading, onBeginDrag, onActivate, onEnsure }: {
  readonly item: UnifiedCatalogCardItem;
  readonly disabled: boolean;
  readonly unavailable: boolean;
  readonly loading: boolean;
  readonly onBeginDrag: (event: PointerEvent, entry: StudioCatalogActivation, onClick?: () => void) => void;
  readonly onActivate: (entry: StudioCatalogActivation) => void;
  readonly onEnsure?: ((card: StudioGlobalLibraryPackageCard) => void) | undefined;
}) {
  const t = useNleT();
  const Icon = studioIcons[item.category] ?? studioIcons.component;
  const [readyPoster, setReadyPoster] = useState<string>();
  const [hovered, setHovered] = useState(false);
  const [playMotion, setPlayMotion] = useState(false);
  // Precedence: local components use package preview; curated cards prefer CDN poster/motion first.
  const poster = item.isLocal
    ? item.activation?.preview?.poster
    : (item.card?.preview?.poster ?? item.activation?.preview?.poster);
  const motion = item.isLocal
    ? item.activation?.preview?.motion
    : (item.card?.preview?.motion ?? item.activation?.preview?.motion);
  useEffect(() => {
    if (!hovered || motion === undefined) return;
    const timer = window.setTimeout(() => setPlayMotion(true), 140);
    return () => window.clearTimeout(timer);
  }, [hovered, motion]);
  const stopPreview = () => {
    setHovered(false);
    setPlayMotion(false);
  };
  const incompatible = item.incompatible === true;
  const invoke = () => {
    if (loading || unavailable || incompatible) return;
    if (item.activation !== undefined) onActivate(item.activation);
    else if (item.card !== undefined) onEnsure?.(item.card);
  };
  return <button type="button" className="nle-preset-card" disabled={disabled || incompatible}
    title={incompatible ? t("bin.incompatibleEngine") : undefined}
    onPointerEnter={event => {
      if (motion !== undefined && event.pointerType === "mouse" && event.buttons === 0
        && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) setHovered(true);
    }}
    onPointerLeave={stopPreview} onPointerCancel={stopPreview} onPointerDown={event => {
      stopPreview();
      if (item.dragActivation !== undefined && !incompatible) {
        onBeginDrag(event, item.dragActivation, invoke);
      }
    }} onClick={event => {
      if (loading || incompatible) return;
      if (item.dragActivation !== undefined) {
        if (event.detail === 0) invoke();
      } else {
        invoke();
      }
    }}>
    <span className="nle-preset-preview" aria-hidden="true">
      {(poster === undefined || readyPoster !== poster) && <Icon size={22}/>}
      {poster !== undefined && <img key={poster} className={readyPoster === poster ? "is-ready" : undefined}
        src={resolveStudioUrl(poster)} alt="" loading="lazy" decoding="async"
        onLoad={() => setReadyPoster(poster)} onError={() => setReadyPoster(undefined)}/>}
      {playMotion && motion !== undefined && <CatalogMotionPreview key={motion} source={motion}/>}
      {!item.resident && !loading && !incompatible && <span className="nle-preset-download" title={t("bin.downloadOnDemand")}>
        <ArrowDownToLine size={12}/>
      </span>}
      {loading && <span className="nle-preset-download is-loading">
        <LoaderCircle size={12} className="nle-spin"/>
      </span>}
    </span>
    <span className="nle-preset-name" title={item.title}>{item.title}</span>
  </button>;
}

function isProjectLocalPackage(packageName: string, globalPackages: ReadonlySet<string>): boolean {
  if (packageName.startsWith("local/")) return true;
  if (globalPackages.size > 0 && !globalPackages.has(packageName)) return true;
  return false;
}

function Browser({
  category, entries, editRate, componentDiagnostics, globalLibrary, ensuringKeys,
  onActivate, onEnsureComponent, disabled, onBeginDrag, processSignals,
}: {
  readonly category: StudioCatalogTab;
  readonly editRate: TemporalRate;
  readonly disabled: boolean;
  readonly onBeginDrag: (event: PointerEvent, entry: StudioCatalogActivation, onClick?: () => void) => void;
  readonly entries: readonly NleStudioCatalogEntry[];
  readonly componentDiagnostics?: NleStudioCatalogProjection["componentDiagnostics"] | undefined;
  readonly globalLibrary?: StudioGlobalLibraryProjection | undefined;
  readonly ensuringKeys?: ReadonlySet<string> | undefined;
  readonly processSignals: ProcessSignals | undefined;
  readonly onActivate: (entry: StudioCatalogActivation) => void;
  readonly onEnsureComponent?: ((card: StudioGlobalLibraryPackageCard) => void) | undefined;
}) {
  const t = useNleT();
  const locale = useLocale();
  const [query, setQuery] = useState("");
  const [residentOnly, setResidentOnly] = useState(false);
  const mainRef = useRef<HTMLDivElement>(null);

  const globalCardsForCategory = useMemo(
    () => (globalLibrary?.cards ?? []).filter((card): card is StudioGlobalLibraryPackageCard =>
      card.kind !== "asset" && card.category === category && (category === "transition" || (card.medium ?? "picture") !== "audio")),
    [globalLibrary, category],
  );
  const globalPackageSet = useMemo(
    () => new Set(Object.keys(globalLibrary?.packages ?? {})),
    [globalLibrary],
  );

  // Two-source split: project-local auto-discovery (`自定义`) + authoritative curated `cards[]` order.
  const { sections, hasUnresident } = useMemo(() => {
    const localItems: UnifiedCatalogCardItem[] = [];
    const activeByOffering = new Map<string, NleStudioCatalogEntry>();

    for (const active of entries) {
      if (isProjectLocalPackage(active.package, globalPackageSet)) {
        localItems.push({
          key: `local:${active.package}#${active.offering}`,
          package: active.package,
          offering: active.offering,
          title: active.title,
          category,
          subcategories: [],
          isLocal: true,
          resident: true,
          activation: active,
          dragActivation: active,
        });
      } else {
        activeByOffering.set(`${active.package}#${active.offering}`, active);
      }
    }

    // Curated shelf renders strictly in `catalog/index.json` `cards[]` order; downloading never reorders cards.
    const libraryList: UnifiedCatalogCardItem[] = [];
    if (globalCardsForCategory.length > 0) {
      for (const card of globalCardsForCategory) {
        const active = activeByOffering.get(`${card.package}#${card.offering}`);
        const resolvedTitle = resolveLibraryText(card.title, locale) || active?.title || card.offering;
        const activation: StudioCatalogActivation | undefined = active === undefined
          ? undefined
          : cardToActivation(active, card, locale);
        const resident = card.resident || active !== undefined;
        const incompatible = card.incompatible === true && active === undefined;
        const dragActivation: StudioCatalogActivation | undefined = activation
          ?? (!incompatible ? libraryCardToDragActivation(card, editRate, locale) : undefined);
        libraryList.push({
          key: card.id,
          package: card.package,
          offering: card.offering,
          title: resolvedTitle,
          category,
          subcategories: card.subcategories ?? [],
          isLocal: false,
          resident,
          ...(incompatible ? { incompatible: true } : {}),
          ...(activation === undefined ? {} : { activation }),
          ...(dragActivation === undefined ? {} : { dragActivation }),
          card,
        });
      }
    } else if (globalLibrary === undefined) {
      // Pre-load fallback before `/api/library/catalog` resolves.
      for (const active of activeByOffering.values()) {
        libraryList.push({
          key: `${active.package}#${active.offering}`,
          package: active.package,
          offering: active.offering,
          title: active.title,
          category,
          subcategories: [],
          isLocal: false,
          resident: true,
          activation: active,
          dragActivation: active,
        });
      }
    }

    const search = query.trim().toLocaleLowerCase();
    const matchItem = (item: UnifiedCatalogCardItem, isLocal: boolean) =>
      (!residentOnly || isLocal || item.resident)
      && (search === ""
        || item.title.toLocaleLowerCase().includes(search)
        || (item.card?.tags?.some(tag => tag.toLocaleLowerCase().includes(search)) === true));

    const built: { readonly id: string; readonly label: string; readonly isLocal: boolean; readonly items: readonly UnifiedCatalogCardItem[] }[] = [];
    const showLocal = localItems.length > 0 || (category === "component" && (componentDiagnostics?.length ?? 0) > 0);
    if (showLocal) {
      const filteredLocal = localItems.filter(item => matchItem(item, true));
      if (filteredLocal.length > 0 || (search === "" && (componentDiagnostics?.length ?? 0) > 0)) {
        built.push({ id: "custom", label: t("bin.custom"), isLocal: true, items: filteredLocal });
      }
    }

    const curatedSubs = globalLibrary?.subcategories?.[category];
    const declaredSubs: readonly { readonly id: string; readonly label: string }[] =
      (curatedSubs ?? []).map(sub => ({ id: sub.id, label: resolveLibraryText(sub.label, locale) || sub.id }));

    const assigned = new Set<string>();
    for (const choice of declaredSubs) {
      const groupItems = libraryList.filter(item => item.subcategories.includes(choice.id) && matchItem(item, false));
      if (groupItems.length > 0) {
        for (const item of groupItems) assigned.add(item.key);
        built.push({ id: `sub:${choice.id}`, label: choice.label, isLocal: false, items: groupItems });
      }
    }

    const remaining = libraryList.filter(item => !assigned.has(item.key) && matchItem(item, false));
    if (remaining.length > 0) {
      const defaultLabel = t(defaultCategoryLabelKeys[category] ?? "bin.general");
      const fallbackLabel = declaredSubs.length > 0 ? t("bin.other") : defaultLabel;
      built.push({ id: "default", label: fallbackLabel, isLocal: false, items: remaining });
    }

    return {
      sections: built,
      hasUnresident: libraryList.some(item => !item.resident),
    };
  }, [entries, editRate, globalCardsForCategory, globalLibrary, globalPackageSet, category, componentDiagnostics, query, residentOnly, locale, t]);

  const navChoices = useMemo(() => {
    if (sections.length > 0) return sections.map(({ id, label }) => ({ id, label }));
    return [{ id: "default", label: t(defaultCategoryLabelKeys[category] ?? "bin.general") }];
  }, [sections, category, t]);

  const sectionIds = useMemo(() => navChoices.map(c => c.id), [navChoices]);
  const { activeId, registerSection, jumpTo } = useSectionScrollSpy(mainRef, sectionIds);
  const showSectionHeaders = sections.length > 1;
  const search = query.trim();

  return <div className="nle-bin-subpanel">
    <BinCategories
      current={activeId}
      onSelect={sections.length > 1 ? jumpTo : undefined}
      choices={navChoices}/>
    <div className="nle-bin-main" ref={mainRef}>
      <div className="nle-bin-toolbar">
        <label className="nle-preset-search">
          <Search size={14} aria-hidden="true"/>
          <input value={query} aria-label={t("bin.searchOfferings")}
            placeholder={t("bin.search")} onChange={event => setQuery(event.target.value)}/>
        </label>
        {hasUnresident && (
          <div className="nle-bin-resident-filter" role="group" aria-label={t("bin.filterResidentAria")}>
            <button type="button" aria-pressed={!residentOnly} onClick={() => setResidentOnly(false)}>
              {t("bin.all")}
            </button>
            <button type="button" aria-pressed={residentOnly} onClick={() => setResidentOnly(true)}>
              {t("bin.downloaded")}
            </button>
          </div>
        )}
      </div>
      {sections.length === 0 ? <p className="nle-preset-empty">{search
        ? t("bin.noMatchingOfferings") : t("bin.noOfferings")}</p>
        : sections.map(section => (
          <section key={section.id} ref={registerSection(section.id)} className="nle-bin-section">
            {showSectionHeaders && <h4 className="nle-bin-section-title">{section.label}</h4>}
            {section.items.length > 0 && <div className="nle-preset-grid">{section.items.map(item => {
              const isProcess = item.activation?.kind === "process" || item.card?.kind === "process";
              const medium = item.activation?.kind === "process" ? item.activation.medium : (item.card?.medium ?? "picture");
              const incompatible = item.incompatible === true;
              const unavailable = disabled || incompatible || (item.resident && isProcess && !processSignals?.[medium]);
              const loading = ensuringKeys?.has(item.key) === true;
              const actionLabel = incompatible
                ? t("bin.incompatibleEngine")
                : !item.resident
                  ? t("bin.downloadAndApply")
                  : isProcess ? t("bin.applyToSelected")
                    : (item.activation?.kind === "transition" || item.card?.kind === "transition")
                      ? t("bin.applyTransition")
                      : t("bin.addToTimeline");
              return <article className="nle-preset" key={item.key}>
                <CatalogCard item={item} disabled={disabled} unavailable={unavailable} loading={loading}
                  onBeginDrag={onBeginDrag} onActivate={onActivate} onEnsure={onEnsureComponent}/>
                <IconButton className="nle-preset-add" label={actionLabel} disabled={unavailable || loading}
                  onClick={() => {
                    if (item.activation !== undefined) onActivate(item.activation);
                    else if (item.card !== undefined) onEnsureComponent?.(item.card);
                  }}>
                  {loading ? <LoaderCircle size={13} className="nle-spin"/> : item.resident ? <Plus size={14}/> : <ArrowDownToLine size={13}/>}
                </IconButton>
              </article>;
            })}</div>}
            {section.isLocal && (componentDiagnostics?.length ?? 0) > 0 && (
              <div className="nle-bin-diagnostics" role="status">
                {componentDiagnostics!.map(diag => (
                  <p key={diag.package} title={diag.message}>
                    <strong>{diag.path}</strong>: {diag.message}
                  </p>
                ))}
              </div>
            )}
          </section>
        ))}
    </div>
  </div>;
}

function AudioBin({
  media, catalogEntries, editRate, globalLibrary, usedMedia, ensuringKeys, disabled,
  onPlaceMedia, onPreviewMedia, onBeginMediaDrag, onBeginPresetDrag, onEnsureAsset, onEnsureComponent, onActivateProcess, processSignals,
}: {
  readonly media: NleStudioMediaProjection;
  readonly catalogEntries: readonly NleStudioCatalogEntry[];
  readonly editRate: TemporalRate;
  readonly globalLibrary?: StudioGlobalLibraryProjection | undefined;
  readonly usedMedia: readonly string[];
  readonly ensuringKeys?: ReadonlySet<string> | undefined;
  readonly disabled: boolean;
  readonly onPlaceMedia: (entry: NleStudioMediaEntry) => void;
  readonly onPreviewMedia: (entry: NleStudioMediaEntry) => void;
  readonly onBeginMediaDrag: (event: PointerEvent, entry: NleStudioMediaEntry, onClick: () => void) => void;
  readonly onBeginPresetDrag: (event: PointerEvent, entry: StudioCatalogActivation, onClick?: () => void) => void;
  readonly onEnsureAsset?: ((card: StudioGlobalLibraryAssetCard) => void) | undefined;
  readonly onEnsureComponent?: ((card: StudioGlobalLibraryPackageCard) => void) | undefined;
  readonly onActivateProcess: (entry: StudioCatalogActivation) => void;
  readonly processSignals: ProcessSignals | undefined;
}) {
  const t = useNleT();
  const locale = useLocale();
  const [query, setQuery] = useState("");
  const [residentOnly, setResidentOnly] = useState(false);
  const [playingPreviewId, setPlayingPreviewId] = useState<string>();
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  const added = useMemo(() => new Set(usedMedia), [usedMedia]);
  const search = query.trim().toLocaleLowerCase();

  useEffect(() => () => {
    const audio = audioRef.current;
    if (audio !== null) {
      audio.pause();
      audio.src = "";
      audioRef.current = null;
    }
  }, []);

  const toggleAudioPreview = (cardId: string, url: string) => {
    let audio = audioRef.current;
    if (audio === null) {
      audio = new Audio();
      audio.addEventListener("ended", () => setPlayingPreviewId(undefined));
      audio.addEventListener("error", () => setPlayingPreviewId(undefined));
      audioRef.current = audio;
    }
    if (playingPreviewId === cardId) {
      audio.pause();
      audio.currentTime = 0;
      setPlayingPreviewId(undefined);
      return;
    }
    audio.pause();
    audio.src = resolveStudioUrl(url);
    audio.currentTime = 0;
    setPlayingPreviewId(cardId);
    void audio.play().catch(() => setPlayingPreviewId(undefined));
  };

  const projectAudio = useMemo(
    () => media.entries.filter(entry => entry.kind === "audio" && mediaFileLabel(entry).toLocaleLowerCase().includes(search)),
    [media.entries, search],
  );
  const allGlobalAudioCards = useMemo(
    () => (globalLibrary?.cards ?? []).filter((card): card is StudioGlobalLibraryAssetCard =>
      card.kind === "asset" && card.category === "audio"),
    [globalLibrary],
  );
  const { allAudioFxItems, hasUnresident } = useMemo(() => {
    const activeEntries = catalogEntries.filter(entry =>
      entry.kind === "process" && entry.medium === "audio");
    const globalPackageSet = new Set(Object.keys(globalLibrary?.packages ?? {}));
    const activeByOffering = new Map<string, NleStudioCatalogEntry>();
    const items: (UnifiedCatalogCardItem & { readonly tags?: readonly string[] })[] = [];
    for (const active of activeEntries) {
      if (isProjectLocalPackage(active.package, globalPackageSet)) {
        items.push({
          key: catalogDragId(active),
          package: active.package,
          offering: active.offering,
          title: active.title,
          category: "audio",
          subcategories: [],
          isLocal: true,
          resident: true,
          activation: active,
          dragActivation: active,
        });
      } else {
        activeByOffering.set(`${active.package}#${active.offering}`, active);
      }
    }
    const curatedAudioCards = (globalLibrary?.cards ?? []).filter((card): card is StudioGlobalLibraryPackageCard =>
      card.kind !== "asset" && card.category === "audio-effect");
    if (curatedAudioCards.length > 0) {
      for (const card of curatedAudioCards) {
        const active = activeByOffering.get(`${card.package}#${card.offering}`);
        const title = resolveLibraryText(card.title, locale) || active?.title || card.offering;
        const activation = active === undefined ? undefined : cardToActivation(active, card, locale);
        const resident = card.resident || active !== undefined;
        const incompatible = card.incompatible === true && active === undefined;
        const dragActivation = activation
          ?? (!incompatible ? libraryCardToDragActivation(card, editRate, locale) : undefined);
        items.push({
          key: card.id,
          package: card.package,
          offering: card.offering,
          title,
          category: "audio",
          subcategories: card.subcategories ?? [],
          isLocal: false,
          resident,
          ...(incompatible ? { incompatible: true } : {}),
          ...(activation === undefined ? {} : { activation }),
          ...(dragActivation === undefined ? {} : { dragActivation }),
          card,
          ...(card.tags === undefined ? {} : { tags: card.tags }),
        });
      }
    } else if (globalLibrary === undefined) {
      for (const active of activeByOffering.values()) {
        items.push({
          key: catalogDragId(active),
          package: active.package,
          offering: active.offering,
          title: active.title,
          category: "audio",
          subcategories: [],
          isLocal: false,
          resident: true,
          activation: active,
          dragActivation: active,
        });
      }
    }
    return {
      allAudioFxItems: items,
      hasUnresident: allGlobalAudioCards.some(c => !c.resident) || items.some(i => !i.resident),
    };
  }, [catalogEntries, editRate, globalLibrary, allGlobalAudioCards, locale]);

  type AudioSection =
    | { readonly kind: "local"; readonly id: string; readonly label: string; readonly items: readonly NleStudioMediaEntry[] }
    | { readonly kind: "stock"; readonly id: string; readonly label: string; readonly items: readonly StudioGlobalLibraryAssetCard[] }
    | { readonly kind: "fx"; readonly id: string; readonly label: string; readonly items: readonly (UnifiedCatalogCardItem & { readonly tags?: readonly string[] })[] };

  const audioSections = useMemo((): readonly AudioSection[] => {
    const list: AudioSection[] = [];
    if (projectAudio.length > 0) {
      list.push({ kind: "local", id: "local", label: t("bin.media.import"), items: projectAudio });
    }

    const matchStock = (card: StudioGlobalLibraryAssetCard) =>
      (!residentOnly || card.resident)
      && (search === ""
        || resolveLibraryText(card.title, locale).toLocaleLowerCase().includes(search)
        || (card.tags?.some(tag => tag.toLocaleLowerCase().includes(search)) === true));
    const stockSubs = globalLibrary?.subcategories?.["audio"] ?? [];
    if (stockSubs.length > 0) {
      const assigned = new Set<string>();
      for (const sub of stockSubs) {
        const matched = allGlobalAudioCards.filter(card => (card.subcategories ?? []).includes(sub.id) && matchStock(card));
        if (matched.length > 0) {
          for (const c of matched) assigned.add(c.id);
          list.push({ kind: "stock", id: `stock:${sub.id}`, label: resolveLibraryText(sub.label, locale) || sub.id, items: matched });
        }
      }
      const remaining = allGlobalAudioCards.filter(card => !assigned.has(card.id) && matchStock(card));
      if (remaining.length > 0) {
        list.push({ kind: "stock", id: "stock:other", label: t("bin.audio.stock"), items: remaining });
      }
    } else {
      const matched = allGlobalAudioCards.filter(matchStock);
      if (matched.length > 0) {
        list.push({ kind: "stock", id: "stock", label: t("bin.audio.stock"), items: matched });
      }
    }

    const matchFx = (item: UnifiedCatalogCardItem & { readonly tags?: readonly string[] }) =>
      (!residentOnly || item.isLocal || item.resident)
      && (search === ""
        || item.title.toLocaleLowerCase().includes(search)
        || (item.tags?.some(tag => tag.toLocaleLowerCase().includes(search)) === true));
    const fxSubs = globalLibrary?.subcategories?.["audio-effect"] ?? [];
    if (fxSubs.length > 0) {
      const assigned = new Set<string>();
      for (const sub of fxSubs) {
        const matched = allAudioFxItems.filter(item => item.subcategories.includes(sub.id) && matchFx(item));
        if (matched.length > 0) {
          for (const i of matched) assigned.add(i.key);
          list.push({ kind: "fx", id: `fx:${sub.id}`, label: resolveLibraryText(sub.label, locale) || sub.id, items: matched });
        }
      }
      const remaining = allAudioFxItems.filter(item => !assigned.has(item.key) && matchFx(item));
      if (remaining.length > 0) {
        list.push({ kind: "fx", id: "fx:other", label: t("bin.audio.fx"), items: remaining });
      }
    } else {
      const matched = allAudioFxItems.filter(matchFx);
      if (matched.length > 0) {
        list.push({ kind: "fx", id: "fx", label: t("bin.audio.fx"), items: matched });
      }
    }
    return list;
  }, [projectAudio, allGlobalAudioCards, allAudioFxItems, globalLibrary, residentOnly, search, locale, t]);

  const navChoices = useMemo(
    () => (audioSections.length > 0 ? audioSections.map(({ id, label }) => ({ id, label })) : [{ id: "local", label: t("bin.media.import") }]),
    [audioSections, t],
  );
  const sectionIds = useMemo(() => navChoices.map(c => c.id), [navChoices]);
  const { activeId, registerSection, jumpTo } = useSectionScrollSpy(mainRef, sectionIds);
  const showSectionHeaders = audioSections.length > 1;

  return <div className="nle-bin-subpanel">
    <BinCategories
      current={activeId}
      onSelect={audioSections.length > 1 ? jumpTo : undefined}
      choices={navChoices}/>
    <div className="nle-bin-main" ref={mainRef}>
      <div className="nle-bin-toolbar">
        <label className="nle-preset-search">
          <Search size={14} aria-hidden="true"/>
          <input value={query} aria-label={t("bin.audio.search")}
            placeholder={t("bin.audio.search")} onChange={event => setQuery(event.target.value)}/>
        </label>
        {hasUnresident && (
          <div className="nle-bin-resident-filter" role="group" aria-label={t("bin.filterResidentAria")}>
            <button type="button" aria-pressed={!residentOnly} onClick={() => setResidentOnly(false)}>
              {t("bin.all")}
            </button>
            <button type="button" aria-pressed={residentOnly} onClick={() => setResidentOnly(true)}>
              {t("bin.downloaded")}
            </button>
          </div>
        )}
      </div>
      {audioSections.length === 0 ? (
        <p className="nle-preset-empty">{search
          ? t("bin.audio.noMatch")
          : t("bin.audio.empty")}</p>
      ) : (
        audioSections.map(section => {
          if (section.kind === "local") {
            return <section key={section.id} ref={registerSection(section.id)} className="nle-bin-section">
              {showSectionHeaders && <h4 className="nle-bin-section-title">{section.label}</h4>}
              <div className="nle-preset-grid">{section.items.map(entry => {
                const label = mediaFileLabel(entry);
                const duration = entry.state === "available" && entry.duration !== undefined ? mediaDuration(entry.duration) : undefined;
                const used = added.has(entry.id);
                return <article className="library-card" key={entry.id}>
                  <button type="button" className="library-card-main" disabled={disabled || entry.state !== "available"}
                    onPointerDown={event => {
                      if (event.button !== 0) return;
                      onBeginMediaDrag(event, entry, () => onPreviewMedia(entry));
                    }}
                    onDoubleClick={() => onPlaceMedia(entry)}>
                    <MediaThumbnail entry={entry} mediaGeneration={media.derivedViews ? media.generation : undefined}>
                      {used && <span className="library-added">{t("bin.audio.added")}</span>}
                      {duration !== undefined && <span className="library-duration">{duration}</span>}
                    </MediaThumbnail>
                    <MediaCardName name={label} extensionLength={entry.fileExtension?.length ?? 0}/>
                  </button>
                  {entry.state === "available" && <span className="library-card-actions">
                    <IconButton label={t("bin.audio.addAtPlayhead")} disabled={disabled} onClick={() => onPlaceMedia(entry)}>
                      <Plus size={14}/>
                    </IconButton>
                  </span>}
                </article>;
              })}</div>
            </section>;
          }
          if (section.kind === "stock") {
            return <section key={section.id} ref={registerSection(section.id)} className="nle-bin-section">
              {showSectionHeaders && <h4 className="nle-bin-section-title">{section.label}</h4>}
              <div className="nle-preset-grid">{section.items.map(card => {
                const loading = ensuringKeys?.has(card.id) === true;
                const assetTitle = resolveLibraryText(card.title, locale) || globalLibrary?.assets?.[card.asset]?.name || card.asset;
                const dragEntry = stockAssetToDragEntry(card, assetTitle, editRate, locale);
                const previewAudioUrl = card.preview?.audio;
                const isPlaying = playingPreviewId === card.id;
                return <article className="nle-preset" key={card.id}>
                  <button type="button" className="nle-preset-card" disabled={disabled}
                    onPointerDown={event => {
                      if (dragEntry !== undefined && event.button === 0) {
                        onBeginMediaDrag(event, dragEntry, () => { if (!loading) onEnsureAsset?.(card); });
                      }
                    }}
                    onClick={event => {
                      if (loading) return;
                      if (dragEntry !== undefined) {
                        if (event.detail === 0) onEnsureAsset?.(card);
                      } else {
                        onEnsureAsset?.(card);
                      }
                    }}>
                    <span className="nle-preset-preview" aria-hidden="true">
                      <studioIcons.audio size={22}/>
                      {card.durationSeconds !== undefined && <span className="library-duration">{secondsDuration(card.durationSeconds)}</span>}
                      {!card.resident && !loading && <span className="nle-preset-download"><ArrowDownToLine size={12}/></span>}
                      {loading && <span className="nle-preset-download is-loading"><LoaderCircle size={12} className="nle-spin"/></span>}
                    </span>
                    <span className="nle-preset-name" title={assetTitle}>{assetTitle}</span>
                  </button>
                  {previewAudioUrl !== undefined && (
                    <button type="button" className="nle-preset-audio-play"
                      aria-label={isPlaying ? t("bin.audio.previewStop") : t("bin.audio.previewPlay")}
                      aria-pressed={isPlaying}
                      onPointerDown={event => event.stopPropagation()}
                      onClick={event => {
                        event.stopPropagation();
                        toggleAudioPreview(card.id, previewAudioUrl);
                      }}>
                      {isPlaying ? <Pause size={11}/> : <Play size={11}/>}
                    </button>
                  )}
                  <IconButton className="nle-preset-add" label={card.resident ? t("bin.addToTimeline") : t("bin.audio.downloadAndAdd")}
                    disabled={disabled || loading} onClick={() => onEnsureAsset?.(card)}>
                    {loading ? <LoaderCircle size={13} className="nle-spin"/> : card.resident ? <Plus size={14}/> : <ArrowDownToLine size={13}/>}
                  </IconButton>
                </article>;
              })}</div>
            </section>;
          }
          return <section key={section.id} ref={registerSection(section.id)} className="nle-bin-section">
            {showSectionHeaders && <h4 className="nle-bin-section-title">{section.label}</h4>}
            <div className="nle-preset-grid">{section.items.map(item => {
              const loading = ensuringKeys?.has(item.key) === true;
              const incompatible = item.incompatible === true;
              const scopes = item.activation?.kind === "process"
                ? item.activation.scopes
                : (item.card?.scopes ?? (["item", "track", "bus"] as const));
              const canApplyItem = scopes.includes("item") && processSignals?.audio === true;
              const canApplyTrack = scopes.includes("track") && processSignals?.audioTrack === true;
              const canApplyBus = scopes.includes("bus") && processSignals?.audioBus === true;
              const canApply = canApplyItem || canApplyTrack || canApplyBus;
              const unavailable = disabled || incompatible || (item.resident && !canApply);
              const actionLabel = incompatible
                ? t("bin.incompatibleEngine")
                : !item.resident
                  ? t("bin.downloadAndApply")
                  : canApplyItem ? t("bin.applyToSelected")
                    : canApplyTrack ? t("bin.audio.applyToTrack")
                      : canApplyBus && processSignals?.audioBusName !== undefined
                        ? t("bin.audio.applyToBus", { name: processSignals.audioBusName })
                        : t("bin.audio.applyToTarget");
              return <article className="nle-preset" key={item.key}>
                <CatalogCard item={item} disabled={disabled} unavailable={unavailable} loading={loading}
                  onBeginDrag={onBeginPresetDrag} onActivate={onActivateProcess} onEnsure={onEnsureComponent}/>
                <IconButton className="nle-preset-add" label={actionLabel}
                  disabled={unavailable || loading} onClick={() => {
                    if (loading || incompatible) return;
                    if (item.activation !== undefined) {
                      if (!unavailable) onActivateProcess(item.activation);
                    } else if (item.card !== undefined) {
                      onEnsureComponent?.(item.card);
                    }
                  }}>
                  {loading ? <LoaderCircle size={13} className="nle-spin"/> : item.resident ? <Plus size={14}/> : <ArrowDownToLine size={13}/>}
                </IconButton>
              </article>;
            })}</div>
          </section>;
        })
      )}
    </div>
  </div>;
}

type FolderLocation = { readonly folder: ProjectMediaLibraryFolder; readonly trail: readonly ProjectMediaLibraryFolder[] };

function folderLocations(folders: readonly ProjectMediaLibraryFolder[], parents: readonly ProjectMediaLibraryFolder[] = []): FolderLocation[] {
  return folders.flatMap(folder => {
    const trail = [...parents, folder];
    return [{ folder, trail }, ...folderLocations(folder.folders, trail)];
  });
}

type LibraryTarget =
  | { readonly kind: "folder"; readonly value: ProjectMediaLibraryFolder }
  | { readonly kind: "asset"; readonly value: NleStudioMediaEntry };

type LibraryDialog =
  | { readonly kind: "create"; readonly parent: string | null; readonly name: string }
  | { readonly kind: "rename" | "remove"; readonly target: LibraryTarget };

function LibraryItemMenu({ target, canRename = true, canRemove = true, onSelect }: {
  readonly target: LibraryTarget;
  readonly canRename?: boolean;
  readonly canRemove?: boolean;
  readonly onSelect: (dialog: LibraryDialog) => void;
}) {
  const t = useNleT();
  return <ContextMenu.Portal><ContextMenu.Positioner className="dropdown-positioner">
    <ContextMenu.Popup className="dropdown-content dropdown-menu library-context-menu">
      <ContextMenu.Item className="dropdown-item" disabled={!canRename}
        onClick={() => onSelect({ kind: "rename", target })}>{t("common.rename")}</ContextMenu.Item>
      <ContextMenu.Item className="dropdown-item danger" disabled={!canRemove} onClick={() => onSelect({ kind: "remove", target })}>{t("common.delete")}</ContextMenu.Item>
    </ContextMenu.Popup>
  </ContextMenu.Positioner></ContextMenu.Portal>;
}

type StockAssetGroup = "media" | "lut" | "font" | "lottie" | "model-3d" | "data";

function stockAssetGroup(kind: StudioGlobalLibraryAssetCard["assetKind"]): StockAssetGroup | "audio" {
  if (kind === "video" || kind === "image") return "media";
  return kind;
}

const stockAssetCategoryLabelKeys: Readonly<Record<StockAssetGroup, NleMessageKey>> = {
  media: "bin.stock.media",
  lut: "bin.stock.lut",
  font: "bin.stock.font",
  lottie: "bin.stock.lottie",
  "model-3d": "bin.stock.model3d",
  data: "bin.stock.data",
};

function Assets({
  media, library, editRate, globalLibrary, ensuringKeys, usedMedia, disabled, folderDrop,
  onImport, onEdit, onEditMedia, onPlace, onApplyLut, onPreview, onOpenFolder, onBeginDrag, onEnsureAsset,
}: {
  readonly media: NleStudioMediaProjection;
  readonly library: NleStudioMediaLibraryProjection;
  readonly editRate: TemporalRate;
  readonly globalLibrary?: StudioGlobalLibraryProjection | undefined;
  readonly ensuringKeys?: ReadonlySet<string> | undefined;
  readonly usedMedia: readonly string[];
  readonly disabled: boolean;
  readonly folderDrop: string | null | undefined;
  readonly onImport: (files: readonly File[], folder: string | null) => void;
  readonly onEdit: (change: ProjectMediaLibraryChange) => void;
  readonly onEditMedia: (change: ProjectMediaAssetChange) => void;
  readonly onPlace: (entry: NleStudioMediaEntry) => void;
  readonly onApplyLut?: ((entry: NleStudioMediaEntry) => void) | undefined;
  readonly onPreview: (entry: NleStudioMediaEntry) => void;
  readonly onOpenFolder: () => void;
  readonly onBeginDrag: (event: PointerEvent, entry: NleStudioMediaEntry, onClick: () => void) => void;
  readonly onEnsureAsset?: ((card: StudioGlobalLibraryAssetCard) => void) | undefined;
}) {
  const [viewMode, setViewMode] = useState<"local" | "browse">("local");
  const [pendingJumpId, setPendingJumpId] = useState<string | null>(null);
  const [stockQuery, setStockQuery] = useState("");
  const [stockResidentOnly, setStockResidentOnly] = useState(false);
  const stockMainRef = useRef<HTMLDivElement>(null);
  const t = useNleT();
  const locale = useLocale();
  const [query, setQuery] = useState("");
  const [folderId, setFolderId] = useState<string | null>(null);
  const [listView, setListView] = useState(false);
  const [sort, setSort] = useState<LibrarySort>({ field: "adoptedAt", direction: "ascending" });
  const [filter, setFilter] = useState<LibraryFilter>("all");
  const [dialog, setDialog] = useState<LibraryDialog>();
  const [selection, setSelection] = useState<readonly string[]>([]);
  const [dragging, setDragging] = useState(false);
  const libraryElement = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const breadcrumbs = useRef<HTMLElement>(null);
  const added = useMemo(() => new Set(usedMedia), [usedMedia]);
  const search = query.trim().toLocaleLowerCase();

  // Group non-audio stock assets by declared `subcategories.asset` (or fallback to `stockAssetGroup(card.assetKind)`).
  const { stockSections, hasUnresidentStock } = useMemo(() => {
    const stockSearch = stockQuery.trim().toLocaleLowerCase();
    const nonAudio = (globalLibrary?.cards ?? []).filter((card): card is StudioGlobalLibraryAssetCard =>
      card.kind === "asset" && card.category === "asset");
    const matchCard = (card: StudioGlobalLibraryAssetCard) =>
      (!stockResidentOnly || card.resident)
      && (stockSearch === ""
        || resolveLibraryText(card.title, locale).toLocaleLowerCase().includes(stockSearch)
        || (card.tags?.some(tag => tag.toLocaleLowerCase().includes(stockSearch)) === true));

    const curatedSubs = globalLibrary?.subcategories?.["asset"] ?? [];
    const sections: { readonly id: string; readonly label: string; readonly items: readonly StudioGlobalLibraryAssetCard[] }[] = [];
    if (curatedSubs.length > 0) {
      const assigned = new Set<string>();
      for (const sub of curatedSubs) {
        const raw = nonAudio.filter(card => (card.subcategories ?? []).includes(sub.id));
        if (raw.length === 0) continue;
        for (const card of raw) assigned.add(card.id);
        sections.push({
          id: `stock:sub:${sub.id}`,
          label: resolveLibraryText(sub.label, locale) || sub.id,
          items: raw.filter(matchCard),
        });
      }
      const uncategorized = nonAudio.filter(card => !assigned.has(card.id));
      if (uncategorized.length > 0) {
        sections.push({
          id: "stock:other",
          label: t("bin.other"),
          items: uncategorized.filter(matchCard),
        });
      }
    } else {
      const byCategory = new Map<StockAssetGroup, StudioGlobalLibraryAssetCard[]>();
      for (const card of nonAudio) {
        const cat = stockAssetGroup(card.assetKind);
        if (cat === "audio") continue;
        const list = byCategory.get(cat) ?? [];
        list.push(card);
        byCategory.set(cat, list);
      }
      const order: readonly StockAssetGroup[] = [
        "media", "lut", "font", "lottie", "model-3d", "data",
      ];
      for (const cat of order) {
        const raw = byCategory.get(cat);
        if (!raw || raw.length === 0) continue;
        sections.push({ id: `stock:${cat}`, label: t(stockAssetCategoryLabelKeys[cat]), items: raw.filter(matchCard) });
      }
    }
    return {
      stockSections: sections,
      hasUnresidentStock: nonAudio.some(card => !card.resident),
    };
  }, [globalLibrary, locale, stockQuery, stockResidentOnly, t]);

  const stockNavIds = useMemo(() => stockSections.map(s => s.id), [stockSections]);
  const { activeId: stockActiveId, registerSection: registerStockSection, jumpTo: jumpToStock } = useSectionScrollSpy(
    stockMainRef,
    stockNavIds,
  );
  useEffect(() => {
    if (viewMode === "browse" && stockSections.length === 0) setViewMode("local");
  }, [viewMode, stockSections.length]);
  useEffect(() => {
    if (viewMode === "browse" && pendingJumpId !== null) {
      jumpToStock(pendingJumpId);
      setPendingJumpId(null);
    }
  }, [viewMode, pendingJumpId, jumpToStock]);

  const assetNavChoices = useMemo(() => [
    { id: "local", label: t("bin.media.import") },
    ...stockSections.map(({ id, label }) => ({ id, label })),
  ], [stockSections, t]);

  const handleSelectAssetNav = (id: string) => {
    if (id === "local") {
      setViewMode("local");
      return;
    }
    if (viewMode !== "browse") {
      setViewMode("browse");
      setPendingJumpId(id);
    } else {
      jumpToStock(id);
    }
  };
  const locations = useMemo(() => folderLocations(library.state === "available" ? library.root.folders : []), [library]);
  const current = locations.find(({ folder }) => folder.id === folderId);
  const activeFolder = current?.folder.id ?? null;
  const currentFolders = useMemo(() => current?.folder.folders ?? (library.state === "available" ? library.root.folders : []),
    [current, library]);
  const items = useMemo(() => {
    const folders = search ? [] : filterLibraryFolders(currentFolders, media.entries, filter);
    const assigned = library.state === "available" ? new Set((current?.folder.assets ?? library.root.assets).map(asset => asset.path)) : undefined;
    const listedMedia = media.entries.filter(entry => search ? mediaFileLabel(entry).toLocaleLowerCase().includes(search)
      : assigned === undefined || assigned.has(entry.id));
    const present = new Set(media.entries.map(entry => entry.id));
    const missing: NleStudioMediaEntry[] = (current?.folder.assets ?? []).filter(asset => !present.has(asset.path)).map(({ path }) => ({
      id: path, name: path.split("/").at(-1)!.replace(/\.media\.json$/u, ""),
      state: "missing", kind: "unknown", diagnostic: t("bin.media.missing", { path }),
    }));
    return arrangeLibraryItems(folders, search ? listedMedia : [...listedMedia, ...missing], filter, sort);
  }, [current, currentFolders, library, media.entries, search, filter, sort, t]);
  const canEdit = !disabled && library.state === "available";
  const selected = useMemo(() => new Set(selection), [selection]);
  const { box: marqueeBox, start: startMarquee, cancel: cancelMarquee } = useMarqueeSelection({
    selection, onSelect: setSelection, targetAttribute: "data-library-entry", exclude: "button",
    disabled: disabled || dialog !== undefined || dragging,
  });
  useEffect(() => cancelMarquee, [cancelMarquee, items, listView]);
  useEffect(() => {
    const bin = libraryElement.current?.closest(".nle-bin");
    const workspace = bin?.closest(".nle-workspace");
    if (!bin || !workspace) return;
    const clearOutside = (event: Event) => {
      if (event.target instanceof Node && !bin.contains(event.target)) {
        setSelection(current => current.length === 0 ? current : []);
      }
    };
    workspace.addEventListener("pointerdown", clearOutside, true);
    return () => workspace.removeEventListener("pointerdown", clearOutside, true);
  }, []);
  useEffect(() => {
    const ids = new Set(items.map(item => item.value.id));
    setSelection(current => current.every(id => ids.has(id)) ? current : current.filter(id => ids.has(id)));
  }, [items]);
  useEffect(() => {
    const nav = breadcrumbs.current;
    if (nav) nav.scrollLeft = nav.scrollWidth;
  }, [activeFolder]);
  const mediaSearchPlaceholder = t("bin.media.searchFilename");
  const emptyMessage = search || filter !== "all" ? t("bin.media.noMatch")
    : activeFolder === null ? t("bin.media.empty") : t("bin.media.folderEmpty");
  const accept = (files: FileList | null) => {
    const selected = files === null ? [] : Array.from(files);
    if (selected.length > 0) onImport(selected, activeFolder);
  };
  const openFolder = (next: string | null) => {
    setFolderId(next);
    setQuery("");
    setSelection([]);
    onOpenFolder();
  };
  const toggleSelection = (id: string) => setSelection(current =>
    current.includes(id) ? current.filter(value => value !== id) : [...current, id]);
  const selectMedia = (entry: NleStudioMediaEntry) => {
    setSelection([entry.id]);
    if (entry.kind === "picture" || entry.kind === "audio" || entry.kind === "audiovisual") {
      onPreview(entry);
    }
  };
  const createFolder = () => {
    const names = new Set(currentFolders.map(folder => folder.name));
    const base = t("bin.media.newFolder");
    let name = base;
    for (let number = 2; names.has(name); number += 1) name = `${base} ${number}`;
    setDialog({ kind: "create", parent: activeFolder, name });
  };
  const remove = (target: LibraryTarget) => {
    if (target.kind === "folder") onEdit({ kind: "folder.remove", folder: target.value.id });
    else onEditMedia({ kind: "asset.remove", asset: { path: target.value.id } });
  };
  if (viewMode === "browse" && stockSections.length > 0) {
    const showHeaders = stockSections.length > 1;
    const hasMatches = stockSections.some(s => s.items.length > 0);
    return <div ref={libraryElement} className="nle-bin-subpanel">
      <BinCategories
        current={stockActiveId}
        dividerAfter={stockSections.length > 0 ? "local" : undefined}
        onSelect={handleSelectAssetNav}
        choices={assetNavChoices}/>
      <div className="nle-bin-main" ref={stockMainRef}>
        <div className="nle-bin-toolbar">
          <label className="nle-preset-search">
            <Search size={14} aria-hidden="true"/>
            <input value={stockQuery} aria-label={t("bin.stock.search")}
              placeholder={t("bin.search")} onChange={event => setStockQuery(event.target.value)}/>
          </label>
          {hasUnresidentStock && (
            <div className="nle-bin-resident-filter" role="group" aria-label={t("bin.filterResidentAria")}>
              <button type="button" aria-pressed={!stockResidentOnly} onClick={() => setStockResidentOnly(false)}>
                {t("bin.all")}
              </button>
              <button type="button" aria-pressed={stockResidentOnly} onClick={() => setStockResidentOnly(true)}>
                {t("bin.downloaded")}
              </button>
            </div>
          )}
        </div>
        {!hasMatches ? (
          <p className="nle-preset-empty">{t("bin.stock.noMatch")}</p>
        ) : (
          stockSections.map(section => section.items.length === 0 ? null : (
            <section key={section.id} ref={registerStockSection(section.id)} className="nle-bin-section">
              {showHeaders && <h4 className="nle-bin-section-title">{section.label}</h4>}
              <div className="nle-preset-grid">{section.items.map(card => {
                const loading = ensuringKeys?.has(card.id) === true;
                const assetTitle = resolveLibraryText(card.title, locale) || globalLibrary?.assets?.[card.asset]?.name || card.asset;
                const poster = card.preview?.poster;
                const dragEntry = stockAssetToDragEntry(card, assetTitle, editRate, locale);
                const placesOnTimeline = card.assetKind === "video" || card.assetKind === "image" || card.assetKind === "audio";
                const actionLabel = card.assetKind === "lut"
                  ? (card.resident ? t("bin.media.applyLut") : t("bin.downloadAndApply"))
                  : placesOnTimeline
                    ? (card.resident ? t("bin.addToTimeline") : t("bin.audio.downloadAndAdd"))
                    : (card.resident ? t("bin.stock.addToProject") : t("bin.stock.downloadToProject"));
                return <article className="nle-preset" key={card.id}>
                  <button type="button" className="nle-preset-card" disabled={disabled}
                    onPointerDown={event => {
                      if (dragEntry !== undefined && event.button === 0) {
                        onBeginDrag(event, dragEntry, () => { if (!loading) onEnsureAsset?.(card); });
                      }
                    }}
                    onClick={event => {
                      if (loading) return;
                      if (dragEntry !== undefined) {
                        if (event.detail === 0) onEnsureAsset?.(card);
                      } else {
                        onEnsureAsset?.(card);
                      }
                    }}>
                    <span className="nle-preset-preview" aria-hidden="true">
                      {poster !== undefined
                        ? <img className="is-ready" src={resolveStudioUrl(poster)} alt="" loading="lazy" decoding="async"/>
                        : <studioIcons.assets size={22}/>}
                      {card.durationSeconds !== undefined && <span className="library-duration">{secondsDuration(card.durationSeconds)}</span>}
                      {!card.resident && !loading && <span className="nle-preset-download"><ArrowDownToLine size={12}/></span>}
                      {loading && <span className="nle-preset-download is-loading"><LoaderCircle size={12} className="nle-spin"/></span>}
                    </span>
                    <span className="nle-preset-name" title={assetTitle}>{assetTitle}</span>
                  </button>
                  <IconButton className="nle-preset-add" label={actionLabel}
                    disabled={disabled || loading} onClick={() => onEnsureAsset?.(card)}>
                    {loading ? <LoaderCircle size={13} className="nle-spin"/> : card.resident ? <Plus size={14}/> : <ArrowDownToLine size={13}/>}
                  </IconButton>
                </article>;
              })}</div>
            </section>
          ))
        )}
      </div>
    </div>;
  }
  return <div ref={libraryElement} className={`project-library library-editor nle-bin-subpanel${dragging ? " import-dragging" : ""}`}
    onDragEnter={event => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); setDragging(true); } }}
    onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
    onDragLeave={event => { const target = event.relatedTarget; if (!(target instanceof Node) || !event.currentTarget.contains(target)) setDragging(false); }}
    onDrop={event => { event.preventDefault(); setDragging(false); if (!disabled) accept(event.dataTransfer.files); }}>
    <BinCategories
      current="local"
      dividerAfter={stockSections.length > 0 ? "local" : undefined}
      onSelect={assetNavChoices.length > 1 ? handleSelectAssetNav : undefined}
      choices={assetNavChoices}/>
    <div className="library-toolbar">
      <input ref={input} type="file" accept="image/*,audio/*,video/*,.cube,.ttf,.otf,.woff,.woff2,.json,.glb,.gltf" multiple hidden
        onChange={event => { accept(event.currentTarget.files); event.currentTarget.value = ""; }}/>
      <button className="button library-import" type="button" disabled={disabled} onClick={() => input.current?.click()}>
        {t("bin.media.import")}
      </button>
      <label className="library-search">
        <Search size={14} aria-hidden="true"/>
        <span className="library-search-field">
          <input value={query} aria-label={t("bin.media.searchAria")} placeholder={mediaSearchPlaceholder} onChange={event => setQuery(event.target.value)}/>
          <span className="library-search-placeholder" aria-hidden="true">{mediaSearchPlaceholder}</span>
        </span>
      </label>
      <LibraryDisplayOptions listView={listView} onToggleView={() => setListView(value => !value)}
        sort={sort} onSort={setSort} filter={filter} onFilter={setFilter}/>
    </div>
    <div className="library-heading">
      <nav className="library-breadcrumb" aria-label={t("bin.media.foldersAria")} ref={breadcrumbs}>
        <button type="button" onClick={() => openFolder(null)} data-media-folder-drop={canEdit ? "" : undefined}
          data-drop-active={folderDrop === null}>{t("bin.all")}</button>
        {current?.trail.map(part => <span key={part.id}><ChevronRight size={12} aria-hidden="true"/>
          <button type="button" onClick={() => openFolder(part.id)} title={part.name}
            data-media-folder-drop={canEdit ? part.id : undefined} data-drop-active={folderDrop === part.id}>{part.name}</button>
        </span>)}
      </nav>
      {library.state === "invalid" && <div className="library-diagnostic" role="status">{library.diagnostic}</div>}
    </div>
    <ContextMenu.Root disabled={!canEdit}>
    <ContextMenu.Trigger render={<div className={`library-grid${listView ? " library-list" : ""}`} tabIndex={-1} onPointerDown={event => {
      if (startMarquee(event)) event.currentTarget.focus({ preventScroll: true });
    }}/>}>
      {items.length === 0 && <div className="library-empty nle-empty">
        <studioIcons.assets size={26}/><span>{dragging ? t("bin.media.dropToImport") : emptyMessage}</span>
      </div>}
      {items.map(item => {
        if (item.kind === "folder") {
          const folder = item.value;
          return <ContextMenu.Root key={folder.id} disabled={!canEdit}>
            <ContextMenu.Trigger render={<button type="button" className={`library-folder library-card-main${selected.has(folder.id) ? " selected" : ""}`}
              aria-label={t("bin.media.openFolder", { name: folder.name })} aria-pressed={selected.has(folder.id)} data-library-entry={folder.id}
              data-media-folder-drop={canEdit ? folder.id : undefined} data-drop-active={folderDrop === folder.id}
              onClick={event => {
                if (event.metaKey || event.ctrlKey) toggleSelection(folder.id);
                else openFolder(folder.id);
              }}/>}>
              <span className="library-thumbnail library-folder-thumbnail" aria-hidden="true"/>
              <span className="library-card-name library-folder-name" title={folder.name}>{folder.name}</span>
            </ContextMenu.Trigger>
            <LibraryItemMenu target={{ kind: "folder", value: folder }} onSelect={setDialog}/>
          </ContextMenu.Root>;
        }
        const entry = item.value;
        const duration = entry.state === "available" && entry.duration !== undefined ? mediaDuration(entry.duration) : undefined;
        const used = added.has(entry.id);
        const label = mediaFileLabel(entry);
        const isAv = entry.kind === "picture" || entry.kind === "audio" || entry.kind === "audiovisual";
        const isLut = entry.kind === "lut";
        const activateEntry = () => {
          if (isLut) onApplyLut?.(entry);
          else if (isAv) onPlace(entry);
        };
        return <ContextMenu.Root key={entry.id} disabled={!canEdit}>
        <ContextMenu.Trigger render={<article className={`library-card${selected.has(entry.id) ? " selected" : ""}`}
          data-library-entry={entry.id} title={entry.diagnostic}/>}>
          <button type="button" className="library-card-main" disabled={disabled || entry.state !== "available"}
            aria-label={[label, duration, used ? t("bin.audio.added") : undefined].filter(Boolean).join(", ")}
            aria-pressed={selected.has(entry.id)}
            onPointerDown={event => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey) return;
              const card = event.currentTarget;
              if (isAv || isLut) {
                onBeginDrag(event, entry, () => {
                  card.focus({ preventScroll: true });
                  selectMedia(entry);
                });
              } else {
                selectMedia(entry);
              }
            }}
            onClick={event => {
              if (event.metaKey || event.ctrlKey) toggleSelection(entry.id);
              else if (event.detail === 0) selectMedia(entry);
            }}
            onDoubleClick={event => { if (!event.metaKey && !event.ctrlKey) activateEntry(); }}>
            <MediaThumbnail entry={entry} strip={listView} mediaGeneration={media.derivedViews ? media.generation : undefined}>
              {used && <span className="library-added">{t("bin.audio.added")}</span>}
              {duration !== undefined && <span className="library-duration">{duration}</span>}
            </MediaThumbnail>
            <MediaCardName name={label} extensionLength={entry.fileExtension?.length ?? 0}/>
          </button>
          {entry.state === "available" && (isAv || isLut) && <span className="library-card-actions">
            <IconButton label={isLut ? t("bin.media.applyLut") : t("bin.audio.addAtPlayhead")}
              disabled={disabled} onClick={activateEntry}><Plus size={14}/></IconButton>
          </span>}
        </ContextMenu.Trigger>
        <LibraryItemMenu target={{ kind: "asset", value: entry }} canRename={entry.adoptedAt !== undefined}
          canRemove={media.removeAssets} onSelect={setDialog}/>
        </ContextMenu.Root>;
      })}
      {marqueeBox && <div className="nle-marquee" style={marqueeBox} aria-hidden="true"/>}
    </ContextMenu.Trigger>
    <ContextMenu.Portal><ContextMenu.Positioner className="dropdown-positioner"><ContextMenu.Popup className="dropdown-content dropdown-menu library-context-menu">
      <ContextMenu.Item className="dropdown-item" onClick={createFolder}>{t("bin.media.newFolder")}</ContextMenu.Item>
    </ContextMenu.Popup></ContextMenu.Positioner></ContextMenu.Portal>
    </ContextMenu.Root>
    {dialog?.kind === "create" && <EditorDialog title={t("bin.media.newFolder")} initialName={dialog.name}
      onClose={() => setDialog(undefined)} onSubmit={name => {
        onEdit({ kind: "folder.create", parent: dialog.parent, name });
        setQuery("");
        setFilter("all");
      }}/>}
    {dialog?.kind === "rename" && <EditorDialog title={dialog.target.kind === "folder" ? t("bin.media.renameFolder") : t("bin.media.renameMedia")}
      initialName={dialog.target.value.name} onClose={() => setDialog(undefined)} onSubmit={name => {
        const { kind, value } = dialog.target;
        if (name === value.name) return;
        if (kind === "folder") onEdit({ kind: "folder.rename", folder: value.id, name });
        else onEditMedia({ kind: "asset.rename", asset: { path: value.id }, displayName: name });
      }}/>}
    {dialog?.kind === "remove" && <AlertDialog.Root defaultOpen onOpenChangeComplete={open => { if (!open) setDialog(undefined); }}>
      <AlertDialog.Portal><AlertDialog.Backdrop className="studio-dialog-backdrop"/>
        <AlertDialog.Popup className="studio-dialog nle-editor-dialog">
          <AlertDialog.Title>{dialog.target.kind === "folder" ? t("bin.media.deleteFolderTitle") : t("bin.media.deleteMediaTitle")}</AlertDialog.Title>
          <AlertDialog.Description>
            {dialog.target.kind === "folder"
              ? t("bin.media.deleteFolderBody", { name: dialog.target.value.name })
              : t("bin.media.deleteMediaBody", { name: dialog.target.value.name })}
          </AlertDialog.Description>
          <footer><AlertDialog.Close className="button">{t("common.cancel")}</AlertDialog.Close>
            <AlertDialog.Close className="button danger" onClick={() => remove(dialog.target)}>{t("common.delete")}</AlertDialog.Close></footer>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>}
  </div>;
}

export function StudioBin({
  tab, catalog, editRate, media, mediaLibrary, globalLibrary, ensuringKeys, usedMedia, disabled, folderDrop,
  onImportMedia, onEditLibrary, onEditMedia, onPlaceMedia, onApplyLutAsset,
  onPreviewMedia, onOpenMediaFolder, onBeginMediaDrag, onBeginPresetDrag,
  processSignals, onActivate, onEnsureGlobalComponent, onEnsureGlobalAsset,
}: {
  readonly tab: BinTab;
  readonly catalog: NleStudioCatalogProjection;
  readonly editRate: TemporalRate;
  readonly media: NleStudioMediaProjection;
  readonly mediaLibrary: NleStudioMediaLibraryProjection;
  readonly globalLibrary?: StudioGlobalLibraryProjection | undefined;
  readonly ensuringKeys?: ReadonlySet<string> | undefined;
  readonly folderDrop: string | null | undefined;
  readonly usedMedia: readonly string[];
  readonly disabled: boolean;
  readonly onImportMedia: (files: readonly File[], folder: string | null) => void;
  readonly onEditLibrary: (change: ProjectMediaLibraryChange) => void;
  readonly onEditMedia: (change: ProjectMediaAssetChange) => void;
  readonly onPlaceMedia: (entry: NleStudioMediaEntry) => void;
  readonly onApplyLutAsset?: ((entry: NleStudioMediaEntry) => void) | undefined;
  readonly onPreviewMedia: (entry: NleStudioMediaEntry) => void;
  readonly onOpenMediaFolder: () => void;
  readonly onBeginPresetDrag: (event: PointerEvent, value: StudioCatalogActivation, onClick?: () => void) => void;
  readonly onBeginMediaDrag: (event: PointerEvent, entry: NleStudioMediaEntry, onClick: () => void) => void;
  readonly processSignals: ProcessSignals | undefined;
  readonly onActivate: (entry: StudioCatalogActivation) => void;
  readonly onEnsureGlobalComponent?: ((card: StudioGlobalLibraryPackageCard) => void) | undefined;
  readonly onEnsureGlobalAsset?: ((card: StudioGlobalLibraryAssetCard) => void) | undefined;
}) {
  if (tab === "assets") return <Assets media={media} library={mediaLibrary} editRate={editRate} globalLibrary={globalLibrary} ensuringKeys={ensuringKeys}
    usedMedia={usedMedia} disabled={disabled} folderDrop={folderDrop}
    onImport={onImportMedia} onEdit={onEditLibrary} onEditMedia={onEditMedia} onPlace={onPlaceMedia} onApplyLut={onApplyLutAsset}
    onPreview={onPreviewMedia} onOpenFolder={onOpenMediaFolder} onBeginDrag={onBeginMediaDrag} onEnsureAsset={onEnsureGlobalAsset}/>;
  if (tab === "audio") return <AudioBin media={media} catalogEntries={catalog.entries} editRate={editRate} globalLibrary={globalLibrary}
    usedMedia={usedMedia} ensuringKeys={ensuringKeys} disabled={disabled}
    onPlaceMedia={onPlaceMedia} onPreviewMedia={onPreviewMedia} onBeginMediaDrag={onBeginMediaDrag} onBeginPresetDrag={onBeginPresetDrag}
    onEnsureAsset={onEnsureGlobalAsset} onEnsureComponent={onEnsureGlobalComponent}
    onActivateProcess={onActivate} processSignals={processSignals}/>;
  return <Browser category={tab} entries={catalog.entries.filter(entry =>
    defaultCatalogTab(entry) === tab && (entry.kind !== "process" || entry.scopes.includes("item")))}
    editRate={editRate}
    componentDiagnostics={catalog.componentDiagnostics}
    globalLibrary={globalLibrary} ensuringKeys={ensuringKeys}
    disabled={disabled} processSignals={processSignals}
    onBeginDrag={onBeginPresetDrag} onActivate={onActivate}
    onEnsureComponent={onEnsureGlobalComponent}/>;
}
