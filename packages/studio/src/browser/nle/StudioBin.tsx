import { mediaFileLabel } from "@hypit/nle/session/shared";
import { ContextMenu } from "@base-ui/react/context-menu";
import { AlertDialog } from "@base-ui/react/alert-dialog";
import type { ProjectAssetChange, ProjectAssetFolder } from "@hypit/media/asset/service";
import { ChevronRight, Import, LoaderCircle, Plus, Search } from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import { exactTemporalRational, type ExactTemporalValue } from "@hypit/temporal/algebra";
import type {
  NleStudioCatalogEntry,
  NleStudioCatalogProjection,
  NleStudioMediaEntry,
  NleStudioMediaProjection,
} from "@hypit/nle/session/protocol";
import { useLocale } from "../shared/i18n.js";
import {
  canApplyCatalogProcessToStack,
  findAdoptedPackAsset,
  type StudioCatalogTab,
} from "./catalogDrag.js";
import { IconButton } from "./common.js";
import { useNleT, type NleMessageKey } from "./i18n.js";
import { MediaThumbnail } from "./MediaThumbnail.js";
import { StaticWaveform } from "./SourceWaveform.js";
import type { BinTab } from "./StudioBinTabs.js";
import { EditorDialog } from "./EditorDialog.js";
import { LibraryDisplayOptions } from "./LibraryDisplayOptions.js";
import { arrangeLibraryItems, filterLibraryFolders, libraryMediaType, type LibraryFilter, type LibrarySort } from "./library-media.js";
import { useMarqueeSelection } from "./useMarqueeSelection.js";
import {
  packCardKey,
  packFileUrl,
  resolvePackText,
  type StudioPackAssetCard,
  type StudioPackCard,
  type StudioPackCardGroup,
  type StudioPackOfferingCard,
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
  readonly state: "adopt" | "loading" | "ready";
  readonly label: string;
  readonly disabled?: boolean | undefined;
  readonly onClick: () => void;
};

/** Single unified card primitive across all 6 Studio Bin tabs (CSS Grid subgrid, zero magic offsets). */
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
            : action.state === "adopt" ? <Import size={13}/>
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

const categoryLabelKeys: Readonly<Record<StudioCatalogTab, NleMessageKey>> = {
  audio: "bin.tab.audio",
  component: "bin.tab.component",
  text: "bin.tab.text",
  effect: "bin.tab.effect",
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
      const threshold = top + 12;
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
    const targetTop = target.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    container.scrollTo({
      top: Math.max(0, targetTop - 12),
      behavior: reduced ? "instant" : "smooth",
    });
  };

  return { activeId: sectionIds.includes(activeId) ? activeId : (sectionIds[0] ?? ""), registerSection, jumpTo };
}

type PackSection = {
  readonly id: string;
  readonly label: string;
  readonly pack: StudioPackCardGroup;
  readonly cards: readonly StudioPackCard[];
};

/** One section per Pack that has cards in this category, in the order the Host lists Packs and Packs list cards. */
function packSections(packs: readonly StudioPackCardGroup[], category: StudioPackCard["category"], locale: string): readonly PackSection[] {
  return packs.flatMap(pack => {
    const cards = pack.cards.filter(card => card.category === category);
    return cards.length === 0 ? [] : [{ id: pack.id, label: resolvePackText(pack.title, locale) || pack.id, pack, cards }];
  });
}

function CardMotion({ source }: { readonly source: string }) {
  const [playing, setPlaying] = useState(false);
  return <video className={`nle-bin-media${playing ? " is-playing" : ""}`} src={source} autoPlay muted loop playsInline
    onPlaying={() => setPlaying(true)} onError={() => setPlaying(false)}/>;
}

/** First frame of a video without a poster. It holds a decoder only while the card is on screen. */
function CardVideoStill({ source, icon }: { readonly source: string; readonly icon: ReactNode }) {
  const host = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const observer = new IntersectionObserver(entries => {
      const intersecting = entries.at(-1)?.isIntersecting ?? false;
      setVisible(intersecting);
      if (!intersecting) setReady(false);
    });
    observer.observe(host.current!);
    return () => observer.disconnect();
  }, []);
  return <>
    {!ready && icon}
    <span ref={host} className="library-filmstrip">
      {visible && <video className={`nle-bin-media${ready ? " is-ready" : ""}`} src={source} muted playsInline preload="metadata"
        onLoadedData={() => setReady(true)} onError={() => setReady(false)}/>}
    </span>
  </>;
}

function CardImageStill({ source, icon }: { readonly source: string; readonly icon: ReactNode }) {
  const [ready, setReady] = useState(false);
  return <>
    {!ready && icon}
    <img className={`nle-bin-media${ready ? " is-ready" : ""}`} src={source} alt="" loading="lazy" decoding="async"
      onLoad={() => setReady(true)} onError={() => setReady(false)}/>
  </>;
}

/** Picture of a card: an icon until the still is ready, and the motion preview while the pointer rests on it. */
function CardPicture({ still, video = false, motion, playing, icon }: {
  readonly still: string | undefined;
  readonly video?: boolean;
  readonly motion: string | undefined;
  readonly playing: boolean;
  readonly icon: ReactNode;
}) {
  const Still = video ? CardVideoStill : CardImageStill;
  return <>
    {still === undefined ? icon : <Still key={still} source={still} icon={icon}/>}
    {playing && motion !== undefined && <CardMotion key={motion} source={motion}/>}
  </>;
}

/** Plays a card's motion preview once a mouse pointer has rested on it. */
function useCardMotion(motion: string | undefined) {
  const [hovered, setHovered] = useState(false);
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    if (!hovered || motion === undefined) return;
    const timer = window.setTimeout(() => setPlaying(true), 140);
    return () => window.clearTimeout(timer);
  }, [hovered, motion]);
  return {
    playing,
    enter: (event: PointerEvent) => {
      if (motion !== undefined && event.pointerType === "mouse" && event.buttons === 0
        && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) setHovered(true);
    },
    stop: () => {
      setHovered(false);
      setPlaying(false);
    },
  };
}

function OfferingCard({ pack, card, entry, disabled, processSignals, ensuringKey, onBeginDrag, onActivate, onAdopt }: {
  readonly pack: StudioPackCardGroup;
  readonly card: StudioPackOfferingCard;
  /** The Offering in this project's catalog, once its component has been added to the project. */
  readonly entry: NleStudioCatalogEntry | undefined;
  readonly disabled: boolean;
  readonly processSignals: ProcessSignals | undefined;
  readonly ensuringKey: string | undefined;
  readonly onBeginDrag: (event: PointerEvent, entry: NleStudioCatalogEntry, onClick?: () => void) => void;
  readonly onActivate: (entry: NleStudioCatalogEntry) => void;
  readonly onAdopt?: ((card: StudioPackOfferingCard) => void) | undefined;
}) {
  const t = useNleT();
  const locale = useLocale();
  const isProcess = entry?.kind === "process";
  const medium = isProcess ? entry.medium : "picture";
  const scopes = isProcess ? entry.scopes : [];
  const canAdjust = isProcess && medium === "picture" && scopes.includes("adjust");
  const canApplyItem = isProcess && (
    medium === "audio"
      ? (scopes.includes("item") && processSignals?.audio === true)
      : (scopes.includes("item") && scopes.includes("adjust") && processSignals?.pictureAny === true)
        || (scopes.includes("item") && processSignals?.picture === true)
        || (scopes.includes("adjust") && processSignals?.pictureAdjust === true)
  );
  const canApplyStack = processSignals?.pictureStack === true && canApplyCatalogProcessToStack(entry);
  const canApplyTrack = isProcess && medium === "audio" && scopes.includes("track") && processSignals?.audioTrack === true;
  const canApplyBus = isProcess && medium === "audio" && scopes.includes("bus") && processSignals?.audioBus === true;
  const canApplyProcess = canAdjust || canApplyItem || canApplyStack || canApplyTrack || canApplyBus;
  const incompatible = pack.incompatible === true && entry === undefined;
  const unavailable = disabled || incompatible || (isProcess && !canApplyProcess);
  const loading = ensuringKey === packCardKey(card.packId, card.id);
  const title = resolvePackText(card.title, locale) || entry?.title || card.offering;
  const description = card.description === undefined ? undefined : resolvePackText(card.description, locale);

  const fallbackIconKey = (() => {
    if (entry !== undefined) {
      switch (entry.kind) {
        case "component":
          return entry.timeline === "text" ? "text" : entry.timeline === "stamp" ? "sticker" : "component";
        case "process":
          return entry.medium === "audio" ? "audioEffect" : entry.temporal ? "animation" : "effect";
        case "transition":
          return "transition";
      }
    }
    switch (card.category) {
      case "text": return "text";
      case "effect": return "effect";
      case "transition": return "transition";
      case "audio": return "audio";
      default: return "component";
    }
  })();
  const Icon = studioIcons[fallbackIconKey];
  const poster = card.preview?.poster === undefined ? undefined : packFileUrl(pack, card.preview.poster);
  const motion = card.preview?.motion === undefined ? undefined : packFileUrl(pack, card.preview.motion);
  const hover = useCardMotion(motion);

  const invoke = () => {
    if (loading || unavailable) return;
    if (entry === undefined) onAdopt?.(card);
    else onActivate(entry);
  };

  const actionLabel = entry === undefined
    ? t("bin.adopt")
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
      : entry.kind === "transition"
        ? t("bin.applyTransition")
        : t("bin.addToTimeline");

  return <BinCard
    disabled={disabled || loading || incompatible}
    draggable={entry !== undefined}
    title={incompatible ? t("bin.incompatibleEngine") : description}
    action={incompatible ? undefined : {
      state: loading ? "loading" : entry === undefined ? "adopt" : "ready",
      label: actionLabel,
      disabled: unavailable,
      onClick: invoke,
    }}
    onPointerEnter={hover.enter}
    onPointerLeave={hover.stop}
    onPointerCancel={hover.stop}
    onPointerDown={event => {
      hover.stop();
      if (entry !== undefined) onBeginDrag(event, entry, invoke);
    }}
    onClick={event => {
      if (entry === undefined || event.detail === 0) invoke();
    }}
    media={<CardPicture still={poster} motion={motion} playing={hover.playing} icon={<Icon size={22}/>}/>}
    name={<span className="nle-bin-card-name nle-bin-card-name-plain" title={title}>{title}</span>}
  />;
}

function AssetCard({
  pack, card, media, ensuringKey, added, disabled,
  activePreviewMediaId, activePreviewCardKey,
  onPlaceMedia, onPreviewMedia, onPreviewPackAsset, onBeginMediaDrag, onAdopt,
}: {
  readonly pack: StudioPackCardGroup;
  readonly card: StudioPackAssetCard;
  readonly media: NleStudioMediaProjection;
  readonly ensuringKey?: string | undefined;
  readonly added: ReadonlySet<string>;
  readonly disabled: boolean;
  readonly activePreviewMediaId?: string | undefined;
  readonly activePreviewCardKey?: string | undefined;
  readonly onPlaceMedia: (entry: NleStudioMediaEntry) => void;
  readonly onPreviewMedia: (entry: NleStudioMediaEntry) => void;
  readonly onPreviewPackAsset?: ((pack: StudioPackCardGroup, card: StudioPackAssetCard) => void) | undefined;
  readonly onBeginMediaDrag: (event: PointerEvent, entry: NleStudioMediaEntry, onClick: () => void) => void;
  readonly onAdopt?: ((card: StudioPackAssetCard) => void) | undefined;
}) {
  const t = useNleT();
  const locale = useLocale();
  const cardKey = packCardKey(card.packId, card.id);
  const adopted = findAdoptedPackAsset(media.entries, card.packId, card.asset);
  const incompatible = pack.incompatible === true && adopted === undefined;
  const loading = ensuringKey === cardKey;
  const used = adopted !== undefined && added.has(adopted.id);
  const isSelected = activePreviewCardKey === cardKey
    || (adopted !== undefined && activePreviewMediaId === adopted.id);
  const title = resolvePackText(card.title, locale) || card.asset.split("/").at(-1) || card.asset;
  const description = card.description === undefined ? undefined : resolvePackText(card.description, locale);
  const durationLabel = adopted?.duration !== undefined
    ? mediaDuration(adopted.duration)
    : card.durationSeconds !== undefined ? secondsDuration(card.durationSeconds) : undefined;
  // A card without a preview shows the asset itself.
  const visual = card.assetKind === "audio" ? undefined : card.preview;
  const file = packFileUrl(pack, `assets/${card.asset}`);
  const still = visual?.poster === undefined ? file : packFileUrl(pack, visual.poster);
  const motion = visual?.motion !== undefined ? packFileUrl(pack, visual.motion) : card.assetKind === "video" ? file : undefined;
  const hover = useCardMotion(motion);

  const previewCard = () => {
    if (loading || incompatible) return;
    if (adopted !== undefined) onPreviewMedia(adopted);
    else onPreviewPackAsset?.(pack, card);
  };

  return <BinCard
    selected={isSelected}
    draggable={adopted !== undefined}
    disabled={disabled || loading || incompatible}
    ariaPressed={isSelected}
    title={incompatible ? t("bin.incompatibleEngine") : description}
    badge={used ? t("bin.card.added") : undefined}
    duration={durationLabel}
    onPointerEnter={hover.enter}
    onPointerLeave={hover.stop}
    onPointerCancel={hover.stop}
    onPointerDown={event => {
      hover.stop();
      if (adopted !== undefined && event.button === 0) onBeginMediaDrag(event, adopted, previewCard);
    }}
    onClick={event => {
      if (adopted === undefined || event.detail === 0) previewCard();
    }}
    onDoubleClick={() => { if (adopted !== undefined) onPlaceMedia(adopted); }}
    media={card.assetKind === "audio"
      ? (card.waveform === undefined
        ? <studioIcons.audio size={22}/>
        : <StaticWaveform peaks={card.waveform} placeholder={<studioIcons.audio size={22}/>}/>)
      : <CardPicture still={still} video={card.assetKind === "video" && still === file} motion={motion} playing={hover.playing}
          icon={<studioIcons.assets size={22}/>}/>}
    name={<span className="nle-bin-card-name nle-bin-card-name-plain" title={title}>{title}</span>}
    action={incompatible ? undefined : {
      state: loading ? "loading" : adopted === undefined ? "adopt" : "ready",
      label: adopted === undefined ? t("bin.adopt") : t("bin.addToTimeline"),
      disabled,
      onClick: () => {
        if (adopted === undefined) onAdopt?.(card);
        else onPlaceMedia(adopted);
      },
    }}
  />;
}

function Browser({
  category, entries, media, usedMedia, componentDiagnostics, packs, ensuringKey,
  activePreviewMediaId, activePreviewCardKey,
  onActivate, onPlaceMedia, onPreviewMedia, onPreviewPackAsset,
  onAdoptPackOffering, onAdoptPackAsset,
  disabled, onBeginPresetDrag, onBeginMediaDrag, processSignals,
}: {
  readonly category: StudioCatalogTab;
  readonly disabled: boolean;
  readonly onBeginPresetDrag: (event: PointerEvent, entry: NleStudioCatalogEntry, onClick?: () => void) => void;
  readonly onBeginMediaDrag: (event: PointerEvent, entry: NleStudioMediaEntry, onClick: () => void) => void;
  readonly entries: readonly NleStudioCatalogEntry[];
  readonly media: NleStudioMediaProjection;
  readonly usedMedia: readonly string[];
  readonly componentDiagnostics?: NleStudioCatalogProjection["componentDiagnostics"] | undefined;
  readonly packs: readonly StudioPackCardGroup[];
  readonly ensuringKey?: string | undefined;
  readonly activePreviewMediaId?: string | undefined;
  readonly activePreviewCardKey?: string | undefined;
  readonly processSignals: ProcessSignals | undefined;
  readonly onActivate: (entry: NleStudioCatalogEntry) => void;
  readonly onPlaceMedia: (entry: NleStudioMediaEntry) => void;
  readonly onPreviewMedia: (entry: NleStudioMediaEntry) => void;
  readonly onPreviewPackAsset?: ((pack: StudioPackCardGroup, card: StudioPackAssetCard) => void) | undefined;
  readonly onAdoptPackOffering?: ((card: StudioPackOfferingCard) => void) | undefined;
  readonly onAdoptPackAsset?: ((card: StudioPackAssetCard) => void) | undefined;
}) {
  const t = useNleT();
  const locale = useLocale();
  const mainRef = useRef<HTMLDivElement>(null);
  const added = useMemo(() => new Set(usedMedia), [usedMedia]);

  const activeByOffering = useMemo(
    () => new Map(entries.map(entry => [`${entry.package}#${entry.offering}`, entry] as const)),
    [entries],
  );

  const sections = useMemo(() => packSections(packs, category, locale), [packs, category, locale]);
  const navChoices = useMemo(() => (sections.length > 0
    ? sections.map(({ id, label }) => ({ id, label }))
    : [{ id: "default", label: t(categoryLabelKeys[category]) }]), [sections, category, t]);

  const sectionIds = useMemo(() => navChoices.map(c => c.id), [navChoices]);
  const { activeId, registerSection, jumpTo } = useSectionScrollSpy(mainRef, sectionIds);

  return <div className="nle-bin-subpanel">
    <BinCategories
      current={activeId}
      onSelect={sections.length > 1 ? jumpTo : undefined}
      choices={navChoices}/>
    <div className="nle-bin-main" ref={mainRef}>
      {category === "component" && (componentDiagnostics?.length ?? 0) > 0 && (
        <div className="nle-bin-diagnostics" role="status">
          {componentDiagnostics!.map(diag => (
            <p key={diag.package} title={diag.message}>
              <strong>{diag.path}</strong>: {diag.message}
            </p>
          ))}
        </div>
      )}
      {sections.length === 0 ? <p className="nle-preset-empty">{t("bin.noOfferings")}</p>
        : sections.map(section => (
          <section key={section.id} ref={registerSection(section.id)} className="nle-bin-section">
            <h4 className="nle-bin-section-title">{section.label}</h4>
            <div className="nle-preset-grid">{section.cards.map(card => (
              card.kind === "asset" ? (
                <AssetCard
                  key={card.id}
                  pack={section.pack}
                  card={card}
                  media={media}
                  ensuringKey={ensuringKey}
                  added={added}
                  disabled={disabled}
                  activePreviewMediaId={activePreviewMediaId}
                  activePreviewCardKey={activePreviewCardKey}
                  onPlaceMedia={onPlaceMedia}
                  onPreviewMedia={onPreviewMedia}
                  onPreviewPackAsset={onPreviewPackAsset}
                  onBeginMediaDrag={onBeginMediaDrag}
                  onAdopt={onAdoptPackAsset}
                />
              ) : (
                <OfferingCard
                  key={card.id}
                  pack={section.pack}
                  card={card}
                  entry={activeByOffering.get(`${card.package}#${card.offering}`)}
                  disabled={disabled}
                  processSignals={processSignals}
                  ensuringKey={ensuringKey}
                  onBeginDrag={onBeginPresetDrag}
                  onActivate={onActivate}
                  onAdopt={onAdoptPackOffering}
                />
              )
            ))}</div>
          </section>
        ))}
    </div>
  </div>;
}

type FolderLocation = { readonly folder: ProjectAssetFolder; readonly trail: readonly ProjectAssetFolder[] };

function folderLocations(folders: readonly ProjectAssetFolder[], parents: readonly ProjectAssetFolder[] = []): FolderLocation[] {
  return folders.flatMap(folder => {
    const trail = [...parents, folder];
    return [{ folder, trail }, ...folderLocations(folder.folders, trail)];
  });
}

function stripAssetExtension(name: string, fileExtension?: string): string {
  if (fileExtension !== undefined && fileExtension.length > 0
    && name.toLowerCase().endsWith(fileExtension.toLowerCase())
    && name.length > fileExtension.length) {
    return name.slice(0, -fileExtension.length);
  }
  return name;
}

type LibraryTarget =
  | { readonly kind: "folder"; readonly value: ProjectAssetFolder }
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

function Assets({
  media, packs, ensuringKey, usedMedia, disabled, folderDrop,
  activePreviewMediaId, activePreviewCardKey,
  onImport, onEditMedia, onPlace, onPreview, onPreviewPackAsset, onOpenFolder, onBeginDrag,
  onAdoptPackAsset,
}: {
  readonly media: NleStudioMediaProjection;
  readonly packs: readonly StudioPackCardGroup[];
  readonly ensuringKey?: string | undefined;
  readonly usedMedia: readonly string[];
  readonly disabled: boolean;
  readonly folderDrop: string | null | undefined;
  readonly activePreviewMediaId?: string | undefined;
  readonly activePreviewCardKey?: string | undefined;
  readonly onImport: (files: readonly File[], folder: string | null) => void;
  readonly onEditMedia: (change: ProjectAssetChange) => void;
  readonly onPlace: (entry: NleStudioMediaEntry) => void;
  readonly onPreview: (entry: NleStudioMediaEntry) => void;
  readonly onPreviewPackAsset?: ((pack: StudioPackCardGroup, card: StudioPackAssetCard) => void) | undefined;
  readonly onOpenFolder: () => void;
  readonly onBeginDrag: (event: PointerEvent, entry: NleStudioMediaEntry, onClick: () => void) => void;
  readonly onAdoptPackAsset?: ((card: StudioPackAssetCard) => void) | undefined;
}) {
  const [viewMode, setViewMode] = useState<"local" | "browse">("local");
  const [pendingJumpId, setPendingJumpId] = useState<string | null>(null);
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

  const stockSections = useMemo(() => packSections(packs, "asset", locale), [packs, locale]);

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
  const locations = useMemo(() => folderLocations(media.root.folders), [media.root.folders]);
  const current = locations.find(({ folder }) => folder.id === folderId);
  const activeFolder = current?.folder.id ?? null;
  const currentFolders = useMemo(() => current?.folder.folders ?? media.root.folders,
    [current, media.root.folders]);
  const items = useMemo(() => {
    const folders = search ? [] : filterLibraryFolders(currentFolders, media.entries, filter);
    const assigned = new Set((current?.folder.assets ?? media.root.assets).map(asset => asset.path));
    const listedMedia = media.entries.filter(entry =>
      libraryMediaType(entry) !== undefined
      && (search
        ? mediaFileLabel(entry).toLocaleLowerCase().includes(search)
        : assigned.has(entry.id)));
    return arrangeLibraryItems(folders, listedMedia, filter, sort);
  }, [current, currentFolders, media.root.assets, media.entries, search, filter, sort]);
  const canEdit = !disabled;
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
    onPreview(entry);
  };
  const createFolder = () => {
    const names = new Set(currentFolders.map(folder => folder.name));
    const base = t("bin.media.newFolder");
    let name = base;
    for (let number = 2; names.has(name); number += 1) name = `${base} ${number}`;
    setDialog({ kind: "create", parent: activeFolder, name });
  };
  const remove = (target: LibraryTarget) => {
    if (target.kind === "folder") onEditMedia({ kind: "folder.remove", folder: target.value.id });
    else onEditMedia({ kind: "asset.remove", asset: { path: target.value.id } });
  };

  if (viewMode === "browse" && stockSections.length > 0) {
    return <div ref={libraryElement} className="nle-bin-subpanel">
      <BinCategories
        current={stockActiveId}
        dividerAfter="local"
        onSelect={handleSelectAssetNav}
        choices={assetNavChoices}/>
      <div className="nle-bin-main" ref={stockMainRef}>
        {stockSections.map(section => (
          <section key={section.id} ref={registerStockSection(section.id)} className="nle-bin-section">
            <h4 className="nle-bin-section-title">{section.label}</h4>
            <div className="nle-preset-grid">{section.cards.map(card => card.kind === "asset" && (
              <AssetCard
                key={card.id}
                pack={section.pack}
                card={card}
                media={media}
                ensuringKey={ensuringKey}
                added={added}
                disabled={disabled}
                activePreviewMediaId={activePreviewMediaId}
                activePreviewCardKey={activePreviewCardKey}
                onPlaceMedia={onPlace}
                onPreviewMedia={onPreview}
                onPreviewPackAsset={onPreviewPackAsset}
                onBeginMediaDrag={onBeginDrag}
                onAdopt={onAdoptPackAsset}
              />
            ))}</div>
          </section>
        ))}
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
      <input ref={input} type="file" accept="image/*,audio/*,video/*" multiple hidden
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
        return <ContextMenu.Root key={entry.id} disabled={!canEdit}>
          <BinCard
            asContextTrigger
            selected={selected.has(entry.id)}
            draggable={entry.state === "available"}
            disabled={disabled || entry.state !== "available"}
            dataLibraryEntry={entry.id}
            title={entry.diagnostic}
            ariaLabel={[label, duration, used ? t("bin.card.added") : undefined].filter(Boolean).join(", ")}
            ariaPressed={selected.has(entry.id)}
            badge={used ? t("bin.card.added") : undefined}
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
            onDoubleClick={event => { if (!event.metaKey && !event.ctrlKey) onPlace(entry); }}
            renderThumb={overlays => (
              <MediaThumbnail entry={entry} strip={listView} mediaGeneration={media.derivedViews ? media.generation : undefined}>
                {overlays}
              </MediaThumbnail>
            )}
            name={<MediaCardName name={label} extensionLength={entry.fileExtension?.length ?? 0}/>}
            action={entry.state === "available" ? {
              state: "ready",
              label: t("bin.media.addAtPlayhead"),
              disabled,
              onClick: () => onPlace(entry),
            } : undefined}
          />
          <LibraryItemMenu target={{ kind: "asset", value: entry }} canRename={entry.state !== "invalid"}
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
        onEditMedia({ kind: "folder.create", parent: dialog.parent, name });
        setQuery("");
        setFilter("all");
      }}/>}
    {dialog?.kind === "rename" && (() => {
      const initialName = dialog.target.kind === "folder"
        ? dialog.target.value.name
        : stripAssetExtension(dialog.target.value.name, dialog.target.value.fileExtension);
      return <EditorDialog title={dialog.target.kind === "folder" ? t("bin.media.renameFolder") : t("bin.media.renameMedia")}
        initialName={initialName} onClose={() => setDialog(undefined)} onSubmit={name => {
          const { kind, value } = dialog.target;
          if (name === initialName || name === value.name) return;
          if (kind === "folder") onEditMedia({ kind: "folder.rename", folder: value.id, name });
          else onEditMedia({ kind: "asset.rename", asset: { path: value.id }, name });
        }}/>;
    })()}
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
  tab, catalog, media, packs, ensuringKey, usedMedia, disabled, folderDrop,
  activePreviewMediaId, activePreviewCardKey,
  onImportMedia, onEditMedia, onPlaceMedia,
  onPreviewMedia, onPreviewPackAsset, onOpenMediaFolder, onBeginMediaDrag, onBeginPresetDrag,
  processSignals, onActivate, onAdoptPackOffering, onAdoptPackAsset,
}: {
  readonly tab: BinTab;
  readonly catalog: NleStudioCatalogProjection;
  readonly media: NleStudioMediaProjection;
  readonly packs: readonly StudioPackCardGroup[];
  readonly ensuringKey?: string | undefined;
  readonly folderDrop: string | null | undefined;
  readonly usedMedia: readonly string[];
  readonly disabled: boolean;
  readonly activePreviewMediaId?: string | undefined;
  readonly activePreviewCardKey?: string | undefined;
  readonly onImportMedia: (files: readonly File[], folder: string | null) => void;
  readonly onEditMedia: (change: ProjectAssetChange) => void;
  readonly onPlaceMedia: (entry: NleStudioMediaEntry) => void;
  readonly onPreviewMedia: (entry: NleStudioMediaEntry) => void;
  readonly onPreviewPackAsset?: ((pack: StudioPackCardGroup, card: StudioPackAssetCard) => void) | undefined;
  readonly onOpenMediaFolder: () => void;
  readonly onBeginPresetDrag: (event: PointerEvent, value: NleStudioCatalogEntry, onClick?: () => void) => void;
  readonly onBeginMediaDrag: (event: PointerEvent, entry: NleStudioMediaEntry, onClick: () => void) => void;
  readonly processSignals: ProcessSignals | undefined;
  readonly onActivate: (entry: NleStudioCatalogEntry) => void;
  readonly onAdoptPackOffering?: ((card: StudioPackOfferingCard) => void) | undefined;
  readonly onAdoptPackAsset?: ((card: StudioPackAssetCard) => void) | undefined;
}) {
  if (tab === "assets") return <Assets media={media} packs={packs} ensuringKey={ensuringKey}
    usedMedia={usedMedia} disabled={disabled} folderDrop={folderDrop}
    activePreviewMediaId={activePreviewMediaId} activePreviewCardKey={activePreviewCardKey}
    onImport={onImportMedia} onEditMedia={onEditMedia} onPlace={onPlaceMedia}
    onPreview={onPreviewMedia} onPreviewPackAsset={onPreviewPackAsset} onOpenFolder={onOpenMediaFolder} onBeginDrag={onBeginMediaDrag}
    onAdoptPackAsset={onAdoptPackAsset}/>;
  return <Browser category={tab} entries={catalog.entries}
    media={media}
    usedMedia={usedMedia}
    componentDiagnostics={catalog.componentDiagnostics}
    packs={packs} ensuringKey={ensuringKey}
    activePreviewMediaId={activePreviewMediaId} activePreviewCardKey={activePreviewCardKey}
    disabled={disabled} processSignals={processSignals}
    onBeginPresetDrag={onBeginPresetDrag} onBeginMediaDrag={onBeginMediaDrag}
    onActivate={onActivate} onPlaceMedia={onPlaceMedia}
    onPreviewMedia={onPreviewMedia} onPreviewPackAsset={onPreviewPackAsset}
    onAdoptPackOffering={onAdoptPackOffering} onAdoptPackAsset={onAdoptPackAsset}/>;
}
