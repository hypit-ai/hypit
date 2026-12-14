import { Fragment, useLayoutEffect, useRef } from 'react';
import { Menu } from '@base-ui/react/menu';
import type { LucideIcon } from 'lucide-react';

export type AddNodeItem = {
  key: string;
  label: string;
  detail?: string;
  shortcut?: string;
  danger?: boolean;
  icon: LucideIcon;
  disabled?: boolean;
  separatorBefore?: boolean;
  run(): void;
};

type CanvasMenu = {
  x: number;
  y: number;
  title: string;
  items: AddNodeItem[];
  empty?: string;
  onClose(): void;
};

export function AddNodeMenu({ menu }: { menu: CanvasMenu | undefined }) {
  // Keep the outgoing rows available until the popup finishes closing.
  const lastMenu = useRef<CanvasMenu>(undefined);
  useLayoutEffect(() => { if (menu) lastMenu.current = menu; }, [menu]);
  const current = menu ?? lastMenu.current;
  const anchor = current ? { getBoundingClientRect: () => new DOMRect(current.x, current.y, 0, 0) } : undefined;

  return <Menu.Root modal={false} open={menu !== undefined} onOpenChange={open => { if (!open) menu?.onClose(); }}>
    <Menu.Portal><Menu.Positioner className="dropdown-positioner" anchor={anchor} side="bottom" align="start"
      positionMethod="fixed" collisionPadding={8}>
      {current && <Menu.Popup className="dropdown-content dropdown-menu graph-add-menu" aria-label={current.title}>
        {current.items.map(item => <Fragment key={item.key}>
          {item.separatorBefore && <Menu.Separator className="dropdown-separator"/>}
          <Menu.Item className={`dropdown-item${item.danger ? " danger" : ""}`} disabled={item.disabled}
            title={item.detail ?? item.label} closeOnClick={false} onClick={item.run}>
            <item.icon size={15}/><span className="dropdown-item-label">{item.label}</span>
            {item.shortcut && <kbd className="graph-add-menu-shortcut">{item.shortcut}</kbd>}
          </Menu.Item>
        </Fragment>)}
        {!current.items.length && <div className="dropdown-empty">{current.empty}</div>}
      </Menu.Popup>}
    </Menu.Positioner></Menu.Portal>
  </Menu.Root>;
}
