import { Combobox } from "@base-ui/react/combobox";
import { Select } from "@base-ui/react/select";
import { Check, ChevronDown, Film, Image, LoaderCircle, Music, Search, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useId, useRef, type ReactNode } from "react";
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

export function SelectField({ label, value, options, placeholder, disabled = false, onChange }: {
  readonly label: string;
  /** Empty until something is chosen. */
  readonly value: string;
  readonly options: readonly { readonly value: string; readonly label: string }[];
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly onChange: (value: string) => void;
}) {
  const selected = options.find(option => option.value === value);
  return (
    <Select.Root items={options} value={value === "" ? null : value} disabled={disabled} modal={false}
      onValueChange={next => { if (next !== null) onChange(next); }}>
      <Select.Trigger className="settings-select select-trigger dropdown-trigger" aria-label={label}>
        <span className={`select-value${selected === undefined ? " is-muted" : ""}`} title={selected?.label}>
          {selected?.label ?? placeholder}
        </span>
        <Select.Icon className="dropdown-chevron"><ChevronDown size={14} strokeWidth={1.75} aria-hidden="true"/></Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Positioner className="dropdown-positioner" alignItemWithTrigger={false} sideOffset={6} collisionPadding={12}>
          <Select.Popup className="dropdown-content settings-select-menu" data-dropdown-content="">
            <Select.List className="dropdown-list">
              {options.map(option => (
                <Select.Item key={option.value} value={option.value} className="dropdown-item">
                  <Select.ItemText className="dropdown-item-label">{option.label}</Select.ItemText>
                  <span className="dropdown-item-check-slot" aria-hidden="true">
                    <Select.ItemIndicator className="dropdown-item-check"><Check size={14} strokeWidth={2}/></Select.ItemIndicator>
                  </span>
                </Select.Item>
              ))}
            </Select.List>
          </Select.Popup>
        </Select.Positioner>
      </Select.Portal>
    </Select.Root>
  );
}

type Option = { readonly value: string; readonly label: string; readonly keywords: string };

/** Chooses several of many options, found by typing. */
export function MultiSelectField({ label, value, options, limit, placeholder, searchLabel, emptyLabel, disabled = false, onChange }: {
  readonly label: string;
  readonly value: readonly string[];
  readonly options: readonly Option[];
  readonly limit: number;
  readonly placeholder: string;
  readonly searchLabel: string;
  readonly emptyLabel: string;
  readonly disabled?: boolean;
  readonly onChange: (value: readonly string[]) => void;
}) {
  const search = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const byValue = new Map(options.map(option => [option.value, option]));
  const selected = value.map(id => byValue.get(id) ?? { value: id, label: id, keywords: id });
  const text = selected.map(option => option.label).join(", ");
  // What was chosen elsewhere and is not on offer has to be in the list, or nobody could take it out.
  const items = [...selected.filter(option => !byValue.has(option.value)), ...options];
  return (
    <Combobox.Root multiple items={items} value={selected} disabled={disabled} modal={false} autoHighlight
      itemToStringLabel={(option: Option) => option.label}
      isItemEqualToValue={(a: Option, b: Option) => a.value === b.value}
      filter={(option: Option, query: string) => option.keywords.toLowerCase().includes(query.trim().toLowerCase())}
      onValueChange={next => onChange(next.map(option => option.value))}>
      <Combobox.Trigger ref={trigger} className="settings-select select-trigger dropdown-trigger" aria-label={label}>
        <span className={`select-value${selected.length === 0 ? " is-muted" : ""}`} title={text}>{text || placeholder}</span>
        <span className="dropdown-chevron"><ChevronDown size={14} strokeWidth={1.75} aria-hidden="true"/></span>
      </Combobox.Trigger>
      <Combobox.Portal>
        <Combobox.Positioner anchor={trigger} className="dropdown-positioner" align="end" sideOffset={6} collisionPadding={12}>
          <Combobox.Popup initialFocus={search} className="dropdown-content settings-select-menu" aria-label={label}>
            <div className="dropdown-search">
              <Search size={14} aria-hidden="true"/>
              <Combobox.Input ref={search} aria-label={searchLabel} placeholder={searchLabel} spellCheck={false}/>
            </div>
            <Combobox.Empty className="dropdown-search-empty">{emptyLabel}</Combobox.Empty>
            <Combobox.List className="dropdown-list" aria-label={label}>
              {(option: Option) => (
                <Combobox.Item key={option.value} value={option} className="dropdown-item"
                  disabled={value.length >= limit && !value.includes(option.value)}>
                  <span className="dropdown-item-label">{option.label}</span>
                  <span className="dropdown-item-check-slot" aria-hidden="true">
                    <Combobox.ItemIndicator className="dropdown-item-check"><Check size={14} strokeWidth={2}/></Combobox.ItemIndicator>
                  </span>
                </Combobox.Item>
              )}
            </Combobox.List>
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>
  );
}

const mediaKinds = {
  image: { Icon: Image, accept: "image/jpeg,image/png,image/webp" },
  video: { Icon: Film, accept: "video/mp4,video/webm" },
  audio: { Icon: Music, accept: ".mp3,.m4a,.aac,.wav,.ogg,.opus,.flac" },
} as const;

/** Picks one image, video or audio file and shows it. */
export function MediaInput({ label, kind, source, busy = false, disabled = false, small = false, onPick }: {
  readonly label: string;
  readonly kind: keyof typeof mediaKinds;
  readonly source: string | undefined;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly small?: boolean;
  readonly onPick: (file: File) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const reduced = useReducedMotion();
  const { Icon, accept } = mediaKinds[kind];
  const covered = source !== undefined && kind !== "audio";
  return (
    <>
      <input ref={input} type="file" hidden accept={accept} onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file !== undefined) onPick(file);
      }}/>
      <button type="button" className={`project-card-media studio-media-input${small ? " is-small" : ""}`} aria-label={label} title={label}
        disabled={disabled || busy} onClick={() => input.current?.click()}>
        <AnimatePresence initial={false}>
          {covered && kind === "image" && <motion.img key={source} className="project-card-cover" src={source} alt="" {...fadeMotion(reduced)}/>}
          {covered && kind === "video" && (
            // The fragment makes browsers show a frame before the video is played.
            <motion.video key={source} className="project-card-cover" src={`${source}#t=0.1`} muted playsInline preload="metadata"
              {...fadeMotion(reduced)}/>
          )}
        </AnimatePresence>
        <span className="project-card-placeholder" aria-hidden="true" data-ready={source !== undefined || undefined}
          data-covered={(covered && !busy) || undefined}>
          {busy || covered ? <LoaderCircle size={small ? 13 : 18} className="spin"/> : <Icon size={small ? 13 : 20} strokeWidth={1.6}/>}
        </span>
      </button>
    </>
  );
}

export function ClearButton({ label, shown = true, disabled = false, onClick }: {
  readonly label: string;
  readonly shown?: boolean;
  readonly disabled?: boolean;
  readonly onClick: () => void;
}) {
  const reduced = useReducedMotion();
  return (
    <AnimatePresence initial={false}>
      {shown && (
        <motion.button type="button" className="icon-button studio-field-clear" aria-label={label} title={label} disabled={disabled}
          onClick={onClick} {...fadeMotion(reduced)}>
          <X size={13} aria-hidden="true"/>
        </motion.button>
      )}
    </AnimatePresence>
  );
}

/** Work in progress at the start of a dialog footer. */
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
