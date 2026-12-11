import { Menu } from "@base-ui/react/menu";
import { ArrowLeftToLine, PanelLeftClose, PanelRightClose, Scissors, Trash2, type LucideIcon } from "lucide-react";
import { useMemo } from "react";
import { useNleT } from "./i18n.js";

export type ClipMenuAction = {
  readonly label: string;
  readonly Icon: LucideIcon;
  readonly run: () => void;
  readonly disabled?: boolean;
  readonly hint?: string | undefined;
};

export type VirtualMenuAnchor = {
  readonly clientX: number;
  readonly clientY: number;
};

function ClipActionItems({ readActions }: {
  readonly readActions: () => readonly ClipMenuAction[];
}) {
  const actions = readActions();
  return <>
    {actions.length > 0 && <Menu.Separator className="dropdown-separator"/>}
    {actions.map(({ label, Icon, run, disabled, hint }) => <Menu.Item key={label} className="dropdown-item"
      disabled={disabled} title={hint} aria-description={hint} onClick={run}><Icon size={16}/>{label}</Menu.Item>)}
  </>;
}

/** Virtual-anchor clip context menu positioned at arbitrary `(clientX, clientY)` viewport coordinates. */
export function ClipMenu({ anchor, onClose, canSplit, canTrimStart, canTrimEnd, canRippleRemove, onSplit, onTrimStart, onTrimEnd, onRemove, onRippleRemove, readActions }: {
  readonly anchor: VirtualMenuAnchor | undefined;
  readonly onClose: () => void;
  readonly canSplit: boolean;
  readonly canTrimStart: boolean;
  readonly canTrimEnd: boolean;
  readonly onSplit: () => void;
  readonly onTrimStart: () => void;
  readonly onTrimEnd: () => void;
  readonly canRippleRemove: boolean;
  readonly onRippleRemove: () => void;
  readonly onRemove: () => void;
  readonly readActions: () => readonly ClipMenuAction[];
}) {
  const t = useNleT();
  const open = anchor !== undefined;
  const virtualAnchor = useMemo(() => anchor === undefined ? undefined : ({
    getBoundingClientRect: () => DOMRect.fromRect({ x: anchor.clientX, y: anchor.clientY, width: 0, height: 0 }),
  }), [anchor]);
  return <Menu.Root open={open} onOpenChange={next => { if (!next) onClose(); }}>
    {open && virtualAnchor !== undefined && <Menu.Portal>
      <Menu.Positioner className="dropdown-positioner" anchor={virtualAnchor} side="bottom" align="start" sideOffset={4} collisionPadding={12}>
        <Menu.Popup className="dropdown-content dropdown-menu" data-dropdown-content="" onPointerDown={event => event.stopPropagation()}>
          <Menu.Item className="dropdown-item" disabled={!canSplit} onClick={onSplit}><Scissors size={16}/>{t("clipMenu.split")}</Menu.Item>
          <Menu.Item className="dropdown-item" disabled={!canTrimStart} onClick={onTrimStart}><PanelLeftClose size={16}/>{t("clipMenu.trimStart")}</Menu.Item>
          <Menu.Item className="dropdown-item" disabled={!canTrimEnd} onClick={onTrimEnd}><PanelRightClose size={16}/>{t("clipMenu.trimEnd")}</Menu.Item>
          <ClipActionItems readActions={readActions}/>
          <Menu.Separator className="dropdown-separator"/>
          <Menu.Item className="dropdown-item" disabled={!canRippleRemove} onClick={onRippleRemove}><ArrowLeftToLine size={16}/>{t("clipMenu.rippleRemove")}</Menu.Item>
          <Menu.Item className="dropdown-item" onClick={onRemove}><Trash2 size={16}/>{t("clipMenu.removeSelected")}</Menu.Item>
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>}
  </Menu.Root>;
}
