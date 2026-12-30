import { Popover } from "@base-ui/react/popover";
import type { NleInspectorFontValue } from "@hypit/nle/surface";
import { isSystemFontFamily, type SystemFontEntry } from "@hypit/project";
import { ArrowLeft, Check, ChevronDown, ChevronRight, CircleAlert, GripVertical, Plus, Upload, X } from "lucide-react";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { useNleClient } from "./api.js";
import { ProjectAssetsContext } from "./draft-context.js";
import { useNleT } from "./i18n.js";
import { useVerticalListDrag } from "./useVerticalListDrag.js";
import { useGestureOrder } from "./useGestureOrder.js";

type PickFont = { readonly mode: "choose"; readonly target: number; readonly returnToOrder?: true } | { readonly mode: "order" };
const choosePrimary = { mode: "choose", target: 0 } as const;

type FontStackItem =
  | { readonly kind: "asset"; readonly value: string }
  | { readonly kind: "family"; readonly value: string };

function stemFromPath(path: string): string {
  const file = path.split("/").at(-1) ?? path;
  return file.replace(/\.[^.]+$/u, "") || file;
}

function splitFontStackItems(items: readonly FontStackItem[]): NleInspectorFontValue {
  const assets: string[] = [];
  const seenAssets = new Set<string>();
  const families: string[] = [];
  const seenFamilies = new Set<string>();
  for (const item of items) {
    if (item.kind === "asset") {
      if (!seenAssets.has(item.value)) {
        seenAssets.add(item.value);
        assets.push(item.value);
      }
    } else if (!seenFamilies.has(item.value)) {
      seenFamilies.add(item.value);
      families.push(item.value);
    }
  }
  return { assets, families };
}

export function FontPicker({ label, value, disabled, onChange }: {
  readonly label: string;
  readonly value: NleInspectorFontValue;
  readonly disabled: boolean;
  readonly onChange: (next: NleInspectorFontValue) => void | Promise<void>;
}) {
  const t = useNleT();
  const client = useNleClient();
  const projectAssets = useContext(ProjectAssetsContext);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<PickFont>(choosePrimary);
  const [query, setQuery] = useState("");
  const [systemEntries, setSystemEntries] = useState<readonly SystemFontEntry[]>([]);
  const [recentImports, setRecentImports] = useState<readonly { readonly path: string; readonly label: string }[]>([]);
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [writing, setWriting] = useState(false);
  const [failure, setFailure] = useState<string>();
  const search = useRef<HTMLInputElement>(null);
  const upload = useRef<HTMLInputElement>(null);

  const fontAssetOptions = useMemo(() => {
    const byPath = new Map<string, { readonly path: string; readonly label: string }>();
    for (const entry of projectAssets) {
      if (entry.state === "available" && entry.kind === "font") {
        byPath.set(entry.id, { path: entry.id, label: entry.name || stemFromPath(entry.id) });
      }
    }
    for (const recent of recentImports) {
      if (!byPath.has(recent.path)) {
        byPath.set(recent.path, recent);
      }
    }
    return [...byPath.values()];
  }, [projectAssets, recentImports]);

  const fontAssetsByPath = useMemo(
    () => new Map(fontAssetOptions.map(entry => [entry.path, entry] as const)),
    [fontAssetOptions],
  );
  const systemByFamily = useMemo(
    () => new Map(systemEntries.map(entry => [entry.family, entry] as const)),
    [systemEntries],
  );

  // Project font assets always evaluate ahead of system fallback families.
  const combinedItems = useMemo<readonly FontStackItem[]>(() => [
    ...value.assets.map(asset => ({ kind: "asset" as const, value: asset })),
    ...value.families.map(family => ({ kind: "family" as const, value: family })),
  ], [value.assets, value.families]);

  const valueKey = JSON.stringify(value);
  const familiesKey = JSON.stringify(value.families);
  const itemLabel = (item: FontStackItem): string =>
    item.kind === "asset"
      ? (fontAssetsByPath.get(item.value)?.label ?? stemFromPath(item.value))
      : (systemByFamily.get(item.value)?.label ?? item.value);
  const itemMissing = (item: FontStackItem): boolean =>
    item.kind === "asset"
      ? !fontAssetsByPath.has(item.value)
      : systemByFamily.get(item.value)?.availability === "unverified";

  const term = query.trim().toLowerCase();
  const matchedAssets = fontAssetOptions.filter(entry =>
    entry.label.toLowerCase().includes(term) || entry.path.toLowerCase().includes(term),
  );
  const matchedFamilies = systemEntries.filter(entry =>
    entry.availability === "available"
    && (entry.label.toLowerCase().includes(term) || entry.family.toLowerCase().includes(term)),
  );

  const busy = disabled || writing || importing;
  const selectedIndex = view.mode === "choose" ? view.target : undefined;
  const currentTarget = selectedIndex === undefined ? undefined : combinedItems[selectedIndex];

  const stack = combinedItems.map((item, index) => ({
    id: `${item.kind}:${item.value}:${index}`,
    item,
  }));
  const { ordered, pending, submit } = useGestureOrder(stack, async (id, before) => {
    const next = stack.filter(entry => entry.id !== id);
    const index = before === undefined ? next.length : next.findIndex(entry => entry.id === before);
    next.splice(index, 0, stack.find(entry => entry.id === id)!);
    await write(splitFontStackItems(next.map(entry => entry.item)));
  });
  const { list, startDrag } = useVerticalListDrag<HTMLDivElement>({
    enabled: open && view.mode === "order" && !busy && !pending,
    order: valueKey, rowSelector: ".nle-font-stack-row", onMove: reorder,
  });

  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    void client.observeFonts(JSON.parse(familiesKey) as string[]).then(next => {
      if (active) { setSystemEntries(next); setLoading(false); }
    }, error => {
      if (active) { setFailure(error instanceof Error ? error.message : String(error)); setLoading(false); }
    });
    return () => { active = false; };
  }, [client, open, familiesKey]);

  useEffect(() => {
    if (open && view.mode === "choose") search.current?.focus();
  }, [open, view]);

  function show(next: PickFont) {
    setQuery("");
    setFailure(undefined);
    setView(next);
  }

  async function write(next: NleInspectorFontValue) {
    if (busy || JSON.stringify(next) === valueKey) return;
    setWriting(true);
    try {
      await onChange(next);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setWriting(false);
    }
  }

  async function choose(picked: FontStackItem) {
    if (view.mode !== "choose" || busy) return;
    const nextItems = [...combinedItems];
    const fromOrder = view.returnToOrder === true;
    nextItems[view.target] = picked;
    await write(splitFontStackItems(nextItems));
    if (fromOrder) show({ mode: "order" });
    else setOpen(false);
  }

  function reorder(from: number, to: number) {
    if (busy || pending || from === to || to < 0 || to >= stack.length) return;
    const before = stack[to > from ? to + 1 : to]?.id;
    submit(stack[from]!.id, before);
  }

  async function importFile(file: File) {
    if (busy) return;
    setImporting(true);
    setFailure(undefined);
    try {
      const imported = await client.importMedia(file, "assets/fonts");
      const path = imported.reference.path;
      const entryLabel = stemFromPath(path);
      setRecentImports(current => current.some(entry => entry.path === path) ? current : [{ path, label: entryLabel }, ...current]);
      setQuery(entryLabel);
      search.current?.focus();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setImporting(false);
    }
  }

  const hostName = query.trim();
  const manualFamily = isSystemFontFamily(hostName)
    && !systemEntries.some(entry => entry.availability === "available" && entry.family.toLowerCase() === term);
  const primary = combinedItems[0];

  return <Popover.Root open={open} onOpenChange={next => {
    if (next) show(choosePrimary);
    setOpen(next);
  }}>
    <Popover.Trigger className="nle-font-trigger nle-select-field select-trigger dropdown-trigger" data-field-size="long"
      aria-label={label} disabled={disabled}>
      <span className="select-value" title={primary?.value}>
        {primary === undefined ? t("inspector.font.default") : itemLabel(primary)}
      </span>
      <span className="dropdown-chevron"><ChevronDown size={14}/></span>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner className="dropdown-positioner" align="end" sideOffset={6} collisionPadding={12}>
        <Popover.Popup className="dropdown-content nle-picker-popup" aria-label={label} initialFocus={search} data-dropdown-content="">
          {view.mode === "choose" ? <>
            {view.returnToOrder && <button type="button" className="nle-picker-action" onClick={() => show({ mode: "order" })}>
              <ArrowLeft size={14}/>{t("inspector.font.order")}
            </button>}
            <input ref={search} className="nle-picker-input nle-font-search" aria-label={t("inspector.font.search")} placeholder={t("inspector.font.search")}
              value={query} onChange={event => setQuery(event.target.value)}/>
            <div className="nle-picker-scroll">
              {matchedAssets.length > 0 && <section className="nle-font-category" aria-label={t("inspector.font.group.file")}>
                <h4>{t("inspector.font.group.file")}</h4>
                {matchedAssets.map(entry => {
                  const selected = currentTarget?.kind === "asset" && currentTarget.value === entry.path;
                  return <button type="button" key={entry.path} title={entry.path} disabled={busy}
                    className="nle-picker-choice" aria-current={selected || undefined}
                    onClick={() => void choose({ kind: "asset", value: entry.path })}>
                    <span>{entry.label}</span>{selected && <Check size={14}/>}
                  </button>;
                })}
              </section>}
              {matchedFamilies.length > 0 && <section className="nle-font-category" aria-label={t("inspector.font.group.family")}>
                <h4>{t("inspector.font.group.family")}</h4>
                {matchedFamilies.map(entry => {
                  const selected = currentTarget?.kind === "family" && currentTarget.value === entry.family;
                  return <button type="button" key={entry.family} title={entry.family} disabled={busy}
                    className="nle-picker-choice" aria-current={selected || undefined}
                    onClick={() => void choose({ kind: "family", value: entry.family })}>
                    <span>{entry.label}</span>{selected && <Check size={14}/>}
                  </button>;
                })}
              </section>}
              {loading && systemEntries.length === 0 && matchedAssets.length === 0 && (
                <p className="dropdown-empty" role="status">{t("inspector.font.loading")}</p>
              )}
              {!loading && matchedAssets.length === 0 && matchedFamilies.length === 0 && (
                <p className="dropdown-empty">{t("inspector.font.empty")}</p>
              )}
              {manualFamily && <button type="button" className="nle-picker-choice" disabled={busy}
                onClick={() => void choose({ kind: "family", value: hostName })}>
                <span>{t("inspector.font.useSystemFamily", { name: hostName })}</span>
              </button>}
            </div>
            <div className="nle-picker-footer">
              <button type="button" className="nle-picker-action" disabled={busy} onClick={() => upload.current?.click()}>
                <Upload size={14}/>{importing ? t("inspector.font.importing") : t("inspector.font.import")}
              </button>
              <input type="file" ref={upload} hidden accept=".woff2,.woff,.ttf,.otf" onChange={event => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file !== undefined) void importFile(file);
              }}/>
              {!view.returnToOrder && <button type="button" className="nle-picker-action" onClick={() => show({ mode: "order" })}>
                {t("inspector.font.orderCount", { count: combinedItems.length })}<ChevronRight size={14}/>
              </button>}
            </div>
          </> : <>
            <button type="button" className="nle-picker-action" onClick={() => show(choosePrimary)}><ArrowLeft size={14}/>{t("inspector.font.back")}</button>
            <div className="nle-picker-scroll nle-font-stack" ref={list} aria-label={t("inspector.font.order")}>
              {combinedItems.length === 0 && <p className="dropdown-empty">{t("inspector.font.usingDefault")}</p>}
              {ordered.map(({ id, item }, index) => <div className="nle-font-stack-row" key={id}>
                <button type="button" className="nle-picker-icon nle-font-grip" aria-label={t("inspector.font.reorderAria", { name: itemLabel(item) })}
                  aria-keyshortcuts="ArrowUp ArrowDown" title={t("inspector.font.dragToReorder")} aria-disabled={busy || pending || ordered.length < 2}
                  tabIndex={ordered.length < 2 ? -1 : undefined}
                  onPointerDown={event => startDrag(event, index)}
                  onKeyDown={event => {
                    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                    event.preventDefault();
                    event.stopPropagation();
                    reorder(index, index + (event.key === "ArrowUp" ? -1 : 1));
                  }}><GripVertical size={15}/></button>
                <button type="button" className="nle-font-stack-name" disabled={busy || pending} title={item.value}
                  onClick={() => show({ mode: "choose", target: index, returnToOrder: true })}>{itemLabel(item)}</button>
                {itemMissing(item) && <span className="nle-font-status" title={t("inspector.font.missing")}>
                  <CircleAlert size={13} role="img" aria-label={t("inspector.font.missing")}/>
                </span>}
                <button type="button" className="nle-picker-icon" aria-label={t("inspector.font.removeAria", { name: itemLabel(item) })} disabled={busy || pending}
                  onClick={() => void write(splitFontStackItems(combinedItems.filter((_, other) => index !== other)))}><X size={14}/></button>
              </div>)}
            </div>
            <div className="nle-picker-footer">
              <button type="button" className="nle-picker-action" disabled={busy || pending}
                onClick={() => show({ mode: "choose", target: combinedItems.length, returnToOrder: true })}>
                <Plus size={14}/>{combinedItems.length ? t("inspector.font.addFallback") : t("inspector.font.add")}
              </button>
            </div>
          </>}
          {failure !== undefined && <p className="dropdown-empty" role="alert">{failure}</p>}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}
