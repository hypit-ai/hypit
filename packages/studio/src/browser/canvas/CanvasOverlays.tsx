import { Fragment, useId, useLayoutEffect, useRef, type RefObject } from 'react';
import { Menu } from '@base-ui/react/menu';
import { useStore } from '@xyflow/react';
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

const BASE_DOT_GAP = 22;
const MIN_SCREEN_DOT_GAP = 12;
const DOT_RADIUS_DEFAULT = 0.65;
const DOT_RADIUS_FAR = 0.55;

/**
 * Perceptually calibrated dyadic 2-octave LOD step for the infinite dot grid.
 * Converges visible screen spacing into [12px, 24px) across all zoom levels (8%–800%),
 * holds uniform 100% opacity around default zoom (22px), uses a gamma-compensated smoothstep
 * to fade minor dots before each power-of-two handoff, and gently softens radius & opacity
 * in far bird's-eye views (< 35%).
 */
export function dotGridStep(zoom: number): {
  readonly minorScreen: number;
  readonly majorScreen: number;
  readonly minorOpacity: number;
  readonly overallOpacity: number;
  readonly radius: number;
} {
  const safeZoom = Math.max(1e-4, zoom);
  const logOctave = Math.log2(MIN_SCREEN_DOT_GAP / (BASE_DOT_GAP * safeZoom));
  const octave = Math.ceil(logOctave);
  const minorWorld = BASE_DOT_GAP * (2 ** octave);
  const minorScreen = minorWorld * safeZoom;
  const majorScreen = minorScreen * 2;
  // u in [0, 1): 0 at MIN_SCREEN_DOT_GAP (12px), 1 just before doubling (24px).
  // Reaches full opacity at u >= 0.75 (~20.2px) so 100% zoom (22px) renders a uniform grid.
  const u = octave - logOctave;
  const ramp = Math.max(0, Math.min(1, u / 0.75));
  const smooth = ramp * ramp * (3 - 2 * ramp);
  const minorOpacity = smooth ** 1.3;
  const far = Math.max(0, Math.min(1, (safeZoom - 0.08) / (0.35 - 0.08)));
  const overallOpacity = safeZoom < 0.35 ? 0.55 + 0.45 * far : 1;
  const radius = safeZoom < 0.35 ? DOT_RADIUS_FAR + (DOT_RADIUS_DEFAULT - DOT_RADIUS_FAR) * far : DOT_RADIUS_DEFAULT;
  return { minorScreen, majorScreen, minorOpacity, overallOpacity, radius };
}

/** Single-pattern 4-dot dyadic LOD background: zero dot overlap, C1-smooth octave handoffs. */
export function CanvasDots() {
  const [panX, panY, zoom] = useStore(transformOf);
  const patternId = `canvas-dots-${useId().replace(/[^a-zA-Z0-9_-]/gu, '')}`;
  const { minorScreen, majorScreen, minorOpacity, overallOpacity, radius } = dotGridStep(zoom);
  const q = majorScreen / 4;
  const mod = (value: number, period: number) => ((value % period) + period) % period;
  const patternX = mod(panX - q, majorScreen);
  const patternY = mod(panY - q, majorScreen);

  return (
    <svg
      className="react-flow__background"
      aria-hidden="true"
      style={{ position: 'absolute', width: '100%', height: '100%', top: 0, left: 0, pointerEvents: 'none' }}
    >
      <defs>
        <pattern
          id={patternId}
          x={patternX}
          y={patternY}
          width={majorScreen}
          height={majorScreen}
          patternUnits="userSpaceOnUse"
        >
          <circle cx={q} cy={q} r={radius} fill="var(--canvas-dot)" fillOpacity={overallOpacity}/>
          {minorOpacity > 0.005 && <>
            <circle cx={q + minorScreen} cy={q} r={radius} fill="var(--canvas-dot)" fillOpacity={minorOpacity * overallOpacity}/>
            <circle cx={q} cy={q + minorScreen} r={radius} fill="var(--canvas-dot)" fillOpacity={minorOpacity * overallOpacity}/>
            <circle cx={q + minorScreen} cy={q + minorScreen} r={radius} fill="var(--canvas-dot)" fillOpacity={minorOpacity * overallOpacity}/>
          </>}
        </pattern>
      </defs>
      <rect x="0" y="0" width="100%" height="100%" fill={`url(#${patternId})`}/>
    </svg>
  );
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
