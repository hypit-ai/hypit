import {
  compareRational,
  parseExactRationalWire,
  rational,
  type ExactRationalWire,
  type Rational,
} from "@hypit/temporal/algebra";
import type { PictureAnimatedTrack, PictureAnimatedValue, PicturePointProjection3d } from "./gpu-compositor.js";
import { mat4Identity, mat4Multiply, type Mat4 } from "./space-math.js";

/**
 * Single authoritative zero-DOM / zero-WebGPU 2.5D & 3D transform, Rig chain, Camera,
 * view-vector backface culling, and 3D->2D point projection math kernel.
 *
 * Shared identically by Stage 2 NLE lowering, Stage 1 layout inspection, Studio canvas overlays,
 * and Stage 3 WebGPU compositor built-in evaluators.
 *
 * Decision D3: ALL 2.5D/3D items use canvas-centered perspective (`project25dAboutCanvasCenter`)
 * and view-vector backface culling (`isSurfaceBackfaceCulled`) regardless of `z === 0` vs `z !== 0`,
 * guaranteeing smooth C^infinity continuity when crossing `z = 0` and reducing identically to 2D
 * affine transforms whenever a model matrix is planar.
 */

export const DEFAULT_PICTURE_PERSPECTIVE = 1200;

export type Vec3 = readonly [number, number, number];

export type CanvasExtent = {
  readonly width: number;
  readonly height: number;
};

export type RigTransformParams = {
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
  readonly scaleX?: number;
  readonly scaleY?: number;
  readonly scaleZ?: number;
  readonly rotationX?: number;
  readonly rotationY?: number;
  readonly rotationZ?: number;
  readonly anchorX?: number;
  readonly anchorY?: number;
};

export type SurfaceTransformParams = {
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
  readonly scaleX?: number;
  readonly scaleY?: number;
  readonly rotationX?: number;
  readonly rotationY?: number;
  readonly rotationZ?: number;
  readonly perspective?: number;
  readonly backfaceVisible?: boolean;
  readonly mirrored?: boolean;
  readonly anchorX?: number;
  readonly anchorY?: number;
};

export function cross3(a: Vec3, b: Vec3): [number, number, number] {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

export function norm3(v: Vec3, fallback: Vec3): [number, number, number] {
  const l = Math.hypot(v[0], v[1], v[2]);
  return l > 1e-8 ? [v[0] / l, v[1] / l, v[2] / l] : [fallback[0], fallback[1], fallback[2]];
}

export function transformPoint3(m: Mat4, pt: Vec3): [number, number, number] {
  return [
    m[0]! * pt[0] + m[4]! * pt[1] + m[8]! * pt[2] + m[12]!,
    m[1]! * pt[0] + m[5]! * pt[1] + m[9]! * pt[2] + m[13]!,
    m[2]! * pt[0] + m[6]! * pt[1] + m[10]! * pt[2] + m[14]!,
  ];
}

/**
 * Pure Euclidean 4x4 column-major Null Rig / Stack model matrix:
 * `T(x, y, z) * Rz * Ry * Rx * S(sx, sy, sz) * T(-ax, -ay, 0)`.
 */
export function composeRigModel4x4(params: RigTransformParams): number[] {
  const x = params.x ?? 0;
  const y = params.y ?? 0;
  const z = params.z ?? 0;
  const scaleX = params.scaleX ?? 1;
  const scaleY = params.scaleY ?? 1;
  const scaleZ = params.scaleZ ?? 1;
  const rotationX = params.rotationX ?? 0;
  const rotationY = params.rotationY ?? 0;
  const rotationZ = params.rotationZ ?? 0;
  const anchorX = params.anchorX ?? 0;
  const anchorY = params.anchorY ?? 0;
  const rx = (rotationX * Math.PI) / 180;
  const ry = (rotationY * Math.PI) / 180;
  const rz = ((rotationZ % 360) * Math.PI) / 180;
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
 * Pure Euclidean 4x4 column-major surface model matrix:
 * `T(x + px, y + py, z) * Rz * Ry * Rx * S(mirrored ? -sx : sx, sy, 1) * T(-px, -py, 0)`.
 */
export function composeSurfaceModel4x4(
  frame: CanvasExtent,
  transform?: SurfaceTransformParams,
): number[] {
  const px = frame.width * (transform?.anchorX ?? 0.5);
  const py = frame.height * (transform?.anchorY ?? 0.5);
  const sx = transform?.scaleX ?? 1;
  return composeRigModel4x4({
    x: (transform?.x ?? 0) + px,
    y: (transform?.y ?? 0) + py,
    z: transform?.z ?? 0,
    scaleX: transform?.mirrored ? -sx : sx,
    scaleY: transform?.scaleY ?? 1,
    scaleZ: 1,
    rotationX: transform?.rotationX ?? 0,
    rotationY: transform?.rotationY ?? 0,
    rotationZ: transform?.rotationZ ?? 0,
    anchorX: px,
    anchorY: py,
  });
}

/** True when a 4x4 Euclidean model matrix maps every local `(x, y, 0)` point onto the `z = 0` plane. */
export function isPlanarModel4x4(m: Mat4): boolean {
  return Math.abs(m[2]!) <= 1e-9 && Math.abs(m[6]!) <= 1e-9 && Math.abs(m[14]!) <= 1e-9;
}

/**
 * Project a pure Euclidean 4x4 model matrix into 2.5D Composition coordinates using
 * perspective centered at the Composition canvas (`canvas.width / 2, canvas.height / 2`).
 * Returns `model` unchanged when purely planar 2D.
 */
export function project25dAboutCanvasCenter(
  model: Mat4,
  canvas: CanvasExtent,
  perspective = DEFAULT_PICTURE_PERSPECTIVE,
): Mat4 {
  if (isPlanarModel4x4(model)) return model;
  const cx = canvas.width * 0.5;
  const cy = canvas.height * 0.5;
  const k = -1 / Math.max(1, perspective);
  const proj: Mat4 = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    cx * k, cy * k, 1, k,
    0, 0, 0, 1,
  ];
  return mat4Multiply(proj, model);
}

/**
 * Analytical view-vector backface test for a planar 2.5D/3D surface transformed by `world`.
 * Evaluates whether the front face normal (accounting for `mirrored` parity) points away
 * from `eye` at `world * [localPivot[0], localPivot[1], 0]`.
 */
export function isSurfaceBackfaceCulled(
  world: Mat4,
  localPivot: readonly [number, number],
  eye: Vec3,
  mirrored = false,
): boolean {
  const sign = mirrored ? -1 : 1;
  const e0x = world[0]! * sign, e0y = world[1]! * sign, e0z = world[2]! * sign;
  const e1x = world[4]!, e1y = world[5]!, e1z = world[6]!;
  const nx = e0y * e1z - e0z * e1y;
  const ny = e0z * e1x - e0x * e1z;
  const nz = e0x * e1y - e0y * e1x;
  const cpx = world[0]! * localPivot[0] + world[4]! * localPivot[1] + world[12]!;
  const cpy = world[1]! * localPivot[0] + world[5]! * localPivot[1] + world[13]!;
  const cpz = world[2]! * localPivot[0] + world[6]! * localPivot[1] + world[14]!;
  const vx = eye[0] - cpx;
  const vy = eye[1] - cpy;
  const vz = eye[2] - cpz;
  const nLen = Math.hypot(nx, ny, nz);
  const vLen = Math.hypot(vx, vy, vz);
  return nLen <= 1e-12 || nx * vx + ny * vy + nz * vz <= 1e-6 * nLen * vLen;
}

/** Project one Item-local point `(u, v)` into Composition space under unified D3 canvas-centered 2.5D perspective. */
export function projectSurfacePoint25d(
  frame: CanvasExtent,
  transform: SurfaceTransformParams | undefined,
  canvas: CanvasExtent,
  u: number,
  v: number,
): { readonly x: number; readonly y: number; readonly w: number } {
  const m = project25dAboutCanvasCenter(
    composeSurfaceModel4x4(frame, transform),
    canvas,
    transform?.perspective ?? DEFAULT_PICTURE_PERSPECTIVE,
  );
  const w = m[3]! * u + m[7]! * v + m[15]!;
  const safeW = Math.abs(w) < 1e-4 ? (w < 0 ? -1e-4 : 1e-4) : w;
  return {
    x: (m[0]! * u + m[4]! * v + m[12]!) / safeW,
    y: (m[1]! * u + m[5]! * v + m[13]!) / safeW,
    w,
  };
}

export type CameraPose = {
  readonly camPos: [number, number, number];
  readonly right: [number, number, number];
  readonly down: [number, number, number];
  readonly forward: [number, number, number];
  readonly fov: number;
  readonly near: number;
  readonly far: number;
};

export type CameraPoseInput = {
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly fov: number;
  readonly near: number;
  readonly far: number;
  readonly rollDeg: number;
  readonly parentMatrix?: Mat4 | null;
  readonly orientation:
    | { readonly kind: "lookAt"; readonly tx: number; readonly ty: number; readonly tz: number }
    | { readonly kind: "euler"; readonly rotationX: number; readonly rotationY: number; readonly rotationZ: number };
};

/** Compute orthonormal camera pose `(camPos, right, down, forward)` from either lookAt target or Euler angles + optional parent Rig. */
export function evaluateCameraPose(input: CameraPoseInput): CameraPose {
  const fov = Math.max(0.1, Math.min(179.9, input.fov));
  const parentM = input.parentMatrix ?? null;
  if (input.orientation.kind === "lookAt") {
    const camPos: [number, number, number] = parentM
      ? transformPoint3(parentM, [input.cx, input.cy, input.cz])
      : [input.cx, input.cy, input.cz];
    const forward = norm3(
      [input.orientation.tx - camPos[0], input.orientation.ty - camPos[1], input.orientation.tz - camPos[2]],
      [0, 0, -1],
    );
    const worldDown: Vec3 = Math.abs(forward[1]) > 0.999 ? [0, 0, -1] : [0, 1, 0];
    const right0 = norm3(cross3(forward, worldDown), [1, 0, 0]);
    const down0 = norm3(cross3(right0, forward), [0, 1, 0]);
    const rRad = (input.rollDeg * Math.PI) / 180;
    const cr = Math.cos(rRad), sr = Math.sin(rRad);
    const right: [number, number, number] = [
      right0[0] * cr + down0[0] * sr,
      right0[1] * cr + down0[1] * sr,
      right0[2] * cr + down0[2] * sr,
    ];
    const down: [number, number, number] = [
      -right0[0] * sr + down0[0] * cr,
      -right0[1] * sr + down0[1] * cr,
      -right0[2] * sr + down0[2] * cr,
    ];
    return { camPos, right, down, forward, fov, near: input.near, far: input.far };
  }

  let camM: Mat4 = composeRigModel4x4({
    x: input.cx,
    y: input.cy,
    z: input.cz,
    rotationX: input.orientation.rotationX,
    rotationY: input.orientation.rotationY,
    rotationZ: input.orientation.rotationZ + input.rollDeg,
  });
  if (parentM) camM = mat4Multiply(parentM, camM);
  return {
    camPos: [camM[12]!, camM[13]!, camM[14]!],
    right: norm3([camM[0]!, camM[1]!, camM[2]!], [1, 0, 0]),
    down: norm3([camM[4]!, camM[5]!, camM[6]!], [0, 1, 0]),
    forward: norm3([-camM[8]!, -camM[9]!, -camM[10]!], [0, 0, -1]),
    fov,
    near: input.near,
    far: input.far,
  };
}

/** Build both WebGPU NDC `viewProj` and 2D screen-space `screenFromWorld` column-major 4x4 matrices for a camera pose. */
export function buildCameraViewProj(
  cam: CameraPose,
  canvasW: number,
  canvasH: number,
): { readonly viewProj: number[]; readonly screenFromWorld: number[] } {
  const { camPos, right, down, forward, fov } = cam;
  const focal = 1 / Math.tan((fov * Math.PI) / 360);
  const fx = focal / (canvasW / canvasH);
  const dotRP = right[0] * camPos[0] + right[1] * camPos[1] + right[2] * camPos[2];
  const dotDP = down[0] * camPos[0] + down[1] * camPos[1] + down[2] * camPos[2];
  const dotFP = forward[0] * camPos[0] + forward[1] * camPos[1] + forward[2] * camPos[2];
  const viewProj: number[] = [
    fx * right[0], -focal * down[0], 0.5 * forward[0], forward[0],
    fx * right[1], -focal * down[1], 0.5 * forward[1], forward[1],
    fx * right[2], -focal * down[2], 0.5 * forward[2], forward[2],
    -fx * dotRP, focal * dotDP, -0.5 * dotFP, -dotFP,
  ];
  const ndcToScreen: Mat4 = [
    canvasW * 0.5, 0, 0, 0,
    0, -canvasH * 0.5, 0, 0,
    0, 0, 1, 0,
    canvasW * 0.5, canvasH * 0.5, 0, 1,
  ];
  return { viewProj, screenFromWorld: mat4Multiply(ndcToScreen, viewProj) };
}

export type Scene3dParamReader = {
  param<T = unknown>(name: string, fallback: T): T;
  paramTangent(name: string): readonly number[] | null;
};

export type Scene3dXformSpec = {
  readonly prefix?: string;
  readonly hasPosition?: boolean;
  readonly hasScale?: boolean;
  readonly autoOrient?: boolean;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly scaleZ: number;
  readonly rotationX: number;
  readonly rotationY: number;
  readonly rotationZ: number;
  readonly anchorX?: number;
  readonly anchorY?: number;
  readonly perspective?: number;
  readonly parent?: string;
};

export type Scene3dRigItemSpec = Scene3dXformSpec & {
  readonly start?: ExactRationalWire;
  readonly end?: ExactRationalWire;
};

export type Scene3dRigsTable = Readonly<Record<string, readonly Scene3dRigItemSpec[]>>;

export type Scene3dCameraShotSpec = {
  readonly start: ExactRationalWire;
  readonly end: ExactRationalWire;
  readonly prefix: string;
  readonly hasPosition?: boolean;
  readonly hasLookAt?: boolean;
  readonly hasTarget?: boolean;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly targetX: number;
  readonly targetY: number;
  readonly targetZ: number;
  readonly rotationX: number;
  readonly rotationY: number;
  readonly rotationZ: number;
  readonly fov: number;
  readonly near: number;
  readonly far?: number;
  readonly roll: number;
  readonly parent?: string;
};

export type Scene3dSurfaceSpec = {
  readonly start?: ExactRationalWire;
  readonly end?: ExactRationalWire;
  readonly prefix: string;
  readonly hasPosition?: boolean;
  readonly hasSize?: boolean;
  readonly hasAnchor?: boolean;
  readonly hasScale?: boolean;
  readonly autoOrient?: boolean;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly width: number;
  readonly height: number;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly rotationX: number;
  readonly rotationY: number;
  readonly rotationZ: number;
  readonly opacity?: number;
  readonly mirrored?: boolean;
  readonly blendMode?: string;
  readonly backfaceVisible?: boolean;
  readonly parentRig?: string;
};

const ZERO_RATIONAL: Rational = rational(0n);

export function isRationalWindowActive(
  tRat: Rational,
  startWire: ExactRationalWire | undefined,
  endWire: ExactRationalWire | undefined,
  compDurRat?: Rational,
): boolean {
  const startR = startWire !== undefined ? parseExactRationalWire(startWire) : ZERO_RATIONAL;
  const endR = endWire !== undefined ? parseExactRationalWire(endWire) : compDurRat;
  if (compareRational(tRat, startR) < 0) return false;
  if (endR === undefined) return true;
  if (compareRational(tRat, endR) < 0) return true;
  return compDurRat !== undefined
    && compareRational(endR, compDurRat) >= 0
    && compareRational(tRat, endR) <= 0;
}

export function evalScene3dXform(spec: Scene3dXformSpec, reader: Scene3dParamReader): number[] {
  const p = spec.prefix ?? "";
  const pos = spec.hasPosition ? reader.param<readonly number[] | null>(p + "position", [spec.x, spec.y, spec.z]) : null;
  const x = pos ? pos[0]! : reader.param<number>(p + "x", spec.x);
  const y = pos ? pos[1]! : reader.param<number>(p + "y", spec.y);
  const z = (pos && pos.length >= 3) ? pos[2]! : reader.param<number>(p + "z", spec.z);
  const sc = spec.hasScale ? reader.param<readonly number[] | null>(p + "scale", [spec.scaleX, spec.scaleY, spec.scaleZ]) : null;
  const scaleX = Math.max(0, sc ? sc[0]! : reader.param<number>(p + "scaleX", spec.scaleX));
  const scaleY = Math.max(0, sc ? sc[1]! : reader.param<number>(p + "scaleY", spec.scaleY));
  const scaleZ = Math.max(0, (sc && sc.length >= 3) ? sc[2]! : reader.param<number>(p + "scaleZ", spec.scaleZ));
  const rotationX = reader.param<number>(p + "rotationX", spec.rotationX);
  const rotationY = reader.param<number>(p + "rotationY", spec.rotationY);
  let rotationZ = reader.param<number>(p + "rotationZ", spec.rotationZ);
  if (spec.autoOrient) {
    const tan = reader.paramTangent(p + "position");
    if (tan && (tan[0]! !== 0 || tan[1]! !== 0)) {
      rotationZ += (Math.atan2(tan[1]!, tan[0]!) * 180) / Math.PI;
    }
  }
  return composeRigModel4x4({
    x, y, z, scaleX, scaleY, scaleZ, rotationX, rotationY, rotationZ,
    anchorX: spec.anchorX ?? 0,
    anchorY: spec.anchorY ?? 0,
  });
}

export function createScene3dRigEvaluator(
  rigs: Scene3dRigsTable | undefined,
  getCompTimeRat: () => Rational,
  compDurRat: Rational | undefined,
  reader: Scene3dParamReader,
): (rigId: string) => Mat4 | null {
  const cache: Record<string, Mat4 | null> = Object.create(null) as Record<string, Mat4 | null>;
  const visiting = new Set<string>();
  const evalRig = (rigId: string): Mat4 | null => {
    if (rigId in cache) return cache[rigId] ?? null;
    if (visiting.has(rigId)) return null;
    const items = rigs?.[rigId];
    if (!items || items.length === 0) {
      cache[rigId] = null;
      return null;
    }
    visiting.add(rigId);
    const tComp = getCompTimeRat();
    let active: Scene3dRigItemSpec | null = null;
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!;
      if (isRationalWindowActive(tComp, it.start, it.end, compDurRat)) {
        active = it;
        break;
      }
    }
    if (!active) {
      visiting.delete(rigId);
      cache[rigId] = null;
      return null;
    }
    let local: Mat4 = evalScene3dXform(active, reader);
    if (active.parent) {
      const pm = evalRig(active.parent);
      if (pm) local = mat4Multiply(pm, local);
    }
    visiting.delete(rigId);
    cache[rigId] = local;
    return local;
  };
  return evalRig;
}

export function evaluateScene3dCameraShots(
  shots: readonly Scene3dCameraShotSpec[] | undefined,
  tComp: Rational,
  compDurRat: Rational | undefined,
  defaults: {
    readonly canvasCx: number;
    readonly canvasCy: number;
    readonly defaultPersp: number;
    readonly defaultFov: number;
    readonly defaultNear: number;
    readonly defaultFar: number;
  },
  evalRig: (rigId: string) => Mat4 | null,
  reader: Scene3dParamReader,
): CameraPose {
  let activeShot: Scene3dCameraShotSpec | null = null;
  if (shots) {
    for (let i = 0; i < shots.length; i++) {
      const sh = shots[i]!;
      if (isRationalWindowActive(tComp, sh.start, sh.end, compDurRat)) {
        activeShot = sh;
        break;
      }
    }
  }
  if (!activeShot) {
    return {
      camPos: [defaults.canvasCx, defaults.canvasCy, defaults.defaultPersp],
      right: [1, 0, 0],
      down: [0, 1, 0],
      forward: [0, 0, -1],
      fov: defaults.defaultFov,
      near: defaults.defaultNear,
      far: defaults.defaultFar,
    };
  }
  const p = activeShot.prefix;
  const cpos = activeShot.hasPosition ? reader.param<readonly number[] | null>(p + "position", [activeShot.x, activeShot.y, activeShot.z]) : null;
  const cx = cpos ? cpos[0]! : reader.param<number>(p + "x", activeShot.x);
  const cy = cpos ? cpos[1]! : reader.param<number>(p + "y", activeShot.y);
  const cz = (cpos && cpos.length >= 3) ? cpos[2]! : reader.param<number>(p + "z", activeShot.z);
  const fov = reader.param<number>(p + "fov", activeShot.fov);
  const rollDeg = reader.param<number>(p + "roll", activeShot.roll);
  const parentMatrix = activeShot.parent ? evalRig(activeShot.parent) : null;
  if (activeShot.hasLookAt) {
    const ctgt = activeShot.hasTarget
      ? reader.param<readonly number[] | null>(p + "target", [activeShot.targetX, activeShot.targetY, activeShot.targetZ])
      : null;
    const tx = ctgt ? ctgt[0]! : reader.param<number>(p + "targetX", activeShot.targetX);
    const ty = ctgt ? ctgt[1]! : reader.param<number>(p + "targetY", activeShot.targetY);
    const tz = (ctgt && ctgt.length >= 3) ? ctgt[2]! : reader.param<number>(p + "targetZ", activeShot.targetZ);
    return evaluateCameraPose({
      cx, cy, cz, fov,
      near: activeShot.near,
      far: activeShot.far ?? defaults.defaultFar,
      rollDeg,
      parentMatrix,
      orientation: { kind: "lookAt", tx, ty, tz },
    });
  }
  return evaluateCameraPose({
    cx, cy, cz, fov,
    near: activeShot.near,
    far: activeShot.far ?? defaults.defaultFar,
    rollDeg,
    parentMatrix,
    orientation: {
      kind: "euler",
      rotationX: reader.param<number>(p + "rotationX", activeShot.rotationX),
      rotationY: reader.param<number>(p + "rotationY", activeShot.rotationY),
      rotationZ: reader.param<number>(p + "rotationZ", activeShot.rotationZ),
    },
  });
}

export function evaluateScene3dSurfaceModel(
  spec: Scene3dSurfaceSpec,
  evalRig: (rigId: string) => Mat4 | null,
  reader: Scene3dParamReader,
): { readonly world: Mat4; readonly width: number; readonly height: number } {
  const p = spec.prefix;
  const pos = spec.hasPosition ? reader.param<readonly number[] | null>(p + "position", [spec.x, spec.y, spec.z]) : null;
  const x = pos ? pos[0]! : reader.param<number>(p + "x", spec.x);
  const y = pos ? pos[1]! : reader.param<number>(p + "y", spec.y);
  const z = (pos && pos.length >= 3) ? pos[2]! : reader.param<number>(p + "z", spec.z);
  const sz = spec.hasSize ? reader.param<readonly number[] | null>(p + "size", [spec.width, spec.height]) : null;
  const width = Math.max(1e-3, sz ? sz[0]! : reader.param<number>(p + "width", spec.width));
  const height = Math.max(1e-3, sz ? sz[1]! : reader.param<number>(p + "height", spec.height));
  const anc = spec.hasAnchor ? reader.param<readonly number[] | null>(p + "anchor", [spec.anchorX, spec.anchorY]) : null;
  const anchorX = anc ? anc[0]! : reader.param<number>(p + "anchorX", spec.anchorX);
  const anchorY = anc ? anc[1]! : reader.param<number>(p + "anchorY", spec.anchorY);
  const sc = spec.hasScale ? reader.param<readonly number[] | null>(p + "scale", [spec.scaleX, spec.scaleY]) : null;
  const scaleX = Math.max(0, sc ? sc[0]! : reader.param<number>(p + "scaleX", spec.scaleX));
  const scaleY = Math.max(0, sc ? sc[1]! : reader.param<number>(p + "scaleY", spec.scaleY));
  const rotationX = reader.param<number>(p + "rotationX", spec.rotationX);
  const rotationY = reader.param<number>(p + "rotationY", spec.rotationY);
  let rotationZ = reader.param<number>(p + "rotationZ", spec.rotationZ);
  if (spec.autoOrient) {
    const tan = reader.paramTangent(p + "position");
    if (tan && (tan[0]! !== 0 || tan[1]! !== 0)) {
      rotationZ += (Math.atan2(tan[1]!, tan[0]!) * 180) / Math.PI;
    }
  }
  let world: Mat4 = composeSurfaceModel4x4({ width, height }, {
    x, y, z, scaleX, scaleY, rotationX, rotationY, rotationZ,
    anchorX, anchorY,
    ...(spec.mirrored ? { mirrored: true } : {}),
  });
  if (spec.parentRig) {
    const pm = evalRig(spec.parentRig);
    if (pm) world = mat4Multiply(pm, world);
  }
  return { world, width, height };
}

export function evaluateStackChainTransform(
  stacks: readonly Scene3dXformSpec[],
  evalRig: (rigId: string) => Mat4 | null,
  reader: Scene3dParamReader,
  canvas: CanvasExtent,
): Mat4 {
  let world: Mat4 = mat4Identity();
  for (let i = 0; i < stacks.length; i++) {
    const spec = stacks[i]!;
    let sm: Mat4 = evalScene3dXform(spec, reader);
    if (spec.parent) {
      const pm = evalRig(spec.parent);
      if (pm) sm = mat4Multiply(pm, sm);
    }
    world = mat4Multiply(sm, world);
  }
  if (isPlanarModel4x4(world)) return world;
  const s0 = stacks[0]!;
  const persp = Math.max(
    1,
    reader.param<number>((s0.prefix ?? "") + "perspective", s0.perspective ?? DEFAULT_PICTURE_PERSPECTIVE),
  );
  return project25dAboutCanvasCenter(world, canvas, persp);
}

/**
 * Evaluate a compiled `PicturePointProjection3d` at exact Composition rational time `tRat`.
 * Parameterized by track/tangent evaluators to remain acyclic with `animation.ts`.
 */
export function evaluatePointProjection3dWith(
  proj: PicturePointProjection3d,
  tRat: Rational,
  evalTrack: (track: PictureAnimatedTrack, tRat: Rational) => PictureAnimatedValue,
  evalTangent: (track: PictureAnimatedTrack, tRat: Rational) => readonly number[] | null,
): { readonly point: [number, number]; readonly visible: boolean } {
  const params = proj.animatedParams;
  const reader: Scene3dParamReader = {
    param<T>(name: string, fallback: T): T {
      const tr = params?.[name];
      return tr ? (evalTrack(tr, tRat) as unknown as T) : fallback;
    },
    paramTangent(name: string): readonly number[] | null {
      const tr = params?.[name];
      return tr ? evalTangent(tr, tRat) : null;
    },
  };
  const compDurRat = parseExactRationalWire(proj.compDuration);
  const evalRig = createScene3dRigEvaluator(
    proj.rigs as Scene3dRigsTable | undefined,
    () => tRat,
    compDurRat,
    reader,
  );
  const cam = evaluateScene3dCameraShots(
    proj.cameraShots as readonly Scene3dCameraShotSpec[] | undefined,
    tRat,
    compDurRat,
    {
      canvasCx: proj.canvasCx,
      canvasCy: proj.canvasCy,
      defaultPersp: proj.defaultPersp,
      defaultFov: proj.defaultFov,
      defaultNear: proj.defaultNear,
      defaultFar: proj.defaultFar,
    },
    evalRig,
    reader,
  );

  let world: Mat4 = mat4Identity();
  if (proj.target.kind === "rig") {
    const rm = evalRig(proj.target.rig);
    if (rm) world = rm;
  } else {
    world = evaluateScene3dSurfaceModel(proj.target.spec as Scene3dSurfaceSpec, evalRig, reader).world;
  }

  const wp = transformPoint3(world, proj.point);
  const { screenFromWorld } = buildCameraViewProj(cam, proj.canvasW, proj.canvasH);
  const cw = screenFromWorld[3]! * wp[0] + screenFromWorld[7]! * wp[1] + screenFromWorld[11]! * wp[2] + screenFromWorld[15]!;
  if (!(cw > Math.max(1e-3, cam.near))) {
    return { point: [-1e5, -1e5], visible: false };
  }
  let sx = (screenFromWorld[0]! * wp[0] + screenFromWorld[4]! * wp[1] + screenFromWorld[8]! * wp[2] + screenFromWorld[12]!) / cw;
  let sy = (screenFromWorld[1]! * wp[0] + screenFromWorld[5]! * wp[1] + screenFromWorld[9]! * wp[2] + screenFromWorld[13]!) / cw;

  if (proj.outerStacks && proj.outerStacks.length > 0) {
    const om = evaluateStackChainTransform(
      proj.outerStacks as readonly Scene3dXformSpec[],
      evalRig,
      reader,
      { width: proj.canvasW, height: proj.canvasH },
    );
    const ow = om[3]! * sx + om[7]! * sy + om[15]!;
    const safeOw = Math.abs(ow) > 1e-6 ? ow : 1;
    sx = (om[0]! * sx + om[4]! * sy + om[12]!) / safeOw;
    sy = (om[1]! * sx + om[5]! * sy + om[13]!) / safeOw;
  }
  return { point: [sx, sy], visible: true };
}
