import {
  exactTemporalRational,
  parseExactRationalWire,
  rationalToNumber,
  type ExactRationalWire,
  type ExactTemporalValue,
  type Rational,
} from "@hypit/temporal/algebra";
import type { PictureBuiltinEvaluatorId } from "../gpu-compositor.js";
import type { PictureRect } from "../picture-space.js";
import {
  evaluateParametricRgbTransfer,
  type PictureRgbTransferAnimatedStages,
  type PictureRgbTransferStaticCorrection,
} from "../rgb-transfer.js";
import {
  buildCameraViewProj,
  composeRigModel4x4,
  composeSurfaceModel4x4,
  createScene3dRigEvaluator,
  evalScene3dXform,
  evaluateScene3dCameraShots,
  evaluateScene3dSurfaceModel,
  evaluateStackChainTransform,
  isRationalWindowActive,
  isSurfaceBackfaceCulled,
  project25dAboutCanvasCenter,
  type Scene3dCameraShotSpec,
  type Scene3dParamReader,
  type Scene3dRigsTable,
  type Scene3dSurfaceSpec,
  type Scene3dXformSpec,
} from "../scene-3d.js";
import { mat4Multiply, type Mat4 } from "../space-math.js";
import type { SampleInstant } from "../temporal-footprint.js";

export type BuiltinEvaluatorContext = {
  readonly reference: Readonly<PictureRect>;
  readonly frameRate: number;
  resource(id: string): string | undefined;
  param<T = unknown>(name: string, instant: SampleInstant, fallback?: T): T;
  paramTangent(name: string, instant: SampleInstant): readonly number[] | null;
  paramVisible(name: string, instant: SampleInstant): boolean;
  controlTimeRat(name: string, instant: SampleInstant): Rational;
};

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
};

type WorldTransformData = {
  readonly hasPosition: boolean;
  readonly hasSize: boolean;
  readonly hasAnchor: boolean;
  readonly hasScale: boolean;
  readonly autoOrient: boolean;
  readonly base: SpatialItemBase;
  readonly parentRig?: string;
  readonly inheritedStacks?: readonly Scene3dXformSpec[];
  readonly rigs?: Scene3dRigsTable;
  readonly compDuration?: ExactRationalWire;
  readonly canvasCx: number;
  readonly canvasCy: number;
};

type StackTransformData = {
  readonly stacks: readonly Scene3dXformSpec[];
  readonly rigs?: Scene3dRigsTable;
  readonly compDuration?: ExactRationalWire;
  readonly canvasCx: number;
  readonly canvasCy: number;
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
  readonly rigs?: Scene3dRigsTable;
  readonly cameraShots?: readonly Scene3dCameraShotSpec[];
  readonly surfaces?: readonly Scene3dSurfaceSpec[];
};

type SpatialEasingKind = "linear" | "ease-in" | "ease-out" | "ease-in-out";

type SpatialEdgeWipeData = {
  readonly control?: string;
  readonly controlDuration: ExactTemporalValue;
  readonly direction: "right" | "left" | "down" | "up";
  readonly from: number;
  readonly to: number;
  readonly easing: SpatialEasingKind;
};

type SpatialPerspectivePose = {
  readonly offset: readonly [number, number];
  readonly z: number;
  readonly rotateX: number;
  readonly rotateY: number;
  readonly rotateZ: number;
  readonly scale: number;
};

type SpatialPerspectiveFlightData = {
  readonly control?: string;
  readonly controlDuration: ExactTemporalValue;
  readonly perspective: number;
  readonly origin: readonly [number, number];
  readonly easing: SpatialEasingKind;
  readonly from: SpatialPerspectivePose;
  readonly to: SpatialPerspectivePose;
};

function evalQuadEase(t: number, kind: SpatialEasingKind): number {
  if (kind === "ease-in") return t * t;
  if (kind === "ease-out") return 1 - (1 - t) * (1 - t);
  if (kind === "ease-in-out") return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
  return t;
}

function evalCubicEase(t: number, kind: SpatialEasingKind): number {
  if (kind === "ease-in") return t * t * t;
  if (kind === "ease-out") return 1 - Math.pow(1 - t, 3);
  if (kind === "ease-in-out") return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  return t;
}

type RgbTransferParamsData = {
  readonly base: Readonly<Record<string, number>>;
  readonly animated: PictureRgbTransferAnimatedStages;
  readonly staticCorrection?: PictureRgbTransferStaticCorrection;
};

function makeFrameReader(context: BuiltinEvaluatorContext, frame: SampleInstant): Scene3dParamReader {
  return {
    param<T = unknown>(name: string, fallback: T): T {
      return context.param<T>(name, frame, fallback);
    },
    paramTangent(name: string): readonly number[] | null {
      return context.paramTangent(name, frame);
    },
  };
}

/**
 * Native TypeScript evaluator registry for built-in NLE & parametric RGB-transfer animations.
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

    case "nle-stack-transform": {
      const data = rawData as StackTransformData;
      const compDurRat = data.compDuration !== undefined ? parseExactRationalWire(data.compDuration) : undefined;
      const canvas = { width: data.canvasCx * 2, height: data.canvasCy * 2 };
      return (frame: SampleInstant) => {
        let compTimeRat: Rational | null = null;
        const getCompTimeRat = () => (compTimeRat ??= context.controlTimeRat("comp", frame));
        const reader = makeFrameReader(context, frame);
        const evalRig = createScene3dRigEvaluator(data.rigs, getCompTimeRat, compDurRat, reader);
        return { transform: evaluateStackChainTransform(data.stacks, evalRig, reader, canvas) };
      };
    }

    case "nle-world-transform": {
      const data = rawData as WorldTransformData;
      const b = data.base;
      const canvasCx = data.canvasCx;
      const canvasCy = data.canvasCy;
      const canvas = { width: canvasCx * 2, height: canvasCy * 2 };
      const compDurRat = data.compDuration !== undefined ? parseExactRationalWire(data.compDuration) : undefined;
      return (frame: SampleInstant) => {
        if (
          (data.hasPosition && !context.paramVisible("position", frame))
          || (!data.hasPosition && (!context.paramVisible("x", frame) || !context.paramVisible("y", frame)))
        ) {
          return { opacity: 0 };
        }
        const reader = makeFrameReader(context, frame);
        const baseZ = b.z ?? 0;
        const pos = data.hasPosition ? reader.param<readonly number[] | null>("position", [b.x, b.y, baseZ]) : null;
        const x = pos ? pos[0]! : reader.param<number>("x", b.x);
        const y = pos ? pos[1]! : reader.param<number>("y", b.y);
        const z = (pos && pos.length >= 3) ? pos[2]! : reader.param<number>("z", baseZ);
        const sz = data.hasSize ? reader.param<readonly number[] | null>("size", [b.width, b.height]) : null;
        const w = Math.max(1e-3, sz ? sz[0]! : reader.param<number>("width", b.width));
        const h = Math.max(1e-3, sz ? sz[1]! : reader.param<number>("height", b.height));
        const anc = data.hasAnchor ? reader.param<readonly number[] | null>("anchor", [b.anchorX, b.anchorY]) : null;
        const ax = anc ? anc[0]! : reader.param<number>("anchorX", b.anchorX);
        const ay = anc ? anc[1]! : reader.param<number>("anchorY", b.anchorY);
        const sc = data.hasScale ? reader.param<readonly number[] | null>("scale", [b.scaleX, b.scaleY]) : null;
        const sx = Math.max(0, sc ? sc[0]! : reader.param<number>("scaleX", b.scaleX));
        const sy = Math.max(0, sc ? sc[1]! : reader.param<number>("scaleY", b.scaleY));
        const degX = reader.param<number>("rotationX", b.rotationX);
        const degY = reader.param<number>("rotationY", b.rotationY);
        let degZ = reader.param<number>("rotationZ", b.rotationZ);
        if (data.autoOrient) {
          const tan = reader.paramTangent("position");
          if (tan && (tan[0]! !== 0 || tan[1]! !== 0)) {
            degZ += (Math.atan2(tan[1]!, tan[0]!) * 180) / Math.PI;
          }
        }
        let compTimeRat: Rational | null = null;
        const getCompTimeRat = () => (compTimeRat ??= context.controlTimeRat("comp", frame));
        const evalRig = createScene3dRigEvaluator(data.rigs, getCompTimeRat, compDurRat, reader);
        let world: Mat4 = composeSurfaceModel4x4({ width: w, height: h }, {
          x, y, z, scaleX: sx, scaleY: sy, rotationX: degX, rotationY: degY, rotationZ: degZ,
          anchorX: ax, anchorY: ay,
          ...(b.mirrored ? { mirrored: true } : {}),
        });
        if (data.parentRig) {
          const parentWorld = evalRig(data.parentRig);
          if (parentWorld) world = mat4Multiply(parentWorld, world);
        }
        if (data.inheritedStacks) {
          for (let s = 0; s < data.inheritedStacks.length; s++) {
            const spec = data.inheritedStacks[s]!;
            let sm: Mat4 = evalScene3dXform(spec, reader);
            if (spec.parent) {
              const pm = evalRig(spec.parent);
              if (pm) sm = mat4Multiply(pm, sm);
            }
            world = mat4Multiply(sm, world);
          }
        }
        const persp = Math.max(1, reader.param<number>("perspective", b.perspective));
        if (
          b.backfaceVisible === false
          && isSurfaceBackfaceCulled(world, [w * ax, h * ay], [canvasCx, canvasCy, persp], Boolean(b.mirrored))
        ) {
          return { opacity: 0 };
        }
        return {
          transform: project25dAboutCanvasCenter(world, canvas, persp),
        };
      };
    }

    case "nle-space-3d": {
      const data = rawData as Space3dData;
      const compDurRat = parseExactRationalWire(data.compDuration);
      return (frame: SampleInstant) => {
        const tComp = context.controlTimeRat("comp", frame);
        const reader = makeFrameReader(context, frame);
        const evalRig = createScene3dRigEvaluator(data.rigs, () => tComp, compDurRat, reader);
        const cam = evaluateScene3dCameraShots(
          data.cameraShots,
          tComp,
          compDurRat,
          {
            canvasCx: data.canvasCx,
            canvasCy: data.canvasCy,
            defaultPersp: data.defaultPersp,
            defaultFov: data.defaultFov,
            defaultNear: data.defaultNear,
            defaultFar: data.defaultFar,
          },
          evalRig,
          reader,
        );
        const { viewProj } = buildCameraViewProj(cam, data.canvasW, data.canvasH);
        const surfaces: unknown[] = [];
        const specs = data.surfaces ?? [];
        for (let i = 0; i < specs.length; i++) {
          const s = specs[i]!;
          if (!isRationalWindowActive(tComp, s.start, s.end, compDurRat)) {
            surfaces.push(null);
            continue;
          }
          const opacity = Math.max(0, Math.min(1, reader.param<number>(s.prefix + "opacity", s.opacity ?? 1)));
          if (opacity <= 0) {
            surfaces.push(null);
            continue;
          }
          const { world, width, height } = evaluateScene3dSurfaceModel(s, evalRig, reader);
          surfaces.push({
            matrix: world,
            width,
            height,
            opacity,
            blendMode: s.blendMode,
            backfaceVisible: s.backfaceVisible,
            mirrored: Boolean(s.mirrored),
          });
        }
        return { viewProj, cameraPos: cam.camPos, forward: cam.forward, near: cam.near, far: cam.far, surfaces };
      };
    }

    case "spatial-edge-wipe": {
      const data = rawData as SpatialEdgeWipeData;
      const control = data.control ?? "control";
      const durationSec = rationalToNumber(exactTemporalRational(data.controlDuration));
      const sideIdx = data.direction === "up" ? 0 : data.direction === "down" ? 2 : data.direction === "left" ? 3 : 1;
      return (frame: SampleInstant) => {
        const rawProgress = durationSec > 0
          ? Math.min(1, Math.max(0, rationalToNumber(context.controlTimeRat(control, frame)) / durationSec))
          : 1;
        const p = evalQuadEase(rawProgress, data.easing);
        const hidden = Math.max(0, Math.min(1, (100 - (data.from + (data.to - data.from) * p)) / 100));
        const edges: [number, number, number, number] = [0, 0, 0, 0];
        edges[sideIdx] = hidden;
        return { clipInset: edges };
      };
    }

    case "spatial-perspective-flight": {
      const data = rawData as SpatialPerspectiveFlightData;
      const control = data.control ?? "control";
      const durationSec = rationalToNumber(exactTemporalRational(data.controlDuration));
      const invPersp = -1 / Math.max(1, data.perspective);
      return (frame: SampleInstant) => {
        const rawProgress = durationSec > 0
          ? Math.min(1, Math.max(0, rationalToNumber(context.controlTimeRat(control, frame)) / durationSec))
          : 1;
        const t = evalCubicEase(rawProgress, data.easing);
        const mix = (a: number, b: number) => a + (b - a) * t;
        const x = mix(data.from.offset[0], data.to.offset[0]);
        const y = mix(data.from.offset[1], data.to.offset[1]);
        const z = mix(data.from.z, data.to.z);
        const rx = mix(data.from.rotateX, data.to.rotateX);
        const ry = mix(data.from.rotateY, data.to.rotateY);
        const rz = mix(data.from.rotateZ, data.to.rotateZ);
        const s = mix(data.from.scale, data.to.scale) / 100;
        const ox = context.reference.width * (data.origin[0] / 100);
        const oy = context.reference.height * (data.origin[1] / 100);
        const translateAndProject: Mat4 = [
          1, 0, 0, 0,
          0, 1, 0, 0,
          ox * invPersp, oy * invPersp, 1, invPersp,
          ox, oy, 0, 1,
        ];
        const model = composeRigModel4x4({
          x, y, z, scaleX: s, scaleY: s, scaleZ: s,
          rotationX: rx, rotationY: ry, rotationZ: rz,
          anchorX: ox, anchorY: oy,
        });
        return { transform: mat4Multiply(translateAndProject, model) };
      };
    }

    case "rgb-transfer-params": {
      const data = rawData as RgbTransferParamsData;
      const b = data.base;
      const stages = data.animated;
      return (frame: SampleInstant) => evaluateParametricRgbTransfer(
        (k, lo, hi) => Math.max(lo, Math.min(hi, context.param<number>(k, frame, b[k] ?? 0))),
        data.staticCorrection,
        stages,
      );
    }
  }
}
