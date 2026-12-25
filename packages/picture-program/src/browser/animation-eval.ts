import {
  addRational,
  compareRational,
  decimalToRational,
  divideRational,
  floorDivideRational,
  multiplyRational,
  parseExactRationalWire,
  rational,
  rationalToNumber,
  subtractRational,
  type ExactRationalWire,
  type Rational,
} from "@hypit/temporal/algebra";
import type {
  PictureAnimatedEasing,
  PictureAnimatedKeyframe,
  PictureAnimatedTrack,
  PictureAnimatedValue,
  PictureBlendMode,
  PicturePath,
  PicturePathPoint,
  PicturePointProjection3d,
  PictureUniformBinding,
  PictureUniformValue,
} from "../gpu-compositor.js";
import type { SampleInstant } from "../temporal-footprint.js";
import type { TimeMapEvaluator } from "./time-map-eval.js";

/** Blend modes, animated parameter tracks, spatial arc-length motion paths, 3D->2D projection, and CSS color parsing. */

export const BLEND_MODES: Readonly<Record<PictureBlendMode, number>> = {
  normal: 0,
  multiply: 1,
  screen: 2,
  overlay: 3,
  darken: 4,
  lighten: 5,
  add: 6,
  difference: 7,
  "soft-light": 8,
  "hard-light": 9,
  hue: 10,
  saturation: 11,
  color: 12,
  luminosity: 13,
  "source-atop": 14,
  "stencil-alpha": 15,
  "silhouette-alpha": 16,
  "stencil-luma": 17,
  "silhouette-luma": 18,
};

const ANIM_EASING_PRESETS: Readonly<Record<string, readonly [number, number, number, number]>> = {
  ease: [0.25, 0.1, 0.25, 1],
  "ease-in": [0.42, 0, 1, 1],
  "ease-out": [0, 0, 0.58, 1],
  "ease-in-out": [0.42, 0, 0.58, 1],
};

function animSampleBezier(p1: number, p2: number, u: number): number {
  const inv = 1 - u;
  return 3 * inv * inv * u * p1 + 3 * inv * u * u * p2 + u * u * u;
}

function animSampleBezierDeriv(p1: number, p2: number, u: number): number {
  const inv = 1 - u;
  return 3 * inv * inv * p1 + 6 * inv * u * (p2 - p1) + 3 * u * u * (1 - p2);
}

function animSolveBezier(x1: number, y1: number, x2: number, y2: number, t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  if (x1 === y1 && x2 === y2) return t;
  let u = t;
  for (let i = 0; i < 6; i++) {
    const err = animSampleBezier(x1, x2, u) - t;
    if (Math.abs(err) < 1e-6) return animSampleBezier(y1, y2, u);
    const d = animSampleBezierDeriv(x1, x2, u);
    if (Math.abs(d) < 1e-6) break;
    u = Math.max(0, Math.min(1, u - err / d));
  }
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) * 0.5;
    const x = animSampleBezier(x1, x2, mid);
    if (Math.abs(x - t) < 1e-6) return animSampleBezier(y1, y2, mid);
    if (x < t) lo = mid;
    else hi = mid;
  }
  return animSampleBezier(y1, y2, (lo + hi) * 0.5);
}

function animEvalEasing(e: PictureAnimatedEasing | undefined, t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  if (!e || e === "linear") return t;
  if (e === "hold") return 0;
  const p = typeof e === "string" ? ANIM_EASING_PRESETS[e] : e.cubicBezier;
  return p ? animSolveBezier(p[0], p[1], p[2], p[3], t) : t;
}

function animEndSlope(e: PictureAnimatedEasing | undefined): number {
  if (!e || e === "linear") return 1;
  if (e === "hold") return 0;
  const p = typeof e === "string" ? ANIM_EASING_PRESETS[e] : e.cubicBezier;
  if (!p) return 1;
  if (1 - p[2] > 1e-4) return (1 - p[3]) / (1 - p[2]);
  return (1 - animSolveBezier(p[0], p[1], p[2], p[3], 1 - 1e-4)) / 1e-4;
}

function animSrgbToLin(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function animLinToSrgb(c: number): number {
  const x = Math.max(0, Math.min(1, c));
  return x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
}

export function animParseHex(hex: string): [number, number, number, number] {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const a = hex.length === 9 ? parseInt(hex.slice(7, 9), 16) / 255 : 1;
  return [r, g, b, a];
}

export function parseColorRgb(val: unknown, fallback: readonly [number, number, number]): readonly [number, number, number] {
  if (typeof val === "string" && val.startsWith("#") && val.length >= 7) {
    const rgba = animParseHex(val);
    return [rgba[0], rgba[1], rgba[2]];
  }
  if (Array.isArray(val) && val.length >= 3) return [Number(val[0]), Number(val[1]), Number(val[2])];
  return fallback;
}

export function parseCssColor(value: string | undefined | null): [number, number, number, number] {
  if (!value || value === "transparent") return [0, 0, 0, 0];
  const s = value.trim().toLowerCase();
  if (s === "black") return [0, 0, 0, 1];
  if (s === "white") return [1, 1, 1, 1];
  if (s.startsWith("#")) {
    const hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0]! + hex[0]!, 16) / 255;
      const g = parseInt(hex[1]! + hex[1]!, 16) / 255;
      const b = parseInt(hex[2]! + hex[2]!, 16) / 255;
      const a = hex.length === 4 ? parseInt(hex[3]! + hex[3]!, 16) / 255 : 1;
      return [r * a, g * a, b * a, a];
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16) / 255;
      const g = parseInt(hex.slice(2, 4), 16) / 255;
      const b = parseInt(hex.slice(4, 6), 16) / 255;
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      return [r * a, g * a, b * a, a];
    }
  }
  const rgba = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/);
  if (rgba) {
    const r = Number(rgba[1]) / 255;
    const g = Number(rgba[2]) / 255;
    const b = Number(rgba[3]) / 255;
    const a = rgba[4] !== undefined ? Number(rgba[4]) : 1;
    return [r * a, g * a, b * a, a];
  }
  return [0, 0, 0, 1];
}

function animRgbToOklab(r: number, g: number, b: number): [number, number, number] {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ];
}

function animOklabToRgb(L: number, a: number, b: number): [number, number, number] {
  const l = Math.pow(L + 0.3963377774 * a + 0.2158037573 * b, 3);
  const m = Math.pow(L - 0.1055613458 * a - 0.0638541728 * b, 3);
  const s = Math.pow(L - 0.0894841775 * a - 1.2914855480 * b, 3);
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
}

function animByteHex(v: number): string {
  return Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, "0");
}

function animInterpColor(c0: string, c1: string, p: number): string {
  const a0 = animParseHex(c0);
  const a1 = animParseHex(c1);
  const o0 = animRgbToOklab(animSrgbToLin(a0[0]), animSrgbToLin(a0[1]), animSrgbToLin(a0[2]));
  const o1 = animRgbToOklab(animSrgbToLin(a1[0]), animSrgbToLin(a1[1]), animSrgbToLin(a1[2]));
  const rgb = animOklabToRgb(
    o0[0] + (o1[0] - o0[0]) * p,
    o0[1] + (o1[1] - o0[1]) * p,
    o0[2] + (o1[2] - o0[2]) * p,
  );
  const incA = c0.length === 9 || c1.length === 9;
  return "#" + animByteHex(animLinToSrgb(rgb[0])) + animByteHex(animLinToSrgb(rgb[1])) + animByteHex(animLinToSrgb(rgb[2]))
    + (incA ? animByteHex(a0[3] + (a1[3] - a0[3]) * p) : "");
}

function animSubdividePathOnce(pts: readonly PicturePathPoint[], closed: boolean): PicturePathPoint[] {
  const segCount = closed ? pts.length : pts.length - 1;
  if (segCount <= 0) return pts.slice();
  let bestIdx = 0;
  let bestDistSq = -1;
  for (let i = 0; i < segCount; i++) {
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
  const c1x = p0[0] + aOut[0];
  const c1y = p0[1] + aOut[1];
  const c2x = p3[0] + bIn[0];
  const c2y = p3[1] + bIn[1];
  const m01x = (p0[0] + c1x) * 0.5;
  const m01y = (p0[1] + c1y) * 0.5;
  const m12x = (c1x + c2x) * 0.5;
  const m12y = (c1y + c2y) * 0.5;
  const m23x = (c2x + p3[0]) * 0.5;
  const m23y = (c2y + p3[1]) * 0.5;
  const m012x = (m01x + m12x) * 0.5;
  const m012y = (m01y + m12y) * 0.5;
  const m123x = (m12x + m23x) * 0.5;
  const m123y = (m12y + m23y) * 0.5;
  const mx = (m012x + m123x) * 0.5;
  const my = (m012y + m123y) * 0.5;
  const out = pts.slice();
  out[i0] = { p: p0, ...(a.in ? { in: a.in } : {}), out: [m01x - p0[0], m01y - p0[1]] };
  out[i1] = { p: p3, in: [m23x - p3[0], m23y - p3[1]], ...(b.out ? { out: b.out } : {}) };
  out.splice(i0 + 1, 0, { p: [mx, my], in: [m012x - mx, m012y - my], out: [m123x - mx, m123y - my] });
  return out;
}

function animInterpPath(a: PicturePath, b: PicturePath, p: number): PicturePath {
  if (p <= 0) return a;
  if (p >= 1) return b;
  if (a.closed !== b.closed) return p >= 1 ? b : a;
  let ptsA = a.points.slice();
  let ptsB = b.points.slice();
  while (ptsA.length < ptsB.length) ptsA = animSubdividePathOnce(ptsA, a.closed);
  while (ptsB.length < ptsA.length) ptsB = animSubdividePathOnce(ptsB, b.closed);
  const points: PicturePathPoint[] = new Array(ptsA.length);
  for (let i = 0; i < ptsA.length; i++) {
    const pa = ptsA[i]!;
    const pb = ptsB[i]!;
    const aIn = pa.in ?? [0, 0];
    const bIn = pb.in ?? [0, 0];
    const aOut = pa.out ?? [0, 0];
    const bOut = pb.out ?? [0, 0];
    const ix = aIn[0] + (bIn[0] - aIn[0]) * p;
    const iy = aIn[1] + (bIn[1] - aIn[1]) * p;
    const ox = aOut[0] + (bOut[0] - aOut[0]) * p;
    const oy = aOut[1] + (bOut[1] - aOut[1]) * p;
    const pt: { p: [number, number]; in?: [number, number]; out?: [number, number] } = {
      p: [pa.p[0] + (pb.p[0] - pa.p[0]) * p, pa.p[1] + (pb.p[1] - pa.p[1]) * p],
    };
    if (ix !== 0 || iy !== 0) pt.in = [ix, iy];
    if (ox !== 0 || oy !== 0) pt.out = [ox, oy];
    points[i] = pt;
  }
  return { closed: a.closed, points };
}

function animInterp(
  type: PictureAnimatedTrack["type"],
  a: PictureAnimatedValue,
  b: PictureAnimatedValue,
  p: number,
): PictureAnimatedValue {
  if (type === "number") return (a as number) + ((b as number) - (a as number)) * p;
  if (type === "vec2") {
    const va = a as readonly [number, number];
    const vb = b as readonly [number, number];
    return [va[0] + (vb[0] - va[0]) * p, va[1] + (vb[1] - va[1]) * p];
  }
  if (type === "vec3") {
    const va = a as readonly [number, number, number];
    const vb = b as readonly [number, number, number];
    return [va[0] + (vb[0] - va[0]) * p, va[1] + (vb[1] - va[1]) * p, va[2] + (vb[2] - va[2]) * p];
  }
  if (type === "color") return animInterpColor(a as string, b as string, p);
  if (type === "path") return animInterpPath(a as PicturePath, b as PicturePath, p);
  return p >= 1 ? b : a;
}

function animAddDelta(
  type: PictureAnimatedTrack["type"],
  base: PictureAnimatedValue,
  from: PictureAnimatedValue,
  to: PictureAnimatedValue,
  f: number,
): PictureAnimatedValue {
  if (type === "number") return (base as number) + ((to as number) - (from as number)) * f;
  if (type === "vec2") {
    const vb = base as readonly [number, number];
    const vf = from as readonly [number, number];
    const vt = to as readonly [number, number];
    return [vb[0] + (vt[0] - vf[0]) * f, vb[1] + (vt[1] - vf[1]) * f];
  }
  if (type === "vec3") {
    const vb = base as readonly [number, number, number];
    const vf = from as readonly [number, number, number];
    const vt = to as readonly [number, number, number];
    return [vb[0] + (vt[0] - vf[0]) * f, vb[1] + (vt[1] - vf[1]) * f, vb[2] + (vt[2] - vf[2]) * f];
  }
  return base;
}

const animKfRatCache = new WeakMap<PictureAnimatedTrack, readonly Rational[]>();

function animKfRats(track: PictureAnimatedTrack): readonly Rational[] {
  let cached = animKfRatCache.get(track);
  if (cached) return cached;
  cached = track.keyframes.map(kf => parseExactRationalWire(kf.t));
  animKfRatCache.set(track, cached);
  return cached;
}

function animEvalKeyframes(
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
  for (let i = 0; i < lastIdx; i++) {
    const a = kfs[i]!;
    const b = kfs[i + 1]!;
    const aR = rats[i]!;
    const bR = rats[i + 1]!;
    if (compareRational(tRat, bR) < 0) {
      const spanR = subtractRational(bR, aR);
      if (spanR.numerator <= 0n) return b.v;
      if (discrete || a.e === "hold") return a.v;
      const u = Math.max(0, Math.min(1, rationalToNumber(divideRational(subtractRational(tRat, aR), spanR))));
      return animInterp(type, a.v, b.v, animEvalEasing(a.e, u));
    }
  }
  return last.v;
}

type Vec = readonly [number, number] | readonly [number, number, number];

type SpatialSubSegment =
  | {
      readonly p0: Vec;
      readonly c1: Vec;
      readonly c2: Vec;
      readonly p3: Vec;
      readonly curved: false;
      readonly len: number;
      readonly cumStart: number;
      readonly cumEnd: number;
    }
  | {
      readonly p0: Vec;
      readonly c1: Vec;
      readonly c2: Vec;
      readonly p3: Vec;
      readonly curved: true;
      readonly len: number;
      readonly cumStart: number;
      readonly cumEnd: number;
      readonly lut: Float64Array;
    };

type SpatialSpan = {
  readonly startIdx: number;
  readonly endIdx: number;
  readonly t0: number;
  readonly t1: number;
  readonly e: PictureAnimatedEasing | undefined;
  readonly segments: readonly SpatialSubSegment[];
  readonly totalLen: number;
};

type SpatialPlan = {
  readonly spans: readonly SpatialSpan[];
  readonly firstTangent: Vec | null;
  readonly lastTangent: Vec | null;
};

const ANIM_SPATIAL_STEPS = 64;
const animSpatialPlanCache = new WeakMap<PictureAnimatedTrack, SpatialPlan>();

function animZeroVec(v: readonly number[] | undefined): boolean {
  return !v || v.every(n => n === 0);
}

function animVecAdd(a: Vec, b: Vec): Vec {
  return a.length === 2
    ? [a[0] + b[0], a[1] + b[1]]
    : [a[0] + b[0], a[1] + b[1], a[2]! + b[2]!];
}

function animVecSub(a: Vec, b: Vec): Vec {
  return a.length === 2
    ? [a[0] - b[0], a[1] - b[1]]
    : [a[0] - b[0], a[1] - b[1], a[2]! - b[2]!];
}

function animVecLerp(a: Vec, b: Vec, u: number): Vec {
  return a.length === 2
    ? [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u]
    : [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2]! + (b[2]! - a[2]!) * u];
}

function animVecAddScaled(a: Vec, b: Vec, s: number): Vec {
  return a.length === 2
    ? [a[0] + b[0] * s, a[1] + b[1] * s]
    : [a[0] + b[0] * s, a[1] + b[1] * s, a[2]! + b[2]! * s];
}

function animVecNeg(a: Vec): Vec {
  return a.length === 2 ? [-a[0], -a[1]] : [-a[0], -a[1], -a[2]!];
}

function animVecLenSq(a: Vec): number {
  return a.length === 2 ? a[0] * a[0] + a[1] * a[1] : a[0] * a[0] + a[1] * a[1] + a[2]! * a[2]!;
}

function animVecUnit(a: Vec | null): Vec | null {
  if (!a) return null;
  const len = Math.sqrt(animVecLenSq(a));
  if (len <= 1e-9) return null;
  const inv = 1 / len;
  return a.length === 2 ? [a[0] * inv, a[1] * inv] : [a[0] * inv, a[1] * inv, a[2]! * inv];
}

function animCubicPt(p0: Vec, c1: Vec, c2: Vec, p3: Vec, u: number): Vec {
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

function animCubicDeriv(p0: Vec, c1: Vec, c2: Vec, p3: Vec, u: number): Vec {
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

function animBuildArcLut(p0: Vec, c1: Vec, c2: Vec, p3: Vec): Float64Array {
  const lut = new Float64Array(ANIM_SPATIAL_STEPS + 1);
  let prev = p0;
  let total = 0;
  for (let i = 1; i <= ANIM_SPATIAL_STEPS; i++) {
    const pt = animCubicPt(p0, c1, c2, p3, i / ANIM_SPATIAL_STEPS);
    total += Math.sqrt(animVecLenSq(animVecSub(pt, prev)));
    lut[i] = total;
    prev = pt;
  }
  return lut;
}

function animInvertArcLut(lut: Float64Array, target: number): number {
  const total = lut[ANIM_SPATIAL_STEPS]!;
  if (total <= 1e-12 || target <= 0) return 0;
  if (target >= total) return 1;
  let lo = 0;
  let hi = ANIM_SPATIAL_STEPS;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (lut[mid]! <= target) lo = mid;
    else hi = mid;
  }
  const d0 = lut[lo]!;
  const d1 = lut[hi]!;
  const frac = d1 > d0 ? (target - d0) / (d1 - d0) : 0;
  return (lo + frac) / ANIM_SPATIAL_STEPS;
}

function animSubTangent(sub: SpatialSubSegment, u: number): Vec | null {
  if (!sub.curved) {
    const d = animVecSub(sub.p3, sub.p0);
    return animVecLenSq(d) > 1e-12 ? d : null;
  }
  const d = animCubicDeriv(sub.p0, sub.c1, sub.c2, sub.p3, u);
  if (animVecLenSq(d) > 1e-10) return d;
  const u0 = Math.max(0, u - 1e-3);
  const u1 = Math.min(1, u + 1e-3);
  if (u1 > u0) {
    const ch = animVecSub(animCubicPt(sub.p0, sub.c1, sub.c2, sub.p3, u1), animCubicPt(sub.p0, sub.c1, sub.c2, sub.p3, u0));
    if (animVecLenSq(ch) > 1e-12) return ch;
  }
  const fb = animVecSub(sub.p3, sub.p0);
  return animVecLenSq(fb) > 1e-12 ? fb : null;
}

function animGetSpatialPlan(track: PictureAnimatedTrack): SpatialPlan {
  let plan = animSpatialPlanCache.get(track);
  if (plan) return plan;
  const kfs = track.keyframes;
  const spans: SpatialSpan[] = [];
  let startIdx = 0;
  while (startIdx < kfs.length - 1) {
    let endIdx = startIdx + 1;
    while (endIdx < kfs.length - 1 && kfs[endIdx]!.rv === true) endIdx++;
    const segments: SpatialSubSegment[] = [];
    let cum = 0;
    for (let j = startIdx; j < endIdx; j++) {
      const a = kfs[j]!;
      const b = kfs[j + 1]!;
      const p0 = a.v as Vec;
      const p3 = b.v as Vec;
      const curved = !animZeroVec(a.ot) || !animZeroVec(b.it);
      const c1 = animZeroVec(a.ot) ? p0 : animVecAdd(p0, a.ot!);
      const c2 = animZeroVec(b.it) ? p3 : animVecAdd(p3, b.it!);
      if (!curved) {
        const len = Math.sqrt(animVecLenSq(animVecSub(p3, p0)));
        segments.push({ p0, c1, c2, p3, curved: false, len, cumStart: cum, cumEnd: cum + len });
        cum += len;
      } else {
        const lut = animBuildArcLut(p0, c1, c2, p3);
        const len = lut[ANIM_SPATIAL_STEPS]!;
        segments.push({ p0, c1, c2, p3, curved: true, len, cumStart: cum, cumEnd: cum + len, lut });
        cum += len;
      }
    }
    const rats = animKfRats(track);
    spans.push({
      startIdx,
      endIdx,
      t0: rationalToNumber(rats[startIdx]!),
      t1: rationalToNumber(rats[endIdx]!),
      e: kfs[startIdx]!.e,
      segments,
      totalLen: cum,
    });
    startIdx = endIdx;
  }
  let firstTangent: Vec | null = null;
  for (const span of spans) {
    for (const sub of span.segments) {
      const tan = animSubTangent(sub, 0);
      if (tan) {
        firstTangent = tan;
        break;
      }
    }
    if (firstTangent) break;
  }
  let lastTangent: Vec | null = null;
  for (let s = spans.length - 1; s >= 0; s--) {
    const segs = spans[s]!.segments;
    for (let j = segs.length - 1; j >= 0; j--) {
      const tan = animSubTangent(segs[j]!, 1);
      if (tan) {
        lastTangent = tan;
        break;
      }
    }
    if (lastTangent) break;
  }
  plan = { spans, firstTangent, lastTangent };
  animSpatialPlanCache.set(track, plan);
  return plan;
}

function animEvalSpatialSpan(span: SpatialSpan, p: number): { readonly value: Vec; readonly tangent: Vec | null } {
  const firstSub = span.segments[0]!;
  const lastSub = span.segments[span.segments.length - 1]!;
  if (span.segments.length === 1 && !firstSub.curved) {
    return { value: animVecLerp(firstSub.p0, firstSub.p3, p), tangent: animSubTangent(firstSub, p) };
  }
  if (span.totalLen <= 1e-9) return { value: firstSub.p0, tangent: null };
  if (p < 0) {
    const dir = animVecUnit(animSubTangent(firstSub, 0));
    return { value: dir ? animVecAddScaled(firstSub.p0, dir, p * span.totalLen) : firstSub.p0, tangent: dir };
  }
  if (p > 1) {
    const dir = animVecUnit(animSubTangent(lastSub, 1));
    return { value: dir ? animVecAddScaled(lastSub.p3, dir, (p - 1) * span.totalLen) : lastSub.p3, tangent: dir };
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
    ? animInvertArcLut(chosen.lut, localDist)
    : (chosen.len > 1e-12 ? Math.max(0, Math.min(1, localDist / chosen.len)) : 0);
  const value = chosen.curved ? animCubicPt(chosen.p0, chosen.c1, chosen.c2, chosen.p3, u) : animVecLerp(chosen.p0, chosen.p3, u);
  return { value, tangent: animSubTangent(chosen, u) };
}

function animEvalSpatialPlanAt(
  track: PictureAnimatedTrack,
  plan: SpatialPlan,
  rats: readonly Rational[],
  tRat: Rational,
): { readonly value: Vec; readonly tangent: Vec | null } {
  const kfs = track.keyframes;
  const first = kfs[0]!;
  if (compareRational(tRat, rats[0]!) <= 0 || plan.spans.length === 0) return { value: first.v as Vec, tangent: plan.firstTangent };
  const lastIdx = kfs.length - 1;
  const last = kfs[lastIdx]!;
  if (compareRational(tRat, rats[lastIdx]!) >= 0) return { value: last.v as Vec, tangent: plan.lastTangent };
  for (const span of plan.spans) {
    const t0R = rats[span.startIdx]!;
    const t1R = rats[span.endIdx]!;
    if (compareRational(tRat, t1R) < 0) {
      const dtR = subtractRational(t1R, t0R);
      if (dtR.numerator <= 0n) return { value: kfs[span.endIdx]!.v as Vec, tangent: animSubTangent(span.segments[span.segments.length - 1]!, 1) };
      if (span.e === "hold") return { value: kfs[span.startIdx]!.v as Vec, tangent: animSubTangent(span.segments[0]!, 0) ?? plan.firstTangent };
      const u = Math.max(0, Math.min(1, rationalToNumber(divideRational(subtractRational(tRat, t0R), dtR))));
      const p = animEvalEasing(span.e, u);
      const res = animEvalSpatialSpan(span, p);
      return { value: res.value, tangent: res.tangent ?? plan.firstTangent };
    }
  }
  return { value: last.v as Vec, tangent: plan.lastTangent };
}

function evalCompiledSpatialWithTangent(
  track: PictureAnimatedTrack,
  tRat: Rational,
): { readonly value: Vec; readonly tangent: Vec | null } {
  const kfs = track.keyframes;
  const first = kfs[0]!;
  const plan = animGetSpatialPlan(track);
  const rats = animKfRats(track);
  const firstR = rats[0]!;
  if (kfs.length === 1 || compareRational(tRat, firstR) <= 0) return { value: first.v as Vec, tangent: plan.firstTangent };
  const lastIdx = kfs.length - 1;
  const last = kfs[lastIdx]!;
  const lastR = rats[lastIdx]!;
  if (compareRational(tRat, lastR) < 0 || !track.loop) return animEvalSpatialPlanAt(track, plan, rats, tRat);
  const totalSpanR = subtractRational(lastR, firstR);
  if (totalSpanR.numerator <= 0n) return { value: last.v as Vec, tangent: plan.lastTangent };
  const elapsedR = subtractRational(tRat, firstR);
  if (track.loop === "cycle") {
    const cycle = floorDivideRational(elapsedR, totalSpanR);
    const remR = subtractRational(elapsedR, multiplyRational(totalSpanR, rational(cycle)));
    return animEvalSpatialPlanAt(track, plan, rats, addRational(firstR, remR));
  }
  if (track.loop === "pingpong") {
    const cycle = floorDivideRational(elapsedR, totalSpanR);
    const remR = subtractRational(elapsedR, multiplyRational(totalSpanR, rational(cycle)));
    const rev = (cycle & 1n) === 1n;
    const res = animEvalSpatialPlanAt(track, plan, rats, rev ? subtractRational(lastR, remR) : addRational(firstR, remR));
    return { value: res.value, tangent: rev && res.tangent ? animVecNeg(res.tangent) : res.tangent };
  }
  if (track.loop === "offset") {
    const cycle = floorDivideRational(elapsedR, totalSpanR);
    const remR = subtractRational(elapsedR, multiplyRational(totalSpanR, rational(cycle)));
    const res = animEvalSpatialPlanAt(track, plan, rats, addRational(firstR, remR));
    return { value: animAddDelta(track.sourceType ?? track.type, res.value, first.v, last.v, Number(cycle)) as Vec, tangent: res.tangent };
  }
  for (let s = plan.spans.length - 1; s >= 0; s--) {
    const span = plan.spans[s]!;
    const dtR = subtractRational(rats[span.endIdx]!, rats[span.startIdx]!);
    if (dtR.numerator > 0n) {
      const slope = animEndSlope(span.e);
      const lastSub = span.segments[span.segments.length - 1]!;
      const dir = animVecUnit(animSubTangent(lastSub, 1));
      if (slope === 0 || !dir || span.totalLen <= 1e-9) return { value: last.v as Vec, tangent: dir };
      const factor = rationalToNumber(divideRational(subtractRational(tRat, lastR), dtR));
      return { value: animVecAddScaled(last.v as Vec, dir, slope * span.totalLen * factor), tangent: dir };
    }
  }
  return { value: last.v as Vec, tangent: plan.lastTangent };
}

function projMatMul(a: readonly number[], b: readonly number[]): number[] {
  const out = new Array<number>(16);
  for (let col = 0; col < 4; col++) {
    const c = col * 4;
    const b0 = b[c]!, b1 = b[c + 1]!, b2 = b[c + 2]!, b3 = b[c + 3]!;
    out[c] = a[0]! * b0 + a[4]! * b1 + a[8]! * b2 + a[12]! * b3;
    out[c + 1] = a[1]! * b0 + a[5]! * b1 + a[9]! * b2 + a[13]! * b3;
    out[c + 2] = a[2]! * b0 + a[6]! * b1 + a[10]! * b2 + a[14]! * b3;
    out[c + 3] = a[3]! * b0 + a[7]! * b1 + a[11]! * b2 + a[15]! * b3;
  }
  return out;
}

function projEvalParam<T>(
  params: Readonly<Record<string, PictureAnimatedTrack>> | undefined,
  name: string,
  t: number,
  fallback: T,
  tRat: Rational,
): T {
  const tr = params?.[name];
  if (!tr) return fallback;
  return evalCompiledAnimatedTrack(tr, t, tRat) as T;
}

function projEvalTangent(
  params: Readonly<Record<string, PictureAnimatedTrack>> | undefined,
  name: string,
  t: number,
  tRat: Rational,
): readonly number[] | null {
  const tr = params?.[name];
  if (!tr) return null;
  return evalCompiledAnimatedTangent(tr, t, tRat);
}

type ProjXformSpec = {
  readonly prefix?: string;
  readonly hasPosition?: boolean;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly hasScale?: boolean;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly scaleZ: number;
  readonly rotationX: number;
  readonly rotationY: number;
  readonly rotationZ: number;
  readonly anchorX?: number;
  readonly anchorY?: number;
  readonly start?: ExactRationalWire;
  readonly end?: ExactRationalWire;
  readonly parent?: string;
};

type ProjCameraShotSpec = {
  readonly start: ExactRationalWire;
  readonly end: ExactRationalWire;
  readonly prefix: string;
  readonly hasPosition?: boolean;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly fov: number;
  readonly near: number;
  readonly roll: number;
  readonly parent?: string;
  readonly hasLookAt?: boolean;
  readonly hasTarget?: boolean;
  readonly targetX: number;
  readonly targetY: number;
  readonly targetZ: number;
  readonly rotationX: number;
  readonly rotationY: number;
  readonly rotationZ: number;
};

type ProjSurfaceSpec = {
  readonly prefix: string;
  readonly hasPosition?: boolean;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly hasSize?: boolean;
  readonly width: number;
  readonly height: number;
  readonly hasAnchor?: boolean;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly hasScale?: boolean;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly rotationX: number;
  readonly rotationY: number;
  readonly rotationZ: number;
  readonly autoOrient?: boolean;
  readonly mirrored?: boolean;
  readonly parentRig?: string;
};

function projEvalXform(
  spec: ProjXformSpec,
  params: Readonly<Record<string, PictureAnimatedTrack>> | undefined,
  t: number,
  tRat: Rational,
): number[] {
  const p = spec.prefix || "";
  const pos = spec.hasPosition ? projEvalParam<readonly number[]>(params, p + "position", t, [spec.x, spec.y, spec.z], tRat) : null;
  const x = pos ? pos[0]! : projEvalParam(params, p + "x", t, spec.x, tRat);
  const y = pos ? pos[1]! : projEvalParam(params, p + "y", t, spec.y, tRat);
  const z = (pos && pos.length >= 3) ? pos[2]! : projEvalParam(params, p + "z", t, spec.z, tRat);
  const sc = spec.hasScale ? projEvalParam<readonly number[]>(params, p + "scale", t, [spec.scaleX, spec.scaleY, spec.scaleZ], tRat) : null;
  const sx = Math.max(0, sc ? sc[0]! : projEvalParam(params, p + "scaleX", t, spec.scaleX, tRat));
  const sy = Math.max(0, sc ? sc[1]! : projEvalParam(params, p + "scaleY", t, spec.scaleY, tRat));
  const sz = Math.max(0, (sc && sc.length >= 3) ? sc[2]! : projEvalParam(params, p + "scaleZ", t, spec.scaleZ, tRat));
  const degX = projEvalParam(params, p + "rotationX", t, spec.rotationX, tRat);
  const degY = projEvalParam(params, p + "rotationY", t, spec.rotationY, tRat);
  const degZ = projEvalParam(params, p + "rotationZ", t, spec.rotationZ, tRat);
  const rx = (degX * Math.PI) / 180;
  const ry = (degY * Math.PI) / 180;
  const rz = ((degZ % 360) * Math.PI) / 180;
  const cx = Math.cos(rx), sxr = Math.sin(rx);
  const cy = Math.cos(ry), syr = Math.sin(ry);
  const cz = Math.cos(rz), szr = Math.sin(rz);
  const a00 = (cz * cy) * sx, a10 = (szr * cy) * sx, a20 = (-syr) * sx;
  const a01 = (cz * syr * sxr - szr * cx) * sy, a11 = (szr * syr * sxr + cz * cx) * sy, a21 = (cy * sxr) * sy;
  const a02 = (cz * syr * cx + szr * sxr) * sz, a12 = (szr * syr * cx - cz * sxr) * sz, a22 = (cy * cx) * sz;
  const ax = spec.anchorX || 0;
  const ay = spec.anchorY || 0;
  return [
    a00, a10, a20, 0,
    a01, a11, a21, 0,
    a02, a12, a22, 0,
    x - a00 * ax - a01 * ay, y - a10 * ax - a11 * ay, z - a20 * ax - a21 * ay, 1,
  ];
}

export function evalPointProjection3d(
  proj: PicturePointProjection3d,
  tComp: number,
  tRatInput?: Rational,
): { readonly point: [number, number]; readonly visible: boolean } {
  const tRat = tRatInput ?? decimalToRational(tComp);
  const params = proj.animatedParams;
  const cross3 = (a: readonly [number, number, number], b: readonly [number, number, number]): [number, number, number] => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
  const norm3 = (v: readonly [number, number, number], fb: [number, number, number]): [number, number, number] => {
    const l = Math.hypot(v[0], v[1], v[2]);
    return l > 1e-8 ? [v[0] / l, v[1] / l, v[2] / l] : fb;
  };
  const xformPt = (m: readonly number[], pt: readonly [number, number, number]): [number, number, number] => [
    m[0]! * pt[0] + m[4]! * pt[1] + m[8]! * pt[2] + m[12]!,
    m[1]! * pt[0] + m[5]! * pt[1] + m[9]! * pt[2] + m[13]!,
    m[2]! * pt[0] + m[6]! * pt[1] + m[10]! * pt[2] + m[14]!,
  ];

  const ZERO_RAT = rational(0n);
  const compDurRat = parseExactRationalWire(proj.compDuration);
  const rigCache: Record<string, number[] | null> = Object.create(null) as Record<string, number[] | null>;
  const evalRig = (rigId: string): number[] | null => {
    if (rigId in rigCache) return rigCache[rigId] ?? null;
    const items = proj.rigs?.[rigId] as readonly ProjXformSpec[] | undefined;
    if (!items || items.length === 0) {
      rigCache[rigId] = null;
      return null;
    }
    let active: ProjXformSpec | null = null;
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!;
      const startR = it.start !== undefined ? parseExactRationalWire(it.start) : ZERO_RAT;
      const endR = it.end !== undefined ? parseExactRationalWire(it.end) : compDurRat;
      const atEnd = compareRational(endR, compDurRat) >= 0 && compareRational(tRat, endR) <= 0;
      if (compareRational(tRat, startR) >= 0 && (compareRational(tRat, endR) < 0 || atEnd)) {
        active = it;
        break;
      }
    }
    if (!active) {
      rigCache[rigId] = null;
      return null;
    }
    let local = projEvalXform(active, params, tComp, tRat);
    if (active.parent) {
      const pm = evalRig(active.parent);
      if (pm) local = projMatMul(pm, local);
    }
    rigCache[rigId] = local;
    return local;
  };

  let activeShot: ProjCameraShotSpec | null = null;
  const shots = (proj.cameraShots || []) as readonly ProjCameraShotSpec[];
  for (let i = 0; i < shots.length; i++) {
    const sh = shots[i]!;
    const startR = parseExactRationalWire(sh.start);
    const endR = parseExactRationalWire(sh.end);
    const atEnd = compareRational(endR, compDurRat) >= 0 && compareRational(tRat, endR) <= 0;
    if (compareRational(tRat, startR) >= 0 && (compareRational(tRat, endR) < 0 || atEnd)) {
      activeShot = sh;
      break;
    }
  }

  let camPos: [number, number, number] = [proj.canvasCx, proj.canvasCy, proj.defaultPersp];
  let right: [number, number, number] = [1, 0, 0];
  let down: [number, number, number] = [0, 1, 0];
  let forward: [number, number, number] = [0, 0, -1];
  let fov = proj.defaultFov;
  let near = proj.defaultNear;
  if (activeShot) {
    const p = activeShot.prefix;
    const cpos = activeShot.hasPosition ? projEvalParam<readonly number[]>(params, p + "position", tComp, [activeShot.x, activeShot.y, activeShot.z], tRat) : null;
    const cx = cpos ? cpos[0]! : projEvalParam(params, p + "x", tComp, activeShot.x, tRat);
    const cy = cpos ? cpos[1]! : projEvalParam(params, p + "y", tComp, activeShot.y, tRat);
    const cz = (cpos && cpos.length >= 3) ? cpos[2]! : projEvalParam(params, p + "z", tComp, activeShot.z, tRat);
    fov = Math.max(0.1, Math.min(179.9, projEvalParam(params, p + "fov", tComp, activeShot.fov, tRat)));
    near = activeShot.near;
    const rollDeg = projEvalParam(params, p + "roll", tComp, activeShot.roll, tRat);
    const parentM = activeShot.parent ? evalRig(activeShot.parent) : null;
    if (activeShot.hasLookAt) {
      camPos = parentM ? xformPt(parentM, [cx, cy, cz]) : [cx, cy, cz];
      const ctgt = activeShot.hasTarget ? projEvalParam<readonly number[]>(params, p + "target", tComp, [activeShot.targetX, activeShot.targetY, activeShot.targetZ], tRat) : null;
      const tx = ctgt ? ctgt[0]! : projEvalParam(params, p + "targetX", tComp, activeShot.targetX, tRat);
      const ty = ctgt ? ctgt[1]! : projEvalParam(params, p + "targetY", tComp, activeShot.targetY, tRat);
      const tz = (ctgt && ctgt.length >= 3) ? ctgt[2]! : projEvalParam(params, p + "targetZ", tComp, activeShot.targetZ, tRat);
      forward = norm3([tx - camPos[0], ty - camPos[1], tz - camPos[2]], [0, 0, -1]);
      const worldDown: [number, number, number] = Math.abs(forward[1]) > 0.999 ? [0, 0, -1] : [0, 1, 0];
      const right0 = norm3(cross3(forward, worldDown), [1, 0, 0]);
      const down0 = norm3(cross3(right0, forward), [0, 1, 0]);
      const rRad = (rollDeg * Math.PI) / 180;
      const cr = Math.cos(rRad), sr = Math.sin(rRad);
      right = [right0[0] * cr + down0[0] * sr, right0[1] * cr + down0[1] * sr, right0[2] * cr + down0[2] * sr];
      down = [-right0[0] * sr + down0[0] * cr, -right0[1] * sr + down0[1] * cr, -right0[2] * sr + down0[2] * cr];
    } else {
      const degX = projEvalParam(params, p + "rotationX", tComp, activeShot.rotationX, tRat);
      const degY = projEvalParam(params, p + "rotationY", tComp, activeShot.rotationY, tRat);
      const degZ = projEvalParam(params, p + "rotationZ", tComp, activeShot.rotationZ, tRat) + rollDeg;
      const rx = (degX * Math.PI) / 180, ry = (degY * Math.PI) / 180, rz = ((degZ % 360) * Math.PI) / 180;
      const ccx = Math.cos(rx), ssx = Math.sin(rx), ccy = Math.cos(ry), ssy = Math.sin(ry), ccz = Math.cos(rz), ssz = Math.sin(rz);
      let camM = [
        ccz * ccy, ssz * ccy, -ssy, 0,
        ccz * ssy * ssx - ssz * ccx, ssz * ssy * ssx + ccz * ccx, ccy * ssx, 0,
        ccz * ssy * ccx + ssz * ssx, ssz * ssy * ccx - ccz * ssx, ccy * ccx, 0,
        cx, cy, cz, 1,
      ];
      if (parentM) camM = projMatMul(parentM, camM);
      camPos = [camM[12]!, camM[13]!, camM[14]!];
      right = norm3([camM[0]!, camM[1]!, camM[2]!], [1, 0, 0]);
      down = norm3([camM[4]!, camM[5]!, camM[6]!], [0, 1, 0]);
      forward = norm3([-camM[8]!, -camM[9]!, -camM[10]!], [0, 0, -1]);
    }
  }

  let world = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  if (proj.target.kind === "rig") {
    const rm = evalRig(proj.target.rig);
    if (rm) world = rm;
  } else {
    const s = proj.target.spec as ProjSurfaceSpec;
    const p = s.prefix;
    const pos = s.hasPosition ? projEvalParam<readonly number[]>(params, p + "position", tComp, [s.x, s.y, s.z], tRat) : null;
    const x = pos ? pos[0]! : projEvalParam(params, p + "x", tComp, s.x, tRat);
    const y = pos ? pos[1]! : projEvalParam(params, p + "y", tComp, s.y, tRat);
    const z = (pos && pos.length >= 3) ? pos[2]! : projEvalParam(params, p + "z", tComp, s.z, tRat);
    const sz = s.hasSize ? projEvalParam<readonly number[]>(params, p + "size", tComp, [s.width, s.height], tRat) : null;
    const w = Math.max(1e-3, sz ? sz[0]! : projEvalParam(params, p + "width", tComp, s.width, tRat));
    const h = Math.max(1e-3, sz ? sz[1]! : projEvalParam(params, p + "height", tComp, s.height, tRat));
    const anc = s.hasAnchor ? projEvalParam<readonly number[]>(params, p + "anchor", tComp, [s.anchorX, s.anchorY], tRat) : null;
    const ax = anc ? anc[0]! : projEvalParam(params, p + "anchorX", tComp, s.anchorX, tRat);
    const ay = anc ? anc[1]! : projEvalParam(params, p + "anchorY", tComp, s.anchorY, tRat);
    const sc = s.hasScale ? projEvalParam<readonly number[]>(params, p + "scale", tComp, [s.scaleX, s.scaleY], tRat) : null;
    const sx = Math.max(0, sc ? sc[0]! : projEvalParam(params, p + "scaleX", tComp, s.scaleX, tRat));
    const sy = Math.max(0, sc ? sc[1]! : projEvalParam(params, p + "scaleY", tComp, s.scaleY, tRat));
    const degX = projEvalParam(params, p + "rotationX", tComp, s.rotationX, tRat);
    const degY = projEvalParam(params, p + "rotationY", tComp, s.rotationY, tRat);
    let degZ = projEvalParam(params, p + "rotationZ", tComp, s.rotationZ, tRat);
    if (s.autoOrient) {
      const tan = projEvalTangent(params, p + "position", tComp, tRat);
      if (tan && (tan[0]! !== 0 || tan[1]! !== 0)) degZ += (Math.atan2(tan[1]!, tan[0]!) * 180) / Math.PI;
    }
    const rx = (degX * Math.PI) / 180, ry = (degY * Math.PI) / 180, rz = ((degZ % 360) * Math.PI) / 180;
    const cx = Math.cos(rx), sxr = Math.sin(rx), cy = Math.cos(ry), syr = Math.sin(ry), cz = Math.cos(rz), szr = Math.sin(rz);
    const px = w * ax, py = h * ay;
    const tx = x + px, ty = y + py;
    const scx = (s.mirrored ? -1 : 1) * sx;
    const a00 = (cz * cy) * scx, a10 = (szr * cy) * scx, a20 = (-syr) * scx;
    const a01 = (cz * syr * sxr - szr * cx) * sy, a11 = (szr * syr * sxr + cz * cx) * sy, a21 = (cy * sxr) * sy;
    const a02 = cz * syr * cx + szr * sxr, a12 = szr * syr * cx - cz * sxr, a22 = cy * cx;
    world = [
      a00, a10, a20, 0,
      a01, a11, a21, 0,
      a02, a12, a22, 0,
      tx - a00 * px - a01 * py, ty - a10 * px - a11 * py, z - a20 * px - a21 * py, 1,
    ];
    if (s.parentRig) {
      const pm = evalRig(s.parentRig);
      if (pm) world = projMatMul(pm, world);
    }
  }

  const wp = xformPt(world, proj.point);
  const focal = 1 / Math.tan((fov * Math.PI) / 360);
  const fx = focal / (proj.canvasW / proj.canvasH);
  const vx = wp[0] - camPos[0], vy = wp[1] - camPos[1], vz = wp[2] - camPos[2];
  const cw = vx * forward[0] + vy * forward[1] + vz * forward[2];
  if (!(cw > Math.max(1e-3, near))) {
    return { point: [-1e5, -1e5], visible: false };
  }
  const ndcX = (fx * (vx * right[0] + vy * right[1] + vz * right[2])) / cw;
  const ndcY = (-focal * (vx * down[0] + vy * down[1] + vz * down[2])) / cw;
  let sx = (ndcX * 0.5 + 0.5) * proj.canvasW;
  let sy = (0.5 - ndcY * 0.5) * proj.canvasH;
  if (proj.outerStacks && proj.outerStacks.length > 0) {
    let om = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const outerSpecs = proj.outerStacks as readonly ProjXformSpec[];
    for (let i = 0; i < outerSpecs.length; i++) {
      const spec = outerSpecs[i]!;
      let sm = projEvalXform(spec, params, tComp, tRat);
      if (spec.parent) {
        const pm = evalRig(spec.parent);
        if (pm) sm = projMatMul(pm, sm);
      }
      om = projMatMul(sm, om);
    }
    const ow = om[3]! * sx + om[7]! * sy + om[15]!;
    const safeOw = Math.abs(ow) > 1e-6 ? ow : 1;
    const nextSx = (om[0]! * sx + om[4]! * sy + om[12]!) / safeOw;
    const nextSy = (om[1]! * sx + om[5]! * sy + om[13]!) / safeOw;
    sx = nextSx;
    sy = nextSy;
  }
  return { point: [sx, sy], visible: true };
}

function applyAnimatedTrackModifiers(track: PictureAnimatedTrack, raw: PictureAnimatedValue): PictureAnimatedValue {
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

function evalCompiledAnimatedTrackRaw(track: PictureAnimatedTrack, tRat: Rational): PictureAnimatedValue {
  if (track.project3d) {
    return evalPointProjection3d(track.project3d, rationalToNumber(tRat), tRat).point;
  }
  const rawType = track.sourceType ?? track.type;
  if (rawType === "vec2" || rawType === "vec3") {
    return evalCompiledSpatialWithTangent(track, tRat).value;
  }
  const kfs = track.keyframes;
  const first = kfs[0]!;
  const rats = animKfRats(track);
  const firstR = rats[0]!;
  if (kfs.length === 1 || compareRational(tRat, firstR) <= 0) return first.v;
  const lastIdx = kfs.length - 1;
  const last = kfs[lastIdx]!;
  const lastR = rats[lastIdx]!;
  if (compareRational(tRat, lastR) < 0 || !track.loop) return animEvalKeyframes(rawType, kfs, rats, tRat);
  const spanR = subtractRational(lastR, firstR);
  if (spanR.numerator <= 0n) return last.v;
  const elapsedR = subtractRational(tRat, firstR);
  if (track.loop === "cycle") {
    const cycle = floorDivideRational(elapsedR, spanR);
    const remR = subtractRational(elapsedR, multiplyRational(spanR, rational(cycle)));
    return animEvalKeyframes(rawType, kfs, rats, addRational(firstR, remR));
  }
  if (track.loop === "pingpong") {
    const cycle = floorDivideRational(elapsedR, spanR);
    const remR = subtractRational(elapsedR, multiplyRational(spanR, rational(cycle)));
    return animEvalKeyframes(rawType, kfs, rats, (cycle & 1n) === 1n ? subtractRational(lastR, remR) : addRational(firstR, remR));
  }
  if (track.loop === "offset") {
    const cycle = floorDivideRational(elapsedR, spanR);
    const remR = subtractRational(elapsedR, multiplyRational(spanR, rational(cycle)));
    const base = animEvalKeyframes(rawType, kfs, rats, addRational(firstR, remR));
    return animAddDelta(rawType, base, first.v, last.v, Number(cycle));
  }
  for (let i = kfs.length - 2; i >= 0; i--) {
    const left = kfs[i]!;
    const segSpanR = subtractRational(lastR, rats[i]!);
    if (segSpanR.numerator > 0n) {
      const slope = animEndSlope(left.e);
      if (slope === 0) return last.v;
      const factor = rationalToNumber(divideRational(subtractRational(tRat, lastR), segSpanR));
      return animAddDelta(rawType, last.v, left.v, last.v, slope * factor);
    }
  }
  return last.v;
}

export function evalCompiledAnimatedTrack(track: PictureAnimatedTrack, t: number, tRat?: Rational): PictureAnimatedValue {
  return applyAnimatedTrackModifiers(track, evalCompiledAnimatedTrackRaw(track, tRat ?? decimalToRational(t)));
}

export function evalCompiledAnimatedTangent(track: PictureAnimatedTrack, t: number, tRat?: Rational): readonly number[] | null {
  if (track.type !== "vec2" && track.type !== "vec3") return null;
  const effRat = tRat ?? decimalToRational(t);
  if (track.project3d) {
    const dtR = rational(1n, 120n);
    const p0 = evalCompiledAnimatedTrack(track, t - 1 / 120, subtractRational(effRat, dtR)) as readonly [number, number];
    const p1 = evalCompiledAnimatedTrack(track, t + 1 / 120, addRational(effRat, dtR)) as readonly [number, number];
    return [p1[0] - p0[0], p1[1] - p0[1]];
  }
  const tan = evalCompiledSpatialWithTangent(track, effRat).tangent;
  if (!tan) return null;
  if (track.scale === undefined) return tan;
  const scale = track.scale;
  return tan.map((elem, i) => elem * (Array.isArray(scale) ? (scale[i] ?? 1) : scale));
}

export type AnimatedParamHost = {
  readonly animatedParams?: Readonly<Record<string, PictureAnimatedTrack>> | undefined;
  readonly controls?: Readonly<Record<string, number>> | undefined;
  readonly uniformBindings?: Readonly<Record<string, PictureUniformBinding>> | undefined;
};

export function evalAnimatedParamOn<T = unknown>(
  timeEval: TimeMapEvaluator,
  host: AnimatedParamHost | null | undefined,
  name: string,
  instant: SampleInstant,
  fallback?: T,
): T {
  const track = host?.animatedParams?.[name];
  if (!track) return fallback as T;
  const tRat = timeEval.readControlTimeRat(host.controls, track.control ?? "time", instant);
  return evalCompiledAnimatedTrack(track, rationalToNumber(tRat), tRat) as unknown as T;
}

export function evalAnimatedParamTangentOn(
  timeEval: TimeMapEvaluator,
  host: AnimatedParamHost | null | undefined,
  name: string,
  instant: SampleInstant,
): readonly number[] | null {
  const track = host?.animatedParams?.[name];
  if (!track) return null;
  const tRat = timeEval.readControlTimeRat(host.controls, track.control ?? "time", instant);
  return evalCompiledAnimatedTangent(track, rationalToNumber(tRat), tRat);
}

export function evalAnimatedParamVisibleOn(
  timeEval: TimeMapEvaluator,
  host: AnimatedParamHost | null | undefined,
  name: string,
  instant: SampleInstant,
): boolean {
  const track = host?.animatedParams?.[name];
  if (!track || !track.project3d) return true;
  const tRat = timeEval.readControlTimeRat(host.controls, track.control ?? "time", instant);
  return evalPointProjection3d(track.project3d, rationalToNumber(tRat), tRat).visible;
}

export function evalUniformBindings(
  timeEval: TimeMapEvaluator,
  node: AnimatedParamHost,
  instant: SampleInstant,
): Record<string, PictureUniformValue> | null {
  const bindings = node.uniformBindings;
  if (!bindings) return null;
  const out: Record<string, PictureUniformValue> = {};
  for (const [uName, spec] of Object.entries(bindings)) {
    const paramName = typeof spec === "string" ? spec : spec.param;
    const track = node.animatedParams?.[paramName];
    if (!track) continue;
    const val = evalAnimatedParamOn<PictureAnimatedValue | undefined>(timeEval, node, paramName, instant);
    if (val === undefined) continue;
    const scale = typeof spec === "object" && spec.scale !== undefined ? spec.scale : 1;
    const offset = typeof spec === "object" && spec.offset !== undefined ? spec.offset : 0;
    if (track.type === "number") {
      out[uName] = (val as number) * scale + offset;
    } else if (track.type === "vec2" || track.type === "vec3") {
      out[uName] = (val as readonly number[]).map(v => v * scale + offset);
    } else if (track.type === "color") {
      const rgba = animParseHex(val as string);
      out[uName] = typeof spec === "object" && spec.colorFormat === "rgba" ? rgba : [rgba[0], rgba[1], rgba[2]];
    } else if (track.type === "boolean") {
      out[uName] = val ? 1 : 0;
    }
  }
  return out;
}
