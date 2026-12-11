export const pictureCompositorHelpers = String.raw`
const BLEND_MODES = {
  normal: 0, multiply: 1, screen: 2, overlay: 3, darken: 4,
  lighten: 5, add: 6, difference: 7, 'soft-light': 8, 'hard-light': 9,
  hue: 10, saturation: 11, color: 12, luminosity: 13,
  'source-atop': 14, 'stencil-alpha': 15, 'silhouette-alpha': 16,
  'stencil-luma': 17, 'silhouette-luma': 18,
};

const ANIM_EASING_PRESETS = {
  ease: [0.25, 0.1, 0.25, 1],
  'ease-in': [0.42, 0, 1, 1],
  'ease-out': [0, 0, 0.58, 1],
  'ease-in-out': [0.42, 0, 0.58, 1],
};
function animSampleBezier(p1, p2, u) {
  const inv = 1 - u;
  return 3 * inv * inv * u * p1 + 3 * inv * u * u * p2 + u * u * u;
}
function animSampleBezierDeriv(p1, p2, u) {
  const inv = 1 - u;
  return 3 * inv * inv * p1 + 6 * inv * u * (p2 - p1) + 3 * u * u * (1 - p2);
}
function animSolveBezier(x1, y1, x2, y2, t) {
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
  let lo = 0, hi = 1;
  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) * 0.5;
    const x = animSampleBezier(x1, x2, mid);
    if (Math.abs(x - t) < 1e-6) return animSampleBezier(y1, y2, mid);
    if (x < t) lo = mid; else hi = mid;
  }
  return animSampleBezier(y1, y2, (lo + hi) * 0.5);
}
function animEvalEasing(e, t) {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  if (!e || e === 'linear') return t;
  if (e === 'hold') return 0;
  const p = typeof e === 'string' ? ANIM_EASING_PRESETS[e] : e.cubicBezier;
  return p ? animSolveBezier(p[0], p[1], p[2], p[3], t) : t;
}
function animEndSlope(e) {
  if (!e || e === 'linear') return 1;
  if (e === 'hold') return 0;
  const p = typeof e === 'string' ? ANIM_EASING_PRESETS[e] : e.cubicBezier;
  if (!p) return 1;
  if (1 - p[2] > 1e-4) return (1 - p[3]) / (1 - p[2]);
  return (1 - animSolveBezier(p[0], p[1], p[2], p[3], 1 - 1e-4)) / 1e-4;
}
function animSrgbToLin(c) { return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
function animLinToSrgb(c) { const x = Math.max(0, Math.min(1, c)); return x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(x, 1 / 2.4) - 0.055; }
function animParseHex(hex) {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const a = hex.length === 9 ? parseInt(hex.slice(7, 9), 16) / 255 : 1;
  return [r, g, b, a];
}
function parseColorRgb(val, fallback) {
  if (typeof val === 'string' && val.startsWith('#') && val.length >= 7) {
    const rgba = animParseHex(val);
    return [rgba[0], rgba[1], rgba[2]];
  }
  if (Array.isArray(val) && val.length >= 3) return [val[0], val[1], val[2]];
  return fallback;
}
function animRgbToOklab(r, g, b) {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ];
}
function animOklabToRgb(L, a, b) {
  const l = Math.pow(L + 0.3963377774 * a + 0.2158037573 * b, 3);
  const m = Math.pow(L - 0.1055613458 * a - 0.0638541728 * b, 3);
  const s = Math.pow(L - 0.0894841775 * a - 1.2914855480 * b, 3);
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
}
function animByteHex(v) { return Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0'); }
function animInterpColor(c0, c1, p) {
  const a0 = animParseHex(c0), a1 = animParseHex(c1);
  const o0 = animRgbToOklab(animSrgbToLin(a0[0]), animSrgbToLin(a0[1]), animSrgbToLin(a0[2]));
  const o1 = animRgbToOklab(animSrgbToLin(a1[0]), animSrgbToLin(a1[1]), animSrgbToLin(a1[2]));
  const rgb = animOklabToRgb(o0[0] + (o1[0] - o0[0]) * p, o0[1] + (o1[1] - o0[1]) * p, o0[2] + (o1[2] - o0[2]) * p);
  const incA = c0.length === 9 || c1.length === 9;
  return '#' + animByteHex(animLinToSrgb(rgb[0])) + animByteHex(animLinToSrgb(rgb[1])) + animByteHex(animLinToSrgb(rgb[2])) + (incA ? animByteHex(a0[3] + (a1[3] - a0[3]) * p) : '');
}
function animSubdividePathOnce(pts, closed) {
  const segCount = closed ? pts.length : pts.length - 1;
  if (segCount <= 0) return pts;
  let bestIdx = 0, bestDistSq = -1;
  for (let i = 0; i < segCount; i++) {
    const a = pts[i].p, b = pts[(i + 1) % pts.length].p;
    const dx = b[0] - a[0], dy = b[1] - a[1], d2 = dx * dx + dy * dy;
    if (d2 > bestDistSq) { bestDistSq = d2; bestIdx = i; }
  }
  const i0 = bestIdx, i1 = (bestIdx + 1) % pts.length;
  const a = pts[i0], b = pts[i1];
  const p0 = a.p, p3 = b.p;
  const aOut = a.out || [0, 0], bIn = b.in || [0, 0];
  const c1x = p0[0] + aOut[0], c1y = p0[1] + aOut[1];
  const c2x = p3[0] + bIn[0], c2y = p3[1] + bIn[1];
  const m01x = (p0[0] + c1x) * 0.5, m01y = (p0[1] + c1y) * 0.5;
  const m12x = (c1x + c2x) * 0.5, m12y = (c1y + c2y) * 0.5;
  const m23x = (c2x + p3[0]) * 0.5, m23y = (c2y + p3[1]) * 0.5;
  const m012x = (m01x + m12x) * 0.5, m012y = (m01y + m12y) * 0.5;
  const m123x = (m12x + m23x) * 0.5, m123y = (m12y + m23y) * 0.5;
  const mx = (m012x + m123x) * 0.5, my = (m012y + m123y) * 0.5;
  const out = pts.slice();
  out[i0] = { p: p0, ...(a.in ? { in: a.in } : {}), out: [m01x - p0[0], m01y - p0[1]] };
  out[i1] = { p: p3, in: [m23x - p3[0], m23y - p3[1]], ...(b.out ? { out: b.out } : {}) };
  out.splice(i0 + 1, 0, { p: [mx, my], in: [m012x - mx, m012y - my], out: [m123x - mx, m123y - my] });
  return out;
}
function animInterpPath(a, b, p) {
  if (p <= 0) return a;
  if (p >= 1) return b;
  if (a.closed !== b.closed) return p >= 1 ? b : a;
  let ptsA = a.points.slice(), ptsB = b.points.slice();
  while (ptsA.length < ptsB.length) ptsA = animSubdividePathOnce(ptsA, a.closed);
  while (ptsB.length < ptsA.length) ptsB = animSubdividePathOnce(ptsB, b.closed);
  const points = new Array(ptsA.length);
  for (let i = 0; i < ptsA.length; i++) {
    const pa = ptsA[i], pb = ptsB[i];
    const aIn = pa.in || [0, 0], bIn = pb.in || [0, 0];
    const aOut = pa.out || [0, 0], bOut = pb.out || [0, 0];
    const ix = aIn[0] + (bIn[0] - aIn[0]) * p, iy = aIn[1] + (bIn[1] - aIn[1]) * p;
    const ox = aOut[0] + (bOut[0] - aOut[0]) * p, oy = aOut[1] + (bOut[1] - aOut[1]) * p;
    const pt = { p: [pa.p[0] + (pb.p[0] - pa.p[0]) * p, pa.p[1] + (pb.p[1] - pa.p[1]) * p] };
    if (ix !== 0 || iy !== 0) pt.in = [ix, iy];
    if (ox !== 0 || oy !== 0) pt.out = [ox, oy];
    points[i] = pt;
  }
  return { closed: a.closed, points };
}
function animInterp(type, a, b, p) {
  if (type === 'number') return a + (b - a) * p;
  if (type === 'vec2') return [a[0] + (b[0] - a[0]) * p, a[1] + (b[1] - a[1]) * p];
  if (type === 'vec3') return [a[0] + (b[0] - a[0]) * p, a[1] + (b[1] - a[1]) * p, a[2] + (b[2] - a[2]) * p];
  if (type === 'color') return animInterpColor(a, b, p);
  if (type === 'path') return animInterpPath(a, b, p);
  return p >= 1 ? b : a;
}
function animAddDelta(type, base, from, to, f) {
  if (type === 'number') return base + (to - from) * f;
  if (type === 'vec2') return [base[0] + (to[0] - from[0]) * f, base[1] + (to[1] - from[1]) * f];
  if (type === 'vec3') return [base[0] + (to[0] - from[0]) * f, base[1] + (to[1] - from[1]) * f, base[2] + (to[2] - from[2]) * f];
  return base;
}
function animEvalKeyframes(type, kfs, t) {
  const first = kfs[0];
  if (t <= first.t) return first.v;
  const last = kfs[kfs.length - 1];
  if (t >= last.t) return last.v;
  const discrete = type === 'boolean' || type === 'string';
  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i], b = kfs[i + 1];
    if (t < b.t) {
      const span = b.t - a.t;
      if (span <= 0) return b.v;
      if (discrete || a.e === 'hold') return a.v;
      return animInterp(type, a.v, b.v, animEvalEasing(a.e, (t - a.t) / span));
    }
  }
  return last.v;
}
const ANIM_SPATIAL_STEPS = 64;
const animSpatialPlanCache = new WeakMap();
function animZeroVec(v) { return !v || v.every(n => n === 0); }
function animVecAdd(a, b) { return a.length === 2 ? [a[0] + b[0], a[1] + b[1]] : [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
function animVecSub(a, b) { return a.length === 2 ? [a[0] - b[0], a[1] - b[1]] : [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function animVecLerp(a, b, u) { return a.length === 2 ? [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u] : [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u]; }
function animVecAddScaled(a, b, s) { return a.length === 2 ? [a[0] + b[0] * s, a[1] + b[1] * s] : [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s]; }
function animVecNeg(a) { return a.length === 2 ? [-a[0], -a[1]] : [-a[0], -a[1], -a[2]]; }
function animVecLenSq(a) { return a.length === 2 ? a[0] * a[0] + a[1] * a[1] : a[0] * a[0] + a[1] * a[1] + a[2] * a[2]; }
function animVecUnit(a) {
  if (!a) return null;
  const len = Math.sqrt(animVecLenSq(a));
  if (len <= 1e-9) return null;
  const inv = 1 / len;
  return a.length === 2 ? [a[0] * inv, a[1] * inv] : [a[0] * inv, a[1] * inv, a[2] * inv];
}
function animCubicPt(p0, c1, c2, p3, u) {
  const inv = 1 - u, w0 = inv * inv * inv, w1 = 3 * inv * inv * u, w2 = 3 * inv * u * u, w3 = u * u * u;
  return p0.length === 2
    ? [w0 * p0[0] + w1 * c1[0] + w2 * c2[0] + w3 * p3[0], w0 * p0[1] + w1 * c1[1] + w2 * c2[1] + w3 * p3[1]]
    : [w0 * p0[0] + w1 * c1[0] + w2 * c2[0] + w3 * p3[0], w0 * p0[1] + w1 * c1[1] + w2 * c2[1] + w3 * p3[1], w0 * p0[2] + w1 * c1[2] + w2 * c2[2] + w3 * p3[2]];
}
function animCubicDeriv(p0, c1, c2, p3, u) {
  const inv = 1 - u, w0 = 3 * inv * inv, w1 = 6 * inv * u, w2 = 3 * u * u;
  return p0.length === 2
    ? [w0 * (c1[0] - p0[0]) + w1 * (c2[0] - c1[0]) + w2 * (p3[0] - c2[0]), w0 * (c1[1] - p0[1]) + w1 * (c2[1] - c1[1]) + w2 * (p3[1] - c2[1])]
    : [w0 * (c1[0] - p0[0]) + w1 * (c2[0] - c1[0]) + w2 * (p3[0] - c2[0]), w0 * (c1[1] - p0[1]) + w1 * (c2[1] - c1[1]) + w2 * (p3[1] - c2[1]), w0 * (c1[2] - p0[2]) + w1 * (c2[2] - c1[2]) + w2 * (p3[2] - c2[2])];
}
function animBuildArcLut(p0, c1, c2, p3) {
  const lut = new Float64Array(ANIM_SPATIAL_STEPS + 1);
  let prev = p0, total = 0;
  for (let i = 1; i <= ANIM_SPATIAL_STEPS; i++) {
    const pt = animCubicPt(p0, c1, c2, p3, i / ANIM_SPATIAL_STEPS);
    total += Math.sqrt(animVecLenSq(animVecSub(pt, prev)));
    lut[i] = total;
    prev = pt;
  }
  return lut;
}
function animInvertArcLut(lut, target) {
  const total = lut[ANIM_SPATIAL_STEPS];
  if (total <= 1e-12 || target <= 0) return 0;
  if (target >= total) return 1;
  let lo = 0, hi = ANIM_SPATIAL_STEPS;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (lut[mid] <= target) lo = mid; else hi = mid;
  }
  const d0 = lut[lo], d1 = lut[hi];
  const frac = d1 > d0 ? (target - d0) / (d1 - d0) : 0;
  return (lo + frac) / ANIM_SPATIAL_STEPS;
}
function animSubTangent(sub, u) {
  if (!sub.curved) {
    const d = animVecSub(sub.p3, sub.p0);
    return animVecLenSq(d) > 1e-12 ? d : null;
  }
  const d = animCubicDeriv(sub.p0, sub.c1, sub.c2, sub.p3, u);
  if (animVecLenSq(d) > 1e-10) return d;
  const u0 = Math.max(0, u - 1e-3), u1 = Math.min(1, u + 1e-3);
  if (u1 > u0) {
    const ch = animVecSub(animCubicPt(sub.p0, sub.c1, sub.c2, sub.p3, u1), animCubicPt(sub.p0, sub.c1, sub.c2, sub.p3, u0));
    if (animVecLenSq(ch) > 1e-12) return ch;
  }
  const fb = animVecSub(sub.p3, sub.p0);
  return animVecLenSq(fb) > 1e-12 ? fb : null;
}
function animGetSpatialPlan(track) {
  let plan = animSpatialPlanCache.get(track);
  if (plan) return plan;
  const kfs = track.keyframes;
  const spans = [];
  let startIdx = 0;
  while (startIdx < kfs.length - 1) {
    let endIdx = startIdx + 1;
    while (endIdx < kfs.length - 1 && kfs[endIdx].rv === true) endIdx++;
    const segments = [];
    let cum = 0;
    for (let j = startIdx; j < endIdx; j++) {
      const a = kfs[j], b = kfs[j + 1];
      const p0 = a.v, p3 = b.v;
      const curved = !animZeroVec(a.ot) || !animZeroVec(b.it);
      const c1 = animZeroVec(a.ot) ? p0 : animVecAdd(p0, a.ot);
      const c2 = animZeroVec(b.it) ? p3 : animVecAdd(p3, b.it);
      if (!curved) {
        const len = Math.sqrt(animVecLenSq(animVecSub(p3, p0)));
        segments.push({ p0, c1, c2, p3, curved: false, len, cumStart: cum, cumEnd: cum + len });
        cum += len;
      } else {
        const lut = animBuildArcLut(p0, c1, c2, p3);
        const len = lut[ANIM_SPATIAL_STEPS];
        segments.push({ p0, c1, c2, p3, curved: true, len, cumStart: cum, cumEnd: cum + len, lut });
        cum += len;
      }
    }
    spans.push({ startIdx, endIdx, t0: kfs[startIdx].t, t1: kfs[endIdx].t, e: kfs[startIdx].e, segments, totalLen: cum });
    startIdx = endIdx;
  }
  let firstTangent = null;
  for (const span of spans) {
    for (const sub of span.segments) {
      const tan = animSubTangent(sub, 0);
      if (tan) { firstTangent = tan; break; }
    }
    if (firstTangent) break;
  }
  let lastTangent = null;
  for (let s = spans.length - 1; s >= 0; s--) {
    const segs = spans[s].segments;
    for (let j = segs.length - 1; j >= 0; j--) {
      const tan = animSubTangent(segs[j], 1);
      if (tan) { lastTangent = tan; break; }
    }
    if (lastTangent) break;
  }
  plan = { spans, firstTangent, lastTangent };
  animSpatialPlanCache.set(track, plan);
  return plan;
}
function animEvalSpatialSpan(span, p) {
  const firstSub = span.segments[0];
  const lastSub = span.segments[span.segments.length - 1];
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
    if (target <= sub.cumEnd || sub === lastSub) { chosen = sub; break; }
  }
  const localDist = target - chosen.cumStart;
  const u = chosen.curved
    ? animInvertArcLut(chosen.lut, localDist)
    : (chosen.len > 1e-12 ? Math.max(0, Math.min(1, localDist / chosen.len)) : 0);
  const value = chosen.curved ? animCubicPt(chosen.p0, chosen.c1, chosen.c2, chosen.p3, u) : animVecLerp(chosen.p0, chosen.p3, u);
  return { value, tangent: animSubTangent(chosen, u) };
}
function animEvalSpatialPlanAt(track, plan, t) {
  const kfs = track.keyframes;
  const first = kfs[0];
  if (t <= first.t || plan.spans.length === 0) return { value: first.v, tangent: plan.firstTangent };
  const last = kfs[kfs.length - 1];
  if (t >= last.t) return { value: last.v, tangent: plan.lastTangent };
  for (const span of plan.spans) {
    if (t < span.t1) {
      const dt = span.t1 - span.t0;
      if (dt <= 0) return { value: kfs[span.endIdx].v, tangent: animSubTangent(span.segments[span.segments.length - 1], 1) };
      if (span.e === 'hold') return { value: kfs[span.startIdx].v, tangent: animSubTangent(span.segments[0], 0) ?? plan.firstTangent };
      const p = animEvalEasing(span.e, (t - span.t0) / dt);
      const res = animEvalSpatialSpan(span, p);
      return { value: res.value, tangent: res.tangent ?? plan.firstTangent };
    }
  }
  return { value: last.v, tangent: plan.lastTangent };
}
function evalCompiledSpatialWithTangent(track, t) {
  const kfs = track.keyframes;
  const first = kfs[0];
  const plan = animGetSpatialPlan(track);
  if (kfs.length === 1 || t <= first.t) return { value: first.v, tangent: plan.firstTangent };
  const last = kfs[kfs.length - 1];
  if (t < last.t || !track.loop) return animEvalSpatialPlanAt(track, plan, t);
  const totalSpan = last.t - first.t;
  if (totalSpan <= 0) return { value: last.v, tangent: plan.lastTangent };
  const elapsed = t - first.t;
  if (track.loop === 'cycle') {
    const local = ((elapsed % totalSpan) + totalSpan) % totalSpan;
    return animEvalSpatialPlanAt(track, plan, first.t + local);
  }
  if (track.loop === 'pingpong') {
    const cycle = Math.floor(elapsed / totalSpan);
    const rem = elapsed - cycle * totalSpan;
    const rev = cycle % 2 === 1;
    const res = animEvalSpatialPlanAt(track, plan, rev ? (last.t - rem) : (first.t + rem));
    return { value: res.value, tangent: rev && res.tangent ? animVecNeg(res.tangent) : res.tangent };
  }
  if (track.loop === 'offset') {
    const cycle = Math.floor(elapsed / totalSpan);
    const rem = elapsed - cycle * totalSpan;
    const res = animEvalSpatialPlanAt(track, plan, first.t + rem);
    return { value: animAddDelta(track.type, res.value, first.v, last.v, cycle), tangent: res.tangent };
  }
  for (let s = plan.spans.length - 1; s >= 0; s--) {
    const span = plan.spans[s];
    const dt = span.t1 - span.t0;
    if (dt > 0) {
      const slope = animEndSlope(span.e);
      const lastSub = span.segments[span.segments.length - 1];
      const dir = animVecUnit(animSubTangent(lastSub, 1));
      if (slope === 0 || !dir || span.totalLen <= 1e-9) return { value: last.v, tangent: dir };
      const speed = slope * (span.totalLen / dt);
      return { value: animVecAddScaled(last.v, dir, speed * (t - last.t)), tangent: dir };
    }
  }
  return { value: last.v, tangent: plan.lastTangent };
}
function evalCompiledAnimatedTrack(track, t) {
  if (track.type === 'vec2' || track.type === 'vec3') {
    return evalCompiledSpatialWithTangent(track, t).value;
  }
  const kfs = track.keyframes;
  const first = kfs[0];
  if (kfs.length === 1 || t <= first.t) return first.v;
  const last = kfs[kfs.length - 1];
  if (t < last.t || !track.loop) return animEvalKeyframes(track.type, kfs, t);
  const span = last.t - first.t;
  if (span <= 0) return last.v;
  const elapsed = t - first.t;
  if (track.loop === 'cycle') {
    const local = ((elapsed % span) + span) % span;
    return animEvalKeyframes(track.type, kfs, first.t + local);
  }
  if (track.loop === 'pingpong') {
    const cycle = Math.floor(elapsed / span);
    const rem = elapsed - cycle * span;
    return animEvalKeyframes(track.type, kfs, (cycle % 2 === 1) ? (last.t - rem) : (first.t + rem));
  }
  if (track.loop === 'offset') {
    const cycle = Math.floor(elapsed / span);
    const rem = elapsed - cycle * span;
    const base = animEvalKeyframes(track.type, kfs, first.t + rem);
    return animAddDelta(track.type, base, first.v, last.v, cycle);
  }
  for (let i = kfs.length - 2; i >= 0; i--) {
    const left = kfs[i];
    const segSpan = last.t - left.t;
    if (segSpan > 0) {
      const slope = animEndSlope(left.e);
      if (slope === 0) return last.v;
      return animAddDelta(track.type, last.v, left.v, last.v, slope * ((t - last.t) / segSpan));
    }
  }
  return last.v;
}
function evalCompiledAnimatedTangent(track, t) {
  if (track.type !== 'vec2' && track.type !== 'vec3') return null;
  return evalCompiledSpatialWithTangent(track, t).tangent;
}
function readControlTimeSec(controls, name, frame) {
  const indexInPlans = controls?.[name];
  const values = indexInPlans === undefined ? undefined : controlPlans[indexInPlans];
  if (values === undefined) {
    return frame * state.frameRate.denominator / state.frameRate.numerator;
  }
  if (sampleIndices === null) {
    const clamped = Math.max(0, Math.min(values.length - 1, frame));
    const f0 = Math.floor(clamped);
    const f1 = Math.min(values.length - 1, Math.ceil(clamped));
    const v0 = values[f0], v1 = values[f1];
    if (f0 === f1 || !v0 || !v1) return v0 ? seconds(v0) : 0;
    const frac = clamped - f0;
    const s0 = seconds(v0), s1 = seconds(v1);
    return s0 + (s1 - s0) * frac;
  }
  const f0 = Math.floor(frame), f1 = Math.ceil(frame);
  const i0 = sampleIndices.get(f0);
  if (i0 === undefined) return 0;
  const v0 = values[i0];
  if (f0 === f1 || !v0) return v0 ? seconds(v0) : 0;
  const i1 = sampleIndices.get(f1);
  const v1 = i1 === undefined ? undefined : values[i1];
  if (!v1) return seconds(v0);
  const s0 = seconds(v0), s1 = seconds(v1);
  return s0 + (s1 - s0) * (frame - f0);
}
function evalAnimatedParamOn(host, name, frame, fallback) {
  const track = host?.animatedParams?.[name];
  if (!track) return fallback;
  const resolvedFrame = typeof frame === 'number' ? frame : (host.__currentFrame ?? 0);
  const t = readControlTimeSec(host.controls, track.control ?? 'time', resolvedFrame);
  return evalCompiledAnimatedTrack(track, t);
}
function evalAnimatedParamTangentOn(host, name, frame) {
  const track = host?.animatedParams?.[name];
  if (!track) return null;
  const resolvedFrame = typeof frame === 'number' ? frame : (host.__currentFrame ?? 0);
  const t = readControlTimeSec(host.controls, track.control ?? 'time', resolvedFrame);
  return evalCompiledAnimatedTangent(track, t);
}
function evalUniformBindings(node, frame) {
  const bindings = node.uniformBindings;
  if (!bindings) return null;
  const out = {};
  for (const [uName, spec] of Object.entries(bindings)) {
    const paramName = typeof spec === 'string' ? spec : spec.param;
    const track = node.animatedParams?.[paramName];
    if (!track) continue;
    const val = evalAnimatedParamOn(node, paramName, frame);
    if (val === undefined) continue;
    const scale = typeof spec === 'object' && spec.scale !== undefined ? spec.scale : 1;
    const offset = typeof spec === 'object' && spec.offset !== undefined ? spec.offset : 0;
    if (track.type === 'number') {
      out[uName] = val * scale + offset;
    } else if (track.type === 'vec2' || track.type === 'vec3') {
      out[uName] = val.map(v => v * scale + offset);
    } else if (track.type === 'color') {
      const rgba = animParseHex(val);
      out[uName] = (typeof spec === 'object' && spec.colorFormat === 'rgba') ? rgba : [rgba[0], rgba[1], rgba[2]];
    } else if (track.type === 'boolean') {
      out[uName] = val ? 1 : 0;
    }
  }
  return out;
}

function parseCssColor(value) {
  if (!value || value === 'transparent') return [0, 0, 0, 0];
  const s = value.trim().toLowerCase();
  if (s === 'black') return [0, 0, 0, 1];
  if (s === 'white') return [1, 1, 1, 1];
  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16) / 255;
      const g = parseInt(hex[1] + hex[1], 16) / 255;
      const b = parseInt(hex[2] + hex[2], 16) / 255;
      const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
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
    const r = Number(rgba[1]) / 255, g = Number(rgba[2]) / 255, b = Number(rgba[3]) / 255;
    const a = rgba[4] !== undefined ? Number(rgba[4]) : 1;
    return [r * a, g * a, b * a, a];
  }
  return [0, 0, 0, 1];
}

const mat4Identity = () => [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];
function mat4Multiply(a, b) {
  const out = new Array(16);
  for (let col = 0; col < 4; col++) {
    const c = col * 4;
    const b0 = b[c], b1 = b[c + 1], b2 = b[c + 2], b3 = b[c + 3];
    out[c]     = a[0]*b0 + a[4]*b1 + a[8]*b2  + a[12]*b3;
    out[c + 1] = a[1]*b0 + a[5]*b1 + a[9]*b2  + a[13]*b3;
    out[c + 2] = a[2]*b0 + a[6]*b1 + a[10]*b2 + a[14]*b3;
    out[c + 3] = a[3]*b0 + a[7]*b1 + a[11]*b2 + a[15]*b3;
  }
  return out;
}
const mat4TranslateScale = (tx, ty, sx, sy) => [sx,0,0,0, 0,sy,0,0, 0,0,1,0, tx,ty,0,1];
function mat4Ortho(rx, ry, rw, rh) {
  // WebGPU clip space: top-left (-1, +1) -> texture row 0, bottom-right (+1, -1) -> texture row H-1.
  const sx = 2 / rw;
  const sy = -2 / rh;
  const tx = -1 - (2 * rx) / rw;
  const ty = 1 + (2 * ry) / rh;
  return [sx,0,0,0, 0,sy,0,0, 0,0,0,0, tx,ty,0,1];
}
function isAxisAligned2d(m) {
  return Math.abs(m[1]) < 1e-6 && Math.abs(m[2]) < 1e-6 && Math.abs(m[3]) < 1e-6
    && Math.abs(m[4]) < 1e-6 && Math.abs(m[6]) < 1e-6 && Math.abs(m[7]) < 1e-6
    && Math.abs(m[15] - 1) < 1e-6 && m[0] > 0 && m[5] > 0;
}
function isUniformAxisAligned2d(m) {
  return isAxisAligned2d(m) && Math.abs(m[0] - m[5]) <= Math.max(1e-4, Math.abs(m[0]) * 1e-4);
}
function rectContains(outer, inner) {
  return inner.x >= outer.x - 1e-4 && inner.y >= outer.y - 1e-4
    && inner.x + inner.width <= outer.x + outer.width + 1e-4
    && inner.y + inner.height <= outer.y + outer.height + 1e-4;
}
function mapAxisAlignedRect(rect, m) {
  return { x: rect.x * m[0] + m[12], y: rect.y * m[5] + m[13], width: rect.width * m[0], height: rect.height * m[5] };
}
function unmapAxisAlignedRect(rect, m) {
  return { x: (rect.x - m[12]) / m[0], y: (rect.y - m[13]) / m[5], width: rect.width / m[0], height: rect.height / m[5] };
}
const rectEmpty = () => ({ x: 0, y: 0, width: 0, height: 0 });
function rectUnion(rects) {
  const valid = rects.filter(r => r && r.width > 0 && r.height > 0);
  if (!valid.length) return rectEmpty();
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const r of valid) {
    if (r.x < minX) minX = r.x;
    if (r.y < minY) minY = r.y;
    if (r.x + r.width > maxX) maxX = r.x + r.width;
    if (r.y + r.height > maxY) maxY = r.y + r.height;
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}
function rectIntersect(a, b) {
  if (!a || !b || a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return rectEmpty();
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.width, b.x + b.width) - x;
  const h = Math.min(a.y + a.height, b.y + b.height) - y;
  return w > 0 && h > 0 ? { x, y, width: w, height: h } : rectEmpty();
}
function rectExpand(rect, outset) {
  if (!outset || rect.width <= 0 || rect.height <= 0) return rect;
  return {
    x: rect.x - (outset.left || 0),
    y: rect.y - (outset.top || 0),
    width: rect.width + (outset.left || 0) + (outset.right || 0),
    height: rect.height + (outset.top || 0) + (outset.bottom || 0),
  };
}
function rectApproxEqual(a, b) {
  return Math.abs(a.x - b.x) < 1e-3 && Math.abs(a.y - b.y) < 1e-3
    && Math.abs(a.width - b.width) < 1e-3 && Math.abs(a.height - b.height) < 1e-3;
}
`;
