import type { PictureBlendMode, PictureCompositorNode } from "../../gpu-compositor.js";
import type { PictureRect } from "../../picture-space.js";
import { mat4Identity, mat4Multiply } from "../../space-math.js";
import type { SampleInstant } from "../../temporal-footprint.js";
import { BLEND_MODES } from "../animation-eval.js";
import { quantizeDensityScale } from "./frame-geometry.js";
import type { GpuRenderPassEncoder, GpuTexture } from "../webgpu-types.js";
import { surfTarget, type GpuContext } from "./gpu-context.js";
import { FLOAT16_FORMAT, OFFSCREEN_FORMAT, type CompositorSurface, type OffscreenSurfaceFormat } from "./types.js";

/** Analytical 3D BSP plane-splitting and perspective-correct polygon compositing for `space-3d` nodes. */

export type Space3dSurfaceEval = {
  readonly opacity: number;
  readonly matrix?: readonly number[];
  readonly width: number;
  readonly height: number;
  readonly blendMode?: PictureBlendMode;
  readonly backfaceVisible?: boolean;
  readonly mirrored?: boolean;
};

export type Space3dEvaluation = {
  readonly viewProj?: readonly number[];
  readonly cameraPos?: readonly [number, number, number];
  readonly forward?: readonly [number, number, number];
  readonly near?: number;
  readonly far?: number;
  readonly surfaces?: readonly (Space3dSurfaceEval | null | undefined)[];
};

type Space3dNode = Extract<PictureCompositorNode, { readonly kind: "space-3d" }>;

type Vertex5 = readonly [number, number, number, number, number];

type WorldBspPoly = {
  readonly surfaceIndex: number;
  readonly trackOrder: number;
  readonly normal: readonly [number, number, number];
  readonly d: number;
  readonly verts: readonly Vertex5[];
};

type WorldBspNode = {
  readonly normal: readonly [number, number, number];
  readonly d: number;
  readonly coplanar: readonly WorldBspPoly[];
  readonly front: WorldBspNode | null;
  readonly back: WorldBspNode | null;
};

export type Space3dBspCache = {
  get(key: string): WorldBspNode | null | undefined;
  set(key: string, root: WorldBspNode | null): void;
  clear(): void;
};

const MAX_BSP_CACHE_ENTRIES = 32;

export function createSpace3dBspCache(): Space3dBspCache {
  const entries = new Map<string, WorldBspNode | null>();
  return {
    get(key: string): WorldBspNode | null | undefined {
      const hit = entries.get(key);
      if (hit !== undefined) {
        entries.delete(key);
        entries.set(key, hit);
      }
      return hit;
    },
    set(key: string, root: WorldBspNode | null): void {
      if (entries.has(key)) entries.delete(key);
      entries.set(key, root);
      while (entries.size > MAX_BSP_CACHE_ENTRIES) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    clear(): void {
      entries.clear();
    },
  };
}

type BspPoly = {
  readonly surf: CompositorSurface;
  readonly trackOrder: number;
  readonly opacity: number;
  readonly blendMode: PictureBlendMode;
  readonly edgeAa: boolean;
  readonly normal: readonly [number, number, number];
  readonly d: number;
  readonly verts: readonly Vertex5[];
  readonly aaVerts?: readonly Vertex5[];
};

const EPS = 1e-3;

export function buildSpace3dViewProj(
  ref: PictureRect,
  targetRegion: PictureRect,
  rawVp: readonly number[],
): Float32Array {
  const sx = ref.width / targetRegion.width;
  const sy = ref.height / targetRegion.height;
  const tx = ((ref.x + ref.width * 0.5) - (targetRegion.x + targetRegion.width * 0.5)) * 2 / targetRegion.width;
  const ty = -((ref.y + ref.height * 0.5) - (targetRegion.y + targetRegion.height * 0.5)) * 2 / targetRegion.height;
  const vp = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    const b = c * 4;
    const r0 = rawVp[b]!, r1 = rawVp[b + 1]!, r2 = rawVp[b + 2]!, r3 = rawVp[b + 3]!;
    vp[b] = sx * r0 + tx * r3;
    vp[b + 1] = sy * r1 + ty * r3;
    vp[b + 2] = r2;
    vp[b + 3] = r3;
  }
  return vp;
}

export function estimateSpace3dSurfaceDensity(
  s: Space3dSurfaceEval,
  vp: Float32Array,
  near: number,
  outW: number,
  outH: number,
  baseDensity: number,
): number {
  const m = s.matrix;
  if (!Array.isArray(m) || m.length !== 16) return baseDensity;
  const projectPt = (lx: number, ly: number): readonly [number, number] | null => {
    const wx = m[0]! * lx + m[4]! * ly + m[12]!;
    const wy = m[1]! * lx + m[5]! * ly + m[13]!;
    const wz = m[2]! * lx + m[6]! * ly + m[14]!;
    const cw = vp[3]! * wx + vp[7]! * wy + vp[11]! * wz + vp[15]!;
    if (!(cw > near * 0.5)) return null;
    const cx = (vp[0]! * wx + vp[4]! * wy + vp[8]! * wz + vp[12]!) / cw;
    const cy = (vp[1]! * wx + vp[5]! * wy + vp[9]! * wz + vp[13]!) / cw;
    return [(cx * 0.5 + 0.5) * outW, (0.5 - cy * 0.5) * outH];
  };
  const p0 = projectPt(0, 0);
  const p1 = projectPt(s.width, 0);
  const p2 = projectPt(s.width, s.height);
  const p3 = projectPt(0, s.height);
  if (!p0 || !p1 || !p2 || !p3) return baseDensity;
  const topPx = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
  const botPx = Math.hypot(p2[0] - p3[0], p2[1] - p3[1]);
  const leftPx = Math.hypot(p3[0] - p0[0], p3[1] - p0[1]);
  const rightPx = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
  const sxEst = s.width > 0 ? Math.max(topPx, botPx) / s.width : baseDensity;
  const syEst = s.height > 0 ? Math.max(leftPx, rightPx) / s.height : baseDensity;
  const est = Math.max(sxEst, syEst);
  if (!Number.isFinite(est) || !(est > 0) || !(baseDensity > 0)) return baseDensity;
  return baseDensity * quantizeDensityScale(est / baseDensity, { min: 0.5, max: 4.0, stepsPerOctave: 2 });
}

/**
 * Returns true when every active 3D surface across all evaluated shutter subframes projects
 * within `< 0.25 px` in screen space and matches opacity/blend/culling state (symmetric with
 * 2D `shutterChainIsStationary`).
 */
export function space3dShutterIsStationary(
  node: Space3dNode,
  evaluations: readonly (Space3dEvaluation | null)[],
  density: number,
): boolean {
  if (evaluations.length <= 1) return true;
  const ref = node.reference;
  const outW = Math.max(1, ref.width * density);
  const outH = Math.max(1, ref.height * density);

  type SurfaceSampleRef = {
    readonly visible: boolean;
    readonly opacity: number;
    readonly blendMode: string;
    readonly backfaceVisible: boolean;
    readonly mirrored: boolean;
    readonly corners: readonly number[] | null;
  };
  let baseline: SurfaceSampleRef[] | null = null;

  for (let i = 0; i < evaluations.length; i++) {
    const ev = evaluations[i];
    if (!ev || !ev.viewProj || !Array.isArray(ev.surfaces)) {
      if (baseline === null) {
        baseline = [];
      } else if (baseline.length !== 0) {
        return false;
      }
      continue;
    }
    const vp = buildSpace3dViewProj(ref, ref, ev.viewProj);
    const near = Math.max(1e-3, ev.near ?? 1);
    const current: SurfaceSampleRef[] = [];
    for (let idx = 0; idx < node.surfaces.length; idx++) {
      const slot = node.surfaces[idx]!;
      const s = ev.surfaces[idx];
      const visible = Boolean(s && s.opacity > 1e-5 && Array.isArray(s.matrix) && s.matrix.length === 16);
      if (!visible) {
        current.push({ visible: false, opacity: 0, blendMode: "normal", backfaceVisible: true, mirrored: false, corners: null });
        continue;
      }
      const m = s!.matrix;
      const rw = s!.width;
      const rh = s!.height;
      const localCorners: readonly (readonly [number, number])[] = [[0, 0], [rw, 0], [rw, rh], [0, rh]];
      const projected: number[] = [];
      for (let c = 0; c < 4; c++) {
        const lx = localCorners[c]![0], ly = localCorners[c]![1];
        const wx = m[0]! * lx + m[4]! * ly + m[12]!;
        const wy = m[1]! * lx + m[5]! * ly + m[13]!;
        const wz = m[2]! * lx + m[6]! * ly + m[14]!;
        const cw = vp[3]! * wx + vp[7]! * wy + vp[11]! * wz + vp[15]!;
        if (!(cw > near * 0.5)) return false;
        const cx = (vp[0]! * wx + vp[4]! * wy + vp[8]! * wz + vp[12]!) / cw;
        const cy = (vp[1]! * wx + vp[5]! * wy + vp[9]! * wz + vp[13]!) / cw;
        projected.push((cx * 0.5 + 0.5) * outW, (0.5 - cy * 0.5) * outH);
      }
      current.push({
        visible: true,
        opacity: s!.opacity,
        blendMode: s!.blendMode ?? slot.blendMode ?? "normal",
        backfaceVisible: s!.backfaceVisible ?? slot.backfaceVisible ?? true,
        mirrored: s!.mirrored === true,
        corners: projected,
      });
    }
    if (baseline === null) {
      baseline = current;
      continue;
    }
    if (baseline.length !== current.length) return false;
    for (let idx = 0; idx < baseline.length; idx++) {
      const a = baseline[idx]!;
      const b = current[idx]!;
      if (a.visible !== b.visible) return false;
      if (!a.visible) continue;
      if (Math.abs(a.opacity - b.opacity) > 0.002) return false;
      if (a.blendMode !== b.blendMode || a.backfaceVisible !== b.backfaceVisible || a.mirrored !== b.mirrored) return false;
      const ca = a.corners!, cb = b.corners!;
      for (let j = 0; j < 8; j += 2) {
        if (Math.hypot(cb[j]! - ca[j]!, cb[j + 1]! - ca[j + 1]!) >= 0.25) return false;
      }
    }
  }
  return true;
}

function clipPolyByPlane(verts: readonly Vertex5[], distFn: (v: Vertex5) => number): Vertex5[] {
  if (verts.length < 3) return [];
  const out: Vertex5[] = [];
  let prev = verts[verts.length - 1]!;
  let prevD = distFn(prev);
  for (let i = 0; i < verts.length; i++) {
    const cur = verts[i]!;
    const curD = distFn(cur);
    if (curD >= 0) {
      if (prevD < 0) {
        const t = prevD / (prevD - curD);
        out.push([
          prev[0] + t * (cur[0] - prev[0]),
          prev[1] + t * (cur[1] - prev[1]),
          prev[2] + t * (cur[2] - prev[2]),
          prev[3] + t * (cur[3] - prev[3]),
          prev[4] + t * (cur[4] - prev[4]),
        ]);
      }
      out.push(cur);
    } else if (prevD >= 0) {
      const t = prevD / (prevD - curD);
      out.push([
        prev[0] + t * (cur[0] - prev[0]),
        prev[1] + t * (cur[1] - prev[1]),
        prev[2] + t * (cur[2] - prev[2]),
        prev[3] + t * (cur[3] - prev[3]),
        prev[4] + t * (cur[4] - prev[4]),
      ]);
    }
    prev = cur;
    prevD = curD;
  }
  return out;
}

function classifyVertsAgainstPlane(
  verts: readonly Vertex5[],
  nx: number,
  ny: number,
  nz: number,
  d: number,
): "coplanar" | "front" | "back" | "split" {
  let hasPos = false;
  let hasNeg = false;
  for (let i = 0; i < verts.length; i++) {
    const v = verts[i]!;
    const dist = nx * v[0] + ny * v[1] + nz * v[2] + d;
    if (dist > EPS) {
      hasPos = true;
      if (hasNeg) return "split";
    } else if (dist < -EPS) {
      hasNeg = true;
      if (hasPos) return "split";
    }
  }
  if (!hasPos && !hasNeg) return "coplanar";
  return hasPos ? "front" : "back";
}

function splitWorldPolyByPlane(
  poly: WorldBspPoly,
  nx: number,
  ny: number,
  nz: number,
  d: number,
):
  | { readonly kind: "coplanar" | "front" | "back" }
  | { readonly kind: "split"; readonly front: WorldBspPoly | null; readonly back: WorldBspPoly | null } {
  const verts = poly.verts;
  const n = verts.length;
  const dists = new Array<number>(n);
  const cls = new Array<-1 | 0 | 1>(n);
  let hasPos = false;
  let hasNeg = false;
  for (let i = 0; i < n; i++) {
    const v = verts[i]!;
    const dist = nx * v[0] + ny * v[1] + nz * v[2] + d;
    dists[i] = dist;
    if (dist > EPS) { cls[i] = 1; hasPos = true; }
    else if (dist < -EPS) { cls[i] = -1; hasNeg = true; }
    else cls[i] = 0;
  }
  if (!hasPos && !hasNeg) return { kind: "coplanar" };
  if (hasPos && !hasNeg) return { kind: "front" };
  if (hasNeg && !hasPos) return { kind: "back" };
  const frontVerts: Vertex5[] = [];
  const backVerts: Vertex5[] = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const a = verts[i]!, b = verts[j]!;
    const ca = cls[i]!, cb = cls[j]!;
    if (ca >= 0) frontVerts.push(a);
    if (ca <= 0) backVerts.push(a);
    if ((ca === 1 && cb === -1) || (ca === -1 && cb === 1)) {
      const t = dists[i]! / (dists[i]! - dists[j]!);
      const mid: Vertex5 = [
        a[0] + t * (b[0] - a[0]),
        a[1] + t * (b[1] - a[1]),
        a[2] + t * (b[2] - a[2]),
        a[3] + t * (b[3] - a[3]),
        a[4] + t * (b[4] - a[4]),
      ];
      frontVerts.push(mid);
      backVerts.push(mid);
    }
  }
  return {
    kind: "split",
    front: frontVerts.length >= 3 ? { ...poly, verts: frontVerts } : null,
    back: backVerts.length >= 3 ? { ...poly, verts: backVerts } : null,
  };
}

function chooseMinSplitPivot(polys: readonly WorldBspPoly[]): number {
  const n = polys.length;
  if (n <= 1) return 0;
  const maxCandidates = Math.min(n, 16);
  let bestIdx = 0;
  let bestScore = Infinity;
  for (let c = 0; c < maxCandidates; c++) {
    const idx = maxCandidates === n ? c : Math.floor((c * n) / maxCandidates);
    const pivot = polys[idx]!;
    const [nx, ny, nz] = pivot.normal;
    const d = pivot.d;
    let splits = 0;
    let frontCount = 0;
    let backCount = 0;
    for (let i = 0; i < n; i++) {
      if (i === idx) continue;
      const cls = classifyVertsAgainstPlane(polys[i]!.verts, nx, ny, nz, d);
      if (cls === "split") splits += 1;
      else if (cls === "front") frontCount += 1;
      else if (cls === "back") backCount += 1;
    }
    const score = splits * 8 + Math.abs(frontCount - backCount);
    if (score < bestScore) {
      bestScore = score;
      bestIdx = idx;
      if (score === 0) break;
    }
  }
  return bestIdx;
}

function buildWorldBsp(polys: readonly WorldBspPoly[], depth: number): WorldBspNode | null {
  if (polys.length === 0) return null;
  if (polys.length === 1 || depth >= 64) {
    const coplanar = polys.slice().sort((a, b) => a.trackOrder - b.trackOrder);
    return { normal: coplanar[0]!.normal, d: coplanar[0]!.d, coplanar, front: null, back: null };
  }
  const pivotIdx = chooseMinSplitPivot(polys);
  const pivot = polys[pivotIdx]!;
  const [nx, ny, nz] = pivot.normal;
  const d = pivot.d;
  const coplanar: WorldBspPoly[] = [pivot];
  const front: WorldBspPoly[] = [];
  const back: WorldBspPoly[] = [];
  for (let i = 0; i < polys.length; i++) {
    if (i === pivotIdx) continue;
    const poly = polys[i]!;
    const res = splitWorldPolyByPlane(poly, nx, ny, nz, d);
    if (res.kind === "coplanar") coplanar.push(poly);
    else if (res.kind === "front") front.push(poly);
    else if (res.kind === "back") back.push(poly);
    else if (res.kind === "split") {
      if (res.front) front.push(res.front);
      if (res.back) back.push(res.back);
    }
  }
  coplanar.sort((a, b) => a.trackOrder - b.trackOrder);
  return {
    normal: pivot.normal,
    d,
    coplanar,
    front: buildWorldBsp(front, depth + 1),
    back: buildWorldBsp(back, depth + 1),
  };
}

function collectWorldBackToFront(
  bspNode: WorldBspNode | null,
  camPos: readonly [number, number, number],
  out: WorldBspPoly[],
): void {
  if (!bspNode) return;
  const side = bspNode.normal[0] * camPos[0] + bspNode.normal[1] * camPos[1] + bspNode.normal[2] * camPos[2] + bspNode.d;
  if (side >= 0) {
    collectWorldBackToFront(bspNode.back, camPos, out);
    for (let i = 0; i < bspNode.coplanar.length; i++) out.push(bspNode.coplanar[i]!);
    collectWorldBackToFront(bspNode.front, camPos, out);
  } else {
    collectWorldBackToFront(bspNode.front, camPos, out);
    for (let i = 0; i < bspNode.coplanar.length; i++) out.push(bspNode.coplanar[i]!);
    collectWorldBackToFront(bspNode.back, camPos, out);
  }
}

/**
 * Fast exact painter's ordering for non-intersecting 3D planar scenes (parallel 2.5D card stacks
 * or strictly depth-disjoint rotated planes along the camera forward axis), avoiding BSP tree
 * construction and polygon splitting whenever provably exact.
 */
function tryFastPainterOrder(
  polys: readonly BspPoly[],
  camPos: readonly [number, number, number],
  forward: readonly [number, number, number],
): BspPoly[] | null {
  if (polys.length <= 1) return polys.slice();

  // Fast check 1: all planes mutually parallel (|dot(n_i, n_0)| >= 1 - 1e-6).
  // For parallel planes, any camera ray hitting two planes hits them on the same half-space of `camPos`,
  // so sorting by perpendicular distance |dot(p - camPos, n_0)| descending is exact for all camera poses.
  const n0 = polys[0]!.normal;
  let allParallel = true;
  for (let i = 1; i < polys.length; i++) {
    const ni = polys[i]!.normal;
    const dot = n0[0] * ni[0] + n0[1] * ni[1] + n0[2] * ni[2];
    if (Math.abs(dot) < 1 - 1e-6) {
      allParallel = false;
      break;
    }
  }
  if (allParallel) {
    const camC = camPos[0] * n0[0] + camPos[1] * n0[1] + camPos[2] * n0[2];
    const entries = polys.map(poly => {
      const v0 = poly.verts[0]!;
      const planeC = v0[0] * n0[0] + v0[1] * n0[1] + v0[2] * n0[2];
      return { poly, dist: Math.abs(planeC - camC) };
    });
    entries.sort((a, b) => {
      const diff = b.dist - a.dist;
      return Math.abs(diff) > EPS ? diff : a.poly.trackOrder - b.poly.trackOrder;
    });
    return entries.map(entry => entry.poly);
  }

  // Fast check 2: strictly non-overlapping camera-depth intervals along `forward`.
  const fx = forward[0], fy = forward[1], fz = forward[2];
  const cx = camPos[0], cy = camPos[1], cz = camPos[2];
  const spans = polys.map(poly => {
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < poly.verts.length; i++) {
      const v = poly.verts[i]!;
      const z = (v[0] - cx) * fx + (v[1] - cy) * fy + (v[2] - cz) * fz;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    return { poly, minZ, maxZ };
  });
  spans.sort((a, b) => {
    const diff = b.minZ - a.minZ;
    return Math.abs(diff) > EPS ? diff : a.poly.trackOrder - b.poly.trackOrder;
  });
  let depthDisjoint = true;
  for (let i = 0; i < spans.length - 1; i++) {
    if (spans[i]!.minZ < spans[i + 1]!.maxZ - EPS) {
      depthDisjoint = false;
      break;
    }
  }
  if (depthDisjoint) return spans.map(entry => entry.poly);

  // Fast check 3: exact pairwise half-space topological sort for non-intersecting oblique planes.
  const n = polys.length;
  if (n > 24) return null;
  const camSide = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const p = polys[i]!;
    camSide[i] = p.normal[0] * cx + p.normal[1] * cy + p.normal[2] * cz + p.d;
  }
  const adj: number[][] = Array.from({ length: n }, () => []);
  const indeg = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const pi = polys[i]!;
    const csi = camSide[i]!;
    for (let j = i + 1; j < n; j++) {
      const pj = polys[j]!;
      const csj = camSide[j]!;
      const jVsI = classifyVertsAgainstPlane(pj.verts, pi.normal[0], pi.normal[1], pi.normal[2], pi.d);
      let order = 0; // -1 => i behind j (i -> j), +1 => j behind i (j -> i)
      if (jVsI === "coplanar") {
        order = pi.trackOrder <= pj.trackOrder ? -1 : 1;
      } else if (jVsI === "front" && Math.abs(csi) > EPS) {
        order = csi > 0 ? -1 : 1;
      } else if (jVsI === "back" && Math.abs(csi) > EPS) {
        order = csi < 0 ? -1 : 1;
      } else {
        const iVsJ = classifyVertsAgainstPlane(pi.verts, pj.normal[0], pj.normal[1], pj.normal[2], pj.d);
        if (iVsJ === "coplanar") {
          order = pi.trackOrder <= pj.trackOrder ? -1 : 1;
        } else if (iVsJ === "front" && Math.abs(csj) > EPS) {
          order = csj > 0 ? 1 : -1;
        } else if (iVsJ === "back" && Math.abs(csj) > EPS) {
          order = csj < 0 ? 1 : -1;
        } else {
          return null;
        }
      }
      if (order < 0) {
        adj[i]!.push(j);
        indeg[j] = indeg[j]! + 1;
      } else {
        adj[j]!.push(i);
        indeg[i] = indeg[i]! + 1;
      }
    }
  }
  const ready: number[] = [];
  for (let i = 0; i < n; i++) if (indeg[i] === 0) ready.push(i);
  const result: BspPoly[] = [];
  while (ready.length > 0) {
    let bestPos = 0;
    for (let k = 1; k < ready.length; k++) {
      if (polys[ready[k]!]!.trackOrder < polys[ready[bestPos]!]!.trackOrder) bestPos = k;
    }
    const u = ready.splice(bestPos, 1)[0]!;
    result.push(polys[u]!);
    const nbrs = adj[u]!;
    for (let k = 0; k < nbrs.length; k++) {
      const v = nbrs[k]!;
      const nextDeg = indeg[v]! - 1;
      indeg[v] = nextDeg;
      if (nextDeg === 0) ready.push(v);
    }
  }
  return result.length === n ? result : null;
}

function clipWorldVertsToCamera(
  verts: readonly Vertex5[],
  camPos: readonly [number, number, number],
  forward: readonly [number, number, number],
  near: number,
  far: number,
): Vertex5[] {
  let out = clipPolyByPlane(verts, v =>
    (v[0] - camPos[0]) * forward[0] + (v[1] - camPos[1]) * forward[1] + (v[2] - camPos[2]) * forward[2] - near);
  if (out.length < 3) return [];
  out = clipPolyByPlane(out, v =>
    far - ((v[0] - camPos[0]) * forward[0] + (v[1] - camPos[1]) * forward[1] + (v[2] - camPos[2]) * forward[2]));
  return out.length >= 3 ? out : [];
}

function expandQuadForEdgeAa(
  m: readonly number[],
  vpArr: readonly number[],
  near: number,
  qW: number,
  qH: number,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  xform: (lx: number, ly: number, u: number, v: number) => Vertex5,
  baseVerts: readonly Vertex5[],
): { readonly verts: readonly Vertex5[]; readonly edgeAa: boolean } {
  const mvp3d = mat4Multiply(vpArr, m);
  const halfW = qW * 0.5;
  const halfH = qH * 0.5;
  let minScaleX = Infinity;
  let minScaleY = Infinity;
  const cornerCoords: readonly (readonly [number, number])[] = [
    [rx, ry],
    [rx + rw, ry],
    [rx + rw, ry + rh],
    [rx, ry + rh],
  ];
  for (let c = 0; c < 4; c++) {
    const lx = cornerCoords[c]![0], ly = cornerCoords[c]![1];
    const cx = mvp3d[0]! * lx + mvp3d[4]! * ly + mvp3d[12]!;
    const cy = mvp3d[1]! * lx + mvp3d[5]! * ly + mvp3d[13]!;
    const cw = mvp3d[3]! * lx + mvp3d[7]! * ly + mvp3d[15]!;
    if (!(cw > near * 0.5)) continue;
    const invW2 = 1 / (cw * cw);
    const dxdx = (mvp3d[0]! * cw - cx * mvp3d[3]!) * invW2 * halfW;
    const dydx = (mvp3d[1]! * cw - cy * mvp3d[3]!) * invW2 * halfH;
    const dxdy = (mvp3d[4]! * cw - cx * mvp3d[7]!) * invW2 * halfW;
    const dydy = (mvp3d[5]! * cw - cy * mvp3d[7]!) * invW2 * halfH;
    const sx = Math.hypot(dxdx, dydx);
    const sy = Math.hypot(dxdy, dydy);
    if (sx > 1e-5 && sx < minScaleX) minScaleX = sx;
    if (sy > 1e-5 && sy < minScaleY) minScaleY = sy;
  }
  const padX = Number.isFinite(minScaleX) ? Math.min(rw * 0.25, 1.5 / minScaleX) : 0;
  const padY = Number.isFinite(minScaleY) ? Math.min(rh * 0.25, 1.5 / minScaleY) : 0;
  if (!(padX > 0 && padY > 0)) {
    return { verts: baseVerts, edgeAa: false };
  }
  const du = padX / rw;
  const dv = padY / rh;
  return {
    verts: [
      xform(rx - padX, ry - padY, -du, -dv),
      xform(rx + rw + padX, ry - padY, 1 + du, -dv),
      xform(rx + rw + padX, ry + rh + padY, 1 + du, 1 + dv),
      xform(rx - padX, ry + rh + padY, -du, 1 + dv),
    ],
    edgeAa: true,
  };
}

function isUnsplitOuterQuad(verts: readonly Vertex5[]): boolean {
  if (verts.length !== 4) return false;
  for (let i = 0; i < 4; i++) {
    const u = verts[i]![3];
    const v = verts[i]![4];
    if ((u > 1e-5 && u < 1 - 1e-5) || (v > 1e-5 && v < 1 - 1e-5)) return false;
  }
  return true;
}

export async function renderSpace3dNode(params: {
  readonly gpu: GpuContext;
  readonly nodeId?: string;
  readonly node: Space3dNode;
  readonly ev: Space3dEvaluation | null;
  readonly qFull: { readonly region: PictureRect; readonly width: number; readonly height: number };
  readonly nodeFmt: OffscreenSurfaceFormat;
  readonly isLinear?: boolean;
  readonly density: number;
  readonly instant: SampleInstant;
  readonly bspCache?: Space3dBspCache;
  readonly evalChildSurface: (childId: string, texDensity: number, instant: SampleInstant) => Promise<CompositorSurface | null>;
  readonly materializeExternalSurface: (surf: CompositorSurface) => CompositorSurface;
  /** Optional on-demand analytical depth AOV callback; zero extra surfaces or passes are created when omitted. */
  readonly onDepthSurface?: (depthSurf: CompositorSurface) => void;
}): Promise<CompositorSurface> {
  const { gpu, nodeId, node, ev, qFull, nodeFmt, isLinear = false, density, instant, bspCache, evalChildSurface, materializeExternalSurface, onDepthSurface } = params;
  const outSurf = gpu.acquireSurface(qFull.width, qFull.height, qFull.region, nodeFmt);
  const outTarget = surfTarget(outSurf);
  gpu.clearTarget(outTarget, [0, 0, 0, 0]);
  const depthSurf = onDepthSurface ? gpu.acquireSurface(qFull.width, qFull.height, qFull.region, FLOAT16_FORMAT) : null;
  if (depthSurf) {
    gpu.clearTarget(surfTarget(depthSurf), [0, 0, 0, 0]);
  }
  if (!ev || !ev.viewProj || !Array.isArray(ev.surfaces) || ev.surfaces.length === 0) {
    outSurf.contentToken = `s3d-empty:${nodeId ?? ""}:${qFull.width}x${qFull.height}:${nodeFmt}`;
    if (depthSurf) {
      depthSurf.contentToken = `depth:${outSurf.contentToken}`;
      if (onDepthSurface) onDepthSurface(depthSurf);
    }
    return outSurf;
  }
  const ref = node.reference;
  const vp = buildSpace3dViewProj(ref, qFull.region, ev.viewProj);
  const vpArr = Array.from(vp);
  const camPos: readonly [number, number, number] = ev.cameraPos ?? [ref.x + ref.width * 0.5, ref.y + ref.height * 0.5, 1200];
  const forward: readonly [number, number, number] = ev.forward ?? [0, 0, -1];
  const near = Math.max(1e-3, ev.near ?? 1);
  const far = Math.max(near + 1, ev.far ?? 100000);

  type LiveSpace3dSurface = {
    readonly surf: CompositorSurface;
    readonly trackOrder: number;
    readonly opacity: number;
    readonly blendMode: PictureBlendMode;
    readonly backfaceCulled: boolean;
    readonly edgeAa: boolean;
    readonly normal: readonly [number, number, number];
    readonly d: number;
    readonly worldVerts: readonly Vertex5[];
    readonly aaVerts: readonly Vertex5[];
  };

  const ownedSurfaces: CompositorSurface[] = [];
  try {
    const liveSurfaces: LiveSpace3dSurface[] = [];
    const worldKeyParts: string[] = [nodeId ?? ""];
    for (let idx = 0; idx < node.surfaces.length; idx++) {
      const slot = node.surfaces[idx]!;
      const s = ev.surfaces[idx];
      if (!s || !(s.opacity > 0) || !Array.isArray(s.matrix) || s.matrix.length !== 16) continue;
      const cid = node.inputs[slot.id];
      if (!cid) continue;
      const m = s.matrix;
      const sign = s.mirrored ? -1 : 1;
      const m0x = m[0]! * sign, m0y = m[1]! * sign, m0z = m[2]! * sign;
      const m1x = m[4]!, m1y = m[5]!, m1z = m[6]!;
      const nxRaw = m0y * m1z - m0z * m1y;
      const nyRaw = m0z * m1x - m0x * m1z;
      const nzRaw = m0x * m1y - m0y * m1x;
      const nLen = Math.hypot(nxRaw, nyRaw, nzRaw);
      if (!(nLen > 1e-12)) continue;
      const nx = nxRaw / nLen, ny = nyRaw / nLen, nz = nzRaw / nLen;

      const texDensity = estimateSpace3dSurfaceDensity(s, vp, near, qFull.width, qFull.height, density);
      let surf = await evalChildSurface(cid, texDensity, instant);
      if (!surf) continue;
      if (surf.externalSource) {
        const materialized = materializeExternalSurface(surf);
        gpu.releaseSurface(surf);
        surf = materialized;
      } else if (node.surfaces.length > 1 && !surf.pooled && surf.immutable !== true && surf.view != null) {
        // Isolate mutable non-pooled leaf textures (e.g. `canvas-leaf`) so evaluating another card
        // at a different 3D perspective density cannot overwrite an earlier card's texture in place.
        const origSurf = surf;
        const copyFmt = origSurf.format ?? OFFSCREEN_FORMAT;
        const copy = gpu.acquireSurface(origSurf.width, origSurf.height, origSurf.region, copyFmt, true);
        try {
          const copyTarget = surfTarget(copy);
          gpu.clearTarget(copyTarget, [0, 0, 0, 0]);
          gpu.drawQuad(copyTarget, origSurf.region, copy.width, copy.height, origSurf.view!, origSurf.region, mat4Identity(), 1, null, 0, "none");
          if ((copy.mipLevelCount ?? 1) > 1 && copy.tex) {
            gpu.flushPendingClear(copy.renderView ?? copy.view);
            gpu.generateMipmaps(copy.tex, copy.width, copy.height, copyFmt, copy.mipLevelCount!, copy.renderView ?? undefined);
          }
          copy.contentToken = origSurf.contentToken;
          gpu.releaseSurface(origSurf);
          surf = copy;
        } catch (err) {
          gpu.releaseSurface(copy);
          gpu.releaseSurface(origSurf);
          throw err;
        }
      }
      ownedSurfaces.push(surf);

      const rx = surf.region.x, ry = surf.region.y, rw = surf.region.width, rh = surf.region.height;
      if (!(rw > 1e-6 && rh > 1e-6)) continue;
      const xform = (lx: number, ly: number, u: number, v: number): Vertex5 => [
        m[0]! * lx + m[4]! * ly + m[12]!,
        m[1]! * lx + m[5]! * ly + m[13]!,
        m[2]! * lx + m[6]! * ly + m[14]!,
        u,
        v,
      ];
      const v0 = xform(rx, ry, 0, 0);
      const v1 = xform(rx + rw, ry, 1, 0);
      const v2 = xform(rx + rw, ry + rh, 1, 1);
      const v3 = xform(rx, ry + rh, 0, 1);
      const worldVerts: readonly Vertex5[] = [v0, v1, v2, v3];
      const planeD = -(nx * v0[0] + ny * v0[1] + nz * v0[2]);

      const backfaceVisible = s.backfaceVisible ?? slot.backfaceVisible ?? true;
      const vx = camPos[0] - v0[0], vy = camPos[1] - v0[1], vz = camPos[2] - v0[2];
      const vLen = Math.hypot(vx, vy, vz);
      const backfaceCulled = !backfaceVisible && (nx * vx + ny * vy + nz * vz <= 1e-6 * Math.max(1, vLen));

      const expanded = expandQuadForEdgeAa(m, vpArr, near, qFull.width, qFull.height, rx, ry, rw, rh, xform, worldVerts);

      liveSurfaces.push({
        surf,
        trackOrder: idx,
        opacity: Math.max(0, Math.min(1, s.opacity)),
        blendMode: s.blendMode ?? slot.blendMode ?? "normal",
        backfaceCulled,
        edgeAa: expanded.edgeAa,
        normal: [nx, ny, nz],
        d: planeD,
        worldVerts,
        aaVerts: expanded.verts,
      });
      worldKeyParts.push(
        idx + ":"
        + (s.mirrored ? "m:" : "")
        + rx.toFixed(3) + "," + ry.toFixed(3) + "," + rw.toFixed(3) + "," + rh.toFixed(3) + ":"
        + m[0]!.toFixed(5) + "," + m[1]!.toFixed(5) + "," + m[2]!.toFixed(5) + ","
        + m[4]!.toFixed(5) + "," + m[5]!.toFixed(5) + "," + m[6]!.toFixed(5) + ","
        + m[12]!.toFixed(3) + "," + m[13]!.toFixed(3) + "," + m[14]!.toFixed(3),
      );
    }

    if (liveSurfaces.length > 0) {
      let ordered: BspPoly[];
      const worldKey = bspCache ? worldKeyParts.join("|") : "";
      const cachedBsp = bspCache ? bspCache.get(worldKey) : undefined;
      const collectFromWorld = (worldCollected: readonly WorldBspPoly[]): BspPoly[] => {
        const list: BspPoly[] = [];
        for (let i = 0; i < worldCollected.length; i++) {
          const frag = worldCollected[i]!;
          const live = liveSurfaces[frag.surfaceIndex]!;
          if (live.backfaceCulled) continue;
          const useExpanded = live.edgeAa && isUnsplitOuterQuad(frag.verts);
          const clipped = clipWorldVertsToCamera(useExpanded ? live.aaVerts : frag.verts, camPos, forward, near, far);
          if (clipped.length < 3) continue;
          list.push({
            surf: live.surf,
            trackOrder: live.trackOrder,
            opacity: live.opacity,
            blendMode: live.blendMode,
            edgeAa: useExpanded,
            normal: live.normal,
            d: live.d,
            verts: clipped,
          });
        }
        return list;
      };
      if (cachedBsp !== undefined) {
        const worldCollected: WorldBspPoly[] = [];
        collectWorldBackToFront(cachedBsp, camPos, worldCollected);
        ordered = collectFromWorld(worldCollected);
        gpu.stats.space3dFastDraws += 1;
      } else {
        const visiblePolys: BspPoly[] = [];
        for (let i = 0; i < liveSurfaces.length; i++) {
          const live = liveSurfaces[i]!;
          if (live.backfaceCulled) continue;
          const clipped = clipWorldVertsToCamera(live.worldVerts, camPos, forward, near, far);
          if (clipped.length < 3) continue;
          const clippedAa = live.edgeAa ? clipWorldVertsToCamera(live.aaVerts, camPos, forward, near, far) : clipped;
          visiblePolys.push({
            surf: live.surf,
            trackOrder: live.trackOrder,
            opacity: live.opacity,
            blendMode: live.blendMode,
            edgeAa: live.edgeAa && clippedAa.length >= 3,
            normal: live.normal,
            d: live.d,
            verts: clipped,
            ...(clippedAa.length >= 3 ? { aaVerts: clippedAa } : {}),
          });
        }
        const fastOrdered = visiblePolys.length > 0 ? tryFastPainterOrder(visiblePolys, camPos, forward) : [];
        if (fastOrdered !== null) {
          ordered = fastOrdered.map(p => (p.aaVerts ? { ...p, verts: p.aaVerts } : p));
          gpu.stats.space3dFastDraws += 1;
        } else {
          const worldPolys: WorldBspPoly[] = liveSurfaces.map((live, surfaceIndex) => ({
            surfaceIndex,
            trackOrder: live.trackOrder,
            normal: live.normal,
            d: live.d,
            verts: live.worldVerts,
          }));
          const bspRoot = buildWorldBsp(worldPolys, 0);
          bspCache?.set(worldKey, bspRoot);
          const worldCollected: WorldBspPoly[] = [];
          collectWorldBackToFront(bspRoot, camPos, worldCollected);
          ordered = collectFromWorld(worldCollected);
          gpu.stats.space3dBspDraws += 1;
        }
      }

      let totalVerts = 0;
      const drawMeta: { readonly poly: BspPoly; readonly firstVert: number; readonly vertCount: number }[] = [];
      for (let i = 0; i < ordered.length; i++) {
        const poly = ordered[i]!;
        const triCount = poly.verts.length - 2;
        if (triCount <= 0) continue;
        drawMeta.push({ poly, firstVert: totalVerts, vertCount: triCount * 3 });
        totalVerts += triCount * 3;
      }

      if (totalVerts > 0) {
        const vData = new Float32Array(totalVerts * 5);
        let cursor = 0;
        for (let i = 0; i < drawMeta.length; i++) {
          const verts = drawMeta[i]!.poly.verts;
          const a = verts[0]!;
          for (let k = 1; k < verts.length - 1; k++) {
            const b = verts[k]!, c = verts[k + 1]!;
            vData[cursor++] = a[0]; vData[cursor++] = a[1]; vData[cursor++] = a[2]; vData[cursor++] = a[3]; vData[cursor++] = a[4];
            vData[cursor++] = b[0]; vData[cursor++] = b[1]; vData[cursor++] = b[2]; vData[cursor++] = b[3]; vData[cursor++] = b[4];
            vData[cursor++] = c[0]; vData[cursor++] = c[1]; vData[cursor++] = c[2]; vData[cursor++] = c[3]; vData[cursor++] = c[4];
          }
        }
        const vBinding = gpu.writeVertexFloats(vData);
        gpu.poly3dU.set(vp, 0);

        for (let i = 0; i < drawMeta.length; i++) {
          gpu.flushPendingClear(drawMeta[i]!.poly.surf.view);
        }
        let pass: GpuRenderPassEncoder | null = null;
        const openNormalPass = (): GpuRenderPassEncoder => {
          if (pass) return pass;
          const pendingClear = gpu.consumePendingClear(outSurf.view!);
          const enc = gpu.ensureEncoder();
          pass = enc.beginRenderPass({
            colorAttachments: [{
              view: outSurf.view!,
              ...(pendingClear
                ? { clearValue: { r: pendingClear[0], g: pendingClear[1], b: pendingClear[2], a: pendingClear[3] }, loadOp: "clear" as const }
                : { loadOp: "load" as const }),
              storeOp: "store",
            }],
          });
          pass.setViewport(0, 0, qFull.width, qFull.height, 0, 1);
          pass.setPipeline(gpu.getPoly3dPipeline(nodeFmt, "over"));
          pass.setVertexBuffer(0, vBinding.buffer, vBinding.offset);
          return pass;
        };
        const closeNormalPass = (): void => {
          if (pass) {
            pass.end();
            pass = null;
          }
        };

        for (let i = 0; i < drawMeta.length; i++) {
          const item = drawMeta[i]!;
          const poly = item.poly;
          if (poly.blendMode === "normal") {
            gpu.poly3dU[16] = poly.opacity;
            gpu.poly3dU[17] = poly.edgeAa ? 1 : 0;
            gpu.poly3dU[18] = 0;
            gpu.poly3dU[19] = 0;
            const uBinding = gpu.writeUniformFloats(gpu.poly3dU);
            const bg = gpu.device.createBindGroup({
              layout: gpu.bglPoly3d,
              entries: [
                { binding: 0, resource: uBinding },
                { binding: 1, resource: gpu.mipSampler },
                { binding: 2, resource: poly.surf.view! },
              ],
            });
            const rp = openNormalPass();
            rp.setBindGroup(0, bg);
            rp.draw(item.vertCount, 1, item.firstVert, 0);
          } else {
            closeNormalPass();
            gpu.flushPendingClear(outSurf.view);
            const layerSurf = gpu.acquireSurface(qFull.width, qFull.height, qFull.region, nodeFmt);
            const backdropSurf = gpu.acquireSurface(qFull.width, qFull.height, qFull.region, nodeFmt);
            try {
              const enc = gpu.ensureEncoder();
              gpu.poly3dU[16] = 1;
              gpu.poly3dU[17] = poly.edgeAa ? 1 : 0;
              gpu.poly3dU[18] = 0;
              gpu.poly3dU[19] = 0;
              const uBinding = gpu.writeUniformFloats(gpu.poly3dU);
              const bgPoly = gpu.device.createBindGroup({
                layout: gpu.bglPoly3d,
                entries: [
                  { binding: 0, resource: uBinding },
                  { binding: 1, resource: gpu.mipSampler },
                  { binding: 2, resource: poly.surf.view! },
                ],
              });
              const lp = enc.beginRenderPass({
                colorAttachments: [{ view: layerSurf.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
              });
              lp.setViewport(0, 0, qFull.width, qFull.height, 0, 1);
              lp.setPipeline(gpu.getPoly3dPipeline(nodeFmt, "none"));
              lp.setVertexBuffer(0, vBinding.buffer, vBinding.offset);
              lp.setBindGroup(0, bgPoly);
              lp.draw(item.vertCount, 1, item.firstVert, 0);
              lp.end();

              enc.copyTextureToTexture(
                { texture: outSurf.tex as GpuTexture },
                { texture: backdropSurf.tex as GpuTexture },
                [qFull.width, qFull.height, 1],
              );
              gpu.blendU[0] = BLEND_MODES[poly.blendMode] ?? 0;
              gpu.blendU[1] = poly.opacity;
              gpu.blendU[2] = nodeFmt === FLOAT16_FORMAT ? 1 : 0;
              gpu.blendU[3] = isLinear ? 1 : 0;
              const bBinding = gpu.writeUniformFloats(gpu.blendU);
              const bgBlend = gpu.device.createBindGroup({
                layout: gpu.bglBlend,
                entries: [
                  { binding: 0, resource: bBinding },
                  { binding: 1, resource: backdropSurf.view! },
                  { binding: 2, resource: layerSurf.view! },
                ],
              });
              const bp = enc.beginRenderPass({
                colorAttachments: [{ view: outSurf.view!, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
              });
              bp.setViewport(0, 0, qFull.width, qFull.height, 0, 1);
              bp.setPipeline(gpu.getFullPipeline("blend", nodeFmt));
              bp.setBindGroup(0, bgBlend);
              bp.draw(3);
              bp.end();
            } finally {
              gpu.releaseSurface(layerSurf);
              gpu.releaseSurface(backdropSurf);
            }
          }
        }
        closeNormalPass();

        if (depthSurf) {
          const depthPendingClear = gpu.consumePendingClear(depthSurf.view!);
          const depthEnc = gpu.ensureEncoder();
          const dp = depthEnc.beginRenderPass({
            colorAttachments: [{
              view: depthSurf.view!,
              ...(depthPendingClear
                ? { clearValue: { r: depthPendingClear[0], g: depthPendingClear[1], b: depthPendingClear[2], a: depthPendingClear[3] }, loadOp: "clear" as const }
                : { loadOp: "load" as const }),
              storeOp: "store",
            }],
          });
          dp.setViewport(0, 0, qFull.width, qFull.height, 0, 1);
          dp.setPipeline(gpu.getPoly3dDepthPipeline());
          dp.setVertexBuffer(0, vBinding.buffer, vBinding.offset);
          gpu.poly3dDepthU.set(vp, 0);
          gpu.poly3dDepthU[16] = camPos[0];
          gpu.poly3dDepthU[17] = camPos[1];
          gpu.poly3dDepthU[18] = camPos[2];
          gpu.poly3dDepthU[19] = near;
          gpu.poly3dDepthU[20] = forward[0];
          gpu.poly3dDepthU[21] = forward[1];
          gpu.poly3dDepthU[22] = forward[2];
          gpu.poly3dDepthU[23] = far;
          for (let i = 0; i < drawMeta.length; i++) {
            const item = drawMeta[i]!;
            const poly = item.poly;
            // Skip semi-transparent, additive/emissive, and stencil/silhouette cutout cards so they cannot overwrite opaque depth behind them.
            if (
              poly.opacity < 0.5
              || poly.blendMode === "add"
              || poly.blendMode === "screen"
              || poly.blendMode === "lighten"
              || poly.blendMode === "stencil-alpha"
              || poly.blendMode === "stencil-luma"
              || poly.blendMode === "silhouette-alpha"
              || poly.blendMode === "silhouette-luma"
            ) {
              continue;
            }
            gpu.poly3dDepthU[24] = poly.opacity;
            gpu.poly3dDepthU[25] = poly.edgeAa ? 1 : 0;
            gpu.poly3dDepthU[26] = 0;
            gpu.poly3dDepthU[27] = 0;
            const uBinding = gpu.writeUniformFloats(gpu.poly3dDepthU);
            const bgDepth = gpu.device.createBindGroup({
              layout: gpu.bglPoly3d,
              entries: [
                { binding: 0, resource: uBinding },
                { binding: 1, resource: gpu.mipSampler },
                { binding: 2, resource: poly.surf.view! },
              ],
            });
            dp.setBindGroup(0, bgDepth);
            dp.draw(item.vertCount, 1, item.firstVert, 0);
          }
          dp.end();
        }
      }
    }
    const camSig = `${camPos[0].toFixed(3)},${camPos[1].toFixed(3)},${camPos[2].toFixed(3)}:${forward[0].toFixed(4)},${forward[1].toFixed(4)},${forward[2].toFixed(4)}:${near.toFixed(3)}:${far.toFixed(1)}`;
    const surfSig = liveSurfaces.map(l => `${l.trackOrder}:${l.opacity.toFixed(4)}:${l.blendMode}:${l.backfaceCulled ? 1 : 0}:${l.surf.contentToken}`).join(";");
    outSurf.contentToken = `s3d:${nodeId ?? ""}:${qFull.width}x${qFull.height}:${nodeFmt}:${camSig}:${worldKeyParts.join("|")}:${surfSig}`;
    if (depthSurf) {
      depthSurf.contentToken = `depth:${outSurf.contentToken}`;
      if (onDepthSurface) onDepthSurface(depthSurf);
    }
    return outSurf;
  } catch (err) {
    gpu.releaseSurface(outSurf);
    if (depthSurf) gpu.releaseSurface(depthSurf);
    throw err;
  } finally {
    for (let i = 0; i < ownedSurfaces.length; i++) gpu.releaseSurface(ownedSurfaces[i]);
  }
}
