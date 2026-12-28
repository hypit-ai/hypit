import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Select } from "@base-ui/react/select";
import { Slider } from "@base-ui/react/slider";
import type { NleInspectorSlider, NleInspectorTextEdit, NleInspectorTextReplacement } from "@hypit/nle/surface";
import { Check as CheckIcon, ChevronDown, ChevronUp, Triangle } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from "react";
import { useNleT } from "./i18n.js";
import { enterMotion, expandMotion } from "./motion.js";
import { compactFieldUnit, decimalParts, formatWithUnit, inspectorNumberFormat, isTightUnit, stepDecimal } from "./number-format.js";
import { blurPointerEditFocus, trackPointerGesture } from "./pointer-gesture.js";

export function Section({ title, actions, children, defaultOpen = true, nested = false, openTrigger }: {
  readonly title: ReactNode;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
  readonly defaultOpen?: boolean;
  readonly nested?: boolean;
  readonly openTrigger?: number | undefined;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const lastTrigger = useRef(openTrigger);
  useEffect(() => {
    if (openTrigger !== undefined && openTrigger !== lastTrigger.current) {
      lastTrigger.current = openTrigger;
      setOpen(true);
    }
  }, [openTrigger]);
  const reduced = useReducedMotion();
  return <motion.section className="nle-section" data-nested={nested || undefined} {...enterMotion(reduced)}><header className="nle-section-header">
    <button type="button" className="nle-section-title" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <span>{title}</span>
      <Triangle size={7} fill="currentColor" strokeWidth={0} className="nle-section-arrow" aria-hidden="true"/>
    </button>
    {actions !== undefined && <div className="nle-section-actions">{actions}</div>}
  </header><AnimatePresence initial={false}>{open && <motion.div className="nle-section-body" {...expandMotion(reduced)}><div className="nle-section-content">{children}</div></motion.div>}</AnimatePresence></motion.section>;
}

export function Row({ label, children }: {
  readonly label: ReactNode;
  readonly children: ReactNode;
}) {
  return <div className="nle-row">
    <span className="nle-row-label">{label}</span><div className="nle-row-content">{children}</div>
  </div>;
}

export function TextField({ label, value, placeholder, size = "long", disabled, title, invalid, describedBy, unit, commitEqualInput = false, onCancel, onPreview, onCommit }: {
  readonly label: string;
  readonly value: string;
  readonly placeholder?: string | undefined;
  readonly size?: "short" | "long" | undefined;
  readonly disabled?: boolean;
  readonly title?: string | undefined;
  readonly invalid?: boolean | undefined;
  readonly describedBy?: string | undefined;
  readonly unit?: string;
  readonly commitEqualInput?: boolean;
  readonly onCancel?: () => void;
  readonly onPreview?: ((value: string | undefined) => void) | undefined;
  readonly onCommit: (value: string) => void;
}) {
  const t = useNleT();
  const [draft, setDraft] = useState<string>();
  const baseValue = useRef<string | undefined>(undefined);
  const pendingCommit = useRef<string | undefined>(undefined);
  const cancelled = useRef(false);
  const callbacks = useRef({ onCommit, onPreview });
  callbacks.current = { onCommit, onPreview };
  const externalConflict = draft !== undefined && baseValue.current !== undefined && value !== baseValue.current;

  useEffect(() => {
    if (disabled || pendingCommit.current === undefined) return;
    if (externalConflict) {
      pendingCommit.current = undefined;
      return;
    }
    const next = pendingCommit.current;
    pendingCommit.current = undefined;
    baseValue.current = undefined;
    setDraft(undefined);
    if (next !== value || commitEqualInput) callbacks.current.onCommit(next);
    else callbacks.current.onPreview?.(undefined);
  }, [disabled, externalConflict, value, commitEqualInput]);

  const inputDisabled = disabled === true && draft === undefined;
  const input = <input className="nle-text-field" data-field-size={size} aria-label={label} placeholder={placeholder} disabled={inputDisabled} value={draft ?? value}
    title={title} aria-invalid={invalid} aria-describedby={describedBy}
    onFocus={() => {
      cancelled.current = false;
      pendingCommit.current = undefined;
      if (draft === undefined) baseValue.current = value;
    }}
    onChange={event => {
      if (draft === undefined && baseValue.current === undefined) baseValue.current = value;
      pendingCommit.current = undefined;
      setDraft(event.target.value);
      onPreview?.(event.target.value);
    }}
    onBlur={event => {
      const next = event.target.value;
      if (cancelled.current) {
        pendingCommit.current = undefined;
        baseValue.current = undefined;
        setDraft(undefined);
        onPreview?.(undefined);
        return;
      }
      if (draft === undefined) {
        baseValue.current = undefined;
        return;
      }
      if (baseValue.current !== undefined && value !== baseValue.current) {
        // Same field changed externally while editing; keep draft visible for explicit recovery.
        pendingCommit.current = undefined;
        return;
      }
      if (disabled) {
        // Inspector revision is transiently catching up; preserve draft and flush once ready.
        pendingCommit.current = next;
        return;
      }
      pendingCommit.current = undefined;
      baseValue.current = undefined;
      setDraft(undefined);
      if (next !== value || commitEqualInput) onCommit(next);
      else onPreview?.(undefined);
    }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Escape") {
        cancelled.current = true;
        pendingCommit.current = undefined;
        baseValue.current = undefined;
        setDraft(undefined);
        onCancel?.();
        onPreview?.(undefined);
      } else if (event.key !== "Enter") return;
      event.currentTarget.blur();
    }}/>;
  const conflictBar = externalConflict && (
    <div className="nle-draft-conflict" role="alert">
      <span>{t("draft.externalChanged")}</span>
      <button type="button" disabled={disabled} onMouseDown={event => event.preventDefault()} onClick={() => {
        const next = draft;
        pendingCommit.current = undefined;
        baseValue.current = undefined;
        setDraft(undefined);
        if (next !== undefined) onCommit(next);
      }}>{t("draft.apply")}</button>
      <button type="button" onMouseDown={event => event.preventDefault()} onClick={() => {
        pendingCommit.current = undefined;
        baseValue.current = undefined;
        setDraft(undefined);
        onPreview?.(undefined);
      }}>{t("draft.useCurrent")}</button>
    </div>
  );
  const displayUnit = compactFieldUnit(unit);
  if (displayUnit === undefined) return <>{input}{conflictBar}</>;
  return <><span className={`nle-number${inputDisabled ? " disabled" : ""}`} data-invalid={invalid || undefined}>
    <span className="nle-number-value" data-unit={displayUnit} data-unit-tight={isTightUnit(displayUnit) ? "" : undefined}>
      {input}<span className="nle-field-unit" aria-hidden="true">{displayUnit}</span>
    </span>
  </span>{conflictBar}</>;
}

type TextSelection = { readonly start: number; readonly end: number; readonly inputType: string };

function textReplacement(previous: string, next: string, selection: TextSelection | undefined): NleInspectorTextReplacement {
  if (selection !== undefined) {
    let { start, end } = selection;
    const removed = previous.length - next.length;
    if (start === end && removed > 0) {
      if (selection.inputType.endsWith("Backward")) start -= removed;
      if (selection.inputType.endsWith("Forward")) end += removed;
    }
    const size = end - start - removed;
    if (start >= 0 && end <= previous.length && size >= 0) {
      const text = next.slice(start, start + size);
      if (previous.slice(0, start) + text + previous.slice(end) === next) return { start, end, text };
    }
  }
  const before = [...previous], after = [...next];
  let prefix = 0;
  while (prefix < Math.min(before.length, after.length) && before[prefix] === after[prefix]) prefix++;
  let end = before.length, nextEnd = after.length;
  while (end > prefix && nextEnd > prefix && before[end - 1] === after[nextEnd - 1]) { end--; nextEnd--; }
  const start = before.slice(0, prefix).join("").length;
  return { start, end: start + before.slice(prefix, end).join("").length, text: after.slice(prefix, nextEnd).join("") };
}

export function MultilineField({ label, value, disabled, compact, labelAction, onPreview, onCommit }: {
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly compact?: boolean;
  readonly labelAction?: ReactNode;
  readonly onPreview?: ((edit: NleInspectorTextEdit | undefined) => void) | undefined;
  readonly onCommit?: ((edit: NleInspectorTextEdit) => void) | undefined;
}) {
  const t = useNleT();
  const input = useRef<HTMLTextAreaElement>(null);
  const selection = useRef<TextSelection | undefined>(undefined);
  const edit = useRef<{ before: string; current: string; replacements: NleInspectorTextReplacement[] } | undefined>(undefined);
  const pendingCommit = useRef(false);
  const callbacks = useRef({ onCommit, onPreview });
  callbacks.current = { onCommit, onPreview };
  const [draft, setDraft] = useState<string>();
  const externalConflict = draft !== undefined && edit.current !== undefined && value !== edit.current.before;

  useLayoutEffect(() => {
    const element = input.current!;
    const beforeInput = (event: InputEvent) => {
      selection.current = { start: element.selectionStart, end: element.selectionEnd, inputType: event.inputType };
    };
    element.addEventListener("beforeinput", beforeInput);
    return () => element.removeEventListener("beforeinput", beforeInput);
  }, []);

  const reset = () => {
    edit.current = undefined;
    selection.current = undefined;
    pendingCommit.current = false;
    setDraft(undefined);
  };

  useEffect(() => {
    if (disabled || !pendingCommit.current) return;
    if (externalConflict) {
      pendingCommit.current = false;
      return;
    }
    const state = edit.current;
    reset();
    if (state !== undefined && state.current !== state.before) {
      callbacks.current.onCommit?.({ before: state.before, replacements: state.replacements });
    } else {
      callbacks.current.onPreview?.(undefined);
    }
  }, [disabled, externalConflict]);

  const inputDisabled = disabled && draft === undefined;
  return <div className="nle-multiline-field" data-compact={compact || undefined}>{!compact && <span className="nle-multiline-header"><span>{label}</span>{labelAction}</span>}
    <textarea className="nle-multiline-input" ref={input} rows={compact ? 1 : 3} aria-label={label} value={draft ?? value} disabled={inputDisabled} readOnly={onCommit === undefined}
      onChange={event => {
        const next = event.currentTarget.value;
        pendingCommit.current = false;
        const state = edit.current ??= { before: value, current: value, replacements: [] };
        if (state.current !== next) state.replacements.push(textReplacement(state.current, next, selection.current));
        state.current = next;
        selection.current = undefined;
        setDraft(next);
        onPreview?.({ before: state.before, replacements: [...state.replacements] });
      }} onBlur={() => {
        const state = edit.current;
        if (state === undefined) return;
        if (value !== state.before) {
          // Preserve uncommitted draft when the same field changed externally.
          pendingCommit.current = false;
          return;
        }
        if (disabled) {
          pendingCommit.current = true;
          return;
        }
        reset();
        if (state.current !== state.before) {
          onCommit?.({ before: state.before, replacements: state.replacements });
        } else onPreview?.(undefined);
      }} onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape") {
          event.stopPropagation();
          reset();
          onPreview?.(undefined);
          event.currentTarget.blur();
        } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}/>
    {externalConflict && (
      <div className="nle-draft-conflict" role="alert">
        <span>{t("draft.externalChanged")}</span>
        <button type="button" disabled={disabled} onMouseDown={event => event.preventDefault()} onClick={() => {
          const next = draft;
          reset();
          if (next !== undefined && next !== value) {
            onCommit?.({ before: value, replacements: [textReplacement(value, next, undefined)] });
          } else {
            onPreview?.(undefined);
          }
        }}>{t("draft.apply")}</button>
        <button type="button" onMouseDown={event => event.preventDefault()} onClick={() => {
          reset();
          onPreview?.(undefined);
        }}>{t("draft.useCurrent")}</button>
      </div>
    )}</div>;
}

export function SelectField({ label, options, value, size = "short", showHintInTrigger = false, disabled, onChange, menuClassName }: {
  readonly label: string;
  readonly options: readonly {
    readonly value: string;
    readonly label: string;
    readonly hint?: string;
    readonly disabled?: boolean;
    readonly title?: string;
  }[];
  readonly value: string;
  readonly size?: "short" | "long";
  readonly showHintInTrigger?: boolean;
  readonly disabled?: boolean;
  readonly onChange: (value: string) => void;
  readonly menuClassName?: string;
}) {
  const selected = options.find(option => option.value === value);
  return <Select.Root items={options} value={value} disabled={disabled} modal={false}
    onValueChange={next => { if (next !== null) onChange(next); }}>
    <Select.Trigger className="nle-select-field select-trigger dropdown-trigger" data-field-size={size} aria-label={label}>
      <Select.Value className="select-value" title={selected?.label}/>
      {showHintInTrigger && selected?.hint !== undefined && <span className="select-value-hint" aria-hidden="true">{selected.hint}</span>}
      <Select.Icon className="dropdown-chevron"><ChevronDown size={14}/></Select.Icon>
    </Select.Trigger>
    <Select.Portal>
      <Select.Positioner className={menuClassName === undefined ? "dropdown-positioner" : `dropdown-positioner ${menuClassName}`}
        alignItemWithTrigger={false} sideOffset={6} collisionPadding={12}>
        <Select.Popup className="nle-field-menu dropdown-content" data-dropdown-content="">
          <Select.List className="dropdown-list">
            {options.map(option => <Select.Item key={option.value} value={option.value} disabled={option.disabled}
              className="dropdown-item" title={option.title}>
              <Select.ItemText className="dropdown-item-label">{option.label}</Select.ItemText>
              {option.hint !== undefined && <span className="dropdown-item-hint">{option.hint}</span>}
              <span className="dropdown-item-check-slot" aria-hidden="true">
                <Select.ItemIndicator className="dropdown-item-check"><CheckIcon size={14}/></Select.ItemIndicator>
              </span>
            </Select.Item>)}
          </Select.List>
        </Select.Popup>
      </Select.Positioner>
    </Select.Portal>
  </Select.Root>;
}

type NumberFieldProps = {
  readonly value: number; readonly min?: number; readonly max?: number; readonly step?: number;
  readonly whole?: boolean;
  readonly disabled?: boolean | undefined;
  readonly unit?: string | undefined;
  readonly prefix?: string;
  readonly label: string;
  readonly commitEqualInput?: boolean | undefined;
  readonly suffix?: ReactNode;
  readonly onPreview?: ((value: number | undefined) => void) | undefined;
  readonly onCommit?: ((value: number, source: "input" | "step") => void) | undefined;
};

export function NumberField({ value, min = -Infinity, max = Infinity, step = 1, whole = false, disabled, unit, prefix, label,
  commitEqualInput = false, suffix, onPreview, onCommit }: NumberFieldProps) {
  const t = useNleT();
  const [draft, setDraft] = useState<string>();
  const [focused, setFocused] = useState(false);
  const pointerFocus = useRef(false);
  const baseValue = useRef<number | undefined>(undefined);
  const pendingCommit = useRef<number | undefined>(undefined);
  const callbacks = useRef({ onCommit, onPreview });
  callbacks.current = { onCommit, onPreview };
  const unitId = useId();
  const format = inspectorNumberFormat();
  const displayUnit = compactFieldUnit(unit);
  const precision = Math.min(2, Math.max(1, decimalParts(step).scale));
  const compactValue = format.display(value, precision);
  const fullValue = format.display(value);
  const clamp = (next: number) => Math.max(min, Math.min(max, next));
  const externalConflict = draft !== undefined && baseValue.current !== undefined && value !== baseValue.current;
  const parseValid = (raw: string | undefined): number | undefined => {
    if (raw === undefined) return undefined;
    const parsed = format.parse(raw);
    if (parsed === undefined || !Number.isFinite(parsed) || (whole && !Number.isSafeInteger(parsed))) return undefined;
    return clamp(parsed);
  };

  useEffect(() => {
    if (disabled || pendingCommit.current === undefined) return;
    const next = pendingCommit.current;
    pendingCommit.current = undefined;
    if (externalConflict) {
      // Preserve uncommitted draft when the same field changed externally so the user can choose Apply or Use Current.
      return;
    }
    baseValue.current = undefined;
    setDraft(undefined);
    if (callbacks.current.onCommit !== undefined && (next !== value || commitEqualInput)) {
      callbacks.current.onCommit(next, "input");
    } else {
      callbacks.current.onPreview?.(undefined);
    }
  }, [disabled, value, commitEqualInput, externalConflict]);

  const commit = (parsed: number | undefined, source: "input" | "step" = "input") => {
    if (source === "input" && externalConflict) {
      pendingCommit.current = undefined;
      return;
    }
    if (disabled) {
      if (source === "input" && parsed !== undefined && Number.isFinite(parsed) && (!whole || Number.isSafeInteger(parsed))) {
        pendingCommit.current = clamp(parsed);
      } else {
        pendingCommit.current = undefined;
        baseValue.current = undefined;
        setDraft(undefined);
      }
      return;
    }
    pendingCommit.current = undefined;
    baseValue.current = undefined;
    setDraft(undefined);
    if (onCommit === undefined || parsed === undefined || !Number.isFinite(parsed)
      || (whole && !Number.isSafeInteger(parsed))) return;
    const next = clamp(parsed);
    if (next !== value || (source === "input" && commitEqualInput)) onCommit(next, source);
    else onPreview?.(undefined);
  };
  const inputDisabled = disabled === true && draft === undefined;
  const base = (draft === undefined ? undefined : format.parse(draft)) ?? value;
  const nudge = (direction: -1 | 1) => {
    const next = whole
      ? (direction > 0 ? Math.floor(base) : Math.ceil(base)) + direction
      : stepDecimal(base, direction * step);
    commit(clamp(next), "step");
  };
  const parsedDraft = parseValid(draft);
  const conflictBar = externalConflict && (
    <div className="nle-draft-conflict" role="alert">
      <span>{t("draft.externalChanged")}</span>
      <button type="button" disabled={disabled || parsedDraft === undefined} onMouseDown={event => event.preventDefault()} onClick={() => {
        const next = parsedDraft;
        pendingCommit.current = undefined;
        baseValue.current = undefined;
        setDraft(undefined);
        if (next !== undefined && onCommit !== undefined && (next !== value || commitEqualInput)) {
          onCommit(next, "input");
        } else {
          onPreview?.(undefined);
        }
      }}>{t("draft.apply")}</button>
      <button type="button" onMouseDown={event => event.preventDefault()} onClick={() => {
        pendingCommit.current = undefined;
        baseValue.current = undefined;
        setDraft(undefined);
        onPreview?.(undefined);
      }}>{t("draft.useCurrent")}</button>
    </div>
  );
  return <><span className={`nle-number${inputDisabled ? " disabled" : ""}`} data-prefix={prefix || undefined}
    data-wide-prefix={prefix !== undefined && prefix.length > 1 || undefined}
    data-driven={suffix !== undefined || undefined}>
    {prefix && <span className="nle-field-prefix" title={label} aria-hidden="true">{prefix}</span>}
    <span className="nle-number-value" data-unit={displayUnit} data-unit-tight={displayUnit && isTightUnit(displayUnit) ? "" : undefined}>
      <input aria-label={label} aria-describedby={displayUnit ? unitId : undefined} inputMode={whole ? "numeric" : "decimal"}
        role={onCommit ? "spinbutton" : undefined}
        aria-valuemin={onCommit && Number.isFinite(min) ? min : undefined}
        aria-valuemax={onCommit && Number.isFinite(max) ? max : undefined}
        aria-valuenow={onCommit ? value : undefined}
        title={fullValue} disabled={inputDisabled} readOnly={onCommit === undefined} value={draft ?? (focused ? fullValue : compactValue)}
        onFocus={event => {
          setFocused(true);
          pendingCommit.current = undefined;
          if (draft === undefined) baseValue.current = value;
          const byPointer = pointerFocus.current;
          pointerFocus.current = false;
          if (onCommit === undefined || byPointer) return;
          const input = event.currentTarget;
          requestAnimationFrame(() => { if (document.activeElement === input) input.select(); });
        }}
        onPointerDown={event => {
          pointerFocus.current = event.button === 0 && document.activeElement !== event.currentTarget;
        }}
        onPointerCancel={() => { pointerFocus.current = false; }}
        onChange={event => {
          if (draft === undefined && baseValue.current === undefined) baseValue.current = value;
          pendingCommit.current = undefined;
          setDraft(event.target.value);
          const parsed = format.parse(event.target.value);
          onPreview?.(parsed !== undefined && Number.isFinite(parsed) && (!whole || Number.isSafeInteger(parsed)) ? clamp(parsed) : undefined);
        }}
        onBlur={() => {
          pointerFocus.current = false;
          setFocused(false);
          commit(draft === undefined ? undefined : format.parse(draft));
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || onCommit === undefined) return;
          if (event.key === "ArrowUp" || event.key === "ArrowDown") {
            event.preventDefault();
            nudge(event.key === "ArrowUp" ? 1 : -1);
          } else if (event.key === "Escape" || event.key === "Enter") {
            event.preventDefault();
            if (event.key === "Escape") {
              pendingCommit.current = undefined;
              baseValue.current = undefined;
              setDraft(undefined);
              onPreview?.(undefined);
            } else commit(draft === undefined ? undefined : format.parse(draft));
          }
        }}/>
      {displayUnit && <span className="nle-field-unit" id={unitId} title={displayUnit}>{displayUnit}</span>}
    </span>
    {onCommit ? <span className="nle-stepper">
      <button type="button" tabIndex={-1} aria-label={`${label} +`} disabled={disabled || base >= max}
        onMouseDown={event => event.preventDefault()} onClick={() => nudge(1)}><ChevronUp size={10}/></button>
      <button type="button" tabIndex={-1} aria-label={`${label} -`} disabled={disabled || base <= min}
        onMouseDown={event => event.preventDefault()} onClick={() => nudge(-1)}><ChevronDown size={10}/></button>
    </span> : suffix}
  </span>{conflictBar}</>;
}

export function RangeField({ label, valueLabel = label, value, range, step = 1, whole = false, unit, slider, disabled,
  logarithmic = false, commitEqualInput = false, suffix, onPreview, onCommit }: {
  readonly label: string;
  readonly valueLabel?: string;
  readonly value: number;
  readonly range: { readonly minimum: number; readonly maximum: number } | undefined;
  readonly step?: number;
  readonly whole?: boolean;
  readonly unit?: string | undefined;
  readonly slider?: NleInspectorSlider;
  readonly logarithmic?: boolean;
  readonly disabled: boolean;
  readonly commitEqualInput?: boolean | undefined;
  readonly suffix?: ReactNode;
  readonly onPreview?: (value: number | undefined) => void;
  readonly onCommit?: ((value: number) => void | Promise<void>) | undefined;
}) {
  const [draft, setDraft] = useState<{ readonly base: number; readonly value: number }>();
  const display = draft?.base === value ? draft.value : value;
  const preview = (next: number | undefined) => {
    setDraft(next === undefined ? undefined : { base: value, value: next });
    onPreview?.(next);
  };
  const commit = range === undefined || onCommit === undefined ? undefined : (next: number, source?: "input" | "step") => {
    if (next === value && !(source === "input" && commitEqualInput)) {
      preview(undefined);
      return;
    }
    const pending = { base: value, value: next };
    setDraft(pending);
    const settle = () => setDraft(current => current === pending ? undefined : current);
    void Promise.resolve(onCommit(next)).then(settle, settle);
  };
  return <Row label={label}>
    <div className="nle-range-field">
      {range !== undefined && range.minimum < range.maximum && (!logarithmic || range.minimum > 0) &&
        <SliderField label={label} value={display} min={range.minimum} max={range.maximum}
          step={step} unit={unit} origin={slider?.origin ?? range.minimum} rail={slider?.rail}
          logarithmic={logarithmic} disabled={disabled || commit === undefined} onPreview={preview} onCommit={commit}/>}
      <NumberField label={valueLabel} value={display} whole={whole} step={step} unit={unit} disabled={disabled}
        commitEqualInput={commitEqualInput} suffix={suffix} onPreview={onPreview}
        {...(range === undefined ? {} : { min: range.minimum, max: range.maximum, onCommit: commit })}/>
    </div>
  </Row>;
}

export function SliderField({ label, value, min, max, step, unit, origin, rail, logarithmic = false, disabled, onPreview, onCommit }: {
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly unit: string | undefined;
  readonly origin: number;
  readonly rail: NleInspectorSlider["rail"];
  readonly logarithmic?: boolean;
  readonly disabled: boolean;
  readonly onPreview: (value: number | undefined) => void;
  readonly onCommit: ((value: number) => void) | undefined;
}) {
  const position = (number: number) => logarithmic ? Math.log10(number) : number;
  const low = position(min), high = position(max);
  const sliderStep = logarithmic ? .01 : step;
  const valueAtPosition = (coordinate: number) => coordinate <= low ? min : coordinate >= high ? max
    : logarithmic ? Number((10 ** coordinate).toPrecision(3)) : coordinate;
  const thumb = useRef<HTMLDivElement>(null);
  const cancelDrag = useRef<() => void>(undefined);
  const callbacks = useRef({ onPreview, onCommit });
  callbacks.current = { onPreview, onCommit };
  useLayoutEffect(() => () => cancelDrag.current?.(), [disabled, low, high, sliderStep]);
  const start = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled || event.button !== 0 || !event.isPrimary || cancelDrag.current) return;
    const control = event.currentTarget;
    const { left, width } = control.getBoundingClientRect();
    if (width <= 0) return;
    const startX = event.clientX;
    const handle = thumb.current;
    const onThumb = handle !== null && handle.contains(event.target as Node);
    const handleBounds = onThumb ? handle.getBoundingClientRect() : undefined;
    const grab = handleBounds === undefined ? 0 : startX - (handleBounds.left + handleBounds.width / 2);
    const rtl = getComputedStyle(control).direction === "rtl";
    const valueAt = (x: number) => {
      const offset = (x - left - grab) / width;
      const fraction = Math.min(1, Math.max(0, rtl ? 1 - offset : offset));
      if (fraction === 1) return max;
      const count = Math.round((high - low) * fraction / sliderStep);
      return valueAtPosition(Number.isFinite(count) ? stepDecimal(low, sliderStep, count) : low + (high - low) * fraction);
    };
    event.preventDefault();
    event.stopPropagation();
    blurPointerEditFocus(control);
    if (origin > min && origin < max && event.detail >= 2 && callbacks.current.onCommit !== undefined) {
      callbacks.current.onPreview(undefined);
      callbacks.current.onCommit(origin);
      return;
    }
    cancelDrag.current = trackPointerGesture(control, event.pointerId, {
      move: next => callbacks.current.onPreview(valueAt(next.clientX)),
      release: next => {
        cancelDrag.current = undefined;
        if (onThumb && next.clientX === startX) callbacks.current.onPreview(undefined);
        else callbacks.current.onCommit?.(valueAt(next.clientX));
      },
      cancel: () => {
        cancelDrag.current = undefined;
        callbacks.current.onPreview(undefined);
      },
    });
    if (!onThumb) onPreview(valueAt(startX));
  };
  const current = position(Math.max(min, Math.min(max, value)));
  const zero = position(origin);
  const startPercent = 100 * (Math.min(current, zero) - low) / (high - low);
  const fillPercent = 100 * Math.abs(current - zero) / (high - low);
  const originPercent = 100 * (zero - low) / (high - low);
  const sampleRail = typeof rail === "object" && "channel" in rail ? rail : undefined;
  const gradientRail = typeof rail === "object" && "gradient" in rail ? rail.gradient : undefined;
  const railStyle = sampleRail !== undefined
    ? { "--nle-slider-swatch": sampleRail.color } as CSSProperties
    : gradientRail !== undefined
      ? { "--nle-slider-gradient": `linear-gradient(90deg, ${gradientRail.join(", ")})` } as CSSProperties
      : undefined;
  return <Slider.Root className="nle-slider" min={low} max={high} step={sliderStep}
    data-rail={sampleRail !== undefined ? `sample-${sampleRail.channel}` : gradientRail !== undefined ? "gradient" : rail}
    style={railStyle}
    thumbAlignment="center" value={current} disabled={disabled}
    onValueChange={(_, details) => { if (cancelDrag.current) details.cancel(); }}
    onValueCommitted={onCommit === undefined ? undefined : coordinate => onCommit(valueAtPosition(coordinate))}>
    <div className="nle-slider-control" onPointerDownCapture={start}>
      <Slider.Track className="nle-slider-rail">
        <span className="nle-slider-fill" aria-hidden="true" style={{ insetInlineStart: `${startPercent}%`, inlineSize: `${fillPercent}%` }}/>
        {origin > min && origin < max && <span className="nle-slider-origin" aria-hidden="true" style={{ insetInlineStart: `${originPercent}%` }}/>}
      </Slider.Track>
      <Slider.Thumb ref={thumb} className="nle-slider-thumb" aria-label={label}
        getAriaValueText={(_, coordinate) => formatWithUnit(inspectorNumberFormat().display(
          coordinate === current ? value : valueAtPosition(coordinate)), unit)}>
        <span className="nle-slider-thumb-mark" aria-hidden="true"/>
      </Slider.Thumb>
    </div>
  </Slider.Root>;
}

export function Toggle({ checked, disabled, label, onChange }: { readonly checked: boolean; readonly disabled?: boolean; readonly label: string; readonly onChange: (value: boolean) => void }) {
  return <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} className={`nle-toggle${checked ? " on" : ""}`} onClick={() => onChange(!checked)}><span/></button>;
}

export function Check({ checked, disabled, label, onChange }: { readonly checked: boolean; readonly disabled?: boolean; readonly label: string; readonly onChange: (value: boolean) => void }) {
  return <button type="button" role="checkbox" aria-checked={checked} aria-label={label} title={label}
    disabled={disabled} className="nle-check" onClick={() => onChange(!checked)}>
    <span aria-hidden="true"><CheckIcon size={10} strokeWidth={3}/></span>
  </button>;
}
