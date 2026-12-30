import { mediaFileLabel } from "@hypit/nle/session/shared";
import { ContextMenu } from "@base-ui/react/context-menu";
import { AlertDialog } from "@base-ui/react/alert-dialog";
import { Menu } from "@base-ui/react/menu";
import type { ProjectAssetChange, ProjectAssetFolder } from "@hypit/media/asset/service";
import { ChevronRight, Plus, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { exactTemporalRational, type ExactTemporalValue } from "@hypit/temporal/algebra";
import type {
  NleStudioCatalogEntry,
  NleStudioCatalogProjection,
  NleStudioMediaEntry,
  NleStudioMediaProjection,
} from "@hypit/nle/session/protocol";
import { useLocale } from "../shared/i18n.js";
import { canApplyCatalogProcessToStack } from "./catalogDrag.js";
import { IconButton } from "./common.js";
import { useNleT, type NleMessageKey } from "./i18n.js";
import { MediaThumbnail } from "./MediaThumbnail.js";
import type { BinTab } from "./StudioBinTabs.js";
import { EditorDialog } from "./EditorDialog.js";
import { LibraryDisplayOptions } from "./LibraryDisplayOptions.js";
import { arrangeLibraryItems, filterLibraryFolders, libraryMediaType, type LibraryFilter, type LibrarySort } from "./library-media.js";
import { useMarqueeSelection } from "./useMarqueeSelection.js";
import { componentMediaUrl, useNleClient } from "./api.js";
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

function MediaCardName({ name, extensionLength }: { readonly name: string; readonly extensionLength: number }) {
  const stem = name.slice(0, name.length - extensionLength);
  const suffix = useMemo(() => [...fileNameSegments.segment(stem)].at(-6)?.index ?? 0, [stem]);
  return <span className="nle-bin-card-name" title={name}>
    <span className="nle-bin-card-name-prefix">{name.slice(0, suffix)}</span>
    <span className="nle-bin-card-name-suffix">{name.slice(suffix)}</span>
  </span>;
}

type BinCardAction = {
  readonly label: string;
  readonly disabled?: boolean | undefined;
  readonly onClick: () => void;
};

/** Single unified card primitive shared by the Assets and Components tabs (CSS Grid subgrid). */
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
          label={action.label}
          disabled={action.disabled === true}
          onClick={action.onClick}
        >
          <Plus size={14}/>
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

function CatalogMotionPreview({ source }: { readonly source: string }) {
  const client = useNleClient();
  const [playing, setPlaying] = useState(false);
  return <video className={`nle-bin-media${playing ? " is-playing" : ""}`} src={client.resolveUrl(source)} autoPlay muted loop playsInline
    onPlaying={() => setPlaying(true)} onError={() => setPlaying(false)}/>;
}

type ComponentRoleFilter = "all" | "text" | "elements" | "effects" | "transitions" | "audio";

const componentRoleFilters: readonly { readonly id: ComponentRoleFilter; readonly labelKey: NleMessageKey }[] = [
  { id: "all", labelKey: "bin.components.filter.all" },
  { id: "text", labelKey: "bin.components.filter.text" },
  { id: "elements", labelKey: "bin.components.filter.elements" },
  { id: "effects", labelKey: "bin.components.filter.effects" },
  { id: "transitions", labelKey: "bin.components.filter.transitions" },
  { id: "audio", labelKey: "bin.components.filter.audio" },
];

function matchesComponentRoleFilter(entry: NleStudioCatalogEntry, filter: ComponentRoleFilter): boolean {
  switch (filter) {
    case "all": return true;
    case "text": return entry.kind === "component" && entry.timeline === "text";
    case "elements": return entry.kind === "component" && entry.timeline !== "text";
    case "effects": return entry.kind === "process" && entry.medium === "picture";
    case "transitions": return entry.kind === "transition";
    case "audio": return entry.kind === "process" && entry.medium === "audio";
  }
}

function OfferingCard({ entry, disabled, processSignals, onBeginDrag, onActivate }: {
  readonly entry: NleStudioCatalogEntry;
  readonly disabled: boolean;
  readonly processSignals: ProcessSignals | undefined;
  readonly onBeginDrag: (event: PointerEvent, entry: NleStudioCatalogEntry, onClick?: () => void) => void;
  readonly onActivate: (entry: NleStudioCatalogEntry) => void;
}) {
  const t = useNleT();
  const client = useNleClient();
  const isProcess = entry.kind === "process";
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
  const unavailable = disabled || (isProcess && !canApplyProcess);

  const fallbackIconKey = (() => {
    switch (entry.kind) {
      case "component":
        return entry.timeline === "text" ? "text" : entry.timeline === "stamp" ? "sticker" : "component";
      case "process":
        return entry.medium === "audio" ? "audioEffect" : entry.temporal ? "animation" : "effect";
      case "transition":
        return "transition";
    }
  })();
  const Icon = studioIcons[fallbackIconKey] ?? studioIcons.component;

  const poster = entry.card?.poster === undefined
    ? undefined
    : componentMediaUrl(client.projectId, entry.component, entry.card.poster, entry.card.posterVersion);
  const motion = entry.card?.motion === undefined
    ? undefined
    : componentMediaUrl(client.projectId, entry.component, entry.card.motion, entry.card.motionVersion);

  const [readyPoster, setReadyPoster] = useState<string>();
  const [hovered, setHovered] = useState(false);
  const [playMotion, setPlayMotion] = useState(false);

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
    if (unavailable) return;
    onActivate(entry);
  };

  const actionLabel = isProcess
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

  const refLabel = entry.offering === "default" ? entry.component : `${entry.component}#${entry.offering}`;
  const cardTitle = entry.description ?? `${entry.title} (${refLabel})`;

  return <BinCard
    disabled={disabled}
    draggable={!disabled}
    title={cardTitle}
    action={{
      label: actionLabel,
      disabled: unavailable,
      onClick: invoke,
    }}
    onPointerEnter={event => {
      if (motion !== undefined && event.pointerType === "mouse" && event.buttons === 0
        && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) setHovered(true);
    }}
    onPointerLeave={stopPreview}
    onPointerCancel={stopPreview}
    onPointerDown={event => {
      stopPreview();
      if (!disabled) onBeginDrag(event, entry, invoke);
    }}
    onClick={event => {
      if (event.detail === 0) invoke();
    }}
    media={<>
      {(poster === undefined || readyPoster !== poster) && <Icon size={22}/>}
      {poster !== undefined && <img key={poster} className={`nle-bin-media${readyPoster === poster ? " is-ready" : ""}`}
        src={client.resolveUrl(poster)} alt="" loading="lazy" decoding="async"
        onLoad={() => setReadyPoster(poster)} onError={() => setReadyPoster(undefined)}/>}
      {playMotion && motion !== undefined && <CatalogMotionPreview key={motion} source={motion}/>}
    </>}
    name={<span className="nle-bin-card-name nle-bin-card-name-plain" title={entry.title}>{entry.title}</span>}
  />;
}

type DerivedComponentFolder = {
  readonly id: string;
  readonly name: string;
};

function ComponentsBrowser({
  entries,
  componentDiagnostics,
  disabled,
  processSignals,
  onBeginPresetDrag,
  onActivate,
}: {
  readonly entries: readonly NleStudioCatalogEntry[];
  readonly componentDiagnostics?: NleStudioCatalogProjection["componentDiagnostics"] | undefined;
  readonly disabled: boolean;
  readonly processSignals: ProcessSignals | undefined;
  readonly onBeginPresetDrag: (event: PointerEvent, entry: NleStudioCatalogEntry, onClick?: () => void) => void;
  readonly onActivate: (entry: NleStudioCatalogEntry) => void;
}) {
  const t = useNleT();
  const locale = useLocale();
  const [query, setQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState<ComponentRoleFilter>("all");
  const [folderPath, setFolderPath] = useState<string | null>(null);
  const breadcrumbs = useRef<HTMLElement>(null);
  const search = query.trim().toLocaleLowerCase();

  const roleEntries = useMemo(
    () => entries.filter(entry => matchesComponentRoleFilter(entry, roleFilter)),
    [entries, roleFilter],
  );

  const hasAnyFolders = useMemo(
    () => roleEntries.some(entry => entry.component.includes("/")),
    [roleEntries],
  );

  const effectiveFolder = useMemo(() => {
    if (folderPath === null || search.length > 0) return null;
    const parts = folderPath.split("/");
    for (let depth = parts.length; depth > 0; depth -= 1) {
      const candidate = parts.slice(0, depth).join("/");
      const prefix = `${candidate}/`;
      if (roleEntries.some(entry => entry.component.startsWith(prefix))) {
        return candidate;
      }
    }
    return null;
  }, [folderPath, roleEntries, search]);

  const breadcrumbTrail = useMemo(() => {
    if (effectiveFolder === null) return [] as readonly { readonly id: string; readonly name: string }[];
    const segments = effectiveFolder.split("/");
    return segments.map((name, index) => ({
      id: segments.slice(0, index + 1).join("/"),
      name,
    }));
  }, [effectiveFolder]);

  useEffect(() => {
    const nav = breadcrumbs.current;
    if (nav) nav.scrollLeft = nav.scrollWidth;
  }, [effectiveFolder]);

  const { visibleFolders, visibleEntries } = useMemo(() => {
    const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
    const sortEntries = (list: readonly NleStudioCatalogEntry[]) => [...list].sort((a, b) =>
      a.component.localeCompare(b.component)
      || collator.compare(a.title, b.title)
      || a.offering.localeCompare(b.offering));

    if (search.length > 0) {
      const matched = roleEntries.filter(entry =>
        entry.title.toLocaleLowerCase().includes(search)
        || entry.component.toLocaleLowerCase().includes(search)
        || entry.offering.toLocaleLowerCase().includes(search)
        || (entry.description?.toLocaleLowerCase().includes(search) ?? false));
      return { visibleFolders: [] as readonly DerivedComponentFolder[], visibleEntries: sortEntries(matched) };
    }

    const currentParts = effectiveFolder === null ? [] : effectiveFolder.split("/");
    const folderMap = new Map<string, DerivedComponentFolder>();
    const direct: NleStudioCatalogEntry[] = [];

    for (const entry of roleEntries) {
      const parts = entry.component.split("/");
      const dirParts = parts.slice(0, -1);
      if (dirParts.length < currentParts.length) continue;
      let matchesPrefix = true;
      for (let i = 0; i < currentParts.length; i += 1) {
        if (dirParts[i] !== currentParts[i]) {
          matchesPrefix = false;
          break;
        }
      }
      if (!matchesPrefix) continue;
      if (dirParts.length === currentParts.length) {
        direct.push(entry);
      } else {
        const seg = dirParts[currentParts.length]!;
        const id = currentParts.length === 0 ? seg : `${effectiveFolder}/${seg}`;
        if (!folderMap.has(id)) folderMap.set(id, { id, name: seg });
      }
    }

    const sortedFolders = [...folderMap.values()].sort((a, b) => collator.compare(a.name, b.name));

    return {
      visibleFolders: sortedFolders,
      visibleEntries: sortEntries(direct),
    };
  }, [effectiveFolder, locale, roleEntries, search]);

  const openFolder = (next: string | null) => {
    setFolderPath(next);
    setQuery("");
  };

  const searchPlaceholder = t("bin.components.searchPlaceholder");
  const emptyMessage = entries.length === 0
    ? t("bin.components.empty")
    : t("bin.components.noMatch");

  return <div className="nle-components-browser library-editor">
    <div className="library-toolbar">
      <label className="library-search">
        <Search size={14} aria-hidden="true"/>
        <span className="library-search-field">
          <input value={query} aria-label={t("bin.components.searchAria")} placeholder={searchPlaceholder}
            onChange={event => setQuery(event.target.value)}/>
          <span className="library-search-placeholder" aria-hidden="true">{searchPlaceholder}</span>
        </span>
      </label>
    </div>
    <div className="library-heading">
      <div className="nle-components-filters" role="group" aria-label={t("bin.components.filterAria")}>
        {componentRoleFilters.map(({ id, labelKey }) => (
          <button
            key={id}
            type="button"
            className="nle-components-filter-pill"
            aria-pressed={roleFilter === id}
            onClick={() => setRoleFilter(id)}
          >
            {t(labelKey)}
          </button>
        ))}
      </div>
      {search.length === 0 && (hasAnyFolders || effectiveFolder !== null) && (
        <nav className="library-breadcrumb" aria-label={t("bin.media.foldersAria")} ref={breadcrumbs}>
          <button type="button" onClick={() => openFolder(null)}>{t("bin.all")}</button>
          {breadcrumbTrail.map(part => <span key={part.id}><ChevronRight size={12} aria-hidden="true"/>
            <button type="button" onClick={() => openFolder(part.id)} title={part.name}>{part.name}</button>
          </span>)}
        </nav>
      )}
    </div>
    <div className="nle-bin-main nle-components-grid">
      {(componentDiagnostics?.length ?? 0) > 0 && (
        <div className="nle-bin-diagnostics" role="status">
          {componentDiagnostics!.map((diag, index) => (
            <p key={`${diag.component}:${diag.offering ?? ""}:${diag.path}:${index}`} title={diag.message}>
              <strong>{diag.path}</strong>: {diag.message}
            </p>
          ))}
        </div>
      )}
      {visibleFolders.length === 0 && visibleEntries.length === 0
        ? <p className="nle-preset-empty">{emptyMessage}</p>
        : <div className="nle-preset-grid">
          {visibleFolders.map(folder => (
            <button
              key={folder.id}
              type="button"
              className="library-folder"
              aria-label={t("bin.media.openFolder", { name: folder.name })}
              onClick={() => openFolder(folder.id)}
            >
              <span className="nle-bin-thumb library-folder-thumbnail" aria-hidden="true"/>
              <span className="nle-bin-card-name library-folder-name" title={folder.name}>{folder.name}</span>
            </button>
          ))}
          {visibleEntries.map(entry => (
            <OfferingCard
              key={`${entry.component}#${entry.offering}`}
              entry={entry}
              disabled={disabled}
              processSignals={processSignals}
              onBeginDrag={onBeginPresetDrag}
              onActivate={onActivate}
            />
          ))}
        </div>}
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
  | { readonly kind: "create"; readonly parent: string; readonly name: string }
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
  media, usedMedia, disabled, folderDrop,
  onImport, onEditMedia, onPlace, onPreview, onOpenFolder, onBeginDrag,
}: {
  readonly media: NleStudioMediaProjection;
  readonly usedMedia: readonly string[];
  readonly disabled: boolean;
  readonly folderDrop: string | undefined;
  readonly onImport: (files: readonly File[], folder: string) => void;
  readonly onEditMedia: (change: ProjectAssetChange) => void;
  readonly onPlace: (entry: NleStudioMediaEntry) => void;
  readonly onPreview: (entry: NleStudioMediaEntry) => void;
  readonly onOpenFolder: () => void;
  readonly onBeginDrag: (event: PointerEvent, entry: NleStudioMediaEntry, onClick: () => void) => void;
}) {
  const t = useNleT();
  const [query, setQuery] = useState("");
  const rootFolder = media.root.path;
  const [openedFolder, setOpenedFolder] = useState(rootFolder);
  const [listView, setListView] = useState(false);
  const [sort, setSort] = useState<LibrarySort>({ field: "createdAt", direction: "ascending" });
  const [filter, setFilter] = useState<LibraryFilter>("all");
  const [dialog, setDialog] = useState<LibraryDialog>();
  const [selection, setSelection] = useState<readonly string[]>([]);
  const [dragging, setDragging] = useState(false);
  const libraryElement = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const breadcrumbs = useRef<HTMLElement>(null);
  const added = useMemo(() => new Set(usedMedia), [usedMedia]);
  const search = query.trim().toLocaleLowerCase();

  const locations = useMemo(() => folderLocations(media.root.folders), [media.root.folders]);
  const current = locations.find(({ folder }) => folder.path === openedFolder);
  const activeFolder = current?.folder.path ?? rootFolder;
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
    const ids = new Set(items.map(item => item.kind === "folder" ? item.value.path : item.value.id));
    setSelection(current => current.every(id => ids.has(id)) ? current : current.filter(id => ids.has(id)));
  }, [items]);
  useEffect(() => {
    const nav = breadcrumbs.current;
    if (nav) nav.scrollLeft = nav.scrollWidth;
  }, [activeFolder]);
  const mediaSearchPlaceholder = t("bin.media.searchFilename");
  const emptyMessage = search || filter !== "all" ? t("bin.media.noMatch")
    : activeFolder === rootFolder ? t("bin.media.empty") : t("bin.media.folderEmpty");
  const accept = (files: FileList | null) => {
    const selectedFiles = files === null ? [] : Array.from(files);
    if (selectedFiles.length > 0) onImport(selectedFiles, activeFolder);
  };
  const openFolder = (next: string) => {
    setOpenedFolder(next);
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
    if (target.kind === "folder") onEditMedia({ kind: "folder.remove", folder: target.value.path });
    else onEditMedia({ kind: "asset.remove", asset: { path: target.value.id } });
  };

  return <div ref={libraryElement} className={`project-library library-editor${dragging ? " import-dragging" : ""}`}
    onDragEnter={event => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); setDragging(true); } }}
    onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
    onDragLeave={event => { const target = event.relatedTarget; if (!(target instanceof Node) || !event.currentTarget.contains(target)) setDragging(false); }}
    onDrop={event => { event.preventDefault(); setDragging(false); if (!disabled) accept(event.dataTransfer.files); }}>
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
        <button type="button" onClick={() => openFolder(rootFolder)} data-media-folder-drop={canEdit ? rootFolder : undefined}
          data-drop-active={folderDrop === rootFolder}>{t("bin.all")}</button>
        {current?.trail.map(part => <span key={part.path}><ChevronRight size={12} aria-hidden="true"/>
          <button type="button" onClick={() => openFolder(part.path)} title={part.name}
            data-media-folder-drop={canEdit ? part.path : undefined} data-drop-active={folderDrop === part.path}>{part.name}</button>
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
          return <ContextMenu.Root key={folder.path} disabled={!canEdit}>
            <ContextMenu.Trigger render={<button type="button" className="library-folder"
              data-selected={selected.has(folder.path) ? "true" : undefined}
              aria-label={t("bin.media.openFolder", { name: folder.name })} aria-pressed={selected.has(folder.path)} data-library-entry={folder.path}
              data-media-folder-drop={canEdit ? folder.path : undefined} data-drop-active={folderDrop === folder.path}
              onClick={event => {
                if (event.metaKey || event.ctrlKey) toggleSelection(folder.path);
                else openFolder(folder.path);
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
          if (kind === "folder") onEditMedia({ kind: "folder.rename", folder: value.path, name });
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
  tab, catalog, media, usedMedia, disabled, folderDrop,
  onImportMedia, onEditMedia, onPlaceMedia,
  onPreviewMedia, onOpenMediaFolder, onBeginMediaDrag, onBeginPresetDrag,
  processSignals, onActivate,
}: {
  readonly tab: BinTab;
  readonly catalog: NleStudioCatalogProjection;
  readonly media: NleStudioMediaProjection;
  readonly folderDrop: string | undefined;
  readonly usedMedia: readonly string[];
  readonly disabled: boolean;
  readonly onImportMedia: (files: readonly File[], folder: string) => void;
  readonly onEditMedia: (change: ProjectAssetChange) => void;
  readonly onPlaceMedia: (entry: NleStudioMediaEntry) => void;
  readonly onPreviewMedia: (entry: NleStudioMediaEntry) => void;
  readonly onOpenMediaFolder: () => void;
  readonly onBeginPresetDrag: (event: PointerEvent, value: NleStudioCatalogEntry, onClick?: () => void) => void;
  readonly onBeginMediaDrag: (event: PointerEvent, entry: NleStudioMediaEntry, onClick: () => void) => void;
  readonly processSignals: ProcessSignals | undefined;
  readonly onActivate: (entry: NleStudioCatalogEntry) => void;
}) {
  if (tab === "assets") return <Assets media={media}
    usedMedia={usedMedia} disabled={disabled} folderDrop={folderDrop}
    onImport={onImportMedia} onEditMedia={onEditMedia} onPlace={onPlaceMedia}
    onPreview={onPreviewMedia} onOpenFolder={onOpenMediaFolder} onBeginDrag={onBeginMediaDrag}/>;
  return <ComponentsBrowser
    entries={catalog.entries}
    componentDiagnostics={catalog.componentDiagnostics}
    disabled={disabled}
    processSignals={processSignals}
    onBeginPresetDrag={onBeginPresetDrag}
    onActivate={onActivate}
  />;
}
