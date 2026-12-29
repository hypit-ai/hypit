import { mediaFileLabel } from "@hypit/nle/session/shared";
import { ContextMenu } from "@base-ui/react/context-menu";
import { AlertDialog } from "@base-ui/react/alert-dialog";
import type { ProjectAssetChange, ProjectAssetFolder } from "@hypit/media/asset/service";
import { ChevronRight, CloudDownload, Import, LoaderCircle, Plus, Search } from "lucide-react";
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
import type { StudioPackInstallJob } from "../api.js";
import { MediaThumbnail } from "./MediaThumbnail.js";
import { StaticWaveform } from "./SourceWaveform.js";
import type { BinTab } from "./StudioBinTabs.js";
import { EditorDialog } from "./EditorDialog.js";
import { LibraryDisplayOptions } from "./LibraryDisplayOptions.js";
import { arrangeLibraryItems, filterLibraryFolders, libraryMediaType, type LibraryFilter, type LibrarySort } from "./library-media.js";
import { useMarqueeSelection } from "./useMarqueeSelection.js";
import {
  packCardKey,
  resolvePackText,
  useNleClient,
  type StudioShelfAssetCard,
  type StudioShelfCard,
  type StudioShelfOfferingCard,
  type StudioShelfProjection,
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
  readonly state: "download" | "adopt" | "loading" | "ready";
  readonly label: string;
  readonly disabled?: boolean | undefined;
  readonly cancellable?: boolean | undefined;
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
          disabled={action.disabled === true || (action.state === "loading" && action.cancellable !== true)}
          onClick={action.onClick}
        >
          {action.state === "loading" ? <LoaderCircle size={13} className="nle-spin"/>
            : action.state === "download" ? <CloudDownload size={13}/>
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

const defaultCategoryLabelKeys: Readonly<Record<StudioCatalogTab, NleMessageKey>> = {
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

function CatalogMotionPreview({ source }: { readonly source: string }) {
  const client = useNleClient();
  const [playing, setPlaying] = useState(false);
  return <video className={`nle-bin-media${playing ? " is-playing" : ""}`} src={client.resolveUrl(source)} autoPlay muted loop playsInline
    onPlaying={() => setPlaying(true)} onError={() => setPlaying(false)}/>;
}

type ShelfOfferingCardItem = {
  readonly key: string;
  readonly card: StudioShelfOfferingCard;
  readonly title: string;
  readonly subcategories: readonly string[];
  readonly ready: boolean;
  readonly adopted: boolean;
  readonly incompatible: boolean;
  readonly adoptedEntry?: NleStudioCatalogEntry;
};

function buildShelfOfferingCardItem(
  card: StudioShelfOfferingCard,
  activeByOffering: ReadonlyMap<string, NleStudioCatalogEntry>,
  locale: string,
): ShelfOfferingCardItem {
  const adoptedEntry = activeByOffering.get(`${card.package}#${card.offering}`);
  const adopted = adoptedEntry !== undefined;
  const ready = card.ready || adopted;
  const incompatible = card.incompatible === true && !adopted;
  const title = resolvePackText(card.title, locale) || adoptedEntry?.title || card.offering;
  return {
    key: packCardKey(card.packId, card.id),
    card,
    title,
    subcategories: card.subcategories ?? [],
    ready,
    adopted,
    incompatible,
    ...(adoptedEntry === undefined ? {} : { adoptedEntry }),
  };
}

function ShelfOfferingCard({ item, disabled, processSignals, ensuringKey, installingPacks, installingPackJobs, onBeginDrag, onActivate, onAdopt, onDownload, onCancelInstall }: {
  readonly item: ShelfOfferingCardItem;
  readonly disabled: boolean;
  readonly processSignals: ProcessSignals | undefined;
  readonly ensuringKey: string | undefined;
  readonly installingPacks?: ReadonlySet<string> | undefined;
  readonly installingPackJobs?: ReadonlyMap<string, StudioPackInstallJob> | undefined;
  readonly onBeginDrag: (event: PointerEvent, entry: NleStudioCatalogEntry, onClick?: () => void) => void;
  readonly onActivate: (entry: NleStudioCatalogEntry) => void;
  readonly onAdopt?: ((card: StudioShelfOfferingCard) => void) | undefined;
  readonly onDownload?: ((card: StudioShelfCard) => void) | undefined;
  readonly onCancelInstall?: ((packId: string) => void) | undefined;
}) {
  const t = useNleT();
  const client = useNleClient();
  const locale = useLocale();
  const entry = item.adoptedEntry;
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
  const incompatible = item.incompatible;
  const unavailable = disabled || incompatible || (item.adopted && isProcess && !canApplyProcess);
  const activeJob = !item.ready ? installingPackJobs?.get(item.card.packId) : undefined;
  const downloading = !item.ready && (installingPacks?.has(item.card.packId) === true || activeJob !== undefined);
  const loading = ensuringKey === item.key || downloading;
  const downloadPercent = Math.round((activeJob?.progress ?? 0) * 100);
  const canCancelDownload = downloading && activeJob?.cancellable === true && activeJob.status === "running" && onCancelInstall !== undefined;
  const description = item.card.description === undefined ? undefined : resolvePackText(item.card.description, locale);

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
    switch (item.card.category) {
      case "text": return "text";
      case "effect": return "effect";
      case "transition": return "transition";
      case "audio": return "audio";
      case "asset": return "assets";
      default: return "component";
    }
  })();
  const Icon = studioIcons[fallbackIconKey] ?? studioIcons.component;
  const [readyPoster, setReadyPoster] = useState<string>();
  const [hovered, setHovered] = useState(false);
  const [playMotion, setPlayMotion] = useState(false);
  const poster = item.card.preview?.poster;
  const motion = item.card.preview?.motion;
  useEffect(() => {
    if (!hovered || motion === undefined) return;
    const timer = window.setTimeout(() => setPlayMotion(true), 140);
    return () => window.clearTimeout(timer);
  }, [hovered, motion]);
  const stopPreview = () => {
    setHovered(false);
    setPlayMotion(false);
  };

  const invoke = () => {
    if (loading || unavailable || incompatible) return;
    if (!item.ready) {
      onDownload?.(item.card);
      return;
    }
    if (entry === undefined) {
      onAdopt?.(item.card);
      return;
    }
    onActivate(entry);
  };

  const actionState = loading
    ? "loading"
    : !item.ready
      ? "download"
      : !item.adopted
        ? "adopt"
        : "ready";

  const actionLabel = incompatible
    ? t("bin.incompatibleEngine")
    : downloading
      ? (canCancelDownload
        ? t("bin.cancelDownload", { percent: downloadPercent })
        : t("bin.downloading", { percent: downloadPercent }))
      : !item.ready
        ? t("bin.download")
        : !item.adopted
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
            : entry?.kind === "transition"
              ? t("bin.applyTransition")
              : t("bin.addToTimeline");

  return <BinCard
    disabled={disabled || loading || incompatible}
    draggable={entry !== undefined && !incompatible}
    title={incompatible ? t("bin.incompatibleEngine") : downloading ? actionLabel : description}
    action={incompatible ? undefined : {
      state: actionState,
      label: actionLabel,
      cancellable: canCancelDownload,
      disabled: unavailable || (loading && !canCancelDownload),
      onClick: () => {
        if (canCancelDownload) {
          onCancelInstall(item.card.packId);
          return;
        }
        invoke();
      },
    }}
    onPointerEnter={event => {
      if (motion !== undefined && event.pointerType === "mouse" && event.buttons === 0
        && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) setHovered(true);
    }}
    onPointerLeave={stopPreview}
    onPointerCancel={stopPreview}
    onPointerDown={event => {
      stopPreview();
      if (entry !== undefined && !incompatible) {
        onBeginDrag(event, entry, invoke);
      }
    }}
    onClick={event => {
      if (loading || incompatible) return;
      if (entry !== undefined) {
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

function ShelfAssetCard({
  card, media, ensuringKey, installingPacks, installingPackJobs, added, disabled,
  activePreviewMediaId, activePreviewCardKey,
  onPlaceMedia, onPreviewMedia, onPreviewPackAsset, onBeginMediaDrag, onAdoptShelfAsset, onDownloadShelfCard, onCancelInstall,
}: {
  readonly card: StudioShelfAssetCard;
  readonly media: NleStudioMediaProjection;
  readonly ensuringKey?: string | undefined;
  readonly installingPacks?: ReadonlySet<string> | undefined;
  readonly installingPackJobs?: ReadonlyMap<string, StudioPackInstallJob> | undefined;
  readonly added: ReadonlySet<string>;
  readonly disabled: boolean;
  readonly activePreviewMediaId?: string | undefined;
  readonly activePreviewCardKey?: string | undefined;
  readonly onPlaceMedia: (entry: NleStudioMediaEntry) => void;
  readonly onPreviewMedia: (entry: NleStudioMediaEntry) => void;
  readonly onPreviewPackAsset?: ((card: StudioShelfAssetCard) => void) | undefined;
  readonly onBeginMediaDrag: (event: PointerEvent, entry: NleStudioMediaEntry, onClick: () => void) => void;
  readonly onAdoptShelfAsset?: ((card: StudioShelfAssetCard) => void) | undefined;
  readonly onDownloadShelfCard?: ((card: StudioShelfCard) => void) | undefined;
  readonly onCancelInstall?: ((packId: string) => void) | undefined;
}) {
  const t = useNleT();
  const client = useNleClient();
  const locale = useLocale();
  const cardKey = packCardKey(card.packId, card.id);
  const adopted = findAdoptedPackAsset(media.entries, card.packId, card.asset);
  const adoptedAvailable = adopted !== undefined && adopted.state === "available";
  const ready = card.ready || adoptedAvailable;
  const incompatible = card.incompatible === true && !adoptedAvailable;
  const activeJob = !ready ? installingPackJobs?.get(card.packId) : undefined;
  const downloading = !ready && (installingPacks?.has(card.packId) === true || activeJob !== undefined);
  const loading = ensuringKey === cardKey || downloading;
  const downloadPercent = Math.round((activeJob?.progress ?? 0) * 100);
  const canCancelDownload = downloading && activeJob?.cancellable === true && activeJob.status === "running" && onCancelInstall !== undefined;
  const used = adoptedAvailable && added.has(adopted.id);
  const isSelected = activePreviewCardKey === cardKey
    || (adoptedAvailable && activePreviewMediaId === adopted.id);
  const assetTitle = resolvePackText(card.title, locale) || card.asset.split("/").at(-1) || card.asset;
  const description = card.description === undefined ? undefined : resolvePackText(card.description, locale);
  const durationLabel = adoptedAvailable && adopted.duration !== undefined
    ? mediaDuration(adopted.duration)
    : card.durationSeconds !== undefined ? secondsDuration(card.durationSeconds) : undefined;
  const visualPoster = card.assetKind === "audio" ? undefined : card.preview?.poster;
  const visualMotion = card.assetKind === "audio" ? undefined : card.preview?.motion;
  const staticWaveform = card.assetKind === "audio" ? card.preview?.waveform : undefined;
  const [readyPoster, setReadyPoster] = useState<string>();
  const [posterFailed, setPosterFailed] = useState<string>();
  const [hovered, setHovered] = useState(false);
  const [playMotion, setPlayMotion] = useState(false);

  const activeVisualPoster = visualPoster !== undefined && posterFailed !== visualPoster ? visualPoster : undefined;
  const hasStaticWaveform = staticWaveform !== undefined && staticWaveform.length > 0;

  useEffect(() => {
    if (!hovered || visualMotion === undefined) return;
    const timer = window.setTimeout(() => setPlayMotion(true), 140);
    return () => window.clearTimeout(timer);
  }, [hovered, visualMotion]);
  const stopPreview = () => {
    setHovered(false);
    setPlayMotion(false);
  };

  const previewCard = () => {
    if (loading || incompatible) return;
    if (adoptedAvailable) onPreviewMedia(adopted);
    else onPreviewPackAsset?.(card);
  };

  const actionState = loading
    ? "loading"
    : !ready
      ? "download"
      : !adoptedAvailable
        ? "adopt"
        : "ready";

  const actionLabel = incompatible
    ? t("bin.incompatibleEngine")
    : downloading
      ? (canCancelDownload
        ? t("bin.cancelDownload", { percent: downloadPercent })
        : t("bin.downloading", { percent: downloadPercent }))
      : !ready
        ? t("bin.download")
        : !adoptedAvailable
          ? t("bin.adopt")
          : t("bin.addToTimeline");

  return <BinCard
    selected={isSelected}
    draggable={adoptedAvailable && !incompatible}
    disabled={disabled || loading || incompatible}
    ariaPressed={isSelected}
    title={incompatible ? t("bin.incompatibleEngine") : downloading ? actionLabel : description}
    badge={used ? t("bin.card.added") : undefined}
    duration={durationLabel}
    onPointerEnter={event => {
      if (visualMotion !== undefined && event.pointerType === "mouse" && event.buttons === 0
        && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) setHovered(true);
    }}
    onPointerLeave={stopPreview}
    onPointerCancel={stopPreview}
    onPointerDown={event => {
      stopPreview();
      if (adoptedAvailable && !incompatible && event.button === 0) {
        onBeginMediaDrag(event, adopted, previewCard);
      }
    }}
    onClick={event => {
      if (loading || incompatible) return;
      if (adoptedAvailable) {
        if (event.detail === 0) previewCard();
      } else {
        previewCard();
      }
    }}
    onDoubleClick={() => { if (adoptedAvailable && !incompatible) onPlaceMedia(adopted); }}
    media={card.assetKind === "audio"
      ? (hasStaticWaveform ? (
        <StaticWaveform peaks={staticWaveform} placeholder={<studioIcons.audio size={22}/>}/>
      ) : (
        <studioIcons.audio size={22}/>
      ))
      : <>
        {(activeVisualPoster === undefined || readyPoster !== activeVisualPoster) && <studioIcons.assets size={22}/>}
        {activeVisualPoster !== undefined && (
          <img
            key={activeVisualPoster}
            className={`nle-bin-media${readyPoster === activeVisualPoster ? " is-ready" : ""}`}
            src={client.resolveUrl(activeVisualPoster)}
            alt=""
            loading="lazy"
            decoding="async"
            onLoad={() => setReadyPoster(activeVisualPoster)}
            onError={() => {
              setPosterFailed(activeVisualPoster);
              setReadyPoster(undefined);
            }}
          />
        )}
        {playMotion && visualMotion !== undefined && <CatalogMotionPreview key={visualMotion} source={visualMotion}/>}
      </>}
    name={<span className="nle-bin-card-name nle-bin-card-name-plain" title={assetTitle}>{assetTitle}</span>}
    action={incompatible ? undefined : {
      state: actionState,
      label: actionLabel,
      cancellable: canCancelDownload,
      disabled: disabled || (loading && !canCancelDownload),
      onClick: () => {
        if (canCancelDownload) {
          onCancelInstall(card.packId);
          return;
        }
        if (loading) return;
        if (!ready) onDownloadShelfCard?.(card);
        else if (!adoptedAvailable) onAdoptShelfAsset?.(card);
        else onPlaceMedia(adopted);
      },
    }}
  />;
}

type ShelfBrowserItem =
  | { readonly kind: "offering"; readonly key: string; readonly title: string; readonly subcategories: readonly string[]; readonly item: ShelfOfferingCardItem }
  | { readonly kind: "asset"; readonly key: string; readonly title: string; readonly subcategories: readonly string[]; readonly card: StudioShelfAssetCard };

function Browser({
  category, entries, media, usedMedia, componentDiagnostics, shelf, ensuringKey, installingPacks, installingPackJobs,
  activePreviewMediaId, activePreviewCardKey,
  onActivate, onPlaceMedia, onPreviewMedia, onPreviewPackAsset,
  onAdoptShelfOffering, onAdoptShelfAsset, onDownloadShelfCard, onCancelPackInstall,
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
  readonly shelf?: StudioShelfProjection | undefined;
  readonly ensuringKey?: string | undefined;
  readonly installingPacks?: ReadonlySet<string> | undefined;
  readonly installingPackJobs?: ReadonlyMap<string, StudioPackInstallJob> | undefined;
  readonly activePreviewMediaId?: string | undefined;
  readonly activePreviewCardKey?: string | undefined;
  readonly processSignals: ProcessSignals | undefined;
  readonly onActivate: (entry: NleStudioCatalogEntry) => void;
  readonly onPlaceMedia: (entry: NleStudioMediaEntry) => void;
  readonly onPreviewMedia: (entry: NleStudioMediaEntry) => void;
  readonly onPreviewPackAsset?: ((card: StudioShelfAssetCard) => void) | undefined;
  readonly onAdoptShelfOffering?: ((card: StudioShelfOfferingCard) => void) | undefined;
  readonly onAdoptShelfAsset?: ((card: StudioShelfAssetCard) => void) | undefined;
  readonly onDownloadShelfCard?: ((card: StudioShelfCard) => void) | undefined;
  readonly onCancelPackInstall?: ((packId: string) => void) | undefined;
}) {
  const t = useNleT();
  const locale = useLocale();
  const mainRef = useRef<HTMLDivElement>(null);
  const added = useMemo(() => new Set(usedMedia), [usedMedia]);

  const activeByOffering = useMemo(
    () => new Map(entries.map(entry => [`${entry.package}#${entry.offering}`, entry] as const)),
    [entries],
  );

  // Pure Shelf-driven sections for all 5 pure-card tabs (audio / text / component / effect / transition).
  const sections = useMemo(() => {
    const cardsForCategory = (shelf?.cards ?? []).filter(card => card.category === category);
    const items: ShelfBrowserItem[] = cardsForCategory.map(card => {
      if (card.kind === "asset") {
        return {
          kind: "asset",
          key: packCardKey(card.packId, card.id),
          title: resolvePackText(card.title, locale) || card.asset.split("/").at(-1) || card.asset,
          subcategories: card.subcategories ?? [],
          card,
        };
      }
      const built = buildShelfOfferingCardItem(card, activeByOffering, locale);
      return {
        kind: "offering",
        key: built.key,
        title: built.title,
        subcategories: built.subcategories,
        item: built,
      };
    });

    const built: { readonly id: string; readonly label: string; readonly items: readonly ShelfBrowserItem[] }[] = [];
    const declaredSubs = shelf?.subcategories[category] ?? [];
    const assigned = new Set<string>();

    for (const sub of declaredSubs) {
      const groupItems = items.filter(entry => entry.subcategories.includes(sub.id));
      if (groupItems.length > 0) {
        for (const entry of groupItems) assigned.add(entry.key);
        built.push({ id: `sub:${sub.id}`, label: resolvePackText(sub.label, locale) || sub.id, items: groupItems });
      }
    }

    const remaining = items.filter(entry => !assigned.has(entry.key));
    if (remaining.length > 0) {
      const defaultLabel = t(defaultCategoryLabelKeys[category] ?? "bin.general");
      const fallbackLabel = declaredSubs.length > 0 ? t("bin.other") : defaultLabel;
      built.push({ id: "default", label: fallbackLabel, items: remaining });
    }

    return built;
  }, [shelf, category, activeByOffering, locale, t]);

  const navChoices = useMemo(() => {
    if (sections.length > 0) return sections.map(({ id, label }) => ({ id, label }));
    return [{ id: "default", label: t(defaultCategoryLabelKeys[category] ?? "bin.general") }];
  }, [sections, category, t]);

  const sectionIds = useMemo(() => navChoices.map(c => c.id), [navChoices]);
  const { activeId, registerSection, jumpTo } = useSectionScrollSpy(mainRef, sectionIds);
  const showSectionHeaders = sections.length > 1;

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
            {showSectionHeaders && <h4 className="nle-bin-section-title">{section.label}</h4>}
            <div className="nle-preset-grid">{section.items.map(entry => (
              entry.kind === "asset" ? (
                <ShelfAssetCard
                  key={entry.key}
                  card={entry.card}
                  media={media}
                  ensuringKey={ensuringKey}
                  installingPacks={installingPacks}
                  installingPackJobs={installingPackJobs}
                  added={added}
                  disabled={disabled}
                  activePreviewMediaId={activePreviewMediaId}
                  activePreviewCardKey={activePreviewCardKey}
                  onPlaceMedia={onPlaceMedia}
                  onPreviewMedia={onPreviewMedia}
                  onPreviewPackAsset={onPreviewPackAsset}
                  onBeginMediaDrag={onBeginMediaDrag}
                  onAdoptShelfAsset={onAdoptShelfAsset}
                  onDownloadShelfCard={onDownloadShelfCard}
                  onCancelInstall={onCancelPackInstall}
                />
              ) : (
                <ShelfOfferingCard
                  key={entry.key}
                  item={entry.item}
                  disabled={disabled}
                  processSignals={processSignals}
                  ensuringKey={ensuringKey}
                  installingPacks={installingPacks}
                  installingPackJobs={installingPackJobs}
                  onBeginDrag={onBeginPresetDrag}
                  onActivate={onActivate}
                  onAdopt={onAdoptShelfOffering}
                  onDownload={onDownloadShelfCard}
                  onCancelInstall={onCancelPackInstall}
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
  media, shelf, ensuringKey, installingPacks, installingPackJobs, usedMedia, disabled, folderDrop,
  activePreviewMediaId, activePreviewCardKey,
  onImport, onEditMedia, onPlace, onPreview, onPreviewPackAsset, onOpenFolder, onBeginDrag,
  onAdoptShelfAsset, onDownloadShelfCard, onCancelPackInstall,
}: {
  readonly media: NleStudioMediaProjection;
  readonly shelf?: StudioShelfProjection | undefined;
  readonly ensuringKey?: string | undefined;
  readonly installingPacks?: ReadonlySet<string> | undefined;
  readonly installingPackJobs?: ReadonlyMap<string, StudioPackInstallJob> | undefined;
  readonly usedMedia: readonly string[];
  readonly disabled: boolean;
  readonly folderDrop: string | null | undefined;
  readonly activePreviewMediaId?: string | undefined;
  readonly activePreviewCardKey?: string | undefined;
  readonly onImport: (files: readonly File[], folder: string | null) => void;
  readonly onEditMedia: (change: ProjectAssetChange) => void;
  readonly onPlace: (entry: NleStudioMediaEntry) => void;
  readonly onPreview: (entry: NleStudioMediaEntry) => void;
  readonly onPreviewPackAsset?: ((card: StudioShelfAssetCard) => void) | undefined;
  readonly onOpenFolder: () => void;
  readonly onBeginDrag: (event: PointerEvent, entry: NleStudioMediaEntry, onClick: () => void) => void;
  readonly onAdoptShelfAsset?: ((card: StudioShelfAssetCard) => void) | undefined;
  readonly onDownloadShelfCard?: ((card: StudioShelfCard) => void) | undefined;
  readonly onCancelPackInstall?: ((packId: string) => void) | undefined;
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

  // Pure audiovisual (`video` / `image`) Shelf asset cards in the `asset` tab.
  const stockSections = useMemo(() => {
    const assetCards = (shelf?.cards ?? []).filter(
      (card): card is StudioShelfAssetCard => card.kind === "asset" && card.category === "asset",
    );

    const curatedSubs = shelf?.subcategories.asset ?? [];
    const sections: { readonly id: string; readonly label: string; readonly items: readonly StudioShelfAssetCard[] }[] = [];
    if (curatedSubs.length > 0) {
      const assigned = new Set<string>();
      for (const sub of curatedSubs) {
        const raw = assetCards.filter(card => (card.subcategories ?? []).includes(sub.id));
        if (raw.length === 0) continue;
        for (const card of raw) assigned.add(packCardKey(card.packId, card.id));
        sections.push({
          id: `stock:sub:${sub.id}`,
          label: resolvePackText(sub.label, locale) || sub.id,
          items: raw,
        });
      }
      const uncategorized = assetCards.filter(card => !assigned.has(packCardKey(card.packId, card.id)));
      if (uncategorized.length > 0) {
        sections.push({
          id: "stock:other",
          label: t("bin.other"),
          items: uncategorized,
        });
      }
    } else if (assetCards.length > 0) {
      sections.push({ id: "stock:media", label: t("bin.stock.media"), items: assetCards });
    }
    return sections;
  }, [shelf, locale, t]);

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
    const showHeaders = stockSections.length > 1;
    return <div ref={libraryElement} className="nle-bin-subpanel">
      <BinCategories
        current={stockActiveId}
        dividerAfter={stockSections.length > 0 ? "local" : undefined}
        onSelect={handleSelectAssetNav}
        choices={assetNavChoices}/>
      <div className="nle-bin-main" ref={stockMainRef}>
        {stockSections.map(section => section.items.length === 0 ? null : (
          <section key={section.id} ref={registerStockSection(section.id)} className="nle-bin-section">
            {showHeaders && <h4 className="nle-bin-section-title">{section.label}</h4>}
            <div className="nle-preset-grid">{section.items.map(card => (
              <ShelfAssetCard
                key={packCardKey(card.packId, card.id)}
                card={card}
                media={media}
                ensuringKey={ensuringKey}
                installingPacks={installingPacks}
                installingPackJobs={installingPackJobs}
                added={added}
                disabled={disabled}
                activePreviewMediaId={activePreviewMediaId}
                activePreviewCardKey={activePreviewCardKey}
                onPlaceMedia={onPlace}
                onPreviewMedia={onPreview}
                onPreviewPackAsset={onPreviewPackAsset}
                onBeginMediaDrag={onBeginDrag}
                onAdoptShelfAsset={onAdoptShelfAsset}
                onDownloadShelfCard={onDownloadShelfCard}
                onCancelInstall={onCancelPackInstall}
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
  tab, catalog, media, shelf, ensuringKey, installingPacks, installingPackJobs, usedMedia, disabled, folderDrop,
  activePreviewMediaId, activePreviewCardKey,
  onImportMedia, onEditMedia, onPlaceMedia,
  onPreviewMedia, onPreviewPackAsset, onOpenMediaFolder, onBeginMediaDrag, onBeginPresetDrag,
  processSignals, onActivate, onAdoptShelfOffering, onAdoptShelfAsset, onDownloadShelfCard, onCancelPackInstall,
}: {
  readonly tab: BinTab;
  readonly catalog: NleStudioCatalogProjection;
  readonly media: NleStudioMediaProjection;
  readonly shelf?: StudioShelfProjection | undefined;
  readonly ensuringKey?: string | undefined;
  readonly installingPacks?: ReadonlySet<string> | undefined;
  readonly installingPackJobs?: ReadonlyMap<string, StudioPackInstallJob> | undefined;
  readonly folderDrop: string | null | undefined;
  readonly usedMedia: readonly string[];
  readonly disabled: boolean;
  readonly activePreviewMediaId?: string | undefined;
  readonly activePreviewCardKey?: string | undefined;
  readonly onImportMedia: (files: readonly File[], folder: string | null) => void;
  readonly onEditMedia: (change: ProjectAssetChange) => void;
  readonly onPlaceMedia: (entry: NleStudioMediaEntry) => void;
  readonly onPreviewMedia: (entry: NleStudioMediaEntry) => void;
  readonly onPreviewPackAsset?: ((card: StudioShelfAssetCard) => void) | undefined;
  readonly onOpenMediaFolder: () => void;
  readonly onBeginPresetDrag: (event: PointerEvent, value: NleStudioCatalogEntry, onClick?: () => void) => void;
  readonly onBeginMediaDrag: (event: PointerEvent, entry: NleStudioMediaEntry, onClick: () => void) => void;
  readonly processSignals: ProcessSignals | undefined;
  readonly onActivate: (entry: NleStudioCatalogEntry) => void;
  readonly onAdoptShelfOffering?: ((card: StudioShelfOfferingCard) => void) | undefined;
  readonly onAdoptShelfAsset?: ((card: StudioShelfAssetCard) => void) | undefined;
  readonly onDownloadShelfCard?: ((card: StudioShelfCard) => void) | undefined;
  readonly onCancelPackInstall?: ((packId: string) => void) | undefined;
}) {
  if (tab === "assets") return <Assets media={media} shelf={shelf} ensuringKey={ensuringKey}
    installingPacks={installingPacks} installingPackJobs={installingPackJobs}
    usedMedia={usedMedia} disabled={disabled} folderDrop={folderDrop}
    activePreviewMediaId={activePreviewMediaId} activePreviewCardKey={activePreviewCardKey}
    onImport={onImportMedia} onEditMedia={onEditMedia} onPlace={onPlaceMedia}
    onPreview={onPreviewMedia} onPreviewPackAsset={onPreviewPackAsset} onOpenFolder={onOpenMediaFolder} onBeginDrag={onBeginMediaDrag}
    onAdoptShelfAsset={onAdoptShelfAsset} onDownloadShelfCard={onDownloadShelfCard} onCancelPackInstall={onCancelPackInstall}/>;
  return <Browser category={tab} entries={catalog.entries}
    media={media}
    usedMedia={usedMedia}
    componentDiagnostics={catalog.componentDiagnostics}
    shelf={shelf} ensuringKey={ensuringKey} installingPacks={installingPacks} installingPackJobs={installingPackJobs}
    activePreviewMediaId={activePreviewMediaId} activePreviewCardKey={activePreviewCardKey}
    disabled={disabled} processSignals={processSignals}
    onBeginPresetDrag={onBeginPresetDrag} onBeginMediaDrag={onBeginMediaDrag}
    onActivate={onActivate} onPlaceMedia={onPlaceMedia}
    onPreviewMedia={onPreviewMedia} onPreviewPackAsset={onPreviewPackAsset}
    onAdoptShelfOffering={onAdoptShelfOffering} onAdoptShelfAsset={onAdoptShelfAsset}
    onDownloadShelfCard={onDownloadShelfCard} onCancelPackInstall={onCancelPackInstall}/>;
}
