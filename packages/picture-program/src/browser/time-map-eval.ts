import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import type { PictureTimeMap } from "../time-map.js";

/** Exact BigInt rational arithmetic and browser-side PictureTimeMap evaluation. */

export type BigRat = readonly [bigint, bigint];

export function ratGcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

export function ratNorm(n: bigint, d: bigint): BigRat {
  let num = n;
  let den = d;
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  if (num === 0n) return [0n, 1n];
  const g = ratGcd(num, den);
  return [num / g, den / g];
}

export function ratAdd(a: BigRat, b: BigRat): BigRat {
  return ratNorm(a[0] * b[1] + b[0] * a[1], a[1] * b[1]);
}

export function ratSub(a: BigRat, b: BigRat): BigRat {
  return ratNorm(a[0] * b[1] - b[0] * a[1], a[1] * b[1]);
}

export function ratMul(a: BigRat, b: BigRat): BigRat {
  return ratNorm(a[0] * b[0], a[1] * b[1]);
}

export function ratDiv(a: BigRat, b: BigRat): BigRat {
  return ratNorm(a[0] * b[1], a[1] * b[0]);
}

export function ratCmp(a: BigRat, b: BigRat): -1 | 0 | 1 {
  const l = a[0] * b[1];
  const r = b[0] * a[1];
  return l < r ? -1 : l > r ? 1 : 0;
}

export function ratMod(val: BigRat, len: BigRat): BigRat {
  const sn = val[0] * len[1];
  const sd = val[1] * len[0];
  let q = sn / sd;
  if (sn < 0n && sn % sd !== 0n) q -= 1n;
  return ratSub(val, ratMul(len, [q, 1n]));
}

export function exactToRat(v: ExactTemporalValue): BigRat {
  return ratNorm(BigInt(v.ticks) * BigInt(v.timeBase.numerator), BigInt(v.timeBase.denominator));
}

export function decimalToRat(x: number): BigRat {
  if (Number.isInteger(x)) return [BigInt(x), 1n];
  const neg = x < 0;
  const s = String(neg ? -x : x);
  const parts = s.split("e");
  const df = parts[0]!.split(".");
  const exp = (parts.length > 1 ? Number(parts[1]) : 0) - (df[1] ? df[1].length : 0);
  const digits = BigInt(df[0]! + (df[1] || ""));
  const num = (neg ? -digits : digits) * (exp >= 0 ? 10n ** BigInt(exp) : 1n);
  const den = exp < 0 ? 10n ** BigInt(-exp) : 1n;
  return ratNorm(num, den);
}

export function ratToSec(r: BigRat): number {
  if (r[0] === 0n) return 0;
  const q = r[0] / r[1];
  const rem = r[0] % r[1];
  return Number(q) + Number((rem * 1000000000000n) / r[1]) / 1e12;
}

const RAT_MAX_DEN = BigInt(Number.MAX_SAFE_INTEGER);
const RAT_GRID = 1000000000000n;

export function ratToExact(r: BigRat): ExactTemporalValue {
  let n = r[0];
  let d = r[1];
  if (d > RAT_MAX_DEN) {
    const neg = n < 0n;
    const mag = neg ? -n : n;
    const ticks = (2n * mag * RAT_GRID + d) / (2n * d);
    const proj = ratNorm(neg ? -ticks : ticks, RAT_GRID);
    n = proj[0];
    d = proj[1];
  }
  return Object.freeze({ ticks: n.toString(), timeBase: Object.freeze({ numerator: 1, denominator: Number(d) }) });
}

type CompiledAffinePiece = {
  readonly affine: true;
  readonly tStart: BigRat;
  readonly tEnd: BigRat;
  readonly sStart: BigRat;
  readonly rate: BigRat;
  readonly dir: -1 | 0 | 1;
  readonly holdSide: "before" | "after";
  readonly wrap: readonly [BigRat, BigRat] | null;
  readonly wrapLen: BigRat | null;
};

type CompiledCubicPiece = {
  readonly affine: false;
  readonly tStart: BigRat;
  readonly tEnd: BigRat;
  readonly tLen: BigRat;
  readonly sStart: BigRat;
  readonly c1: BigRat;
  readonly c2: BigRat;
  readonly sEnd: BigRat;
  readonly dir: -1 | 0 | 1;
};

type CompiledPiece = CompiledAffinePiece | CompiledCubicPiece;

type CompiledStage = {
  readonly shift: BigRat | null;
  readonly posterize: BigRat | null;
  readonly pieces: readonly CompiledPiece[];
};

type CompiledTimeMap =
  | { readonly constant: BigRat; readonly constantExact: ExactTemporalValue }
  | { readonly constant?: undefined; readonly stages: readonly CompiledStage[] };

const compiledTimeMapCache = new WeakMap<PictureTimeMap, CompiledTimeMap>();

function ratPosterize(val: BigRat, rateRat: BigRat, side: "before" | "after", minRat: BigRat, maxRat: BigRat): BigRat {
  const s = ratMul(val, rateRat);
  let q = s[0] / s[1];
  const rem = s[0] % s[1];
  if (rem < 0n) q -= 1n;
  else if (rem === 0n && side === "before") q -= 1n;
  let out = ratDiv([q, 1n], rateRat);
  if (ratCmp(out, minRat) < 0) out = minRat;
  if (ratCmp(out, maxRat) > 0) out = maxRat;
  return out;
}

function getCompiledTimeMap(map: PictureTimeMap): CompiledTimeMap {
  let compiled = compiledTimeMapCache.get(map);
  if (compiled) return compiled;
  if ("constant" in map) {
    compiled = {
      constant: exactToRat(map.constant),
      constantExact: Object.freeze({ ticks: map.constant.ticks, timeBase: Object.freeze({ ...map.constant.timeBase }) }),
    };
  } else {
    compiled = {
      stages: map.stages.map(stage => ({
        shift: stage.shift !== undefined ? exactToRat(stage.shift) : null,
        posterize: stage.posterize !== undefined
          ? ratNorm(BigInt(stage.posterize.numerator), BigInt(stage.posterize.denominator))
          : null,
        pieces: stage.pieces.map((p): CompiledPiece => {
          const tStart = exactToRat(p.target.start);
          const tEnd = exactToRat(p.target.end);
          const sStart = exactToRat(p.sourceAtStart);
          if ("rate" in p) {
            const rate = ratNorm(BigInt(p.rate.numerator), BigInt(p.rate.denominator));
            const wrap: readonly [BigRat, BigRat] | null = p.wrap ? [exactToRat(p.wrap.start), exactToRat(p.wrap.end)] : null;
            return {
              affine: true,
              tStart,
              tEnd,
              sStart,
              rate,
              dir: p.rate.numerator > 0 ? 1 : p.rate.numerator < 0 ? -1 : 0,
              holdSide: p.holdSide || "after",
              wrap,
              wrapLen: wrap ? ratSub(wrap[1], wrap[0]) : null,
            };
          }
          const c1 = exactToRat(p.sourceControl1);
          const c2 = exactToRat(p.sourceControl2);
          const sEnd = exactToRat(p.sourceAtEnd);
          return {
            affine: false,
            tStart,
            tEnd,
            tLen: ratSub(tEnd, tStart),
            sStart,
            c1,
            c2,
            sEnd,
            dir: ratCmp(sEnd, sStart),
          };
        }),
      })),
    };
  }
  compiledTimeMapCache.set(map, compiled);
  return compiled;
}

export type TimeMapEvalResult = {
  readonly pos: BigRat;
  readonly side: "before" | "after";
  readonly exact?: ExactTemporalValue;
};

export function evalCompiledTimeMap(
  map: PictureTimeMap,
  targetRat: BigRat,
  side: "before" | "after" = "after",
): TimeMapEvalResult | null {
  const c = getCompiledTimeMap(map);
  if (c.constant !== undefined) return { pos: c.constant, side: "after", exact: c.constantExact };
  let cur = targetRat;
  let curSide: "before" | "after" = side;
  for (let si = 0; si < c.stages.length; si++) {
    const stage = c.stages[si]!;
    if (stage.shift !== null) cur = ratAdd(cur, stage.shift);
    const pieces = stage.pieces;
    let piece: CompiledPiece | null = null;
    for (let pi = 0; pi < pieces.length; pi++) {
      const cand = pieces[pi]!;
      if (ratCmp(cur, cand.tStart) > 0 && ratCmp(cur, cand.tEnd) < 0) {
        piece = cand;
        break;
      }
    }
    if (piece === null) {
      if (curSide === "before") {
        for (let pi = pieces.length - 1; pi >= 0; pi--) {
          if (ratCmp(cur, pieces[pi]!.tEnd) === 0) {
            piece = pieces[pi]!;
            break;
          }
        }
      } else {
        for (let pi = 0; pi < pieces.length; pi++) {
          if (ratCmp(cur, pieces[pi]!.tStart) === 0) {
            piece = pieces[pi]!;
            break;
          }
        }
      }
    }
    if (piece === null) return null;
    let evalAt = cur;
    let evalSide = curSide;
    if (stage.posterize !== null) {
      evalAt = ratPosterize(cur, stage.posterize, curSide, piece.tStart, piece.tEnd);
      evalSide = "after";
    }
    if (piece.affine) {
      curSide = piece.dir === 0 ? piece.holdSide : piece.dir > 0 ? evalSide : (evalSide === "before" ? "after" : "before");
      let pos = ratAdd(piece.sStart, ratMul(ratSub(evalAt, piece.tStart), piece.rate));
      if (piece.wrap !== null && piece.wrapLen !== null) {
        pos = ratAdd(piece.wrap[0], ratMod(ratSub(pos, piece.wrap[0]), piece.wrapLen));
        if (curSide === "before" && ratCmp(pos, piece.wrap[0]) === 0) pos = piece.wrap[1];
      }
      cur = pos;
    } else {
      curSide = piece.dir === 0 ? "after" : piece.dir > 0 ? evalSide : (evalSide === "before" ? "after" : "before");
      const u = ratDiv(ratSub(evalAt, piece.tStart), piece.tLen);
      const om = ratSub([1n, 1n], u);
      const u2 = ratMul(u, u);
      const u3 = ratMul(u2, u);
      const om2 = ratMul(om, om);
      const om3 = ratMul(om2, om);
      const three: BigRat = [3n, 1n];
      cur = ratAdd(
        ratAdd(ratMul(om3, piece.sStart), ratMul(ratMul(three, ratMul(om2, u)), piece.c1)),
        ratAdd(ratMul(ratMul(three, ratMul(om, u2)), piece.c2), ratMul(u3, piece.sEnd)),
      );
    }
  }
  return { pos: cur, side: curSide };
}

export type TimeMapClockDeps = {
  readonly getFrameRate: () => { readonly numerator: number; readonly denominator: number };
  readonly getOrigin: () => ExactTemporalValue | null | undefined;
  readonly getTimeMaps: () => readonly PictureTimeMap[];
};

export type TimeMapEvaluator = {
  registerExactProgrammeFrame(pfFloat: number, pfRat: BigRat, hostFrame: number): void;
  getExactProgrammeFrameRat(pfFloat: number): BigRat | undefined;
  clearExactProgrammeFrames(): void;
  programmeFrameToRat(frame: number): BigRat;
  evalTimeMapAtProgrammeFrame(map: PictureTimeMap | undefined, frame: number, fallbackFrame?: number): TimeMapEvalResult | null;
  controlPosition(controls: Readonly<Record<string, number>> | undefined, name: string, frame: number): ExactTemporalValue | undefined;
  readControlTimeSec(controls: Readonly<Record<string, number>> | undefined, name: string, frame: number): number;
  readSourceTimeExact(sourceTimeIndex: number | undefined, programmeFrame: number, fallbackFrame?: number): ExactTemporalValue | null;
  readSourceTimeSec(sourceTimeIndex: number | undefined, programmeFrame: number, fallbackFrame?: number): number | null;
};

export function createTimeMapEvaluator(deps: TimeMapClockDeps): TimeMapEvaluator {
  const exactProgrammeFrames = new Map<number, { readonly rat: BigRat; readonly host: number }>();
  let cachedOriginRef: ExactTemporalValue | null | undefined = undefined;
  let cachedOriginRat: BigRat = [0n, 1n];

  function registerExactProgrammeFrame(pfFloat: number, pfRat: BigRat, hostFrame: number): void {
    exactProgrammeFrames.set(pfFloat, { rat: pfRat, host: hostFrame });
  }

  function getExactProgrammeFrameRat(pfFloat: number): BigRat | undefined {
    return exactProgrammeFrames.get(pfFloat)?.rat;
  }

  function clearExactProgrammeFrames(): void {
    exactProgrammeFrames.clear();
  }

  function programmeOriginRat(): BigRat {
    const origin = deps.getOrigin();
    if (origin !== cachedOriginRef) {
      cachedOriginRef = origin;
      cachedOriginRat = origin != null ? exactToRat(origin) : [0n, 1n];
    }
    return cachedOriginRat;
  }

  function programmeFrameToRat(frame: number): BigRat {
    const registered = exactProgrammeFrames.get(frame);
    const pfRat = registered !== undefined ? registered.rat : decimalToRat(frame);
    const frameRate = deps.getFrameRate();
    const dtRat: BigRat = [BigInt(frameRate.denominator), BigInt(frameRate.numerator)];
    const t = ratMul(pfRat, dtRat);
    const origin = programmeOriginRat();
    return origin[0] === 0n ? t : ratAdd(origin, t);
  }

  function evalTimeMapAtProgrammeFrame(
    map: PictureTimeMap | undefined,
    frame: number,
    fallbackFrame?: number,
  ): TimeMapEvalResult | null {
    if (!map) return null;
    const hit = evalCompiledTimeMap(map, programmeFrameToRat(frame), "after");
    if (hit !== null) return hit;
    const registered = exactProgrammeFrames.get(frame);
    const fb = fallbackFrame !== undefined
      ? fallbackFrame
      : registered !== undefined
        ? registered.host
        : (!Number.isInteger(frame) ? Math.round(frame) : undefined);
    if (fb !== undefined && fb !== frame) {
      return evalCompiledTimeMap(map, programmeFrameToRat(fb), "after");
    }
    return null;
  }

  function controlPosition(
    controls: Readonly<Record<string, number>> | undefined,
    name: string,
    frame: number,
  ): ExactTemporalValue | undefined {
    const index = controls?.[name];
    if (index === undefined) throw new Error("Undeclared Control " + name);
    const map = deps.getTimeMaps()[index];
    if (!map) throw new Error("Undeclared Control " + name);
    const res = evalTimeMapAtProgrammeFrame(map, frame);
    if (res === null) return undefined;
    return res.exact !== undefined ? res.exact : ratToExact(res.pos);
  }

  function readControlTimeSec(
    controls: Readonly<Record<string, number>> | undefined,
    name: string,
    frame: number,
  ): number {
    const index = controls?.[name];
    const map = index === undefined ? undefined : deps.getTimeMaps()[index];
    if (map === undefined) {
      return ratToSec(programmeFrameToRat(frame));
    }
    const res = evalTimeMapAtProgrammeFrame(map, frame);
    return res === null ? 0 : ratToSec(res.pos);
  }

  function readSourceTimeExact(
    sourceTimeIndex: number | undefined,
    programmeFrame: number,
    fallbackFrame?: number,
  ): ExactTemporalValue | null {
    if (sourceTimeIndex === undefined) return null;
    const map = deps.getTimeMaps()[sourceTimeIndex];
    if (!map) return null;
    const res = evalTimeMapAtProgrammeFrame(map, programmeFrame, fallbackFrame);
    if (res === null) return null;
    return res.exact !== undefined ? res.exact : ratToExact(res.pos);
  }

  function readSourceTimeSec(
    sourceTimeIndex: number | undefined,
    programmeFrame: number,
    fallbackFrame?: number,
  ): number | null {
    if (sourceTimeIndex === undefined) return null;
    const map = deps.getTimeMaps()[sourceTimeIndex];
    if (!map) return null;
    const res = evalTimeMapAtProgrammeFrame(map, programmeFrame, fallbackFrame);
    return res === null ? null : ratToSec(res.pos);
  }

  return {
    registerExactProgrammeFrame,
    getExactProgrammeFrameRat,
    clearExactProgrammeFrames,
    programmeFrameToRat,
    evalTimeMapAtProgrammeFrame,
    controlPosition,
    readControlTimeSec,
    readSourceTimeExact,
    readSourceTimeSec,
  };
}
