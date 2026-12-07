import { studioText as localize } from "./studio-locale.js";
import { mediaFileLabel } from "@hypit/nle/session/shared";
import { catalogSubcategories } from "@hypit/nle/session/shared";
import { ContextMenu } from "@base-ui/react/context-menu";
import { AlertDialog } from "@base-ui/react/alert-dialog";
import type { ProjectMediaAssetChange, ProjectMediaLibraryChange, ProjectMediaLibraryFolder } from "@hypit/media/asset/service";
import { ArrowDownToLine, ChevronRight, Copy, LoaderCircle, Plus, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { exactTemporalRational, type ExactTemporalValue } from "@hypit/temporal/algebra";
import type {
  NleStudioCatalogEntry,
  NleStudioCatalogProjection,
  NleStudioMediaEntry,
  NleStudioMediaLibraryProjection,
  NleStudioMediaProjection,
} from "@hypit/nle/session/protocol";
import { catalogDragId } from "./catalogDrag.js";
import { IconButton } from "./common.js";
import { MediaThumbnail } from "./MediaThumbnail.js";
import type { BinTab } from "./StudioBinTabs.js";
import { EditorDialog } from "./EditorDialog.js";
import { LibraryDisplayOptions } from "./LibraryDisplayOptions.js";
import { arrangeLibraryItems, filterLibraryFolders, type LibraryFilter, type LibrarySort } from "./library-media.js";
import { useMarqueeSelection } from "./useMarqueeSelection.js";
import {
  resolveStudioUrl,
  type StudioGlobalLibraryAsset,
  type StudioGlobalLibraryComponent,
  type StudioGlobalLibraryProjection,
} from "./api.js";
import { studioIcons } from "./studio-icons.js";

type ProcessSignals = Readonly<Record<"picture" | "audio", boolean>>;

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
  readonly onSelect?: (id: string) => void;
  readonly dividerAfter?: string | undefined;
}) {
  return <nav className="nle-bin-categories" aria-label={document.documentElement.lang.startsWith("en") ? "Categories" : "栏目分类"}>
    {choices.map(({ id, label }) => <div key={id}>
      {onSelect === undefined
        ? <span aria-current={id === current ? "page" : undefined}>{label}</span>
        : <button type="button" aria-current={id === current ? "page" : undefined}
          onClick={() => onSelect(id)}>{label}</button>}
      {dividerAfter === id && <div className="nle-bin-scope-divider" aria-hidden="true"/>}
    </div>)}
  </nav>;
}

function CatalogMotionPreview({ source }: { readonly source: string }) {
  const [playing, setPlaying] = useState(false);
  return <video className={playing ? "is-playing" : undefined} src={resolveStudioUrl(source)} autoPlay muted loop playsInline
    onPlaying={() => setPlaying(true)} onError={() => setPlaying(false)}/>;
}

type UnifiedCatalogCardItem =
  | {
      readonly key: string;
      readonly package: string;
      readonly offering: string;
      readonly title: string;
      readonly category: NleStudioCatalogEntry["category"];
      readonly subcategory?: string;
      readonly resident: boolean;
      readonly active: NleStudioCatalogEntry;
      readonly global?: StudioGlobalLibraryComponent;
    }
  | {
      readonly key: string;
      readonly package: string;
      readonly offering: string;
      readonly title: string;
      readonly category: NleStudioCatalogEntry["category"];
      readonly subcategory?: string;
      readonly resident: boolean;
      readonly active?: undefined;
      readonly global: StudioGlobalLibraryComponent;
    };

function CatalogCard({ item, disabled, unavailable, loading, onBeginDrag, onActivate, onEnsure }: {
  readonly item: UnifiedCatalogCardItem;
  readonly disabled: boolean;
  readonly unavailable: boolean;
  readonly loading: boolean;
  readonly onBeginDrag: (event: PointerEvent, entry: NleStudioCatalogEntry) => void;
  readonly onActivate: (entry: NleStudioCatalogEntry) => void;
  readonly onEnsure?: ((entry: StudioGlobalLibraryComponent) => void) | undefined;
}) {
  const Icon = studioIcons[item.category] ?? studioIcons.component;
  const [readyPoster, setReadyPoster] = useState<string>();
  const [hovered, setHovered] = useState(false);
  const [playMotion, setPlayMotion] = useState(false);
  const poster = item.active?.preview?.poster ?? item.global?.posterUrl;
  const motion = item.active?.preview?.motion ?? item.global?.motionUrl;
  useEffect(() => {
    if (!hovered || motion === undefined) return;
    const timer = window.setTimeout(() => setPlayMotion(true), 140);
    return () => window.clearTimeout(timer);
  }, [hovered, motion]);
  const stopPreview = () => {
    setHovered(false);
    setPlayMotion(false);
  };
  return <button type="button" className="nle-preset-card" disabled={disabled || loading}
    onPointerEnter={event => {
      if (motion !== undefined && event.pointerType === "mouse" && event.buttons === 0
        && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) setHovered(true);
    }}
    onPointerLeave={stopPreview} onPointerCancel={stopPreview} onPointerDown={event => {
      stopPreview();
      if (item.active !== undefined) onBeginDrag(event, item.active);
    }} onClick={event => {
      if (loading) return;
      if (item.active !== undefined) {
        if (event.detail === 0 && !unavailable) onActivate(item.active);
      } else if (item.global !== undefined) {
        onEnsure?.(item.global);
      }
    }}>
    <span className="nle-preset-preview" aria-hidden="true">
      {(poster === undefined || readyPoster !== poster) && <Icon size={22}/>}
      {poster !== undefined && <img key={poster} className={readyPoster === poster ? "is-ready" : undefined}
        src={resolveStudioUrl(poster)} alt="" loading="lazy" decoding="async"
        onLoad={() => setReadyPoster(poster)} onError={() => setReadyPoster(undefined)}/>}
      {playMotion && motion !== undefined && <CatalogMotionPreview key={motion} source={motion}/>}
      {!item.resident && !loading && <span className="nle-preset-download" title={localize("点击按需下载并使用", "Download on demand")}>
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
  category, entries, componentDiagnostics, globalLibrary, ensuringKey,
  onActivate, onEnsureComponent, onEjectComponent, disabled, onBeginDrag, processSignals,
}: {
  readonly category: NleStudioCatalogEntry["category"];
  readonly disabled: boolean;
  readonly onBeginDrag: (event: PointerEvent, entry: NleStudioCatalogEntry) => void;
  readonly entries: readonly NleStudioCatalogEntry[];
  readonly componentDiagnostics?: NleStudioCatalogProjection["componentDiagnostics"] | undefined;
  readonly globalLibrary?: StudioGlobalLibraryProjection | undefined;
  readonly ensuringKey?: string | undefined;
  readonly processSignals: ProcessSignals | undefined;
  readonly onActivate: (entry: NleStudioCatalogEntry) => void;
  readonly onEnsureComponent?: ((entry: StudioGlobalLibraryComponent) => void) | undefined;
  readonly onEjectComponent?: ((packageName: string) => void) | undefined;
}) {
  const [query, setQuery] = useState("");
  const [subcategory, setSubcategory] = useState("");
  const [scope, setScope] = useState<"project" | "global">("global");
  const [residentOnly, setResidentOnly] = useState(false);
  const english = document.documentElement.lang.startsWith("en");

  const globalForCategory = useMemo(
    () => (globalLibrary?.components ?? []).filter(item => item.category === category),
    [globalLibrary, category],
  );
  const globalPackageSet = useMemo(
    () => new Set((globalLibrary?.components ?? []).map(item => item.package)),
    [globalLibrary],
  );

  // Split strictly into two scopes: Project (local/* or project-only npm) vs Global Virtual Page Table (1:1 merged, zero duplicates)
  const { projectItems, globalItems, hasUnresident } = useMemo(() => {
    const projectList: UnifiedCatalogCardItem[] = [];
    const globalMap = new Map<string, UnifiedCatalogCardItem>();

    for (const active of entries) {
      const key = `${active.package}#${active.offering}`;
      if (isProjectLocalPackage(active.package, globalPackageSet)) {
        projectList.push({
          key,
          package: active.package,
          offering: active.offering,
          title: active.title,
          category: active.category,
          ...(active.subcategory === undefined ? {} : { subcategory: active.subcategory }),
          resident: true,
          active,
        });
      } else {
        const matchedGlobal = globalForCategory.find(g => g.package === active.package && g.id === active.offering);
        globalMap.set(key, {
          key,
          package: active.package,
          offering: active.offering,
          title: active.title,
          category: active.category,
          ...(active.subcategory === undefined ? {} : { subcategory: active.subcategory }),
          resident: true,
          active,
          ...(matchedGlobal === undefined ? {} : { global: matchedGlobal }),
        });
      }
    }

    for (const remote of globalForCategory) {
      const key = `${remote.package}#${remote.id}`;
      if (globalMap.has(key)) continue;
      globalMap.set(key, {
        key,
        package: remote.package,
        offering: remote.id,
        title: remote.title,
        category,
        ...(remote.subcategory === undefined ? {} : { subcategory: remote.subcategory }),
        resident: remote.resident,
        global: remote,
      });
    }

    const globalList = [...globalMap.values()];
    return {
      projectItems: projectList,
      globalItems: globalList,
      hasUnresident: globalList.some(item => !item.resident),
    };
  }, [entries, globalForCategory, globalPackageSet, category]);

  const showProjectScope = projectItems.length > 0 || (category === "component" && (componentDiagnostics?.length ?? 0) > 0);
  const activeScope: "project" | "global" = showProjectScope ? scope : "global";
  const scopedItems = activeScope === "project" ? projectItems : globalItems;

  const categories = (catalogSubcategories[category] ?? []).filter(choice => scopedItems.some(entry => entry.subcategory === choice.id));
  const activeSubcategory = categories.some(choice => choice.id === subcategory) ? subcategory : "";
  const search = query.trim().toLocaleLowerCase();
  const filtered = scopedItems.filter(entry =>
    (activeSubcategory === "" || entry.subcategory === activeSubcategory)
    && (!residentOnly || activeScope !== "global" || entry.resident)
    && entry.title.toLocaleLowerCase().includes(search));

  const navChoices = [
    ...(showProjectScope ? [{ id: "scope:project", label: english ? "Project" : "本项目" }] : []),
    { id: "scope:global", label: english ? "Global Library" : "全局库" },
    ...(categories.length > 0 ? [
      { id: "sub:", label: english ? "All" : "全部" },
      ...categories.map(choice => ({ id: `sub:${choice.id}`, label: english ? choice.en : choice.zh })),
    ] : []),
  ];
  const currentNav = categories.length > 0 && activeSubcategory !== "" ? `sub:${activeSubcategory}` : `scope:${activeScope}`;

  return <div className="nle-bin-subpanel">
    <BinCategories
      current={currentNav}
      dividerAfter={categories.length > 0 ? "scope:global" : undefined}
      onSelect={id => {
        if (id === "scope:project") { setScope("project"); setSubcategory(""); }
        else if (id === "scope:global") { setScope("global"); setSubcategory(""); }
        else if (id.startsWith("sub:")) setSubcategory(id.slice(4));
      }}
      choices={navChoices}/>
    <div className="nle-bin-main">
      <div className="nle-bin-toolbar">
        <label className="nle-preset-search">
          <Search size={14} aria-hidden="true"/>
          <input value={query} aria-label={english ? "Search offerings" : "搜索条目"}
            placeholder={english ? "Search" : "搜索"} onChange={event => setQuery(event.target.value)}/>
        </label>
        {activeScope === "global" && hasUnresident && (
          <div className="nle-bin-resident-filter" role="group" aria-label={english ? "Filter resident items" : "筛选下载状态"}>
            <button type="button" aria-pressed={!residentOnly} onClick={() => setResidentOnly(false)}>
              {english ? "All" : "全部"}
            </button>
            <button type="button" aria-pressed={residentOnly} onClick={() => setResidentOnly(true)}>
              {english ? "Downloaded" : "已下载"}
            </button>
          </div>
        )}
      </div>
      {filtered.length === 0 ? <p className="nle-preset-empty">{search
        ? (english ? "No matching offerings" : "没有匹配的条目") : (english ? "No offerings" : "暂无条目")}</p>
        : <div className="nle-preset-grid">{filtered.map(item => {
          const isProcess = item.active?.kind === "process" || item.global?.kind === "process";
          const medium = item.active?.kind === "process" ? item.active.medium : (item.global?.medium ?? "picture");
          const unavailable = disabled || (isProcess && !processSignals?.[medium]);
          const loading = ensuringKey === item.key;
          const actionLabel = !item.resident
            ? (english ? "Download and apply" : "下载并应用")
            : isProcess ? (english ? "Apply to selected clips" : "应用到选中片段")
              : (item.active?.kind === "transition" || item.global?.kind === "transition")
                ? (english ? "Apply transition" : "应用转场")
                : (english ? "Add to timeline" : "添加到时间线");
          const canEject = activeScope === "global" && onEjectComponent !== undefined && !item.package.startsWith("local/");
          const cardArticle = <article className="nle-preset" key={item.key}>
            <CatalogCard item={item} disabled={disabled} unavailable={unavailable} loading={loading}
              onBeginDrag={onBeginDrag} onActivate={onActivate} onEnsure={onEnsureComponent}/>
            <IconButton className="nle-preset-add" label={actionLabel} disabled={unavailable || loading}
              onClick={() => {
                if (item.active !== undefined) onActivate(item.active);
                else if (item.global !== undefined) onEnsureComponent?.(item.global);
              }}>
              {loading ? <LoaderCircle size={13} className="nle-spin"/> : item.resident ? <Plus size={14}/> : <ArrowDownToLine size={13}/>}
            </IconButton>
          </article>;
          if (!canEject) return cardArticle;
          return <ContextMenu.Root key={item.key}>
            <ContextMenu.Trigger render={cardArticle}/>
            <ContextMenu.Portal><ContextMenu.Positioner className="dropdown-positioner">
              <ContextMenu.Popup className="dropdown-content dropdown-menu library-context-menu">
                <ContextMenu.Item className="dropdown-item" onClick={() => onEjectComponent(item.package)}>
                  <Copy size={13} aria-hidden="true"/> {english ? "Copy to Project (Eject)" : "复制到本项目修改"}
                </ContextMenu.Item>
              </ContextMenu.Popup>
            </ContextMenu.Positioner></ContextMenu.Portal>
          </ContextMenu.Root>;
        })}</div>}
      {activeScope === "project" && (componentDiagnostics?.length ?? 0) > 0 && (
        <div className="nle-bin-diagnostics" role="status">
          {componentDiagnostics!.map(diag => (
            <p key={diag.package} title={diag.message}>
              <strong>{diag.path}</strong>: {diag.message}
            </p>
          ))}
        </div>
      )}
    </div>
  </div>;
}

function AudioBin({
  media, catalogEntries, globalLibrary, usedMedia, ensuringKey, disabled,
  onPlaceMedia, onPreviewMedia, onBeginMediaDrag, onEnsureAsset, onActivateProcess, processSignals,
}: {
  readonly media: NleStudioMediaProjection;
  readonly catalogEntries: readonly NleStudioCatalogEntry[];
  readonly globalLibrary?: StudioGlobalLibraryProjection | undefined;
  readonly usedMedia: readonly string[];
  readonly ensuringKey?: string | undefined;
  readonly disabled: boolean;
  readonly onPlaceMedia: (entry: NleStudioMediaEntry) => void;
  readonly onPreviewMedia: (entry: NleStudioMediaEntry) => void;
  readonly onBeginMediaDrag: (event: PointerEvent, entry: NleStudioMediaEntry, onClick: () => void) => void;
  readonly onEnsureAsset?: ((asset: StudioGlobalLibraryAsset) => void) | undefined;
  readonly onActivateProcess: (entry: NleStudioCatalogEntry) => void;
  readonly processSignals: ProcessSignals | undefined;
}) {
  const [scope, setScope] = useState<"project" | "global">("project");
  const [query, setQuery] = useState("");
  const english = document.documentElement.lang.startsWith("en");
  const added = useMemo(() => new Set(usedMedia), [usedMedia]);
  const search = query.trim().toLocaleLowerCase();

  const projectAudio = useMemo(
    () => media.entries.filter(entry => entry.kind === "audio" && mediaFileLabel(entry).toLocaleLowerCase().includes(search)),
    [media.entries, search],
  );
  const globalAudioAssets = useMemo(
    () => (globalLibrary?.assets ?? []).filter(asset =>
      (asset.kind === "audio" || asset.category === "audio") && asset.title.toLocaleLowerCase().includes(search)),
    [globalLibrary, search],
  );
  const audioProcesses = useMemo(
    () => catalogEntries.filter(entry => entry.kind === "process" && entry.medium === "audio"
      && entry.title.toLocaleLowerCase().includes(search)),
    [catalogEntries, search],
  );
  const showProjectScope = projectAudio.length > 0 || audioProcesses.some(p => p.package.startsWith("local/"));
  const activeScope: "project" | "global" = showProjectScope ? scope : (globalAudioAssets.length > 0 || audioProcesses.length > 0 ? "global" : "project");

  return <div className="nle-bin-subpanel">
    <BinCategories
      current={`scope:${activeScope}`}
      onSelect={id => setScope(id === "scope:project" ? "project" : "global")}
      choices={[
        { id: "scope:project", label: english ? "Project" : "本项目" },
        { id: "scope:global", label: english ? "Global Library" : "全局库" },
      ]}/>
    <div className="nle-bin-main">
      <div className="nle-bin-toolbar">
        <label className="nle-preset-search">
          <Search size={14} aria-hidden="true"/>
          <input value={query} aria-label={english ? "Search audio" : "搜索音频"}
            placeholder={english ? "Search audio" : "搜索音频"} onChange={event => setQuery(event.target.value)}/>
        </label>
      </div>
      {activeScope === "project" ? (
        projectAudio.length === 0 ? <p className="nle-preset-empty">{english ? "No audio in project" : "项目暂无音频素材，可从素材栏导入或从全局库拉取"}</p>
          : <div className="nle-preset-grid">{projectAudio.map(entry => {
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
                  {used && <span className="library-added">{localize("已添加", "Added")}</span>}
                  {duration !== undefined && <span className="library-duration">{duration}</span>}
                </MediaThumbnail>
                <MediaCardName name={label} extensionLength={entry.fileExtension?.length ?? 0}/>
              </button>
              {entry.state === "available" && <span className="library-card-actions">
                <IconButton label={localize("添加到播放头", "Add at playhead")} disabled={disabled} onClick={() => onPlaceMedia(entry)}>
                  <Plus size={14}/>
                </IconButton>
              </span>}
            </article>;
          })}</div>
      ) : (
        globalAudioAssets.length === 0 && audioProcesses.length === 0
          ? <p className="nle-preset-empty">{english ? "No global audio items" : "全局库暂无音频条目"}</p>
          : <div className="nle-preset-grid">
            {globalAudioAssets.map(asset => {
              const loading = ensuringKey === `asset:${asset.id}`;
              return <article className="nle-preset" key={`asset:${asset.id}`}>
                <button type="button" className="nle-preset-card" disabled={disabled || loading}
                  onClick={() => onEnsureAsset?.(asset)}>
                  <span className="nle-preset-preview" aria-hidden="true">
                    <studioIcons.audio size={22}/>
                    {asset.durationSeconds !== undefined && <span className="library-duration">{secondsDuration(asset.durationSeconds)}</span>}
                    {!asset.resident && !loading && <span className="nle-preset-download"><ArrowDownToLine size={12}/></span>}
                    {loading && <span className="nle-preset-download is-loading"><LoaderCircle size={12} className="nle-spin"/></span>}
                  </span>
                  <span className="nle-preset-name" title={asset.title}>{asset.title}</span>
                </button>
                <IconButton className="nle-preset-add" label={asset.resident ? localize("添加到时间线", "Add to timeline") : localize("下载并添加", "Download and add")}
                  disabled={disabled || loading} onClick={() => onEnsureAsset?.(asset)}>
                  {loading ? <LoaderCircle size={13} className="nle-spin"/> : asset.resident ? <Plus size={14}/> : <ArrowDownToLine size={13}/>}
                </IconButton>
              </article>;
            })}
            {audioProcesses.map(entry => {
              const unavailable = disabled || !processSignals?.audio;
              return <article className="nle-preset" key={catalogDragId(entry)}>
                <button type="button" className="nle-preset-card" disabled={disabled}
                  onClick={() => { if (!unavailable) onActivateProcess(entry); }}>
                  <span className="nle-preset-preview" aria-hidden="true"><studioIcons.audio size={22}/></span>
                  <span className="nle-preset-name" title={entry.title}>{entry.title}</span>
                </button>
                <IconButton className="nle-preset-add" label={localize("应用到选中音频片段", "Apply to selected audio")}
                  disabled={unavailable} onClick={() => onActivateProcess(entry)}><Plus size={14}/></IconButton>
              </article>;
            })}
          </div>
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
  return <ContextMenu.Portal><ContextMenu.Positioner className="dropdown-positioner">
    <ContextMenu.Popup className="dropdown-content dropdown-menu library-context-menu">
      <ContextMenu.Item className="dropdown-item" disabled={!canRename}
        onClick={() => onSelect({ kind: "rename", target })}>重命名</ContextMenu.Item>
      <ContextMenu.Item className="dropdown-item danger" disabled={!canRemove} onClick={() => onSelect({ kind: "remove", target })}>删除</ContextMenu.Item>
    </ContextMenu.Popup>
  </ContextMenu.Positioner></ContextMenu.Portal>;
}

function Assets({
  media, library, usedMedia, disabled, folderDrop,
  onImport, onEdit, onEditMedia, onPlace, onApplyLut, onPreview, onOpenFolder, onBeginDrag,
}: {
  readonly media: NleStudioMediaProjection;
  readonly library: NleStudioMediaLibraryProjection;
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
}) {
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
      state: "missing", kind: "unknown", diagnostic: `素材已找不到：${path}`,
    }));
    return arrangeLibraryItems(folders, search ? listedMedia : [...listedMedia, ...missing], filter, sort);
  }, [current, currentFolders, library, media.entries, search, filter, sort]);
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
  const mediaSearchPlaceholder = localize("搜索文件名", "Search filename");
  const emptyMessage = search || filter !== "all" ? localize("没有匹配的素材", "No matching media")
    : activeFolder === null ? localize("暂无素材", "No media yet") : localize("文件夹为空", "This folder is empty");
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
    let name = "新建文件夹";
    for (let number = 2; names.has(name); number += 1) name = `新建文件夹 ${number}`;
    setDialog({ kind: "create", parent: activeFolder, name });
  };
  const remove = (target: LibraryTarget) => {
    if (target.kind === "folder") onEdit({ kind: "folder.remove", folder: target.value.id });
    else onEditMedia({ kind: "asset.remove", asset: { path: target.value.id } });
  };
  return <div ref={libraryElement} className={`project-library library-editor nle-bin-subpanel${dragging ? " import-dragging" : ""}`}
    onDragEnter={event => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); setDragging(true); } }}
    onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
    onDragLeave={event => { const target = event.relatedTarget; if (!(target instanceof Node) || !event.currentTarget.contains(target)) setDragging(false); }}
    onDrop={event => { event.preventDefault(); setDragging(false); if (!disabled) accept(event.dataTransfer.files); }}>
    <BinCategories current="import" choices={[{ id: "import", label: document.documentElement.lang.startsWith("en") ? "Project" : "本项目" }]}/>
    <div className="library-toolbar">
      <input ref={input} type="file" accept="image/*,audio/*,video/*,.cube,.ttf,.otf,.woff,.woff2,.json,.glb,.gltf" multiple hidden
        onChange={event => { accept(event.currentTarget.files); event.currentTarget.value = ""; }}/>
      <button className="button library-import" type="button" disabled={disabled} onClick={() => input.current?.click()}>
        {document.documentElement.lang.startsWith("en") ? "Import" : "导入"}
      </button>
      <label className="library-search">
        <Search size={14} aria-hidden="true"/>
        <span className="library-search-field">
          <input value={query} aria-label={localize("搜索素材", "Search media")} placeholder={mediaSearchPlaceholder} onChange={event => setQuery(event.target.value)}/>
          <span className="library-search-placeholder" aria-hidden="true">{mediaSearchPlaceholder}</span>
        </span>
      </label>
      <LibraryDisplayOptions listView={listView} onToggleView={() => setListView(value => !value)}
        sort={sort} onSort={setSort} filter={filter} onFilter={setFilter}/>
    </div>
    <div className="library-heading">
      <nav className="library-breadcrumb" aria-label={localize("素材文件夹", "Media folders")} ref={breadcrumbs}>
        <button type="button" onClick={() => openFolder(null)} data-media-folder-drop={canEdit ? "" : undefined}
          data-drop-active={folderDrop === null}>{localize("全部", "All")}</button>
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
        <studioIcons.assets size={26}/><span>{dragging ? localize("释放以导入素材", "Drop to import media") : emptyMessage}</span>
      </div>}
      {items.map(item => {
        if (item.kind === "folder") {
          const folder = item.value;
          return <ContextMenu.Root key={folder.id} disabled={!canEdit}>
            <ContextMenu.Trigger render={<button type="button" className={`library-folder library-card-main${selected.has(folder.id) ? " selected" : ""}`}
              aria-label={`打开文件夹 ${folder.name}`} aria-pressed={selected.has(folder.id)} data-library-entry={folder.id}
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
            aria-label={[label, duration, used ? localize("已添加", "Added") : undefined].filter(Boolean).join("，")}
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
              {used && <span className="library-added">{localize("已添加", "Added")}</span>}
              {duration !== undefined && <span className="library-duration">{duration}</span>}
            </MediaThumbnail>
            <MediaCardName name={label} extensionLength={entry.fileExtension?.length ?? 0}/>
          </button>
          {entry.state === "available" && (isAv || isLut) && <span className="library-card-actions">
            <IconButton label={isLut ? localize("应用 LUT 到选中片段", "Apply LUT to selected clip") : localize("添加到播放头", "Add at playhead")}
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
      <ContextMenu.Item className="dropdown-item" onClick={createFolder}>新建文件夹</ContextMenu.Item>
    </ContextMenu.Popup></ContextMenu.Positioner></ContextMenu.Portal>
    </ContextMenu.Root>
    {dialog?.kind === "create" && <EditorDialog title="新建文件夹" initialName={dialog.name}
      onClose={() => setDialog(undefined)} onSubmit={name => {
        onEdit({ kind: "folder.create", parent: dialog.parent, name });
        setQuery("");
        setFilter("all");
      }}/>}
    {dialog?.kind === "rename" && <EditorDialog title={dialog.target.kind === "folder" ? "重命名文件夹" : "重命名素材"}
      initialName={dialog.target.value.name} onClose={() => setDialog(undefined)} onSubmit={name => {
        const { kind, value } = dialog.target;
        if (name === value.name) return;
        if (kind === "folder") onEdit({ kind: "folder.rename", folder: value.id, name });
        else onEditMedia({ kind: "asset.rename", asset: { path: value.id }, displayName: name });
      }}/>}
    {dialog?.kind === "remove" && <AlertDialog.Root defaultOpen onOpenChangeComplete={open => { if (!open) setDialog(undefined); }}>
      <AlertDialog.Portal><AlertDialog.Backdrop className="studio-dialog-backdrop"/>
        <AlertDialog.Popup className="studio-dialog modal">
          <AlertDialog.Title>删除{dialog.target.kind === "folder" ? "文件夹" : "素材"}</AlertDialog.Title>
          <AlertDialog.Description>
            {dialog.target.kind === "folder"
              ? `删除「${dialog.target.value.name}」后，里面的素材和子文件夹会移到上一级。`
              : `从项目素材库删除「${dialog.target.value.name}」。媒体文件和附件会保留。`}
          </AlertDialog.Description>
          <footer><AlertDialog.Close className="button">取消</AlertDialog.Close>
            <AlertDialog.Close className="button danger" onClick={() => remove(dialog.target)}>删除</AlertDialog.Close></footer>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>}
  </div>;
}

export function StudioBin({
  tab, catalog, media, mediaLibrary, globalLibrary, ensuringKey, usedMedia, disabled, folderDrop,
  onImportMedia, onEditLibrary, onEditMedia, onPlaceMedia, onApplyLutAsset,
  onPreviewMedia, onOpenMediaFolder, onBeginMediaDrag, onBeginPresetDrag,
  processSignals, onActivate, onEnsureGlobalComponent, onEnsureGlobalAsset, onEjectComponent,
}: {
  readonly tab: BinTab;
  readonly catalog: NleStudioCatalogProjection;
  readonly media: NleStudioMediaProjection;
  readonly mediaLibrary: NleStudioMediaLibraryProjection;
  readonly globalLibrary?: StudioGlobalLibraryProjection | undefined;
  readonly ensuringKey?: string | undefined;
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
  readonly onBeginPresetDrag: (event: PointerEvent, value: NleStudioCatalogEntry) => void;
  readonly onBeginMediaDrag: (event: PointerEvent, entry: NleStudioMediaEntry, onClick: () => void) => void;
  readonly processSignals: ProcessSignals | undefined;
  readonly onActivate: (entry: NleStudioCatalogEntry) => void;
  readonly onEnsureGlobalComponent?: ((entry: StudioGlobalLibraryComponent) => void) | undefined;
  readonly onEnsureGlobalAsset?: ((asset: StudioGlobalLibraryAsset) => void) | undefined;
  readonly onEjectComponent?: ((packageName: string) => void) | undefined;
}) {
  if (tab === "assets") return <Assets media={media} library={mediaLibrary} usedMedia={usedMedia} disabled={disabled} folderDrop={folderDrop}
    onImport={onImportMedia} onEdit={onEditLibrary} onEditMedia={onEditMedia} onPlace={onPlaceMedia} onApplyLut={onApplyLutAsset}
    onPreview={onPreviewMedia} onOpenFolder={onOpenMediaFolder} onBeginDrag={onBeginMediaDrag}/>;
  if (tab === "audio") return <AudioBin media={media} catalogEntries={catalog.entries} globalLibrary={globalLibrary}
    usedMedia={usedMedia} ensuringKey={ensuringKey} disabled={disabled}
    onPlaceMedia={onPlaceMedia} onPreviewMedia={onPreviewMedia} onBeginMediaDrag={onBeginMediaDrag}
    onEnsureAsset={onEnsureGlobalAsset} onActivateProcess={onActivate} processSignals={processSignals}/>;
  return <Browser category={tab} entries={catalog.entries.filter(entry => entry.category === tab)}
    componentDiagnostics={catalog.componentDiagnostics}
    globalLibrary={globalLibrary} ensuringKey={ensuringKey}
    disabled={disabled} processSignals={processSignals}
    onBeginDrag={onBeginPresetDrag} onActivate={onActivate}
    onEnsureComponent={onEnsureGlobalComponent} onEjectComponent={onEjectComponent}/>;
}
