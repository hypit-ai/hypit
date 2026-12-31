import { LoaderCircle, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useId, type ReactNode } from "react";
import { useT } from "../shared/i18n.js";
import { expandMotion, fadeMotion } from "../shared/motion.js";

/** Shows or hides content in place with the same motion as the rest of Studio. */
export function Reveal({ show, children }: { readonly show: boolean; readonly children: ReactNode }) {
  const reduced = useReducedMotion();
  return (
    <AnimatePresence initial={false}>
      {show && <motion.div className="studio-reveal" {...expandMotion(reduced)}>{children}</motion.div>}
    </AnimatePresence>
  );
}

/** Fades from one content of a place to the next. `state` names the current one. Nothing is shown while it is undefined. */
export function Swap({ state, className, children }: {
  readonly state: string | undefined;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const reduced = useReducedMotion();
  return (
    <AnimatePresence initial={false} mode="wait">
      {state !== undefined && (
        <motion.div key={state} {...(className === undefined ? {} : { className })} {...fadeMotion(reduced)}>{children}</motion.div>
      )}
    </AnimatePresence>
  );
}

export function Loading() {
  return <div className="studio-modal-loading" role="status"><LoaderCircle size={18} className="spin"/></div>;
}

/** Messages below a field or a form. A warning does not have to be solved. */
export function FieldErrors({ messages, warning = false }: { readonly messages: readonly string[]; readonly warning?: boolean }) {
  const reduced = useReducedMotion();
  return (
    <AnimatePresence initial={false}>
      {messages.map(message => (
        <motion.div key={message} className="studio-reveal" data-invalid={!warning || undefined} {...expandMotion(reduced)}>
          <p className={`studio-field-error${warning ? " settings-default-warning" : ""}`} role={warning ? "status" : "alert"}>{message}</p>
        </motion.div>
      ))}
    </AnimatePresence>
  );
}

const noErrors: readonly string[] = [];

/**
 * A labeled form field with its errors below. `action` sits at the end of the label row.
 * An input takes the id its label points to. Other content is labeled as a group.
 */
export function Field({ label, errors = noErrors, action, children }: {
  readonly label: string;
  readonly errors?: readonly string[];
  readonly action?: ReactNode;
  readonly children: ReactNode | ((id: string) => ReactNode);
}) {
  const id = useId();
  const input = typeof children === "function";
  return (
    <div className="studio-field" data-invalid={errors.length > 0 || undefined}
      {...(input ? {} : { role: "group", "aria-label": label })}>
      <span className="studio-field-label">{input ? <label htmlFor={id}>{label}</label> : label}{action}</span>
      {input ? children(id) : children}
      <FieldErrors messages={errors}/>
    </div>
  );
}

/** An input whose fixed beginning cannot be edited, such as the author's part of a Pack ID. */
export function PrefixInput({ id, prefix, value, disabled, autoFocus, onChange }: {
  readonly id: string;
  readonly prefix: string;
  readonly value: string;
  readonly disabled?: boolean;
  readonly autoFocus?: boolean;
  readonly onChange: (value: string) => void;
}) {
  return (
    <label className="studio-prefix-input" htmlFor={id} data-disabled={disabled || undefined}>
      <span>{prefix}</span>
      <input id={id} value={value} disabled={disabled} autoFocus={autoFocus} spellCheck={false} autoComplete="off"
        autoCapitalize="none" onChange={event => onChange(event.target.value)}/>
    </label>
  );
}

export function FooterProgress({ label, value }: { readonly label: string | undefined; readonly value?: number | undefined }) {
  const reduced = useReducedMotion();
  return (
    <AnimatePresence>
      {label !== undefined && (
        <motion.div className="studio-modal-progress" role="status" {...fadeMotion(reduced)}>
          <LoaderCircle size={13} className="spin" aria-hidden="true"/>
          <span>{label}</span>
          {value !== undefined && <span className="studio-modal-progress-value">{Math.round(value * 100)}%</span>}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

export function DialogHeader({ title, onClose }: { readonly title: string; readonly onClose: () => void }) {
  const t = useT();
  return (
    <header className="studio-modal-header">
      <h3>{title}</h3>
      <button type="button" className="studio-chrome-btn" onClick={onClose} aria-label={t("common.close")}><X size={15}/></button>
    </header>
  );
}
