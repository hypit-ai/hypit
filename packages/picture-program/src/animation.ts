import { linearToSrgbScalar, srgbToLinearScalar } from "@hypit/media";
import {
  addRational,
  compareRational,
  divideRational,
  floorDivideRational,
  multiplyRational,
  parseExactRationalWire,
  rational,
  rationalToNumber,
  subtractRational,
  type Rational,
} from "@hypit/temporal/algebra";
import type {
  PictureAnimatedEasing,
  PictureAnimatedKeyframe,
  PictureAnimatedTrack,
  PictureAnimatedValue,
  PicturePath,
  PicturePathPoint,
  PicturePointProjection3d,
} from "./gpu-compositor.js";
import { linearRgbToOklab, oklabToLinearRgb } from "./oklab.js";
import { evaluatePointProjection3dWith } from "./scene-3d.js";

/**
 * Single authoritative zero-DOM / zero-WebGPU animation evaluation kernel.
 *
 * Strictly exact-Rational time (`tRat: Rational`) with zero `(t: number, tRat?: Rational)` dual paths.
 * Shared identically by `@hypit/nle`, `@hypit/picture-program/audio`, `@hypit/picture-program/browser`,
 * and `@hypit/studio`.
 */

export const ANIMATION_EASING_PRESETS: Readonly<Record<"ease" | "ease-in" | "ease-out" | "ease-in-out", readonly [number, number, number, number]>> = {
  ease: [0.25, 0.1, 0.25, 1],
  "ease-in": [0.42, 0, 1, 1],
  "ease-out": [0, 0, 0.58, 1],
  "ease-in-out": [0.42, 0, 0.58, 1],
};

function sampleCubicBezier(p1: number, p2: number, u: number): number {
  const inv = 1 - u;
  return 3 * inv * inv * u * p1 + 3 * inv * u * u * p2 + u * u * u;
}

function sampleCubicBezierDerivative(p1: number, p2: number, u: number): number {
  const inv = 1 - u;
  return 3 * inv * inv * p1 + 6 * inv * u * (p2 - p1) + 3 * u * u * (1 - p2);
}

/** Newton-Raphson + bisection solver for standard CSS cubic-bezier easing curves. */
export function solveCubicBezier(x1: number, y1: number, x2: number, y2: number, t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  if (x1 === y1 && x2 === y2) return t;
  let u = t;
  for (let i = 0; i < 6; i += 1) {
    const err = sampleCubicBezier(x1, x2, u) - t;
    if (Math.abs(err) < 1e-6) return sampleCubicBezier(y1, y2, u);
    const d = sampleCubicBezierDerivative(x1, x2, u);
    if (Math.abs(d) < 1e-6) break;
    u = Math.max(0, Math.min(1, u - err / d));
  }
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 18; i += 1) {
    const mid = (lo + hi) * 0.5;
    const x = sampleCubicBezier(x1, x2, mid);
    if (Math.abs(x - t) < 1e-6) return sampleCubicBezier(y1, y2, mid);
    if (x < t) lo = mid;
    else hi = mid;
  }
  return sampleCubicBezier(y1, y2, (lo + hi) * 0.5);
}

export function evaluateAnimationEasing(easing: PictureAnimatedEasing | undefined, t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  if (easing === undefined || easing === "linear") return t;
  if (easing === "hold") return 0;
  const preset = typeof easing === "string" ? ANIMATION_EASING_PRESETS[easing] : easing.cubicBezier;
  return preset ? solveCubicBezier(preset[0], preset[1], preset[2], preset[3], t) : t;
}

export function animationEasingEndSlope(easing: PictureAnimatedEasing | undefined): number {
  if (easing === undefined || easing === "linear") return 1;
  if (easing === "hold") return 0;
  const preset = typeof easing === "string" ? ANIMATION_EASING_PRESETS[easing] : easing.cubicBezier;
  if (!preset) return 1;
  if (1 - preset[2] > 1e-4) return (1 - preset[3]) / (1 - preset[2]);
  const eps = 1e-4;
  return (1 - solveCubicBezier(preset[0], preset[1], preset[2], preset[3], 1 - eps)) / eps;
}

export function parseHexRgba(hex: string): [number, number, number, number] {
  const r = Number.parseInt(hex.slice(1, 3), 16) / 255;
  const g = Number.parseInt(hex.slice(3, 5), 16) / 255;
  const b = Number.parseInt(hex.slice(5, 7), 16) / 255;
  const a = hex.length === 9 ? Number.parseInt(hex.slice(7, 9), 16) / 255 : 1;
  return [r, g, b, a];
}

export function formatHexRgba(r: number, g: number, b: number, a: number, includeAlpha: boolean): string {
  const byte = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, "0");
  return `#${byte(r)}${byte(g)}${byte(b)}${includeAlpha ? byte(a) : ""}`;
}

export function interpolateOklabHexColor(fromHex: string, toHex: string, p: number): string {
  const [r0, g0, b0, a0] = parseHexRgba(fromHex);
  const [r1, g1, b1, a1] = parseHexRgba(toHex);
  const [L0, oa0, ob0] = linearRgbToOklab(srgbToLinearScalar(r0), srgbToLinearScalar(g0), srgbToLinearScalar(b0));
  const [L1, oa1, ob1] = linearRgbToOklab(srgbToLinearScalar(r1), srgbToLinearScalar(g1), srgbToLinearScalar(b1));
  const [lr, lg, lb] = oklabToLinearRgb(L0 + (L1 - L0) * p, oa0 + (oa1 - oa0) * p, ob0 + (ob1 - ob0) * p);
  const includeAlpha = fromHex.length === 9 || toHex.length === 9;
  return formatHexRgba(linearToSrgbScalar(lr), linearToSrgbScalar(lg), linearToSrgbScalar(lb), a0 + (a1 - a0) * p, includeAlpha);
}

function subdividePathOnce(pts: readonly PicturePathPoint[], closed: boolean): PicturePathPoint[] {
  const segCount = closed ? pts.length : pts.length - 1;
  if (segCount <= 0) return pts.slice();
  let bestIdx = 0;
  let bestDistSq = -1;
  for (let i = 0; i < segCount; i += 1) {
    const a = pts[i]!.p;
    const b = pts[(i + 1) % pts.length]!.p;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const d2 = dx * dx + dy * dy;
    if (d2 > bestDistSq) {
      bestDistSq = d2;
      bestIdx = i;
    }
  }
  const i0 = bestIdx;
  const i1 = (bestIdx + 1) % pts.length;
  const a = pts[i0]!;
  const b = pts[i1]!;
  const p0 = a.p;
  const p3 = b.p;
  const aOut = a.out ?? [0, 0];
  const bIn = b.in ?? [0, 0];
  const c1x = p0[0] + aOut[0], c1y = p0[1] + aOut[1];
  const c2x = p3[0] + bIn[0], c2y = p3[1] + bIn[1];
  const m01x = (p0[0] + c1x) * 0.5, m01y = (p0[1] + c1y) * 0.5;
  const m12x = (c1x + c2x) * 0.5, m12y = (c1y + c2y) * 0.5;
  const m23x = (c2x + p3[0]) * 0.5, m23y = (c2y + p3[1]) * 0.5;
  const m012x = (m01x + m12x) * 0.5, m012y = (m01y + m12y) * 0.5;
  const m123x = (m12x + m23x) * 0.5, m123y = (m12y + m23y) * 0.5;
  const mx = (m012x + m123x) * 0.5, my = (m012y + m123y) * 0.5;
  const out = pts.slice();
  out[i0] = { p: p0, ...(a.in === undefined ? {} : { in: a.in }), out: [m01x - p0[0], m01y - p0[1]] };
  out[i1] = { p: p3, in: [m23x - p3[0], m23y - p3[1]], ...(b.out === undefined ? {} : { out: b.out }) };
  out.splice(i0 + 1, 0, {
    p: [mx, my],
    in: [m012x - mx, m012y - my],
    out: [m123x - mx, m123y - my],
  });
  return out;
}

export function interpolatePicturePaths(from: PicturePath, to: PicturePath, p: number): PicturePath {
  if (p <= 0) return from;
  if (p >= 1) return to;
  if (from.closed !== to.closed) return from;
  let ptsA = from.points.slice();
  let ptsB = to.points.slice();
  while (ptsA.length < ptsB.length) ptsA = subdividePathOnce(ptsA, from.closed);
  while (ptsB.length < ptsA.length) ptsB = subdividePathOnce(ptsB, to.closed);
  const points: PicturePathPoint[] = new Array(ptsA.length);
  for (let i = 0; i < ptsA.length; i += 1) {
    const a = ptsA[i]!;
    const b = ptsB[i]!;
    const aIn = a.in ?? [0, 0], bIn = b.in ?? [0, 0];
    const aOut = a.out ?? [0, 0], bOut = b.out ?? [0, 0];
    const ix = aIn[0] + (bIn[0] - aIn[0]) * p;
    const iy = aIn[1] + (bIn[1] - aIn[1]) * p;
    const ox = aOut[0] + (bOut[0] - aOut[0]) * p;
    const oy = aOut[1] + (bOut[1] - aOut[1]) * p;
    points[i] = {
      p: [a.p[0] + (b.p[0] - a.p[0]) * p, a.p[1] + (b.p[1] - a.p[1]) * p],
      ...(ix === 0 && iy === 0 ? {} : { in: [ix, iy] as const }),
      ...(ox === 0 && oy === 0 ? {} : { out: [ox, oy] as const }),
    };
  }
  return { closed: from.closed, points };
}

function interpolateValue(
  type: PictureAnimatedTrack["type"],
  left: PictureAnimatedValue,
  right: PictureAnimatedValue,
  p: number,
): PictureAnimatedValue {
  if (type === "number") return (left as number) + ((right as number) - (left as number)) * p;
  if (type === "vec2") {
    const a = left as readonly [number, number], b = right as readonly [number, number];
    return [a[0] + (b[0] - a[0]) * p, a[1] + (b[1] - a[1]) * p] as const;
  }
  if (type === "vec3") {
    const a = left as readonly [number, number, number], b = right as readonly [number, number, number];
    return [a[0] + (b[0] - a[0]) * p, a[1] + (b[1] - a[1]) * p, a[2] + (b[2] - a[2]) * p] as const;
  }
  if (type === "color") return interpolateOklabHexColor(left as string, right as string, p);
  if (type === "path") return interpolatePicturePaths(left as PicturePath, right as PicturePath, p);
  return p >= 1 ? right : left;
}

function addScaledDelta(
  type: PictureAnimatedTrack["type"],
  base: PictureAnimatedValue,
  from: PictureAnimatedValue,
  to: PictureAnimatedValue,
  factor: number,
): PictureAnimatedValue {
  if (type === "number") return (base as number) + ((to as number) - (from as number)) * factor;
  if (type === "vec2") {
    const b = base as readonly [number, number], f = from as readonly [number, number], t = to as readonly [number, number];
    return [b[0] + (t[0] - f[0]) * factor, b[1] + (t[1] - f[1]) * factor] as const;
  }
  if (type === "vec3") {
    const b = base as readonly [number, number, number], f = from as readonly [number, number, number], t = to as readonly [number, number, number];
    return [b[0] + (t[0] - f[0]) * factor, b[1] + (t[1] - f[1]) * factor, b[2] + (t[2] - f[2]) * factor] as const;
  }
  return base;
}

export type SpatialVec = readonly [number, number] | readonly [number, number, number];

export type SpatialSubSegment =
  | {
      readonly leftIdx: number;
      readonly p0: SpatialVec;
      readonly c1: SpatialVec;
      readonly c2: SpatialVec;
      readonly p3: SpatialVec;
      readonly curved: false;
      readonly len: number;
      readonly cumStart: number;
      readonly cumEnd: number;
    }
  | {
      readonly leftIdx: number;
      readonly p0: SpatialVec;
      readonly c1: SpatialVec;
      readonly c2: SpatialVec;
      readonly p3: SpatialVec;
      readonly curved: true;
      readonly len: number;
      readonly cumStart: number;
      readonly cumEnd: number;
      readonly lut: Float64Array;
    };

export type SpatialSpan = {
  readonly startIdx: number;
  readonly endIdx: number;
  readonly easing?: PictureAnimatedEasing;
  readonly segments: readonly SpatialSubSegment[];
  readonly totalLen: number;
};

export type SpatialPlan = {
  readonly spans: readonly SpatialSpan[];
  readonly firstTangent: SpatialVec | null;
  readonly lastTangent: SpatialVec | null;
};

const SPATIAL_LUT_STEPS = 64;

export function isZeroSpatialTangent(value: readonly number[] | undefined): boolean {
  return value === undefined || value.every(entry => entry === 0);
}

function vecAdd(a: SpatialVec, b: SpatialVec): SpatialVec {
  return a.length === 2 ? [a[0] + b[0], a[1] + b[1]] : [a[0] + b[0], a[1] + b[1], a[2]! + b[2]!];
}

function vecSub(a: SpatialVec, b: SpatialVec): SpatialVec {
  return a.length === 2 ? [a[0] - b[0], a[1] - b[1]] : [a[0] - b[0], a[1] - b[1], a[2]! - b[2]!];
}

function vecLerp(a: SpatialVec, b: SpatialVec, u: number): SpatialVec {
  return a.length === 2
    ? [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u]
    : [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2]! + (b[2]! - a[2]!) * u];
}

function vecAddScaled(a: SpatialVec, b: SpatialVec, scale: number): SpatialVec {
  return a.length === 2
    ? [a[0] + b[0] * scale, a[1] + b[1] * scale]
    : [a[0] + b[0] * scale, a[1] + b[1] * scale, a[2]! + b[2]! * scale];
}

function vecNeg(a: SpatialVec): SpatialVec {
  return a.length === 2 ? [-a[0], -a[1]] : [-a[0], -a[1], -a[2]!];
}

function vecLenSq(a: SpatialVec): number {
  return a.length === 2 ? a[0] * a[0] + a[1] * a[1] : a[0] * a[0] + a[1] * a[1] + a[2]! * a[2]!;
}

function vecUnit(a: SpatialVec | null): SpatialVec | null {
  if (a === null) return null;
  const len = Math.sqrt(vecLenSq(a));
  if (len <= 1e-9) return null;
  const inv = 1 / len;
  return a.length === 2 ? [a[0] * inv, a[1] * inv] : [a[0] * inv, a[1] * inv, a[2]! * inv];
}

function evalCubicVec(p0: SpatialVec, c1: SpatialVec, c2: SpatialVec, p3: SpatialVec, u: number): SpatialVec {
  const inv = 1 - u;
  const w0 = inv * inv * inv;
  const w1 = 3 * inv * inv * u;
  const w2 = 3 * inv * u * u;
  const w3 = u * u * u;
  return p0.length === 2
    ? [w0 * p0[0] + w1 * c1[0] + w2 * c2[0] + w3 * p3[0], w0 * p0[1] + w1 * c1[1] + w2 * c2[1] + w3 * p3[1]]
    : [
        w0 * p0[0] + w1 * c1[0] + w2 * c2[0] + w3 * p3[0],
        w0 * p0[1] + w1 * c1[1] + w2 * c2[1] + w3 * p3[1],
        w0 * p0[2]! + w1 * c1[2]! + w2 * c2[2]! + w3 * p3[2]!,
      ];
}

function evalCubicDerivVec(p0: SpatialVec, c1: SpatialVec, c2: SpatialVec, p3: SpatialVec, u: number): SpatialVec {
  const inv = 1 - u;
  const w0 = 3 * inv * inv;
  const w1 = 6 * inv * u;
  const w2 = 3 * u * u;
  return p0.length === 2
    ? [w0 * (c1[0] - p0[0]) + w1 * (c2[0] - c1[0]) + w2 * (p3[0] - c2[0]), w0 * (c1[1] - p0[1]) + w1 * (c2[1] - c1[1]) + w2 * (p3[1] - c2[1])]
    : [
        w0 * (c1[0] - p0[0]) + w1 * (c2[0] - c1[0]) + w2 * (p3[0] - c2[0]),
        w0 * (c1[1] - p0[1]) + w1 * (c2[1] - c1[1]) + w2 * (p3[1] - c2[1]),
        w0 * (c1[2]! - p0[2]!) + w1 * (c2[2]! - c1[2]!) + w2 * (p3[2]! - c2[2]!),
      ];
}

function buildArcLengthLut(p0: SpatialVec, c1: SpatialVec, c2: SpatialVec, p3: SpatialVec): Float64Array {
  const lut = new Float64Array(SPATIAL_LUT_STEPS + 1);
  let prev = p0;
  let total = 0;
  for (let i = 1; i <= SPATIAL_LUT_STEPS; i += 1) {
    const pt = evalCubicVec(p0, c1, c2, p3, i / SPATIAL_LUT_STEPS);
    total += Math.sqrt(vecLenSq(vecSub(pt, prev)));
    lut[i] = total;
    prev = pt;
  }
  return lut;
}

function invertArcLengthLut(lut: Float64Array, target: number): number {
  const total = lut[SPATIAL_LUT_STEPS]!;
  if (total <= 1e-12 || target <= 0) return 0;
  if (target >= total) return 1;
  let lo = 0;
  let hi = SPATIAL_LUT_STEPS;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (lut[mid]! <= target) lo = mid;
    else hi = mid;
  }
  const d0 = lut[lo]!;
  const d1 = lut[hi]!;
  const frac = d1 > d0 ? (target - d0) / (d1 - d0) : 0;
  return (lo + frac) / SPATIAL_LUT_STEPS;
}

function evalSubSegmentTangent(sub: SpatialSubSegment, u: number): SpatialVec | null {
  if (!sub.curved) {
    const d = vecSub(sub.p3, sub.p0);
    return vecLenSq(d) > 1e-12 ? d : null;
  }
  const d = evalCubicDerivVec(sub.p0, sub.c1, sub.c2, sub.p3, u);
  if (vecLenSq(d) > 1e-10) return d;
  const u0 = Math.max(0, u - 1e-3);
  const u1 = Math.min(1, u + 1e-3);
  if (u1 > u0) {
    const chord = vecSub(evalCubicVec(sub.p0, sub.c1, sub.c2, sub.p3, u1), evalCubicVec(sub.p0, sub.c1, sub.c2, sub.p3, u0));
    if (vecLenSq(chord) > 1e-12) return chord;
  }
  const fallback = vecSub(sub.p3, sub.p0);
  return vecLenSq(fallback) > 1e-12 ? fallback : null;
}

export function makeSpatialSubSegment(
  leftIdx: number,
  left: Pick<PictureAnimatedKeyframe, "v" | "ot">,
  right: Pick<PictureAnimatedKeyframe, "v" | "it">,
  cumStart: number,
): SpatialSubSegment {
  const p0 = left.v as SpatialVec;
  const p3 = right.v as SpatialVec;
  const curved = !isZeroSpatialTangent(left.ot) || !isZeroSpatialTangent(right.it);
  const c1 = isZeroSpatialTangent(left.ot) ? p0 : vecAdd(p0, left.ot as SpatialVec);
  const c2 = isZeroSpatialTangent(right.it) ? p3 : vecAdd(p3, right.it as SpatialVec);
  if (!curved) {
    const len = Math.sqrt(vecLenSq(vecSub(p3, p0)));
    return { leftIdx, p0, c1, c2, p3, curved: false, len, cumStart, cumEnd: cumStart + len };
  }
  const lut = buildArcLengthLut(p0, c1, c2, p3);
  const len = lut[SPATIAL_LUT_STEPS]!;
  return { leftIdx, p0, c1, c2, p3, curved: true, len, cumStart, cumEnd: cumStart + len, lut };
}

export function subdivideSpatialCubic(
  p0: SpatialVec,
  c1: SpatialVec,
  c2: SpatialVec,
  p3: SpatialVec,
  u: number,
): {
  readonly leftOut: SpatialVec;
  readonly splitIn: SpatialVec;
  readonly splitPoint: SpatialVec;
  readonly splitOut: SpatialVec;
  readonly rightIn: SpatialVec;
} {
  const q0 = vecLerp(p0, c1, u);
  const q1 = vecLerp(c1, c2, u);
  const q2 = vecLerp(c2, p3, u);
  const r0 = vecLerp(q0, q1, u);
  const r1 = vecLerp(q1, q2, u);
  const s = vecLerp(r0, r1, u);
  return {
    leftOut: vecSub(q0, p0),
    splitIn: vecSub(r0, s),
    splitPoint: s,
    splitOut: vecSub(r1, s),
    rightIn: vecSub(q2, p3),
  };
}

const kfRatCache = new WeakMap<PictureAnimatedTrack, readonly Rational[]>();
const spatialPlanCache = new WeakMap<PictureAnimatedTrack, SpatialPlan>();

export function getCompiledKeyframeRats(track: PictureAnimatedTrack): readonly Rational[] {
  let cached = kfRatCache.get(track);
  if (cached) return cached;
  cached = track.keyframes.map(kf => parseExactRationalWire(kf.t));
  kfRatCache.set(track, cached);
  return cached;
}

export function getSpatialPlan(track: PictureAnimatedTrack): SpatialPlan {
  const cached = spatialPlanCache.get(track);
  if (cached !== undefined) return cached;
  const kfs = track.keyframes;
  const spans: SpatialSpan[] = [];
  let startIdx = 0;
  while (startIdx < kfs.length - 1) {
    let endIdx = startIdx + 1;
    while (endIdx < kfs.length - 1 && kfs[endIdx]!.rv === true) endIdx += 1;
    const segments: SpatialSubSegment[] = [];
    let cum = 0;
    for (let j = startIdx; j < endIdx; j += 1) {
      const sub = makeSpatialSubSegment(j, kfs[j]!, kfs[j + 1]!, cum);
      segments.push(sub);
      cum = sub.cumEnd;
    }
    spans.push({
      startIdx,
      endIdx,
      ...(kfs[startIdx]!.e === undefined ? {} : { easing: kfs[startIdx]!.e }),
      segments,
      totalLen: cum,
    });
    startIdx = endIdx;
  }
  let firstTangent: SpatialVec | null = null;
  for (const span of spans) {
    for (const sub of span.segments) {
      const tan = evalSubSegmentTangent(sub, 0);
      if (tan !== null) { firstTangent = tan; break; }
    }
    if (firstTangent !== null) break;
  }
  let lastTangent: SpatialVec | null = null;
  for (let s = spans.length - 1; s >= 0; s -= 1) {
    const segs = spans[s]!.segments;
    for (let j = segs.length - 1; j >= 0; j -= 1) {
      const tan = evalSubSegmentTangent(segs[j]!, 1);
      if (tan !== null) { lastTangent = tan; break; }
    }
    if (lastTangent !== null) break;
  }
  const plan: SpatialPlan = { spans, firstTangent, lastTangent };
  spatialPlanCache.set(track, plan);
  return plan;
}

export function evalSpatialSpanAtProgress(
  span: SpatialSpan,
  p: number,
): { readonly value: SpatialVec; readonly tangent: SpatialVec | null; readonly subIdx: number; readonly u: number } {
  const firstSub = span.segments[0]!;
  const lastSub = span.segments[span.segments.length - 1]!;
  if (span.segments.length === 1 && !firstSub.curved) {
    return {
      value: vecLerp(firstSub.p0, firstSub.p3, p),
      tangent: evalSubSegmentTangent(firstSub, p),
      subIdx: firstSub.leftIdx,
      u: Math.max(0, Math.min(1, p)),
    };
  }
  if (span.totalLen <= 1e-9) {
    return { value: firstSub.p0, tangent: null, subIdx: firstSub.leftIdx, u: 0 };
  }
  if (p < 0) {
    const dir = vecUnit(evalSubSegmentTangent(firstSub, 0));
    return {
      value: dir === null ? firstSub.p0 : vecAddScaled(firstSub.p0, dir, p * span.totalLen),
      tangent: dir,
      subIdx: firstSub.leftIdx,
      u: 0,
    };
  }
  if (p > 1) {
    const dir = vecUnit(evalSubSegmentTangent(lastSub, 1));
    return {
      value: dir === null ? lastSub.p3 : vecAddScaled(lastSub.p3, dir, (p - 1) * span.totalLen),
      tangent: dir,
      subIdx: lastSub.leftIdx,
      u: 1,
    };
  }
  const target = p * span.totalLen;
  let chosen = lastSub;
  for (const sub of span.segments) {
    if (target <= sub.cumEnd || sub === lastSub) {
      chosen = sub;
      break;
    }
  }
  const localDist = target - chosen.cumStart;
  const u = chosen.curved
    ? invertArcLengthLut(chosen.lut, localDist)
    : (chosen.len > 1e-12 ? Math.max(0, Math.min(1, localDist / chosen.len)) : 0);
  const value = chosen.curved ? evalCubicVec(chosen.p0, chosen.c1, chosen.c2, chosen.p3, u) : vecLerp(chosen.p0, chosen.p3, u);
  return { value, tangent: evalSubSegmentTangent(chosen, u), subIdx: chosen.leftIdx, u };
}

function evalSpatialPlanAt(
  track: PictureAnimatedTrack,
  plan: SpatialPlan,
  rats: readonly Rational[],
  tRat: Rational,
): { readonly value: SpatialVec; readonly tangent: SpatialVec | null } {
  const kfs = track.keyframes;
  const first = kfs[0]!;
  if (compareRational(tRat, rats[0]!) <= 0 || plan.spans.length === 0) {
    return { value: first.v as SpatialVec, tangent: plan.firstTangent };
  }
  const lastIdx = kfs.length - 1;
  const last = kfs[lastIdx]!;
  if (compareRational(tRat, rats[lastIdx]!) >= 0) {
    return { value: last.v as SpatialVec, tangent: plan.lastTangent };
  }
  for (const span of plan.spans) {
    const t0R = rats[span.startIdx]!;
    const t1R = rats[span.endIdx]!;
    if (compareRational(tRat, t1R) < 0) {
      const dtR = subtractRational(t1R, t0R);
      if (dtR.numerator <= 0n) {
        return { value: kfs[span.endIdx]!.v as SpatialVec, tangent: evalSubSegmentTangent(span.segments[span.segments.length - 1]!, 1) };
      }
      if (span.easing === "hold") {
        return { value: kfs[span.startIdx]!.v as SpatialVec, tangent: evalSubSegmentTangent(span.segments[0]!, 0) ?? plan.firstTangent };
      }
      const u = Math.max(0, Math.min(1, rationalToNumber(divideRational(subtractRational(tRat, t0R), dtR))));
      const p = evaluateAnimationEasing(span.easing, u);
      const sampled = evalSpatialSpanAtProgress(span, p);
      return { value: sampled.value, tangent: sampled.tangent ?? plan.firstTangent };
    }
  }
  return { value: last.v as SpatialVec, tangent: plan.lastTangent };
}

export function evaluateCompiledSpatialRawWithTangent(
  track: PictureAnimatedTrack,
  tRat: Rational,
): { readonly value: SpatialVec; readonly tangent: SpatialVec | null } {
  const rawType = track.sourceType ?? track.type;
  const kfs = track.keyframes;
  const first = kfs[0]!;
  const plan = getSpatialPlan(track);
  const rats = getCompiledKeyframeRats(track);
  const firstR = rats[0]!;
  if (kfs.length === 1 || compareRational(tRat, firstR) <= 0) {
    return { value: first.v as SpatialVec, tangent: plan.firstTangent };
  }
  const lastIdx = kfs.length - 1;
  const last = kfs[lastIdx]!;
  const lastR = rats[lastIdx]!;
  if (compareRational(tRat, lastR) < 0 || track.loop === undefined) {
    return evalSpatialPlanAt(track, plan, rats, tRat);
  }
  const totalSpanR = subtractRational(lastR, firstR);
  if (totalSpanR.numerator <= 0n) {
    return { value: last.v as SpatialVec, tangent: plan.lastTangent };
  }
  const elapsedR = subtractRational(tRat, firstR);
  if (track.loop === "cycle") {
    const cycle = floorDivideRational(elapsedR, totalSpanR);
    const remR = subtractRational(elapsedR, multiplyRational(totalSpanR, rational(cycle)));
    return evalSpatialPlanAt(track, plan, rats, addRational(firstR, remR));
  }
  if (track.loop === "pingpong") {
    const cycle = floorDivideRational(elapsedR, totalSpanR);
    const remR = subtractRational(elapsedR, multiplyRational(totalSpanR, rational(cycle)));
    const reverse = (cycle & 1n) === 1n;
    const res = evalSpatialPlanAt(track, plan, rats, reverse ? subtractRational(lastR, remR) : addRational(firstR, remR));
    return { value: res.value, tangent: reverse && res.tangent !== null ? vecNeg(res.tangent) : res.tangent };
  }
  if (track.loop === "offset") {
    const cycle = floorDivideRational(elapsedR, totalSpanR);
    const remR = subtractRational(elapsedR, multiplyRational(totalSpanR, rational(cycle)));
    const res = evalSpatialPlanAt(track, plan, rats, addRational(firstR, remR));
    return { value: addScaledDelta(rawType, res.value, first.v, last.v, Number(cycle)) as SpatialVec, tangent: res.tangent };
  }
  for (let s = plan.spans.length - 1; s >= 0; s -= 1) {
    const span = plan.spans[s]!;
    const dtR = subtractRational(rats[span.endIdx]!, rats[span.startIdx]!);
    if (dtR.numerator > 0n) {
      const slope = animationEasingEndSlope(span.easing);
      const lastSub = span.segments[span.segments.length - 1]!;
      const dir = vecUnit(evalSubSegmentTangent(lastSub, 1));
      if (slope === 0 || dir === null || span.totalLen <= 1e-9) {
        return { value: last.v as SpatialVec, tangent: dir };
      }
      const factor = rationalToNumber(divideRational(subtractRational(tRat, lastR), dtR));
      return { value: vecAddScaled(last.v as SpatialVec, dir, slope * span.totalLen * factor), tangent: dir };
    }
  }
  return { value: last.v as SpatialVec, tangent: plan.lastTangent };
}

function evalKeyframesAt(
  type: PictureAnimatedTrack["type"],
  kfs: readonly PictureAnimatedKeyframe[],
  rats: readonly Rational[],
  tRat: Rational,
): PictureAnimatedValue {
  const first = kfs[0]!;
  if (compareRational(tRat, rats[0]!) <= 0) return first.v;
  const lastIdx = kfs.length - 1;
  const last = kfs[lastIdx]!;
  if (compareRational(tRat, rats[lastIdx]!) >= 0) return last.v;
  const discrete = type === "boolean" || type === "string";
  for (let i = 0; i < lastIdx; i += 1) {
    const left = kfs[i]!;
    const right = kfs[i + 1]!;
    const leftR = rats[i]!;
    const rightR = rats[i + 1]!;
    if (compareRational(tRat, rightR) < 0) {
      const spanR = subtractRational(rightR, leftR);
      if (spanR.numerator <= 0n) return right.v;
      if (discrete || left.e === "hold") return left.v;
      const u = Math.max(0, Math.min(1, rationalToNumber(divideRational(subtractRational(tRat, leftR), spanR))));
      return interpolateValue(type, left.v, right.v, evaluateAnimationEasing(left.e, u));
    }
  }
  return last.v;
}

function applyTrackModifiers(track: PictureAnimatedTrack, raw: PictureAnimatedValue): PictureAnimatedValue {
  let v: PictureAnimatedValue = raw;
  if (track.component !== undefined && Array.isArray(v)) {
    v = (v[track.component] as number | undefined) ?? 0;
  }
  const hasScale = track.scale !== undefined;
  const hasOffset = track.offset !== undefined;
  const hasMin = track.min !== undefined;
  const hasMax = track.max !== undefined;
  if (!hasScale && !hasOffset && !hasMin && !hasMax) return v;
  const clampNum = (x: number): number => {
    let n = x;
    if (hasMin && n < track.min!) n = track.min!;
    if (hasMax && n > track.max!) n = track.max!;
    return n;
  };
  if (typeof v === "number") {
    const s = Array.isArray(track.scale) ? (track.scale[0] ?? 1) : (track.scale ?? 1);
    const o = Array.isArray(track.offset) ? (track.offset[0] ?? 0) : (track.offset ?? 0);
    return clampNum(v * s + o);
  }
  if (Array.isArray(v)) {
    return v.map((elem, i) => {
      const s = Array.isArray(track.scale) ? (track.scale[i] ?? 1) : (track.scale ?? 1);
      const o = Array.isArray(track.offset) ? (track.offset[i] ?? 0) : (track.offset ?? 0);
      return clampNum((elem as number) * s + o);
    }) as unknown as PictureAnimatedValue;
  }
  return v;
}

export function evaluatePointProjection3d(
  proj: PicturePointProjection3d,
  tRat: Rational,
): { readonly point: [number, number]; readonly visible: boolean } {
  return evaluatePointProjection3dWith(proj, tRat, evaluatePictureAnimatedTrack, evaluatePictureAnimatedTrackTangent);
}

function evaluatePictureAnimatedTrackRaw(track: PictureAnimatedTrack, tRat: Rational): PictureAnimatedValue {
  if (track.project3d !== undefined) {
    return evaluatePointProjection3d(track.project3d, tRat).point;
  }
  const rawType = track.sourceType ?? track.type;
  if (rawType === "vec2" || rawType === "vec3") {
    return evaluateCompiledSpatialRawWithTangent(track, tRat).value;
  }
  const kfs = track.keyframes;
  const first = kfs[0]!;
  const rats = getCompiledKeyframeRats(track);
  const firstR = rats[0]!;
  if (kfs.length === 1 || compareRational(tRat, firstR) <= 0) return first.v;
  const lastIdx = kfs.length - 1;
  const last = kfs[lastIdx]!;
  const lastR = rats[lastIdx]!;
  if (compareRational(tRat, lastR) < 0 || track.loop === undefined) return evalKeyframesAt(rawType, kfs, rats, tRat);
  const spanR = subtractRational(lastR, firstR);
  if (spanR.numerator <= 0n) return last.v;
  const elapsedR = subtractRational(tRat, firstR);
  if (track.loop === "cycle") {
    const cycle = floorDivideRational(elapsedR, spanR);
    const remR = subtractRational(elapsedR, multiplyRational(spanR, rational(cycle)));
    return evalKeyframesAt(rawType, kfs, rats, addRational(firstR, remR));
  }
  if (track.loop === "pingpong") {
    const cycle = floorDivideRational(elapsedR, spanR);
    const remR = subtractRational(elapsedR, multiplyRational(spanR, rational(cycle)));
    return evalKeyframesAt(rawType, kfs, rats, (cycle & 1n) === 1n ? subtractRational(lastR, remR) : addRational(firstR, remR));
  }
  if (track.loop === "offset") {
    const cycle = floorDivideRational(elapsedR, spanR);
    const remR = subtractRational(elapsedR, multiplyRational(spanR, rational(cycle)));
    const base = evalKeyframesAt(rawType, kfs, rats, addRational(firstR, remR));
    return addScaledDelta(rawType, base, first.v, last.v, Number(cycle));
  }
  for (let i = kfs.length - 2; i >= 0; i -= 1) {
    const left = kfs[i]!;
    const segSpanR = subtractRational(lastR, rats[i]!);
    if (segSpanR.numerator > 0n) {
      const slope = animationEasingEndSlope(left.e);
      if (slope === 0) return last.v;
      const factor = rationalToNumber(divideRational(subtractRational(tRat, lastR), segSpanR));
      return addScaledDelta(rawType, last.v, left.v, last.v, slope * factor);
    }
  }
  return last.v;
}

/** Authoritative exact-Rational evaluation of a compiled `PictureAnimatedTrack`. */
export function evaluatePictureAnimatedTrack<V extends PictureAnimatedValue = PictureAnimatedValue>(
  track: PictureAnimatedTrack,
  tRat: Rational,
): V {
  return applyTrackModifiers(track, evaluatePictureAnimatedTrackRaw(track, tRat)) as V;
}

/** Authoritative exact-Rational tangent evaluation for spatial (`vec2`/`vec3`) tracks, including 3D projections. */
export function evaluatePictureAnimatedTrackTangent(
  track: PictureAnimatedTrack,
  tRat: Rational,
): readonly number[] | null {
  if (track.type !== "vec2" && track.type !== "vec3") return null;
  if (track.project3d !== undefined) {
    const dtR = rational(1n, 120n);
    const r0 = evaluatePointProjection3d(track.project3d, subtractRational(tRat, dtR));
    const r1 = evaluatePointProjection3d(track.project3d, addRational(tRat, dtR));
    if (!r0.visible || !r1.visible) return null;
    const p0 = applyTrackModifiers(track, r0.point) as readonly [number, number];
    const p1 = applyTrackModifiers(track, r1.point) as readonly [number, number];
    return [p1[0] - p0[0], p1[1] - p0[1]];
  }
  const tan = evaluateCompiledSpatialRawWithTangent(track, tRat).tangent;
  if (tan === null) return null;
  if (track.scale === undefined) return tan;
  const scale = track.scale;
  return tan.map((elem, i) => elem * (Array.isArray(scale) ? (scale[i] ?? 1) : scale));
}

/** Authoritative exact-Rational value + tangent evaluation for a compiled `PictureAnimatedTrack`. */
export function evaluatePictureAnimatedTrackWithTangent<V extends PictureAnimatedValue = PictureAnimatedValue>(
  track: PictureAnimatedTrack,
  tRat: Rational,
): { readonly value: V; readonly tangent: readonly number[] | null } {
  if (track.type !== "vec2" && track.type !== "vec3") {
    return { value: evaluatePictureAnimatedTrack<V>(track, tRat), tangent: null };
  }
  if (track.project3d !== undefined) {
    return {
      value: evaluatePictureAnimatedTrack<V>(track, tRat),
      tangent: evaluatePictureAnimatedTrackTangent(track, tRat),
    };
  }
  const raw = evaluateCompiledSpatialRawWithTangent(track, tRat);
  const value = applyTrackModifiers(track, raw.value) as V;
  let tangent: readonly number[] | null = raw.tangent;
  if (tangent !== null && track.scale !== undefined) {
    const scale = track.scale;
    tangent = tangent.map((elem, i) => elem * (Array.isArray(scale) ? (scale[i] ?? 1) : scale));
  }
  return { value, tangent };
}

/** True unless `track` is a 3D point projection currently clipped behind the active camera near plane. */
export function evaluatePictureAnimatedTrackVisible(
  track: PictureAnimatedTrack,
  tRat: Rational,
): boolean {
  if (track.project3d === undefined) return true;
  return evaluatePointProjection3d(track.project3d, tRat).visible;
}
