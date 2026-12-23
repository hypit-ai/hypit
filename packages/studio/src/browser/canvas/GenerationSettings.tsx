import { Dices } from "lucide-react";
import type { ReactNode } from "react";
import { canvasPlural, canvasT, useCanvasT } from "./i18n.js";
import type { SettingControlKind } from "./modelLayout.js";
import { fieldLabel } from "./presentation.js";
import { DraftField, IconButton, Picker } from "./ui.js";
import type { CanvasModelField as Field } from "@hypit/canvas/board";

export type SettingControlProps = {
  readonly field: Field;
  readonly control: SettingControlKind;
  readonly showLabel?: boolean;
  readonly menuSide?: "top" | "bottom";
  readonly value: string;
  readonly displayOverride?: string;
  readonly boolValue?: boolean;
  readonly modified?: boolean;
  readonly randomizable?: boolean;
  readonly locked?: boolean;
  readonly lockedHint?: string;
  readonly disabled?: boolean;
  readonly revision: string;
  readonly onChange: (value: string) => void;
  readonly onSave: (value: string, revision: string) => Promise<void>;
};

const upperFormatValues = new Set(["png", "jpg", "jpeg", "webp", "mp4", "mov", "webm", "wav", "mp3", "opus", "flac", "pcm", "aac", "ogg"]);

export function optionLabel(
  setting: { readonly labels?: Readonly<Record<string, string>>; readonly unit?: string },
  value: string,
) {
  const label = setting.labels?.[value];
  if (label !== undefined) return label;
  if (upperFormatValues.has(value.toLowerCase())) return value.toUpperCase();
  if (setting.unit === "images") {
    const count = Number(value);
    return Number.isFinite(count)
      ? canvasPlural(count, { one: canvasT("setting.unit.images.one"), other: canvasT("setting.unit.images.other") })
      : canvasT("setting.unit.images.other", { count: value });
  }
  if (setting.unit === "seconds") return canvasT("setting.unit.secondsValue", { value });
  return setting.unit ? `${value} ${setting.unit}` : value;
}

export function SwitchControl({ checked, disabled, label, compact = false, onChange }: {
  checked: boolean; disabled: boolean; label: string; compact?: boolean; onChange: (next: boolean) => void;
}) {
  return <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled}
    className={`canvas-switch${checked ? " is-checked" : ""}${compact ? " is-sm" : ""}`}
    onClick={() => onChange(!checked)}>
    <span className="canvas-switch-thumb" aria-hidden="true"/>
  </button>;
}

function selectOptions(field: Field): readonly { readonly value: string; readonly label: string }[] | undefined {
  if (field.kind === "boolean") {
    return [
      { value: "true", label: canvasT("setting.on") },
      { value: "false", label: canvasT("setting.off") },
    ];
  }
  const fmt = (raw: string) => optionLabel({
    ...(field.choiceLabels ? { labels: field.choiceLabels } : {}),
    ...(field.unit ? { unit: field.unit } : {}),
  }, raw);
  if (field.kind === "choice" && field.choices) {
    return field.choices.map(value => ({ value, label: fmt(value) }));
  }
  if (field.kind === "number") {
    if (field.numberChoices) {
      return field.numberChoices.map(num => ({ value: String(num), label: fmt(String(num)) }));
    }
    if (field.range !== undefined && (field.step === undefined || Number.isInteger(field.step))) {
      const [min, max] = field.range;
      const step = field.step ?? 1;
      const out: { value: string; label: string }[] = [];
      for (let current = min; current <= max; current += step) {
        out.push({ value: String(current), label: fmt(String(current)) });
      }
      return out;
    }
  }
  return undefined;
}

/**
 * One unified 30px parameter control shared by both the primary footer bar and the collapsible extra row.
 * Discrete choices, booleans, and bounded integers all render as quiet dropdowns;
 * free numbers (like `seed`) and free text render as compact inline 30px inputs on the same row.
 */
export function SettingControl({
  field, control, showLabel = false, menuSide = "bottom", value, displayOverride, boolValue, modified = false, randomizable, locked = false, lockedHint, disabled, revision, onChange, onSave,
}: SettingControlProps) {
  const t = useCanvasT();
  const label = field.label ?? fieldLabel(field.name);
  const isDisabled = Boolean(disabled || field.disabled || locked);
  const clearable = !locked && field.kind !== "boolean" && field.default === undefined && !field.required;

  if (control === "select") {
    const options = selectOptions(field);
    if (options) {
      const list = clearable ? [{ value: "", label: t("setting.default") }, ...options] : [...options];
      const rawVal = field.kind === "boolean" ? (boolValue ? "true" : "false") : value;
      const inList = list.some(option => option.value === rawVal);
      const fallbackVal = field.default !== undefined && list.some(option => option.value === String(field.default))
        ? String(field.default)
        : (list[0]?.value ?? rawVal);
      const currentVal = inList ? rawVal : fallbackVal;
      const singleOption = list.length <= 1;
      const isLocked = locked || singleOption;
      const matched = list.find(option => option.value === currentVal)?.label;
      const valueText = displayOverride ?? matched ?? (currentVal !== "" ? currentVal : t("setting.default"));
      const displayValue = showLabel
        ? valueText
        : (currentVal === "" && displayOverride === undefined ? label : (valueText !== "" ? valueText : label));
      const ariaLabel = `${label} / ${valueText}`;
      const tooltip = lockedHint ?? (isLocked ? t("setting.lockedInMode", { label, value: valueText }) : undefined);
      return <Picker
        className={`setting-select-quiet${showLabel ? " has-prefix" : ""}${modified && !isLocked ? " is-modified" : ""}${isLocked ? " is-locked" : ""}`}
        label={ariaLabel} {...(tooltip === undefined ? {} : { title: tooltip })} value={currentVal} {...(showLabel ? { prefix: label } : {})} displayValue={displayValue} options={list} disabled={isDisabled || singleOption} side={menuSide}
        onChange={next => { if (next !== currentVal) onChange(next); }}/>;
    }
  }

  if (control === "number") {
    const randomize = () => {
      const [min, max] = field.range ?? [0, 2_147_483_647];
      const low = Math.max(0, min);
      const randomSeed = Math.floor(low + Math.random() * Math.max(1, max - low));
      onChange(String(randomSeed));
    };
    const placeholder = field.placeholder
      ?? (field.range !== undefined ? `${field.range[0]}–${field.range[1]}` : label);
    const inlineUnit = field.unit === "seconds"
      ? t("setting.unit.secondsShort")
      : field.unit === "images"
        ? undefined
        : field.unit !== undefined && field.unit.length <= 2
          ? field.unit
          : undefined;
    return <div className={`setting-inline-input${randomizable ? " is-randomizable" : ""}${modified ? " is-modified" : ""}`}>
      {showLabel && <span className="setting-inline-label">{label}</span>}
      <DraftField label={label} value={value} revision={revision} numeric disabled={isDisabled}
        placeholder={placeholder} onSave={onSave}/>
      {inlineUnit && <span className="setting-inline-unit" aria-hidden="true">{inlineUnit}</span>}
      {randomizable && <IconButton label={t("setting.randomize")} disabled={isDisabled} onClick={randomize}>
        <Dices size={13}/>
      </IconButton>}
    </div>;
  }

  if (control === "color") {
    return <div className={`setting-inline-input${modified ? " is-modified" : ""}`}>
      {showLabel && <span className="setting-inline-label">{label}</span>}
      <input type="color" className="setting-color-swatch" disabled={isDisabled} aria-label={label}
        value={/^#[0-9a-f]{6}$/iu.test(value) ? value : "#000000"}
        onChange={event => onChange(event.currentTarget.value)}/>
      <DraftField label={label} value={value} revision={revision} disabled={isDisabled}
        placeholder={field.placeholder ?? "#000000"} onSave={onSave}/>
    </div>;
  }

  return <div className={`setting-inline-input is-text${modified ? " is-modified" : ""}`}>
    {showLabel && <span className="setting-inline-label">{label}</span>}
    <DraftField label={label} value={value} revision={revision} disabled={isDisabled}
      placeholder={field.placeholder ?? label} onSave={onSave}/>
  </div>;
}

export function GenerationSettings({ items, showLabel = false, menuSide = "bottom", disabled, revision, onChange, onSave }: {
  items: readonly (
    | { readonly field: Field; readonly binding: ReactNode }
    | Omit<SettingControlProps, "showLabel" | "menuSide" | "disabled" | "revision" | "onChange" | "onSave">
  )[];
  showLabel?: boolean;
  menuSide?: "top" | "bottom";
  disabled: boolean;
  revision: string;
  onChange(field: string, value: string): void;
  onSave(field: string, value: string, revision: string): Promise<void>;
}) {
  return <div className={`generation-parameters${showLabel ? " is-extra" : ""}`}>
    {items.map(item => "binding" in item
      ? <div key={item.field.name}>{item.binding}</div>
      : <SettingControl key={item.field.name} {...item} showLabel={showLabel} menuSide={menuSide} disabled={disabled} revision={revision}
          onChange={next => onChange(item.field.name, next)}
          onSave={(next, at) => onSave(item.field.name, next, at)}/>)}
  </div>;
}
