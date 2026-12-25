import {
  compareRational,
  parseExactRationalWire,
  type ExactRationalWire,
  type Rational,
} from "@hypit/temporal/algebra";
import type { PictureBuiltinEvaluatorId } from "../gpu-compositor.js";
import type { PictureRect } from "../picture-space.js";
import type { SampleInstant } from "../temporal-footprint.js";
import {
  sampleFadeLumaRow,
  sampleToneCurveRow,
  sampleWheelCurveRow,
  type PictureRgbCorrection,
  type PictureRgbCurveName,
} from "../rgb-transfer.js";
import { mat4Identity, mat4Multiply, type Mat4 } from "../space-math.js";

export type BuiltinEvaluatorContext = {
  readonly reference: Readonly<PictureRect>;
  readonly frameRate: number;
  resource(id: string): string | undefined;
  param<T = unknown>(name: string, instant: SampleInstant, fallback?: T): T;
  paramTangent(name: string, instant: SampleInstant): readonly number[] | null;
  paramVisible(name: string, instant: SampleInstant): boolean;
  controlTimeRat(name: string, instant: SampleInstant): Rational;
};

type XformSpec = {
  readonly prefix: string;
  readonly hasPosition: boolean;
  readonly hasScale: boolean;
  readonly autoOrient: boolean;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly scaleZ: number;
  readonly rotationX: number;
  readonly rotationY: number;
  readonly rotationZ: number;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly perspective?: number;
  readonly parent?: string;
};

type RigItemSpec = XformSpec & {
  readonly start: ExactRationalWire;
  readonly end: ExactRationalWire;
};

type RigsTable = Readonly<Record<string, readonly RigItemSpec[]>>;

type FramingData = {
  readonly hasSize: boolean;
  readonly hasContent: boolean;
  readonly base: {
    readonly srcX: number;
    readonly srcY: number;
    readonly srcW: number;
    readonly srcH: number;
    readonly fit: "fill" | "contain" | "cover";
    readonly width: number;
    readonly height: number;
    readonly contentX: number;
    readonly contentY: number;
    readonly cropLeft: number;
    readonly cropTop: number;
    readonly cropRight: number;
    readonly cropBottom: number;
  };
};

type SpatialItemBase = {
  readonly x: number;
  readonly y: number;
  readonly z?: number;
  readonly width: number;
  readonly height: number;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly rotationX: number;
  readonly rotationY: number;
  readonly rotationZ: number;
  readonly perspective: number;
  readonly mirrored?: boolean;
  readonly backfaceVisible?: boolean;
  readonly opacity: number;
};

type SpatialData = {
  readonly hasPosition: boolean;
  readonly hasSize: boolean;
  readonly hasAnchor: boolean;
  readonly hasScale: boolean;
  readonly autoOrient: boolean;
  readonly base: SpatialItemBase;
  readonly parentRig?: string;
  readonly inheritedStacks?: readonly XformSpec[];
  readonly rigs?: RigsTable;
  readonly compDuration?: ExactRationalWire;
  readonly canvasCx?: number;
  readonly canvasCy?: number;
};

type StackTransformData = {
  readonly stacks: readonly XformSpec[];
  readonly rigs?: RigsTable;
  readonly compDuration?: ExactRationalWire;
  readonly canvasCx: number;
  readonly canvasCy: number;
};

type Space3dShotSpec = {
  readonly start: ExactRationalWire;
  readonly end: ExactRationalWire;
  readonly prefix: string;
  readonly hasPosition: boolean;
  readonly hasLookAt: boolean;
  readonly hasTarget: boolean;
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
  readonly far: number;
  readonly roll: number;
  readonly parent?: string;
};

type Space3dSurfaceSpec = {
  readonly start: ExactRationalWire;
  readonly end: ExactRationalWire;
  readonly prefix: string;
  readonly hasPosition: boolean;
  readonly hasSize: boolean;
  readonly hasAnchor: boolean;
  readonly hasScale: boolean;
  readonly autoOrient: boolean;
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
  readonly opacity: number;
  readonly mirrored?: boolean;
  readonly blendMode?: string;
  readonly backfaceVisible?: boolean;
  readonly parentRig?: string;
};

type Space3dData = {
  readonly canvasW: number;
  readonly canvasH: number;
  readonly canvasCx: number;
  readonly canvasCy: number;
  readonly defaultPersp: number;
  readonly defaultFov: number;
  readonly defaultNear: number;
  readonly defaultFar: number;
  readonly compDuration: ExactRationalWire;
  readonly rigs?: RigsTable;
  readonly cameraShots?: readonly Space3dShotSpec[];
  readonly surfaces?: readonly Space3dSurfaceSpec[];
};

type ColorGradeData = {
  readonly base: Readonly<Record<string, number>>;
  readonly animated: {
    readonly linear?: boolean;
    readonly correction?: boolean;
    readonly detail?: boolean;
    readonly lutAmount?: boolean;
  };
  readonly staticCorrection?: {
    readonly curves?: Readonly<Partial<Record<PictureRgbCurveName, readonly number[]>>>;
    readonly baseLumaOffsets?: readonly number[];
    readonly ranges?: PictureRgbCorrection["ranges"];
  };
};

function evalXform(spec: XformSpec, context: BuiltinEvaluatorContext, instant: SampleInstant): Mat4 {
  const p = spec.prefix;
  const rpos = spec.hasPosition ? context.param<readonly number[] | null>(p + "position", instant, [spec.x, spec.y, spec.z]) : null;
  const rxv = rpos ? rpos[0]! : context.param<number>(p + "x", instant, spec.x);
  const ryv = rpos ? rpos[1]! : context.param<number>(p + "y", instant, spec.y);
  const rzv = (rpos && rpos.length >= 3) ? rpos[2]! : context.param<number>(p + "z", instant, spec.z);
  const rsc = spec.hasScale ? context.param<readonly number[] | null>(p + "scale", instant, [spec.scaleX, spec.scaleY, spec.scaleZ]) : null;
  const rsx = Math.max(0, rsc ? rsc[0]! : context.param<number>(p + "scaleX", instant, spec.scaleX));
  const rsy = Math.max(0, rsc ? rsc[1]! : context.param<number>(p + "scaleY", instant, spec.scaleY));
  const rsz = Math.max(0, (rsc && rsc.length >= 3) ? rsc[2]! : context.param<number>(p + "scaleZ", instant, spec.scaleZ));
  const rdegX = context.param<number>(p + "rotationX", instant, spec.rotationX);
  const rdegY = context.param<number>(p + "rotationY", instant, spec.rotationY);
  let rdegZ = context.param<number>(p + "rotationZ", instant, spec.rotationZ);
  if (spec.autoOrient) {
    const rtan = context.paramTangent(p + "position", instant);
    if (rtan && (rtan[0]! !== 0 || rtan[1]! !== 0)) {
      rdegZ += (Math.atan2(rtan[1]!, rtan[0]!) * 180) / Math.PI;
    }
  }
  const rrx = (rdegX * Math.PI) / 180;
  const rry = (rdegY * Math.PI) / 180;
  const rrz = ((rdegZ % 360) * Math.PI) / 180;
  const rcx = Math.cos(rrx), rsxr = Math.sin(rrx);
  const rcy = Math.cos(rry), rsyr = Math.sin(rry);
  const rcz = Math.cos(rrz), rszr = Math.sin(rrz);
  const m00 = (rcz * rcy) * rsx, m10 = (rszr * rcy) * rsx, m20 = (-rsyr) * rsx;
  const m01 = (rcz * rsyr * rsxr - rszr * rcx) * rsy, m11 = (rszr * rsyr * rsxr + rcz * rcx) * rsy, m21 = (rcy * rsxr) * rsy;
  const m02 = (rcz * rsyr * rcx + rszr * rsxr) * rsz, m12 = (rszr * rsyr * rcx - rcz * rsxr) * rsz, m22 = (rcy * rcx) * rsz;
  return [
    m00, m10, m20, 0,
    m01, m11, m21, 0,
    m02, m12, m22, 0,
    rxv - m00 * spec.anchorX - m01 * spec.anchorY,
    ryv - m10 * spec.anchorX - m11 * spec.anchorY,
    rzv - m20 * spec.anchorX - m21 * spec.anchorY,
    1,
  ];
}

function makeRigEvaluator(
  rigs: RigsTable | undefined,
  context: BuiltinEvaluatorContext,
  instant: SampleInstant,
  compDuration?: ExactRationalWire,
) {
  let compTimeRat: Rational | null = null;
  const compDurRat = compDuration !== undefined ? parseExactRationalWire(compDuration) : undefined;
  const getCompTimeRat = (): Rational => {
    if (compTimeRat === null) {
      compTimeRat = context.controlTimeRat("comp", instant);
    }
    return compTimeRat;
  };
  const evalRig = (rigId: string): Mat4 | null => {
    if (!rigs) return null;
    const items = rigs[rigId];
    if (!items || items.length === 0) return null;
    const tComp = getCompTimeRat();
    let active: RigItemSpec | null = null;
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!;
      const startR = parseExactRationalWire(it.start);
      const endR = parseExactRationalWire(it.end);
      const atEnd = compDurRat !== undefined && compareRational(endR, compDurRat) >= 0 && compareRational(tComp, endR) <= 0;
      if (compareRational(tComp, startR) >= 0 && (compareRational(tComp, endR) < 0 || atEnd)) { active = it; break; }
    }
    if (!active) return null;
    const localM = evalXform(active, context, instant);
    if (!active.parent) return localM;
    const parentM = evalRig(active.parent);
    return parentM ? mat4Multiply(parentM, localM) : localM;
  };
  return { getCompTimeRat, evalRig };
}

function cross3(a: readonly [number, number, number], b: readonly [number, number, number]): [number, number, number] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function norm3(v: readonly [number, number, number], fb: readonly [number, number, number]): [number, number, number] {
  const l = Math.hypot(v[0], v[1], v[2]);
  return l > 1e-8 ? [v[0] / l, v[1] / l, v[2] / l] : [fb[0], fb[1], fb[2]];
}

function xformPt(m: Mat4, pt: readonly [number, number, number]): [number, number, number] {
  return [
    m[0]! * pt[0] + m[4]! * pt[1] + m[8]! * pt[2] + m[12]!,
    m[1]! * pt[0] + m[5]! * pt[1] + m[9]! * pt[2] + m[13]!,
    m[2]! * pt[0] + m[6]! * pt[1] + m[10]! * pt[2] + m[14]!,
  ];
}

/**
 * Native TypeScript evaluator registry for built-in NLE & color-fine parameter animations.
 * Eliminates `new Function(...)` compilation for standard timeline motion, framing, rigs, 3D spaces, and grading.
 */
export function createBuiltinEvaluator(
  id: PictureBuiltinEvaluatorId,
  rawData: unknown,
  context: BuiltinEvaluatorContext,
): (instant: SampleInstant) => unknown {
  switch (id) {
    case "nle-opacity": {
      const data = rawData as { readonly opacity: number };
      return (frame: SampleInstant) => ({
        opacity: Math.max(0, Math.min(1, context.param<number>("opacity", frame, data.opacity))),
      });
    }

    case "nle-framing": {
      const data = rawData as FramingData;
      const b = data.base;
      return (frame: SampleInstant) => {
        const sz = data.hasSize ? context.param<readonly number[] | null>("size", frame, [b.width, b.height]) : null;
        const W = Math.max(1e-3, sz ? sz[0]! : context.param<number>("width", frame, b.width));
        const H = Math.max(1e-3, sz ? sz[1]! : context.param<number>("height", frame, b.height));
        const cnt = data.hasContent ? context.param<readonly number[] | null>("content", frame, [b.contentX, b.contentY]) : null;
        const cx = Math.max(0, Math.min(1, cnt ? cnt[0]! : context.param<number>("contentX", frame, b.contentX)));
        const cy = Math.max(0, Math.min(1, cnt ? cnt[1]! : context.param<number>("contentY", frame, b.contentY)));
        const cl = Math.max(0, Math.min(0.999, context.param<number>("cropLeft", frame, b.cropLeft)));
        const ct = Math.max(0, Math.min(0.999, context.param<number>("cropTop", frame, b.cropTop)));
        const cr = Math.max(0, Math.min(0.999, context.param<number>("cropRight", frame, b.cropRight)));
        const cb = Math.max(0, Math.min(0.999, context.param<number>("cropBottom", frame, b.cropBottom)));
        if (cl + cr >= 0.9999 || ct + cb >= 0.9999) return { opacity: 0 };
        const sX = b.srcX + b.srcW * cl;
        const sY = b.srcY + b.srcH * ct;
        const sW = b.srcW * (1 - cl - cr);
        const sH = b.srcH * (1 - ct - cb);
        let cW = W, cH = H;
        if (b.fit === "contain") {
          const sc = Math.min(W / sW, H / sH);
          cW = sW * sc; cH = sH * sc;
        } else if (b.fit === "cover") {
          const sc = Math.max(W / sW, H / sH);
          cW = sW * sc; cH = sH * sc;
        }
        const cX = (W - cW) * cx;
        const cY = (H - cH) * cy;
        const sx = cW / sW;
        const sy = cH / sH;
        const tx = cX - sX * sx;
        const ty = cY - sY * sy;
        const fx0 = (0 - tx) / sx, fy0 = (0 - ty) / sy;
        const fx1 = (W - tx) / sx, fy1 = (H - ty) / sy;
        const clipX0 = Math.max(sX, fx0), clipY0 = Math.max(sY, fy0);
        const clipX1 = Math.min(sX + sW, fx1), clipY1 = Math.min(sY + sH, fy1);
        if (clipX1 <= clipX0 + 1e-6 || clipY1 <= clipY0 + 1e-6) return { opacity: 0 };
        return {
          transform: [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, 1, 0, tx, ty, 0, 1],
          clip: { x: clipX0, y: clipY0, width: clipX1 - clipX0, height: clipY1 - clipY0 },
        };
      };
    }

    case "nle-spatial": {
      const data = rawData as SpatialData;
      const b = data.base;
      return (frame: SampleInstant) => {
        if (
          (data.hasPosition && !context.paramVisible("position", frame))
          || (!data.hasPosition && (!context.paramVisible("x", frame) || !context.paramVisible("y", frame)))
        ) {
          return { opacity: 0 };
        }
        const pos = data.hasPosition ? context.param<readonly number[] | null>("position", frame, [b.x, b.y]) : null;
        const x = pos ? pos[0]! : context.param<number>("x", frame, b.x);
        const y = pos ? pos[1]! : context.param<number>("y", frame, b.y);
        const sz = data.hasSize ? context.param<readonly number[] | null>("size", frame, [b.width, b.height]) : null;
        const w = Math.max(1e-3, sz ? sz[0]! : context.param<number>("width", frame, b.width));
        const h = Math.max(1e-3, sz ? sz[1]! : context.param<number>("height", frame, b.height));
        const anc = data.hasAnchor ? context.param<readonly number[] | null>("anchor", frame, [b.anchorX, b.anchorY]) : null;
        const ax = anc ? anc[0]! : context.param<number>("anchorX", frame, b.anchorX);
        const ay = anc ? anc[1]! : context.param<number>("anchorY", frame, b.anchorY);
        const sc = data.hasScale ? context.param<readonly number[] | null>("scale", frame, [b.scaleX, b.scaleY]) : null;
        const sx = Math.max(0, sc ? sc[0]! : context.param<number>("scaleX", frame, b.scaleX));
        const sy = Math.max(0, sc ? sc[1]! : context.param<number>("scaleY", frame, b.scaleY));
        const degX = context.param<number>("rotationX", frame, b.rotationX);
        const degY = context.param<number>("rotationY", frame, b.rotationY);
        let degZ = context.param<number>("rotationZ", frame, b.rotationZ);
        if (data.autoOrient) {
          const tan = context.paramTangent("position", frame);
          if (tan && (tan[0]! !== 0 || tan[1]! !== 0)) {
            degZ += (Math.atan2(tan[1]!, tan[0]!) * 180) / Math.PI;
          }
        }
        const opacity = Math.max(0, Math.min(1, context.param<number>("opacity", frame, b.opacity)));
        const rx = (degX * Math.PI) / 180;
        const ry = (degY * Math.PI) / 180;
        const cx = Math.cos(rx), sxr = Math.sin(rx);
        const cy = Math.cos(ry), syr = Math.sin(ry);
        if (b.backfaceVisible === false && cx * cy <= 1e-6) {
          return { opacity: 0 };
        }
        const rz = ((degZ % 360) * Math.PI) / 180;
        const cz = Math.cos(rz), szr = Math.sin(rz);
        const px = w * ax, py = h * ay;
        const tx = x + px, ty = y + py;
        const scx = (b.mirrored ? -1 : 1) * sx;
        const scy = sy;
        if (degX === 0 && degY === 0) {
          const a = cz * scx, mb = szr * scx;
          const c = -szr * scy, d = cz * scy;
          return {
            transform: [a, mb, 0, 0, c, d, 0, 0, 0, 0, 1, 0, tx - a * px - c * py, ty - mb * px - d * py, 0, 1],
            opacity,
          };
        }
        const persp = Math.max(1, context.param<number>("perspective", frame, b.perspective));
        const a00 = (cz * cy) * scx, a10 = (szr * cy) * scx, a20 = (-syr) * scx;
        const a01 = (cz * syr * sxr - szr * cx) * scy, a11 = (szr * syr * sxr + cz * cx) * scy, a21 = (cy * sxr) * scy;
        const a02 = cz * syr * cx + szr * sxr, a12 = szr * syr * cx - cz * sxr, a22 = cy * cx;
        const b03 = -a00 * px - a01 * py;
        const b13 = -a10 * px - a11 * py;
        const b23 = -a20 * px - a21 * py;
        const k = -1 / persp;
        const c30 = k * a20, c31 = k * a21, c32 = k * a22, c33 = 1 + k * b23;
        return {
          transform: [
            a00 + tx * c30, a10 + ty * c30, a20, c30,
            a01 + tx * c31, a11 + ty * c31, a21, c31,
            a02 + tx * c32, a12 + ty * c32, a22, c32,
            b03 + tx * c33, b13 + ty * c33, b23, c33,
          ],
          opacity,
        };
      };
    }

    case "nle-stack-transform": {
      const data = rawData as StackTransformData;
      return (frame: SampleInstant) => {
        const { evalRig } = makeRigEvaluator(data.rigs, context, frame, data.compDuration);
        let world: Mat4 = mat4Identity();
        for (let s = 0; s < data.stacks.length; s++) {
          const spec = data.stacks[s]!;
          let sm = evalXform(spec, context, frame);
          if (spec.parent) {
            const pm = evalRig(spec.parent);
            if (pm) sm = mat4Multiply(pm, sm);
          }
          world = mat4Multiply(sm, world);
        }
        const planar = Math.abs(world[2]!) <= 1e-9 && Math.abs(world[6]!) <= 1e-9 && Math.abs(world[14]!) <= 1e-9;
        if (planar) return { transform: world };
        const s0 = data.stacks[0]!;
        const persp = Math.max(1, context.param<number>(s0.prefix + "perspective", frame, s0.perspective ?? 1200));
        const k = -1 / persp;
        const proj: Mat4 = [
          1, 0, 0, 0,
          0, 1, 0, 0,
          data.canvasCx * k, data.canvasCy * k, 1, k,
          0, 0, 0, 1,
        ];
        return { transform: mat4Multiply(proj, world) };
      };
    }

    case "nle-world-transform": {
      const data = rawData as SpatialData;
      const b = data.base;
      const canvasCx = data.canvasCx ?? 0;
      const canvasCy = data.canvasCy ?? 0;
      return (frame: SampleInstant) => {
        if (
          (data.hasPosition && !context.paramVisible("position", frame))
          || (!data.hasPosition && (!context.paramVisible("x", frame) || !context.paramVisible("y", frame)))
        ) {
          return { opacity: 0 };
        }
        const baseZ = b.z ?? 0;
        const pos = data.hasPosition ? context.param<readonly number[] | null>("position", frame, [b.x, b.y, baseZ]) : null;
        const x = pos ? pos[0]! : context.param<number>("x", frame, b.x);
        const y = pos ? pos[1]! : context.param<number>("y", frame, b.y);
        const z = (pos && pos.length >= 3) ? pos[2]! : context.param<number>("z", frame, baseZ);
        const sz = data.hasSize ? context.param<readonly number[] | null>("size", frame, [b.width, b.height]) : null;
        const w = Math.max(1e-3, sz ? sz[0]! : context.param<number>("width", frame, b.width));
        const h = Math.max(1e-3, sz ? sz[1]! : context.param<number>("height", frame, b.height));
        const anc = data.hasAnchor ? context.param<readonly number[] | null>("anchor", frame, [b.anchorX, b.anchorY]) : null;
        const ax = anc ? anc[0]! : context.param<number>("anchorX", frame, b.anchorX);
        const ay = anc ? anc[1]! : context.param<number>("anchorY", frame, b.anchorY);
        const sc = data.hasScale ? context.param<readonly number[] | null>("scale", frame, [b.scaleX, b.scaleY]) : null;
        const sx = Math.max(0, sc ? sc[0]! : context.param<number>("scaleX", frame, b.scaleX));
        const sy = Math.max(0, sc ? sc[1]! : context.param<number>("scaleY", frame, b.scaleY));
        const degX = context.param<number>("rotationX", frame, b.rotationX);
        const degY = context.param<number>("rotationY", frame, b.rotationY);
        let degZ = context.param<number>("rotationZ", frame, b.rotationZ);
        if (data.autoOrient) {
          const tan = context.paramTangent("position", frame);
          if (tan && (tan[0]! !== 0 || tan[1]! !== 0)) {
            degZ += (Math.atan2(tan[1]!, tan[0]!) * 180) / Math.PI;
          }
        }
        const opacity = Math.max(0, Math.min(1, context.param<number>("opacity", frame, b.opacity)));
        const { evalRig } = makeRigEvaluator(data.rigs, context, frame, data.compDuration);
        const rx = (degX * Math.PI) / 180, ry = (degY * Math.PI) / 180, rz = ((degZ % 360) * Math.PI) / 180;
        const cx = Math.cos(rx), sxr = Math.sin(rx);
        const cy = Math.cos(ry), syr = Math.sin(ry);
        const cz = Math.cos(rz), szr = Math.sin(rz);
        const px = w * ax, py = h * ay;
        const tx = x + px, ty = y + py;
        const scx = (b.mirrored ? -1 : 1) * sx;
        const a00 = (cz * cy) * scx, a10 = (szr * cy) * scx, a20 = (-syr) * scx;
        const a01 = (cz * syr * sxr - szr * cx) * sy, a11 = (szr * syr * sxr + cz * cx) * sy, a21 = (cy * sxr) * sy;
        const a02 = cz * syr * cx + szr * sxr, a12 = szr * syr * cx - cz * sxr, a22 = cy * cx;
        let world: Mat4 = [
          a00, a10, a20, 0,
          a01, a11, a21, 0,
          a02, a12, a22, 0,
          tx - a00 * px - a01 * py, ty - a10 * px - a11 * py, z - a20 * px - a21 * py, 1,
        ];
        if (data.parentRig) {
          const parentWorld = evalRig(data.parentRig);
          if (parentWorld) world = mat4Multiply(parentWorld, world);
        }
        if (data.inheritedStacks) {
          for (let s = 0; s < data.inheritedStacks.length; s++) {
            const spec = data.inheritedStacks[s]!;
            let sm = evalXform(spec, context, frame);
            if (spec.parent) {
              const pm = evalRig(spec.parent);
              if (pm) sm = mat4Multiply(pm, sm);
            }
            world = mat4Multiply(sm, world);
          }
        }
        const planar = Math.abs(world[2]!) <= 1e-9 && Math.abs(world[6]!) <= 1e-9 && Math.abs(world[14]!) <= 1e-9;
        const persp = Math.max(1, context.param<number>("perspective", frame, b.perspective));
        if (b.backfaceVisible === false) {
          const sign = b.mirrored ? -1 : 1;
          const e0x = world[0]! * sign, e0y = world[1]! * sign, e0z = world[2]! * sign;
          const e1x = world[4]!, e1y = world[5]!, e1z = world[6]!;
          const nx = e0y * e1z - e0z * e1y;
          const ny = e0z * e1x - e0x * e1z;
          const nz = e0x * e1y - e0y * e1x;
          const cpx = world[0]! * px + world[4]! * py + world[12]!;
          const cpy = world[1]! * px + world[5]! * py + world[13]!;
          const cpz = world[2]! * px + world[6]! * py + world[14]!;
          const vx = canvasCx - cpx, vy = canvasCy - cpy, vz = persp - cpz;
          const nLen = Math.hypot(nx, ny, nz);
          const vLen = Math.hypot(vx, vy, vz);
          if (nLen <= 1e-12 || nx * vx + ny * vy + nz * vz <= 1e-6 * nLen * vLen) {
            return { opacity: 0 };
          }
        }
        if (planar) {
          return { transform: world, opacity };
        }
        const k = -1 / persp;
        const proj: Mat4 = [
          1, 0, 0, 0,
          0, 1, 0, 0,
          canvasCx * k, canvasCy * k, 1, k,
          0, 0, 0, 1,
        ];
        return { transform: mat4Multiply(proj, world), opacity };
      };
    }

    case "nle-space-3d": {
      const data = rawData as Space3dData;
      const compDurRat = parseExactRationalWire(data.compDuration);
      return (frame: SampleInstant) => {
        const { getCompTimeRat, evalRig } = makeRigEvaluator(data.rigs, context, frame, data.compDuration);
        const tComp = getCompTimeRat();
        let activeShot: Space3dShotSpec | null = null;
        const shots = data.cameraShots ?? [];
        for (let i = 0; i < shots.length; i++) {
          const sh = shots[i]!;
          const startR = parseExactRationalWire(sh.start);
          const endR = parseExactRationalWire(sh.end);
          const atCompEnd = compareRational(endR, compDurRat) >= 0 && compareRational(tComp, endR) <= 0;
          if (compareRational(tComp, startR) >= 0 && (compareRational(tComp, endR) < 0 || atCompEnd)) {
            activeShot = sh;
            break;
          }
        }
        let camPos: [number, number, number] = [data.canvasCx, data.canvasCy, data.defaultPersp];
        let right: [number, number, number] = [1, 0, 0];
        let down: [number, number, number] = [0, 1, 0];
        let forward: [number, number, number] = [0, 0, -1];
        let fov = data.defaultFov;
        let near = data.defaultNear;
        let far = data.defaultFar;

        if (activeShot) {
          const p = activeShot.prefix;
          const cpos = activeShot.hasPosition ? context.param<readonly number[] | null>(p + "position", frame, [activeShot.x, activeShot.y, activeShot.z]) : null;
          const cx = cpos ? cpos[0]! : context.param<number>(p + "x", frame, activeShot.x);
          const cy = cpos ? cpos[1]! : context.param<number>(p + "y", frame, activeShot.y);
          const cz = (cpos && cpos.length >= 3) ? cpos[2]! : context.param<number>(p + "z", frame, activeShot.z);
          fov = Math.max(0.1, Math.min(179.9, context.param<number>(p + "fov", frame, activeShot.fov)));
          near = activeShot.near;
          far = activeShot.far;
          const rollDeg = context.param<number>(p + "roll", frame, activeShot.roll);
          const parentM = activeShot.parent ? evalRig(activeShot.parent) : null;
          if (activeShot.hasLookAt) {
            camPos = parentM ? xformPt(parentM, [cx, cy, cz]) : [cx, cy, cz];
            const ctgt = activeShot.hasTarget ? context.param<readonly number[] | null>(p + "target", frame, [activeShot.targetX, activeShot.targetY, activeShot.targetZ]) : null;
            const tx = ctgt ? ctgt[0]! : context.param<number>(p + "targetX", frame, activeShot.targetX);
            const ty = ctgt ? ctgt[1]! : context.param<number>(p + "targetY", frame, activeShot.targetY);
            const tz = (ctgt && ctgt.length >= 3) ? ctgt[2]! : context.param<number>(p + "targetZ", frame, activeShot.targetZ);
            forward = norm3([tx - camPos[0], ty - camPos[1], tz - camPos[2]], [0, 0, -1]);
            const worldDown: readonly [number, number, number] = Math.abs(forward[1]) > 0.999 ? [0, 0, -1] : [0, 1, 0];
            const right0 = norm3(cross3(forward, worldDown), [1, 0, 0]);
            const down0 = norm3(cross3(right0, forward), [0, 1, 0]);
            const rRad = (rollDeg * Math.PI) / 180;
            const cr = Math.cos(rRad), sr = Math.sin(rRad);
            right = [right0[0] * cr + down0[0] * sr, right0[1] * cr + down0[1] * sr, right0[2] * cr + down0[2] * sr];
            down = [-right0[0] * sr + down0[0] * cr, -right0[1] * sr + down0[1] * cr, -right0[2] * sr + down0[2] * cr];
          } else {
            const degX = context.param<number>(p + "rotationX", frame, activeShot.rotationX);
            const degY = context.param<number>(p + "rotationY", frame, activeShot.rotationY);
            const degZ = context.param<number>(p + "rotationZ", frame, activeShot.rotationZ) + rollDeg;
            const rx = (degX * Math.PI) / 180, ry = (degY * Math.PI) / 180, rz = ((degZ % 360) * Math.PI) / 180;
            const ccx = Math.cos(rx), ssx = Math.sin(rx);
            const ccy = Math.cos(ry), ssy = Math.sin(ry);
            const ccz = Math.cos(rz), ssz = Math.sin(rz);
            let camM: Mat4 = [
              ccz * ccy, ssz * ccy, -ssy, 0,
              ccz * ssy * ssx - ssz * ccx, ssz * ssy * ssx + ccz * ccx, ccy * ssx, 0,
              ccz * ssy * ccx + ssz * ssx, ssz * ssy * ccx - ccz * ssx, ccy * ccx, 0,
              cx, cy, cz, 1,
            ];
            if (parentM) camM = mat4Multiply(parentM, camM);
            camPos = [camM[12]!, camM[13]!, camM[14]!];
            right = norm3([camM[0]!, camM[1]!, camM[2]!], [1, 0, 0]);
            down = norm3([camM[4]!, camM[5]!, camM[6]!], [0, 1, 0]);
            forward = norm3([-camM[8]!, -camM[9]!, -camM[10]!], [0, 0, -1]);
          }
        }

        const focal = 1 / Math.tan((fov * Math.PI) / 360);
        const fx = focal / (data.canvasW / data.canvasH);
        const dotRP = right[0] * camPos[0] + right[1] * camPos[1] + right[2] * camPos[2];
        const dotDP = down[0] * camPos[0] + down[1] * camPos[1] + down[2] * camPos[2];
        const dotFP = forward[0] * camPos[0] + forward[1] * camPos[1] + forward[2] * camPos[2];
        const viewProj: Mat4 = [
          fx * right[0], -focal * down[0], 0.5 * forward[0], forward[0],
          fx * right[1], -focal * down[1], 0.5 * forward[1], forward[1],
          fx * right[2], -focal * down[2], 0.5 * forward[2], forward[2],
          -fx * dotRP, focal * dotDP, -0.5 * dotFP, -dotFP,
        ];

        const surfaces: unknown[] = [];
        const specs = data.surfaces ?? [];
        for (let i = 0; i < specs.length; i++) {
          const s = specs[i]!;
          const startR = parseExactRationalWire(s.start);
          const endR = parseExactRationalWire(s.end);
          const atEnd = compareRational(endR, compDurRat) >= 0 && compareRational(tComp, endR) <= 0;
          if (compareRational(tComp, startR) < 0 || (!atEnd && compareRational(tComp, endR) >= 0)) {
            surfaces.push(null);
            continue;
          }
          const p = s.prefix;
          const opacity = Math.max(0, Math.min(1, context.param<number>(p + "opacity", frame, s.opacity)));
          if (opacity <= 0) {
            surfaces.push(null);
            continue;
          }
          const pos = s.hasPosition ? context.param<readonly number[] | null>(p + "position", frame, [s.x, s.y, s.z]) : null;
          const x = pos ? pos[0]! : context.param<number>(p + "x", frame, s.x);
          const y = pos ? pos[1]! : context.param<number>(p + "y", frame, s.y);
          const z = (pos && pos.length >= 3) ? pos[2]! : context.param<number>(p + "z", frame, s.z);
          const sz = s.hasSize ? context.param<readonly number[] | null>(p + "size", frame, [s.width, s.height]) : null;
          const w = Math.max(1e-3, sz ? sz[0]! : context.param<number>(p + "width", frame, s.width));
          const h = Math.max(1e-3, sz ? sz[1]! : context.param<number>(p + "height", frame, s.height));
          const anc = s.hasAnchor ? context.param<readonly number[] | null>(p + "anchor", frame, [s.anchorX, s.anchorY]) : null;
          const ax = anc ? anc[0]! : context.param<number>(p + "anchorX", frame, s.anchorX);
          const ay = anc ? anc[1]! : context.param<number>(p + "anchorY", frame, s.anchorY);
          const sc = s.hasScale ? context.param<readonly number[] | null>(p + "scale", frame, [s.scaleX, s.scaleY]) : null;
          const sx = Math.max(0, sc ? sc[0]! : context.param<number>(p + "scaleX", frame, s.scaleX));
          const sy = Math.max(0, sc ? sc[1]! : context.param<number>(p + "scaleY", frame, s.scaleY));
          const degX = context.param<number>(p + "rotationX", frame, s.rotationX);
          const degY = context.param<number>(p + "rotationY", frame, s.rotationY);
          let degZ = context.param<number>(p + "rotationZ", frame, s.rotationZ);
          if (s.autoOrient) {
            const tan = context.paramTangent(p + "position", frame);
            if (tan && (tan[0]! !== 0 || tan[1]! !== 0)) {
              degZ += (Math.atan2(tan[1]!, tan[0]!) * 180) / Math.PI;
            }
          }
          const rx = (degX * Math.PI) / 180, ry = (degY * Math.PI) / 180, rz = ((degZ % 360) * Math.PI) / 180;
          const cx = Math.cos(rx), sxr = Math.sin(rx);
          const cy = Math.cos(ry), syr = Math.sin(ry);
          const cz = Math.cos(rz), szr = Math.sin(rz);
          const px = w * ax, py = h * ay;
          const tx = x + px, ty = y + py;
          const scx = (s.mirrored ? -1 : 1) * sx;
          const a00 = (cz * cy) * scx, a10 = (szr * cy) * scx, a20 = (-syr) * scx;
          const a01 = (cz * syr * sxr - szr * cx) * sy, a11 = (szr * syr * sxr + cz * cx) * sy, a21 = (cy * sxr) * sy;
          const a02 = cz * syr * cx + szr * sxr, a12 = szr * syr * cx - cz * sxr, a22 = cy * cx;
          let world: Mat4 = [
            a00, a10, a20, 0,
            a01, a11, a21, 0,
            a02, a12, a22, 0,
            tx - a00 * px - a01 * py, ty - a10 * px - a11 * py, z - a20 * px - a21 * py, 1,
          ];
          if (s.parentRig) {
            const parentWorld = evalRig(s.parentRig);
            if (parentWorld) world = mat4Multiply(parentWorld, world);
          }
          surfaces.push({
            matrix: world,
            width: w,
            height: h,
            opacity,
            blendMode: s.blendMode,
            backfaceVisible: s.backfaceVisible,
            mirrored: Boolean(s.mirrored),
          });
        }
        return { viewProj, cameraPos: camPos, forward, near, far, surfaces };
      };
    }

    case "color-grade": {
      const data = rawData as ColorGradeData;
      const b = data.base;
      const anim = data.animated;
      return (frame: SampleInstant) => {
        const val = (k: string, lo: number, hi: number): number =>
          Math.max(lo, Math.min(hi, context.param<number>(k, frame, b[k] ?? 0)));
        const out: Record<string, unknown> = {};
        if (anim.linear) {
          const exposure = val("exposure", -4, 4);
          const contrast = val("contrast", -1, 1);
          const temperature = val("temperature", -1, 1);
          const tint = val("tint", -1, 1);
          const saturation = val("saturation", -1, 1);
          const rolloff = val("rolloff", 0, 1);
          if (exposure === 0 && contrast === 0 && temperature === 0 && tint === 0 && saturation === 0 && rolloff === 0) {
            out.linear = undefined;
          } else {
            const red = Math.pow(2, temperature / 2);
            const green = Math.pow(2, -tint / 2);
            const blue = Math.pow(2, -temperature / 2);
            const gain = Math.pow(2, exposure) / (0.2126 * red + 0.7152 * green + 0.0722 * blue);
            out.linear = {
              gains: [red * gain, green * gain, blue * gain],
              contrast: Math.pow(2, contrast),
              pivot: 0.18,
              saturation: 1 + saturation,
              ...(rolloff === 0 ? {} : { highlightRolloff: rolloff }),
            };
          }
        }
        if (anim.correction) {
          const highlights = val("highlights", -1, 1);
          const shadows = val("shadows", -1, 1);
          const whites = val("whites", -1, 1);
          const blacks = val("blacks", -1, 1);
          const fade = val("fade", 0, 1);
          const vibrance = val("vibrance", -1, 1);
          const wheelAmount = val("wheels.amount", 0, 1);
          const curves: Partial<Record<PictureRgbCurveName, readonly number[]>> = {
            ...(data.staticCorrection?.curves ?? {}),
          };
          const toneRow = sampleToneCurveRow(highlights, shadows, whites, blacks);
          if (toneRow !== undefined) curves.tone = toneRow;
          const lumaRow = sampleFadeLumaRow(fade, data.staticCorrection?.baseLumaOffsets);
          if (lumaRow !== undefined) curves.luma = lumaRow;
          const wheelL = sampleWheelCurveRow(
            wheelAmount,
            val("wheels.global.lightness", -0.25, 0.25),
            val("wheels.shadows.lightness", -0.25, 0.25),
            val("wheels.midtones.lightness", -0.25, 0.25),
            val("wheels.highlights.lightness", -0.25, 0.25),
          );
          if (wheelL !== undefined) curves.wheelL = wheelL;
          const wheelA = sampleWheelCurveRow(
            wheelAmount,
            val("wheels.global.a", -0.1, 0.1),
            val("wheels.shadows.a", -0.1, 0.1),
            val("wheels.midtones.a", -0.1, 0.1),
            val("wheels.highlights.a", -0.1, 0.1),
          );
          if (wheelA !== undefined) curves.wheelA = wheelA;
          const wheelB = sampleWheelCurveRow(
            wheelAmount,
            val("wheels.global.b", -0.1, 0.1),
            val("wheels.shadows.b", -0.1, 0.1),
            val("wheels.midtones.b", -0.1, 0.1),
            val("wheels.highlights.b", -0.1, 0.1),
          );
          if (wheelB !== undefined) curves.wheelB = wheelB;
          const ranges = data.staticCorrection?.ranges;
          const hasRanges = ranges !== undefined && ranges.length > 0;
          out.correction = (Object.keys(curves).length === 0 && vibrance === 0 && !hasRanges)
            ? undefined
            : {
                curves,
                ...(vibrance === 0 ? {} : { vibrance }),
                ...(hasRanges ? { ranges } : {}),
              };
        }
        if (anim.detail) {
          const sharpen = val("sharpen", 0, 1);
          const clarity = val("clarity", -1, 1);
          const vignette = val("vignette", -1, 1);
          const grain = val("grain", 0, 1);
          out.detail = (sharpen || clarity || vignette || grain)
            ? { sharpen, clarity, vignette, ...(grain === 0 ? {} : { grain }) }
            : undefined;
        }
        if (anim.lutAmount) {
          out.lutAmount = val("lut.amount", 0, 1);
        }
        return out;
      };
    }
  }
}
