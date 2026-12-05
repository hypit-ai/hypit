import { useEffect, useMemo, useRef, useState } from "react";
import { ContextMenu } from "@base-ui/react/context-menu";
import { Menu } from "@base-ui/react/menu";
import type { ProjectMediaLibraryFolder } from "@hypit/media/asset/service";
import {
  ArrowDownWideNarrow, Check, ChevronDown, ChevronRight, FolderPlus, LayoutGrid, List, ListFilter, Plus, Search, Upload, X,
} from "lucide-react";
import {
  arrangeLibraryItems, filterLibraryFolders, folderLocations, formatMediaDuration, mediaFileLabel,
  type AvailableMediaEntry, type LibraryFilter, type LibrarySort, type PresentMediaEntry,
} from "./libraryMedia.js";
import { LibraryMediaThumbnail, MediaCardName } from "./mediaViews.js";
import type { Category } from "./presentation.js";
import { editMediaAsset, editMediaLibrary, refreshCatalog, report } from "./session.js";
import { Dialog, IconButton, t } from "./ui.js";
import type { Catalog } from "./wiring.js";

export type MediaChoice = AvailableMediaEntry;

const internalAssetDragType = "application/x-hypit-canvas-library-asset";
const internalFolderDragType = "application/x-hypit-canvas-library-folder";

type Choice<T extends string> = { readonly value: T; readonly label: string };

const sortFields = (): readonly Choice<LibrarySort["field"]>[] => [
  { value: "adoptedAt", label: t("Import time", "导入时间") },
  { value: "name", label: t("Name", "名称") },
  { value: "duration", label: t("Duration", "时长") },
];

const sortDirections = (field: LibrarySort["field"]): readonly Choice<LibrarySort["direction"]>[] => {
  if (field === "adoptedAt") {
    return [
      { value: "descending", label: t("Newest-oldest", "近-远") },
      { value: "ascending", label: t("Oldest-newest", "远-近") },
    ];
  }
  if (field === "name") {
    return [
      { value: "ascending", label: "A-Z" },
      { value: "descending", label: "Z-A" },
    ];
  }
  return [
    { value: "ascending", label: t("Shortest-longest", "短-长") },
    { value: "descending", label: t("Longest-shortest", "长-短") },
  ];
};

const filterChoices = (): readonly Choice<LibraryFilter>[] => [
  { value: "all", label: t("All", "全部") },
  { value: "image", label: t("Images", "图片") },
  { value: "video", label: t("Videos", "视频") },
  { value: "audio", label: t("Audio", "音频") },
];

function MenuChoices<T extends string>({ label, value, options, onChange, closeOnClick = true }: {
  readonly label: string;
  readonly value: T;
  readonly options: readonly Choice<T>[];
  readonly onChange: (value: T) => void;
  readonly closeOnClick?: boolean;
}) {
  return <Menu.RadioGroup aria-label={label} className="library-menu-choices" value={value} onValueChange={onChange}>
    {options.map(option => <Menu.RadioItem className="dropdown-item" key={option.value} value={option.value} closeOnClick={closeOnClick}>
      <span>{option.label}</span>
      <Menu.RadioItemIndicator className="dropdown-item-check"><Check size={14}/></Menu.RadioItemIndicator>
    </Menu.RadioItem>)}
  </Menu.RadioGroup>;
}

function LibraryOptions({ listView, onToggleView, sort, onSort, filter, onFilter, lockFilter }: {
  readonly listView: boolean;
  readonly onToggleView: () => void;
  readonly sort: LibrarySort;
  readonly onSort: (next: LibrarySort) => void;
  readonly filter: LibraryFilter;
  readonly onFilter: (next: LibraryFilter) => void;
  readonly lockFilter: boolean;
}) {
  const ViewIcon = listView ? LayoutGrid : List;
  const viewLabel = listView ? t("Switch to grid view", "切换为网格视图") : t("Switch to list view", "切换为列表视图");
  return <div className="library-display-options">
    <IconButton className="library-display-trigger" label={viewLabel} data-list={listView} onClick={onToggleView}>
      <ViewIcon size={15}/>
    </IconButton>
    <Menu.Root modal={false}>
      <Menu.Trigger className="icon-button library-display-trigger library-display-dropdown"
        aria-label={t("Sort", "排序")} title={t("Sort", "排序")}>
        <ArrowDownWideNarrow size={15}/><ChevronDown size={10}/>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner className="dropdown-positioner" side="bottom" align="end" sideOffset={5} collisionPadding={10}>
          <Menu.Popup className="dropdown-content dropdown-menu library-options-menu" aria-label={t("Sort", "排序")}>
            <MenuChoices label={t("Sort by", "排序字段")} value={sort.field} options={sortFields()} closeOnClick={false}
              onChange={field => onSort({ ...sort, field })}/>
            <Menu.Separator className="library-menu-separator"/>
            <MenuChoices label={t("Sort direction", "排序方向")} value={sort.direction} options={sortDirections(sort.field)} closeOnClick={false}
              onChange={direction => onSort({ ...sort, direction })}/>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
    {!lockFilter && <Menu.Root modal={false}>
      <Menu.Trigger className="icon-button library-display-trigger library-display-dropdown"
        aria-label={t("Filter", "筛选")} title={t("Filter", "筛选")} data-filtered={filter !== "all"}>
        <ListFilter size={15}/><ChevronDown size={10}/>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner className="dropdown-positioner" side="bottom" align="end" sideOffset={5} collisionPadding={10}>
          <Menu.Popup className="dropdown-content dropdown-menu library-options-menu" aria-label={t("Filter", "筛选")}>
            <MenuChoices label={t("Media type", "素材类型")} value={filter} options={filterChoices()} onChange={onFilter}/>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>}
  </div>;
}

type LibraryTarget =
  | { readonly kind: "folder"; readonly value: ProjectMediaLibraryFolder }
  | { readonly kind: "asset"; readonly value: PresentMediaEntry };

type LibraryDialogState =
  | { readonly kind: "create"; readonly parent: string | null; readonly initialName: string }
  | { readonly kind: "rename"; readonly target: LibraryTarget }
  | { readonly kind: "remove"; readonly target: LibraryTarget };

function NamePromptDialog({ title, initialName, confirmText, close, onSubmit }: {
  readonly title: string;
  readonly initialName: string;
  readonly confirmText: string;
  readonly close: () => void;
  readonly onSubmit: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState(initialName);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    requestAnimationFrame(() => { inputRef.current?.focus(); inputRef.current?.select(); });
  }, []);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    try { await onSubmit(trimmed); close(); }
    catch (error) { report(error); }
    finally { setSaving(false); }
  };
  return <Dialog title={title} close={close}>
    <form className="canvas-dialog-form" onSubmit={event => void submit(event)}>
      <label>
        <span>{t("Name", "名称")}</span>
        <input ref={inputRef} value={name} maxLength={160} required onChange={event => setName(event.currentTarget.value)}/>
      </label>
      <div className="canvas-dialog-actions">
        <button type="button" className="button" disabled={saving} onClick={close}>{t("Cancel", "取消")}</button>
        <button type="submit" className="button neutral-primary" disabled={saving || !name.trim()}>{confirmText}</button>
      </div>
    </form>
  </Dialog>;
}

/** One unified Project Media browser & picker, synced with NLE's Project Media folder/card craftsmanship. */
export function MediaPicker({
  catalog, media, limit = Infinity, disabled, confirmLabel, onConfirm, close,
  panel = false, dragType, usedMedia, onImportFiles,
}: {
  catalog: Catalog;
  media?: Category | undefined;
  limit?: number;
  disabled: boolean;
  confirmLabel: string;
  onConfirm: (items: MediaChoice[]) => Promise<void>;
  close: () => void;
  panel?: boolean;
  dragType?: string;
  usedMedia?: ReadonlySet<string> | undefined;
  onImportFiles?: (files: readonly File[], folder: string | null) => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [folderId, setFolderId] = useState<string | null>(null);
  const [listView, setListView] = useState(false);
  const [sort, setSort] = useState<LibrarySort>({ field: "adoptedAt", direction: "descending" });
  const [filter, setFilter] = useState<LibraryFilter>(media ?? "all");
  const [picked, setPicked] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [fileDragging, setFileDragging] = useState(false);
  const [dropFolder, setDropFolder] = useState<string | null | undefined>(undefined);
  const [dialog, setDialog] = useState<LibraryDialogState>();
  const locked = useRef(false);
  const breadcrumbs = useRef<HTMLElement>(null);
  const uploadInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let live = true;
    void refreshCatalog().catch(failure => { if (live) setError(String(failure)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, []);

  const effectiveFilter: LibraryFilter = media ?? filter;
  const mediaLibrary = catalog.mediaLibrary;
  const canEditLibrary = panel && !disabled && !saving && mediaLibrary.state === "available";
  const presentEntries = useMemo(
    () => catalog.media.entries.filter((item): item is PresentMediaEntry => item.state !== "invalid"),
    [catalog.media.entries],
  );
  const availableEntries = useMemo(
    () => presentEntries.filter((item): item is MediaChoice => item.state === "available"
      && (!media || item.mediaType.startsWith(media + "/"))),
    [presentEntries, media],
  );
  const locations = useMemo(
    () => folderLocations(mediaLibrary.state === "available" ? mediaLibrary.root.folders : []),
    [mediaLibrary],
  );
  const currentLocation = locations.find(loc => loc.folder.id === folderId);
  const activeFolder = currentLocation?.folder.id ?? null;
  const currentFolders = useMemo(
    () => currentLocation?.folder.folders ?? (mediaLibrary.state === "available" ? mediaLibrary.root.folders : []),
    [currentLocation, mediaLibrary],
  );

  useEffect(() => {
    const nav = breadcrumbs.current;
    if (nav) nav.scrollLeft = nav.scrollWidth;
  }, [activeFolder]);

  const term = query.trim().toLocaleLowerCase();

  const items = useMemo(() => {
    const folders = term ? [] : filterLibraryFolders(currentFolders, presentEntries, effectiveFilter);
    const assigned = mediaLibrary.state === "available"
      ? new Set((currentLocation?.folder.assets ?? mediaLibrary.root.assets).map(asset => asset.path))
      : undefined;
    const listedMedia = presentEntries.filter(entry =>
      term ? mediaFileLabel(entry).toLocaleLowerCase().includes(term)
        : assigned === undefined || assigned.has(entry.reference.path),
    );
    return arrangeLibraryItems(folders, listedMedia, effectiveFilter, sort);
  }, [term, currentFolders, presentEntries, effectiveFilter, mediaLibrary, currentLocation, sort]);

  const selected = picked.flatMap(path => availableEntries.find(item => item.reference.path === path) ?? []);
  const invalid = selected.length !== picked.length || selected.length > limit;
  const full = selected.length >= limit;

  const toggle = (path: string) => {
    setError("");
    setPicked(current => current.includes(path) ? current.filter(item => item !== path)
      : limit === 1 ? [path] : current.length < limit ? [...current, path] : current);
  };

  async function confirm(targetItems = selected) {
    if (locked.current || disabled || loading || !targetItems.length) return;
    locked.current = true; setSaving(true); setError("");
    try {
      await onConfirm(targetItems);
      if (!panel) close();
      else setPicked([]);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      locked.current = false; setSaving(false);
    }
  }

  const openFolder = (next: string | null) => {
    setFolderId(next);
    setQuery("");
  };

  const startCreateFolder = () => {
    const names = new Set(currentFolders.map(folder => folder.name));
    let next = t("New folder", "新建文件夹");
    for (let i = 2; names.has(next); i += 1) next = `${t("New folder", "新建文件夹")} ${i}`;
    setDialog({ kind: "create", parent: activeFolder, initialName: next });
  };

  const moveIntoFolder = async (folderTarget: string | null, assetPath: string | null, draggedFolderId: string | null) => {
    if (mediaLibrary.state !== "available" || saving) return;
    if (assetPath) {
      try {
        await editMediaLibrary({
          kind: "asset.move",
          expectedRevision: mediaLibrary.revision,
          asset: { path: assetPath },
          folder: folderTarget,
        });
      } catch (err) { report(err); }
    } else if (draggedFolderId && draggedFolderId !== folderTarget) {
      try {
        await editMediaLibrary({
          kind: "folder.move",
          expectedRevision: mediaLibrary.revision,
          folder: draggedFolderId,
          parent: folderTarget,
        });
      } catch (err) { report(err); }
    }
  };

  const folderDropProps = (targetFolder: string | null) => !canEditLibrary ? {} : {
    "data-drop-active": dropFolder === targetFolder ? "true" : undefined,
    onDragOver: (event: React.DragEvent) => {
      if (event.dataTransfer.types.includes(internalAssetDragType) || event.dataTransfer.types.includes(internalFolderDragType)) {
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "move";
        if (dropFolder !== targetFolder) setDropFolder(targetFolder);
      }
    },
    onDragLeave: () => {
      if (dropFolder === targetFolder) setDropFolder(undefined);
    },
    onDrop: (event: React.DragEvent) => {
      const assetPath = event.dataTransfer.getData(internalAssetDragType);
      const draggedFolder = event.dataTransfer.getData(internalFolderDragType);
      if (!assetPath && !draggedFolder) return;
      event.preventDefault();
      event.stopPropagation();
      setDropFolder(undefined);
      void moveIntoFolder(targetFolder, assetPath || null, draggedFolder || null);
    },
  };

  const showBreadcrumbs = mediaLibrary.state === "available"
    && (currentLocation !== undefined || mediaLibrary.root.folders.length > 0 || panel);

  const emptyMessage = loading
    ? t("Loading media…", "正在加载素材…")
    : fileDragging
      ? t("Drop to import media", "释放以导入素材")
      : term || effectiveFilter !== "all"
        ? t("No matching media", "没有匹配的素材")
        : activeFolder !== null
          ? t("This folder is empty", "文件夹为空")
          : t("No media yet", "暂无素材");

  const content = <div className={`canvas-media-picker${fileDragging ? " is-import-dragging" : ""}`}
    onKeyDown={event => {
      if (panel && event.key === "Escape" && !dialog) {
        event.preventDefault(); event.stopPropagation();
        if (!locked.current) close();
      }
    }}
    onDragEnter={event => {
      if (panel && onImportFiles && event.dataTransfer.types.includes("Files")) {
        event.preventDefault(); setFileDragging(true);
      }
    }}
    onDragOver={event => {
      if (panel && onImportFiles && event.dataTransfer.types.includes("Files")) event.preventDefault();
    }}
    onDragLeave={event => {
      const next = event.relatedTarget;
      if (!(next instanceof Node) || !event.currentTarget.contains(next)) setFileDragging(false);
    }}
    onDrop={event => {
      if (!panel || !onImportFiles || !event.dataTransfer.files.length) return;
      event.preventDefault();
      setFileDragging(false);
      if (!disabled && !saving) void onImportFiles(Array.from(event.dataTransfer.files), activeFolder);
    }}>

    {panel && <div className="graph-library-heading">
      <strong>{t("Project media", "项目素材")}</strong>
      <span className="canvas-media-count">{availableEntries.length}</span>
      {onImportFiles && <>
        <input ref={uploadInput} type="file" accept="image/*,video/*,audio/*" multiple hidden onChange={event => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          if (files.length) void onImportFiles(files, activeFolder);
        }}/>
        <IconButton label={t("Import files", "导入本地素材")} disabled={disabled || saving} onClick={() => uploadInput.current?.click()}>
          <Upload size={14}/>
        </IconButton>
      </>}
      {canEditLibrary && <IconButton label={t("New folder", "新建文件夹")} onClick={startCreateFolder}>
        <FolderPlus size={14}/>
      </IconButton>}
      <IconButton label={t("Close", "关闭")} disabled={saving} onClick={close}><X size={15}/></IconButton>
    </div>}

    <div className="canvas-media-picker-toolbar">
      <label className="canvas-search-field">
        <Search size={14} aria-hidden="true"/>
        <input autoFocus={!panel} aria-label={t("Search media", "搜索素材")} placeholder={t("Search filename", "搜索文件名")}
          value={query} onChange={event => setQuery(event.target.value)}/>
        {query && <button type="button" className="canvas-search-clear" aria-label={t("Clear search", "清空搜索")}
          onClick={() => setQuery("")}><X size={12}/></button>}
      </label>
      <LibraryOptions listView={listView} onToggleView={() => setListView(v => !v)}
        sort={sort} onSort={setSort} filter={effectiveFilter} onFilter={setFilter} lockFilter={media !== undefined}/>
    </div>

    {showBreadcrumbs && <div className="canvas-media-heading">
      <nav className="canvas-media-breadcrumb" aria-label={t("Media folders", "素材文件夹")} ref={breadcrumbs}>
        <button type="button" onClick={() => openFolder(null)} {...folderDropProps(null)}>
          {t("All", "全部")}
        </button>
        {currentLocation?.trail.map(part => <span key={part.id}>
          <ChevronRight size={12} aria-hidden="true"/>
          <button type="button" title={part.name} onClick={() => openFolder(part.id)} {...folderDropProps(part.id)}>
            {part.name}
          </button>
        </span>)}
      </nav>
    </div>}
    {mediaLibrary.state === "invalid" && <div className="canvas-media-heading">
      <p className="canvas-media-diagnostic" role="status">{mediaLibrary.diagnostic}</p>
    </div>}

    <ContextMenu.Root disabled={!canEditLibrary}>
      <ContextMenu.Trigger render={<div className="canvas-media-picker-body" aria-busy={loading}/>}>
        {items.length > 0 ? <div className={`canvas-media-grid${listView ? " is-list" : ""}`} role="group" aria-label={t("Choose media", "选择素材")}>
          {items.map(item => {
            if (item.kind === "folder") {
              const folder = item.value;
              return <ContextMenu.Root key={`folder:${folder.id}`} disabled={!canEditLibrary}>
                <ContextMenu.Trigger render={<button type="button" className="canvas-media-folder"
                  aria-label={t(`Open folder ${folder.name}`, `打开文件夹 ${folder.name}`)}
                  draggable={canEditLibrary}
                  onDragStart={event => {
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData(internalFolderDragType, folder.id);
                  }}
                  onClick={() => openFolder(folder.id)}
                  {...folderDropProps(folder.id)}/>}>
                  <span className="canvas-media-thumb canvas-folder-thumb" aria-hidden="true"/>
                  <span className="canvas-media-folder-name" title={folder.name}>{folder.name}</span>
                </ContextMenu.Trigger>
                <ContextMenu.Portal><ContextMenu.Positioner className="dropdown-positioner">
                  <ContextMenu.Popup className="dropdown-content dropdown-menu library-context-menu">
                    <ContextMenu.Item className="dropdown-item" onClick={() => setDialog({ kind: "rename", target: { kind: "folder", value: folder } })}>
                      {t("Rename", "重命名")}
                    </ContextMenu.Item>
                    <ContextMenu.Item className="dropdown-item danger" onClick={() => setDialog({ kind: "remove", target: { kind: "folder", value: folder } })}>
                      {t("Delete", "删除")}
                    </ContextMenu.Item>
                  </ContextMenu.Popup>
                </ContextMenu.Positioner></ContextMenu.Portal>
              </ContextMenu.Root>;
            }

            const entry = item.value;
            const path = entry.reference.path;
            const order = picked.indexOf(path);
            const available = entry.state === "available";
            const label = mediaFileLabel(entry);
            const duration = available && entry.duration !== undefined ? formatMediaDuration(entry.duration) : undefined;
            const used = usedMedia?.has(path) === true;
            const cardDisabled = saving || disabled || !available || (full && order < 0 && limit !== 1);

            return <ContextMenu.Root key={path} disabled={!canEditLibrary}>
              <ContextMenu.Trigger render={<article className={`canvas-media-card-wrap${order >= 0 ? " is-selected" : ""}`} title={entry.diagnostic}/>}>
                <button type="button" className="canvas-media-card" aria-pressed={order >= 0}
                  aria-label={[label, duration, used ? t("Added", "已添加") : undefined].filter(Boolean).join(", ")}
                  disabled={cardDisabled}
                  draggable={available && !saving && !disabled && (Boolean(dragType) || canEditLibrary)}
                  onDragStart={event => {
                    event.dataTransfer.effectAllowed = "copyMove";
                    if (dragType) event.dataTransfer.setData(dragType, path);
                    if (canEditLibrary) event.dataTransfer.setData(internalAssetDragType, path);
                  }}
                  onClick={() => toggle(path)}
                  onDoubleClick={() => { if (panel && available) void confirm([entry]); }}>
                  <LibraryMediaThumbnail entry={entry} mediaGeneration={catalog.media.generation}
                    derivedViews={catalog.derivedViews} strip={listView}>
                    {used && <span className="canvas-media-badge is-used">{t("Added", "已添加")}</span>}
                    {duration !== undefined && <span className="canvas-media-badge is-duration">{duration}</span>}
                    <span className="canvas-media-check" aria-hidden="true">
                      {order >= 0 && (limit === 1 ? <Check size={12}/> : order + 1)}
                    </span>
                  </LibraryMediaThumbnail>
                  <MediaCardName name={label} extensionLength={entry.fileExtension?.length ?? 0}/>
                </button>
                {panel && available && <span className="canvas-media-quick-actions">
                  <IconButton label={t("Add to canvas", "添加到画布")} disabled={disabled || saving}
                    onClick={event => { event.stopPropagation(); void confirm([entry]); }}>
                    <Plus size={13}/>
                  </IconButton>
                </span>}
              </ContextMenu.Trigger>
              <ContextMenu.Portal><ContextMenu.Positioner className="dropdown-positioner">
                <ContextMenu.Popup className="dropdown-content dropdown-menu library-context-menu">
                  {available && <ContextMenu.Item className="dropdown-item" onClick={() => void confirm([entry])}>
                    {t("Add to canvas", "添加到画布")}
                  </ContextMenu.Item>}
                  <ContextMenu.Item className="dropdown-item" disabled={!entry.adoptedAt}
                    onClick={() => setDialog({ kind: "rename", target: { kind: "asset", value: entry } })}>
                    {t("Rename", "重命名")}
                  </ContextMenu.Item>
                  <ContextMenu.Item className="dropdown-item danger" disabled={!catalog.removeAssets}
                    onClick={() => setDialog({ kind: "remove", target: { kind: "asset", value: entry } })}>
                    {t("Delete", "删除")}
                  </ContextMenu.Item>
                </ContextMenu.Popup>
              </ContextMenu.Positioner></ContextMenu.Portal>
            </ContextMenu.Root>;
          })}
        </div> : <p className="canvas-media-empty">{emptyMessage}</p>}
      </ContextMenu.Trigger>
      <ContextMenu.Portal><ContextMenu.Positioner className="dropdown-positioner">
        <ContextMenu.Popup className="dropdown-content dropdown-menu library-context-menu">
          <ContextMenu.Item className="dropdown-item" onClick={startCreateFolder}>{t("New folder", "新建文件夹")}</ContextMenu.Item>
        </ContextMenu.Popup>
      </ContextMenu.Positioner></ContextMenu.Portal>
    </ContextMenu.Root>

    {(error || invalid) && <p className="canvas-error-text" role="alert">
      {error || t("Some choices are no longer available. Select the media again.", "所选素材或输入容量已变化，请重新选择。")}
      {invalid && <button type="button" className="button" onClick={() => setPicked([])}>{t("Clear", "清空选择")}</button>}
    </p>}

    {(!panel || picked.length > 0) && <footer className="canvas-media-picker-footer">
      <span role="status">
        {t(`${selected.length} selected`, `已选择 ${selected.length} 个`)}
        {Number.isFinite(limit) && t(` · up to ${limit}`, ` · 最多 ${limit} 个`)}
      </span>
      {!panel && <button type="button" className="button" disabled={saving} onClick={close}>{t("Cancel", "取消")}</button>}
      <button type="button" className="button neutral-primary" disabled={disabled || saving || loading || invalid || !selected.length}
        onClick={() => void confirm()}>{saving ? t("Adding…", "正在添加…") : confirmLabel}</button>
    </footer>}

    {dialog?.kind === "create" && mediaLibrary.state === "available" && <NamePromptDialog
      title={t("New folder", "新建文件夹")} initialName={dialog.initialName} confirmText={t("Create", "创建")}
      close={() => setDialog(undefined)}
      onSubmit={async name => {
        await editMediaLibrary({ kind: "folder.create", expectedRevision: mediaLibrary.revision, parent: dialog.parent, name });
        setQuery("");
        setFilter("all");
      }}/>}

    {dialog?.kind === "rename" && <NamePromptDialog
      title={dialog.target.kind === "folder" ? t("Rename folder", "重命名文件夹") : t("Rename media", "重命名素材")}
      initialName={dialog.target.kind === "folder" ? dialog.target.value.name : dialog.target.value.displayName}
      confirmText={t("Save", "保存")}
      close={() => setDialog(undefined)}
      onSubmit={async name => {
        if (dialog.target.kind === "folder") {
          if (mediaLibrary.state !== "available" || name === dialog.target.value.name) return;
          await editMediaLibrary({ kind: "folder.rename", expectedRevision: mediaLibrary.revision, folder: dialog.target.value.id, name });
        } else {
          if (name === dialog.target.value.displayName) return;
          await editMediaAsset({ kind: "asset.rename", expectedGeneration: catalog.media.generation, asset: dialog.target.value.reference, displayName: name });
        }
      }}/>}

    {dialog?.kind === "remove" && <Dialog
      title={dialog.target.kind === "folder" ? t("Delete folder", "删除文件夹") : t("Delete media", "删除素材")}
      close={() => setDialog(undefined)}>
      <div className="canvas-dialog-form">
        <p className="canvas-dialog-copy">
          {dialog.target.kind === "folder"
            ? t(`Deleting "${dialog.target.value.name}" moves its media and subfolders up one level.`,
                `删除「${dialog.target.value.name}」后，里面的素材和子文件夹会移到上一级。`)
            : t(`Remove "${dialog.target.value.displayName}" from Project Media? Media files and attachments remain intact.`,
                `从项目素材库删除「${dialog.target.value.displayName}」？仅移除未被任何画布或剪辑引用的素材。`)}
        </p>
        <div className="canvas-dialog-actions">
          <button type="button" className="button" onClick={() => setDialog(undefined)}>{t("Cancel", "取消")}</button>
          <button type="button" className="button danger" onClick={() => {
            const target = dialog.target;
            setDialog(undefined);
            void (async () => {
              try {
                if (target.kind === "folder") {
                  if (mediaLibrary.state !== "available") return;
                  await editMediaLibrary({ kind: "folder.remove", expectedRevision: mediaLibrary.revision, folder: target.value.id });
                  if (folderId === target.value.id) setFolderId(null);
                } else {
                  await editMediaAsset({ kind: "asset.remove", expectedGeneration: catalog.media.generation, asset: target.value.reference });
                }
              } catch (err) { report(err); }
            })();
          }}>{t("Delete", "删除")}</button>
        </div>
      </div>
    </Dialog>}
  </div>;

  return panel ? content : <Dialog title={t("Media library", "素材库")} wide close={() => { if (!locked.current) close(); }}>{content}</Dialog>;
}
