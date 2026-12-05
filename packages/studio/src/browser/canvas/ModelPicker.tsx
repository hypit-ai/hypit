import { useRef } from "react";
import { Combobox } from "@base-ui/react/combobox";
import { Check, ChevronDown, Search } from "lucide-react";
import { t } from "./ui.js";

type ModelOption = { value: string; label: string };

export function ModelPicker({ value, options, disabled, onChange }: {
  value: string; options: ModelOption[]; disabled: boolean; onChange: (value: string) => void;
}) {
  const search = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const selected = options.find(item => item.value === value) ?? null;
  return <Combobox.Root items={options} itemToStringLabel={(item: ModelOption) => item.label}
    isItemEqualToValue={(a: ModelOption, b: ModelOption) => a.value === b.value}
    value={selected} onValueChange={item => { if (item && item.value !== value) onChange(item.value); }}
    autoHighlight modal={false} disabled={disabled}>
    <Combobox.Trigger ref={trigger} className="generation-parameter-trigger" aria-label={t("Model", "模型") + " · " + (selected?.label ?? value)}>
      <span>{selected?.label ?? value}</span><ChevronDown size={13} aria-hidden="true"/>
    </Combobox.Trigger>
    <Combobox.Portal><Combobox.Positioner anchor={trigger} className="dropdown-positioner" sideOffset={6} collisionPadding={12}>
      <Combobox.Popup initialFocus={search} className="dropdown-content canvas-model-menu">
        <div className="canvas-search-field canvas-model-search"><Search size={14} aria-hidden="true"/>
          <Combobox.Input ref={search} aria-label={t("Search model name", "搜索模型名")} placeholder={t("Search model name", "搜索模型名")} spellCheck={false}/>
        </div>
        <Combobox.Empty className="canvas-model-empty">{t("No matching models", "没有匹配的模型")}</Combobox.Empty>
        <Combobox.List className="canvas-model-list" aria-label={t("Choose model", "选择模型")}>
          {(item: ModelOption) => <Combobox.Item key={item.value} value={item} className="dropdown-item">
            <span>{item.label}</span>{item.value === value && <Check size={14} aria-hidden="true"/>}
          </Combobox.Item>}
        </Combobox.List>
      </Combobox.Popup>
    </Combobox.Positioner></Combobox.Portal>
  </Combobox.Root>;
}
