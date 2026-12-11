import { useIsPresent } from "motion/react";
import { ContextMenu } from "@base-ui/react/context-menu";
import { ArrowLeftToLine, PanelLeftClose, PanelRightClose, Scissors, Trash2, type LucideIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useNleT } from "./i18n.js";

export type ClipMenuAction = {
  readonly label: string;
  readonly Icon: LucideIcon;
  readonly run: () => void;
  readonly disabled?: boolean;
  readonly hint?: string | undefined;
};

function ClipActionItems({ readActions }: {
  readonly readActions: () => readonly ClipMenuAction[];
}) {
  const actions = readActions();
  return <>
    {actions.length > 0 && <ContextMenu.Separator className="dropdown-separator"/>}
    {actions.map(({ label, Icon, run, disabled, hint }) => <ContextMenu.Item key={label} className="dropdown-item"
      disabled={disabled} title={hint} aria-description={hint} onClick={run}><Icon size={16}/>{label}</ContextMenu.Item>)}
  </>;
}

export function ClipMenu({ children, disabled, canSplit, canTrimStart, canTrimEnd, canRippleRemove, onSelect, onSplit, onTrimStart, onTrimEnd, onRemove, onRippleRemove, readActions }: {
  readonly children: ReactNode;
  readonly disabled: boolean;
  readonly canSplit: boolean;
  readonly canTrimStart: boolean;
  readonly canTrimEnd: boolean;
  readonly onSelect: () => void;
  readonly onSplit: () => void;
  readonly onTrimStart: () => void;
  readonly onTrimEnd: () => void;
  readonly canRippleRemove: boolean;
  readonly onRippleRemove: () => void;
  readonly onRemove: () => void;
  readonly readActions: () => readonly ClipMenuAction[];
}) {
  const t = useNleT();
  const present = useIsPresent();
  const [open, setOpen] = useState(false);
  return <ContextMenu.Root disabled={disabled || !present} onOpenChange={setOpen}>
    <ContextMenu.Trigger style={{ display: "contents", pointerEvents: present ? undefined : "none" }} onContextMenu={event => { event.stopPropagation(); onSelect(); }}>{children}</ContextMenu.Trigger>
    {open && <ContextMenu.Portal><ContextMenu.Positioner className="dropdown-positioner" sideOffset={4} collisionPadding={12}>
      <ContextMenu.Popup className="dropdown-content dropdown-menu" data-dropdown-content="" onPointerDown={event => event.stopPropagation()}>
        <ContextMenu.Item className="dropdown-item" disabled={!canSplit} onClick={onSplit}><Scissors size={16}/>{t("clipMenu.split")}</ContextMenu.Item>
        <ContextMenu.Item className="dropdown-item" disabled={!canTrimStart} onClick={onTrimStart}><PanelLeftClose size={16}/>{t("clipMenu.trimStart")}</ContextMenu.Item>
        <ContextMenu.Item className="dropdown-item" disabled={!canTrimEnd} onClick={onTrimEnd}><PanelRightClose size={16}/>{t("clipMenu.trimEnd")}</ContextMenu.Item>
        <ClipActionItems readActions={readActions}/>
        <ContextMenu.Separator className="dropdown-separator"/>
        <ContextMenu.Item className="dropdown-item" disabled={!canRippleRemove} onClick={onRippleRemove}><ArrowLeftToLine size={16}/>{t("clipMenu.rippleRemove")}</ContextMenu.Item>
        <ContextMenu.Item className="dropdown-item" onClick={onRemove}><Trash2 size={16}/>{t("clipMenu.removeSelected")}</ContextMenu.Item>
      </ContextMenu.Popup>
    </ContextMenu.Positioner></ContextMenu.Portal>}
  </ContextMenu.Root>;
}
