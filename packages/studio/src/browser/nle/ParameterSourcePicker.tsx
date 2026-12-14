import { Popover } from "@base-ui/react/popover";
import type { NleInspectorParameterSource, NleParameterSourceEdit } from "@hypit/nle/surface";
import { ArrowLeft, Check, ChevronDown, ChevronRight, Pencil, Plus, Trash2 } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { useNleT } from "./i18n.js";

type ParameterOption = NleInspectorParameterSource["options"][number];
type PickerView =
  | { readonly kind: "choose" | "manage" | "create" }
  | { readonly kind: "rename" | "remove"; readonly record: string };

const chooseView = { kind: "choose" } as const;
const manageView = { kind: "manage" } as const;

function suggestedName(
  label: string,
  selected: ParameterOption | undefined,
  options: readonly ParameterOption[],
  copyLabel: (name: string) => string,
) {
  const names = new Set(options.map(option => option.name));
  const base = selected === undefined ? label : copyLabel(selected.name);
  if (selected !== undefined && !names.has(base)) return base;
  let suffix = selected === undefined ? 1 : 2;
  while (names.has(`${base} ${suffix}`)) suffix++;
  return `${base} ${suffix}`;
}

export function ParameterSourcePicker({ label, source, disabled, onEdit }: {
  readonly label: string;
  readonly source: NleInspectorParameterSource;
  readonly disabled: boolean;
  readonly onEdit: (edit: NleParameterSourceEdit) => void | Promise<void>;
}) {
  const t = useNleT();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<PickerView>(chooseView);
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [saving, setSaving] = useState(false);
  const selectedChoice = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const validationId = useId();
  const blocked = source.animatedBlocked === true;
  const effectiveDisabled = disabled || blocked;
  const busy = effectiveDisabled || saving;
  const selected = source.options.find(option => option.id === source.record);
  const target = "record" in view ? source.options.find(option => option.id === view.record) : undefined;
  const collator = new Intl.Collator(document.documentElement.lang || undefined, { numeric: true });
  const options = [...source.options].sort((left, right) => collator.compare(left.name, right.name));
  const managing = view.kind === "manage";

  useLayoutEffect(() => {
    if (!open) return;
    if (view.kind === "choose") selectedChoice.current?.focus();
    else if (view.kind === "create" || view.kind === "rename") {
      nameInput.current?.focus();
      nameInput.current?.select();
    } else back.current?.focus();
  }, [open, view]);

  function show(next: PickerView, initialName = "") {
    setView(next);
    setName(initialName);
    setNameError(undefined);
    setFailure(undefined);
  }

  async function submit(edit: NleParameterSourceEdit) {
    if (busy) return;
    setSaving(true);
    setFailure(undefined);
    try {
      await onEdit(edit);
      if (edit.kind === "create" || edit.kind === "select") setOpen(false);
      else show(manageView);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }

  function submitName() {
    if (busy) return;
    const trimmed = name.trim();
    if (trimmed === "") { setNameError(t("inspector.paramSource.nameRequired")); return; }
    if (options.some(option => option.id !== target?.id && option.name === trimmed)) {
      setNameError(t("inspector.paramSource.nameTaken"));
      return;
    }
    if (view.kind === "create") void submit({ kind: "create", name: trimmed });
    else if (target !== undefined) {
      if (target.name === trimmed) show(manageView);
      else void submit({ kind: "rename", record: target.id, name: trimmed });
    }
  }

  const triggerTitle = blocked ? t("inspector.paramSource.animatedBlocked") : selected?.name;

  return <Popover.Root open={open} onOpenChange={next => {
    if (next && effectiveDisabled) return;
    if (next) show(chooseView);
    setOpen(next);
  }}>
    <Popover.Trigger className="nle-select-field select-trigger dropdown-trigger" data-field-size="long"
      aria-label={label} title={triggerTitle} disabled={effectiveDisabled && !open}>
      <span className="select-value" title={triggerTitle}>{selected?.name ?? t("inspector.paramSource.none")}</span>
      <span className="dropdown-chevron"><ChevronDown size={14}/></span>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner className="dropdown-positioner" align="end" sideOffset={6} collisionPadding={12}>
        <Popover.Popup className="dropdown-content nle-picker-popup" aria-label={label} initialFocus={selectedChoice} data-dropdown-content="">
          {view.kind === "choose" ? <>
            <div className="nle-picker-scroll" role="group" aria-label={t("inspector.paramSource.choose", { label })} onKeyDown={event => {
              if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
              const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
              if (buttons.length === 0) return;
              const index = buttons.findIndex(button => button === event.target);
              const destination = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
                : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
              event.preventDefault();
              buttons[destination]?.focus();
            }}>
              {[{ id: null, name: t("inspector.paramSource.none") }, ...options].map(option => {
                const active = option.id === source.record;
                return <button type="button" key={option.id ?? ""} className="nle-picker-choice"
                  ref={active ? selectedChoice : undefined} aria-current={active || undefined} disabled={busy}
                  title={option.id === null ? t("inspector.paramSource.useOwn") : option.name}
                  onClick={() => { if (active) setOpen(false); else void submit({ kind: "select", record: option.id }); }}>
                  <span>{option.name}</span>{active && <Check size={14} aria-hidden="true"/>}
                </button>;
              })}
            </div>
            <div className="nle-picker-footer">
              <button type="button" className="nle-picker-action" disabled={busy}
                onClick={() => show({ kind: "create" }, suggestedName(label, selected, options, n => t("inspector.paramSource.copySuffix", { name: n })))}><Plus size={14}/>{t("inspector.paramSource.create", { label })}</button>
              <button type="button" className="nle-picker-action" disabled={busy || options.length === 0}
                onClick={() => show(manageView)}>{t("inspector.paramSource.manage", { label })}<ChevronRight size={14}/></button>
            </div>
          </> : <>
            <button ref={back} type="button" className="nle-picker-action" disabled={saving}
              onClick={() => show(managing || view.kind === "create" ? chooseView : manageView)}>
              <ArrowLeft size={14}/>{managing || view.kind === "create" ? t("inspector.paramSource.choose", { label }) : t("inspector.paramSource.manage", { label })}
            </button>
            {managing ? <div className="nle-picker-scroll nle-parameter-source-list" role="group" aria-label={t("inspector.paramSource.manage", { label })}>
              {options.length === 0 && <p className="dropdown-empty">{t("inspector.paramSource.empty", { label })}</p>}
              {options.map(option => {
                const usage = option.uses > 0 ? t("inspector.paramSource.usedByClips", { count: option.uses }) : undefined;
                return <div className="nle-picker-row" key={option.id}>
                  <span className="nle-parameter-source-name" title={option.name}>{option.name}</span>
                  {usage !== undefined && <span className="nle-parameter-source-count" title={usage}>{t("inspector.paramSource.clipCount", { count: option.uses })}</span>}
                  <button type="button" className="nle-picker-icon" disabled={busy} title={t("inspector.paramSource.rename")}
                    aria-label={t("inspector.paramSource.renameItem", { name: option.name })}
                    onClick={() => show({ kind: "rename", record: option.id }, option.name)}><Pencil size={14}/></button>
                  <button type="button" className="nle-picker-icon" disabled={busy} aria-disabled={usage !== undefined || undefined}
                    title={usage ?? t("inspector.paramSource.delete")} aria-label={usage === undefined ? t("inspector.paramSource.deleteItem", { name: option.name }) : t("inspector.paramSource.deleteItemInUse", { name: option.name, usage })}
                    onClick={() => { if (usage === undefined) show({ kind: "remove", record: option.id }); }}><Trash2 size={14}/></button>
                </div>;
              })}
            </div> : view.kind === "remove" ? <div className="nle-parameter-source-edit">
              <strong>{target === undefined ? t("inspector.paramSource.missing", { label }) : t("inspector.paramSource.confirmDelete", { name: target.name })}</strong>
              {target !== undefined && target.uses > 0 && <p role="alert">{t("inspector.paramSource.inUseWarning", { count: target.uses })}</p>}
              <div className="nle-picker-footer">
                <button type="button" className="nle-picker-action" disabled={saving} onClick={() => show(manageView)}>{t("inspector.paramSource.cancel")}</button>
                <button type="button" className="nle-picker-action" data-destructive disabled={busy || target?.uses !== 0}
                  onClick={() => { if (target?.uses === 0) void submit({ kind: "remove", record: target.id }); }}>{t("inspector.paramSource.delete")}</button>
              </div>
            </div> : <form className="nle-parameter-source-edit" onSubmit={event => { event.preventDefault(); submitName(); }}>
              <strong>{view.kind === "create" ? t("inspector.paramSource.create", { label }) : t("inspector.paramSource.renameTitle", { label })}</strong>
              <input ref={nameInput} className="nle-picker-input" aria-label={t("inspector.paramSource.nameAria")} value={name} disabled={busy}
                aria-invalid={nameError !== undefined || undefined} aria-describedby={nameError === undefined ? undefined : validationId}
                onChange={event => { setName(event.target.value); setNameError(undefined); }}/>
              {nameError !== undefined && <p id={validationId} className="nle-parameter-source-error" role="alert">{nameError}</p>}
              <div className="nle-picker-footer">
                <button type="button" className="nle-picker-action" disabled={saving}
                  onClick={() => show(view.kind === "create" ? chooseView : manageView)}>{t("inspector.paramSource.cancel")}</button>
                <button type="submit" className="nle-picker-action" data-confirm
                  disabled={busy || (view.kind === "rename" && target === undefined)}>{view.kind === "create" ? t("inspector.paramSource.createSubmit") : t("inspector.paramSource.save")}</button>
              </div>
            </form>}
          </>}
          {failure !== undefined && <p className="nle-parameter-source-error" role="alert">{failure}</p>}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}
