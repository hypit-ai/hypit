import { Menu } from "@base-ui/react/menu";
import { ArrowLeftToLine, ArrowRightToLine, ChevronDown, MousePointer2, Slice } from "lucide-react";
import { useNleT } from "./i18n.js";

const tools = [
  { id: "select", labelKey: "tool.select", shortcut: "A", icon: MousePointer2 },
  { id: "cut", labelKey: "tool.cut", shortcut: "B", icon: Slice },
  { id: "left", labelKey: "tool.selectLeft", shortcut: "[", icon: ArrowLeftToLine },
  { id: "right", labelKey: "tool.selectRight", shortcut: "]", icon: ArrowRightToLine },
] as const;
export type TimelineTool = typeof tools[number]["id"];

export function ToolSelector({ value, onChange }: { readonly value: TimelineTool; readonly onChange: (value: TimelineTool) => void }) {
  const t = useNleT();
  const selected = tools.find(tool => tool.id === value)!;
  const Icon = selected.icon;
  const selectedLabel = `${t(selected.labelKey)} (${selected.shortcut})`;
  return <Menu.Root modal={false}><Menu.Trigger className="nle-tool-trigger" aria-label={selectedLabel} title={selectedLabel}><Icon size={16}/><ChevronDown size={12}/></Menu.Trigger>
    <Menu.Portal><Menu.Positioner className="dropdown-positioner" side="bottom" sideOffset={6} align="start" collisionPadding={12}><Menu.Popup className="dropdown-content dropdown-menu nle-tool-menu" data-dropdown-content="">
      {tools.map(tool => <Menu.Item key={tool.id} className="dropdown-item" onClick={() => onChange(tool.id)} aria-current={value === tool.id ? "true" : undefined}><tool.icon size={16}/><span>{t(tool.labelKey)}</span><kbd>{tool.shortcut}</kbd></Menu.Item>)}
    </Menu.Popup></Menu.Positioner></Menu.Portal>
  </Menu.Root>;
}
