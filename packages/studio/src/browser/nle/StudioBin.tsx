import { mediaFileLabel } from "@hypit/nle/session/shared";
import { ContextMenu } from "@base-ui/react/context-menu";
import { AlertDialog } from "@base-ui/react/alert-dialog";
import type { ProjectMediaAssetChange, ProjectMediaLibraryChange, ProjectMediaLibraryFolder } from "@hypit/media/asset/service";
import { ArrowDownToLine, Check, ChevronRight, LoaderCircle, Plus, Search } from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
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
  canApplyCatalogProcessToStack,
  cardToActivation,
  findAdoptedLibraryAsset,
  libraryAssetPathPrefix,
  residentCardToDragActivation,
  resolveCardAdoptedAssets,
  stockAssetToDragEntry,
  type StudioCatalogActivation,
  type StudioCatalogTab,
} from "./catalogDrag.js";
import { IconButton } from "./common.js";
import { useNleT, type NleMessageKey } from "./i18n.js";
import { MediaThumbnail } from "./MediaThumbnail.js";
import { SourceWaveform } from "./SourceWaveform.js";
import { mediaSeconds } from "../shared/source-preview.js";
import type { BinTab } from "./StudioBinTabs.js";
import { EditorDialog } from "./EditorDialog.js";
import { LibraryDisplayOptions } from "./LibraryDisplayOptions.js";
import { arrangeLibraryItems, filterLibraryFolders, type LibraryFilter, type LibrarySort } from "./library-media.js";
import { useMarqueeSelection } from "./useMarqueeSelection.js";
import {
  resolveLibraryText,
  useNleClient,
  type StudioGlobalLibraryAssetCard,
  type StudioGlobalLibraryPackageCard,
  type StudioGlobalLibraryProjection,
} from "./api.js";
import { studioIcons } from "./studio-icons.js";

type ProcessSignals = {
  readonly picture: boolean;
  readonly pictureAdjust?: boolean;
  readonly pictureAny?: boolean;
  readonly pictureStack?: boolean;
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
  return <span className="nle-bin-card-name" title={name}>
    <span className="nle-bin-card-name-prefix">{name.slice(0, suffix)}</span>
    <span className="nle-bin-card-name-suffix">{name.slice(suffix)}</span>
  </span>;
}

type BinCardAction = {
  readonly state: "download" | "loading" | "ready" | "added";
  readonly label: string;
  readonly disabled?: boolean | undefined;
  readonly onClick: () => void;
};

/** Single unified card primitive across all 9 Studio Bin tabs (CSS Grid subgrid, zero magic offsets). */
function BinCard({
  selected = false,
  draggable = true,
  disabled = false,
  ariaLabel,
  ariaPressed,
  title,
  dataLibraryEntry,
  asContextTrigger = false,
  badge,
  duration,
  media,
  renderThumb,
  name,
  action,
  onPointerEnter,
  onPointerLeave,
  onPointerCancel,
  onPointerDown,
  onClick,
  onDoubleClick,
}: {
  readonly selected?: boolean;
  readonly draggable?: boolean;
  readonly disabled?: boolean;
  readonly ariaLabel?: string | undefined;
  readonly ariaPressed?: boolean | undefined;
  readonly title?: string | undefined;
  readonly dataLibraryEntry?: string | undefined;
  readonly asContextTrigger?: boolean;
  readonly badge?: string | undefined;
  readonly duration?: string | undefined;
  readonly media?: ReactNode;
  readonly renderThumb?: ((overlays: ReactNode) => ReactNode) | undefined;
  readonly name: ReactNode;
  readonly action?: BinCardAction | undefined;
  readonly onPointerEnter?: ((event: PointerEvent<HTMLButtonElement>) => void) | undefined;
  readonly onPointerLeave?: (() => void) | undefined;
  readonly onPointerCancel?: (() => void) | undefined;
  readonly onPointerDown?: ((event: PointerEvent<HTMLButtonElement>) => void) | undefined;
  readonly onClick?: ((event: MouseEvent<HTMLButtonElement>) => void) | undefined;
  readonly onDoubleClick?: ((event: MouseEvent<HTMLButtonElement>) => void) | undefined;
}) {
  const overlays = (
    <>
      {badge !== undefined && <span className="nle-bin-chip nle-bin-chip-added">{badge}</span>}
      {duration !== undefined && <span className="nle-bin-chip nle-bin-chip-duration">{duration}</span>}
    </>
  );
  const thumb = renderThumb !== undefined
    ? renderThumb(overlays)
    : <span className="nle-bin-thumb" aria-hidden="true">{media}{overlays}</span>;
  const content = (
    <>
      <button
        type="button"
        className="nle-bin-card-body"
        disabled={disabled}
        data-draggable={draggable ? "true" : "false"}
        aria-label={ariaLabel}
        aria-pressed={ariaPressed}
        title={title}
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
        onPointerCancel={onPointerCancel}
        onPointerDown={onPointerDown}
        onClick={onClick}
        onDoubleClick={onDoubleClick}
      >
        {thumb}
        {name}
      </button>
      {action !== undefined && (
        <IconButton
          className="nle-bin-card-action"
          data-state={action.state}
          label={action.label}
          disabled={action.disabled === true || action.state === "loading"}
          onClick={action.onClick}
        >
          {action.state === "loading" ? <LoaderCircle size={13} className="nle-spin"/>
            : action.state === "download" ? <ArrowDownToLine size={13}/>
              : action.state === "added" ? <Check size={13}/>
                : <Plus size={14}/>}
        </IconButton>
      )}
    </>
  );
  const rootProps = {
    className: "nle-bin-card",
    "data-selected": selected ? "true" : undefined,
    "data-library-entry": dataLibraryEntry,
    title,
  } as const;
  if (asContextTrigger) {
    return <ContextMenu.Trigger render={<article {...rootProps}/>}>{content}</ContextMenu.Trigger>;
  }
  return <article {...rootProps}>{content}</article>;
}

function BinCategories({ choices, current, onSelect, dividerAfter }: {
  readonly choices: readonly { readonly id: string; readonly label: string }[];
  readonly current: string;
  readonly onSelect?: ((id: string) => void) | undefined;
  readonly dividerAfter?: string | undefined;
}) {
  const t = useNleT();
  const syncOverflowTitle = (element: HTMLElement, label: string) => {
    element.title = element.scrollWidth > element.clientWidth ? label : "";
  };

  return <nav className="nle-bin-categories" aria-label={t("bin.categoriesAria")}>
    {choices.map(({ id, label }) => (
      <Fragment key={id}>
        {onSelect === undefined
          ? <span aria-current={id === current ? "page" : undefined}
              onPointerEnter={event => syncOverflowTitle(event.currentTarget, label)}>{label}</span>
          : <button type="button" aria-current={id === current ? "page" : undefined}
              onPointerEnter={event => syncOverflowTitle(event.currentTarget, label)}
              onFocus={event => syncOverflowTitle(event.currentTarget, label)}
              onClick={() => onSelect(id)}>{label}</button>}
        {dividerAfter === id && <div className="nle-bin-categories-divider" aria-hidden="true"/>}
      </Fragment>
    ))}
  </nav>;
}

const defaultCategoryLabelKeys: Readonly<Record<StudioCatalogTab, NleMessageKey>> = {
  component: "bin.tab.component",
  text: "bin.tab.text",
  sticker: "bin.tab.sticker",
  filter: "bin.tab.filter",
  effect: "bin.tab.effect",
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
  const client = useNleClient();
  const [playing, setPlaying] = useState(false);
  return <video className={`nle-bin-media${playing ? " is-playing" : ""}`} src={client.resolveUrl(source)} autoPlay muted loop playsInline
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
  /** Defined whenever the card is locally resident and compatible (either already adopted or ready to adopt on drop). */
  readonly dragActivation?: StudioCatalogActivation;
  readonly card?: StudioGlobalLibraryPackageCard;
};

function CatalogCard({ item, disabled, unavailable, loading, action, onBeginDrag, onActivate, onEnsure, onDownload }: {
  readonly item: UnifiedCatalogCardItem;
  readonly disabled: boolean;
  readonly unavailable: boolean;
  readonly loading: boolean;
  readonly action?: BinCardAction | undefined;
  readonly onBeginDrag: (event: PointerEvent, entry: StudioCatalogActivation, onClick?: () => void) => void;
  readonly onActivate: (entry: StudioCatalogActivation) => void;
  readonly onEnsure?: ((card: StudioGlobalLibraryPackageCard) => void) | undefined;
  readonly onDownload?: ((cardId: string) => void) | undefined;
}) {
  const t = useNleT();
  const client = useNleClient();
  const fallbackIconKey = (() => {
    const medium = item.activation?.kind === "process" ? item.activation.medium : item.card?.medium;
    if (medium === "audio") return "audio";
    if (item.isLocal && item.activation !== undefined) {
      switch (item.activation.kind) {
        case "component":
          return item.activation.timeline === "text" ? "text" : item.activation.timeline === "stamp" ? "sticker" : "component";
        case "process":
          return item.activation.temporal ? "animation" : "effect";
        case "transition":
          return "transition";
      }
    }
    return item.category;
  })();
  const Icon = studioIcons[fallbackIconKey] ?? studioIcons.component;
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
    if (!item.resident) {
      if (item.card !== undefined) onDownload?.(item.card.id);
      return;
    }
    if (item.activation !== undefined) onActivate(item.activation);
    else if (item.card !== undefined) onEnsure?.(item.card);
  };
  return <BinCard
    disabled={disabled || loading || incompatible}
    draggable={item.dragActivation !== undefined && !incompatible}
    title={incompatible ? t("bin.incompatibleEngine") : undefined}
    action={action}
    onPointerEnter={event => {
      if (motion !== undefined && event.pointerType === "mouse" && event.buttons === 0
        && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) setHovered(true);
    }}
    onPointerLeave={stopPreview}
    onPointerCancel={stopPreview}
    onPointerDown={event => {
      stopPreview();
      if (item.dragActivation !== undefined && !incompatible) {
        onBeginDrag(event, item.dragActivation, invoke);
      }
    }}
    onClick={event => {
      if (loading || incompatible) return;
      if (item.dragActivation !== undefined) {
        if (event.detail === 0) invoke();
      } else {
        invoke();
      }
    }}
    media={<>
      {(poster === undefined || readyPoster !== poster) && <Icon size={22}/>}
      {poster !== undefined && <img key={poster} className={`nle-bin-media${readyPoster === poster ? " is-ready" : ""}`}
        src={client.resolveUrl(poster)} alt="" loading="lazy" decoding="async"
        onLoad={() => setReadyPoster(poster)} onError={() => setReadyPoster(undefined)}/>}
      {playMotion && motion !== undefined && <CatalogMotionPreview key={motion} source={motion}/>}
    </>}
    name={<span className="nle-bin-card-name nle-bin-card-name-plain" title={item.title}>{item.title}</span>}
  />;
}

function isProjectLocalPackage(packageName: string, globalPackages: ReadonlySet<string>): boolean {
  if (packageName.startsWith("local/")) return true;
  if (globalPackages.size > 0 && !globalPackages.has(packageName)) return true;
  return false;
}

function Browser({
  category, entries, mediaEntries, editRate, componentDiagnostics, globalLibrary, ensuringKey,
  onActivate, onEnsureComponent, onDownloadGlobalCard, disabled, onBeginDrag, processSignals,
}: {
  readonly category: StudioCatalogTab;
  readonly editRate: TemporalRate;
  readonly disabled: boolean;
  readonly onBeginDrag: (event: PointerEvent, entry: StudioCatalogActivation, onClick?: () => void) => void;
  readonly entries: readonly NleStudioCatalogEntry[];
  readonly mediaEntries: readonly NleStudioMediaEntry[];
  readonly componentDiagnostics?: NleStudioCatalogProjection["componentDiagnostics"] | undefined;
  readonly globalLibrary?: StudioGlobalLibraryProjection | undefined;
  readonly ensuringKey?: string | undefined;
  readonly processSignals: ProcessSignals | undefined;
  readonly onActivate: (entry: StudioCatalogActivation) => void;
  readonly onEnsureComponent?: ((card: StudioGlobalLibraryPackageCard) => void) | undefined;
  readonly onDownloadGlobalCard?: ((cardId: string, onDownloaded?: () => void) => void) | undefined;
}) {
  const t = useNleT();
  const locale = useLocale();
  const [query, setQuery] = useState("");
  const mainRef = useRef<HTMLDivElement>(null);

  const globalCardsForCategory = useMemo(
    () => (globalLibrary?.cards ?? []).filter((card): card is StudioGlobalLibraryPackageCard =>
      card.kind !== "asset" && card.category === category),
    [globalLibrary, category],
  );
  const globalPackageSet = useMemo(
    () => new Set(Object.keys(globalLibrary?.packages ?? {})),
    [globalLibrary],
  );

  // Project-local offerings all appear under the `component` tab (`自定义`); curated tabs display `catalog/index.json` `cards[]` strictly in curated order.
  const sections = useMemo(() => {
    const localItems: UnifiedCatalogCardItem[] = [];
    const activeByOffering = new Map<string, NleStudioCatalogEntry>();

    for (const active of entries) {
      if (isProjectLocalPackage(active.package, globalPackageSet)) {
        if (category === "component") {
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
        }
      } else {
        activeByOffering.set(`${active.package}#${active.offering}`, active);
      }
    }

    // Curated shelf renders strictly in `catalog/index.json` `cards[]` order; downloading never reorders cards.
    const libraryList: UnifiedCatalogCardItem[] = [];
    if (globalCardsForCategory.length > 0) {
      for (const card of globalCardsForCategory) {
        const active = activeByOffering.get(`${card.package}#${card.offering}`);
        const companions = resolveCardAdoptedAssets(card, mediaEntries);
        const resolvedTitle = resolveLibraryText(card.title, locale) || active?.title || card.offering;
        const activation: StudioCatalogActivation | undefined = active !== undefined && companions.allResolved
          ? cardToActivation(active, card, locale, companions.resolved)
          : undefined;
        const resident = card.resident || activation !== undefined;
        const incompatible = card.incompatible === true && active === undefined;
        const dragActivation: StudioCatalogActivation | undefined = activation
          ?? (resident && !incompatible ? residentCardToDragActivation(card, editRate, locale) : undefined);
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
    } else if (globalLibrary === undefined && category === "component") {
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
    const matchItem = (item: UnifiedCatalogCardItem) =>
      search === ""
        || item.title.toLocaleLowerCase().includes(search)
        || (item.card?.tags?.some(tag => tag.toLocaleLowerCase().includes(search)) === true);

    const built: { readonly id: string; readonly label: string; readonly isLocal: boolean; readonly items: readonly UnifiedCatalogCardItem[] }[] = [];
    const showLocal = localItems.length > 0 || (category === "component" && (componentDiagnostics?.length ?? 0) > 0);
    if (showLocal) {
      const filteredLocal = localItems.filter(matchItem);
      if (filteredLocal.length > 0 || (search === "" && (componentDiagnostics?.length ?? 0) > 0)) {
        built.push({ id: "custom", label: t("bin.custom"), isLocal: true, items: filteredLocal });
      }
    }

    const curatedSubs = globalLibrary?.subcategories?.[category];
    const declaredSubs: readonly { readonly id: string; readonly label: string }[] =
      (curatedSubs ?? []).map(sub => ({ id: sub.id, label: resolveLibraryText(sub.label, locale) || sub.id }));

    const assigned = new Set<string>();
    for (const choice of declaredSubs) {
      const groupItems = libraryList.filter(item => item.subcategories.includes(choice.id) && matchItem(item));
      if (groupItems.length > 0) {
        for (const item of groupItems) assigned.add(item.key);
        built.push({ id: `sub:${choice.id}`, label: choice.label, isLocal: false, items: groupItems });
      }
    }

    const remaining = libraryList.filter(item => !assigned.has(item.key) && matchItem(item));
    if (remaining.length > 0) {
      const defaultLabel = t(defaultCategoryLabelKeys[category] ?? "bin.general");
      const fallbackLabel = declaredSubs.length > 0 ? t("bin.other") : defaultLabel;
      built.push({ id: "default", label: fallbackLabel, isLocal: false, items: remaining });
    }

    return built;
  }, [entries, mediaEntries, editRate, globalCardsForCategory, globalLibrary, globalPackageSet, category, componentDiagnostics, query, locale, t]);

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
      </div>
      {sections.length === 0 ? <p className="nle-preset-empty">{search
        ? t("bin.noMatchingOfferings") : t("bin.noOfferings")}</p>
        : sections.map(section => (
          <section key={section.id} ref={registerSection(section.id)} className="nle-bin-section">
            {showSectionHeaders && <h4 className="nle-bin-section-title">{section.label}</h4>}
            {section.items.length > 0 && <div className="nle-preset-grid">{section.items.map(item => {
              const entryKind = item.activation?.kind ?? item.card?.kind;
              const isProcess = entryKind === "process";
              const medium = item.activation?.kind === "process" ? item.activation.medium : (item.card?.medium ?? "picture");
              const scopes = item.activation?.kind === "process"
                ? item.activation.scopes
                : (item.card?.scopes ?? (medium === "audio" ? (["item", "track", "bus"] as const) : (["item"] as const)));
              const canAdjust = isProcess && medium === "picture" && scopes.includes("adjust");
              const canApplyItem = isProcess && (
                medium === "audio"
                  ? (scopes.includes("item") && processSignals?.audio === true)
                  : (scopes.includes("item") && scopes.includes("adjust") && processSignals?.pictureAny === true)
                    || (scopes.includes("item") && processSignals?.picture === true)
                    || (scopes.includes("adjust") && processSignals?.pictureAdjust === true)
              );
              const canApplyStack = processSignals?.pictureStack === true
                && canApplyCatalogProcessToStack(item.activation, item.card);
              const canApplyTrack = isProcess && medium === "audio" && scopes.includes("track") && processSignals?.audioTrack === true;
              const canApplyBus = isProcess && medium === "audio" && scopes.includes("bus") && processSignals?.audioBus === true;
              const canApplyProcess = canAdjust || canApplyItem || canApplyStack || canApplyTrack || canApplyBus;
              const incompatible = item.incompatible === true;
              const unavailable = disabled || incompatible || (item.resident && isProcess && !canApplyProcess);
              const loading = ensuringKey === item.key;
              const actionLabel = incompatible
                ? t("bin.incompatibleEngine")
                : !item.resident
                  ? t("bin.download")
                  : isProcess
                    ? (canApplyItem
                      ? t("bin.applyToSelected")
                      : canApplyStack
                        ? t("bin.stack.applyToStack")
                        : canAdjust
                          ? t("bin.addToTimeline")
                          : canApplyTrack
                            ? t("bin.audio.applyToTrack")
                            : canApplyBus && processSignals?.audioBusName !== undefined
                              ? t("bin.audio.applyToBus", { name: processSignals.audioBusName })
                              : medium === "audio" ? t("bin.audio.applyToTarget") : t("bin.applyToSelected"))
                    : entryKind === "transition"
                      ? t("bin.applyTransition")
                      : t("bin.addToTimeline");
              return <CatalogCard key={item.key} item={item} disabled={disabled} unavailable={unavailable} loading={loading}
                action={incompatible ? undefined : {
                  state: loading ? "loading" : item.resident ? "ready" : "download",
                  label: actionLabel,
                  disabled: unavailable || loading,
                  onClick: () => {
                    if (loading || unavailable || incompatible) return;
                    if (!item.resident) {
                      if (item.card !== undefined) onDownloadGlobalCard?.(item.card.id);
                    } else if (item.activation !== undefined) {
                      onActivate(item.activation);
                    } else if (item.card !== undefined) {
                      onEnsureComponent?.(item.card);
                    }
                  },
                }}
                onBeginDrag={onBeginDrag} onActivate={onActivate} onEnsure={onEnsureComponent}
                onDownload={onDownloadGlobalCard}/>;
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
  media, library, editRate, globalLibrary, ensuringKey, usedMedia, disabled,
  activePreviewMediaId, activePreviewCardId,
  onPlaceMedia, onPreviewMedia, onPreviewLibraryAsset, onBeginMediaDrag,
  onEnsureAsset, onDownloadGlobalCard,
}: {
  readonly media: NleStudioMediaProjection;
  readonly library: NleStudioMediaLibraryProjection;
  readonly editRate: TemporalRate;
  readonly globalLibrary?: StudioGlobalLibraryProjection | undefined;
  readonly ensuringKey?: string | undefined;
  readonly usedMedia: readonly string[];
  readonly disabled: boolean;
  readonly activePreviewMediaId?: string | undefined;
  readonly activePreviewCardId?: string | undefined;
  readonly onPlaceMedia: (entry: NleStudioMediaEntry) => void;
  readonly onPreviewMedia: (entry: NleStudioMediaEntry) => void;
  readonly onPreviewLibraryAsset?: ((card: StudioGlobalLibraryAssetCard) => void) | undefined;
  readonly onBeginMediaDrag: (event: PointerEvent, entry: NleStudioMediaEntry, onClick: () => void) => void;
  readonly onEnsureAsset?: ((card: StudioGlobalLibraryAssetCard) => void) | undefined;
  readonly onDownloadGlobalCard?: ((cardId: string, onDownloaded?: () => void) => void) | undefined;
}) {
  const t = useNleT();
  const client = useNleClient();
  const locale = useLocale();
  const [query, setQuery] = useState("");
  const mainRef = useRef<HTMLDivElement>(null);
  const added = useMemo(() => new Set(usedMedia), [usedMedia]);
  const search = query.trim().toLocaleLowerCase();

  const allGlobalAudioCards = useMemo(
    () => (globalLibrary?.cards ?? []).filter((card): card is StudioGlobalLibraryAssetCard =>
      card.kind === "asset" && card.category === "audio"),
    [globalLibrary],
  );
  const globalAudioPrefixes = useMemo(
    () => allGlobalAudioCards.map(card => libraryAssetPathPrefix(card.asset)),
    [allGlobalAudioCards],
  );
  const projectAudio = useMemo(
    () => media.entries.filter(entry =>
      entry.kind === "audio"
      && !globalAudioPrefixes.some(prefix => entry.id.startsWith(prefix))
      && mediaFileLabel(entry).toLocaleLowerCase().includes(search)),
    [media.entries, globalAudioPrefixes, search],
  );
  const canvasFolderPaths = useMemo(() => {
    const paths = new Set<string>();
    if (library.state !== "available") return paths;
    const collect = (folder: ProjectMediaLibraryFolder) => {
      for (const asset of folder.assets) paths.add(asset.path);
      for (const child of folder.folders) collect(child);
    };
    for (const folder of library.root.folders) {
      if (folder.name === "Canvas") collect(folder);
    }
    return paths;
  }, [library]);
  const importedAudio = useMemo(
    () => projectAudio.filter(entry => !canvasFolderPaths.has(entry.id)),
    [projectAudio, canvasFolderPaths],
  );
  const canvasAudio = useMemo(
    () => projectAudio.filter(entry => canvasFolderPaths.has(entry.id)),
    [projectAudio, canvasFolderPaths],
  );

  type AudioSection =
    | { readonly kind: "local"; readonly id: string; readonly label: string; readonly items: readonly NleStudioMediaEntry[] }
    | { readonly kind: "stock"; readonly id: string; readonly label: string; readonly items: readonly StudioGlobalLibraryAssetCard[] };

  const audioSections = useMemo((): readonly AudioSection[] => {
    const list: AudioSection[] = [];
    if (importedAudio.length > 0) {
      list.push({ kind: "local", id: "local", label: t("bin.media.import"), items: importedAudio });
    }
    if (canvasAudio.length > 0) {
      list.push({ kind: "local", id: "canvas", label: t("bin.audio.canvas"), items: canvasAudio });
    }

    const matchStock = (card: StudioGlobalLibraryAssetCard) =>
      search === ""
        || resolveLibraryText(card.title, locale).toLocaleLowerCase().includes(search)
        || (card.tags?.some(tag => tag.toLocaleLowerCase().includes(search)) === true);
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
    return list;
  }, [importedAudio, canvasAudio, allGlobalAudioCards, globalLibrary, search, locale, t]);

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
                const isSelected = activePreviewMediaId === entry.id;
                return <BinCard
                  key={entry.id}
                  selected={isSelected}
                  draggable={entry.state === "available"}
                  disabled={disabled || entry.state !== "available"}
                  ariaPressed={isSelected}
                  badge={used ? t("bin.audio.added") : undefined}
                  duration={duration}
                  onPointerDown={event => {
                    if (event.button !== 0) return;
                    onBeginMediaDrag(event, entry, () => onPreviewMedia(entry));
                  }}
                  onClick={event => {
                    if (event.detail === 0) onPreviewMedia(entry);
                  }}
                  onDoubleClick={() => onPlaceMedia(entry)}
                  renderThumb={overlays => (
                    <MediaThumbnail entry={entry} mediaGeneration={media.derivedViews ? media.generation : undefined}>
                      {overlays}
                    </MediaThumbnail>
                  )}
                  name={<MediaCardName name={label} extensionLength={entry.fileExtension?.length ?? 0}/>}
                  action={entry.state === "available" ? {
                    state: "ready",
                    label: t("bin.audio.addAtPlayhead"),
                    disabled,
                    onClick: () => onPlaceMedia(entry),
                  } : undefined}
                />;
              })}</div>
            </section>;
          }
          return <section key={section.id} ref={registerSection(section.id)} className="nle-bin-section">
            {showSectionHeaders && <h4 className="nle-bin-section-title">{section.label}</h4>}
            <div className="nle-preset-grid">{section.items.map(card => {
              const loading = ensuringKey === card.id;
              const adopted = findAdoptedLibraryAsset(media.entries, card.asset);
              const ready = card.resident || adopted !== undefined;
              const used = adopted !== undefined && added.has(adopted.id);
              const isSelected = ready && (
                activePreviewCardId === card.id
                || (adopted !== undefined && activePreviewMediaId === adopted.id)
              );
              const assetTitle = resolveLibraryText(card.title, locale) || globalLibrary?.assets?.[card.asset]?.name || card.asset;
              const dragEntry = ready ? (adopted ?? stockAssetToDragEntry(card, assetTitle, editRate, locale)) : undefined;
              const durationLabel = adopted?.state === "available" && adopted.duration !== undefined
                ? mediaDuration(adopted.duration)
                : card.durationSeconds !== undefined ? secondsDuration(card.durationSeconds) : undefined;
              const previewOrDownload = () => {
                if (loading) return;
                if (!ready) {
                  onDownloadGlobalCard?.(card.id, () => onPreviewLibraryAsset?.(card));
                  return;
                }
                if (adopted !== undefined && adopted.state === "available") onPreviewMedia(adopted);
                else onPreviewLibraryAsset?.(card);
              };
              const placeStock = () => {
                if (loading || !ready) return;
                if (adopted !== undefined) onPlaceMedia(adopted);
                else onEnsureAsset?.(card);
              };
              return <BinCard
                key={card.id}
                selected={isSelected}
                draggable={dragEntry !== undefined}
                disabled={disabled || loading}
                ariaPressed={isSelected}
                badge={used ? t("bin.audio.added") : undefined}
                duration={durationLabel}
                onPointerDown={event => {
                  if (dragEntry !== undefined && event.button === 0) {
                    onBeginMediaDrag(event, dragEntry, previewOrDownload);
                  }
                }}
                onClick={event => {
                  if (loading) return;
                  if (dragEntry !== undefined) {
                    if (event.detail === 0) previewOrDownload();
                  } else {
                    previewOrDownload();
                  }
                }}
                onDoubleClick={() => { if (ready) placeStock(); }}
                media={adopted !== undefined && adopted.state === "available" && adopted.duration !== undefined ? (
                  <SourceWaveform
                    source={{
                      projectId: client.projectId,
                      media: adopted.id,
                      generation: media.derivedViews ? media.generation : undefined,
                      version: adopted.audioVersion,
                    }}
                    duration={mediaSeconds(adopted.duration)}
                    placeholder={<studioIcons.audio size={22}/>}
                  />
                ) : (
                  <studioIcons.audio size={22}/>
                )}
                name={<span className="nle-bin-card-name nle-bin-card-name-plain" title={assetTitle}>{assetTitle}</span>}
                action={{
                  state: loading ? "loading" : ready ? "ready" : "download",
                  label: ready ? t("bin.addToTimeline") : t("bin.download"),
                  disabled: disabled || loading,
                  onClick: () => {
                    if (loading) return;
                    if (!ready) onDownloadGlobalCard?.(card.id);
                    else placeStock();
                  },
                }}
              />;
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
  media, library, editRate, globalLibrary, ensuringKey, usedMedia, disabled, folderDrop,
  activePreviewMediaId, activePreviewCardId,
  onImport, onEdit, onEditMedia, onPlace, onApplyLut, onPreview, onPreviewLibraryAsset, onOpenFolder, onBeginDrag, onEnsureAsset, onDownloadGlobalCard,
}: {
  readonly media: NleStudioMediaProjection;
  readonly library: NleStudioMediaLibraryProjection;
  readonly editRate: TemporalRate;
  readonly globalLibrary?: StudioGlobalLibraryProjection | undefined;
  readonly ensuringKey?: string | undefined;
  readonly usedMedia: readonly string[];
  readonly disabled: boolean;
  readonly folderDrop: string | null | undefined;
  readonly activePreviewMediaId?: string | undefined;
  readonly activePreviewCardId?: string | undefined;
  readonly onImport: (files: readonly File[], folder: string | null) => void;
  readonly onEdit: (change: ProjectMediaLibraryChange) => void;
  readonly onEditMedia: (change: ProjectMediaAssetChange) => void;
  readonly onPlace: (entry: NleStudioMediaEntry) => void;
  readonly onApplyLut?: ((entry: NleStudioMediaEntry) => void) | undefined;
  readonly onPreview: (entry: NleStudioMediaEntry) => void;
  readonly onPreviewLibraryAsset?: ((card: StudioGlobalLibraryAssetCard) => void) | undefined;
  readonly onOpenFolder: () => void;
  readonly onBeginDrag: (event: PointerEvent, entry: NleStudioMediaEntry, onClick: () => void) => void;
  readonly onEnsureAsset?: ((card: StudioGlobalLibraryAssetCard) => void) | undefined;
  readonly onDownloadGlobalCard?: ((cardId: string, onDownloaded?: () => void) => void) | undefined;
}) {
  const [viewMode, setViewMode] = useState<"local" | "browse">("local");
  const [pendingJumpId, setPendingJumpId] = useState<string | null>(null);
  const [stockQuery, setStockQuery] = useState("");
  const stockMainRef = useRef<HTMLDivElement>(null);
  const t = useNleT();
  const client = useNleClient();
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
  const stockSections = useMemo(() => {
    const stockSearch = stockQuery.trim().toLocaleLowerCase();
    const nonAudio = (globalLibrary?.cards ?? []).filter((card): card is StudioGlobalLibraryAssetCard =>
      card.kind === "asset" && card.category === "asset");
    const matchCard = (card: StudioGlobalLibraryAssetCard) =>
      stockSearch === ""
        || resolveLibraryText(card.title, locale).toLocaleLowerCase().includes(stockSearch)
        || (card.tags?.some(tag => tag.toLocaleLowerCase().includes(stockSearch)) === true);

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
    return sections;
  }, [globalLibrary, locale, stockQuery, t]);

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
        </div>
        {!hasMatches ? (
          <p className="nle-preset-empty">{t("bin.stock.noMatch")}</p>
        ) : (
          stockSections.map(section => section.items.length === 0 ? null : (
            <section key={section.id} ref={registerStockSection(section.id)} className="nle-bin-section">
              {showHeaders && <h4 className="nle-bin-section-title">{section.label}</h4>}
              <div className="nle-preset-grid">{section.items.map(card => {
                const loading = ensuringKey === card.id;
                const adopted = findAdoptedLibraryAsset(media.entries, card.asset);
                const ready = card.resident || adopted !== undefined;
                const assetTitle = resolveLibraryText(card.title, locale) || globalLibrary?.assets?.[card.asset]?.name || card.asset;
                const poster = card.preview?.poster;
                const placesOnTimeline = card.assetKind === "video" || card.assetKind === "image" || card.assetKind === "audio";
                const previewable = placesOnTimeline;
                const isLut = card.assetKind === "lut";
                const isProductionOnly = !placesOnTimeline && !isLut;
                const alreadyInProjectOnly = isProductionOnly && adopted !== undefined;
                const used = adopted !== undefined && added.has(adopted.id);
                const isSelected = ready && previewable && (
                  activePreviewCardId === card.id
                  || (adopted !== undefined && activePreviewMediaId === adopted.id)
                );
                const dragEntry = ready && (placesOnTimeline || isLut)
                  ? (adopted ?? stockAssetToDragEntry(card, assetTitle, editRate, locale))
                  : undefined;
                const actionLabel = !ready
                  ? t("bin.download")
                  : isLut
                    ? t("bin.media.applyLut")
                    : placesOnTimeline
                      ? t("bin.addToTimeline")
                      : alreadyInProjectOnly
                        ? t("bin.audio.added")
                        : t("bin.stock.addToProject");
                const placeAsset = () => {
                  if (loading || !ready || alreadyInProjectOnly) return;
                  if (adopted !== undefined) {
                    if (isLut) onApplyLut?.(adopted);
                    else if (placesOnTimeline) onPlace(adopted);
                  } else {
                    onEnsureAsset?.(card);
                  }
                };
                const clickAsset = () => {
                  if (loading) return;
                  if (!ready) {
                    onDownloadGlobalCard?.(card.id, previewable ? () => onPreviewLibraryAsset?.(card) : undefined);
                    return;
                  }
                  if (previewable) {
                    if (adopted !== undefined && adopted.state === "available") onPreview(adopted);
                    else onPreviewLibraryAsset?.(card);
                    return;
                  }
                  placeAsset();
                };
                return <BinCard
                  key={card.id}
                  selected={isSelected}
                  draggable={dragEntry !== undefined}
                  disabled={disabled || loading}
                  ariaPressed={previewable ? isSelected : undefined}
                  badge={used ? t("bin.audio.added") : undefined}
                  duration={card.durationSeconds !== undefined ? secondsDuration(card.durationSeconds) : undefined}
                  onPointerDown={event => {
                    if (dragEntry !== undefined && event.button === 0) {
                      onBeginDrag(event, dragEntry, clickAsset);
                    }
                  }}
                  onClick={event => {
                    if (loading || (!previewable && alreadyInProjectOnly)) return;
                    if (dragEntry !== undefined) {
                      if (event.detail === 0) clickAsset();
                    } else {
                      clickAsset();
                    }
                  }}
                  onDoubleClick={() => { if (ready && previewable) placeAsset(); }}
                  media={poster !== undefined
                    ? <img className="nle-bin-media is-ready" src={client.resolveUrl(poster)} alt="" loading="lazy" decoding="async"/>
                    : <studioIcons.assets size={22}/>}
                  name={<span className="nle-bin-card-name nle-bin-card-name-plain" title={assetTitle}>{assetTitle}</span>}
                  action={{
                    state: loading ? "loading" : !ready ? "download" : alreadyInProjectOnly ? "added" : "ready",
                    label: actionLabel,
                    disabled: disabled || loading || alreadyInProjectOnly,
                    onClick: () => {
                      if (loading || alreadyInProjectOnly) return;
                      if (!ready) onDownloadGlobalCard?.(card.id);
                      else placeAsset();
                    },
                  }}
                />;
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
            <ContextMenu.Trigger render={<button type="button" className="library-folder"
              data-selected={selected.has(folder.id) ? "true" : undefined}
              aria-label={t("bin.media.openFolder", { name: folder.name })} aria-pressed={selected.has(folder.id)} data-library-entry={folder.id}
              data-media-folder-drop={canEdit ? folder.id : undefined} data-drop-active={folderDrop === folder.id}
              onClick={event => {
                if (event.metaKey || event.ctrlKey) toggleSelection(folder.id);
                else openFolder(folder.id);
              }}/>}>
              <span className="nle-bin-thumb library-folder-thumbnail" aria-hidden="true"/>
              <span className="nle-bin-card-name library-folder-name" title={folder.name}>{folder.name}</span>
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
          <BinCard
            asContextTrigger
            selected={selected.has(entry.id)}
            draggable={entry.state === "available"}
            disabled={disabled || entry.state !== "available"}
            dataLibraryEntry={entry.id}
            title={entry.diagnostic}
            ariaLabel={[label, duration, used ? t("bin.audio.added") : undefined].filter(Boolean).join(", ")}
            ariaPressed={selected.has(entry.id)}
            badge={used ? t("bin.audio.added") : undefined}
            duration={duration}
            onPointerDown={event => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey) return;
              const card = event.currentTarget;
              if (entry.state === "available") {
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
            onDoubleClick={event => { if (!event.metaKey && !event.ctrlKey) activateEntry(); }}
            renderThumb={overlays => (
              <MediaThumbnail entry={entry} strip={listView} mediaGeneration={media.derivedViews ? media.generation : undefined}>
                {overlays}
              </MediaThumbnail>
            )}
            name={<MediaCardName name={label} extensionLength={entry.fileExtension?.length ?? 0}/>}
            action={entry.state === "available" && (isAv || isLut) ? {
              state: "ready",
              label: isLut ? t("bin.media.applyLut") : t("bin.audio.addAtPlayhead"),
              disabled,
              onClick: activateEntry,
            } : undefined}
          />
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
  tab, catalog, editRate, media, mediaLibrary, globalLibrary, ensuringKey, usedMedia, disabled, folderDrop,
  activePreviewMediaId, activePreviewCardId,
  onImportMedia, onEditLibrary, onEditMedia, onPlaceMedia, onApplyLutAsset,
  onPreviewMedia, onPreviewLibraryAsset, onOpenMediaFolder, onBeginMediaDrag, onBeginPresetDrag,
  processSignals, onActivate, onEnsureGlobalComponent, onEnsureGlobalAsset, onDownloadGlobalCard,
}: {
  readonly tab: BinTab;
  readonly catalog: NleStudioCatalogProjection;
  readonly editRate: TemporalRate;
  readonly media: NleStudioMediaProjection;
  readonly mediaLibrary: NleStudioMediaLibraryProjection;
  readonly globalLibrary?: StudioGlobalLibraryProjection | undefined;
  readonly ensuringKey?: string | undefined;
  readonly folderDrop: string | null | undefined;
  readonly usedMedia: readonly string[];
  readonly disabled: boolean;
  readonly activePreviewMediaId?: string | undefined;
  readonly activePreviewCardId?: string | undefined;
  readonly onImportMedia: (files: readonly File[], folder: string | null) => void;
  readonly onEditLibrary: (change: ProjectMediaLibraryChange) => void;
  readonly onEditMedia: (change: ProjectMediaAssetChange) => void;
  readonly onPlaceMedia: (entry: NleStudioMediaEntry) => void;
  readonly onApplyLutAsset?: ((entry: NleStudioMediaEntry) => void) | undefined;
  readonly onPreviewMedia: (entry: NleStudioMediaEntry) => void;
  readonly onPreviewLibraryAsset?: ((card: StudioGlobalLibraryAssetCard) => void) | undefined;
  readonly onOpenMediaFolder: () => void;
  readonly onBeginPresetDrag: (event: PointerEvent, value: StudioCatalogActivation, onClick?: () => void) => void;
  readonly onBeginMediaDrag: (event: PointerEvent, entry: NleStudioMediaEntry, onClick: () => void) => void;
  readonly processSignals: ProcessSignals | undefined;
  readonly onActivate: (entry: StudioCatalogActivation) => void;
  readonly onEnsureGlobalComponent?: ((card: StudioGlobalLibraryPackageCard) => void) | undefined;
  readonly onEnsureGlobalAsset?: ((card: StudioGlobalLibraryAssetCard) => void) | undefined;
  readonly onDownloadGlobalCard?: ((cardId: string, onDownloaded?: () => void) => void) | undefined;
}) {
  if (tab === "assets") return <Assets media={media} library={mediaLibrary} editRate={editRate} globalLibrary={globalLibrary} ensuringKey={ensuringKey}
    usedMedia={usedMedia} disabled={disabled} folderDrop={folderDrop}
    activePreviewMediaId={activePreviewMediaId} activePreviewCardId={activePreviewCardId}
    onImport={onImportMedia} onEdit={onEditLibrary} onEditMedia={onEditMedia} onPlace={onPlaceMedia} onApplyLut={onApplyLutAsset}
    onPreview={onPreviewMedia} onPreviewLibraryAsset={onPreviewLibraryAsset} onOpenFolder={onOpenMediaFolder} onBeginDrag={onBeginMediaDrag}
    onEnsureAsset={onEnsureGlobalAsset} onDownloadGlobalCard={onDownloadGlobalCard}/>;
  if (tab === "audio") return <AudioBin media={media} library={mediaLibrary} editRate={editRate} globalLibrary={globalLibrary}
    usedMedia={usedMedia} ensuringKey={ensuringKey} disabled={disabled}
    activePreviewMediaId={activePreviewMediaId} activePreviewCardId={activePreviewCardId}
    onPlaceMedia={onPlaceMedia} onPreviewMedia={onPreviewMedia} onPreviewLibraryAsset={onPreviewLibraryAsset} onBeginMediaDrag={onBeginMediaDrag}
    onEnsureAsset={onEnsureGlobalAsset} onDownloadGlobalCard={onDownloadGlobalCard}/>;
  return <Browser category={tab} entries={catalog.entries}
    mediaEntries={media.entries}
    editRate={editRate}
    componentDiagnostics={catalog.componentDiagnostics}
    globalLibrary={globalLibrary} ensuringKey={ensuringKey}
    disabled={disabled} processSignals={processSignals}
    onBeginDrag={onBeginPresetDrag} onActivate={onActivate}
    onEnsureComponent={onEnsureGlobalComponent} onDownloadGlobalCard={onDownloadGlobalCard}/>;
}
