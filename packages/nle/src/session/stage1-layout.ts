import { projectPicture, type PictureRect } from "@hypit/picture-program";
import { compareExactTemporalValues, exactTemporalRational, subtractExactTemporalValues, type ExactTemporalValue } from "@hypit/temporal/algebra";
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
  DEFAULT_NLE_CAMERA_NEAR,
  DEFAULT_NLE_PERSPECTIVE,
  isNlePictureBackfaceCulled,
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

type Mat4 = readonly number[];
type Vec3 = readonly [number, number, number];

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

function exactToSeconds(value: ExactTemporalValue): number {
  const r = exactTemporalRational(value);
  return Number(r.numerator) / Number(r.denominator);
}

function norm3(v: Vec3, fallback: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  return len > 1e-9 ? [v[0] / len, v[1] / len, v[2] / len] : fallback;
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function xformPoint3(m: Mat4, p: Vec3): Vec3 {
  return [
    m[0]! * p[0] + m[4]! * p[1] + m[8]! * p[2] + m[12]!,
    m[1]! * p[0] + m[5]! * p[1] + m[9]! * p[2] + m[13]!,
    m[2]! * p[0] + m[6]! * p[1] + m[10]! * p[2] + m[14]!,
  ];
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

function isActiveAt(at: ExactTemporalValue, item: NleTimelineItemBase): boolean {
  return item.enabled
    && compareExactTemporalValues(at, item.start) >= 0
    && compareExactTemporalValues(at, nleItemEnd(item)) < 0;
}

/**
 * Pure Stage-1 zero-browser geometric layout & screen-bounds evaluator for a Composition at instant `at`.
 * Evaluates local keyframes, Composition `<val>` refs, `<rig>`/`<stack>` chains, `<space>` 3D cameras,
 * and `project-space` 3D->2D point projections synchronously from memory with zero GPU/browser startup.
 */
export function evaluateNleCompositionLayoutAt(
  composition: NleComposition,
  at: ExactTemporalValue,
  compositionDuration: ExactTemporalValue,
): NleStage1LayoutAtResult {
  const canvas = composition.picture.canvas;
  const canvasW = canvas.width;
  const canvasH = canvas.height;
  const canvasArea = Math.max(1, canvasW * canvasH);
  const atSec = exactToSeconds(at);
  const compDurSec = Math.max(1e-6, exactToSeconds(compositionDuration));

  // 1. Evaluate Composition `<val>` channels once at `atSec`.
  const valValues = new Map<string, unknown>();
  for (const val of composition.values ?? []) {
    try {
      valValues.set(val.id, evaluateNleAnimatedTrack(val.track, atSec, compDurSec));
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
    localSec: number,
    durSec: number,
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
      return evaluateNleAnimatedTrack(track, localSec, Math.max(1e-6, durSec)) as T;
    } catch {
      return fallback;
    }
  };

  const evalNumberTrack = (
    track: NleAnimatedTrack | undefined,
    localSec: number,
    durSec: number,
    fallback: number,
  ): number => {
    const value = evalAnyTrack<unknown>(track, localSec, durSec, fallback);
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
  };

  const evalVecTrack = (
    track: NleAnimatedTrack | undefined,
    localSec: number,
    durSec: number,
  ): readonly number[] | undefined => {
    if (track === undefined) return undefined;
    const value = evalAnyTrack<unknown>(track, localSec, durSec, undefined);
    return Array.isArray(value) ? value.map(Number) : undefined;
  };

  const evalAutoOrientDelta = (
    positionTrack: NleAnimatedTrack | undefined,
    localSec: number,
    durSec: number,
  ): number => {
    if (
      positionTrack === undefined
      || isNleValueChannelRefTrack(positionTrack)
      || isNlePointProjection3dTrack(positionTrack)
      || !("autoOrient" in positionTrack)
      || positionTrack.autoOrient !== true
    ) {
      return 0;
    }
    try {
      const tan = evaluateNleAnimatedTrackTangent(
        positionTrack as Extract<NleAnimatedTrack, { readonly type?: "vec2" | "vec3" }>,
        localSec,
        Math.max(1e-6, durSec),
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
      const activeItem: NlePictureRigItem | undefined = rigTrack.items.find(item => isActiveAt(at, item));
      if (activeItem !== undefined) {
        const localSec = exactToSeconds(subtractExactTemporalValues(at, activeItem.start));
        const durSec = exactToSeconds(activeItem.duration);
        const t = activeItem.transform;
        const a = activeItem.animations;
        const pos = evalVecTrack(a?.position, localSec, durSec);
        const sc = evalVecTrack(a?.scale, localSec, durSec);
        const x = pos !== undefined ? pos[0]! : evalNumberTrack(a?.x, localSec, durSec, t.x);
        const y = pos !== undefined ? pos[1]! : evalNumberTrack(a?.y, localSec, durSec, t.y);
        const z = pos !== undefined && pos.length >= 3 ? pos[2]! : evalNumberTrack(a?.z, localSec, durSec, t.z ?? 0);
        const scaleX = Math.max(0, sc !== undefined ? sc[0]! : evalNumberTrack(a?.scaleX, localSec, durSec, t.scaleX ?? 1));
        const scaleY = Math.max(0, sc !== undefined ? sc[1]! : evalNumberTrack(a?.scaleY, localSec, durSec, t.scaleY ?? 1));
        const scaleZ = Math.max(0, sc !== undefined && sc.length >= 3 ? sc[2]! : evalNumberTrack(a?.scaleZ, localSec, durSec, t.scaleZ ?? 1));
        const rotationX = evalNumberTrack(a?.rotationX, localSec, durSec, t.rotationX ?? 0);
        const rotationY = evalNumberTrack(a?.rotationY, localSec, durSec, t.rotationY ?? 0);
        const rotationZ = evalNumberTrack(a?.rotationZ, localSec, durSec, t.rotationZ ?? 0)
          + evalAutoOrientDelta(a?.position, localSec, durSec);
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

  // Screen mapping from NDC [-1, 1]^2 (Y-up) to canvas pixels [0, canvasW] x [0, canvasH] (Y-down).
  const screenFromNdc: Mat4 = [
    canvasW * 0.5, 0, 0, 0,
    0, -canvasH * 0.5, 0, 0,
    0, 0, 1, 0,
    canvasW * 0.5, canvasH * 0.5, 0, 1,
  ];

  // 3. Space 3D camera evaluator (matches `builtin-evaluators.ts` space-3d exactly).
  const evalSpaceCamera = (space: NlePictureSpace): SpaceCameraState => {
    const cached = spaceCameraCache.get(space.id);
    if (cached !== undefined) return cached;

    const defaultPersp = DEFAULT_NLE_PERSPECTIVE;
    let camPos: Vec3 = [canvasW * 0.5, canvasH * 0.5, defaultPersp];
    let right: Vec3 = [1, 0, 0];
    let down: Vec3 = [0, 1, 0];
    let forward: Vec3 = [0, 0, -1];
    let fov = (2 * Math.atan((canvasH * 0.5) / defaultPersp) * 180) / Math.PI;
    let near = DEFAULT_NLE_CAMERA_NEAR;

    const camTrack = space.camera;
    const activeShot = camTrack !== undefined && camTrack.enabled
      ? camTrack.items.find(shot => isActiveAt(at, shot))
      : undefined;
    if (activeShot !== undefined) {
      const localSec = exactToSeconds(subtractExactTemporalValues(at, activeShot.start));
      const durSec = exactToSeconds(activeShot.duration);
      const c = activeShot.camera;
      const a = activeShot.animations;
      const cpos = evalVecTrack(a?.position, localSec, durSec);
      const cx = cpos !== undefined ? cpos[0]! : evalNumberTrack(a?.x, localSec, durSec, c.x);
      const cy = cpos !== undefined ? cpos[1]! : evalNumberTrack(a?.y, localSec, durSec, c.y);
      const cz = cpos !== undefined && cpos.length >= 3 ? cpos[2]! : evalNumberTrack(a?.z, localSec, durSec, c.z);
      fov = Math.max(0.1, Math.min(179.9, evalNumberTrack(a?.fov, localSec, durSec, c.fov ?? fov)));
      near = Math.max(1e-3, c.near ?? DEFAULT_NLE_CAMERA_NEAR);
      const rollDeg = evalNumberTrack(a?.roll, localSec, durSec, c.roll ?? 0);
      const parentM = c.parent !== undefined ? evalRig(c.parent) : undefined;
      const hasLookAt = c.targetX !== undefined || c.targetY !== undefined || c.targetZ !== undefined
        || a?.target !== undefined || a?.targetX !== undefined || a?.targetY !== undefined || a?.targetZ !== undefined;
      if (hasLookAt) {
        camPos = parentM !== undefined ? xformPoint3(parentM, [cx, cy, cz]) : [cx, cy, cz];
        const ctgt = evalVecTrack(a?.target, localSec, durSec);
        const tx = ctgt !== undefined ? ctgt[0]! : evalNumberTrack(a?.targetX, localSec, durSec, c.targetX ?? canvasW * 0.5);
        const ty = ctgt !== undefined ? ctgt[1]! : evalNumberTrack(a?.targetY, localSec, durSec, c.targetY ?? canvasH * 0.5);
        const tz = ctgt !== undefined && ctgt.length >= 3 ? ctgt[2]! : evalNumberTrack(a?.targetZ, localSec, durSec, c.targetZ ?? 0);
        forward = norm3([tx - camPos[0], ty - camPos[1], tz - camPos[2]], [0, 0, -1]);
        const worldDown: Vec3 = Math.abs(forward[1]) > 0.999 ? [0, 0, -1] : [0, 1, 0];
        const right0 = norm3(cross3(forward, worldDown), [1, 0, 0]);
        const down0 = norm3(cross3(right0, forward), [0, 1, 0]);
        const rRad = (rollDeg * Math.PI) / 180;
        const cr = Math.cos(rRad), sr = Math.sin(rRad);
        right = [right0[0] * cr + down0[0] * sr, right0[1] * cr + down0[1] * sr, right0[2] * cr + down0[2] * sr];
        down = [-right0[0] * sr + down0[0] * cr, -right0[1] * sr + down0[1] * cr, -right0[2] * sr + down0[2] * cr];
      } else {
        const degX = evalNumberTrack(a?.rotationX, localSec, durSec, c.rotationX ?? 0);
        const degY = evalNumberTrack(a?.rotationY, localSec, durSec, c.rotationY ?? 0);
        const degZ = evalNumberTrack(a?.rotationZ, localSec, durSec, c.rotationZ ?? 0) + rollDeg;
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
        if (parentM !== undefined) camM = mat4Multiply(parentM, camM);
        camPos = [camM[12]!, camM[13]!, camM[14]!];
        right = norm3([camM[0]!, camM[1]!, camM[2]!], [1, 0, 0]);
        down = norm3([camM[4]!, camM[5]!, camM[6]!], [0, 1, 0]);
        forward = norm3([-camM[8]!, -camM[9]!, -camM[10]!], [0, 0, -1]);
      }
    }

    const focal = 1 / Math.tan((fov * Math.PI) / 360);
    const fx = focal / (canvasW / Math.max(1, canvasH));
    const dotRP = right[0] * camPos[0] + right[1] * camPos[1] + right[2] * camPos[2];
    const dotDP = down[0] * camPos[0] + down[1] * camPos[1] + down[2] * camPos[2];
    const dotFP = forward[0] * camPos[0] + forward[1] * camPos[1] + forward[2] * camPos[2];
    const viewProj: Mat4 = [
      fx * right[0], -focal * down[0], 0.5 * forward[0], forward[0],
      fx * right[1], -focal * down[1], 0.5 * forward[1], forward[1],
      fx * right[2], -focal * down[2], 0.5 * forward[2], forward[2],
      -fx * dotRP, focal * dotDP, -0.5 * dotFP, -dotFP,
    ];
    const screenFromWorld = mat4Multiply(screenFromNdc, viewProj);
    const state: SpaceCameraState = { camPos, near, viewProj, screenFromWorld };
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
    const localSec = exactToSeconds(subtractExactTemporalValues(at, item.start));
    const durSec = exactToSeconds(item.duration);
    const frame = normalizeNlePictureFrame(item.picture.frame);
    const t = normalizeNlePictureTransform(item.picture.transform) ?? { x: 0, y: 0 };
    const a = item.picture.animations;

    const sz = evalVecTrack(a?.size, localSec, durSec);
    const width = Math.max(1e-3, sz !== undefined ? sz[0]! : evalNumberTrack(a?.width, localSec, durSec, frame.width));
    const height = Math.max(1e-3, sz !== undefined ? sz[1]! : evalNumberTrack(a?.height, localSec, durSec, frame.height));

    const pos = evalVecTrack(a?.position, localSec, durSec);
    const x = pos !== undefined ? pos[0]! : evalNumberTrack(a?.x, localSec, durSec, t.x ?? 0);
    const y = pos !== undefined ? pos[1]! : evalNumberTrack(a?.y, localSec, durSec, t.y ?? 0);
    const z = pos !== undefined && pos.length >= 3 ? pos[2]! : evalNumberTrack(a?.z, localSec, durSec, t.z ?? 0);

    const anc = evalVecTrack(a?.anchor, localSec, durSec);
    const anchorX = anc !== undefined ? anc[0]! : evalNumberTrack(a?.anchorX, localSec, durSec, t.anchorX ?? 0.5);
    const anchorY = anc !== undefined ? anc[1]! : evalNumberTrack(a?.anchorY, localSec, durSec, t.anchorY ?? 0.5);

    const sc = evalVecTrack(a?.scale, localSec, durSec);
    const scaleX = Math.max(0, sc !== undefined ? sc[0]! : evalNumberTrack(a?.scaleX, localSec, durSec, t.scaleX ?? 1));
    const scaleY = Math.max(0, sc !== undefined ? sc[1]! : evalNumberTrack(a?.scaleY, localSec, durSec, t.scaleY ?? 1));

    const rotationX = evalNumberTrack(a?.rotationX, localSec, durSec, t.rotationX ?? 0);
    const rotationY = evalNumberTrack(a?.rotationY, localSec, durSec, t.rotationY ?? 0);
    const rotationZ = evalNumberTrack(a?.rotationZ, localSec, durSec, t.rotationZ ?? 0)
      + evalAutoOrientDelta(a?.position, localSec, durSec);
    const perspective = Math.max(1, evalNumberTrack(a?.perspective, localSec, durSec, t.perspective ?? DEFAULT_NLE_PERSPECTIVE));
    const opacity = Math.max(0, Math.min(1, evalNumberTrack(a?.opacity, localSec, durSec, item.picture.opacity ?? 1)));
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

  function evalPointProjection3d(track: NlePointProjection3dTrack): unknown {
    const spaceEntry = spacesById.get(track.projectSpace);
    if (spaceEntry === undefined) return undefined;
    const { space, outerStacks } = spaceEntry;
    const cam = evalSpaceCamera(space);
    const pt: Vec3 = track.projectPoint ?? [0, 0, 0];
    let worldPt: Vec3 = pt;
    if (track.projectTarget !== undefined) {
      const target = spaceItemWorldCache.get(`${space.id}\0${track.projectTarget}`);
      if (target === undefined) return undefined;
      // Surface-local point in pixels (matches `animation-eval.ts` `evalPointProjection3d`).
      worldPt = xformPoint3(target.world, pt);
    } else if (track.projectRig !== undefined) {
      worldPt = xformPoint3(evalRig(track.projectRig), pt);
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
      for (let i = outerStacks.length - 1; i >= 0; i -= 1) {
        om = mat4Multiply(evalStackState(outerStacks[i]!).matrix, om);
      }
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

  // Evaluate ancestor Stack transform & opacity at `atSec`.
  const evalStackState = (stack: NlePictureStack): { readonly matrix: Mat4; readonly opacity: number } => {
    const a = stack.animations;
    const opacityTrack = a !== undefined && "opacity" in a ? a.opacity : undefined;
    const baseOpacity = stack.isolate ? (stack.opacity ?? 1) : 1;
    const opacity = Math.max(0, Math.min(1, evalNumberTrack(opacityTrack, atSec, compDurSec, baseOpacity)));
    const t = stack.transform;
    const hasSpatial = t !== undefined || (a !== undefined && Object.keys(a).some(k => k !== "opacity"));
    if (!hasSpatial) return { matrix: mat4Identity(), opacity };
    const pos = evalVecTrack(a?.position, atSec, compDurSec);
    const sc = evalVecTrack(a?.scale, atSec, compDurSec);
    const x = pos !== undefined ? pos[0]! : evalNumberTrack(a?.x, atSec, compDurSec, t?.x ?? 0);
    const y = pos !== undefined ? pos[1]! : evalNumberTrack(a?.y, atSec, compDurSec, t?.y ?? 0);
    const z = pos !== undefined && pos.length >= 3 ? pos[2]! : evalNumberTrack(a?.z, atSec, compDurSec, t?.z ?? 0);
    const scaleX = Math.max(0, sc !== undefined ? sc[0]! : evalNumberTrack(a?.scaleX, atSec, compDurSec, t?.scaleX ?? 1));
    const scaleY = Math.max(0, sc !== undefined ? sc[1]! : evalNumberTrack(a?.scaleY, atSec, compDurSec, t?.scaleY ?? 1));
    const scaleZ = Math.max(0, sc !== undefined && sc.length >= 3 ? sc[2]! : evalNumberTrack(a?.scaleZ, atSec, compDurSec, t?.scaleZ ?? 1));
    const rotationX = evalNumberTrack(a?.rotationX, atSec, compDurSec, t?.rotationX ?? 0);
    const rotationY = evalNumberTrack(a?.rotationY, atSec, compDurSec, t?.rotationY ?? 0);
    const rotationZ = evalNumberTrack(a?.rotationZ, atSec, compDurSec, t?.rotationZ ?? 0)
      + evalAutoOrientDelta(a?.position, atSec, compDurSec);
    let mat = nleRigTransform4x4({
      x, y, z, scaleX, scaleY, scaleZ, rotationX, rotationY, rotationZ,
      anchorX: t?.anchorX ?? 0,
      anchorY: t?.anchorY ?? 0,
    });
    if (t?.parent !== undefined) {
      mat = mat4Multiply(evalRig(t.parent), mat);
    }
    return { matrix: mat, opacity };
  };

  // 4. Evaluate all active Picture Present items in Z-order.
  const activeTracks: TrackPlacementContext[] = [];
  collectActiveTracks(composition.picture.tracks, true, undefined, [], activeTracks, { value: 0 });

  const byItemId = new Map<string, NleStage1ItemLayout>();
  const orderedLayouts: NleStage1ItemLayout[] = [];

  for (const ctx of activeTracks) {
    let ancestorOpacity = 1;
    let ancestorMat: Mat4 = mat4Identity();
    // Apply stacks innermost -> outermost.
    for (let i = ctx.ancestorStacks.length - 1; i >= 0; i -= 1) {
      const st = evalStackState(ctx.ancestorStacks[i]!);
      ancestorOpacity *= st.opacity;
      ancestorMat = mat4Multiply(st.matrix, ancestorMat);
    }
    if (ctx.space !== undefined) {
      const spaceOpacity = Math.max(
        0,
        Math.min(1, evalNumberTrack(ctx.space.animations?.opacity, atSec, compDurSec, ctx.space.opacity ?? 1)),
      );
      ancestorOpacity *= spaceOpacity;
    }

    for (const item of ctx.track.items) {
      if (item.kind !== "present" || !isActiveAt(at, item)) continue;
      const pose = evalItemPose(item);
      const effectiveOpacity = round3(pose.opacity * ancestorOpacity);
      let backfaceCulled = false;
      let projected: PictureRect;

      if (ctx.space !== undefined) {
        const cam = evalSpaceCamera(ctx.space);
        const world = pose.world;
        if (!pose.backfaceVisible) {
          const sign = pose.mirrored ? -1 : 1;
          const e0x = world[0]! * sign, e0y = world[1]! * sign, e0z = world[2]! * sign;
          const e1x = world[4]!, e1y = world[5]!, e1z = world[6]!;
          const nx = e0y * e1z - e0z * e1y;
          const ny = e0z * e1x - e0x * e1z;
          const nz = e0x * e1y - e0y * e1x;
          const center = xformPoint3(world, [pose.width * pose.anchorX, pose.height * pose.anchorY, 0]);
          const vx = cam.camPos[0] - center[0];
          const vy = cam.camPos[1] - center[1];
          const vz = cam.camPos[2] - center[2];
          const nLen = Math.hypot(nx, ny, nz);
          const vLen = Math.hypot(vx, vy, vz);
          if (nLen <= 1e-12 || nx * vx + ny * vy + nz * vz <= 1e-6 * nLen * vLen) {
            backfaceCulled = true;
          }
        }
        const mvp = mat4Multiply(ancestorMat, mat4Multiply(cam.screenFromWorld, world));
        projected = backfaceCulled
          ? { x: 0, y: 0, width: 0, height: 0 }
          : projectPicture({ x: 0, y: 0, width: pose.width, height: pose.height }, mvp);
      } else {
        backfaceCulled = isNlePictureBackfaceCulled(pose.transform, { width: pose.width, height: pose.height }, canvas);
        const world = mat4Multiply(ancestorMat, pose.world);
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
}
