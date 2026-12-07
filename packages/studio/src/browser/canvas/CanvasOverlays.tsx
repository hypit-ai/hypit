import { Fragment, useLayoutEffect, useRef, type RefObject } from 'react';
import { Menu } from '@base-ui/react/menu';
import { Background, BackgroundVariant, useStore } from '@xyflow/react';
import type { LucideIcon } from 'lucide-react';
import type { SnapGuide } from './snapping.js';

const zoomOf = (state: { transform: [number, number, number] }) => state.transform[2];
const transformOf = (state: { transform: [number, number, number] }) => state.transform;

/** Chrome that keeps its screen size reads `--canvas-counter-scale` (1/zoom) and `--canvas-stroke-world` (1px on screen). */
export function CanvasZoom({ target }: { target: RefObject<HTMLElement | null> }) {
  const zoom = useStore(zoomOf);
  useLayoutEffect(() => {
    target.current?.style.setProperty('--canvas-counter-scale', String(1 / zoom));
    target.current?.style.setProperty('--canvas-stroke-world', `${1 / zoom}px`);
  }, [target, zoom]);
  return null;
}

/** Dots every 18 canvas units, each one screen pixel across. */
export function CanvasDots() {
  const zoom = useStore(zoomOf);
  return <Background variant={BackgroundVariant.Dots} color="var(--canvas-dot)" gap={18} size={1 / zoom}/>;
}

/** Draw above the cards in screen coordinates; pan/zoom must not resample a hairline texture. */
export function SnapGuides({ guides }: { guides: SnapGuide[] }) {
  const [panX, panY, zoom] = useStore(transformOf);
  if (!guides.length) return null;
  const ratio = window.devicePixelRatio || 1;
  const stroke = Math.max(1, Math.round(ratio)) / ratio;
  // Both sides of the stroke land on physical pixel boundaries, for either orientation.
  const align = (value: number) => Math.round((value - stroke / 2) * ratio) / ratio + stroke / 2;
  const overhang = 24;
  const path = guides.map(guide => {
    const vertical = guide.axis === 'x';
    const coordinate = align(guide.coordinate * zoom + (vertical ? panX : panY));
    const start = guide.start * zoom + (vertical ? panY : panX) - overhang;
    const end = guide.end * zoom + (vertical ? panY : panX) + overhang;
    return vertical ? `M ${coordinate} ${start} V ${end}` : `M ${start} ${coordinate} H ${end}`;
  }).join(' ');
  return <svg className="graph-snap-guides" aria-hidden="true">
    <path d={path} fill="none" stroke="currentColor" strokeWidth={stroke} strokeLinecap="butt" shapeRendering="crispEdges"/>
  </svg>;
}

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
