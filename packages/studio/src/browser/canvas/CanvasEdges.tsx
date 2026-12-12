import { createContext, memo, useContext, useEffect, useState } from 'react';
import { BaseEdge, EdgeLabelRenderer, Position, getBezierPath, type ConnectionLineComponentProps, type Edge, type EdgeProps } from '@xyflow/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { X } from 'lucide-react';
import { useCanvasT } from './i18n.js';
import { popupMotion } from './motion.js';

export type ReferenceEdgeData = {
  endpointActive?: boolean;
  dimmed?: boolean;
  /** Which of several wires between the same pair of cards this is, and how many there are. */
  lane?: number;
  lanes?: number;
  canDisconnect?: boolean;
};
export type ReferenceCanvasEdge = Edge<ReferenceEdgeData, 'reference'>;

export const EdgeActionsContext = createContext<(edgeId: string) => void>(() => {});

const pulseLayers = ['haze', 'tail', 'tail-strong', 'body', 'body-strong', 'core', 'head'] as const;

/**
 * Four-state reference wire:
 * - Idle: legible neutral stroke (0.28) — mounts only the single BaseEdge path (zero idle pulse layers or portals)
 * - Dimmed: 0.12 when another unrelated node is selected (focus noise reduction)
 * - Hovered: saturated accent (0.80) indicating interactivity without popping a button
 * - Active / Selected: solid accent base (0.68) + enhanced layered SVG transmission pulse;
 *   selecting an edge shows a compact midpoint disconnect button without opening the Composer.
 */
function ReferenceEdgeImpl({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, selected, data }: EdgeProps<ReferenceCanvasEdge>) {
  const t = useCanvasT();
  const disconnectEdge = useContext(EdgeActionsContext);
  // Duplicate wires between the same cards fan out symmetrically instead of drawing the same curve twice.
  const lane = data?.lane ?? 0, lanes = data?.lanes ?? 1;
  const curvature = .25 + (lanes > 1 ? (lane - (lanes - 1) / 2) * .3 : 0);
  const [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition, curvature });
  const [hovered, setHovered] = useState(false);
  const reduced = useReducedMotion();
  const endpoint = data?.endpointActive === true;
  const active = Boolean(selected || endpoint);
  const dimmed = !active && !hovered && data?.dimmed === true;
  const showDisconnect = Boolean(selected && data?.canDisconnect);
  const [portalMounted, setPortalMounted] = useState(showDisconnect);

  useEffect(() => {
    if (showDisconnect) setPortalMounted(true);
  }, [showDisconnect]);

  return <>
    <g className={`graph-edge${hovered ? ' hovered' : ''}${active ? ' active' : ''}${selected ? ' selected' : ''}${dimmed ? ' dimmed' : ''}`}
      onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}>
      <BaseEdge id={id} path={path} interactionWidth={20} className="graph-edge-path"/>
      {active && pulseLayers.map(layer =>
        <path key={layer} className={`graph-edge-pulse graph-edge-pulse-${layer}`} pathLength={100} d={path} aria-hidden="true"/>)}
    </g>
    {portalMounted && <EdgeLabelRenderer>
      <div className="graph-edge-disconnect-anchor nodrag nopan"
        style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}>
        <AnimatePresence onExitComplete={() => { if (!showDisconnect) setPortalMounted(false); }}>{showDisconnect && <motion.button key="disconnect" type="button"
          className="graph-edge-disconnect"
          {...popupMotion(reduced, .6)}
          aria-label={t('edge.disconnect')} title={t('edge.disconnect')}
          onPointerDown={event => event.stopPropagation()}
          onClick={event => { event.stopPropagation(); disconnectEdge(id); }}>
          <X size={12} aria-hidden="true"/>
        </motion.button>}</AnimatePresence>
      </div>
    </EdgeLabelRenderer>}
  </>;
}

export const ReferenceEdge = memo(ReferenceEdgeImpl);

/** While a connection is drawn, its free end is pulled 38% toward the side of the node under the pointer. */
export const ConnectionPreviewContext = createContext<(x: number, y: number) => { x: number; y: number }>((x, y) => ({ x, y }));

const opposite: Record<Position, Position> = { [Position.Left]: Position.Right, [Position.Right]: Position.Left, [Position.Top]: Position.Bottom, [Position.Bottom]: Position.Top };

export function ConnectionPreview({ fromX, fromY, toX, toY, fromPosition }: ConnectionLineComponentProps) {
  const resolve = useContext(ConnectionPreviewContext);
  const end = resolve(toX, toY);
  const [path] = getBezierPath({ sourceX: fromX, sourceY: fromY, sourcePosition: fromPosition, targetX: end.x, targetY: end.y, targetPosition: opposite[fromPosition], curvature: .25 });
  return <path className="graph-connection-path" d={path} fill="none"/>;
}

/** The line that stays from the anchor to the drop point while the add-node menu is open. */
export function PendingConnection({ from, to, side }: { from: { x: number; y: number }; to: { x: number; y: number }; side: 'source' | 'target' }) {
  const [path] = side === 'source'
    ? getBezierPath({ sourceX: from.x, sourceY: from.y, sourcePosition: Position.Right, targetX: to.x, targetY: to.y, targetPosition: Position.Left, curvature: .25 })
    : getBezierPath({ sourceX: to.x, sourceY: to.y, sourcePosition: Position.Right, targetX: from.x, targetY: from.y, targetPosition: Position.Left, curvature: .25 });
  return <svg className="graph-pending-connection" aria-hidden="true"><path className="graph-connection-path" d={path} fill="none"/></svg>;
}
