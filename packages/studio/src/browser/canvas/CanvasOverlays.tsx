import { Fragment, memo, useEffect, useId, useLayoutEffect, useRef, useSyncExternalStore, type RefObject } from 'react';
import { Menu } from '@base-ui/react/menu';
import { useStore, useStoreApi } from '@xyflow/react';
import type { LucideIcon } from 'lucide-react';
import {
  ACTIVE_COUNTER_SCALE_SELECTOR,
  CANVAS_COUNTER_SCALE_SETTLE_MS,
  CANVAS_DOT_GRID_OVERSCAN_PX,
  createSnapGuidesStore,
  dotGridPanOffset,
  dotGridStep,
  type SnapGuidesStore,
} from './perf.js';

export { createSnapGuidesStore, dotGridStep, type SnapGuidesStore };

const transformOf = (state: { transform: [number, number, number] }) => state.transform;

/**
 * Single owner of `--canvas-counter-scale` (1/zoom).
 * Mutating an inherited custom property on the root canvas container invalidates style across
 * thousands of descendants on every zoom frame. During active zoom gestures, stamp only the
 * few visibly active elements (selected/hovered/receiving cards and active edges), then commit
 * once to the root container after zoom settles so idle connector hitboxes stay exact at rest.
 */
export const CanvasZoom = memo(function CanvasZoom({ target }: { target: RefObject<HTMLElement | null> }) {
  const store = useStoreApi();
  useEffect(() => {
    const el = target.current;
    if (!el) return;
    let liveZoom = -1;
    let settledZoom = -1;
    let liveScale = '1';
    let settleTimer: number | undefined;
    const overridden = new Set<HTMLElement | SVGElement>();

    const clearOverrides = () => {
      for (const node of overridden) node.style.removeProperty('--canvas-counter-scale');
      overridden.clear();
    };

    const stampElement = (node: HTMLElement | SVGElement) => {
      node.style.setProperty('--canvas-counter-scale', liveScale);
      overridden.add(node);
    };

    const commitRoot = (zoom: number) => {
      if (settleTimer !== undefined) {
        window.clearTimeout(settleTimer);
        settleTimer = undefined;
      }
      liveZoom = zoom;
      settledZoom = zoom;
      liveScale = String(1 / zoom);
      el.style.setProperty('--canvas-counter-scale', liveScale);
      clearOverrides();
    };

    const apply = (zoom: number) => {
      if (zoom === liveZoom) return;
      if (settledZoom < 0) {
        commitRoot(zoom);
        return;
      }
      liveZoom = zoom;
      liveScale = String(1 / zoom);
      const active = el.querySelectorAll<HTMLElement | SVGElement>(ACTIVE_COUNTER_SCALE_SELECTOR);
      for (let i = 0; i < active.length; i += 1) stampElement(active[i]!);
      if (settleTimer !== undefined) window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        settleTimer = undefined;
        commitRoot(liveZoom);
      }, CANVAS_COUNTER_SCALE_SETTLE_MS);
    };

    const syncHoveredCard = (event: PointerEvent) => {
      if (liveZoom === settledZoom) return;
      const card = (event.target as Element | null)?.closest('.react-flow__node')?.querySelector<HTMLElement>('.graph-object');
      if (card) stampElement(card);
    };

    apply(store.getState().transform[2]);
    const unsubscribe = store.subscribe(state => apply(state.transform[2]));
    el.addEventListener('pointerover', syncHoveredCard, { passive: true });
    el.addEventListener('pointerdown', syncHoveredCard, { capture: true, passive: true });
    return () => {
      unsubscribe();
      el.removeEventListener('pointerover', syncHoveredCard);
      el.removeEventListener('pointerdown', syncHoveredCard, { capture: true });
      if (settleTimer !== undefined) window.clearTimeout(settleTimer);
      clearOverrides();
    };
  }, [store, target]);
  return null;
});

/**
 * Single-pattern 4-dot dyadic LOD background updated imperatively from ReactFlow's store.
 * The SVG is oversized by one tile period (`CANVAS_DOT_GRID_OVERSCAN_PX`) and shifted with GPU
 * `translate3d` during pan so panning incurs zero SVG `<pattern>` repaints while staying 100%
 * subpixel-identical at every pan and zoom level.
 */
export const CanvasDots = memo(function CanvasDots() {
  const store = useStoreApi();
  const patternId = `canvas-dots-${useId().replace(/[^a-zA-Z0-9_-]/gu, '')}`;
  const svgRef = useRef<SVGSVGElement>(null);
  const patternRef = useRef<SVGPatternElement>(null);
  const majorDotRef = useRef<SVGCircleElement>(null);
  const minorXRef = useRef<SVGCircleElement>(null);
  const minorYRef = useRef<SVGCircleElement>(null);
  const minorXYRef = useRef<SVGCircleElement>(null);

  useLayoutEffect(() => {
    let lastPanX = NaN, lastPanY = NaN, lastZoom = NaN;
    let lastMajorScreen = 0;
    const apply = (transform: readonly [number, number, number]) => {
      const [panX, panY, zoom] = transform;
      if (panX === lastPanX && panY === lastPanY && zoom === lastZoom) return;
      const zoomChanged = zoom !== lastZoom;
      lastPanX = panX;
      lastPanY = panY;
      lastZoom = zoom;
      const svg = svgRef.current;
      const pattern = patternRef.current;
      if (!svg || !pattern) return;
      if (zoomChanged) {
        const { minorScreen, majorScreen, minorOpacity, overallOpacity, radius } = dotGridStep(zoom);
        lastMajorScreen = majorScreen;
        const q = majorScreen / 4;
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
      }
      const { tx, ty } = dotGridPanOffset(panX, panY, lastMajorScreen);
      svg.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;
    };
    apply(store.getState().transform);
    return store.subscribe(state => apply(state.transform));
  }, [store]);

  return (
    <div
      className="react-flow__background"
      aria-hidden="true"
      style={{ position: 'absolute', inset: 0, overflow: 'hidden', pointerEvents: 'none' }}
    >
      <svg
        ref={svgRef}
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          width: `calc(100% + ${CANVAS_DOT_GRID_OVERSCAN_PX}px)`,
          height: `calc(100% + ${CANVAS_DOT_GRID_OVERSCAN_PX}px)`,
          pointerEvents: 'none',
          willChange: 'transform',
        }}
      >
        <defs>
          <pattern ref={patternRef} id={patternId} x="0" y="0" patternUnits="userSpaceOnUse">
            <circle ref={majorDotRef} fill="var(--canvas-dot)"/>
            <circle ref={minorXRef} fill="var(--canvas-dot)"/>
            <circle ref={minorYRef} fill="var(--canvas-dot)"/>
            <circle ref={minorXYRef} fill="var(--canvas-dot)"/>
          </pattern>
        </defs>
        <rect x="0" y="0" width="100%" height="100%" fill={`url(#${patternId})`}/>
      </svg>
    </div>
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
