/**
 * Pure 3D perspective projection math and target-card motion curves for Canvas connection feedback.
 * Reproduces CSS `perspective(760px) translate3d(x,y,z) rotateX(rx) rotateY(ry) rotateZ(rz) scale(s)`.
 */
import { softEase, type WorldRect } from "./geometry.js";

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

/** Target pose for pointer over `bounds`: ±7.5° Y, ±6.5° X, lifted 22px toward viewer. */
export function pointerMotion(bounds: WorldRect, pointerX: number, pointerY: number): SurfaceMotion {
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
 * Project normalized local card coordinates `(u, v) in [0, 1]^2` through:
 * `perspective(d) * translate3d(x, y, z) * rotateX(rx) * rotateY(ry) * rotateZ(rz) * scale(s)`.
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
  let px = (u - 0.5) * width * motion.scale;
  let py = (v - 0.5) * height * motion.scale;
  let pz = 0;

  if (motion.rotateZ !== 0) {
    const rad = motion.rotateZ * DEG_TO_RAD;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const nx = px * c - py * s;
    const ny = px * s + py * c;
    px = nx;
    py = ny;
  }

  if (motion.rotateY !== 0) {
    const rad = motion.rotateY * DEG_TO_RAD;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const nx = px * c + pz * s;
    const nz = -px * s + pz * c;
    px = nx;
    pz = nz;
  }

  if (motion.rotateX !== 0) {
    const rad = motion.rotateX * DEG_TO_RAD;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const ny = py * c - pz * s;
    const nz = py * s + pz * c;
    py = ny;
    pz = nz;
  }

  px += motion.x;
  py += motion.y;
  pz += motion.z;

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

export function stepSurfaceMotion(from: SurfaceMotion, to: SurfaceMotion, settling: boolean): SurfaceMotion {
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

  const k1: SurfaceMotion = { ...from, rotateZ: from.rotateZ - 3 };
  const k2: SurfaceMotion = { ...from, rotateZ: from.rotateZ + 6 };
  const k3: SurfaceMotion = { ...from, rotateZ: from.rotateZ - 3 };
  if (p < 0.222) return { motion: lerpMotion(from, k1, softEase(p / 0.222)), done: false };
  if (p < 0.497) return { motion: lerpMotion(k1, k2, softEase((p - 0.222) / (0.497 - 0.222))), done: false };
  if (p < 0.751) return { motion: lerpMotion(k2, k3, softEase((p - 0.497) / (0.751 - 0.497))), done: false };
  return { motion: lerpMotion(k3, restMotion, softEase((p - 0.751) / (1 - 0.751))), done: false };
}
