import {
  buildCameraViewProj,
  evaluateCameraPose,
  isSurfaceBackfaceCulled,
  project25dAboutCanvasCenter,
  projectPicture,
  transformPoint3,
  type Mat4,
  type PictureRect,
  type Vec3,
} from "@hypit/picture-program";
import {
  compareExactTemporalValues,
  exactTemporalRational,
  subtractExactTemporalValues,
  type ExactTemporalValue,
  type Rational,
} from "@hypit/temporal/algebra";
import {
  evaluateNleAnimatedTrack,
  evaluateNleAnimatedTrackTangent,
  isNlePointProjection3dTrack,
  isNleValueChannelRefTrack,
  type NleAnimatedTrack,
  type NleAnimatedVec2,
  type NleAnimatedVec3,
  type NlePointProjection3dTrack,
  type NleValueChannelRefTrack,
} from "../animated.js";
import {
  DEFAULT_NLE_CAMERA_FAR,
  DEFAULT_NLE_CAMERA_NEAR,
  DEFAULT_NLE_PERSPECTIVE,
  mat4Identity,
  mat4Multiply,
  nlePictureModel4x4,
  nleProject25dAboutCenter,
  nleRigTransform4x4,
  normalizeNlePictureFrame,
  normalizeNlePictureTransform,
} from "../picture.js";
import { nleItemEnd } from "../project.js";
import {
  isNlePictureSpace,
  isNlePictureStack,
  type NleComposition,
  type NlePictureLayer,
  type NlePicturePresentItem,
  type NlePictureRigItem,
  type NlePictureSpace,
  type NlePictureStack,
  type NlePictureTrack,
  type NleTimelineItemBase,
} from "../types.js";

export type NleStage1Rect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

export type NleStage1ItemLayout = {
  readonly itemId: string;
  readonly trackId: string;
  readonly trackIndex: number;
  readonly spaceId?: string;
  readonly name?: string;
  readonly effectiveOpacity: number;
  readonly visible: boolean;
  readonly backfaceCulled?: true;
  readonly screenBounds: NleStage1Rect;
  readonly coverage: number;
  readonly clippedRatio: number;
  readonly outOfBounds: boolean;
};

export type NleStage1OutOfBoundsEntry = {
  readonly itemId: string;
  readonly name?: string;
  readonly screenBounds: NleStage1Rect;
  readonly clippedRatio: number;
  readonly overflow: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  };
};

export type NleStage1OverlapEntry = {
  readonly a: string;
  readonly b: string;
  readonly aName?: string;
  readonly bName?: string;
  readonly intersection: NleStage1Rect;
  readonly iou: number;
  readonly minCoverage: number;
};

export type NleStage1LayoutAtSummary = {
  readonly canvas: { readonly width: number; readonly height: number };
  readonly visibleCount: number;
  readonly outOfBounds: readonly NleStage1OutOfBoundsEntry[];
  readonly overlaps: readonly NleStage1OverlapEntry[];
};

export type NleStage1LayoutAtResult = {
  readonly byItemId: ReadonlyMap<string, NleStage1ItemLayout>;
  readonly summary: NleStage1LayoutAtSummary;
};

type TrackPlacementContext = {
  readonly track: NlePictureTrack;
  readonly trackIndex: number;
  readonly space?: NlePictureSpace;
  readonly ancestorStacks: readonly NlePictureStack[];
};

type SpaceCameraState = {
  readonly camPos: Vec3;
  readonly near: number;
  readonly viewProj: Mat4;
  readonly screenFromWorld: Mat4;
};

type SpaceEntry = {
  readonly space: NlePictureSpace;
  readonly outerStacks: readonly NlePictureStack[];
};

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function roundRect(rect: PictureRect): NleStage1Rect {
  return {
    x: round1(rect.x),
    y: round1(rect.y),
    width: round1(Math.max(0, rect.width)),
    height: round1(Math.max(0, rect.height)),
  };
}

function applyAffineScalar(
  raw: number,
  scale: number | undefined,
  offset: number | undefined,
  min: number | undefined,
  max: number | undefined,
): number {
  let out = raw * (scale ?? 1) + (offset ?? 0);
  if (min !== undefined) out = Math.max(min, out);
  if (max !== undefined) out = Math.min(max, out);
  return out;
}

function applyAffineVec2(
  raw: readonly [number, number],
  scale: number | NleAnimatedVec2 | undefined,
  offset: number | NleAnimatedVec2 | undefined,
  min: number | undefined,
  max: number | undefined,
): readonly [number, number] {
  const sx = Array.isArray(scale) ? scale[0] : (scale ?? 1);
  const sy = Array.isArray(scale) ? scale[1] : (scale ?? 1);
  const ox = Array.isArray(offset) ? offset[0] : (offset ?? 0);
  const oy = Array.isArray(offset) ? offset[1] : (offset ?? 0);
  return [
    applyAffineScalar(raw[0], sx, ox, min, max),
    applyAffineScalar(raw[1], sy, oy, min, max),
  ];
}

function collectActiveTracks(
  layers: readonly NlePictureLayer[],
  ancestorEnabled: boolean,
  space: NlePictureSpace | undefined,
  ancestorStacks: readonly NlePictureStack[],
  out: TrackPlacementContext[],
  counter: { value: number },
): void {
  for (const layer of layers) {
    if (isNlePictureStack(layer)) {
      collectActiveTracks(
        layer.tracks,
        ancestorEnabled && layer.enabled,
        space,
        [...ancestorStacks, layer],
        out,
        counter,
      );
    } else if (isNlePictureSpace(layer)) {
      collectActiveTracks(
        layer.tracks,
        ancestorEnabled && layer.enabled,
        layer,
        ancestorStacks,
        out,
        counter,
      );
    } else {
      const trackIndex = counter.value++;
      if (ancestorEnabled && layer.enabled) {
        out.push({
          track: layer,
          trackIndex,
          ...(space === undefined ? {} : { space }),
          ancestorStacks,
        });
      }
    }
  }
}

function collectSpaces(
  layers: readonly NlePictureLayer[],
  outerStacks: readonly NlePictureStack[],
  out: Map<string, SpaceEntry>,
): void {
  for (const layer of layers) {
    if (isNlePictureStack(layer)) {
      collectSpaces(layer.tracks, [...outerStacks, layer], out);
    } else if (isNlePictureSpace(layer)) {
      out.set(layer.id, { space: layer, outerStacks });
    }
  }
}

function isActiveAt(
  at: ExactTemporalValue,
  item: NleTimelineItemBase,
  compositionDuration?: ExactTemporalValue,
): boolean {
  if (!item.enabled) return false;
  if (compareExactTemporalValues(at, item.start) < 0) return false;
  const end = nleItemEnd(item);
  if (compareExactTemporalValues(at, end) < 0) return true;
  return compositionDuration !== undefined
    && compareExactTemporalValues(at, compositionDuration) === 0
    && compareExactTemporalValues(end, compositionDuration) === 0;
}

/**
 * Pure Stage-1 zero-browser geometric layout & screen-bounds evaluator for a Composition at instant `at`.
 * Evaluates local keyframes, Composition `<val>` refs, `<rig>`/`<stack>` chains, `<space>` 3D cameras,
 * and `project-space` 3D->2D point projections synchronously from memory with zero GPU/browser startup.
 */
function createStage1Evaluator(
  composition: NleComposition,
  at: ExactTemporalValue,
  compositionDuration: ExactTemporalValue,
  allowProjectionAutoOrient = true,
) {
  const canvas = composition.picture.canvas;
  const canvasW = canvas.width;
  const canvasH = canvas.height;
  const canvasArea = Math.max(1, canvasW * canvasH);
  const atRat = exactTemporalRational(at);

  // 1. Evaluate Composition `<val>` channels once at `atRat`.
  const valTracksById = new Map((composition.values ?? []).map(v => [v.id, v]));
  const valValues = new Map<string, unknown>();
  for (const val of composition.values ?? []) {
    try {
      valValues.set(val.id, evaluateNleAnimatedTrack(val.track, atRat, compositionDuration));
    } catch {
      // Ignore unresolvable val channel during best-effort inspection.
    }
  }

  const evalValRef = (track: NleValueChannelRefTrack): unknown => {
    const raw = valValues.get(track.ref);
    if (raw === undefined) return undefined;
    if (track.component !== undefined && Array.isArray(raw)) {
      const idx = track.component === "x" ? 0 : track.component === "y" ? 1 : 2;
      const scalar = Number(raw[idx] ?? 0);
      return applyAffineScalar(
        scalar,
        typeof track.scale === "number" ? track.scale : undefined,
        typeof track.offset === "number" ? track.offset : undefined,
        track.min,
        track.max,
      );
    }
    if (typeof raw === "number") {
      return applyAffineScalar(
        raw,
        typeof track.scale === "number" ? track.scale : undefined,
        typeof track.offset === "number" ? track.offset : undefined,
        track.min,
        track.max,
      );
    }
    if (Array.isArray(raw) && raw.length >= 2) {
      const s = track.scale;
      const o = track.offset;
      const out = raw.map((entry, idx) => applyAffineScalar(
        Number(entry),
        Array.isArray(s) ? Number(s[idx] ?? 1) : (typeof s === "number" ? s : 1),
        Array.isArray(o) ? Number(o[idx] ?? 0) : (typeof o === "number" ? o : 0),
        track.min,
        track.max,
      ));
      return out;
    }
    return raw;
  };

  // Forward declarations for mutually recursive Rig / Space / Project3d resolution.
  const rigTracksById = new Map((composition.picture.rigs ?? []).map(r => [r.id, r]));
  const rigCache = new Map<string, Mat4>();
  const rigVisiting = new Set<string>();

  const spacesById = new Map<string, SpaceEntry>();
  collectSpaces(composition.picture.tracks, [], spacesById);
  const spaceCameraCache = new Map<string, SpaceCameraState>();

  const spaceItemWorldCache = new Map<string, { readonly world: Mat4; readonly width: number; readonly height: number }>();

  const evalAnyTrack = <T>(
    track: NleAnimatedTrack | undefined,
    localRat: Rational,
    itemDuration: ExactTemporalValue,
    fallback: T,
  ): T => {
    if (track === undefined) return fallback;
    if (isNleValueChannelRefTrack(track)) {
      const v = evalValRef(track);
      return v === undefined ? fallback : (v as T);
    }
    if (isNlePointProjection3dTrack(track)) {
      const projected = evalPointProjection3d(track);
      return projected === undefined ? fallback : (projected as T);
    }
    try {
      return evaluateNleAnimatedTrack(track, localRat, itemDuration) as T;
    } catch {
      return fallback;
    }
  };

  const evalNumberTrack = (
    track: NleAnimatedTrack | undefined,
    localRat: Rational,
    itemDuration: ExactTemporalValue,
    fallback: number,
  ): number => {
    const value = evalAnyTrack<unknown>(track, localRat, itemDuration, fallback);
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
  };

  const evalVecTrack = (
    track: NleAnimatedTrack | undefined,
    localRat: Rational,
    itemDuration: ExactTemporalValue,
  ): readonly number[] | undefined => {
    if (track === undefined) return undefined;
    const value = evalAnyTrack<unknown>(track, localRat, itemDuration, undefined);
    return Array.isArray(value) ? value.map(Number) : undefined;
  };

  const evalAutoOrientDelta = (
    positionTrack: NleAnimatedTrack | undefined,
    localRat: Rational,
    itemDuration: ExactTemporalValue,
  ): number => {
    if (
      positionTrack === undefined
      || !("autoOrient" in positionTrack)
      || positionTrack.autoOrient !== true
    ) {
      return 0;
    }
    try {
      if (isNleValueChannelRefTrack(positionTrack)) {
        const ch = valTracksById.get(positionTrack.ref);
        if (ch === undefined || (ch.track.type !== "vec2" && ch.track.type !== "vec3")) return 0;
        const tan = evaluateNleAnimatedTrackTangent(ch.track, atRat, compositionDuration);
        if (tan !== null) {
          const s = positionTrack.scale;
          const sx = Array.isArray(s) ? Number(s[0] ?? 1) : (typeof s === "number" ? s : 1);
          const sy = Array.isArray(s) ? Number(s[1] ?? 1) : (typeof s === "number" ? s : 1);
          const tx = tan[0] * sx;
          const ty = tan[1] * sy;
          if (tx !== 0 || ty !== 0) return (Math.atan2(ty, tx) * 180) / Math.PI;
        }
        return 0;
      }
      if (isNlePointProjection3dTrack(positionTrack)) {
        if (!allowProjectionAutoOrient) return 0;
        // Evaluate centered finite-difference tangent in screen space matching GPU evaluator.
        const dtSec = 1e-3;
        const dtVal: ExactTemporalValue = { ticks: "1", timeBase: { numerator: 1, denominator: 1000 } };
        const tMinus = subtractExactTemporalValues(at, dtVal);
        const tPlus: ExactTemporalValue = {
          ticks: String(BigInt(at.ticks) * 1000n + BigInt(at.timeBase.denominator)),
          timeBase: { numerator: at.timeBase.numerator, denominator: at.timeBase.denominator * 1000 },
        };
        const p0 = evalPointProjection3d(positionTrack, tMinus);
        const p1 = evalPointProjection3d(positionTrack, tPlus);
        if (Array.isArray(p0) && Array.isArray(p1)) {
          const tx = (Number(p1[0]) - Number(p0[0])) / (2 * dtSec);
          const ty = (Number(p1[1]) - Number(p0[1])) / (2 * dtSec);
          if (tx !== 0 || ty !== 0) return (Math.atan2(ty, tx) * 180) / Math.PI;
        }
        return 0;
      }
      const tan = evaluateNleAnimatedTrackTangent(
        positionTrack as Extract<NleAnimatedTrack, { readonly type?: "vec2" | "vec3" }>,
        localRat,
        itemDuration,
      );
      if (tan !== null && (tan[0] !== 0 || tan[1] !== 0)) {
        return (Math.atan2(tan[1], tan[0]) * 180) / Math.PI;
      }
    } catch {
      // Ignore degenerate tangents.
    }
    return 0;
  };

  // 2. Rig DAG evaluator.
  const evalRig = (rigId: string): Mat4 => {
    const cached = rigCache.get(rigId);
    if (cached !== undefined) return cached;
    if (rigVisiting.has(rigId)) return mat4Identity();
    rigVisiting.add(rigId);
    const rigTrack = rigTracksById.get(rigId);
    let result: Mat4 = mat4Identity();
    if (rigTrack !== undefined && rigTrack.enabled) {
      const sortedRigItems = [...rigTrack.items].sort((a, b) => compareExactTemporalValues(a.start, b.start));
      const activeItem: NlePictureRigItem | undefined = sortedRigItems.find(item => isActiveAt(at, item, compositionDuration));
      if (activeItem !== undefined) {
        const localRat = exactTemporalRational(subtractExactTemporalValues(at, activeItem.start));
        const dur = activeItem.duration;
        const t = activeItem.transform;
        const a = activeItem.animations;
        const pos = evalVecTrack(a?.position, localRat, dur);
        const sc = evalVecTrack(a?.scale, localRat, dur);
        const x = pos !== undefined ? pos[0]! : evalNumberTrack(a?.x, localRat, dur, t.x);
        const y = pos !== undefined ? pos[1]! : evalNumberTrack(a?.y, localRat, dur, t.y);
        const z = pos !== undefined && pos.length >= 3 ? pos[2]! : evalNumberTrack(a?.z, localRat, dur, t.z ?? 0);
        const scaleX = Math.max(0, sc !== undefined ? sc[0]! : evalNumberTrack(a?.scaleX, localRat, dur, t.scaleX ?? 1));
        const scaleY = Math.max(0, sc !== undefined ? sc[1]! : evalNumberTrack(a?.scaleY, localRat, dur, t.scaleY ?? 1));
        const scaleZ = Math.max(0, sc !== undefined && sc.length >= 3 ? sc[2]! : evalNumberTrack(a?.scaleZ, localRat, dur, t.scaleZ ?? 1));
        const rotationX = evalNumberTrack(a?.rotationX, localRat, dur, t.rotationX ?? 0);
        const rotationY = evalNumberTrack(a?.rotationY, localRat, dur, t.rotationY ?? 0);
        const rotationZ = evalNumberTrack(a?.rotationZ, localRat, dur, t.rotationZ ?? 0)
          + evalAutoOrientDelta(a?.position, localRat, dur);
        let localMat = nleRigTransform4x4({
          x, y, z, scaleX, scaleY, scaleZ, rotationX, rotationY, rotationZ,
          anchorX: t.anchorX ?? 0,
          anchorY: t.anchorY ?? 0,
        });
        if (t.parent !== undefined) {
          localMat = mat4Multiply(evalRig(t.parent), localMat);
        }
        result = localMat;
      }
    }
    rigVisiting.delete(rigId);
    rigCache.set(rigId, result);
    return result;
  };

  // 3. Space 3D camera evaluator (uses shared `@hypit/picture-program` camera pose + projection math).
  const evalSpaceCamera = (space: NlePictureSpace): SpaceCameraState => {
    const cached = spaceCameraCache.get(space.id);
    if (cached !== undefined) return cached;

    const defaultPersp = DEFAULT_NLE_PERSPECTIVE;
    const defaultFov = (2 * Math.atan((canvasH * 0.5) / defaultPersp) * 180) / Math.PI;
    let pose = {
      camPos: [canvasW * 0.5, canvasH * 0.5, defaultPersp] as [number, number, number],
      right: [1, 0, 0] as [number, number, number],
      down: [0, 1, 0] as [number, number, number],
      forward: [0, 0, -1] as [number, number, number],
      fov: defaultFov,
      near: DEFAULT_NLE_CAMERA_NEAR,
      far: DEFAULT_NLE_CAMERA_FAR,
    };

    const camTrack = space.camera;
    const sortedShots = camTrack !== undefined && camTrack.enabled
      ? [...camTrack.items].sort((a, b) => compareExactTemporalValues(a.start, b.start))
      : [];
    const activeShot = sortedShots.find(shot => isActiveAt(at, shot, compositionDuration));
    if (activeShot !== undefined) {
      const localRat = exactTemporalRational(subtractExactTemporalValues(at, activeShot.start));
      const dur = activeShot.duration;
      const c = activeShot.camera;
      const a = activeShot.animations;
      const cpos = evalVecTrack(a?.position, localRat, dur);
      const cx = cpos !== undefined ? cpos[0]! : evalNumberTrack(a?.x, localRat, dur, c.x);
      const cy = cpos !== undefined ? cpos[1]! : evalNumberTrack(a?.y, localRat, dur, c.y);
      const cz = cpos !== undefined && cpos.length >= 3 ? cpos[2]! : evalNumberTrack(a?.z, localRat, dur, c.z);
      const fov = evalNumberTrack(a?.fov, localRat, dur, c.fov ?? defaultFov);
      const near = Math.max(1e-3, c.near ?? DEFAULT_NLE_CAMERA_NEAR);
      const far = Math.max(near + 1, c.far ?? DEFAULT_NLE_CAMERA_FAR);
      const rollDeg = evalNumberTrack(a?.roll, localRat, dur, c.roll ?? 0);
      const parentMatrix = c.parent !== undefined ? evalRig(c.parent) : null;
      const hasLookAt = c.targetX !== undefined || c.targetY !== undefined || c.targetZ !== undefined
        || a?.target !== undefined || a?.targetX !== undefined || a?.targetY !== undefined || a?.targetZ !== undefined;
      if (hasLookAt) {
        const ctgt = evalVecTrack(a?.target, localRat, dur);
        pose = evaluateCameraPose({
          cx, cy, cz, fov, near, far, rollDeg, parentMatrix,
          orientation: {
            kind: "lookAt",
            tx: ctgt !== undefined ? ctgt[0]! : evalNumberTrack(a?.targetX, localRat, dur, c.targetX ?? canvasW * 0.5),
            ty: ctgt !== undefined ? ctgt[1]! : evalNumberTrack(a?.targetY, localRat, dur, c.targetY ?? canvasH * 0.5),
            tz: ctgt !== undefined && ctgt.length >= 3 ? ctgt[2]! : evalNumberTrack(a?.targetZ, localRat, dur, c.targetZ ?? 0),
          },
        });
      } else {
        pose = evaluateCameraPose({
          cx, cy, cz, fov, near, far, rollDeg, parentMatrix,
          orientation: {
            kind: "euler",
            rotationX: evalNumberTrack(a?.rotationX, localRat, dur, c.rotationX ?? 0),
            rotationY: evalNumberTrack(a?.rotationY, localRat, dur, c.rotationY ?? 0),
            rotationZ: evalNumberTrack(a?.rotationZ, localRat, dur, c.rotationZ ?? 0),
          },
        });
      }
    }

    const { viewProj, screenFromWorld } = buildCameraViewProj(pose, canvasW, Math.max(1, canvasH));
    const state: SpaceCameraState = { camPos: pose.camPos, near: pose.near, viewProj, screenFromWorld };
    spaceCameraCache.set(space.id, state);
    return state;
  };

  // Evaluate a Picture Present Item's local pose (used for both 3D space targets and top-level layout).
  const evalItemPose = (
    item: NlePicturePresentItem,
  ): {
    readonly width: number;
    readonly height: number;
    readonly opacity: number;
    readonly perspective: number;
    readonly mirrored: boolean;
    readonly backfaceVisible: boolean;
    readonly anchorX: number;
    readonly anchorY: number;
    readonly transform: {
      readonly x: number;
      readonly y: number;
      readonly z: number;
      readonly scaleX: number;
      readonly scaleY: number;
      readonly rotationX: number;
      readonly rotationY: number;
      readonly rotationZ: number;
      readonly mirrored: boolean;
      readonly anchorX: number;
      readonly anchorY: number;
      readonly perspective: number;
      readonly backfaceVisible: boolean;
    };
    readonly world: Mat4;
  } => {
    const localRat = exactTemporalRational(subtractExactTemporalValues(at, item.start));
    const dur = item.duration;
    const frame = normalizeNlePictureFrame(item.picture.frame);
    const t = normalizeNlePictureTransform(item.picture.transform) ?? { x: 0, y: 0 };
    const a = item.picture.animations;

    const sz = evalVecTrack(a?.size, localRat, dur);
    const width = Math.max(1e-3, sz !== undefined ? sz[0]! : evalNumberTrack(a?.width, localRat, dur, frame.width));
    const height = Math.max(1e-3, sz !== undefined ? sz[1]! : evalNumberTrack(a?.height, localRat, dur, frame.height));

    const pos = evalVecTrack(a?.position, localRat, dur);
    const x = pos !== undefined ? pos[0]! : evalNumberTrack(a?.x, localRat, dur, t.x ?? 0);
    const y = pos !== undefined ? pos[1]! : evalNumberTrack(a?.y, localRat, dur, t.y ?? 0);
    const z = pos !== undefined && pos.length >= 3 ? pos[2]! : evalNumberTrack(a?.z, localRat, dur, t.z ?? 0);

    const anc = evalVecTrack(a?.anchor, localRat, dur);
    const anchorX = anc !== undefined ? anc[0]! : evalNumberTrack(a?.anchorX, localRat, dur, t.anchorX ?? 0.5);
    const anchorY = anc !== undefined ? anc[1]! : evalNumberTrack(a?.anchorY, localRat, dur, t.anchorY ?? 0.5);

    const sc = evalVecTrack(a?.scale, localRat, dur);
    const scaleX = Math.max(0, sc !== undefined ? sc[0]! : evalNumberTrack(a?.scaleX, localRat, dur, t.scaleX ?? 1));
    const scaleY = Math.max(0, sc !== undefined ? sc[1]! : evalNumberTrack(a?.scaleY, localRat, dur, t.scaleY ?? 1));

    const rotationX = evalNumberTrack(a?.rotationX, localRat, dur, t.rotationX ?? 0);
    const rotationY = evalNumberTrack(a?.rotationY, localRat, dur, t.rotationY ?? 0);
    const rotationZ = evalNumberTrack(a?.rotationZ, localRat, dur, t.rotationZ ?? 0)
      + evalAutoOrientDelta(a?.position, localRat, dur);
    const perspective = Math.max(1, evalNumberTrack(a?.perspective, localRat, dur, t.perspective ?? DEFAULT_NLE_PERSPECTIVE));
    const opacity = Math.max(0, Math.min(1, evalNumberTrack(a?.opacity, localRat, dur, item.picture.opacity ?? 1)));
    const mirrored = t.mirrored === true;
    const backfaceVisible = t.backfaceVisible !== false;

    const evaluatedTransform = {
      x, y, z, scaleX, scaleY, rotationX, rotationY, rotationZ,
      mirrored, anchorX, anchorY, perspective, backfaceVisible,
    };
    let world = nlePictureModel4x4({ width, height }, evaluatedTransform);
    if (t.parent !== undefined) {
      world = mat4Multiply(evalRig(t.parent), world);
    }
    return {
      width, height, opacity, perspective, mirrored, backfaceVisible, anchorX, anchorY,
      transform: evaluatedTransform,
      world,
    };
  };

  // Pre-evaluate 3D Space surface worlds so `project-space` 2D overlays can reference them in any track order.
  for (const { space } of spacesById.values()) {
    if (!space.enabled) continue;
    for (const track of space.tracks) {
      if (!track.enabled) continue;
      for (const item of track.items) {
        if (item.kind !== "present" || !isActiveAt(at, item)) continue;
        const pose = evalItemPose(item);
        spaceItemWorldCache.set(`${space.id}\0${item.id}`, {
          world: pose.world,
          width: pose.width,
          height: pose.height,
        });
      }
    }
  }

  function isPointProjectionVisible(track: NleAnimatedTrack | undefined): boolean {
    if (track === undefined || !isNlePointProjection3dTrack(track)) return true;
    return evalPointProjection3d(track) !== undefined;
  }

  function evalPointProjection3d(track: NlePointProjection3dTrack, overrideAt?: ExactTemporalValue): unknown {
    if (overrideAt !== undefined) {
      return createStage1Evaluator(composition, overrideAt, compositionDuration, false).evalPointProjection3d(track);
    }
    const spaceEntry = spacesById.get(track.projectSpace);
    if (spaceEntry === undefined) return undefined;
    const { space, outerStacks } = spaceEntry;
    const cam = evalSpaceCamera(space);
    const pt: Vec3 = track.projectPoint ?? [0, 0, 0];
    let worldPt: Vec3 = pt;
    if (track.projectTarget !== undefined) {
      const target = spaceItemWorldCache.get(`${space.id}\0${track.projectTarget}`);
      if (target === undefined) return undefined;
      worldPt = transformPoint3(target.world, pt);
    } else if (track.projectRig !== undefined) {
      worldPt = transformPoint3(evalRig(track.projectRig), pt);
    }
    const m = cam.screenFromWorld;
    const wx = m[0]! * worldPt[0] + m[4]! * worldPt[1] + m[8]! * worldPt[2] + m[12]!;
    const wy = m[1]! * worldPt[0] + m[5]! * worldPt[1] + m[9]! * worldPt[2] + m[13]!;
    const ww = m[3]! * worldPt[0] + m[7]! * worldPt[1] + m[11]! * worldPt[2] + m[15]!;
    if (!(ww > Math.max(1e-3, cam.near))) return undefined;
    let sx = wx / ww;
    let sy = wy / ww;
    if (outerStacks.length > 0) {
      let om: Mat4 = mat4Identity();
      let stackPersp = DEFAULT_NLE_PERSPECTIVE;
      for (let i = outerStacks.length - 1; i >= 0; i -= 1) {
        const st = evalStackState(outerStacks[i]!);
        if (i === outerStacks.length - 1) stackPersp = st.perspective;
        om = mat4Multiply(st.matrix, om);
      }
      om = project25dAboutCanvasCenter(om, canvas, stackPersp);
      const ow = om[3]! * sx + om[7]! * sy + om[15]!;
      const safeOw = Math.abs(ow) > 1e-6 ? ow : 1;
      const nx = (om[0]! * sx + om[4]! * sy + om[12]!) / safeOw;
      const ny = (om[1]! * sx + om[5]! * sy + om[13]!) / safeOw;
      sx = nx;
      sy = ny;
    }
    const projected: readonly [number, number] = [sx, sy];
    if (track.component === "x" || track.component === "y") {
      return applyAffineScalar(
        track.component === "x" ? projected[0] : projected[1],
        typeof track.scale === "number" ? track.scale : undefined,
        typeof track.offset === "number" ? track.offset : undefined,
        track.min,
        track.max,
      );
    }
    return applyAffineVec2(projected, track.scale, track.offset, track.min, track.max);
  }

  // Evaluate ancestor Stack transform, opacity & perspective at `atRat`.
  const evalStackState = (stack: NlePictureStack): { readonly matrix: Mat4; readonly opacity: number; readonly perspective: number } => {
    const a = stack.animations;
    const opacityTrack = a !== undefined && "opacity" in a ? a.opacity : undefined;
    const baseOpacity = stack.isolate ? (stack.opacity ?? 1) : 1;
    const opacity = Math.max(0, Math.min(1, evalNumberTrack(opacityTrack, atRat, compositionDuration, baseOpacity)));
    const t = stack.transform;
    const perspectiveTrack = a !== undefined && "perspective" in a ? a.perspective : undefined;
    const perspective = Math.max(1, evalNumberTrack(perspectiveTrack, atRat, compositionDuration, t?.perspective ?? DEFAULT_NLE_PERSPECTIVE));
    const hasSpatial = t !== undefined || (a !== undefined && Object.keys(a).some(k => k !== "opacity"));
    if (!hasSpatial) return { matrix: mat4Identity(), opacity, perspective };
    const pos = evalVecTrack(a?.position, atRat, compositionDuration);
    const sc = evalVecTrack(a?.scale, atRat, compositionDuration);
    const x = pos !== undefined ? pos[0]! : evalNumberTrack(a?.x, atRat, compositionDuration, t?.x ?? 0);
    const y = pos !== undefined ? pos[1]! : evalNumberTrack(a?.y, atRat, compositionDuration, t?.y ?? 0);
    const z = pos !== undefined && pos.length >= 3 ? pos[2]! : evalNumberTrack(a?.z, atRat, compositionDuration, t?.z ?? 0);
    const scaleX = Math.max(0, sc !== undefined ? sc[0]! : evalNumberTrack(a?.scaleX, atRat, compositionDuration, t?.scaleX ?? 1));
    const scaleY = Math.max(0, sc !== undefined ? sc[1]! : evalNumberTrack(a?.scaleY, atRat, compositionDuration, t?.scaleY ?? 1));
    const scaleZ = Math.max(0, sc !== undefined && sc.length >= 3 ? sc[2]! : evalNumberTrack(a?.scaleZ, atRat, compositionDuration, t?.scaleZ ?? 1));
    const rotationX = evalNumberTrack(a?.rotationX, atRat, compositionDuration, t?.rotationX ?? 0);
    const rotationY = evalNumberTrack(a?.rotationY, atRat, compositionDuration, t?.rotationY ?? 0);
    const rotationZ = evalNumberTrack(a?.rotationZ, atRat, compositionDuration, t?.rotationZ ?? 0)
      + evalAutoOrientDelta(a?.position, atRat, compositionDuration);
    let mat = nleRigTransform4x4({
      x, y, z, scaleX, scaleY, scaleZ, rotationX, rotationY, rotationZ,
      anchorX: t?.anchorX ?? 0,
      anchorY: t?.anchorY ?? 0,
    });
    if (t?.parent !== undefined) {
      mat = mat4Multiply(evalRig(t.parent), mat);
    }
    return { matrix: mat, opacity, perspective };
  };

  const evaluateLayout = (): NleStage1LayoutAtResult => {
    // 4. Evaluate all active Picture Present items in Z-order.
    const activeTracks: TrackPlacementContext[] = [];
  collectActiveTracks(composition.picture.tracks, true, undefined, [], activeTracks, { value: 0 });

  const byItemId = new Map<string, NleStage1ItemLayout>();
  const orderedLayouts: NleStage1ItemLayout[] = [];

  for (const ctx of activeTracks) {
    let ancestorOpacity = 1;
    let ancestorMat: Mat4 = mat4Identity();
    let ancestorPersp = DEFAULT_NLE_PERSPECTIVE;
    // Apply stacks innermost -> outermost.
    for (let i = ctx.ancestorStacks.length - 1; i >= 0; i -= 1) {
      const st = evalStackState(ctx.ancestorStacks[i]!);
      if (i === ctx.ancestorStacks.length - 1) ancestorPersp = st.perspective;
      ancestorOpacity *= st.opacity;
      ancestorMat = mat4Multiply(st.matrix, ancestorMat);
    }
    if (ctx.space !== undefined) {
      const spaceOpacity = Math.max(
        0,
        Math.min(1, evalNumberTrack(ctx.space.animations?.opacity, atRat, compositionDuration, ctx.space.opacity ?? 1)),
      );
      ancestorOpacity *= spaceOpacity;
    }

    for (const item of ctx.track.items) {
      if (item.kind !== "present" || !isActiveAt(at, item, compositionDuration)) continue;
      const pose = evalItemPose(item);
      const effectiveOpacity = round3(pose.opacity * ancestorOpacity);
      let backfaceCulled = false;
      let projected: PictureRect;

      if (ctx.space !== undefined) {
        const cam = evalSpaceCamera(ctx.space);
        const world = pose.world;
        if (!pose.backfaceVisible) {
          backfaceCulled = isSurfaceBackfaceCulled(
            world,
            [pose.width * pose.anchorX, pose.height * pose.anchorY],
            cam.camPos,
            pose.mirrored,
          );
        }
        const outerStackMat = ctx.ancestorStacks.length > 0
          ? nleProject25dAboutCenter(ancestorMat, canvas, ancestorPersp)
          : ancestorMat;
        const mvp = mat4Multiply(outerStackMat, mat4Multiply(cam.screenFromWorld, world));
        projected = backfaceCulled
          ? { x: 0, y: 0, width: 0, height: 0 }
          : projectPicture({ x: 0, y: 0, width: pose.width, height: pose.height }, mvp);
      } else {
        const world = mat4Multiply(ancestorMat, pose.world);
        if (!pose.backfaceVisible) {
          backfaceCulled = isSurfaceBackfaceCulled(
            world,
            [pose.width * pose.anchorX, pose.height * pose.anchorY],
            [canvasW * 0.5, canvasH * 0.5, pose.perspective],
            pose.mirrored,
          );
        }
        const mat25d = nleProject25dAboutCenter(world, canvas, pose.perspective);
        projected = backfaceCulled
          ? { x: 0, y: 0, width: 0, height: 0 }
          : projectPicture({ x: 0, y: 0, width: pose.width, height: pose.height }, mat25d);
      }

      const rawArea = Math.max(0, projected.width) * Math.max(0, projected.height);
      const clampedL = Math.max(0, projected.x);
      const clampedT = Math.max(0, projected.y);
      const clampedR = Math.min(canvasW, projected.x + projected.width);
      const clampedB = Math.min(canvasH, projected.y + projected.height);
      const clampedArea = Math.max(0, clampedR - clampedL) * Math.max(0, clampedB - clampedT);
      const clippedRatio = rawArea > 1e-3 ? Math.max(0, Math.min(1, 1 - clampedArea / rawArea)) : 0;
      const coverage = clampedArea / canvasArea;
      const projectionHidden = !isPointProjectionVisible(item.picture.animations?.position)
        || !isPointProjectionVisible(item.picture.animations?.x)
        || !isPointProjectionVisible(item.picture.animations?.y);
      const visible = effectiveOpacity > 0.001 && !backfaceCulled && !projectionHidden && clampedArea > 1e-2;
      const overflowL = Math.max(0, -projected.x);
      const overflowT = Math.max(0, -projected.y);
      const overflowR = Math.max(0, projected.x + projected.width - canvasW);
      const overflowB = Math.max(0, projected.y + projected.height - canvasH);
      const isFullBleedBackdrop = coverage >= 0.95;
      const outOfBounds = visible && !isFullBleedBackdrop && (overflowL > 1 || overflowT > 1 || overflowR > 1 || overflowB > 1);

      const layout: NleStage1ItemLayout = {
        itemId: item.id,
        trackId: ctx.track.id,
        trackIndex: ctx.trackIndex,
        ...(ctx.space === undefined ? {} : { spaceId: ctx.space.id }),
        ...(item.name === undefined ? {} : { name: item.name }),
        effectiveOpacity,
        visible,
        ...(backfaceCulled ? { backfaceCulled: true as const } : {}),
        screenBounds: roundRect(projected),
        coverage: round3(coverage),
        clippedRatio: round3(clippedRatio),
        outOfBounds,
      };
      byItemId.set(item.id, layout);
      orderedLayouts.push(layout);
    }
  }

  // 5. Build layout diagnostics (`outOfBounds` + pairwise foreground `overlaps`).
  const outOfBounds: NleStage1OutOfBoundsEntry[] = [];
  const foregroundForOverlaps: NleStage1ItemLayout[] = [];

  for (const layout of orderedLayouts) {
    if (!layout.visible) continue;
    if (layout.outOfBounds) {
      const b = layout.screenBounds;
      outOfBounds.push({
        itemId: layout.itemId,
        ...(layout.name === undefined ? {} : { name: layout.name }),
        screenBounds: b,
        clippedRatio: layout.clippedRatio,
        overflow: {
          left: round1(Math.max(0, -b.x)),
          top: round1(Math.max(0, -b.y)),
          right: round1(Math.max(0, b.x + b.width - canvasW)),
          bottom: round1(Math.max(0, b.y + b.height - canvasH)),
        },
      });
    }
    // Skip full-frame backdrops (>= 85% canvas coverage) from pairwise foreground overlap reports.
    if (layout.coverage < 0.85) {
      foregroundForOverlaps.push(layout);
    }
  }

  const overlaps: NleStage1OverlapEntry[] = [];
  for (let i = 0; i < foregroundForOverlaps.length; i += 1) {
    const a = foregroundForOverlaps[i]!;
    const ab = a.screenBounds;
    const areaA = ab.width * ab.height;
    if (areaA <= 1) continue;
    for (let j = i + 1; j < foregroundForOverlaps.length; j += 1) {
      const b = foregroundForOverlaps[j]!;
      const bb = b.screenBounds;
      const areaB = bb.width * bb.height;
      if (areaB <= 1) continue;
      const ix0 = Math.max(ab.x, bb.x);
      const iy0 = Math.max(ab.y, bb.y);
      const ix1 = Math.min(ab.x + ab.width, bb.x + bb.width);
      const iy1 = Math.min(ab.y + ab.height, bb.y + bb.height);
      const iw = ix1 - ix0;
      const ih = iy1 - iy0;
      if (iw <= 0 || ih <= 0) continue;
      const interArea = iw * ih;
      if (interArea <= 4) continue;
      const unionArea = areaA + areaB - interArea;
      const iou = unionArea > 0 ? interArea / unionArea : 0;
      const minCoverage = interArea / Math.min(areaA, areaB);
      overlaps.push({
        a: a.itemId,
        b: b.itemId,
        ...(a.name === undefined ? {} : { aName: a.name }),
        ...(b.name === undefined ? {} : { bName: b.name }),
        intersection: { x: round1(ix0), y: round1(iy0), width: round1(iw), height: round1(ih) },
        iou: round3(iou),
        minCoverage: round3(minCoverage),
      });
    }
  }
  overlaps.sort((x, y) => y.minCoverage - x.minCoverage || y.iou - x.iou);

  const visibleCount = orderedLayouts.reduce((acc, item) => acc + (item.visible ? 1 : 0), 0);
  return {
    byItemId,
    summary: {
      canvas: { width: canvasW, height: canvasH },
      visibleCount,
      outOfBounds,
      overlaps,
    },
  };
  };

  return { evalPointProjection3d, evaluateLayout };
}

export function evaluateNleCompositionLayoutAt(
  composition: NleComposition,
  at: ExactTemporalValue,
  compositionDuration: ExactTemporalValue,
): NleStage1LayoutAtResult {
  return createStage1Evaluator(composition, at, compositionDuration).evaluateLayout();
}
