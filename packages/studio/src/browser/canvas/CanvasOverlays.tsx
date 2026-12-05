import { popupMotion } from './motion.js';
import { Fragment, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { motion } from 'motion/react';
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

/** The add-node menu opens with its corner at the point it was asked for, kept 8px inside the window. */
export function AddNodeMenu({ x, y, title, items, empty, onClose }: { x: number; y: number; title: string; items: AddNodeItem[]; empty: string; onClose(): void }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const place = () => {
      element.style.left = `${Math.max(8, Math.min(x, document.documentElement.clientWidth - element.offsetWidth - 8))}px`;
      element.style.top = `${Math.max(8, Math.min(y, window.innerHeight - element.offsetHeight - 8))}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(element);
    window.addEventListener('resize', place);
    return () => { observer.disconnect(); window.removeEventListener('resize', place); };
  }, [x, y]);
  useEffect(() => {
    const close = (event: PointerEvent) => { if (!ref.current?.contains(event.target as Node)) onClose(); };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); onClose(); return; }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const rows = Array.from(ref.current?.querySelectorAll<HTMLElement>('[role=menuitem]:not([aria-disabled=true])') ?? []);
      if (!rows.length) return;
      event.preventDefault(); event.stopPropagation();
      const index = rows.indexOf(document.activeElement as HTMLElement);
      const next = index < 0 ? event.key === 'ArrowDown' ? 0 : rows.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
      rows[next]?.focus();
    };
    window.addEventListener('pointerdown', close, true);
    window.addEventListener('keydown', key, true);
    return () => { window.removeEventListener('pointerdown', close, true); window.removeEventListener('keydown', key, true); };
  }, [onClose]);
  return createPortal(<motion.div ref={ref} role="menu" aria-label={title} className="graph-add-menu" style={{ left: x, top: y }}
    {...popupMotion(null)}>
    <div className="graph-add-menu-title">{title}</div>
    <div className="graph-add-menu-items">
      {items.map(item => <Fragment key={item.key}>{item.separatorBefore && <div role="separator" className="graph-add-menu-separator"/>}<div role="menuitem" tabIndex={item.disabled ? -1 : 0} aria-disabled={item.disabled || undefined} title={item.detail ?? item.label}
        className={`graph-add-menu-item${item.danger ? " danger" : ""}`} onClick={() => { if (!item.disabled) item.run(); }}
        onKeyDown={event => { if ((event.key === 'Enter' || event.key === ' ') && !item.disabled) { event.preventDefault(); item.run(); } }}>
        <item.icon size={15}/><span>{item.label}</span>
        {item.shortcut && <kbd className="graph-add-menu-shortcut">{item.shortcut}</kbd>}
      </div></Fragment>)}
      {!items.length && <div role="menuitem" aria-disabled="true" className="graph-add-menu-item"><span>{empty}</span></div>}
    </div>
  </motion.div>, document.body);
}
