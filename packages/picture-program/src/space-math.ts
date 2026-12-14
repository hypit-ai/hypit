import { PICTURE_GAUSSIAN_BLUR, type HtmlPictureOutset } from "./gpu-compositor.js";
import type { HtmlPictureRect } from "./picture-space.js";

/** Pure 2D/3D projective bounding-box, matrix, and rectangle helpers shared by Stage 2 and Stage 4. */

export type Mat4 = readonly number[];

export function emptyPicture(): HtmlPictureRect {
  return { x: 0, y: 0, width: 0, height: 0 };
}

type HomPoint = { readonly x: number; readonly y: number; readonly w: number };

export function clipNearPlane(points: readonly HomPoint[], eps: number): HomPoint[] {
  const out: HomPoint[] = [];
  for (let i = 0; i < points.length; i++) {
    const a = points[i]!;
    const b = points[(i + 1) % points.length]!;
    const inA = a.w >= eps;
    const inB = b.w >= eps;
    if (inA && inB) {
      out.push(b);
    } else if (inA && !inB) {
      const t = (eps - a.w) / (b.w - a.w);
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, w: eps });
    } else if (!inA && inB) {
      const t = (eps - a.w) / (b.w - a.w);
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, w: eps }, b);
    }
  }
  return out;
}

export function projectPicture(rect: HtmlPictureRect, m: Mat4): HtmlPictureRect {
  if (rect.width <= 0 || rect.height <= 0) return emptyPicture();
  const m0 = m[0]!, m1 = m[1]!, m3 = m[3]!;
  const m4 = m[4]!, m5 = m[5]!, m7 = m[7]!;
  const m12 = m[12]!, m13 = m[13]!, m15 = m[15]!;
  const corners: readonly (readonly [number, number])[] = [
    [rect.x, rect.y],
    [rect.x + rect.width, rect.y],
    [rect.x + rect.width, rect.y + rect.height],
    [rect.x, rect.y + rect.height],
  ];
  const points: HomPoint[] = corners.map(([x, y]) => ({
    x: m0 * x + m4 * y + m12,
    y: m1 * x + m5 * y + m13,
    w: m3 * x + m7 * y + m15,
  }));
  const clipped = clipNearPlane(points, 1e-4);
  if (clipped.length < 3) return emptyPicture();
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < clipped.length; i++) {
    const p = clipped[i]!;
    const px = p.x / p.w;
    const py = p.y / p.w;
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

export function pictureMagnification(rect: HtmlPictureRect, m: Mat4): number {
  const m0 = m[0]!, m1 = m[1]!, m3 = m[3]!;
  const m4 = m[4]!, m5 = m[5]!, m7 = m[7]!;
  const m12 = m[12]!, m13 = m[13]!, m15 = m[15]!;
  if (m3 === 0 && m7 === 0 && m15 !== 0) {
    const a = m0 / m15;
    const b = m1 / m15;
    const c = m4 / m15;
    const d = m5 / m15;
    const x = a * a + b * b;
    const y = c * c + d * d;
    const z = a * c + b * d;
    return Math.min(8, Math.max(1, Math.sqrt((x + y + Math.hypot(x - y, 2 * z)) / 2)));
  }
  const corners: readonly (readonly [number, number])[] = [
    [rect.x, rect.y],
    [rect.x + rect.width, rect.y],
    [rect.x, rect.y + rect.height],
    [rect.x + rect.width, rect.y + rect.height],
  ];
  const w = corners.map(([x, y]) => m3 * x + m7 * y + m15);
  if (w.every(v => v <= 0)) return 1;
  const minimum = Math.min(...w);
  if (minimum <= 0) return 1;
  const derivative = (a: number, b: number, c: number, p: number, q: number): number =>
    Math.max(...corners.map(([x, y]) => Math.abs(a * (m3 * x + m7 * y + m15) - (b * x + c * y + p) * q))) / (minimum * minimum);
  const dx = derivative(m0, m0, m4, m12, m3);
  const dy = derivative(m4, m0, m4, m12, m7);
  const ex = derivative(m1, m1, m5, m13, m3);
  const ey = derivative(m5, m1, m5, m13, m7);
  return Math.min(4, Math.max(1, Math.sqrt(Math.max(dx * dx + ex * ex, dy * dy + ey * ey) + Math.abs(dx * dy + ex * ey))));
}

export function mat4Identity(): number[] {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

export function isIdentityMat4(m: Mat4): boolean {
  if (m.length !== 16) return false;
  return Math.abs(m[0]! - 1) < 1e-9 && Math.abs(m[1]!) < 1e-9 && Math.abs(m[2]!) < 1e-9 && Math.abs(m[3]!) < 1e-9
    && Math.abs(m[4]!) < 1e-9 && Math.abs(m[5]! - 1) < 1e-9 && Math.abs(m[6]!) < 1e-9 && Math.abs(m[7]!) < 1e-9
    && Math.abs(m[8]!) < 1e-9 && Math.abs(m[9]!) < 1e-9 && Math.abs(m[10]! - 1) < 1e-9 && Math.abs(m[11]!) < 1e-9
    && Math.abs(m[12]!) < 1e-9 && Math.abs(m[13]!) < 1e-9 && Math.abs(m[14]!) < 1e-9 && Math.abs(m[15]! - 1) < 1e-9;
}

export function mat4Multiply(a: Mat4, b: Mat4): number[] {
  const out = new Array<number>(16);
  const a0 = a[0]!, a1 = a[1]!, a2 = a[2]!, a3 = a[3]!;
  const a4 = a[4]!, a5 = a[5]!, a6 = a[6]!, a7 = a[7]!;
  const a8 = a[8]!, a9 = a[9]!, a10 = a[10]!, a11 = a[11]!;
  const a12 = a[12]!, a13 = a[13]!, a14 = a[14]!, a15 = a[15]!;
  for (let col = 0; col < 4; col++) {
    const c = col * 4;
    const b0 = b[c]!, b1 = b[c + 1]!, b2 = b[c + 2]!, b3 = b[c + 3]!;
    out[c] = a0 * b0 + a4 * b1 + a8 * b2 + a12 * b3;
    out[c + 1] = a1 * b0 + a5 * b1 + a9 * b2 + a13 * b3;
    out[c + 2] = a2 * b0 + a6 * b1 + a10 * b2 + a14 * b3;
    out[c + 3] = a3 * b0 + a7 * b1 + a11 * b2 + a15 * b3;
  }
  return out;
}

export function mat4TranslateScale(tx: number, ty: number, sx: number, sy: number): number[] {
  return [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, 1, 0, tx, ty, 0, 1];
}

export function mat4Ortho(rx: number, ry: number, rw: number, rh: number): number[] {
  // WebGPU clip space: top-left (-1, +1) -> texture row 0, bottom-right (+1, -1) -> texture row H-1.
  const sx = 2 / rw;
  const sy = -2 / rh;
  const tx = -1 - (2 * rx) / rw;
  const ty = 1 + (2 * ry) / rh;
  return [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, 0, 0, tx, ty, 0, 1];
}

export function isAxisAligned2d(m: Mat4): boolean {
  return Math.abs(m[1]!) < 1e-6 && Math.abs(m[2]!) < 1e-6 && Math.abs(m[3]!) < 1e-6
    && Math.abs(m[4]!) < 1e-6 && Math.abs(m[6]!) < 1e-6 && Math.abs(m[7]!) < 1e-6
    && Math.abs(m[15]! - 1) < 1e-6 && m[0]! > 0 && m[5]! > 0;
}

export function isUniformAxisAligned2d(m: Mat4): boolean {
  return isAxisAligned2d(m) && Math.abs(m[0]! - m[5]!) <= Math.max(1e-4, Math.abs(m[0]!) * 1e-4);
}

export function rectContains(outer: HtmlPictureRect, inner: HtmlPictureRect): boolean {
  return inner.x >= outer.x - 1e-4 && inner.y >= outer.y - 1e-4
    && inner.x + inner.width <= outer.x + outer.width + 1e-4
    && inner.y + inner.height <= outer.y + outer.height + 1e-4;
}

export function mapAxisAlignedRect(rect: HtmlPictureRect, m: Mat4): HtmlPictureRect {
  return {
    x: rect.x * m[0]! + m[12]!,
    y: rect.y * m[5]! + m[13]!,
    width: rect.width * m[0]!,
    height: rect.height * m[5]!,
  };
}

export function unmapAxisAlignedRect(rect: HtmlPictureRect, m: Mat4): HtmlPictureRect {
  return {
    x: (rect.x - m[12]!) / m[0]!,
    y: (rect.y - m[13]!) / m[5]!,
    width: rect.width / m[0]!,
    height: rect.height / m[5]!,
  };
}

export function rectEmpty(): HtmlPictureRect {
  return { x: 0, y: 0, width: 0, height: 0 };
}

export function rectUnion(rects: readonly (HtmlPictureRect | null | undefined)[]): HtmlPictureRect {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let count = 0;
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    if (!r || r.width <= 0 || r.height <= 0) continue;
    count += 1;
    if (r.x < minX) minX = r.x;
    if (r.y < minY) minY = r.y;
    if (r.x + r.width > maxX) maxX = r.x + r.width;
    if (r.y + r.height > maxY) maxY = r.y + r.height;
  }
  return count > 0 ? { x: minX, y: minY, width: maxX - minX, height: maxY - minY } : rectEmpty();
}

export function rectIntersect(a: HtmlPictureRect | null | undefined, b: HtmlPictureRect | null | undefined): HtmlPictureRect {
  if (!a || !b || a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return rectEmpty();
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.width, b.x + b.width) - x;
  const h = Math.min(a.y + a.height, b.y + b.height) - y;
  return w > 0 && h > 0 ? { x, y, width: w, height: h } : rectEmpty();
}

export function rectExpand(rect: HtmlPictureRect, outset: HtmlPictureOutset | null | undefined): HtmlPictureRect {
  if (!outset || rect.width <= 0 || rect.height <= 0) return rect;
  return {
    x: rect.x - (outset.left || 0),
    y: rect.y - (outset.top || 0),
    width: rect.width + (outset.left || 0) + (outset.right || 0),
    height: rect.height + (outset.top || 0) + (outset.bottom || 0),
  };
}

export function rectExpandUniform(rect: HtmlPictureRect, margin: number): HtmlPictureRect {
  if (!(margin > 0) || rect.width <= 0 || rect.height <= 0) return rect;
  return {
    x: rect.x - margin,
    y: rect.y - margin,
    width: rect.width + margin * 2,
    height: rect.height + margin * 2,
  };
}

export function rectShift(rect: HtmlPictureRect, dx: number, dy: number): HtmlPictureRect {
  if ((dx === 0 && dy === 0) || rect.width <= 0 || rect.height <= 0) return rect;
  return { x: rect.x + dx, y: rect.y + dy, width: rect.width, height: rect.height };
}

export function rectApproxEqual(a: HtmlPictureRect, b: HtmlPictureRect): boolean {
  return Math.abs(a.x - b.x) < 1e-3 && Math.abs(a.y - b.y) < 1e-3
    && Math.abs(a.width - b.width) < 1e-3 && Math.abs(a.height - b.height) < 1e-3;
}

/** Conservative Gaussian filter support margin (in local picture coordinates) for a given blur/feather radius. */
export function gaussianSupportMargin(radius: number): number {
  if (!(radius > PICTURE_GAUSSIAN_BLUR.zeroEpsilon)) return 0;
  return Math.ceil(radius * PICTURE_GAUSSIAN_BLUR.sigmaRatio * PICTURE_GAUSSIAN_BLUR.supportSigmaMultiplier) + 1;
}
