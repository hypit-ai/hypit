import {
  compileNleAnimatedTrack,
  evaluateCompiledNleAnimatedTrack,
  evaluateCompiledNleAnimatedTrackWithTangent,
  isNlePictureBackfaceCulled,
  isNlePointProjection3dTrack,
  nlePicturePlacement,
  normalizeNleRotation,
  projectNlePicturePoint,
  type NleAnimatedTrack,
  type NleAnimatedVec2,
  type NleAnimatedVec3,
  type NleAnimationCompileContext,
  type NleCanvas,
  type NlePicturePoseGesture,
  type NlePictureRect,
  type NleValueChannel,
} from "@hypit/nle";
import type { NleCanvasSceneLayer } from "@hypit/nle/surface";
import { decimalToRational, type ExactTemporalValue } from "@hypit/temporal/algebra";

export type CanvasFrame = NlePictureRect & {
  readonly z?: number;
  readonly scaleX?: number;
  readonly scaleY?: number;
  readonly anchorX?: number;
  readonly anchorY?: number;
  readonly rotationX?: number;
  readonly rotationY?: number;
  readonly rotationZ?: number;
  readonly perspective?: number;
  readonly backfaceVisible?: boolean;
  readonly mirrored?: boolean;
};

export type CanvasDraft = Pick<NlePicturePoseGesture, "from" | "anchor"> & {
  readonly id: string;
  readonly frame: CanvasFrame;
};

export function canvasLayerFrame(
  layer: Pick<NleCanvasSceneLayer, "frame" | "transform">,
): CanvasFrame | undefined {
  if (layer.frame === undefined) return undefined;
  const t = layer.transform;
  return {
    x: t?.x ?? 0,
    y: t?.y ?? 0,
    ...(t?.z === undefined ? {} : { z: t.z }),
    width: layer.frame.width,
    height: layer.frame.height,
    ...(t?.scaleX === undefined ? {} : { scaleX: t.scaleX }),
    ...(t?.scaleY === undefined ? {} : { scaleY: t.scaleY }),
    ...(t?.anchorX === undefined ? {} : { anchorX: t.anchorX }),
    ...(t?.anchorY === undefined ? {} : { anchorY: t.anchorY }),
    ...(t?.rotationX === undefined ? {} : { rotationX: t.rotationX }),
    ...(t?.rotationY === undefined ? {} : { rotationY: t.rotationY }),
    ...(t?.rotationZ === undefined ? {} : { rotationZ: t.rotationZ }),
    ...(t?.perspective === undefined ? {} : { perspective: t.perspective }),
    ...(t?.backfaceVisible === undefined ? {} : { backfaceVisible: t.backfaceVisible }),
    ...(t?.mirrored === undefined ? {} : { mirrored: t.mirrored }),
  };
}

function secondsToExact(seconds: number): ExactTemporalValue {
  return { ticks: String(Math.max(0, Math.round(seconds * 1_000_000))), timeBase: { numerator: 1, denominator: 1_000_000 } };
}

/** Evaluate a layer's live 2D/2.5D CanvasFrame at `compTimeSeconds` without HTTP requests. */
export function evaluateCanvasLayerFrame(
  layer: NleCanvasSceneLayer,
  compTimeSeconds: number,
  values?: readonly NleValueChannel[],
): CanvasFrame | undefined {
  const base = canvasLayerFrame(layer);
  const anims = layer.spatialAnimations;
  if (base === undefined || anims === undefined) return base;
  const start = layer.startSeconds ?? 0;
  const duration = Math.max(0, layer.durationSeconds ?? 0);
  const localSeconds = Math.max(0, Math.min(duration, compTimeSeconds - start));
  const durationExact = secondsToExact(duration);
  const valMap = values === undefined || values.length === 0 ? undefined : new Map(values.map(entry => [entry.id, entry.track] as const));
  const context: NleAnimationCompileContext | undefined = valMap === undefined
    ? undefined
    : { resolveVal: id => valMap.get(id) };

  const evalNumber = (track: NleAnimatedTrack | undefined, fallback: number): number => {
    if (track === undefined || isNlePointProjection3dTrack(track)) return fallback;
    try {
      const compiled = compileNleAnimatedTrack<number>(track, durationExact, 0, context);
      const t = compiled.control === "comp" ? compTimeSeconds : localSeconds;
      const result = evaluateCompiledNleAnimatedTrack(compiled, decimalToRational(t));
      return typeof result === "number" && Number.isFinite(result) ? result : fallback;
    } catch {
      return fallback;
    }
  };
  const evalVec = (track: NleAnimatedTrack | undefined): { readonly value: NleAnimatedVec2 | NleAnimatedVec3; readonly tangent: NleAnimatedVec2 | NleAnimatedVec3 | null } | undefined => {
    if (track === undefined || isNlePointProjection3dTrack(track)) return undefined;
    try {
      const compiled = compileNleAnimatedTrack<NleAnimatedVec2 | NleAnimatedVec3>(track, durationExact, 0, context);
      const t = compiled.control === "comp" ? compTimeSeconds : localSeconds;
      return evaluateCompiledNleAnimatedTrackWithTangent(compiled, decimalToRational(t));
    } catch {
      return undefined;
    }
  };

  let x = evalNumber(anims.x, base.x);
  let y = evalNumber(anims.y, base.y);
  let z = evalNumber(anims.z, base.z ?? 0);
  let headingOffset = 0;
  if (anims.position !== undefined) {
    const pos = evalVec(anims.position);
    if (pos !== undefined) {
      x = pos.value[0];
      y = pos.value[1];
      if (pos.value.length === 3) z = pos.value[2];
      if (anims.position.autoOrient === true && pos.tangent !== null) {
        const [tx, ty] = pos.tangent;
        if (Math.hypot(tx, ty) > 1e-6) headingOffset = Math.atan2(ty, tx) * 180 / Math.PI;
      }
    }
  }
  let width = Math.max(1, evalNumber(anims.width, base.width));
  let height = Math.max(1, evalNumber(anims.height, base.height));
  if (anims.size !== undefined) {
    const size = evalVec(anims.size);
    if (size !== undefined) {
      width = Math.max(1, size.value[0]);
      height = Math.max(1, size.value[1]);
    }
  }
  let scaleX = evalNumber(anims.scaleX, base.scaleX ?? 1);
  let scaleY = evalNumber(anims.scaleY, base.scaleY ?? 1);
  if (anims.scale !== undefined) {
    const sc = evalVec(anims.scale);
    if (sc !== undefined) {
      scaleX = sc.value[0];
      scaleY = sc.value[1];
    }
  }
  let anchorX = evalNumber(anims.anchorX, base.anchorX ?? 0.5);
  let anchorY = evalNumber(anims.anchorY, base.anchorY ?? 0.5);
  if (anims.anchor !== undefined) {
    const anc = evalVec(anims.anchor);
    if (anc !== undefined) {
      anchorX = anc.value[0];
      anchorY = anc.value[1];
    }
  }
  const rotationX = evalNumber(anims.rotationX, base.rotationX ?? 0);
  const rotationY = evalNumber(anims.rotationY, base.rotationY ?? 0);
  const rotationZ = normalizeNleRotation(evalNumber(anims.rotationZ, base.rotationZ ?? 0) + headingOffset);
  const perspective = anims.perspective !== undefined
    ? Math.max(1, evalNumber(anims.perspective, base.perspective ?? 1200))
    : base.perspective;

  return {
    x,
    y,
    ...(z === 0 ? {} : { z }),
    width,
    height,
    ...(scaleX === 1 ? {} : { scaleX }),
    ...(scaleY === 1 ? {} : { scaleY }),
    ...(anchorX === 0.5 ? {} : { anchorX }),
    ...(anchorY === 0.5 ? {} : { anchorY }),
    ...(rotationX === 0 ? {} : { rotationX }),
    ...(rotationY === 0 ? {} : { rotationY }),
    ...(rotationZ === 0 ? {} : { rotationZ }),
    ...(perspective === undefined ? {} : { perspective }),
    ...(base.backfaceVisible === undefined ? {} : { backfaceVisible: base.backfaceVisible }),
    ...(base.mirrored === undefined ? {} : { mirrored: base.mirrored }),
  };
}

export function isCanvasFrame25d(frame: CanvasFrame): boolean {
  return (frame.z ?? 0) !== 0 || (frame.rotationX ?? 0) !== 0 || (frame.rotationY ?? 0) !== 0;
}

export function isCanvasFrameBackfaceCulled(frame: CanvasFrame, canvas: NleCanvas): boolean {
  return isNlePictureBackfaceCulled(frame, frame, canvas);
}

export function canvasFrameProjectedQuad(
  frame: CanvasFrame,
  canvas: NleCanvas,
): readonly { readonly x: number; readonly y: number }[] {
  return [
    projectNlePicturePoint(frame, frame, 0, 0, canvas),
    projectNlePicturePoint(frame, frame, frame.width, 0, canvas),
    projectNlePicturePoint(frame, frame, frame.width, frame.height, canvas),
    projectNlePicturePoint(frame, frame, 0, frame.height, canvas),
  ];
}
export type Resize = Exclude<NleCanvasSceneLayer["affordances"]["resize"], false>;
export type Handle = Resize["handles"][number];
export type CanvasGesture = "move" | "rotate" | Handle;
type Axis = "x" | "y";
export type Guide = { readonly axis: Axis; readonly at: number; readonly fraction: number };
type ResizeSide = 1 | -1;

/** Right-handed 2D visual frame transform matching rendered pixels even when mirrored with an off-center anchor. */
export function canvasFramePlacement(frame: CanvasFrame): readonly [number, number, number, number, number, number] {
  const [a, b, c, d, e, f] = nlePicturePlacement(frame, frame);
  if (!frame.mirrored) return [a, b, c, d, e, f];
  return [-a, -b, c, d, e + a * frame.width, f + b * frame.width];
}

export function canvasFramePivot(frame: CanvasFrame): { readonly x: number; readonly y: number } {
  return {
    x: frame.x + frame.width * (frame.anchorX ?? 0.5),
    y: frame.y + frame.height * (frame.anchorY ?? 0.5),
  };
}

const dimensions = { x: "width", y: "height" } as const;
const fractions = [0, .5, 1] as const;

export function handlePosition(handle: Handle, axis: Axis): number {
  const [near, far] = axis === "x" ? ["w", "e"] : ["n", "s"];
  return handle.includes(near) ? 0 : handle.includes(far) ? 1 : .5;
}

function handleVector(frame: CanvasFrame, handle: Handle) {
  const hx = handlePosition(handle, "x"), hy = handlePosition(handle, "y");
  const from = canvasFramePoint(frame, (1 - hx) * frame.width, (1 - hy) * frame.height);
  const to = canvasFramePoint(frame, hx * frame.width, hy * frame.height);
  return { x: to.x - from.x, y: to.y - from.y };
}

export function canvasGestureDistance(frame: CanvasFrame, gesture: CanvasGesture, dx: number, dy: number): number {
  if (gesture === "move" || gesture === "rotate") return Math.hypot(dx, dy);
  const { x, y } = handleVector(frame, gesture);
  const length = Math.hypot(x, y);
  return length > 0 ? Math.abs((dx * x + dy * y) / length) : Math.hypot(dx, dy);
}

export function canvasFramePoint(frame: CanvasFrame, x: number, y: number) {
  const [a, b, c, d, e, f] = canvasFramePlacement(frame);
  return { x: a * x + c * y + e, y: b * x + d * y + f };
}

export function canvasFrameBounds(frame: CanvasFrame, canvas: NleCanvas): NlePictureRect {
  const corners = isCanvasFrame25d(frame)
    ? canvasFrameProjectedQuad(frame, canvas)
    : [
      canvasFramePoint(frame, 0, 0),
      canvasFramePoint(frame, frame.width, 0),
      canvasFramePoint(frame, frame.width, frame.height),
      canvasFramePoint(frame, 0, frame.height),
    ];
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const point of corners) {
    if (point.x < minX) minX = point.x;
    if (point.x > maxX) maxX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.y > maxY) maxY = point.y;
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

export function canvasResizeCursor(handle: Handle, rotation: number) {
  const x = handlePosition(handle, "x") - .5, y = handlePosition(handle, "y") - .5;
  const axis = Math.round((Math.atan2(y, x) * 180 / Math.PI + rotation % 180) / 45);
  return ["ew-resize", "nwse-resize", "ns-resize", "nesw-resize"][((axis % 4) + 4) % 4];
}

const coordinate = (frame: NlePictureRect, axis: Axis, fraction: number) => frame[axis] + frame[dimensions[axis]] * fraction;

export function canvasAlignments(
  targets: readonly CanvasFrame[],
  canvas: NleCanvas,
): Readonly<Record<Axis, readonly number[]>> {
  const bounds = targets.map(target => canvasFrameBounds(target, canvas));
  const positions = (axis: Axis) => [...new Set(bounds.flatMap(target => fractions.map(fraction => coordinate(target, axis, fraction))))];
  return { x: positions("x"), y: positions("y") };
}

export function solveCanvasFrame(
  initial: CanvasFrame, gesture: Exclude<CanvasGesture, "rotate">, dx: number, dy: number, resize: Resize | false,
  targets: ReturnType<typeof canvasAlignments>, tolerance: number, held: readonly Guide[],
  crossing: { readonly side: ResizeSide; readonly distance: number; readonly commit: boolean },
  canvas: NleCanvas,
  aspect?: { readonly ratio: number; readonly held: boolean },
) {
  const nearest = (guides: readonly Guide[], previous: Guide | undefined, correction: (guide: Guide) => number) => {
    if (tolerance <= 0) return;
    let closest: Guide | undefined;
    let distance = tolerance;
    for (const guide of guides) {
      const next = Math.abs(correction(guide));
      if (previous?.axis === guide.axis && previous.at === guide.at && previous.fraction === guide.fraction
        && next <= tolerance * 1.7) return guide;
      if (next > distance || (next === distance && closest !== undefined)) continue;
      closest = guide;
      distance = next;
    }
    return closest;
  };
  const candidates = (axis: Axis, edges: readonly number[]): Guide[] =>
    targets[axis].flatMap(at => edges.map(fraction => ({ axis, at, fraction })));

  if (gesture === "move") {
    const frame = { ...initial, x: initial.x + dx, y: initial.y + dy };
    const bounds = canvasFrameBounds(frame, canvas);
    const guides = (["x", "y"] as const).flatMap(axis => {
      const correction = (guide: Guide) => guide.at - coordinate(bounds, axis, guide.fraction);
      // Retain the same moving edge within the release distance, even when a nearer edge is available.
      const guide = nearest(candidates(axis, fractions), held.find(value => value.axis === axis), correction);
      if (guide === undefined) return [];
      frame[axis] += correction(guide);
      return [guide];
    });
    return { frame, guides, side: crossing.side, ratioSnapped: false };
  }
  if (resize === false) return { frame: initial, guides: [], side: crossing.side, ratioSnapped: false };

  const x = handlePosition(gesture, "x"), y = handlePosition(gesture, "y");
  const horizontal = x !== .5, vertical = y !== .5;
  const anchor = canvasFramePoint(initial, (1 - x) * initial.width, (1 - y) * initial.height);
  const vector = handleVector(initial, gesture);
  const length = Math.hypot(vector.x, vector.y);
  const minimum = Math.max(horizontal ? resize.minimumWidth / initial.width : 0,
    vertical ? resize.minimumHeight / initial.height : 0);
  const raw = 1 + (dx * vector.x + dy * vector.y) / (length * length);
  const sideHandle = horizontal !== vertical;
  const zeroBand = Math.min(crossing.distance, length / 4) / length;
  const atZero = sideHandle && Math.abs(raw) <= zeroBand;
  const side: ResizeSide = !sideHandle ? 1 : atZero ? crossing.side : raw < 0 ? -1 : 1;
  const active = (["x", "y"] as const).flatMap(axis => Math.abs(vector[axis]) < length * 1e-8
    ? [] : candidates(axis, [axis === "x" ? x : y]));
  const scaleAt = (guide: Guide) => (guide.at - anchor[guide.axis]) / vector[guide.axis];
  const guide = atZero ? undefined : nearest(active.filter(value =>
    sideHandle ? scaleAt(value) * side > zeroBand : scaleAt(value) >= minimum), held[0],
    value => (scaleAt(value) - raw) * length);
  const scaleX = initial.scaleX ?? 1;
  const scaleY = initial.scaleY ?? 1;
  const ratioScale = sideHandle && aspect !== undefined
    ? (horizontal
      ? (initial.height * scaleY * aspect.ratio) / (initial.width * scaleX)
      : (initial.width * scaleX) / (aspect.ratio * initial.height * scaleY))
    : 0;
  const ratioDistance = Math.abs(side * ratioScale - raw) * length;
  const ratioSnapped = !atZero && tolerance > 0 && ratioScale > zeroBand && ratioScale >= minimum
    && ratioDistance <= tolerance * (aspect?.held ? 1.7 : 1)
    && (aspect?.held || guide === undefined || (held.length === 0 && ratioDistance <= Math.abs(scaleAt(guide) - raw) * length));
  const proposed = atZero ? 0 : ratioSnapped ? side * ratioScale : guide === undefined ? raw : scaleAt(guide);
  const scale = sideHandle ? (crossing.commit ? side * Math.max(minimum, Math.abs(proposed)) : proposed)
    : Math.max(minimum, proposed);
  const width = horizontal ? initial.width * Math.abs(scale) : initial.width;
  const height = vertical ? initial.height * Math.abs(scale) : initial.height;
  // Solve (x, y) directly from the pinned opposite point so arbitrary scaleX/scaleY and anchorX/anchorY never drift.
  let frame: CanvasFrame;
  if (scale === 1) {
    frame = initial;
  } else {
    const nextBase: CanvasFrame = {
      ...initial,
      x: 0,
      y: 0,
      width,
      height,
      ...(side === 1 ? {} : {
        mirrored: !initial.mirrored,
        rotationZ: normalizeNleRotation((initial.rotationZ ?? 0) + (vertical ? 180 : 0)),
      }),
    };
    const pinX = side === -1 && horizontal ? x : 1 - x;
    const pinY = 1 - y;
    const pinned = canvasFramePoint(nextBase, pinX * width, pinY * height);
    frame = { ...nextBase, x: anchor.x - pinned.x, y: anchor.y - pinned.y };
  }
  const guides = ratioSnapped || guide === undefined ? [] : [guide, ...active.filter(value => value.axis !== guide.axis
    && Math.abs(anchor[value.axis] + vector[value.axis] * scale - value.at) < 1e-6)];
  return { frame, guides, side, ratioSnapped };
}
