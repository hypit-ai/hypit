import { useEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { motion, useReducedMotion } from "motion/react";
import { Menu } from "@base-ui/react/menu";
import { Check, ChevronDown, X } from "lucide-react";
import { popupMotion } from "./motion.js";

import { useCanvasT } from "./i18n.js";

export function IconButton({ label, className, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return <button type="button" className={`icon-button ${className ?? ""}`} title={label} aria-label={label} {...props}/>;
}

export function Dialog({ title, children, close, wide = false, lightbox = false, className, headerExtra }: {
  title: string; children: ReactNode; close: () => void; wide?: boolean; lightbox?: boolean; className?: string | undefined; headerExtra?: ReactNode;
}) {
  const t = useCanvasT();
  const reduced = useReducedMotion();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return createPortal(<motion.dialog ref={dialog} aria-label={title}
    className={`canvas-dialog${wide ? " wide" : ""}${lightbox ? " lightbox" : ""}${className ? ` ${className}` : ""}`}
    onCancel={event => { event.preventDefault(); close(); }}
    onClick={event => { if (event.target === event.currentTarget) close(); }} {...popupMotion(reduced, .94)}>
    <div className="canvas-dialog-inner">
      <header>
        <strong>{title}</strong>
        {headerExtra}
        <IconButton label={t("common.close")} onClick={close}><X size={15}/></IconButton>
      </header>
      {children}
    </div>
  </motion.dialog>, document.body);
}

export function DraftField({ value, revision, label, placeholder, multiline, numeric, disabled = false, onSave }: {
  value: string; revision: string; label?: string; placeholder?: string | undefined; multiline?: boolean; numeric?: boolean; disabled?: boolean;
  onSave(value: string, revision: string): Promise<void>;
}) {
  const t = useCanvasT();
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState("");
  const base = useRef({ value, revision });
  const pending = useRef<string | undefined>(undefined);
  const externalChanged = draft !== base.current.value && value !== base.current.value;
  useEffect(() => {
    if (draft === base.current.value) {
      base.current = { value, revision };
      setDraft(value);
      setError("");
    } else if (value === base.current.value && revision !== base.current.revision) {
      // External edit touched another field; silently rebase revision so blur commits cleanly.
      base.current = { value: base.current.value, revision };
    }
  }, [draft, value, revision]);
  async function save(expected = base.current.revision, forceConflict = false) {
    if (disabled || pending.current !== undefined || draft === base.current.value) return;
    if (!forceConflict && value !== base.current.value) return;
    pending.current = draft;
    try {
      await onSave(draft, expected);
      base.current = { value: draft, revision: expected };
      setError("");
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { pending.current = undefined; }
  }
  const conflictMessage = error || (externalChanged ? t("draft.externalChanged") : "");
  const props = {
    "aria-label": label, placeholder, value: draft, disabled: disabled && draft === base.current.value,
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setDraft(event.currentTarget.value),
    onBlur: () => void save(),
  };
  return <div className="graph-draft">
    {multiline ? <textarea {...props}/> : <input type={numeric ? "number" : "text"} step={numeric ? "any" : undefined} {...props}
      onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }}/>}
    {conflictMessage && <div className="graph-draft-error" role="alert"><span>{conflictMessage}</span>
      <button type="button" onClick={() => void save(revision, true)}>{t("draft.apply")}</button>
      <button type="button" onClick={() => { base.current = { value, revision }; setDraft(value); setError(""); }}>{t("draft.useCurrent")}</button>
    </div>}
  </div>;
}

type Option = { value: string; label: string };

export function Picker({ label, value, options, onChange, disabled = false, className = "select-trigger", prefix, displayValue, title, side = "bottom" }: {
  label: string; value: string; options: Option[]; onChange: (value: string) => void; disabled?: boolean; className?: string; prefix?: string; displayValue?: string; title?: string; side?: "top" | "bottom";
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [portal, setPortal] = useState<HTMLElement>();
  return <Menu.Root modal={false} onOpenChange={open => { if (open) setPortal(trigger.current?.closest("dialog") ?? undefined); }}>
    <Menu.Trigger ref={trigger} disabled={disabled} className={className} aria-label={label} title={title}>
      {prefix !== undefined && <span className="setting-select-prefix">{prefix}</span>}
      <span className="setting-select-value">{displayValue ?? options.find(option => option.value === value)?.label ?? value}</span>
      <ChevronDown size={13}/>
    </Menu.Trigger>
    <Menu.Portal {...(portal ? { container: portal } : {})}><Menu.Positioner className="dropdown-positioner" side={side} align="start" sideOffset={5} collisionPadding={12}>
      <Menu.Popup className="dropdown-content dropdown-menu">
        <Menu.RadioGroup value={value} onValueChange={onChange}>
          {options.map(option => <Menu.RadioItem key={option.value} value={option.value} closeOnClick
            className="dropdown-item" aria-current={value === option.value ? "true" : undefined}>
            <span className="dropdown-item-label">{option.label}</span>{value === option.value && <Check size={14}/>}
          </Menu.RadioItem>)}
        </Menu.RadioGroup>
      </Menu.Popup>
    </Menu.Positioner></Menu.Portal>
  </Menu.Root>;
}
