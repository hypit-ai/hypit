import {
  addRational,
  compareRational,
  decimalToRational,
  divideRational,
  exactTemporalRational,
  moduloRational,
  multiplyRational,
  projectTemporalValue,
  quantizePosterizeRational,
  rational,
  rationalToNumber,
  subtractRational,
  type ExactTemporalValue,
  type Rational,
} from "@hypit/temporal/algebra";
import type { SampleInstant } from "../temporal-footprint.js";
import type { PictureTimeMap } from "../time-map.js";

/** Browser-side exact Rational PictureTimeMap evaluation backed by `@hypit/temporal/algebra`. */

const ZERO_RATIONAL: Rational = rational(0n, 1n);
const ONE_RATIONAL: Rational = rational(1n, 1n);
const THREE_RATIONAL: Rational = rational(3n, 1n);
const RAT_GRID_DENOMINATOR = 1_000_000_000_000;

export function projectRationalToExact(r: Rational): ExactTemporalValue {
  const projected = projectTemporalValue(r, RAT_GRID_DENOMINATOR);
  return Object.freeze({
    ticks: projected.ticks,
    timeBase: Object.freeze({ ...projected.timeBase }),
  });
}

type CompiledAffinePiece = {
  readonly affine: true;
  readonly tStart: Rational;
  readonly tEnd: Rational;
  readonly sStart: Rational;
  readonly rate: Rational;
  readonly dir: -1 | 0 | 1;
  readonly holdSide: "before" | "after";
  readonly wrap: readonly [Rational, Rational] | null;
  readonly wrapLen: Rational | null;
};

type CompiledCubicPiece = {
  readonly affine: false;
  readonly tStart: Rational;
  readonly tEnd: Rational;
  readonly tLen: Rational;
  readonly sStart: Rational;
  readonly c1: Rational;
  readonly c2: Rational;
  readonly sEnd: Rational;
  readonly dir: -1 | 0 | 1;
};

type CompiledPiece = CompiledAffinePiece | CompiledCubicPiece;

type CompiledStage = {
  readonly shift: Rational | null;
  readonly posterize: Rational | null;
  readonly pieces: readonly CompiledPiece[];
};

type CompiledTimeMap =
  | { readonly constant: Rational; readonly constantExact: ExactTemporalValue }
  | { readonly constant?: undefined; readonly stages: readonly CompiledStage[] };

const compiledTimeMapCache = new WeakMap<PictureTimeMap, CompiledTimeMap>();

function getCompiledTimeMap(map: PictureTimeMap): CompiledTimeMap {
  let compiled = compiledTimeMapCache.get(map);
  if (compiled) return compiled;
  if ("constant" in map) {
    compiled = {
      constant: exactTemporalRational(map.constant),
      constantExact: Object.freeze({ ticks: map.constant.ticks, timeBase: Object.freeze({ ...map.constant.timeBase }) }),
    };
  } else {
    compiled = {
      stages: map.stages.map(stage => ({
        shift: stage.shift !== undefined ? exactTemporalRational(stage.shift) : null,
        posterize: stage.posterize !== undefined
          ? rational(BigInt(stage.posterize.numerator), BigInt(stage.posterize.denominator))
          : null,
        pieces: stage.pieces.map((p): CompiledPiece => {
          const tStart = exactTemporalRational(p.target.start);
          const tEnd = exactTemporalRational(p.target.end);
          const sStart = exactTemporalRational(p.sourceAtStart);
          if ("rate" in p) {
            const rate = rational(BigInt(p.rate.numerator), BigInt(p.rate.denominator));
            const wrap: readonly [Rational, Rational] | null = p.wrap
              ? [exactTemporalRational(p.wrap.start), exactTemporalRational(p.wrap.end)]
              : null;
            return {
              affine: true,
              tStart,
              tEnd,
              sStart,
              rate,
              dir: p.rate.numerator > 0 ? 1 : p.rate.numerator < 0 ? -1 : 0,
              holdSide: p.holdSide || "after",
              wrap,
              wrapLen: wrap ? subtractRational(wrap[1], wrap[0]) : null,
            };
          }
          const c1 = exactTemporalRational(p.sourceControl1);
          const c2 = exactTemporalRational(p.sourceControl2);
          const sEnd = exactTemporalRational(p.sourceAtEnd);
          const cmp = compareRational(sEnd, sStart);
          return {
            affine: false,
            tStart,
            tEnd,
            tLen: subtractRational(tEnd, tStart),
            sStart,
            c1,
            c2,
            sEnd,
            dir: cmp < 0 ? -1 : cmp > 0 ? 1 : 0,
          };
        }),
      })),
    };
  }
  compiledTimeMapCache.set(map, compiled);
  return compiled;
}

export type TimeMapEvalResult = {
  readonly pos: Rational;
  readonly side: "before" | "after";
  readonly exact?: ExactTemporalValue;
};

export function evalCompiledTimeMap(
  map: PictureTimeMap,
  targetRat: Rational,
  side: "before" | "after" = "after",
): TimeMapEvalResult | null {
  const c = getCompiledTimeMap(map);
  if (c.constant !== undefined) return { pos: c.constant, side: "after", exact: c.constantExact };
  let cur = targetRat;
  let curSide: "before" | "after" = side;
  for (let si = 0; si < c.stages.length; si++) {
    const stage = c.stages[si]!;
    if (stage.shift !== null) cur = addRational(cur, stage.shift);
    const pieces = stage.pieces;
    let piece: CompiledPiece | null = null;
    for (let pi = 0; pi < pieces.length; pi++) {
      const cand = pieces[pi]!;
      if (compareRational(cur, cand.tStart) > 0 && compareRational(cur, cand.tEnd) < 0) {
        piece = cand;
        break;
      }
    }
    if (piece === null) {
      if (curSide === "before") {
        for (let pi = pieces.length - 1; pi >= 0; pi--) {
          if (compareRational(cur, pieces[pi]!.tEnd) === 0) {
            piece = pieces[pi]!;
            break;
          }
        }
      } else {
        for (let pi = 0; pi < pieces.length; pi++) {
          if (compareRational(cur, pieces[pi]!.tStart) === 0) {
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
      evalAt = quantizePosterizeRational(cur, stage.posterize, curSide, piece.tStart, piece.tEnd);
      evalSide = "after";
    }
    if (piece.affine) {
      curSide = piece.dir === 0 ? piece.holdSide : piece.dir > 0 ? evalSide : (evalSide === "before" ? "after" : "before");
      let pos = addRational(piece.sStart, multiplyRational(subtractRational(evalAt, piece.tStart), piece.rate));
      if (piece.wrap !== null && piece.wrapLen !== null) {
        pos = addRational(piece.wrap[0], moduloRational(subtractRational(pos, piece.wrap[0]), piece.wrapLen));
        if (curSide === "before" && compareRational(pos, piece.wrap[0]) === 0) pos = piece.wrap[1];
      }
      cur = pos;
    } else {
      curSide = piece.dir === 0 ? "after" : piece.dir > 0 ? evalSide : (evalSide === "before" ? "after" : "before");
      const u = divideRational(subtractRational(evalAt, piece.tStart), piece.tLen);
      const om = subtractRational(ONE_RATIONAL, u);
      const u2 = multiplyRational(u, u);
      const u3 = multiplyRational(u2, u);
      const om2 = multiplyRational(om, om);
      const om3 = multiplyRational(om2, om);
      cur = addRational(
        addRational(
          multiplyRational(om3, piece.sStart),
          multiplyRational(multiplyRational(THREE_RATIONAL, multiplyRational(om2, u)), piece.c1),
        ),
        addRational(
          multiplyRational(multiplyRational(THREE_RATIONAL, multiplyRational(om, u2)), piece.c2),
          multiplyRational(u3, piece.sEnd),
        ),
      );
    }
  }
  return { pos: cur, side: curSide };
}

/**
 * Exact chain-rule instantaneous playback velocity `ds/dt` (source seconds per programme second)
 * across linear, cubic Bezier, freeze (`0x`), posterized, and nested speed stages.
 */
export function evalCompiledTimeMapVelocity(
  map: PictureTimeMap,
  targetRat: Rational,
  side: "before" | "after" = "after",
): number {
  const c = getCompiledTimeMap(map);
  if (c.constant !== undefined) return 0;
  let cur = targetRat;
  let curSide: "before" | "after" = side;
  let velocity = 1;
  for (let si = 0; si < c.stages.length; si++) {
    const stage = c.stages[si]!;
    if (stage.shift !== null) cur = addRational(cur, stage.shift);
    const pieces = stage.pieces;
    let piece: CompiledPiece | null = null;
    for (let pi = 0; pi < pieces.length; pi++) {
      const cand = pieces[pi]!;
      if (compareRational(cur, cand.tStart) > 0 && compareRational(cur, cand.tEnd) < 0) {
        piece = cand;
        break;
      }
    }
    if (piece === null) {
      if (curSide === "before") {
        for (let pi = pieces.length - 1; pi >= 0; pi--) {
          if (compareRational(cur, pieces[pi]!.tEnd) === 0) {
            piece = pieces[pi]!;
            break;
          }
        }
      } else {
        for (let pi = 0; pi < pieces.length; pi++) {
          if (compareRational(cur, pieces[pi]!.tStart) === 0) {
            piece = pieces[pi]!;
            break;
          }
        }
      }
    }
    if (piece === null) return 0;
    if (stage.posterize !== null) return 0;
    if (piece.affine) {
      const rateNum = rationalToNumber(piece.rate);
      velocity *= rateNum;
      if (velocity === 0) return 0;
      curSide = piece.dir === 0 ? piece.holdSide : piece.dir > 0 ? curSide : (curSide === "before" ? "after" : "before");
      let pos = addRational(piece.sStart, multiplyRational(subtractRational(cur, piece.tStart), piece.rate));
      if (piece.wrap !== null && piece.wrapLen !== null) {
        pos = addRational(piece.wrap[0], moduloRational(subtractRational(pos, piece.wrap[0]), piece.wrapLen));
        if (curSide === "before" && compareRational(pos, piece.wrap[0]) === 0) pos = piece.wrap[1];
      }
      cur = pos;
    } else {
      const lenSec = rationalToNumber(piece.tLen);
      if (!(lenSec > 0)) return 0;
      const uRat = divideRational(subtractRational(cur, piece.tStart), piece.tLen);
      const u = rationalToNumber(uRat);
      const om = 1 - u;
      const p0 = rationalToNumber(piece.sStart);
      const p1 = rationalToNumber(piece.c1);
      const p2 = rationalToNumber(piece.c2);
      const p3 = rationalToNumber(piece.sEnd);
      const dBdu = 3 * om * om * (p1 - p0) + 6 * om * u * (p2 - p1) + 3 * u * u * (p3 - p2);
      velocity *= dBdu / lenSec;
      if (velocity === 0) return 0;
      curSide = piece.dir === 0 ? "after" : piece.dir > 0 ? curSide : (curSide === "before" ? "after" : "before");
      const omRat = subtractRational(ONE_RATIONAL, uRat);
      const u2 = multiplyRational(uRat, uRat);
      const u3 = multiplyRational(u2, uRat);
      const om2 = multiplyRational(omRat, omRat);
      const om3 = multiplyRational(om2, omRat);
      cur = addRational(
        addRational(
          multiplyRational(om3, piece.sStart),
          multiplyRational(multiplyRational(THREE_RATIONAL, multiplyRational(om2, uRat)), piece.c1),
        ),
        addRational(
          multiplyRational(multiplyRational(THREE_RATIONAL, multiplyRational(omRat, u2)), piece.c2),
          multiplyRational(u3, piece.sEnd),
        ),
      );
    }
  }
  return Number.isFinite(velocity) ? velocity : 0;
}

export type TimeMapClockDeps = {
  readonly getFrameRate: () => { readonly numerator: number; readonly denominator: number };
  readonly getTimeMaps: () => readonly PictureTimeMap[];
};

export type TimeMapEvaluator = {
  programmeFrameToRat(frame: number): Rational;
  programmeFrameRatToTimeRat(pfRat: Rational): Rational;
  evalTimeMapAtInstant(
    map: PictureTimeMap | undefined,
    instant: SampleInstant,
    fallback?: SampleInstant,
  ): TimeMapEvalResult | null;
  evalTimeMapAtProgrammeFrameRat(
    map: PictureTimeMap | undefined,
    pfRat: Rational,
    fallbackPfRat?: Rational,
  ): TimeMapEvalResult | null;
  controlPosition(
    controls: Readonly<Record<string, number>> | undefined,
    name: string,
    instant: SampleInstant,
  ): ExactTemporalValue | undefined;
  readControlTimeRat(
    controls: Readonly<Record<string, number>> | undefined,
    name: string,
    instant: SampleInstant,
  ): Rational;
  readControlTimeSec(
    controls: Readonly<Record<string, number>> | undefined,
    name: string,
    instant: SampleInstant,
  ): number;
  readSourceTimeExact(
    sourceTimeIndex: number | undefined,
    instant: SampleInstant,
    fallback?: SampleInstant,
  ): ExactTemporalValue | null;
  readSourceTimeSec(
    sourceTimeIndex: number | undefined,
    instant: SampleInstant,
    fallback?: SampleInstant,
  ): number | null;
  evalTimeMapVelocityAtInstant(
    map: PictureTimeMap | undefined,
    instant: SampleInstant,
  ): number | null;
  readSourceTimeVelocity(
    sourceTimeIndex: number | undefined,
    instant: SampleInstant,
  ): number | null;
};

export function createTimeMapEvaluator(deps: TimeMapClockDeps): TimeMapEvaluator {
  function programmeFrameRatToTimeRat(pfRat: Rational): Rational {
    const frameRate = deps.getFrameRate();
    const dtRat = rational(BigInt(frameRate.denominator), BigInt(frameRate.numerator));
    return multiplyRational(pfRat, dtRat);
  }

  function programmeFrameToRat(frame: number): Rational {
    const pfRat = Number.isInteger(frame) ? rational(BigInt(frame)) : decimalToRational(frame);
    return programmeFrameRatToTimeRat(pfRat);
  }

  function evalTimeMapAtProgrammeFrameRat(
    map: PictureTimeMap | undefined,
    pfRat: Rational,
    fallbackPfRat?: Rational,
  ): TimeMapEvalResult | null {
    if (!map) return null;
    const hit = evalCompiledTimeMap(map, programmeFrameRatToTimeRat(pfRat), "after");
    if (hit !== null) return hit;
    if (fallbackPfRat !== undefined && compareRational(fallbackPfRat, pfRat) !== 0) {
      return evalCompiledTimeMap(map, programmeFrameRatToTimeRat(fallbackPfRat), "after");
    }
    return null;
  }

  function evalTimeMapAtInstant(
    map: PictureTimeMap | undefined,
    instant: SampleInstant,
    fallback?: SampleInstant,
  ): TimeMapEvalResult | null {
    if (!map) return null;
    const primaryTimeRat = instant.timeRat;
    const hit = evalCompiledTimeMap(map, primaryTimeRat, "after");
    if (hit !== null) return hit;
    let fallbackTimeRat: Rational | undefined;
    if (fallback !== undefined) {
      fallbackTimeRat = fallback.timeRat;
    } else if (instant.shutterHost !== undefined) {
      fallbackTimeRat = instant.shutterHost.timeRat;
    } else if (instant.progFrameRat.denominator !== 1n) {
      fallbackTimeRat = programmeFrameRatToTimeRat(rational(BigInt(Math.round(instant.progFrame))));
    }
    if (fallbackTimeRat !== undefined && compareRational(fallbackTimeRat, primaryTimeRat) !== 0) {
      return evalCompiledTimeMap(map, fallbackTimeRat, "after");
    }
    return null;
  }

  function controlPosition(
    controls: Readonly<Record<string, number>> | undefined,
    name: string,
    instant: SampleInstant,
  ): ExactTemporalValue | undefined {
    const index = controls?.[name];
    if (index === undefined) throw new Error("Undeclared Control " + name);
    const map = deps.getTimeMaps()[index];
    if (!map) throw new Error("Undeclared Control " + name);
    const res = evalTimeMapAtInstant(map, instant);
    if (res === null) return undefined;
    return res.exact !== undefined ? res.exact : projectRationalToExact(res.pos);
  }

  function readControlTimeRat(
    controls: Readonly<Record<string, number>> | undefined,
    name: string,
    instant: SampleInstant,
  ): Rational {
    const index = controls?.[name];
    const map = index === undefined ? undefined : deps.getTimeMaps()[index];
    if (map === undefined) {
      return instant.timeRat;
    }
    const res = evalTimeMapAtInstant(map, instant);
    return res === null ? ZERO_RATIONAL : res.pos;
  }

  function readControlTimeSec(
    controls: Readonly<Record<string, number>> | undefined,
    name: string,
    instant: SampleInstant,
  ): number {
    return rationalToNumber(readControlTimeRat(controls, name, instant));
  }

  function readSourceTimeExact(
    sourceTimeIndex: number | undefined,
    instant: SampleInstant,
    fallback?: SampleInstant,
  ): ExactTemporalValue | null {
    if (sourceTimeIndex === undefined) return null;
    const map = deps.getTimeMaps()[sourceTimeIndex];
    if (!map) return null;
    const res = evalTimeMapAtInstant(map, instant, fallback);
    if (res === null) return null;
    return res.exact !== undefined ? res.exact : projectRationalToExact(res.pos);
  }

  function readSourceTimeSec(
    sourceTimeIndex: number | undefined,
    instant: SampleInstant,
    fallback?: SampleInstant,
  ): number | null {
    if (sourceTimeIndex === undefined) return null;
    const map = deps.getTimeMaps()[sourceTimeIndex];
    if (!map) return null;
    const res = evalTimeMapAtInstant(map, instant, fallback);
    return res === null ? null : rationalToNumber(res.pos);
  }

  function evalTimeMapVelocityAtInstant(
    map: PictureTimeMap | undefined,
    instant: SampleInstant,
  ): number | null {
    if (!map) return null;
    return evalCompiledTimeMapVelocity(map, instant.timeRat, "after");
  }

  function readSourceTimeVelocity(
    sourceTimeIndex: number | undefined,
    instant: SampleInstant,
  ): number | null {
    if (sourceTimeIndex === undefined) return null;
    const map = deps.getTimeMaps()[sourceTimeIndex];
    if (!map) return null;
    return evalCompiledTimeMapVelocity(map, instant.timeRat, "after");
  }

  return {
    programmeFrameToRat,
    programmeFrameRatToTimeRat,
    evalTimeMapAtInstant,
    evalTimeMapAtProgrammeFrameRat,
    controlPosition,
    readControlTimeRat,
    readControlTimeSec,
    readSourceTimeExact,
    readSourceTimeSec,
    evalTimeMapVelocityAtInstant,
    readSourceTimeVelocity,
  };
}
