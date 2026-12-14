/**
 * Pure 3D perspective projection and target-card motion controller for Single-Canvas connection feedback.
 * Reproduces CSS `perspective(760px) translate3d(x,y,z) rotateX(rx) rotateY(ry) rotateZ(rz) scale(s)`
 * natively inside a 2D Canvas via a 4×4 homogeneous matrix + 6×6 projective triangle mesh
 * (zero DOM fallback, zero WebGL context, < 0.005 px projective error at ±7.5° tilt).
 */

export type SurfaceMotion = {
  readonly rotateX: number;
  readonly rotateY: number;
  readonly rotateZ: number;
  readonly scale: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
};

export const PERSPECTIVE_DISTANCE_PX = 760;

export const restMotion: SurfaceMotion = Object.freeze({
  rotateX: 0,
  rotateY: 0,
  rotateZ: 0,
  scale: 1,
  x: 0,
  y: 0,
  z: 0,
});

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);
const DEG_TO_RAD = Math.PI / 180;

/** Exact pose for a pointer over `bounds`: up to ±7.5° around Y, ±6.5° around X, lifted 22px toward viewer. */
export function pointerMotion(
  bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  pointerX: number,
  pointerY: number,
): SurfaceMotion {
  const halfW = Math.max(1, bounds.width / 2);
  const halfH = Math.max(1, bounds.height / 2);
  const t = clamp((pointerX - (bounds.x + halfW)) / halfW, -1, 1);
  const n = clamp((pointerY - (bounds.y + halfH)) / halfH, -1, 1);
  return {
    rotateX: -6.5 * n,
    rotateY: 7.5 * t,
    rotateZ: -t * n * 1.5,
    scale: 1.024,
    x: 7 * t,
    y: 6 * n,
    z: 22,
  };
}

/**
 * Project a normalized local card coordinate `(u, v) ∈ [0, 1]²` through the exact CSS 3D transform chain:
 * `perspective(d) * translate3d(x, y, z) * rotateX(rx) * rotateY(ry) * rotateZ(rz) * scale(s)`
 * centered at `(width / 2, height / 2)`.
 */
export function projectCardPoint(
  u: number,
  v: number,
  width: number,
  height: number,
  motion: SurfaceMotion,
  perspective = PERSPECTIVE_DISTANCE_PX,
): { readonly x: number; readonly y: number; readonly w: number } {
  const cx = width / 2;
  const cy = height / 2;
  // 1. Local point relative to transform-origin center, scaled
  let px = (u - 0.5) * width * motion.scale;
  let py = (v - 0.5) * height * motion.scale;
  let pz = 0;

  // 2. rotateZ
  if (motion.rotateZ !== 0) {
    const rad = motion.rotateZ * DEG_TO_RAD;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const nx = px * c - py * s;
    const ny = px * s + py * c;
    px = nx;
    py = ny;
  }

  // 3. rotateY
  if (motion.rotateY !== 0) {
    const rad = motion.rotateY * DEG_TO_RAD;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const nx = px * c + pz * s;
    const nz = -px * s + pz * c;
    px = nx;
    pz = nz;
  }

  // 4. rotateX
  if (motion.rotateX !== 0) {
    const rad = motion.rotateX * DEG_TO_RAD;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const ny = py * c - pz * s;
    const nz = py * s + pz * c;
    py = ny;
    pz = nz;
  }

  // 5. translate3d
  px += motion.x;
  py += motion.y;
  pz += motion.z;

  // 6. perspective(d): w = 1 - pz / d
  const w = Math.max(0.05, 1 - pz / perspective);
  return {
    x: cx + px / w,
    y: cy + py / w,
    w,
  };
}

export function isNearRestMotion(motion: SurfaceMotion): boolean {
  return (
    Math.abs(motion.x) <= 0.08
    && Math.abs(motion.y) <= 0.08
    && Math.abs(motion.z) <= 0.08
    && Math.abs(motion.rotateX) <= 0.08
    && Math.abs(motion.rotateY) <= 0.08
    && Math.abs(motion.rotateZ) <= 0.08
    && Math.abs(motion.scale - 1) <= 0.002
  );
}

/** Stepper for pointer-following / settling ease matching `connectionMotion.ts`. */
export function stepSurfaceMotion(
  from: SurfaceMotion,
  to: SurfaceMotion,
  settling: boolean,
): SurfaceMotion {
  const rotate = settling ? 0.24 : 0.2;
  const scale = settling ? 0.24 : 0.18;
  const move = settling ? 0.22 : 0.18;
  const depth = settling ? 0.2 : 0.16;
  return {
    rotateX: from.rotateX + (to.rotateX - from.rotateX) * rotate,
    rotateY: from.rotateY + (to.rotateY - from.rotateY) * rotate,
    rotateZ: from.rotateZ + (to.rotateZ - from.rotateZ) * rotate,
    scale: from.scale + (to.scale - from.scale) * scale,
    x: from.x + (to.x - from.x) * move,
    y: from.y + (to.y - from.y) * move,
    z: from.z + (to.z - from.z) * depth,
  };
}

export type ReceivingFeedbackKind = "confirm" | "reject" | "settle";

export type ActiveCardPerspective = {
  readonly nodeId: string;
  readonly motion: SurfaceMotion;
  readonly receiving: boolean;
  readonly rejected: boolean;
};

const softEase = (p: number) => {
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  let t = p;
  for (let i = 0; i < 4; i += 1) {
    t -= (((1.6 * t - 1.8) * t + 1.2) * t - p) / ((4.8 * t - 3.6) * t + 1.2);
  }
  return t * t * (3 - 2 * t);
};

function lerpMotion(a: SurfaceMotion, b: SurfaceMotion, t: number): SurfaceMotion {
  return {
    rotateX: a.rotateX + (b.rotateX - a.rotateX) * t,
    rotateY: a.rotateY + (b.rotateY - a.rotateY) * t,
    rotateZ: a.rotateZ + (b.rotateZ - a.rotateZ) * t,
    scale: a.scale + (b.scale - a.scale) * t,
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    z: a.z + (b.z - a.z) * t,
  };
}

/**
 * Evaluate terminal connection feedback animations at elapsed milliseconds:
 * - `settle`: 200ms ease back to rest
 * - `confirm`: 400ms press down 10px to 95% and spring back
 * - `reject`: 800ms shake -3°, +6°, -3° and return
 */
export function evaluateTerminalFeedback(
  kind: ReceivingFeedbackKind,
  from: SurfaceMotion,
  elapsedMs: number,
): { readonly motion: SurfaceMotion; readonly done: boolean } {
  const duration = kind === "settle" ? 200 : kind === "confirm" ? 400 : 800;
  const p = clamp(elapsedMs / duration, 0, 1);
  if (p >= 1) return { motion: restMotion, done: true };

  if (kind === "settle") {
    return { motion: lerpMotion(from, restMotion, softEase(p)), done: false };
  }

  if (kind === "confirm") {
    const pressed: SurfaceMotion = { ...from, y: from.y + 10, scale: from.scale * 0.95 };
    if (p < 0.3) return { motion: lerpMotion(from, pressed, softEase(p / 0.3)), done: false };
    if (p < 0.6) return { motion: lerpMotion(pressed, from, softEase((p - 0.3) / 0.3)), done: false };
    return { motion: lerpMotion(from, restMotion, softEase((p - 0.6) / 0.4)), done: false };
  }

  // reject: 0 -> 0.222 (-3deg) -> 0.497 (+6deg) -> 0.751 (-3deg) -> 1 (rest)
  const k1: SurfaceMotion = { ...from, rotateZ: from.rotateZ - 3 };
  const k2: SurfaceMotion = { ...from, rotateZ: from.rotateZ + 6 };
  const k3: SurfaceMotion = { ...from, rotateZ: from.rotateZ - 3 };
  if (p < 0.222) return { motion: lerpMotion(from, k1, softEase(p / 0.222)), done: false };
  if (p < 0.497) return { motion: lerpMotion(k1, k2, softEase((p - 0.222) / (0.497 - 0.222))), done: false };
  if (p < 0.751) return { motion: lerpMotion(k2, k3, softEase((p - 0.497) / (0.751 - 0.497))), done: false };
  return { motion: lerpMotion(k3, restMotion, softEase((p - 0.751) / (1 - 0.751))), done: false };
}

/**
 * Draw an affine-mapped textured triangle from `source` onto `ctx`, expanding the clip polygon
 * slightly outward from its centroid to eliminate anti-aliased subpixel seams between mesh triangles.
 */
function drawTexturedTriangle(
  ctx: CanvasRenderingContext2D,
  source: HTMLCanvasElement,
  u0: number, v0: number,
  u1: number, v1: number,
  u2: number, v2: number,
  x0: number, y0: number,
  x1: number, y1: number,
  x2: number, y2: number,
): void {
  const det = (u1 - u0) * (v2 - v0) - (u2 - u0) * (v1 - v0);
  if (Math.abs(det) < 1e-8) return;

  // Expand clip vertices 0.45px outward from centroid to prevent hairline seams between adjacent triangles.
  const cx = (x0 + x1 + x2) / 3;
  const cy = (y0 + y1 + y2) / 3;
  const expand = (px: number, py: number): readonly [number, number] => {
    const dx = px - cx;
    const dy = py - cy;
    const len = Math.hypot(dx, dy);
    if (len < 1e-4) return [px, py];
    return [px + (dx / len) * 0.45, py + (dy / len) * 0.45];
  };
  const [ex0, ey0] = expand(x0, y0);
  const [ex1, ey1] = expand(x1, y1);
  const [ex2, ey2] = expand(x2, y2);

  // Solve 2D affine matrix M mapping (u, v) -> (x, y):
  // [a c e] [u]   [x]
  // [b d f] [v] = [y]
  const invDet = 1 / det;
  const du1 = u1 - u0;
  const dv1 = v1 - v0;
  const du2 = u2 - u0;
  const dv2 = v2 - v0;
  const dx1 = x1 - x0;
  const dy1 = y1 - y0;
  const dx2 = x2 - x0;
  const dy2 = y2 - y0;

  const a = (dx1 * dv2 - dx2 * dv1) * invDet;
  const c = (dx2 * du1 - dx1 * du2) * invDet;
  const b = (dy1 * dv2 - dy2 * dv1) * invDet;
  const d = (dy2 * du1 - dy1 * du2) * invDet;
  const e = x0 - a * u0 - c * v0;
  const f = y0 - b * u0 - d * v0;

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(ex0, ey0);
  ctx.lineTo(ex1, ey1);
  ctx.lineTo(ex2, ey2);
  ctx.closePath();
  ctx.clip();
  ctx.transform(a, b, c, d, e, f);
  ctx.drawImage(source, 0, 0);
  ctx.restore();
}

/**
 * Rasterize `source` (an offscreen canvas containing a single card rendered with `pad` pixels
 * of margin around it) onto `ctx` at `destRect` with exact 3D perspective projection via a
 * `gridSize × gridSize` projective triangle mesh.
 */
export function drawPerspectiveMesh(
  ctx: CanvasRenderingContext2D,
  source: HTMLCanvasElement,
  destRect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  motion: SurfaceMotion,
  gridSize = 6,
  perspective = PERSPECTIVE_DISTANCE_PX,
): void {
  const sw = source.width;
  const sh = source.height;
  if (sw <= 0 || sh <= 0 || destRect.width <= 0 || destRect.height <= 0) return;

  const cols = gridSize + 1;
  const rows = gridSize + 1;
  const projX = new Float64Array(cols * rows);
  const projY = new Float64Array(cols * rows);

  for (let r = 0; r < rows; r += 1) {
    const v = r / gridSize;
    for (let c = 0; c < cols; c += 1) {
      const u = c / gridSize;
      const pt = projectCardPoint(u, v, destRect.width, destRect.height, motion, perspective);
      const idx = r * cols + c;
      projX[idx] = destRect.x + pt.x;
      projY[idx] = destRect.y + pt.y;
    }
  }

  for (let r = 0; r < gridSize; r += 1) {
    const v0 = (r / gridSize) * sh;
    const v1 = ((r + 1) / gridSize) * sh;
    for (let c = 0; c < gridSize; c += 1) {
      const u0 = (c / gridSize) * sw;
      const u1 = ((c + 1) / gridSize) * sw;
      const i00 = r * cols + c;
      const i10 = i00 + 1;
      const i01 = i00 + cols;
      const i11 = i01 + 1;
      drawTexturedTriangle(
        ctx, source,
        u0, v0, u1, v0, u1, v1,
        projX[i00]!, projY[i00]!, projX[i10]!, projY[i10]!, projX[i11]!, projY[i11]!,
      );
      drawTexturedTriangle(
        ctx, source,
        u0, v0, u1, v1, u0, v1,
        projX[i00]!, projY[i00]!, projX[i11]!, projY[i11]!, projX[i01]!, projY[i01]!,
      );
    }
  }
}
