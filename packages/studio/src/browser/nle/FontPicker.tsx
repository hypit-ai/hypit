import { Popover } from "@base-ui/react/popover";
import { readProjectFontSource, type ProjectFontEntry } from "@hypit/project";
import { ArrowLeft, Check, ChevronDown, ChevronRight, CircleAlert, GripVertical, Plus, Upload, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useNleClient } from "./api.js";
import { useNleT } from "./i18n.js";
import { useVerticalListDrag } from "./useVerticalListDrag.js";
import { useGestureOrder } from "./useGestureOrder.js";

type PickFont = { readonly mode: "choose"; readonly target: number; readonly returnToOrder?: true } | { readonly mode: "order" };
const choosePrimary = { mode: "choose", target: 0 } as const;
const fontGroups = [
  { kind: "file", headingKey: "inspector.font.group.file" },
  { kind: "fontsource", headingKey: "inspector.font.group.fontsource" },
  { kind: "family", headingKey: "inspector.font.group.family" },
] as const;

function fontName(source: string) {
  if (source.startsWith("asset:")) return source.slice("asset:".length);
  if (source.startsWith("./")) return source.split("/").at(-1)!.replace(/\.[^.]+$/u, "");
  if (source.startsWith("@")) return source.split("/").at(-1)!.replace(/(^|-)([a-z])/gu, (_, boundary, letter) =>
    (boundary === "-" ? " " : "") + letter.toUpperCase());
  return source;
}

function isFamily(name: string) {
  try { return readProjectFontSource(name).kind === "family"; } catch { return false; }
}

export function FontPicker({ label, sources, disabled, onChange }: {
  readonly label: string;
  readonly sources: readonly string[];
  readonly disabled: boolean;
  readonly onChange: (sources: readonly string[]) => void | Promise<void>;
}) {
  const t = useNleT();
  const client = useNleClient();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<PickFont>(choosePrimary);
  const [query, setQuery] = useState("");
  const [entries, setEntries] = useState<readonly ProjectFontEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [writing, setWriting] = useState(false);
  const [failure, setFailure] = useState<string>();
  const search = useRef<HTMLInputElement>(null);
  const upload = useRef<HTMLInputElement>(null);
  const sourceKey = JSON.stringify(sources);
  const active = new Map(entries.map(entry => [entry.source, entry]));
  const name = (source: string) => active.get(source)?.label ?? fontName(source);
  const term = query.trim().toLowerCase();
  const groups = fontGroups.map(group => {
    const available = entries.filter(entry => entry.kind === group.kind && entry.availability === "available");
    const matches = available.filter(entry => entry.label.toLowerCase().includes(term) || entry.source.toLowerCase().includes(term));
    return { kind: group.kind, heading: t(group.headingKey), count: available.length, matches };
  }).sort((a, b) => a.count - b.count);
  const busy = disabled || writing || importing;
  const selectedIndex = view.mode === "choose" ? view.target : undefined;
  const occurrences = new Map<string, number>();
  const stack = sources.map(source => {
    const occurrence = occurrences.get(source) ?? 0;
    occurrences.set(source, occurrence + 1);
    return { id: JSON.stringify([source, occurrence]), source };
  });
  const { ordered, pending, submit } = useGestureOrder(stack, async (id, before) => {
    const next = stack.filter(entry => entry.id !== id);
    const index = before === undefined ? next.length : next.findIndex(entry => entry.id === before);
    next.splice(index, 0, stack.find(entry => entry.id === id)!);
    await write(next.map(entry => entry.source));
  });
  const { list, startDrag } = useVerticalListDrag<HTMLDivElement>({
    enabled: open && view.mode === "order" && !busy && !pending,
    order: sourceKey, rowSelector: ".nle-font-stack-row", onMove: reorder,
  });

  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    void client.observeFonts(JSON.parse(sourceKey) as string[]).then(next => {
      if (active) { setEntries(next); setLoading(false); }
    }, error => {
      if (active) { setFailure(error instanceof Error ? error.message : String(error)); setLoading(false); }
    });
    return () => { active = false; };
  }, [client, open, sourceKey]);

  useEffect(() => {
    if (open && view.mode === "choose") search.current?.focus();
  }, [open, view]);

  function show(next: PickFont) {
    setQuery("");
    setFailure(undefined);
    setView(next);
  }

  async function write(next: readonly string[]) {
    if (busy || JSON.stringify(next) === sourceKey) return;
    setWriting(true);
    try {
      await onChange(next);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setWriting(false);
    }
  }

  async function choose(source: string) {
    if (view.mode !== "choose" || busy) return;
    const next = [...sources];
    const fromOrder = view.returnToOrder === true;
    next[view.target] = source;
    await write([...new Set(next)]);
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
      const added = await client.importFont(file);
      setEntries(current => current.some(entry => entry.source === added.source) ? current : [added, ...current]);
      setQuery(added.label);
      search.current?.focus();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setImporting(false);
    }
  }

  const hostName = query.trim();
  const manualFamily = isFamily(hostName)
    && !entries.some(entry => entry.kind === "family" && entry.availability === "available" && entry.source.toLowerCase() === term);
  return <Popover.Root open={open} onOpenChange={next => {
    if (next) show(choosePrimary);
    setOpen(next);
  }}>
    <Popover.Trigger className="nle-font-trigger nle-select-field select-trigger dropdown-trigger" data-field-size="long"
      aria-label={label} disabled={disabled}>
      <span className="select-value" title={sources[0]}>{sources[0] === undefined ? t("inspector.font.default") : name(sources[0])}</span>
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
              {groups.map(({ kind, heading, matches }) => matches.length > 0 && <section className="nle-font-category" key={kind} aria-label={heading}>
                <h4>{heading}</h4>
                {matches.map(entry => {
                  const selected = selectedIndex !== undefined && sources[selectedIndex] === entry.source;
                  return <button type="button" key={entry.source} title={entry.source} disabled={busy}
                    className="nle-picker-choice" aria-current={selected || undefined} onClick={() => void choose(entry.source)}>
                    <span>{entry.label}</span>{selected && <Check size={14}/>}
                  </button>;
                })}
              </section>)}
              {loading && entries.length === 0 && <p className="dropdown-empty" role="status">{t("inspector.font.loading")}</p>}
              {!loading && groups.every(group => group.matches.length === 0) && <p className="dropdown-empty">{t("inspector.font.empty")}</p>}
              {manualFamily && <button type="button" className="nle-picker-choice" disabled={busy} onClick={() => void choose(hostName)}>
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
                {t("inspector.font.orderCount", { count: sources.length })}<ChevronRight size={14}/>
              </button>}
            </div>
          </> : <>
            <button type="button" className="nle-picker-action" onClick={() => show(choosePrimary)}><ArrowLeft size={14}/>{t("inspector.font.back")}</button>
            <div className="nle-picker-scroll nle-font-stack" ref={list} aria-label={t("inspector.font.order")}>
              {sources.length === 0 && <p className="dropdown-empty">{t("inspector.font.usingDefault")}</p>}
              {ordered.map(({ id, source }, index) => <div className="nle-font-stack-row" key={id}>
                <button type="button" className="nle-picker-icon nle-font-grip" aria-label={t("inspector.font.reorderAria", { name: name(source) })}
                  aria-keyshortcuts="ArrowUp ArrowDown" title={t("inspector.font.dragToReorder")} aria-disabled={busy || pending || ordered.length < 2}
                  tabIndex={ordered.length < 2 ? -1 : undefined}
                  onPointerDown={event => startDrag(event, index)}
                  onKeyDown={event => {
                    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                    event.preventDefault();
                    event.stopPropagation();
                    reorder(index, index + (event.key === "ArrowUp" ? -1 : 1));
                  }}><GripVertical size={15}/></button>
                <button type="button" className="nle-font-stack-name" disabled={busy || pending} title={source}
                  onClick={() => show({ mode: "choose", target: index, returnToOrder: true })}>{name(source)}</button>
                {active.get(source)?.availability === "missing" && <span className="nle-font-status" title={t("inspector.font.missing")}>
                  <CircleAlert size={13} role="img" aria-label={t("inspector.font.missing")}/>
                </span>}
                <button type="button" className="nle-picker-icon" aria-label={t("inspector.font.removeAria", { name: name(source) })} disabled={busy || pending}
                  onClick={() => void write(sources.filter((_, other) => index !== other))}><X size={14}/></button>
              </div>)}
            </div>
            <div className="nle-picker-footer">
              <button type="button" className="nle-picker-action" disabled={busy || pending}
                onClick={() => show({ mode: "choose", target: sources.length, returnToOrder: true })}><Plus size={14}/>{sources.length ? t("inspector.font.addFallback") : t("inspector.font.add")}</button>
            </div>
          </>}
          {failure !== undefined && <p className="dropdown-empty" role="alert">{failure}</p>}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}
