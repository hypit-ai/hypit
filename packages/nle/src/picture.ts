import type {
  NleCanvas,
  NlePictureCameraTransform,
  NlePictureCropInsets,
  NlePictureFrame,
  NlePicturePlacement,
  NlePictureRigTransform,
  NlePictureStackTransform,
  NlePictureTransform,
} from "./types.js";

/** Default anchor-centered perspective distance (logical pixels) for 2.5D Picture transforms. */
export const DEFAULT_NLE_PERSPECTIVE = 1200;
export const DEFAULT_NLE_CAMERA_NEAR = 1;
export const DEFAULT_NLE_CAMERA_FAR = 100000;

/** Pixel-exact vertical FOV (degrees) at `z = DEFAULT_NLE_PERSPECTIVE` so the `z = 0` plane projects 1:1 onto `[0, W] x [0, H]`. */
export function defaultNleCameraFov(canvasHeight: number): number {
  return (2 * Math.atan((canvasHeight * 0.5) / DEFAULT_NLE_PERSPECTIVE) * 180) / Math.PI;
}

export type NlePictureExtent = {
  readonly width: number;
  readonly height: number;
};

export type NlePictureRect = NlePictureExtent & {
  readonly x: number;
  readonly y: number;
};

export function normalizeNleRotation(degrees: number): number {
  const angle = degrees % 360;
  return angle === 0 ? 0 : angle < 0 ? (angle + 360) % 360 : angle;
}

function normalizeSignedZero(value: number): number {
  return value === 0 ? 0 : value;
}

export function normalizeNlePictureCropInsets(crop?: NlePictureCropInsets): NlePictureCropInsets {
  if (crop === undefined) return {};
  const cropLeft = crop.cropLeft === undefined || crop.cropLeft === 0 ? undefined : crop.cropLeft;
  const cropTop = crop.cropTop === undefined || crop.cropTop === 0 ? undefined : crop.cropTop;
  const cropRight = crop.cropRight === undefined || crop.cropRight === 0 ? undefined : crop.cropRight;
  const cropBottom = crop.cropBottom === undefined || crop.cropBottom === 0 ? undefined : crop.cropBottom;
  return {
    ...(cropLeft === undefined ? {} : { cropLeft }),
    ...(cropTop === undefined ? {} : { cropTop }),
    ...(cropRight === undefined ? {} : { cropRight }),
    ...(cropBottom === undefined ? {} : { cropBottom }),
  };
}

export function normalizeNlePictureFrame({
  width, height, fit, contentX, contentY, cropLeft, cropTop, cropRight, cropBottom,
}: NlePictureFrame): NlePictureFrame {
  return {
    width,
    height,
    fit,
    ...(contentX === undefined || contentX === 0.5 ? {} : { contentX: normalizeSignedZero(contentX) }),
    ...(contentY === undefined || contentY === 0.5 ? {} : { contentY: normalizeSignedZero(contentY) }),
    ...normalizeNlePictureCropInsets({
      ...(cropLeft === undefined ? {} : { cropLeft }),
      ...(cropTop === undefined ? {} : { cropTop }),
      ...(cropRight === undefined ? {} : { cropRight }),
      ...(cropBottom === undefined ? {} : { cropBottom }),
    }),
  };
}

/** Normalize a Picture Present's Stage-3 transform, returning `undefined` when identity. */
export function normalizeNlePictureTransform(transform: NlePictureTransform | undefined): NlePictureTransform | undefined {
  if (transform === undefined) return undefined;
  const x = normalizeSignedZero(transform.x ?? 0);
  const y = normalizeSignedZero(transform.y ?? 0);
  const z = normalizeSignedZero(transform.z ?? 0);
  const scaleX = transform.scaleX === undefined || transform.scaleX === 1 ? undefined : transform.scaleX;
  const scaleY = transform.scaleY === undefined || transform.scaleY === 1 ? undefined : transform.scaleY;
  const rx = normalizeSignedZero(transform.rotationX ?? 0);
  const ry = normalizeSignedZero(transform.rotationY ?? 0);
  const rz = normalizeNleRotation(transform.rotationZ ?? 0);
  const perspective = transform.perspective === undefined || transform.perspective === DEFAULT_NLE_PERSPECTIVE
    ? undefined : transform.perspective;
  const backfaceVisible = transform.backfaceVisible === false ? false : undefined;
  const mirrored = transform.mirrored === true ? true : undefined;
  const anchorX = transform.anchorX === undefined || transform.anchorX === 0.5 ? undefined : normalizeSignedZero(transform.anchorX);
  const anchorY = transform.anchorY === undefined || transform.anchorY === 0.5 ? undefined : normalizeSignedZero(transform.anchorY);
  const parent = transform.parent;
  const normalized: NlePictureTransform = {
    ...(x === 0 ? {} : { x }),
    ...(y === 0 ? {} : { y }),
    ...(z === 0 ? {} : { z }),
    ...(scaleX === undefined ? {} : { scaleX }),
    ...(scaleY === undefined ? {} : { scaleY }),
    ...(rx === 0 ? {} : { rotationX: rx }),
    ...(ry === 0 ? {} : { rotationY: ry }),
    ...(rz === 0 ? {} : { rotationZ: rz }),
    ...(perspective === undefined ? {} : { perspective }),
    ...(backfaceVisible === undefined ? {} : { backfaceVisible }),
    ...(mirrored === undefined ? {} : { mirrored }),
    ...(anchorX === undefined ? {} : { anchorX }),
    ...(anchorY === undefined ? {} : { anchorY }),
    ...(parent === undefined ? {} : { parent }),
  };
  return Object.keys(normalized).length === 0 ? undefined : normalized;
}

export function normalizeNleRigTransform({
  x, y, z, scaleX, scaleY, scaleZ, rotationX, rotationY, rotationZ, anchorX, anchorY, parent,
}: NlePictureRigTransform): NlePictureRigTransform {
  const nz = normalizeSignedZero(z ?? 0);
  const rx = normalizeSignedZero(rotationX ?? 0);
  const ry = normalizeSignedZero(rotationY ?? 0);
  const rz = normalizeNleRotation(rotationZ ?? 0);
  const ax = normalizeSignedZero(anchorX ?? 0);
  const ay = normalizeSignedZero(anchorY ?? 0);
  return {
    x: normalizeSignedZero(x),
    y: normalizeSignedZero(y),
    ...(nz === 0 ? {} : { z: nz }),
    ...(scaleX === undefined || scaleX === 1 ? {} : { scaleX }),
    ...(scaleY === undefined || scaleY === 1 ? {} : { scaleY }),
    ...(scaleZ === undefined || scaleZ === 1 ? {} : { scaleZ }),
    ...(rx === 0 ? {} : { rotationX: rx }),
    ...(ry === 0 ? {} : { rotationY: ry }),
    ...(rz === 0 ? {} : { rotationZ: rz }),
    ...(ax === 0 ? {} : { anchorX: ax }),
    ...(ay === 0 ? {} : { anchorY: ay }),
    ...(parent === undefined ? {} : { parent }),
  };
}

/** Normalize a `<stack>` container's spatial transform, returning `undefined` when identity. */
export function normalizeNleStackTransform(transform: NlePictureStackTransform | undefined): NlePictureStackTransform | undefined {
  if (transform === undefined) return undefined;
  const x = normalizeSignedZero(transform.x ?? 0);
  const y = normalizeSignedZero(transform.y ?? 0);
  const z = normalizeSignedZero(transform.z ?? 0);
  const scaleX = transform.scaleX === undefined || transform.scaleX === 1 ? undefined : transform.scaleX;
  const scaleY = transform.scaleY === undefined || transform.scaleY === 1 ? undefined : transform.scaleY;
  const scaleZ = transform.scaleZ === undefined || transform.scaleZ === 1 ? undefined : transform.scaleZ;
  const rx = normalizeSignedZero(transform.rotationX ?? 0);
  const ry = normalizeSignedZero(transform.rotationY ?? 0);
  const rz = normalizeNleRotation(transform.rotationZ ?? 0);
  const ax = normalizeSignedZero(transform.anchorX ?? 0);
  const ay = normalizeSignedZero(transform.anchorY ?? 0);
  const perspective = transform.perspective === undefined || transform.perspective === DEFAULT_NLE_PERSPECTIVE
    ? undefined : transform.perspective;
  const parent = transform.parent;
  const normalized: NlePictureStackTransform = {
    ...(x === 0 ? {} : { x }),
    ...(y === 0 ? {} : { y }),
    ...(z === 0 ? {} : { z }),
    ...(scaleX === undefined ? {} : { scaleX }),
    ...(scaleY === undefined ? {} : { scaleY }),
    ...(scaleZ === undefined ? {} : { scaleZ }),
    ...(rx === 0 ? {} : { rotationX: rx }),
    ...(ry === 0 ? {} : { rotationY: ry }),
    ...(rz === 0 ? {} : { rotationZ: rz }),
    ...(ax === 0 ? {} : { anchorX: ax }),
    ...(ay === 0 ? {} : { anchorY: ay }),
    ...(perspective === undefined ? {} : { perspective }),
    ...(parent === undefined ? {} : { parent }),
  };
  return Object.keys(normalized).length === 0 ? undefined : normalized;
}

export function normalizeNleCameraTransform({
  x, y, z, targetX, targetY, targetZ, fov, near, far, roll, rotationX, rotationY, rotationZ, parent,
}: NlePictureCameraTransform): NlePictureCameraTransform {
  const rx = normalizeSignedZero(rotationX ?? 0);
  const ry = normalizeSignedZero(rotationY ?? 0);
  const rz = normalizeNleRotation(rotationZ ?? 0);
  const rRoll = normalizeSignedZero(roll ?? 0);
  return {
    x: normalizeSignedZero(x),
    y: normalizeSignedZero(y),
    z: normalizeSignedZero(z),
    ...(targetX === undefined ? {} : { targetX: normalizeSignedZero(targetX) }),
    ...(targetY === undefined ? {} : { targetY: normalizeSignedZero(targetY) }),
    ...(targetZ === undefined ? {} : { targetZ: normalizeSignedZero(targetZ) }),
    ...(fov === undefined ? {} : { fov }),
    ...(near === undefined || near === DEFAULT_NLE_CAMERA_NEAR ? {} : { near }),
    ...(far === undefined || far === DEFAULT_NLE_CAMERA_FAR ? {} : { far }),
    ...(rRoll === 0 ? {} : { roll: rRoll }),
    ...(rx === 0 ? {} : { rotationX: rx }),
    ...(ry === 0 ? {} : { rotationY: ry }),
    ...(rz === 0 ? {} : { rotationZ: rz }),
    ...(parent === undefined ? {} : { parent }),
  };
}

/** True when the transform uses non-planar 2.5D rotation, non-zero Z, backface culling, or a parent Rig (cannot collapse to 2D affine remap). */
export function hasNlePicture25d(
  transform?: Pick<NlePictureTransform, "z" | "rotationX" | "rotationY" | "backfaceVisible" | "parent">,
): boolean {
  if (transform === undefined) return false;
  return (transform.z ?? 0) !== 0
    || (transform.rotationX ?? 0) !== 0
    || (transform.rotationY ?? 0) !== 0
    || transform.backfaceVisible === false
    || transform.parent !== undefined;
}

export function mat4Identity(): readonly number[] {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

/** Column-major 4x4 matrix product `a * b`. */
export function mat4Multiply(a: readonly number[], b: readonly number[]): readonly number[] {
  const out = new Array<number>(16);
  for (let col = 0; col < 4; col += 1) {
    const b0 = b[col * 4]!, b1 = b[col * 4 + 1]!, b2 = b[col * 4 + 2]!, b3 = b[col * 4 + 3]!;
    out[col * 4] = a[0]! * b0 + a[4]! * b1 + a[8]! * b2 + a[12]! * b3;
    out[col * 4 + 1] = a[1]! * b0 + a[5]! * b1 + a[9]! * b2 + a[13]! * b3;
    out[col * 4 + 2] = a[2]! * b0 + a[6]! * b1 + a[10]! * b2 + a[14]! * b3;
    out[col * 4 + 3] = a[3]! * b0 + a[7]! * b1 + a[11]! * b2 + a[15]! * b3;
  }
  return out;
}

/** Pure Euclidean 4x4 column-major model transform `T(x+px, y+py, z) * Rz * Ry * Rx * S(±sx, sy, 1) * T(-px, -py, 0)` (no perspective). */
export function nlePictureModel4x4(
  frame: NlePictureExtent,
  transform?: Pick<NlePictureTransform, "x" | "y" | "z" | "scaleX" | "scaleY" | "rotationX" | "rotationY" | "rotationZ" | "mirrored" | "anchorX" | "anchorY">,
): readonly number[] {
  const { width, height } = frame;
  const {
    x = 0, y = 0, z = 0, scaleX = 1, scaleY = 1,
    rotationX = 0, rotationY = 0, rotationZ = 0,
    mirrored = false, anchorX = 0.5, anchorY = 0.5,
  } = transform ?? {};
  const rx = (rotationX * Math.PI) / 180;
  const ry = (rotationY * Math.PI) / 180;
  const rz = (rotationZ * Math.PI) / 180;
  const cx = Math.cos(rx), sx = Math.sin(rx);
  const cy = Math.cos(ry), sy = Math.sin(ry);
  const cz = Math.cos(rz), sz = Math.sin(rz);
  const scx = mirrored ? -scaleX : scaleX;
  const scy = scaleY;
  const a00 = (cz * cy) * scx, a10 = (sz * cy) * scx, a20 = (-sy) * scx;
  const a01 = (cz * sy * sx - sz * cx) * scy, a11 = (sz * sy * sx + cz * cx) * scy, a21 = (cy * sx) * scy;
  const a02 = cz * sy * cx + sz * sx, a12 = sz * sy * cx - cz * sx, a22 = cy * cx;
  const px = width * anchorX, py = height * anchorY;
  const tx = x + px, ty = y + py;
  return [
    a00, a10, a20, 0,
    a01, a11, a21, 0,
    a02, a12, a22, 0,
    tx - a00 * px - a01 * py, ty - a10 * px - a11 * py, z - a20 * px - a21 * py, 1,
  ];
}

/** Pure Euclidean 4x4 column-major Null Rig / Stack transform `T(x, y, z) * Rz * Ry * Rx * S(sx, sy, sz) * T(-ax, -ay, 0)`. */
export function nleRigTransform4x4({
  x = 0, y = 0, z = 0, scaleX = 1, scaleY = 1, scaleZ = 1,
  rotationX = 0, rotationY = 0, rotationZ = 0,
  anchorX = 0, anchorY = 0,
}: Omit<NlePictureRigTransform, "x" | "y"> & { readonly x?: number; readonly y?: number }): readonly number[] {
  const rx = (rotationX * Math.PI) / 180;
  const ry = (rotationY * Math.PI) / 180;
  const rz = (rotationZ * Math.PI) / 180;
  const cx = Math.cos(rx), sx = Math.sin(rx);
  const cy = Math.cos(ry), sy = Math.sin(ry);
  const cz = Math.cos(rz), sz = Math.sin(rz);
  const a00 = (cz * cy) * scaleX, a10 = (sz * cy) * scaleX, a20 = (-sy) * scaleX;
  const a01 = (cz * sy * sx - sz * cx) * scaleY, a11 = (sz * sy * sx + cz * cx) * scaleY, a21 = (cy * sx) * scaleY;
  const a02 = (cz * sy * cx + sz * sx) * scaleZ, a12 = (sz * sy * cx - cz * sx) * scaleZ, a22 = (cy * cx) * scaleZ;
  return [
    a00, a10, a20, 0,
    a01, a11, a21, 0,
    a02, a12, a22, 0,
    x - a00 * anchorX - a01 * anchorY,
    y - a10 * anchorX - a11 * anchorY,
    z - a20 * anchorX - a21 * anchorY,
    1,
  ];
}

/**
 * Project a pure Euclidean 4x4 model matrix into 2.5D Composition coordinates using perspective centered at `canvas`.
 * Returns `model` unchanged when the matrix is purely planar 2D (`z == 0` and no X/Y tilt).
 */
export function nleProject25dAboutCenter(
  model: readonly number[],
  canvas: NleCanvas,
  perspective = DEFAULT_NLE_PERSPECTIVE,
): readonly number[] {
  if (Math.abs(model[2]!) <= 1e-9 && Math.abs(model[6]!) <= 1e-9 && Math.abs(model[14]!) <= 1e-9) {
    return model;
  }
  const cx = canvas.width * 0.5;
  const cy = canvas.height * 0.5;
  const k = -1 / Math.max(1, perspective);
  // T(cx, cy, 0) * P(perspective) * T(-cx, -cy, 0) * model
  const p = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    cx * k, cy * k, 1, k,
    0, 0, 0, 1,
  ];
  return mat4Multiply(p, model);
}

/** Analytical front/back-facing test for a flat 2.5D card (canvas-centered eye when `z !== 0` with `frame` + `canvas`, anchor-centered otherwise). */
export function isNlePictureBackfaceCulled(
  transform?: Pick<
    NlePictureTransform,
    "x" | "y" | "z" | "scaleX" | "scaleY" | "rotationX" | "rotationY" | "rotationZ" | "perspective" | "backfaceVisible" | "mirrored" | "anchorX" | "anchorY"
  >,
  frame?: NlePictureExtent,
  canvas?: NleCanvas,
): boolean {
  if (transform === undefined || transform.backfaceVisible !== false) return false;
  if ((transform.z ?? 0) !== 0 && frame !== undefined && canvas !== undefined) {
    const world = nlePictureModel4x4(frame, transform);
    const sign = transform.mirrored ? -1 : 1;
    const e0x = world[0]! * sign, e0y = world[1]! * sign, e0z = world[2]! * sign;
    const e1x = world[4]!, e1y = world[5]!, e1z = world[6]!;
    const nx = e0y * e1z - e0z * e1y;
    const ny = e0z * e1x - e0x * e1z;
    const nz = e0x * e1y - e0y * e1x;
    const px = frame.width * (transform.anchorX ?? 0.5);
    const py = frame.height * (transform.anchorY ?? 0.5);
    const cpx = world[0]! * px + world[4]! * py + world[12]!;
    const cpy = world[1]! * px + world[5]! * py + world[13]!;
    const cpz = world[2]! * px + world[6]! * py + world[14]!;
    const persp = Math.max(1, transform.perspective ?? DEFAULT_NLE_PERSPECTIVE);
    const vx = canvas.width * 0.5 - cpx;
    const vy = canvas.height * 0.5 - cpy;
    const vz = persp - cpz;
    const nLen = Math.hypot(nx, ny, nz);
    const vLen = Math.hypot(vx, vy, vz);
    return nLen <= 1e-12 || nx * vx + ny * vy + nz * vz <= 1e-6 * nLen * vLen;
  }
  const rx = ((transform.rotationX ?? 0) * Math.PI) / 180;
  const ry = ((transform.rotationY ?? 0) * Math.PI) / 180;
  return Math.cos(rx) * Math.cos(ry) <= 1e-6;
}

/** Item-local to parent Composition 2D affine coordinates, in CSS and SVG matrix order. */
export function nlePicturePlacement(
  frame: NlePictureExtent,
  transform?: Pick<NlePictureTransform, "x" | "y" | "scaleX" | "scaleY" | "rotationZ" | "mirrored" | "anchorX" | "anchorY">,
): readonly [number, number, number, number, number, number] {
  const { width, height } = frame;
  const {
    x = 0, y = 0, scaleX = 1, scaleY = 1, rotationZ = 0, mirrored = false, anchorX = 0.5, anchorY = 0.5,
  } = transform ?? {};
  const angle = normalizeNleRotation(rotationZ) * Math.PI / 180;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const a = (mirrored ? -cos : cos) * scaleX;
  const b = (mirrored ? -sin : sin) * scaleX;
  const c = -sin * scaleY;
  const d = cos * scaleY;
  const px = width * anchorX, py = height * anchorY;
  return [a, b, c, d, x + px - a * px - c * py, y + py - b * px - d * py];
}

/**
 * Column-major 4x4 projective transform from Item-local coordinates to parent Composition space:
 * `T(x + px, y + py) * P(perspective) * Rz * Ry * Rx * S(mirrored ? -sx : sx, sy, 1) * T(-px, -py)`.
 * Reduces identically to 2D affine `nlePicturePlacement` when `rotationX === 0` and `rotationY === 0`.
 */
export function nlePictureTransform4x4(
  frame: NlePictureExtent,
  transform?: Pick<NlePictureTransform, "x" | "y" | "scaleX" | "scaleY" | "rotationX" | "rotationY" | "rotationZ" | "perspective" | "mirrored" | "anchorX" | "anchorY">,
): readonly number[] {
  const { width, height } = frame;
  const {
    x = 0, y = 0, scaleX = 1, scaleY = 1,
    rotationX = 0, rotationY = 0, rotationZ = 0,
    perspective = DEFAULT_NLE_PERSPECTIVE, mirrored = false, anchorX = 0.5, anchorY = 0.5,
  } = transform ?? {};
  const rx = (rotationX * Math.PI) / 180;
  const ry = (rotationY * Math.PI) / 180;
  const rz = (rotationZ * Math.PI) / 180;
  const cx = Math.cos(rx), sx = Math.sin(rx);
  const cy = Math.cos(ry), sy = Math.sin(ry);
  const cz = Math.cos(rz), sz = Math.sin(rz);
  const scx = mirrored ? -scaleX : scaleX;
  const scy = scaleY;

  // R = Rz * Ry * Rx, scaled on columns 0..1
  const a00 = (cz * cy) * scx;
  const a10 = (sz * cy) * scx;
  const a20 = (-sy) * scx;

  const a01 = (cz * sy * sx - sz * cx) * scy;
  const a11 = (sz * sy * sx + cz * cx) * scy;
  const a21 = (cy * sx) * scy;

  const a02 = cz * sy * cx + sz * sx;
  const a12 = sz * sy * cx - cz * sx;
  const a22 = cy * cx;

  const px = width * anchorX, py = height * anchorY;
  const tx = x + px, ty = y + py;
  const b03 = -a00 * px - a01 * py;
  const b13 = -a10 * px - a11 * py;
  const b23 = -a20 * px - a21 * py;

  const k = -1 / Math.max(1, perspective);
  const c30 = k * a20;
  const c31 = k * a21;
  const c32 = k * a22;
  const c33 = 1 + k * b23;

  return [
    a00 + tx * c30, a10 + ty * c30, a20, c30,
    a01 + tx * c31, a11 + ty * c31, a21, c31,
    a02 + tx * c32, a12 + ty * c32, a22, c32,
    b03 + tx * c33, b13 + ty * c33, b23, c33,
  ];
}

/**
 * Project one Item-local point `(u, v)` into parent Composition coordinates using the compiler-isomorphic
 * 2.5D transform matrix (canvas-centered perspective when `z !== 0` and `canvas` is supplied, anchor-centered otherwise).
 */
export function projectNlePicturePoint(
  frame: NlePictureExtent,
  transform: Pick<NlePictureTransform, "x" | "y" | "z" | "scaleX" | "scaleY" | "rotationX" | "rotationY" | "rotationZ" | "perspective" | "mirrored" | "anchorX" | "anchorY"> | undefined,
  u: number,
  v: number,
  canvas?: NleCanvas,
): { readonly x: number; readonly y: number; readonly w: number } {
  const m = (transform?.z ?? 0) !== 0 && canvas !== undefined
    ? nleProject25dAboutCenter(
        nlePictureModel4x4(frame, transform),
        canvas,
        transform?.perspective ?? DEFAULT_NLE_PERSPECTIVE,
      )
    : nlePictureTransform4x4(frame, transform);
  const w = m[3]! * u + m[7]! * v + m[15]!;
  const safeW = Math.abs(w) < 1e-4 ? (w < 0 ? -1e-4 : 1e-4) : w;
  return {
    x: (m[0]! * u + m[4]! * v + m[12]!) / safeW,
    y: (m[1]! * u + m[5]! * v + m[13]!) / safeW,
    w,
  };
}

function assertExtent(value: NlePictureExtent, label: string): void {
  if (!Number.isFinite(value.width) || value.width <= 0
    || !Number.isFinite(value.height) || value.height <= 0) {
    throw new Error(`${label} must have a finite positive extent.`);
  }
}

/** Resolve the Source rectangle in Item-local frame coordinates `[0, frame.width] x [0, frame.height]`. */
export function fitNlePictureContent(
  frame: Pick<NlePictureFrame, "width" | "height" | "fit" | "contentX" | "contentY">,
  source: NlePictureExtent,
): NlePictureRect {
  assertExtent(frame, "NLE Picture frame");
  assertExtent(source, "NLE Picture source");
  let width = frame.width;
  let height = frame.height;
  if (frame.fit !== "fill") {
    const scale = frame.fit === "contain"
      ? Math.min(frame.width / source.width, frame.height / source.height)
      : Math.max(frame.width / source.width, frame.height / source.height);
    width = source.width * scale;
    height = source.height * scale;
  }
  return {
    x: (frame.width - width) * (frame.contentX ?? 0.5),
    y: (frame.height - height) * (frame.contentY ?? 0.5),
    width,
    height,
  };
}

/** Resolve authored crop insets in the original source coordinate system. */
export function cropNlePictureSource(source: NlePictureRect, crop?: NlePictureCropInsets): NlePictureRect {
  const { cropLeft = 0, cropTop = 0, cropRight = 0, cropBottom = 0 } = crop ?? {};
  if (cropLeft === 0 && cropTop === 0 && cropRight === 0 && cropBottom === 0) return source;
  const x = source.x + cropLeft * source.width;
  const y = source.y + cropTop * source.height;
  return {
    x, y,
    width: (1 - cropRight) * source.width - (x - source.x),
    height: (1 - cropBottom) * source.height - (y - source.y),
  };
}

/** Create a centred Stage-1 frame + optional Stage-3 offset preserving the selected Source aspect inside the Composition canvas. */
export function centeredNlePicturePlacement(
  canvas: NleCanvas,
  source: NlePictureExtent,
  crop?: NlePictureCropInsets,
): NlePicturePlacement {
  const content = fitNlePictureContent({
    width: canvas.width,
    height: canvas.height,
    fit: "contain",
  }, cropNlePictureSource({ x: 0, y: 0, width: source.width, height: source.height }, crop));
  const frame = normalizeNlePictureFrame({
    width: content.width,
    height: content.height,
    fit: "fill",
    ...normalizeNlePictureCropInsets(crop),
  });
  const transform = normalizeNlePictureTransform({ x: content.x, y: content.y });
  return transform === undefined ? { frame } : { frame, transform };
}
