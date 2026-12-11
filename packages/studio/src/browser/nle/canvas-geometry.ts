import { nlePicturePlacement, normalizeNleRotation, projectNlePicturePoint, type NlePictureFrame } from "@hypit/nle";
import type { NleCanvasSceneLayer } from "@hypit/nle/surface";

export type CanvasFrame = NlePictureFrame & {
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

export function isCanvasFrame25d(frame: CanvasFrame): boolean {
  return (frame.rotationX ?? 0) !== 0 || (frame.rotationY ?? 0) !== 0;
}

export function canvasFrameProjectedQuad(frame: CanvasFrame): readonly { readonly x: number; readonly y: number }[] {
  const unmirrored = { ...frame, mirrored: false };
  return [
    projectNlePicturePoint(unmirrored, 0, 0),
    projectNlePicturePoint(unmirrored, frame.width, 0),
    projectNlePicturePoint(unmirrored, frame.width, frame.height),
    projectNlePicturePoint(unmirrored, 0, frame.height),
  ];
}
export type Resize = Exclude<NleCanvasSceneLayer["affordances"]["resize"], false>;
export type Handle = Resize["handles"][number];
export type CanvasGesture = "move" | "rotate" | Handle;
type Axis = "x" | "y";
export type Guide = { readonly axis: Axis; readonly at: number; readonly fraction: number };
type ResizeSide = 1 | -1;

export function canvasFramePlacement(frame: CanvasFrame) {
  return nlePicturePlacement({ ...frame, mirrored: false });
}

const dimensions = { x: "width", y: "height" } as const;
const fractions = [0, .5, 1] as const;

export function handlePosition(handle: Handle, axis: Axis): number {
  const [near, far] = axis === "x" ? ["w", "e"] : ["n", "s"];
  return handle.includes(near) ? 0 : handle.includes(far) ? 1 : .5;
}

function handleVector(frame: CanvasFrame, handle: Handle) {
  const [cos, sin] = canvasFramePlacement(frame);
  const x = (2 * handlePosition(handle, "x") - 1) * frame.width;
  const y = (2 * handlePosition(handle, "y") - 1) * frame.height;
  return { x: cos * x - sin * y, y: sin * x + cos * y };
}

export function canvasGestureDistance(frame: CanvasFrame, gesture: CanvasGesture, dx: number, dy: number): number {
  if (gesture === "move" || gesture === "rotate") return Math.hypot(dx, dy);
  const { x, y } = handleVector(frame, gesture);
  return Math.abs((dx * x + dy * y) / Math.hypot(x, y));
}

export function canvasFramePoint(frame: CanvasFrame, x: number, y: number) {
  const [a, b, c, d, e, f] = canvasFramePlacement(frame);
  return { x: a * x + c * y + e, y: b * x + d * y + f };
}

export function canvasFrameBounds(frame: CanvasFrame): NlePictureFrame {
  const [cos, sin] = canvasFramePlacement(frame);
  const width = Math.abs(cos) * frame.width + Math.abs(sin) * frame.height;
  const height = Math.abs(sin) * frame.width + Math.abs(cos) * frame.height;
  return { x: frame.x + (frame.width - width) / 2, y: frame.y + (frame.height - height) / 2, width, height };
}

export function canvasResizeCursor(handle: Handle, rotation: number) {
  const x = handlePosition(handle, "x") - .5, y = handlePosition(handle, "y") - .5;
  const axis = Math.round((Math.atan2(y, x) * 180 / Math.PI + rotation % 180) / 45);
  return ["ew-resize", "nwse-resize", "ns-resize", "nesw-resize"][((axis % 4) + 4) % 4];
}

const coordinate = (frame: NlePictureFrame, axis: Axis, fraction: number) => frame[axis] + frame[dimensions[axis]] * fraction;

export function canvasAlignments(targets: readonly CanvasFrame[]): Readonly<Record<Axis, readonly number[]>> {
  const bounds = targets.map(canvasFrameBounds);
  const positions = (axis: Axis) => [...new Set(bounds.flatMap(target => fractions.map(fraction => coordinate(target, axis, fraction))))];
  return { x: positions("x"), y: positions("y") };
}

export function solveCanvasFrame(
  initial: CanvasFrame, gesture: Exclude<CanvasGesture, "rotate">, dx: number, dy: number, resize: Resize | false,
  targets: ReturnType<typeof canvasAlignments>, tolerance: number, held: readonly Guide[],
  crossing: { readonly side: ResizeSide; readonly distance: number; readonly commit: boolean },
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
    const bounds = canvasFrameBounds(frame);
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
  const ratioScale = sideHandle && aspect !== undefined
    ? (horizontal ? initial.height * aspect.ratio / initial.width : initial.width / aspect.ratio / initial.height) : 0;
  const ratioDistance = Math.abs(side * ratioScale - raw) * length;
  const ratioSnapped = !atZero && tolerance > 0 && ratioScale > zeroBand && ratioScale >= minimum
    && ratioDistance <= tolerance * (aspect?.held ? 1.7 : 1)
    && (aspect?.held || guide === undefined || (held.length === 0 && ratioDistance <= Math.abs(scaleAt(guide) - raw) * length));
  const proposed = atZero ? 0 : ratioSnapped ? side * ratioScale : guide === undefined ? raw : scaleAt(guide);
  const scale = sideHandle ? (crossing.commit ? side * Math.max(minimum, Math.abs(proposed)) : proposed)
    : Math.max(minimum, proposed);
  const width = horizontal ? initial.width * Math.abs(scale) : initial.width;
  const height = vertical ? initial.height * Math.abs(scale) : initial.height;
  // The centre follows the signed side of the anchor. Only the source orientation changes when the side flips.
  const frame = scale === 1 ? initial : { ...initial, x: anchor.x + vector.x * scale / 2 - width / 2,
    y: anchor.y + vector.y * scale / 2 - height / 2, width, height,
    ...(side === 1 ? {} : { mirrored: !initial.mirrored,
      rotationZ: normalizeNleRotation((initial.rotationZ ?? 0) + (vertical ? 180 : 0)) }) };
  const guides = ratioSnapped || guide === undefined ? [] : [guide, ...active.filter(value => value.axis !== guide.axis
    && Math.abs(anchor[value.axis] + vector[value.axis] * scale - value.at) < 1e-6)];
  return { frame, guides, side, ratioSnapped };
}
