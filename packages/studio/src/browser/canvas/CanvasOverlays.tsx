import { Fragment, memo, useId, useLayoutEffect, useRef, useSyncExternalStore, type RefObject } from 'react';
import { Menu } from '@base-ui/react/menu';
import { useStore, useStoreApi } from '@xyflow/react';
import type { LucideIcon } from 'lucide-react';
import { createSnapGuidesStore, dotGridStep, type SnapGuidesStore } from './perf.js';

export { createSnapGuidesStore, dotGridStep, type SnapGuidesStore };

const transformOf = (state: { transform: [number, number, number] }) => state.transform;

/** Chrome that keeps its screen size reads `--canvas-counter-scale` (1/zoom). SVG strokes use native `vector-effect: non-scaling-stroke`. */
export const CanvasZoom = memo(function CanvasZoom({ target }: { target: RefObject<HTMLElement | null> }) {
  const store = useStoreApi();
  useLayoutEffect(() => {
    let lastZoom = -1;
    const apply = (zoom: number) => {
      if (zoom === lastZoom) return;
      lastZoom = zoom;
      const el = target.current;
      if (!el) return;
      el.style.setProperty('--canvas-counter-scale', String(1 / zoom));
    };
    apply(store.getState().transform[2]);
    return store.subscribe(state => apply(state.transform[2]));
  }, [store, target]);
  return null;
});

/**
 * Single-pattern 4-dot dyadic LOD background updated imperatively from ReactFlow's store
 * so pan/zoom never triggers React re-renders while staying 100% pixel-identical.
 */
export const CanvasDots = memo(function CanvasDots() {
  const store = useStoreApi();
  const patternId = `canvas-dots-${useId().replace(/[^a-zA-Z0-9_-]/gu, '')}`;
  const patternRef = useRef<SVGPatternElement>(null);
  const majorDotRef = useRef<SVGCircleElement>(null);
  const minorXRef = useRef<SVGCircleElement>(null);
  const minorYRef = useRef<SVGCircleElement>(null);
  const minorXYRef = useRef<SVGCircleElement>(null);

  useLayoutEffect(() => {
    let lastPanX = NaN, lastPanY = NaN, lastZoom = NaN;
    const mod = (value: number, period: number) => ((value % period) + period) % period;
    const apply = (transform: readonly [number, number, number]) => {
      const [panX, panY, zoom] = transform;
      if (panX === lastPanX && panY === lastPanY && zoom === lastZoom) return;
      const zoomChanged = zoom !== lastZoom;
      lastPanX = panX;
      lastPanY = panY;
      lastZoom = zoom;
      const pattern = patternRef.current;
      if (!pattern) return;
      const { minorScreen, majorScreen, minorOpacity, overallOpacity, radius } = dotGridStep(zoom);
      const q = majorScreen / 4;
      pattern.setAttribute('x', String(mod(panX - q, majorScreen)));
      pattern.setAttribute('y', String(mod(panY - q, majorScreen)));
      if (!zoomChanged) return;
      const majorStr = String(majorScreen);
      pattern.setAttribute('width', majorStr);
      pattern.setAttribute('height', majorStr);
      const qStr = String(q);
      const qMinorStr = String(q + minorScreen);
      const rStr = String(radius);
      const majorOpStr = String(overallOpacity);
      const minorOpStr = minorOpacity > 0.005 ? String(minorOpacity * overallOpacity) : '0';
      const c0 = majorDotRef.current;
      if (c0) {
        c0.setAttribute('cx', qStr);
        c0.setAttribute('cy', qStr);
        c0.setAttribute('r', rStr);
        c0.setAttribute('fill-opacity', majorOpStr);
      }
      const c1 = minorXRef.current;
      if (c1) {
        c1.setAttribute('cx', qMinorStr);
        c1.setAttribute('cy', qStr);
        c1.setAttribute('r', rStr);
        c1.setAttribute('fill-opacity', minorOpStr);
      }
      const c2 = minorYRef.current;
      if (c2) {
        c2.setAttribute('cx', qStr);
        c2.setAttribute('cy', qMinorStr);
        c2.setAttribute('r', rStr);
        c2.setAttribute('fill-opacity', minorOpStr);
      }
      const c3 = minorXYRef.current;
      if (c3) {
        c3.setAttribute('cx', qMinorStr);
        c3.setAttribute('cy', qMinorStr);
        c3.setAttribute('r', rStr);
        c3.setAttribute('fill-opacity', minorOpStr);
      }
    };
    apply(store.getState().transform);
    return store.subscribe(state => apply(state.transform));
  }, [store]);

  return (
    <svg
      className="react-flow__background"
      aria-hidden="true"
      style={{ position: 'absolute', width: '100%', height: '100%', top: 0, left: 0, pointerEvents: 'none' }}
    >
      <defs>
        <pattern ref={patternRef} id={patternId} patternUnits="userSpaceOnUse">
          <circle ref={majorDotRef} fill="var(--canvas-dot)"/>
          <circle ref={minorXRef} fill="var(--canvas-dot)"/>
          <circle ref={minorYRef} fill="var(--canvas-dot)"/>
          <circle ref={minorXYRef} fill="var(--canvas-dot)"/>
        </pattern>
      </defs>
      <rect x="0" y="0" width="100%" height="100%" fill={`url(#${patternId})`}/>
    </svg>
  );
});

/** Draw above the cards in screen coordinates; subscribes to viewport transform ONLY while guides are active. */
const SnapGuidesOverlay = memo(function SnapGuidesOverlay({ guides }: { guides: ReturnType<SnapGuidesStore["get"]> }) {
  const [panX, panY, zoom] = useStore(transformOf);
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
});

export const SnapGuides = memo(function SnapGuides({ store }: { store: SnapGuidesStore }) {
  const guides = useSyncExternalStore(store.subscribe, store.get);
  if (!guides.length) return null;
  return <SnapGuidesOverlay guides={guides}/>;
});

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
