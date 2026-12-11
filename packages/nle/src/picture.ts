import type { NleCanvas, NlePictureCrop, NlePictureLayout } from "./types.js";

/** Default anchor-centered perspective distance (logical pixels) for 2.5D Picture layouts. */
export const DEFAULT_NLE_PERSPECTIVE = 1200;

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

export function normalizeNlePictureLayout({
  scaleX, scaleY, rotationX, rotationY, rotationZ, perspective, backfaceVisible, mirrored, anchorX, anchorY, ...layout
}: NlePictureLayout): NlePictureLayout {
  const rx = normalizeSignedZero(rotationX ?? 0);
  const ry = normalizeSignedZero(rotationY ?? 0);
  const rz = normalizeNleRotation(rotationZ ?? 0);
  return {
    ...layout,
    ...(scaleX === undefined || scaleX === 1 ? {} : { scaleX }),
    ...(scaleY === undefined || scaleY === 1 ? {} : { scaleY }),
    ...(rx === 0 ? {} : { rotationX: rx }),
    ...(ry === 0 ? {} : { rotationY: ry }),
    ...(rz === 0 ? {} : { rotationZ: rz }),
    ...(perspective === undefined || perspective === DEFAULT_NLE_PERSPECTIVE ? {} : { perspective }),
    ...(backfaceVisible === false ? { backfaceVisible: false } : {}),
    ...(mirrored === true ? { mirrored } : {}),
    ...(anchorX === undefined || anchorX === 0.5 ? {} : { anchorX }),
    ...(anchorY === undefined || anchorY === 0.5 ? {} : { anchorY }),
  };
}

/** True when the layout uses non-planar 2.5D rotation or backface culling (cannot collapse to 2D affine remap). */
export function hasNlePicture25d(
  layout: Pick<NlePictureLayout, "rotationX" | "rotationY" | "backfaceVisible">,
): boolean {
  return (layout.rotationX ?? 0) !== 0 || (layout.rotationY ?? 0) !== 0 || layout.backfaceVisible === false;
}

/** Analytical front/back-facing test for a flat 2.5D card under anchor-centered perspective (ignores texture mirroring). */
export function isNlePictureBackfaceCulled(
  layout: Pick<NlePictureLayout, "rotationX" | "rotationY" | "backfaceVisible">,
): boolean {
  if (layout.backfaceVisible !== false) return false;
  const rx = ((layout.rotationX ?? 0) * Math.PI) / 180;
  const ry = ((layout.rotationY ?? 0) * Math.PI) / 180;
  return Math.cos(rx) * Math.cos(ry) <= 1e-6;
}

/** Item-local to parent Composition 2D affine coordinates, in CSS and SVG matrix order. */
export function nlePicturePlacement({ x, y, width, height, scaleX = 1, scaleY = 1, rotationZ = 0, mirrored = false, anchorX = 0.5, anchorY = 0.5 }:
  NlePictureRect & Pick<NlePictureLayout, "scaleX" | "scaleY" | "rotationZ" | "mirrored" | "anchorX" | "anchorY">): readonly [number, number, number, number, number, number] {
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
export function nlePictureTransform4x4({
  x, y, width, height, scaleX = 1, scaleY = 1,
  rotationX = 0, rotationY = 0, rotationZ = 0,
  perspective = DEFAULT_NLE_PERSPECTIVE, mirrored = false, anchorX = 0.5, anchorY = 0.5,
}: NlePictureRect & Pick<NlePictureLayout, "scaleX" | "scaleY" | "rotationX" | "rotationY" | "rotationZ" | "perspective" | "mirrored" | "anchorX" | "anchorY">): readonly number[] {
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

/** Project one Item-local point `(u, v)` into parent Composition coordinates using the 2.5D layout matrix. */
export function projectNlePicturePoint(
  layout: NlePictureRect & Pick<NlePictureLayout, "scaleX" | "scaleY" | "rotationX" | "rotationY" | "rotationZ" | "perspective" | "mirrored" | "anchorX" | "anchorY">,
  u: number,
  v: number,
): { readonly x: number; readonly y: number; readonly w: number } {
  const m = nlePictureTransform4x4(layout);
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

/** Resolve the Source rectangle in one authored Item frame. */
export function fitNlePictureContent(
  layout: NlePictureLayout,
  source: NlePictureExtent,
): NlePictureRect {
  assertExtent(layout, "NLE Picture frame");
  assertExtent(source, "NLE Picture source");
  let width = layout.width;
  let height = layout.height;
  if (layout.fit !== "fill") {
    const scale = layout.fit === "contain"
      ? Math.min(layout.width / source.width, layout.height / source.height)
      : Math.max(layout.width / source.width, layout.height / source.height);
    width = source.width * scale;
    height = source.height * scale;
  }
  return {
    x: layout.x + (layout.width - width) * (layout.contentX ?? 0.5),
    y: layout.y + (layout.height - height) * (layout.contentY ?? 0.5),
    width,
    height,
  };
}

/** Resolve an authored crop in the original source coordinate system. */
export function cropNlePictureSource(source: NlePictureRect, crop?: NlePictureCrop): NlePictureRect {
  const { left = 0, top = 0, right = 0, bottom = 0 } = crop ?? {};
  if (left === 0 && top === 0 && right === 0 && bottom === 0) return source;
  const x = source.x + left * source.width;
  const y = source.y + top * source.height;
  return {
    x, y,
    width: (1 - right) * source.width - (x - source.x),
    height: (1 - bottom) * source.height - (y - source.y),
  };
}

/** Create a centred frame preserving the selected Source aspect inside the Composition canvas. */
export function centeredNlePictureLayout(
  canvas: NleCanvas,
  source: NlePictureExtent,
  crop?: NlePictureCrop,
): NlePictureLayout {
  const content = fitNlePictureContent({
    x: 0,
    y: 0,
    width: canvas.width,
    height: canvas.height,
    fit: "contain",
  }, cropNlePictureSource({ x: 0, y: 0, width: source.width, height: source.height }, crop));
  return { ...content, fit: "fill" };
}
