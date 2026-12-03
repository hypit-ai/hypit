import {
  addExactTemporalValues,
  assertExactTemporalValue,
  compareExactTemporalValues,
  exactTemporalZero,
  subtractExactTemporalValues,
  type ExactTemporalValue,
  type TemporalRange,
} from "@hypit/temporal/algebra";

export const nleEasingNames = ["linear", "hold", "ease", "ease-in", "ease-out", "ease-in-out"] as const;
export type NleEasingName = typeof nleEasingNames[number];

export type NleCubicBezierEasing = {
  readonly cubicBezier: readonly [number, number, number, number];
};

export type NleEasing = NleEasingName | NleCubicBezierEasing;

export type NleKeyframe = {
  /** Exact offset from the anchored edge (start: from 0; end: signed offset from item duration, typically <= 0). */
  readonly at: ExactTemporalValue;
  readonly value: number;
  /** Anchor edge. Defaults to "start". */
  readonly edge?: "start" | "end";
  /** Interpolation from this keyframe to the next keyframe. Defaults to "linear". */
  readonly easing?: NleEasing;
};

export type NleAnimatedTrack = {
  readonly keyframes: readonly NleKeyframe[];
};

export type NleAnimatedNumber = number | NleAnimatedTrack;

const easingPresets: Readonly<Record<Exclude<NleEasingName, "linear" | "hold">, readonly [number, number, number, number]>> = {
  ease: [0.25, 0.1, 0.25, 1],
  "ease-in": [0.42, 0, 1, 1],
  "ease-out": [0, 0, 0.58, 1],
  "ease-in-out": [0.42, 0, 0.58, 1],
};

function exactSeconds(value: ExactTemporalValue): number {
  return Number(BigInt(value.ticks)) * value.timeBase.numerator / value.timeBase.denominator;
}

export function isNleAnimatedTrack(value: unknown): value is NleAnimatedTrack {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Array.isArray((value as { keyframes?: unknown }).keyframes);
}

export function assertNleEasing(value: unknown, label: string): asserts value is NleEasing {
  if (typeof value === "string") {
    if (!nleEasingNames.some(name => name === value)) {
      throw new Error(`${label} must be a supported easing name.`);
    }
    return;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an easing name or cubicBezier object.`);
  }
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "cubicBezier") {
    throw new Error(`${label} must contain only cubicBezier.`);
  }
  const bezier = (value as { cubicBezier: unknown }).cubicBezier;
  if (!Array.isArray(bezier) || bezier.length !== 4
    || !bezier.every(entry => typeof entry === "number" && Number.isFinite(entry))) {
    throw new Error(`${label}.cubicBezier requires four finite numbers.`);
  }
  const [x1, , x2] = bezier as unknown as readonly [number, number, number, number];
  if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1) {
    throw new Error(`${label}.cubicBezier X control points must lie in [0, 1].`);
  }
}

export function parseNleEasing(raw: string, label: string): NleEasing {
  if (nleEasingNames.some(name => name === raw)) return raw as NleEasingName;
  const match = /^cubic-bezier\(\s*([^,\s]+)\s*,\s*([^,\s]+)\s*,\s*([^,\s]+)\s*,\s*([^,\s]+)\s*\)$/u.exec(raw);
  if (match === null) throw new Error(`${label} has invalid easing ${raw}.`);
  const parsed = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])] as const;
  const easing: NleCubicBezierEasing = { cubicBezier: parsed };
  assertNleEasing(easing, label);
  return easing;
}

export function formatNleEasing(easing: NleEasing): string {
  if (typeof easing === "string") return easing;
  const [x1, y1, x2, y2] = easing.cubicBezier;
  return `cubic-bezier(${x1},${y1},${x2},${y2})`;
}

export function assertNleAnimatedTrack(
  value: unknown,
  label: string,
  bounds?: { readonly min?: number; readonly max?: number; readonly exclusiveMin?: number },
): asserts value is NleAnimatedTrack {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "keyframes") {
    throw new Error(`${label} must contain only keyframes.`);
  }
  const keyframes = (value as { keyframes: unknown }).keyframes;
  if (!Array.isArray(keyframes) || keyframes.length === 0) {
    throw new Error(`${label}.keyframes must be a non-empty array.`);
  }
  let lastStart: ExactTemporalValue | undefined;
  let lastEnd: ExactTemporalValue | undefined;
  for (let i = 0; i < keyframes.length; i += 1) {
    const kf = keyframes[i];
    const kfLabel = `${label}.keyframes[${i}]`;
    if (typeof kf !== "object" || kf === null || Array.isArray(kf)) {
      throw new Error(`${kfLabel} must be an object.`);
    }
    for (const key of Object.keys(kf)) {
      if (key !== "at" && key !== "value" && key !== "edge" && key !== "easing") {
        throw new Error(`${kfLabel} contains unknown property ${key}.`);
      }
    }
    const candidate = kf as Record<string, unknown>;
    assertExactTemporalValue(candidate.at as ExactTemporalValue, `${kfLabel}.at`);
    const at = candidate.at as ExactTemporalValue;
    if (typeof candidate.value !== "number" || !Number.isFinite(candidate.value)) {
      throw new Error(`${kfLabel}.value must be a finite number.`);
    }
    if (bounds?.min !== undefined && candidate.value < bounds.min) {
      throw new Error(`${kfLabel}.value must be at least ${bounds.min}.`);
    }
    if (bounds?.exclusiveMin !== undefined && candidate.value <= bounds.exclusiveMin) {
      throw new Error(`${kfLabel}.value must be greater than ${bounds.exclusiveMin}.`);
    }
    if (bounds?.max !== undefined && candidate.value > bounds.max) {
      throw new Error(`${kfLabel}.value must be at most ${bounds.max}.`);
    }
    if (candidate.edge !== undefined && candidate.edge !== "start" && candidate.edge !== "end") {
      throw new Error(`${kfLabel}.edge must be start or end.`);
    }
    if (candidate.easing !== undefined) {
      assertNleEasing(candidate.easing, `${kfLabel}.easing`);
    }
    const edge = candidate.edge === "end" ? "end" : "start";
    if (edge === "start") {
      if (lastStart !== undefined && compareExactTemporalValues(at, lastStart) <= 0) {
        throw new Error(`${kfLabel}.at must strictly increase within start-anchored keyframes.`);
      }
      lastStart = at;
    } else {
      if (lastEnd !== undefined && compareExactTemporalValues(at, lastEnd) <= 0) {
        throw new Error(`${kfLabel}.at must strictly increase within end-anchored keyframes.`);
      }
      lastEnd = at;
    }
  }
}

export function assertNleAnimatedNumber(
  value: unknown,
  label: string,
  bounds?: { readonly min?: number; readonly max?: number; readonly exclusiveMin?: number },
): asserts value is NleAnimatedNumber {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`${label} must be a finite number.`);
    if (bounds?.min !== undefined && value < bounds.min) throw new Error(`${label} must be at least ${bounds.min}.`);
    if (bounds?.exclusiveMin !== undefined && value <= bounds.exclusiveMin) {
      throw new Error(`${label} must be greater than ${bounds.exclusiveMin}.`);
    }
    if (bounds?.max !== undefined && value > bounds.max) throw new Error(`${label} must be at most ${bounds.max}.`);
    return;
  }
  assertNleAnimatedTrack(value, label, bounds);
}

function sampleCubicBezier(p1: number, p2: number, u: number): number {
  const inv = 1 - u;
  return 3 * inv * inv * u * p1 + 3 * inv * u * u * p2 + u * u * u;
}

function sampleCubicBezierDerivative(p1: number, p2: number, u: number): number {
  const inv = 1 - u;
  return 3 * inv * inv * p1 + 6 * inv * u * (p2 - p1) + 3 * u * u * (1 - p2);
}

function solveCubicBezier(x1: number, y1: number, x2: number, y2: number, t: number): number {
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

export function evaluateNleEasing(easing: NleEasing | undefined, t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  if (easing === undefined || easing === "linear") return t;
  if (easing === "hold") return 0;
  const [x1, y1, x2, y2] = typeof easing === "string" ? easingPresets[easing] : easing.cubicBezier;
  return solveCubicBezier(x1, y1, x2, y2, t);
}

export function resolveNleKeyframeTime(keyframe: NleKeyframe, itemDuration: ExactTemporalValue): ExactTemporalValue {
  return keyframe.edge === "end" ? addExactTemporalValues(itemDuration, keyframe.at) : keyframe.at;
}

export type CompiledNleAnimatedKeyframe = {
  readonly t: number;
  readonly v: number;
  readonly e?: NleEasing;
};

/** Pre-resolve exact keyframe times into sorted seconds for zero-allocation per-frame GPU/runtime evaluation. */
export function compileNleAnimatedTrack(
  track: NleAnimatedTrack,
  itemDuration: ExactTemporalValue,
): readonly CompiledNleAnimatedKeyframe[] {
  const durationSec = exactSeconds(itemDuration);
  return track.keyframes.map((kf, order) => ({
    t: kf.edge === "end" ? durationSec + exactSeconds(kf.at) : exactSeconds(kf.at),
    v: kf.value,
    ...(kf.easing === undefined || kf.easing === "linear" ? {} : { e: kf.easing }),
    order,
  })).sort((a, b) => a.t - b.t || a.order - b.order)
    .map(({ t, v, e }) => (e === undefined ? { t, v } : { t, v, e }));
}

/** Compact self-contained JS snippet defining `evalTrack(kfs, t)` for GPU compositor evaluators. */
export const nleAnimatedEvaluatorHelper = `
const _P={ease:[0.25,0.1,0.25,1],"ease-in":[0.42,0,1,1],"ease-out":[0,0,0.58,1],"ease-in-out":[0.42,0,0.58,1]};
const _sb=(p1,p2,u)=>{const i=1-u;return 3*i*i*u*p1+3*i*u*u*p2+u*u*u;};
const _db=(p1,p2,u)=>{const i=1-u;return 3*i*i*p1+6*i*u*(p2-p1)+3*u*u*(1-p2);};
const _cb=(x1,y1,x2,y2,t)=>{if(t<=0)return 0;if(t>=1)return 1;if(x1===y1&&x2===y2)return t;let u=t;for(let i=0;i<6;i++){const e=_sb(x1,x2,u)-t;if(Math.abs(e)<1e-6)return _sb(y1,y2,u);const d=_db(x1,x2,u);if(Math.abs(d)<1e-6)break;u=Math.max(0,Math.min(1,u-e/d));}let lo=0,hi=1;for(let i=0;i<18;i++){const m=(lo+hi)*0.5,x=_sb(x1,x2,m);if(Math.abs(x-t)<1e-6)return _sb(y1,y2,m);if(x<t)lo=m;else hi=m;}return _sb(y1,y2,(lo+hi)*0.5);};
const _ee=(e,t)=>{if(t<=0)return 0;if(t>=1)return 1;if(!e||e==="linear")return t;if(e==="hold")return 0;const p=typeof e==="string"?_P[e]:e.cubicBezier;return _cb(p[0],p[1],p[2],p[3],t);};
const evalTrack=(kfs,t)=>{if(t<=kfs[0].t)return kfs[0].v;const L=kfs[kfs.length-1];if(t>=L.t)return L.v;for(let i=0;i<kfs.length-1;i++){const a=kfs[i],b=kfs[i+1];if(t<b.t){const s=b.t-a.t;return s<=0?b.v:a.v+(b.v-a.v)*_ee(a.e,(t-a.t)/s);}}return L.v;};
const ctrlSec=(ctx,name,frame)=>{const p=ctx.controlPosition(name,frame);return p?Number(p.ticks)*p.timeBase.numerator/p.timeBase.denominator:0;};
`;

export function evaluateNleAnimatedNumber(
  value: NleAnimatedNumber,
  itemTimeSeconds: number,
  itemDurationSeconds: number,
): number {
  if (typeof value === "number") return value;
  const resolved = value.keyframes.map((kf, order) => ({
    time: kf.edge === "end" ? itemDurationSeconds + exactSeconds(kf.at) : exactSeconds(kf.at),
    value: kf.value,
    easing: kf.easing,
    order,
  })).sort((a, b) => a.time - b.time || a.order - b.order);
  const first = resolved[0];
  if (first === undefined) return 0;
  if (itemTimeSeconds <= first.time) return first.value;
  const last = resolved[resolved.length - 1]!;
  if (itemTimeSeconds >= last.time) return last.value;
  for (let i = 0; i < resolved.length - 1; i += 1) {
    const left = resolved[i]!;
    const right = resolved[i + 1]!;
    if (itemTimeSeconds < right.time) {
      const span = right.time - left.time;
      if (span <= 0) return right.value;
      const p = evaluateNleEasing(left.easing, (itemTimeSeconds - left.time) / span);
      return left.value + (right.value - left.value) * p;
    }
  }
  return last.value;
}

/** Trim or split an NleAnimatedTrack across an Item-local range edit, preserving edge anchoring and split continuity. */
export function sliceNleAnimatedTrack(
  track: NleAnimatedTrack,
  oldDuration: ExactTemporalValue,
  range: TemporalRange,
  splitFragment?: "start" | "end",
): NleAnimatedTrack {
  if (splitFragment === undefined) {
    const zero = exactTemporalZero();
    const startShift = range.start;
    const isStartZero = compareExactTemporalValues(startShift, zero) === 0;
    return {
      keyframes: track.keyframes.map((kf) => {
        if (kf.edge === "end" || isStartZero) return structuredClone(kf);
        return {
          ...structuredClone(kf),
          at: subtractExactTemporalValues(kf.at, startShift),
        };
      }),
    };
  }

  const resolved = track.keyframes.map((kf, order) => ({
    kf,
    time: resolveNleKeyframeTime(kf, oldDuration),
    order,
  })).sort((a, b) => compareExactTemporalValues(a.time, b.time) || a.order - b.order);

  const oldDurationSec = exactSeconds(oldDuration);

  if (splitFragment === "start") {
    const splitAt = range.end;
    const before = resolved.filter(entry => compareExactTemporalValues(entry.time, splitAt) < 0);
    const exact = resolved.filter(entry => compareExactTemporalValues(entry.time, splitAt) === 0);
    const after = resolved.filter(entry => compareExactTemporalValues(entry.time, splitAt) > 0);
    const next: NleKeyframe[] = before.map(({ kf, time }) => ({
      at: structuredClone(time),
      value: kf.value,
      ...(kf.easing === undefined ? {} : { easing: structuredClone(kf.easing) }),
    }));
    if (exact.length > 0) {
      const lastExact = exact[exact.length - 1]!;
      next.push({ at: structuredClone(splitAt), value: lastExact.kf.value });
    } else if (after.length > 0 || next.length === 0) {
      const vSplit = evaluateNleAnimatedNumber(track, exactSeconds(splitAt), oldDurationSec);
      next.push({ at: structuredClone(splitAt), value: vSplit });
    }
    return { keyframes: next };
  }

  // splitFragment === "end"
  const splitAt = range.start;
  const zero = exactTemporalZero();
  const before = resolved.filter(entry => compareExactTemporalValues(entry.time, splitAt) < 0);
  const exact = resolved.filter(entry => compareExactTemporalValues(entry.time, splitAt) === 0);
  const after = resolved.filter(entry => compareExactTemporalValues(entry.time, splitAt) > 0);
  const next: NleKeyframe[] = [];

  if (exact.length > 0) {
    const firstExact = exact[exact.length - 1]!;
    if (firstExact.kf.edge === "end") {
      next.push(structuredClone(firstExact.kf));
    } else {
      next.push({
        at: zero,
        value: firstExact.kf.value,
        ...(firstExact.kf.easing === undefined ? {} : { easing: structuredClone(firstExact.kf.easing) }),
      });
    }
  } else if (before.length > 0 || after.length === 0) {
    const vSplit = evaluateNleAnimatedNumber(track, exactSeconds(splitAt), oldDurationSec);
    const activeBefore = before[before.length - 1];
    const easing = activeBefore?.kf.easing === "hold" ? "hold" : undefined;
    next.push({
      at: zero,
      value: vSplit,
      ...(easing === undefined ? {} : { easing }),
    });
  }

  for (const { kf } of after) {
    if (kf.edge === "end") {
      next.push(structuredClone(kf));
    } else {
      next.push({
        at: subtractExactTemporalValues(kf.at, splitAt),
        value: kf.value,
        ...(kf.easing === undefined ? {} : { easing: structuredClone(kf.easing) }),
      });
    }
  }
  return { keyframes: next };
}
