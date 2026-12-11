import type { NleCanvasScene, NleCanvasSceneLayer } from "@hypit/nle/surface";
import { normalizeNleRotation, type NlePictureExtent, type NlePictureFrameGesture } from "@hypit/nle";
import { RotateCw } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { canvasAlignments, canvasFramePlacement, canvasFramePoint, canvasFrameProjectedQuad, canvasGestureDistance, canvasResizeCursor, handlePosition, isCanvasFrame25d, solveCanvasFrame,
  type CanvasFrame, type CanvasGesture, type Guide } from "./canvas-geometry.js";
import { useNleT } from "./i18n.js";
import { trackPointerGesture } from "./pointer-gesture.js";

export type CanvasDraft = Pick<NlePictureFrameGesture, "from" | "anchor"> & { readonly id: string; readonly frame: CanvasFrame };
type LiveCanvasDraft = CanvasDraft & { readonly guides?: readonly Guide[]; readonly ratioSnapped?: boolean };
type RotationDrag = { readonly x: number; readonly y: number; readonly handleY: number; angle: number; delta: number; snap?: number };

function frameTransform(frame: CanvasFrame): string {
  return `matrix(${canvasFramePlacement(frame).join(" ")})`;
}

function rotationHandleY(frame: CanvasFrame, canvas: NleCanvasScene["canvas"], unit: number): number {
  for (const outside of [-20 * unit, frame.height + 20 * unit]) {
    const { x, y } = canvasFramePoint(frame, frame.width / 2, outside);
    if (x >= 9 * unit && x <= canvas.width - 9 * unit && y >= 9 * unit && y <= canvas.height - 9 * unit) return outside;
  }
  return Math.min(frame.height / 4, 22 * unit);
}

export function CanvasControls({ scene, active, selection, disabled, pendingFrames, scope, sourceExtent, onGesture, onDraft, onSelect, onCommit }: {
  readonly scene: NleCanvasScene;
  readonly active: ReadonlySet<string>;
  readonly selection: readonly string[];
  readonly disabled: boolean;
  readonly pendingFrames: ReadonlyMap<string, CanvasFrame>;
  readonly scope: string;
  readonly sourceExtent: (id: string) => NlePictureExtent | undefined;
  readonly onGesture: (active: boolean) => void;
  readonly onDraft: (value: CanvasDraft | undefined) => void;
  readonly onSelect: (ids: readonly string[]) => void;
  readonly onCommit: (draft: CanvasDraft) => void;
}) {
  const rotateFrameLabel = useNleT()("canvas.rotateFrame");
  const svg = useRef<SVGSVGElement>(null);
  const hitClip = useId();
  const [liveDraft, setLiveDraft] = useState<LiveCanvasDraft>();
  const callbacks = useRef({ onDraft, onGesture, onCommit });
  callbacks.current = { onDraft, onGesture, onCommit };
  const cancelDrag = useRef<() => void>(undefined);
  const gesture = useRef<{ readonly item: NleCanvasSceneLayer; readonly mode: CanvasGesture;
    readonly initial: CanvasFrame; readonly x: number; readonly y: number; readonly scale: number; readonly rotation?: RotationDrag;
    readonly targets: ReturnType<typeof canvasAlignments>; readonly ratio: number | undefined;
    moved: boolean; guides: readonly Guide[]; ratioSnapped: boolean; side: 1 | -1 } | undefined>(undefined);
  const layers = scene.layers.filter(layer => active.has(layer.id) && layer.enabled && layer.trackEnabled && layer.layout !== undefined);
  const selected = layers.find(layer => selection.includes(layer.id));
  const clear = () => {
    cancelDrag.current = undefined;
    gesture.current = undefined;
    setLiveDraft(undefined);
    callbacks.current.onGesture(false);
  };
  useLayoutEffect(() => () => cancelDrag.current?.(), [scope, disabled]);
  const poseOf = (layer: NleCanvasSceneLayer) => {
    if (liveDraft?.id === layer.id) return liveDraft.frame;
    return pendingFrames.get(layer.id) ?? layer.layout;
  };
  const begin = (event: React.PointerEvent<SVGElement>, item: NleCanvasSceneLayer, mode: CanvasGesture) => {
    const pose = poseOf(item);
    if (disabled || gesture.current !== undefined || event.button !== 0 || !event.isPrimary || pose === undefined) return;
    if (mode === "move" && !item.affordances.translate) { event.stopPropagation(); onSelect([item.id]); return; }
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
    const targets = canvasAlignments([{ x: 0, y: 0, ...scene.canvas }, ...layers.flatMap(layer =>
      !layer.layout || layer.id === item.id
        ? [] : [pendingFrames.get(layer.id) ?? layer.layout])]);
    const relativeX = event.clientX - box.left - (x + width / 2) / scale;
    const relativeY = event.clientY - box.top - (y + height / 2) / scale;
    const rotation = mode === "rotate" ? { x: relativeX, y: relativeY, angle: Math.atan2(relativeY, relativeX),
      delta: 0, handleY: rotationHandleY(initial, scene.canvas, scale) } : undefined;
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
      const center = { x: current.initial.x + current.initial.width / 2, y: current.initial.y + current.initial.height / 2 };
      const axis = snap === undefined ? undefined : (Math.abs(snap / 90) % 2 === 0 ? "x" : "y");
      return { ...draft, ...(axis === undefined ? {} : { guides: [{ axis, at: center[axis], fraction: .5 }] }),
        frame: { ...current.initial, rotationZ: normalizeNleRotation(snap ?? Math.round(raw * 100) / 100) } };
    }
    const dx = xMotion * current.scale, dy = yMotion * current.scale;
    const snap = !event.altKey && motion > 1e-6;
    const { frame, guides, side, ratioSnapped } = solveCanvasFrame(current.initial, mode, dx, dy, current.item.affordances.resize,
      current.targets, snap ? 5 * current.scale : 0, current.guides, { side: current.side, distance: 3 * current.scale, commit },
      current.ratio === undefined ? undefined : { ratio: current.ratio, held: current.ratioSnapped });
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
  const frame = pose === undefined || resizeDrag === undefined ? pose
    : { ...pose, rotationZ: resizeDrag.initial.rotationZ ?? 0 };
  const is25d = frame !== undefined && isCanvasFrame25d(frame);
  const quadPoints = is25d ? canvasFrameProjectedQuad(frame).map(pt => `${pt.x},${pt.y}`).join(" ") : undefined;
  const collapsed = frame?.width === 0 || frame?.height === 0;
  const resize = selected?.affordances.resize;
  const handleUnit = scene.canvas.width / Math.max(1, svg.current?.getBoundingClientRect().width ?? scene.canvas.width);
  const rotationY = frame === undefined ? undefined : gesture.current?.rotation?.handleY ?? rotationHandleY(frame, scene.canvas, handleUnit);
  return <svg ref={svg} className="nle-transform-controls" viewBox={`0 0 ${scene.canvas.width} ${scene.canvas.height}`}>
    <defs><clipPath id={hitClip}><rect width={scene.canvas.width} height={scene.canvas.height}/></clipPath></defs>
    {!disabled && <rect className="nle-transform-background" width={scene.canvas.width} height={scene.canvas.height}
      onPointerDown={event => { if (event.button === 0) onSelect([]); }}/>}
    {!disabled && <g clipPath={`url(#${hitClip})`}>{layers.map(layer => {
      const value = poseOf(layer)!;
      if (isCanvasFrame25d(value)) {
        const pts = canvasFrameProjectedQuad(value).map(pt => `${pt.x},${pt.y}`).join(" ");
        return <polygon key={layer.id} className="nle-transform-hit" points={pts}
          onPointerDown={event => begin(event, layer, "move")}/>;
      }
      return <rect key={layer.id} className="nle-transform-hit" transform={frameTransform(value)} width={value.width} height={value.height}
        onPointerDown={event => begin(event, layer, "move")}/>;
    })}</g>}
    {selected && frame && is25d && quadPoints !== undefined && <g className="nle-transform-selection">
      <polygon points={quadPoints} fill="none" stroke="white" strokeWidth="1" vectorEffect="non-scaling-stroke" pointerEvents="none"/>
    </g>}
    {selected && frame && !is25d && <g className="nle-transform-selection" transform={frameTransform(frame)}>
      {collapsed
        ? <line x2={frame.width} y2={frame.height} stroke="white" strokeWidth="1" vectorEffect="non-scaling-stroke" pointerEvents="none"/>
        : <rect width={frame.width} height={frame.height} fill="none" stroke="white" strokeWidth="1" vectorEffect="non-scaling-stroke" pointerEvents="none"
          className={liveDraft?.ratioSnapped ? "nle-transform-guide nle-transform-ratio-guide" : undefined}/>}
      {resize && resize.handles.map(handle => {
        if (collapsed && handle !== resizeDrag?.mode) return null;
        const x = frame.width * handlePosition(handle, "x");
        const y = frame.height * handlePosition(handle, "y");
        const props = {
          className: "nle-transform-handle",
          "data-handle": handle,
          style: { cursor: canvasResizeCursor(handle, frame.rotationZ ?? 0) },
          onPointerDown: (event: React.PointerEvent<SVGElement>) => begin(event, selected, handle),
        };
        if (handle.length === 2) {
          return <circle key={handle} {...props} cx={x} cy={y} r={5 * handleUnit}/>;
        }
        const horizontal = handle === "n" || handle === "s";
        const width = (horizontal ? 14 : 5) * handleUnit;
        const height = (horizontal ? 5 : 14) * handleUnit;
        return <rect key={handle} {...props} x={x - width / 2} y={y - height / 2}
          width={width} height={height} rx={2.5 * handleUnit}/>;
      })}
      {!collapsed && selected.affordances.rotate && rotationY !== undefined && <g
        className="nle-transform-rotate" role="button" tabIndex={disabled ? -1 : 0} aria-label={rotateFrameLabel} aria-disabled={disabled}
        transform={`translate(${frame.width / 2} ${rotationY})`}
        onPointerDown={event => begin(event, selected, "rotate")}
        onKeyDown={event => {
          const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
          if (disabled || step === 0 || gesture.current !== undefined) return;
          event.preventDefault(); event.stopPropagation();
          const { x, y, width, height, rotationZ = 0, mirrored = false } = frame;
          const initial = { x, y, width, height, rotationZ, mirrored };
          onCommit({ id: selected.id, from: initial, anchor: { x: .5, y: .5 }, frame: { ...initial,
            rotationZ: normalizeNleRotation(rotationZ + step * (event.shiftKey ? 15 : 1)) } });
        }}>
        <title>{rotateFrameLabel}</title>
        <line y2={(rotationY > frame.height ? frame.height : 0) - rotationY} vectorEffect="non-scaling-stroke"/>
        <circle r={8 * handleUnit}/>
        <RotateCw x={-5 * handleUnit} y={-5 * handleUnit} width={10 * handleUnit} height={10 * handleUnit}
          strokeWidth={2} aria-hidden="true"/>
      </g>}
    </g>}
    {liveDraft?.guides?.map(({ axis, at }) => <line key={axis} className="nle-transform-guide"
      x1={axis === "x" ? at : 0} x2={axis === "x" ? at : scene.canvas.width}
      y1={axis === "y" ? at : 0} y2={axis === "y" ? at : scene.canvas.height}/>)}
  </svg>;
}
