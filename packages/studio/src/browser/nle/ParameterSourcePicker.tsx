import { Popover } from "@base-ui/react/popover";
import type { NleInspectorParameterSource, NleParameterSourceEdit } from "@hypit/nle/surface";
import { ArrowLeft, Check, ChevronDown, ChevronRight, Pencil, Plus, Trash2 } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";

type ParameterOption = NleInspectorParameterSource["options"][number];
type PickerView =
  | { readonly kind: "choose" | "manage" | "create" }
  | { readonly kind: "rename" | "remove"; readonly record: string };

const chooseView = { kind: "choose" } as const;
const manageView = { kind: "manage" } as const;

function suggestedName(label: string, selected: ParameterOption | undefined, options: readonly ParameterOption[]) {
  const names = new Set(options.map(option => option.name));
  const base = selected === undefined ? label : `${selected.name} 副本`;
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
  const busy = disabled || saving;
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
    if (trimmed === "") { setNameError("请输入名称。"); return; }
    if (options.some(option => option.id !== target?.id && option.name === trimmed)) {
      setNameError("这个名称已被使用。");
      return;
    }
    if (view.kind === "create") void submit({ kind: "create", name: trimmed });
    else if (target !== undefined) {
      if (target.name === trimmed) show(manageView);
      else void submit({ kind: "rename", record: target.id, name: trimmed });
    }
  }

  return <Popover.Root open={open} onOpenChange={next => {
    if (next) show(chooseView);
    setOpen(next);
  }}>
    <Popover.Trigger className="nle-select-field select-trigger dropdown-trigger" data-field-size="long"
      aria-label={label} disabled={disabled && !open}>
      <span className="select-value" title={selected?.name}>{selected?.name ?? "无"}</span>
      <span className="dropdown-chevron"><ChevronDown size={14}/></span>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner className="dropdown-positioner" align="end" sideOffset={6} collisionPadding={12}>
        <Popover.Popup className="dropdown-content nle-picker-popup" aria-label={label} initialFocus={selectedChoice} data-dropdown-content="">
          {view.kind === "choose" ? <>
            <div className="nle-picker-scroll" role="group" aria-label={`选择${label}`} onKeyDown={event => {
              if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
              const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
              if (buttons.length === 0) return;
              const index = buttons.findIndex(button => button === event.target);
              const destination = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
                : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
              event.preventDefault();
              buttons[destination]?.focus();
            }}>
              {[{ id: null, name: "无" }, ...options].map(option => {
                const active = option.id === source.record;
                return <button type="button" key={option.id ?? ""} className="nle-picker-choice"
                  ref={active ? selectedChoice : undefined} aria-current={active || undefined} disabled={busy}
                  title={option.id === null ? "使用当前片段自身的参数" : option.name}
                  onClick={() => { if (active) setOpen(false); else void submit({ kind: "select", record: option.id }); }}>
                  <span>{option.name}</span>{active && <Check size={14} aria-hidden="true"/>}
                </button>;
              })}
            </div>
            <div className="nle-picker-footer">
              <button type="button" className="nle-picker-action" disabled={busy}
                onClick={() => show({ kind: "create" }, suggestedName(label, selected, options))}><Plus size={14}/>新建{label}</button>
              <button type="button" className="nle-picker-action" disabled={busy || options.length === 0}
                onClick={() => show(manageView)}>管理{label}<ChevronRight size={14}/></button>
            </div>
          </> : <>
            <button ref={back} type="button" className="nle-picker-action" disabled={saving}
              onClick={() => show(managing || view.kind === "create" ? chooseView : manageView)}>
              <ArrowLeft size={14}/>{managing || view.kind === "create" ? `选择${label}` : `管理${label}`}
            </button>
            {managing ? <div className="nle-picker-scroll nle-parameter-source-list" role="group" aria-label={`管理${label}`}>
              {options.length === 0 && <p className="dropdown-empty">暂无具名{label}</p>}
              {options.map(option => {
                const usage = option.uses > 0 ? `${option.uses} 个片段正在使用` : undefined;
                return <div className="nle-picker-row" key={option.id}>
                  <span className="nle-parameter-source-name" title={option.name}>{option.name}</span>
                  {usage !== undefined && <span className="nle-parameter-source-count" title={usage}>{option.uses} 个片段</span>}
                  <button type="button" className="nle-picker-icon" disabled={busy} title="重命名"
                    aria-label={`重命名 ${option.name}`}
                    onClick={() => show({ kind: "rename", record: option.id }, option.name)}><Pencil size={14}/></button>
                  <button type="button" className="nle-picker-icon" disabled={busy} aria-disabled={usage !== undefined || undefined}
                    title={usage ?? "删除"} aria-label={usage === undefined ? `删除 ${option.name}` : `删除 ${option.name}，${usage}`}
                    onClick={() => { if (usage === undefined) show({ kind: "remove", record: option.id }); }}><Trash2 size={14}/></button>
                </div>;
              })}
            </div> : view.kind === "remove" ? <div className="nle-parameter-source-edit">
              <strong>{target === undefined ? `${label}已不存在` : `删除「${target.name}」？`}</strong>
              {target !== undefined && target.uses > 0 && <p role="alert">{target.uses} 个片段正在使用。</p>}
              <div className="nle-picker-footer">
                <button type="button" className="nle-picker-action" disabled={saving} onClick={() => show(manageView)}>取消</button>
                <button type="button" className="nle-picker-action" data-destructive disabled={busy || target?.uses !== 0}
                  onClick={() => { if (target?.uses === 0) void submit({ kind: "remove", record: target.id }); }}>删除</button>
              </div>
            </div> : <form className="nle-parameter-source-edit" onSubmit={event => { event.preventDefault(); submitName(); }}>
              <strong>{view.kind === "create" ? `新建${label}` : `重命名${label}`}</strong>
              <input ref={nameInput} className="nle-picker-input" aria-label="名称" value={name} disabled={busy}
                aria-invalid={nameError !== undefined || undefined} aria-describedby={nameError === undefined ? undefined : validationId}
                onChange={event => { setName(event.target.value); setNameError(undefined); }}/>
              {nameError !== undefined && <p id={validationId} className="nle-parameter-source-error" role="alert">{nameError}</p>}
              <div className="nle-picker-footer">
                <button type="button" className="nle-picker-action" disabled={saving}
                  onClick={() => show(view.kind === "create" ? chooseView : manageView)}>取消</button>
                <button type="submit" className="nle-picker-action" data-confirm
                  disabled={busy || (view.kind === "rename" && target === undefined)}>{view.kind === "create" ? "创建" : "保存"}</button>
              </div>
            </form>}
          </>}
          {failure !== undefined && <p className="nle-parameter-source-error" role="alert">{failure}</p>}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}
