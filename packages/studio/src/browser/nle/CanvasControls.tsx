import type { NleCanvasNonLocalReason, NleCanvasScene, NleCanvasSceneLayer } from "@hypit/nle/surface";
import { normalizeNleRotation, type NlePictureExtent } from "@hypit/nle";
import { RotateCw } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { canvasAlignments, canvasFramePivot, canvasFramePlacement, canvasFramePoint, canvasFrameProjectedQuad, canvasGestureDistance, canvasResizeCursor, evaluateCanvasLayerFrame, handlePosition, isCanvasFrame25d, isCanvasFrameBackfaceCulled, solveCanvasFrame,
  type CanvasDraft, type CanvasFrame, type CanvasGesture, type Guide } from "./canvas-geometry.js";
import { useNleT, type NleMessageKey } from "./i18n.js";
import { trackPointerGesture } from "./pointer-gesture.js";

export type { CanvasDraft };
type LiveCanvasDraft = CanvasDraft & { readonly guides?: readonly Guide[]; readonly ratioSnapped?: boolean };
type RotationPlacement = {
  readonly edge: "top" | "bottom";
  readonly offset: number;
};
type RotationDrag = {
  readonly x: number;
  readonly y: number;
  readonly placement: RotationPlacement;
  angle: number;
  delta: number;
  snap?: number;
};

function frameTransform(frame: CanvasFrame): string {
  return `matrix(${canvasFramePlacement(frame).join(" ")})`;
}

function rotationPlacementCoords(frame: CanvasFrame, placement: RotationPlacement) {
  const angle = normalizeNleRotation(frame.rotationZ ?? 0) * Math.PI / 180;
  // Unit outward normal pointing along local -Y (above top edge) in canvas coordinates, unaffected by scaleY.
  const nx = Math.sin(angle), ny = -Math.cos(angle);
  const edge = placement.edge === "top"
    ? canvasFramePoint(frame, frame.width / 2, 0)
    : canvasFramePoint(frame, frame.width / 2, frame.height);
  const sign = placement.edge === "top" ? 1 : -1;
  return {
    edge,
    knob: { x: edge.x + nx * sign * placement.offset, y: edge.y + ny * sign * placement.offset },
  };
}

function resolveRotationPlacement(frame: CanvasFrame, canvas: NleCanvasScene["canvas"], unit: number): RotationPlacement {
  const margin = 8 * unit;
  const outside = 18 * unit;
  for (const edge of ["top", "bottom"] as const) {
    const candidate: RotationPlacement = { edge, offset: outside };
    const { knob } = rotationPlacementCoords(frame, candidate);
    if (knob.x >= margin && knob.x <= canvas.width - margin && knob.y >= margin && knob.y <= canvas.height - margin) {
      return candidate;
    }
  }
  const visualHeight = frame.height * (frame.scaleY ?? 1);
  return { edge: "top", offset: -Math.min(visualHeight / 4, 20 * unit) };
}

function nonLocalReasonKey(reason: NleCanvasNonLocalReason): NleMessageKey {
  switch (reason) {
    case "space": return "canvas.nonLocal.space";
    case "parent-rig": return "canvas.nonLocal.parentRig";
    case "stack-transform": return "canvas.nonLocal.stackTransform";
    case "project-space": return "canvas.nonLocal.projectSpace";
  }
}

export function CanvasControls({ scene, active, selection, disabled, timeSeconds, pendingFrames, scope, sourceExtent, onGesture, onDraft, onSelect, onCommit }: {
  readonly scene: NleCanvasScene;
  readonly active: ReadonlySet<string>;
  readonly selection: readonly string[];
  readonly disabled: boolean;
  readonly timeSeconds: number;
  readonly pendingFrames: ReadonlyMap<string, CanvasFrame>;
  readonly scope: string;
  readonly sourceExtent: (id: string) => NlePictureExtent | undefined;
  readonly onGesture: (active: boolean) => void;
  readonly onDraft: (value: CanvasDraft | undefined) => void;
  readonly onSelect: (ids: readonly string[]) => void;
  readonly onCommit: (draft: CanvasDraft) => void;
}) {
  const t = useNleT();
  const rotateFrameLabel = t("canvas.rotateFrame");
  const svg = useRef<SVGSVGElement>(null);
  const hitClip = useId();
  const [liveDraft, setLiveDraft] = useState<LiveCanvasDraft>();
  const [svgSize, setSvgSize] = useState<{ readonly width: number; readonly height: number } | undefined>(undefined);
  const callbacks = useRef({ onDraft, onGesture, onCommit });
  callbacks.current = { onDraft, onGesture, onCommit };
  const cancelDrag = useRef<() => void>(undefined);
  useLayoutEffect(() => {
    const node = svg.current;
    if (node === null) return;
    const measure = () => {
      const rect = node.getBoundingClientRect();
      if (rect.width > 1 && rect.height > 1) {
        setSvgSize(prev => prev?.width === rect.width && prev?.height === rect.height
          ? prev
          : { width: rect.width, height: rect.height });
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const gesture = useRef<{ readonly item: NleCanvasSceneLayer; readonly mode: CanvasGesture;
    readonly initial: CanvasFrame; readonly x: number; readonly y: number; readonly scale: number; readonly rotation?: RotationDrag;
    readonly targets: ReturnType<typeof canvasAlignments>; readonly ratio: number | undefined;
    moved: boolean; guides: readonly Guide[]; ratioSnapped: boolean; side: 1 | -1 } | undefined>(undefined);
  const activeLayers = scene.layers.filter(layer => active.has(layer.id) && layer.enabled && layer.trackEnabled && layer.frame !== undefined);
  const layers = activeLayers.filter(layer => layer.overlayMode !== "non-local");
  const selected = layers.find(layer => selection.includes(layer.id));
  const selectedNonLocal = activeLayers.find(layer => layer.overlayMode === "non-local" && selection.includes(layer.id));
  const clear = () => {
    cancelDrag.current = undefined;
    gesture.current = undefined;
    setLiveDraft(undefined);
    callbacks.current.onGesture(false);
  };
  useLayoutEffect(() => () => cancelDrag.current?.(), [scope, disabled]);
  const poseOf = (layer: NleCanvasSceneLayer) => {
    if (liveDraft?.id === layer.id) return liveDraft.frame;
    return pendingFrames.get(layer.id) ?? evaluateCanvasLayerFrame(layer, timeSeconds, scene.values);
  };
  const begin = (event: React.PointerEvent<SVGElement>, item: NleCanvasSceneLayer, mode: CanvasGesture) => {
    const pose = poseOf(item);
    if (disabled || gesture.current !== undefined || event.button !== 0 || !event.isPrimary || pose === undefined) return;
    if (isCanvasFrameBackfaceCulled(pose, scene.canvas)) return;
    if (isCanvasFrame25d(pose) || (mode === "move" && !item.affordances.translate)) {
      event.stopPropagation();
      onSelect([item.id]);
      return;
    }
    if (mode === "rotate" ? !item.affordances.rotate : mode !== "move" && item.affordances.resize === false) return;
    const box = svg.current!.getBoundingClientRect();
    const scale = scene.canvas.width / box.width;
    if (!Number.isFinite(scale) || scale <= 0) return;
    event.preventDefault(); event.stopPropagation(); onSelect([item.id]);
    const {
      x, y, width, height, rotationZ = 0, mirrored = false,
      scaleX, scaleY, anchorX, anchorY, rotationX, rotationY, perspective, backfaceVisible,
    } = pose;
    const initial = {
      x, y, width, height, rotationZ, mirrored,
      ...(scaleX === undefined ? {} : { scaleX }),
      ...(scaleY === undefined ? {} : { scaleY }),
      ...(anchorX === undefined ? {} : { anchorX }),
      ...(anchorY === undefined ? {} : { anchorY }),
      ...(rotationX === undefined ? {} : { rotationX }),
      ...(rotationY === undefined ? {} : { rotationY }),
      ...(perspective === undefined ? {} : { perspective }),
      ...(backfaceVisible === undefined ? {} : { backfaceVisible }),
    };
    const targets = canvasAlignments([{ x: 0, y: 0, ...scene.canvas }, ...layers.flatMap(layer => {
      if (layer.id === item.id) return [];
      const targetPose = pendingFrames.get(layer.id) ?? evaluateCanvasLayerFrame(layer, timeSeconds, scene.values);
      return targetPose === undefined || isCanvasFrameBackfaceCulled(targetPose, scene.canvas) ? [] : [targetPose];
    })], scene.canvas);
    const pivot = canvasFramePivot(initial);
    const relativeX = event.clientX - box.left - pivot.x / scale;
    const relativeY = event.clientY - box.top - pivot.y / scale;
    const rotation = mode === "rotate" ? { x: relativeX, y: relativeY, angle: Math.atan2(relativeY, relativeX),
      delta: 0, placement: resolveRotationPlacement(initial, scene.canvas, scale) } : undefined;
    const sample = sourceExtent(item.id);
    const ratio = sample === undefined ? undefined : sample.width / sample.height;
    gesture.current = { item, mode, x: event.clientX, y: event.clientY,
      scale, initial, targets, ratio, moved: false, guides: [], ratioSnapped: false, side: 1,
      ...(rotation === undefined ? {} : { rotation }) };
    cancelDrag.current = trackPointerGesture(svg.current!, event.pointerId, { move, release: finish, cancel: () => {
      clear();
      callbacks.current.onDraft(undefined);
    } });
    onGesture(true);
  };
  const update = (event: PointerEvent, current: NonNullable<typeof gesture.current>,
    commit = false): LiveCanvasDraft | undefined => {
    const { mode } = current;
    const anchor = mode === "move" || mode === "rotate" ? { x: .5, y: .5 }
      : { x: 1 - handlePosition(mode, "x"), y: 1 - handlePosition(mode, "y") };
    const draft = { id: current.item.id, from: current.initial, anchor };
    const xMotion = event.clientX - current.x, yMotion = event.clientY - current.y;
    const motion = canvasGestureDistance(current.initial, mode, xMotion, yMotion);
    current.moved ||= motion >= 3;
    if (!current.moved) return;
    if (mode === "rotate") {
      const rotation = current.rotation!;
      const x = rotation.x + xMotion, y = rotation.y + yMotion;
      if (Math.hypot(x, y) > 2) {
        const angle = Math.atan2(y, x);
        rotation.delta += ((angle - rotation.angle) * 180 / Math.PI + 540) % 360 - 180;
        rotation.angle = angle;
      }
      const raw = (current.initial.rotationZ ?? 0) + rotation.delta;
      const nearest = Math.round(raw / 90) * 90;
      const snap = event.altKey ? undefined
        : rotation.snap !== undefined && Math.abs(raw - rotation.snap) <= 6 ? rotation.snap
        : Math.abs(raw - nearest) <= 3 ? nearest : undefined;
      if (snap === undefined) delete rotation.snap;
      else rotation.snap = snap;
      const pivot = canvasFramePivot(current.initial);
      const axis = snap === undefined ? undefined : (Math.abs(snap / 90) % 2 === 0 ? "x" : "y");
      return { ...draft, ...(axis === undefined ? {} : { guides: [{ axis, at: pivot[axis], fraction: .5 }] }),
        frame: { ...current.initial, rotationZ: normalizeNleRotation(snap ?? Math.round(raw * 100) / 100) } };
    }
    const dx = xMotion * current.scale, dy = yMotion * current.scale;
    const snap = !event.altKey && motion > 1e-6;
    const { frame, guides, side, ratioSnapped } = solveCanvasFrame(current.initial, mode, dx, dy, current.item.affordances.resize,
      current.targets, snap ? 5 * current.scale : 0, current.guides, { side: current.side, distance: 3 * current.scale, commit },
      current.ratio === undefined ? undefined : { ratio: current.ratio, held: current.ratioSnapped }, scene.canvas);
    current.guides = guides;
    current.side = side;
    current.ratioSnapped = ratioSnapped;
    return { ...draft, frame, guides, ...(ratioSnapped ? { ratioSnapped } : {}) };
  };
  const move = (event: PointerEvent) => {
    const current = gesture.current;
    if (current === undefined) return;
    const next = update(event, current);
    if (next !== undefined) {
      setLiveDraft(next);
      callbacks.current.onDraft(next);
    }
  };
  const finish = (event: PointerEvent) => {
    const current = gesture.current; if (!current) return;
    const next = update(event, current, true);
    clear();
    if (next === undefined || next.frame === current.initial
      || JSON.stringify(current.initial) === JSON.stringify(next.frame)) { callbacks.current.onDraft(undefined); return; }
    const { id, from, anchor, frame } = next;
    callbacks.current.onCommit({ id, from, anchor, frame });
  };
  const pose = selected === undefined ? undefined : poseOf(selected);
  const resizeDrag = liveDraft === undefined || gesture.current?.mode === "move" || gesture.current?.mode === "rotate" ? undefined : gesture.current;
  const frame = pose;
  const culled = frame !== undefined && isCanvasFrameBackfaceCulled(frame, scene.canvas);
  const is25d = frame !== undefined && isCanvasFrame25d(frame);
  const quadPoints = is25d && !culled ? canvasFrameProjectedQuad(frame, scene.canvas).map(pt => `${pt.x},${pt.y}`).join(" ") : undefined;
  const collapsed = frame?.width === 0 || frame?.height === 0;
  const resize = !is25d && !culled ? selected?.affordances.resize : false;
  const handleUnit = svgSize !== undefined
    ? Math.max(scene.canvas.width / svgSize.width, scene.canvas.height / svgSize.height)
    : 1;
  const rotationPlacement = frame === undefined || is25d || culled ? undefined
    : gesture.current?.rotation?.placement ?? resolveRotationPlacement(frame, scene.canvas, handleUnit);
  const rotationCoords = frame === undefined || rotationPlacement === undefined ? undefined
    : rotationPlacementCoords(frame, rotationPlacement);
  return <>
    <svg ref={svg} className="nle-transform-controls" viewBox={`0 0 ${scene.canvas.width} ${scene.canvas.height}`}>
      <defs><clipPath id={hitClip}><rect width={scene.canvas.width} height={scene.canvas.height}/></clipPath></defs>
      {!disabled && <rect className="nle-transform-background" width={scene.canvas.width} height={scene.canvas.height}
        onPointerDown={event => { if (event.button === 0) onSelect([]); }}/>}
      {!disabled && <g clipPath={`url(#${hitClip})`}>{layers.map(layer => {
        const value = poseOf(layer);
        if (value === undefined || isCanvasFrameBackfaceCulled(value, scene.canvas)) return null;
        const canDragMove = !isCanvasFrame25d(value) && layer.affordances.translate;
        const hitStyle = canDragMove ? undefined : { cursor: "pointer" as const };
        if (isCanvasFrame25d(value)) {
          const pts = canvasFrameProjectedQuad(value, scene.canvas).map(pt => `${pt.x},${pt.y}`).join(" ");
          return <polygon key={layer.id} className="nle-transform-hit" style={hitStyle} points={pts}
            onPointerDown={event => begin(event, layer, "move")}/>;
        }
        return <rect key={layer.id} className="nle-transform-hit" style={hitStyle} transform={frameTransform(value)} width={value.width} height={value.height}
          onPointerDown={event => begin(event, layer, "move")}/>;
      })}</g>}
      {selected && frame && !culled && is25d && quadPoints !== undefined && <g className="nle-transform-selection">
        <polygon points={quadPoints} fill="none" stroke="white" strokeWidth="1" vectorEffect="non-scaling-stroke" pointerEvents="none"/>
      </g>}
      {selected && frame && !culled && !is25d && <g className="nle-transform-selection">
        <g transform={frameTransform(frame)}>
          {collapsed
            ? <line x2={frame.width} y2={frame.height} stroke="white" strokeWidth="1" vectorEffect="non-scaling-stroke" pointerEvents="none"/>
            : <rect width={frame.width} height={frame.height} fill="none" stroke="white" strokeWidth="1" vectorEffect="non-scaling-stroke" pointerEvents="none"
              className={liveDraft?.ratioSnapped ? "nle-transform-guide nle-transform-ratio-guide" : undefined}/>}
        </g>
        {resize && resize.handles.map(handle => {
          if (collapsed && handle !== resizeDrag?.mode) return null;
          const point = canvasFramePoint(frame, frame.width * handlePosition(handle, "x"), frame.height * handlePosition(handle, "y"));
          const props = {
            className: "nle-transform-handle",
            "data-handle": handle,
            style: { cursor: canvasResizeCursor(handle, frame.rotationZ ?? 0) },
            onPointerDown: (event: React.PointerEvent<SVGElement>) => begin(event, selected, handle),
          };
          if (handle.length === 2) {
            return <circle key={handle} {...props} cx={point.x} cy={point.y} r={4 * handleUnit}/>;
          }
          const horizontal = handle === "n" || handle === "s";
          const edgeCssPx = (horizontal ? frame.width * (frame.scaleX ?? 1) : frame.height * (frame.scaleY ?? 1)) / handleUnit;
          if (edgeCssPx < 28 && resizeDrag?.mode !== handle) return null;
          const width = (horizontal ? 10 : 4) * handleUnit;
          const height = (horizontal ? 4 : 10) * handleUnit;
          const angle = normalizeNleRotation(frame.rotationZ ?? 0);
          return <rect key={handle} {...props}
            transform={`translate(${point.x} ${point.y})${angle === 0 ? "" : ` rotate(${angle})`}`}
            x={-width / 2} y={-height / 2} width={width} height={height} rx={2 * handleUnit}/>;
        })}
        {!collapsed && selected.affordances.rotate && rotationCoords !== undefined && <g
          className="nle-transform-rotate" role="button" tabIndex={disabled ? -1 : 0} aria-label={rotateFrameLabel} aria-disabled={disabled}
          onPointerDown={event => begin(event, selected, "rotate")}
          onKeyDown={event => {
            const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
            if (disabled || step === 0 || gesture.current !== undefined) return;
            event.preventDefault(); event.stopPropagation();
            const {
              x, y, width, height, rotationZ = 0, mirrored = false,
              scaleX, scaleY, anchorX, anchorY,
            } = frame;
            const initial: CanvasFrame = {
              x, y, width, height, rotationZ, mirrored,
              ...(scaleX === undefined ? {} : { scaleX }),
              ...(scaleY === undefined ? {} : { scaleY }),
              ...(anchorX === undefined ? {} : { anchorX }),
              ...(anchorY === undefined ? {} : { anchorY }),
            };
            onCommit({ id: selected.id, from: initial, anchor: { x: .5, y: .5 }, frame: { ...initial,
              rotationZ: normalizeNleRotation(rotationZ + step * (event.shiftKey ? 15 : 1)) } });
          }}>
          <title>{rotateFrameLabel}</title>
          <line x1={rotationCoords.edge.x} y1={rotationCoords.edge.y} x2={rotationCoords.knob.x} y2={rotationCoords.knob.y} vectorEffect="non-scaling-stroke"/>
          <g transform={`translate(${rotationCoords.knob.x} ${rotationCoords.knob.y})`}>
            <circle r={7 * handleUnit}/>
            <RotateCw x={-4.5 * handleUnit} y={-4.5 * handleUnit} width={9 * handleUnit} height={9 * handleUnit}
              strokeWidth={2} aria-hidden="true"/>
          </g>
        </g>}
      </g>}
      {liveDraft?.guides?.map(({ axis, at }) => <line key={axis} className="nle-transform-guide"
        x1={axis === "x" ? at : 0} x2={axis === "x" ? at : scene.canvas.width}
        y1={axis === "y" ? at : 0} y2={axis === "y" ? at : scene.canvas.height}/>)}
    </svg>
    {selectedNonLocal?.nonLocalReason !== undefined && (
      <div className="nle-canvas-nonlocal-badge" role="status">
        {t(nonLocalReasonKey(selectedNonLocal.nonLocalReason))}
      </div>
    )}
  </>;
}
