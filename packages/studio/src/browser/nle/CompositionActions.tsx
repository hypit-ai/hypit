import { Menu } from "@base-ui/react/menu";
import { ChevronDown, Copy, House, Layers, Plus, Trash2 } from "lucide-react";
import type { NleComposition } from "@hypit/nle";
import { EditorDialog } from "./EditorDialog.js";
import { useNleT } from "./i18n.js";

export function NewCompositionButton({ canvas, disabled, onCreate }: {
  readonly canvas: NleComposition["canvas"];
  readonly disabled: boolean;
  readonly onCreate: (name: string, canvas: NleComposition["canvas"]) => void;
}) {
  const t = useNleT();
  const title = t("comp.new");
  return <EditorDialog title={title} initialName={t("comp.newInitial")} canvas={canvas}
    trigger={<button className="icon-button nle-timeline-tab-add" aria-label={title} title={title} disabled={disabled}><Plus size={16}/></button>}
    onSubmit={(name, size) => { if (size) onCreate(name, size); }}/>;
}

export function CompositionActions({ composition, disabled, root, referenced, canInsert,
  onInsert, onCopy, onRoot, onRemove }: {
  readonly composition: Pick<NleComposition, "name">;
  readonly disabled: boolean;
  readonly root: boolean;
  readonly referenced: boolean;
  readonly canInsert: boolean;
  readonly onInsert: () => void;
  readonly onCopy: () => void;
  readonly onRoot: () => void;
  readonly onRemove: () => void;
}) {
  const t = useNleT();
  const menuLabel = t("comp.menu", { name: composition.name });
  return <Menu.Root modal={false}>
      <Menu.Trigger className="icon-button nle-timeline-tab-menu" disabled={disabled}
        aria-label={menuLabel} title={menuLabel}><ChevronDown size={14}/></Menu.Trigger>
      <Menu.Portal><Menu.Positioner className="dropdown-positioner" side="bottom" sideOffset={6} align="end">
        <Menu.Popup className="dropdown-content dropdown-menu">
          <Menu.Item className="dropdown-item" disabled={!canInsert} onClick={onInsert}><Layers size={16}/>{t("comp.insertIntoCurrent")}</Menu.Item>
          <Menu.Item className="dropdown-item" onClick={onCopy}><Copy size={16}/>{t("comp.duplicate")}</Menu.Item>
          <Menu.Item className="dropdown-item" disabled={root} onClick={onRoot}><House size={16}/>{t("comp.setRoot")}</Menu.Item>
          <Menu.Separator className="dropdown-separator"/>
          <Menu.Item className="dropdown-item" disabled={root || referenced} onClick={onRemove}><Trash2 size={16}/>{t("common.delete")}</Menu.Item>
        </Menu.Popup>
      </Menu.Positioner></Menu.Portal>
  </Menu.Root>;
}
