import {
  DEFAULT_PICTURE_PERSPECTIVE,
  composeRigModel4x4,
  composeSurfaceModel4x4,
  isSurfaceBackfaceCulled,
  mat4Identity,
  mat4Multiply,
  project25dAboutCanvasCenter,
  projectSurfacePoint25d,
} from "@hypit/picture-program";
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

/** Default canvas-centered perspective distance (logical pixels) for 2.5D Picture transforms. */
export const DEFAULT_NLE_PERSPECTIVE = DEFAULT_PICTURE_PERSPECTIVE;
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

export { mat4Identity, mat4Multiply };

/** Pure Euclidean 4x4 column-major model transform `T(x+px, y+py, z) * Rz * Ry * Rx * S(±sx, sy, 1) * T(-px, -py, 0)` (no perspective). */
export function nlePictureModel4x4(
  frame: NlePictureExtent,
  transform?: Pick<NlePictureTransform, "x" | "y" | "z" | "scaleX" | "scaleY" | "rotationX" | "rotationY" | "rotationZ" | "mirrored" | "anchorX" | "anchorY">,
): readonly number[] {
  return composeSurfaceModel4x4(frame, transform);
}

/** Pure Euclidean 4x4 column-major Null Rig / Stack transform `T(x, y, z) * Rz * Ry * Rx * S(sx, sy, sz) * T(-ax, -ay, 0)`. */
export function nleRigTransform4x4(
  transform: Omit<NlePictureRigTransform, "x" | "y"> & { readonly x?: number; readonly y?: number },
): readonly number[] {
  return composeRigModel4x4(transform);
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
  return project25dAboutCanvasCenter(model, canvas, perspective);
}

/** Analytical view-vector front/back-facing test for a flat 2.5D card using canvas-centered eye `[canvas.width/2, canvas.height/2, perspective]` (D3). */
export function isNlePictureBackfaceCulled(
  transform: Pick<
    NlePictureTransform,
    "x" | "y" | "z" | "scaleX" | "scaleY" | "rotationX" | "rotationY" | "rotationZ" | "perspective" | "backfaceVisible" | "mirrored" | "anchorX" | "anchorY"
  > | undefined,
  frame: NlePictureExtent,
  canvas: NleCanvas,
): boolean {
  if (transform === undefined || transform.backfaceVisible !== false) return false;
  const world = composeSurfaceModel4x4(frame, transform);
  const px = frame.width * (transform.anchorX ?? 0.5);
  const py = frame.height * (transform.anchorY ?? 0.5);
  const persp = Math.max(1, transform.perspective ?? DEFAULT_NLE_PERSPECTIVE);
  return isSurfaceBackfaceCulled(
    world,
    [px, py],
    [canvas.width * 0.5, canvas.height * 0.5, persp],
    Boolean(transform.mirrored),
  );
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
 * Project one Item-local point `(u, v)` into parent Composition coordinates using the compiler-isomorphic
 * canvas-centered 2.5D transform matrix (D3).
 */
export function projectNlePicturePoint(
  frame: NlePictureExtent,
  transform: Pick<NlePictureTransform, "x" | "y" | "z" | "scaleX" | "scaleY" | "rotationX" | "rotationY" | "rotationZ" | "perspective" | "mirrored" | "anchorX" | "anchorY"> | undefined,
  u: number,
  v: number,
  canvas: NleCanvas,
): { readonly x: number; readonly y: number; readonly w: number } {
  return projectSurfacePoint25d(frame, transform, canvas, u, v);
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
