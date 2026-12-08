import { Dices } from "lucide-react";
import type { ReactNode } from "react";
import type { SettingControlKind } from "./modelLayout.js";
import { fieldLabel } from "./presentation.js";
import { DraftField, IconButton, Picker, t } from "./ui.js";
import type { Field } from "./wiring.js";

export type SettingControlProps = {
  readonly field: Field;
  readonly control: SettingControlKind;
  readonly showLabel?: boolean;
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

const upperFormatValues = new Set(["png", "jpg", "jpeg", "webp", "wav", "mp3", "opus", "flac", "pcm", "aac", "ogg"]);

export function optionLabel(
  setting: { readonly labels?: Readonly<Record<string, string>>; readonly unit?: string },
  value: string,
) {
  const label = setting.labels?.[value];
  if (label !== undefined) return label;
  if (upperFormatValues.has(value.toLowerCase())) return value.toUpperCase();
  if (setting.unit === "images") return t(value + (value === "1" ? " image" : " images"), value + " 张");
  if (setting.unit === "seconds") return t(value + "s", value + " 秒");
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
      { value: "true", label: t("On", "开") },
      { value: "false", label: t("Off", "关") },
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
  field, control, showLabel = false, value, displayOverride, boolValue, modified = false, randomizable, locked = false, lockedHint, disabled, revision, onChange, onSave,
}: SettingControlProps) {
  const label = field.label ?? fieldLabel(field.name);
  const isDisabled = Boolean(disabled || field.disabled || locked);
  const clearable = !locked && field.kind !== "boolean" && field.default === undefined && !field.required;

  if (control === "select") {
    const options = selectOptions(field);
    if (options) {
      const list = clearable ? [{ value: "", label: t("Default", "默认") }, ...options] : [...options];
      const rawVal = field.kind === "boolean" ? (boolValue ? "true" : "false") : value;
      const inList = list.some(option => option.value === rawVal);
      const fallbackVal = field.default !== undefined && list.some(option => option.value === String(field.default))
        ? String(field.default)
        : (list[0]?.value ?? rawVal);
      const currentVal = inList ? rawVal : fallbackVal;
      const singleOption = list.length <= 1;
      const isLocked = locked || singleOption;
      const matched = list.find(option => option.value === currentVal)?.label;
      const valueText = displayOverride ?? matched ?? (currentVal !== "" ? currentVal : t("Default", "默认"));
      const displayValue = showLabel ? valueText : (valueText !== "" ? valueText : label);
      const ariaLabel = `${label} / ${valueText}`;
      const tooltip = lockedHint ?? (isLocked ? t(`${label}: ${valueText} (fixed in current mode)`, `${label}：当前模式固定为 ${valueText}`) : undefined);
      return <Picker
        className={`setting-select-quiet${showLabel ? " has-prefix" : ""}${modified && !isLocked ? " is-modified" : ""}${isLocked ? " is-locked" : ""}`}
        label={ariaLabel} {...(tooltip === undefined ? {} : { title: tooltip })} value={currentVal} {...(showLabel ? { prefix: label } : {})} displayValue={displayValue} options={list} disabled={isDisabled || singleOption}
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
    return <div className={`setting-inline-input${modified ? " is-modified" : ""}`}>
      {showLabel && <span className="setting-inline-label">{label}</span>}
      <DraftField label={label} value={value} revision={revision} numeric disabled={isDisabled}
        placeholder={field.placeholder ?? label} onSave={onSave}/>
      {field.unit && <span className="setting-inline-unit" aria-hidden="true">
        {field.unit === "seconds" ? t("s", "秒") : field.unit === "images" ? t("img", "张") : field.unit}
      </span>}
      {randomizable && <IconButton label={t("Randomize", "随机生成")} disabled={isDisabled} onClick={randomize}>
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

export function GenerationSettings({ items, showLabel = false, disabled, revision, onChange, onSave }: {
  items: readonly (
    | { readonly field: Field; readonly binding: ReactNode }
    | Omit<SettingControlProps, "showLabel" | "disabled" | "revision" | "onChange" | "onSave">
  )[];
  showLabel?: boolean;
  disabled: boolean;
  revision: string;
  onChange(field: string, value: string): void;
  onSave(field: string, value: string, revision: string): Promise<void>;
}) {
  return <div className={`generation-parameters${showLabel ? " is-extra" : ""}`}>
    {items.map(item => "binding" in item
      ? <div key={item.field.name}>{item.binding}</div>
      : <SettingControl key={item.field.name} {...item} showLabel={showLabel} disabled={disabled} revision={revision}
          onChange={next => onChange(item.field.name, next)}
          onSave={(next, at) => onSave(item.field.name, next, at)}/>)}
  </div>;
}
