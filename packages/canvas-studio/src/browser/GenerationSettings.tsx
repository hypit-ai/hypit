import { Popover } from "@base-ui/react/popover";
import { Check, ChevronDown } from "lucide-react";
import type { ReactNode } from "react";
import type { CanvasSurfaceBarControl } from "@hypit/canvas";
import { DraftField, Picker, t } from "./ui.js";

export type GenerationSetting = {
  readonly field: string;
  readonly control: CanvasSurfaceBarControl;
  readonly label: string;
  readonly value: string;
  readonly boolValue?: boolean;
  readonly values?: readonly string[];
  readonly labels?: Readonly<Record<string, string>>;
  readonly unit?: string;
  readonly clearable?: boolean;
  readonly disabled?: boolean;
};

export function optionLabel(setting: Pick<GenerationSetting, "labels" | "unit">, value: string) {
  const label = setting.labels?.[value];
  if (label !== undefined) return label;
  if (setting.unit === "images") return t(value + (value === "1" ? " image" : " images"), value + " 张");
  if (setting.unit === "seconds") return t(value + "s", value + " 秒");
  return setting.unit ? `${value} ${setting.unit}` : value;
}

export function GenerationSettings({ settings, disabled, onChange, onSave, revision }: {
  settings: readonly (GenerationSetting | { field: string; binding: ReactNode })[];
  disabled: boolean;
  revision: string;
  onChange(field: string, value: string): void;
  onSave(field: string, value: string, revision: string): Promise<void>;
}) {
  return <div className="generation-parameters">
    {settings.map(setting => {
      if ("binding" in setting) return <div key={setting.field}>{setting.binding}</div>;
      const isDisabled = disabled || Boolean(setting.disabled);

      // Compact bar toggle pill (boolean)
      if (setting.control === "toggle") {
        const active = Boolean(setting.boolValue);
        return <button key={setting.field} type="button" disabled={isDisabled}
          className={`generation-pill-toggle${active ? " is-active" : ""}`}
          aria-pressed={active} aria-label={setting.label}
          onClick={() => onChange(setting.field, active ? "false" : "true")}>
          {active && <Check size={12} aria-hidden="true"/>}
          <span>{setting.label}</span>
        </button>;
      }

      // Compact bar segmented control (2-4 short choices)
      if (setting.control === "segmented" && setting.values && setting.values.length > 0) {
        return <div key={setting.field} className="generation-segmented" role="group" aria-label={setting.label}>
          {setting.values.map(option => {
            const active = setting.value === option;
            return <button key={option} type="button" disabled={isDisabled} aria-pressed={active}
              onClick={() => { if (!active) onChange(setting.field, option); }}>
              {optionLabel(setting, option)}
            </button>;
          })}
        </div>;
      }

      const current = setting.value ? optionLabel(setting, setting.value) : setting.label;
      const ariaLabel = setting.value ? `${setting.label} · ${current}` : setting.label;

      // Compact bar select dropdown
      if (setting.control === "select" && setting.values) {
        const options = setting.values.map(value => ({ value, label: optionLabel(setting, value) }));
        if (setting.clearable) options.unshift({ value: "", label: t("Default", "默认") });
        return <Picker key={setting.field} className="generation-parameter-trigger" label={ariaLabel}
          value={setting.value} displayValue={current} options={options} disabled={isDisabled}
          onChange={next => { if (next !== setting.value) onChange(setting.field, next); }}/>;
      }

      // Compact bar number popover
      return <Popover.Root key={setting.field} modal={false}>
        <Popover.Trigger className="generation-parameter-trigger" aria-label={ariaLabel} disabled={isDisabled}>
          <span>{current}</span><ChevronDown size={13} aria-hidden="true"/>
        </Popover.Trigger>
        <Popover.Portal><Popover.Positioner className="dropdown-positioner" side="top" align="start" sideOffset={6} collisionPadding={12}>
          <Popover.Popup className="dropdown-content generation-number-popup">
            <Popover.Title>{setting.label}</Popover.Title>
            <DraftField value={setting.value} revision={revision} numeric label={setting.label} disabled={isDisabled}
              onSave={(value, at) => onSave(setting.field, value, at)}/>
          </Popover.Popup>
        </Popover.Positioner></Popover.Portal>
      </Popover.Root>;
    })}
  </div>;
}
