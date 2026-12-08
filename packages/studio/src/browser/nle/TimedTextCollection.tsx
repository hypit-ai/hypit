import { Menu } from "@base-ui/react/menu";
import type { NleInspectorCollection, NleInspectorCollectionRow, NleInspectorField, NleInspectorTextEdit, NleInspectorTimeRange, NleInspectorValue } from "@hypit/nle/surface";
import { Check, GripVertical, Plus, Trash2, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { IconButton } from "./common.js";
import { useExactTimeRange } from "./ExactTimeField.js";
import { MultilineField } from "./controls.js";
import { useNleT } from "./i18n.js";
import { useGestureOrder } from "./useGestureOrder.js";
import { useVerticalListDrag } from "./useVerticalListDrag.js";

type TimedTextEdits = {
  readonly section: string;
  readonly disabled: boolean;
  readonly onEdit: (section: string, field: string, value: NleInspectorValue) => void | Promise<void>;
  readonly onTextEdit?: ((section: string, field: string, edit: NleInspectorTextEdit) => void) | undefined;
};

function previewTimedTextRow(row: HTMLElement) {
  const document = row.ownerDocument;
  const preview = document.createElement("div");
  preview.className = "nle-floating-preview nle-timed-text nle-timed-text-row-preview";
  preview.setAttribute("aria-hidden", "true");
  preview.inert = true;
  const table = document.createElement("table");
  const columns = document.createElement("colgroup");
  const copy = table.createTBody().insertRow();
  const cells = Array.from(row.children).filter(cell => cell.hasAttribute("data-timed-text-content"));
  const left = cells[0]!.getBoundingClientRect().left;
  let width = 0;
  for (const cell of cells) {
    const cellWidth = cell.getBoundingClientRect().width;
    const column = document.createElement("col");
    column.style.width = `${cellWidth}px`;
    columns.append(column);
    copy.append(cell.cloneNode(true));
    width += cellWidth;
  }
  table.prepend(columns);
  copy.querySelectorAll("[id]").forEach(element => element.removeAttribute("id"));
  preview.style.width = `${width}px`;
  preview.append(table);
  document.body.append(preview);
  const frame = preview.getBoundingClientRect();
  const content = table.getBoundingClientRect();
  const insetTop = content.top - frame.top;
  preview.style.left = `${left - (content.left - frame.left)}px`;
  return {
    place(top: number) {
      const limit = document.documentElement.clientHeight - frame.height;
      preview.style.top = `${Math.max(0, Math.min(limit, top - insetTop))}px`;
    },
    remove: () => preview.remove(),
  };
}

function SpacingButton({ field, disabled, onEdit }: {
  readonly field: NleInspectorField;
  readonly disabled: boolean;
  readonly onEdit: (value: string) => void;
}) {
  const t = useNleT();
  const value = String(field.value);
  const unavailable = disabled || field.editable !== true;
  const hasSpace = value !== "";
  const icon = <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
    <path d={hasSpace ? "M3 4.5v7 M13 4.5v7" : "M5.5 4.5v7 M10.5 4.5v7"}
      fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
    {hasSpace && <circle cx="8" cy="8" r="1.25" fill="currentColor"/>}
  </svg>;
  if (value === "" || value === " ") return <IconButton className="nle-timed-text-space"
    aria-pressed={value === " "} label={field.label} disabled={unavailable}
    onClick={() => onEdit(value === "" ? " " : "")}>{icon}</IconButton>;

  const description = /^ {2,}$/u.test(value) ? t("inspector.timedText.spacesCount", { count: value.length })
    : /[\r\n\v\f\u0085\u2028\u2029]/u.test(value) ? t("inspector.timedText.hasNewline") : t("inspector.timedText.customWhitespace");
  return <Menu.Root modal={false}>
    <Menu.Trigger className="icon-button nle-timed-text-space" data-special
      aria-label={`${field.label} (${description})`} title={description} disabled={unavailable}>
      {icon}
    </Menu.Trigger>
    <Menu.Portal><Menu.Positioner className="dropdown-positioner" sideOffset={6} align="start">
      <Menu.Popup className="dropdown-content dropdown-menu">
        <Menu.Item className="dropdown-item" onClick={() => onEdit("")}>{t("inspector.timedText.noSpace")}</Menu.Item>
        <Menu.Item className="dropdown-item" onClick={() => onEdit(" ")}>{t("inspector.timedText.oneSpace")}</Menu.Item>
        <Menu.Item className="dropdown-item" onClick={() => onEdit("\n")}>{t("inspector.timedText.newline")}</Menu.Item>
      </Menu.Popup>
    </Menu.Positioner></Menu.Portal>
  </Menu.Root>;
}

function TimedTextRow({ row, slot, section, disabled, onEdit, onTextEdit, onDrag, onKeyMove, onInvoke, canMove }: TimedTextEdits & {
  readonly row: NleInspectorCollectionRow;
  readonly slot: NleInspectorCollectionRow;
  readonly onDrag: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  readonly onKeyMove: (direction: -1 | 1) => void;
  readonly onInvoke: ((row: string, action: string) => void) | undefined;
  readonly canMove: boolean;
}) {
  const t = useNleT();
  const { text, range, moveBefore } = row.timedText!;
  const field = (id: string) => row.fields.find(field => field.id === id)!;
  const content = field(text);
  const interval = field(range);
  const space = slot.fields.find(field => field.id === slot.timedText?.separator);
  const move = field(moveBefore);
  const timing = useExactTimeRange(interval.value as NleInspectorTimeRange | null, disabled || !interval.editable,
    value => onEdit(section, range, value));
  const remove = slot.actions?.find(action => action.icon === "trash");
  return <tr data-timed-text-row={row.id} data-time-error={timing.error !== undefined || undefined} onBlur={timing.onBlur}>
    <td>{space !== undefined && <SpacingButton field={space} disabled={disabled}
      onEdit={value => void onEdit(section, space.id, value)}/>}
      {timing.error !== undefined && <span id={timing.errorId} className="nle-timed-text-error" role="alert">{timing.error}</span>}</td>
    <td data-timed-text-content><IconButton className="nle-timed-text-grip" label={move.label} disabled={disabled || !canMove || !move.editable}
      aria-keyshortcuts="ArrowUp ArrowDown" onPointerDown={onDrag} onKeyDown={event => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        event.stopPropagation();
        onKeyMove(event.key === "ArrowUp" ? -1 : 1);
      }}><GripVertical size={15}/></IconButton></td>
    <td data-timed-text-content><MultilineField label={content.label} value={String(content.value)} compact
      disabled={disabled || !content.editable} onCommit={onTextEdit === undefined ? undefined : edit => onTextEdit(section, text, edit)}/></td>
    {(["start", "end"] as const).map(edge => <td key={edge} data-timed-text-content data-exact-time-edge="">
      <div className="nle-row-content">{timing.input(edge, `${interval.label} ${t(edge === "start" ? "inspector.timedText.start" : "inspector.timedText.end")}`)}</div>
    </td>)}
    <td>{remove !== undefined && <IconButton label={remove.label} disabled={disabled || !remove.enabled || onInvoke === undefined}
      onClick={() => onInvoke?.(slot.id, remove.id)}><Trash2 size={14}/></IconButton>}</td>
  </tr>;
}

function TimedTextAppend({ disabled, submitting, onAdd, onCancel }: {
  readonly disabled: boolean;
  readonly submitting: boolean;
  readonly onAdd: (content: string) => void;
  readonly onCancel: () => void;
}) {
  const t = useNleT();
  const input = useRef<HTMLTextAreaElement>(null);
  const [content, setContent] = useState("");
  useLayoutEffect(() => { input.current?.focus(); }, []);
  const canAdd = !disabled && content.trim().length > 0;
  const add = () => { if (canAdd) onAdd(content); };
  return <tr><td colSpan={6}><div className="nle-timed-text-append">
    <label className="nle-multiline-field" data-compact>
      <textarea className="nle-multiline-input" ref={input} rows={1} aria-label={t("inspector.timedText.newSegmentAria")} placeholder={t("inspector.timedText.placeholder")} value={content}
        disabled={disabled} onChange={event => setContent(event.target.value)} onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") { event.stopPropagation(); onCancel(); }
          else if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); add(); }
        }}/>
    </label>
    <IconButton label={t("inspector.timedText.confirmAdd")} disabled={!canAdd} onClick={add}><Check size={15}/></IconButton>
    <IconButton label={t("inspector.timedText.cancelAdd")} disabled={submitting} onClick={onCancel}><X size={15}/></IconButton>
  </div></td></tr>;
}

export function TimedTextCollection({ collection, onInvoke, ...edits }: TimedTextEdits & {
  readonly collection: NleInspectorCollection;
  readonly onInvoke?: ((row: string, action: string) => void) | undefined;
}) {
  const t = useNleT();
  const [appending, setAppending] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const beforeAdd = useRef<ReadonlySet<string>>(undefined);
  const keyboardMove = useRef<string>(undefined);
  const { ordered, order, pending, submit } = useGestureOrder(collection.rows, async (id, before) => {
    const row = collection.rows.find(row => row.id === id);
    const field = row?.fields.find(field => field.id === row.timedText?.moveBefore);
    if (field?.editable === true) await edits.onEdit(edits.section, field.id, before ?? "");
  });
  const locked = edits.disabled || appending || pending;
  const { list: tbody, startDrag } = useVerticalListDrag<HTMLTableSectionElement>({
    enabled: !locked, order, rowSelector: "tr[data-timed-text-row]", scrollSelector: ".nle-panel-body",
    previewRow: previewTimedTextRow, onMove: move,
  });
  const tail = collection.rows.at(-1);
  const append = tail?.fields.find(field => field.id === tail.timedText?.append);
  const trailing = tail?.fields.find(field => field.id === tail.timedText?.trailingSeparator);
  useLayoutEffect(() => {
    const id = keyboardMove.current;
    const body = tbody.current;
    if (id === undefined || body === null || locked) return;
    keyboardMove.current = undefined;
    if (body.ownerDocument.activeElement !== body.ownerDocument.body) return;
    const row = Array.from(body.rows).find(row => row.dataset.timedTextRow === id);
    row?.querySelector<HTMLButtonElement>(".nle-timed-text-grip")?.focus({ preventScroll: true });
  }, [locked, order, tbody]);
  useEffect(() => {
    const submitted = beforeAdd.current;
    if (submitted === undefined || tail === undefined || submitted.has(tail.id)) return;
    beforeAdd.current = undefined;
    setAppending(false);
  }, [tail]);

  function move(from: number, to: number, keyboard = false) {
    if (locked || from === to || to < 0 || to >= ordered.length) return;
    const row = ordered[from]!;
    const before = ordered[to > from ? to + 1 : to]?.id;
    if (keyboard) keyboardMove.current = row.id;
    submit(row.id, before);
  }
  return <div className="nle-inspector-collection nle-timed-text">
    <header className="nle-timed-text-heading">
      <h4>{collection.label}</h4>
      {append !== undefined && <IconButton label={append.label} disabled={locked || append.editable !== true}
        onClick={() => setAppending(true)}><Plus size={16}/></IconButton>}
    </header>
    <table aria-label={collection.label}>
      <colgroup><col className="nle-timed-text-action-col"/><col className="nle-timed-text-grip-col"/><col/>
        <col className="nle-timed-text-time"/><col className="nle-timed-text-time"/><col className="nle-timed-text-action-col"/></colgroup>
      <thead><tr><th scope="col" aria-label={t("inspector.timedText.colSpace")}/><th scope="col" aria-label={t("inspector.timedText.colOrder")}/><th scope="col">{t("inspector.timedText.colText")}</th>
        <th scope="col">{t("inspector.timedText.start")}</th><th scope="col">{t("inspector.timedText.end")}</th><th scope="col" aria-label={t("inspector.timedText.colDelete")}/></tr></thead>
      <tbody ref={tbody}>{ordered.map((row, index) => <TimedTextRow key={row.id} row={row} slot={collection.rows[index]!} {...edits}
        disabled={locked} canMove={ordered.length > 1} onDrag={event => startDrag(event, index)}
        onKeyMove={direction => move(index, index + direction, true)} onInvoke={onInvoke}/>)}
      {appending && <TimedTextAppend disabled={edits.disabled || submitting || append?.editable !== true} submitting={submitting}
        onCancel={() => { beforeAdd.current = undefined; setAppending(false); }}
        onAdd={async content => {
          if (submitting || append?.editable !== true) return;
          setSubmitting(true);
          beforeAdd.current = new Set(collection.rows.map(row => row.id));
          try { await edits.onEdit(edits.section, append.id, content); }
          finally { setSubmitting(false); }
        }}/>}</tbody>
    </table>
    {trailing !== undefined && trailing.value !== "" && <div className="nle-timed-text-trailing">
      <span>{trailing.label}</span><SpacingButton field={trailing} disabled={locked}
        onEdit={value => void edits.onEdit(edits.section, trailing.id, value)}/>
    </div>}
  </div>;
}
