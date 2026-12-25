import {
  addRational,
  assertExactTemporalValue,
  compareRational,
  decimalToRational,
  divideRational,
  exactTemporalRational,
  formatExactRationalWire,
  isAffineTemporalMapPiece,
  moduloRational,
  multiplyRational,
  projectTemporalValue,
  quantizePosterizeRational,
  rational,
  rationalToNumber,
  subtractRational,
  type ExactRationalWire,
  type ExactTemporalValue,
  type Rational,
  type RationalTemporalMapEvaluation,
  type TemporalMapPiece,
  type TemporalMapSide,
  type TemporalRange,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import type { PictureArtifactUsage, PictureFrameRate, PictureFrameSpan } from "./types.js";

/** One compiled stage of a continuous programme-to-target time relation. */
export type PictureTimeMapStage = {
  /** Optional signed offset added to the incoming time before matching `pieces`. */
  readonly shift?: ExactTemporalValue;
  readonly pieces: readonly TemporalMapPiece[];
  /** Optional positive rational step rate (Hz) quantizing incoming target time before piecewise evaluation. */
  readonly posterize?: TemporalRate;
};

/** Closed, piecewise-exact continuous time map embedded in Picture Programme IR. */
export type PictureTimeMap =
  | { readonly constant: ExactTemporalValue }
  | { readonly stages: readonly PictureTimeMapStage[] };

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertTemporalRange(value: TemporalRange, label: string): void {
  assert(value !== null && typeof value === "object", `${label} must be an object.`);
  assertExactTemporalValue(value.start, `${label}.start`);
  assertExactTemporalValue(value.end, `${label}.end`);
  assert(compareRational(exactTemporalRational(value.start), exactTemporalRational(value.end)) < 0,
    `${label} must be positive.`);
}

function assertPiece(piece: TemporalMapPiece, previousEnd: Rational | undefined, label: string): Rational {
  assert(piece !== null && typeof piece === "object", `${label} must be an object.`);
  assertTemporalRange(piece.target, `${label}.target`);
  const start = exactTemporalRational(piece.target.start);
  const end = exactTemporalRational(piece.target.end);
  if (previousEnd !== undefined) {
    assert(compareRational(previousEnd, start) <= 0, `${label} overlaps a prior piece.`);
  }
  assertExactTemporalValue(piece.sourceAtStart, `${label}.sourceAtStart`);
  if (isAffineTemporalMapPiece(piece)) {
    assert(piece.rate !== null && typeof piece.rate === "object", `${label}.rate must be an object.`);
    assert(Number.isSafeInteger(piece.rate.numerator), `${label}.rate.numerator is invalid.`);
    assert(Number.isSafeInteger(piece.rate.denominator) && piece.rate.denominator > 0,
      `${label}.rate.denominator is invalid.`);
    if (piece.holdSide !== undefined) {
      assert(piece.rate.numerator === 0 && (piece.holdSide === "before" || piece.holdSide === "after"),
        `${label}.holdSide requires a zero rate.`);
    }
    if (piece.wrap !== undefined) assertTemporalRange(piece.wrap, `${label}.wrap`);
  } else {
    assertExactTemporalValue(piece.sourceControl1, `${label}.sourceControl1`);
    assertExactTemporalValue(piece.sourceControl2, `${label}.sourceControl2`);
    assertExactTemporalValue(piece.sourceAtEnd, `${label}.sourceAtEnd`);
  }
  return end;
}

export function assertPictureTimeMap(value: PictureTimeMap, label = "PictureTimeMap"): void {
  assert(value !== null && typeof value === "object", `${label} must be an object.`);
  if ("constant" in value) {
    assertExactTemporalValue(value.constant, `${label}.constant`);
    return;
  }
  assert(Array.isArray(value.stages) && value.stages.length > 0, `${label}.stages must be a non-empty array.`);
  for (const [stageIndex, stage] of value.stages.entries()) {
    assert(stage !== null && typeof stage === "object", `${label}.stages[${stageIndex}] must be an object.`);
    if (stage.shift !== undefined) assertExactTemporalValue(stage.shift, `${label}.stages[${stageIndex}].shift`);
    if (stage.posterize !== undefined) {
      assert(stage.posterize !== null && typeof stage.posterize === "object",
        `${label}.stages[${stageIndex}].posterize must be an object.`);
      assert(Number.isSafeInteger(stage.posterize.numerator) && stage.posterize.numerator > 0,
        `${label}.stages[${stageIndex}].posterize.numerator must be a positive integer.`);
      assert(Number.isSafeInteger(stage.posterize.denominator) && stage.posterize.denominator > 0,
        `${label}.stages[${stageIndex}].posterize.denominator must be a positive integer.`);
    }
    assert(Array.isArray(stage.pieces), `${label}.stages[${stageIndex}].pieces must be an array.`);
    let previousEnd: Rational | undefined;
    for (const [pieceIndex, piece] of stage.pieces.entries()) {
      previousEnd = assertPiece(piece, previousEnd, `${label}.stages[${stageIndex}].pieces[${pieceIndex}]`);
    }
  }
}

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
  readonly holdSide: TemporalMapSide;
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

type CompiledTimeMapPiece = CompiledAffinePiece | CompiledCubicPiece;

type CompiledTimeMapStage = {
  readonly shift: Rational | null;
  readonly posterize: Rational | null;
  readonly pieces: readonly CompiledTimeMapPiece[];
};

type CompiledPictureTimeMap =
  | { readonly constant: Rational; readonly constantExact: ExactTemporalValue }
  | { readonly constant?: undefined; readonly stages: readonly CompiledTimeMapStage[] };

const compiledTimeMapCache = new WeakMap<PictureTimeMap, CompiledPictureTimeMap>();

function getCompiledPictureTimeMap(map: PictureTimeMap): CompiledPictureTimeMap {
  let compiled = compiledTimeMapCache.get(map);
  if (compiled !== undefined) return compiled;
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
        pieces: stage.pieces.map((p): CompiledTimeMapPiece => {
          const tStart = exactTemporalRational(p.target.start);
          const tEnd = exactTemporalRational(p.target.end);
          const sStart = exactTemporalRational(p.sourceAtStart);
          if (isAffineTemporalMapPiece(p)) {
            const rate = rational(BigInt(p.rate.numerator), BigInt(p.rate.denominator));
            const wrap: readonly [Rational, Rational] | null = p.wrap !== undefined
              ? [exactTemporalRational(p.wrap.start), exactTemporalRational(p.wrap.end)]
              : null;
            return {
              affine: true,
              tStart,
              tEnd,
              sStart,
              rate,
              dir: p.rate.numerator > 0 ? 1 : p.rate.numerator < 0 ? -1 : 0,
              holdSide: p.holdSide ?? "after",
              wrap,
              wrapLen: wrap !== null ? subtractRational(wrap[1], wrap[0]) : null,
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

function matchCompiledStagePiece(
  pieces: readonly CompiledTimeMapPiece[],
  target: Rational,
  side: TemporalMapSide,
): CompiledTimeMapPiece | undefined {
  for (let i = 0; i < pieces.length; i += 1) {
    const candidate = pieces[i]!;
    if (compareRational(target, candidate.tStart) > 0 && compareRational(target, candidate.tEnd) < 0) {
      return candidate;
    }
  }
  if (side === "before") {
    for (let i = pieces.length - 1; i >= 0; i -= 1) {
      if (compareRational(target, pieces[i]!.tEnd) === 0) return pieces[i];
    }
    return undefined;
  }
  for (let i = 0; i < pieces.length; i += 1) {
    if (compareRational(target, pieces[i]!.tStart) === 0) return pieces[i];
  }
  return undefined;
}

function evalCompiledPiecePosition(piece: CompiledTimeMapPiece, evalAt: Rational, sourceSide: TemporalMapSide): Rational {
  if (piece.affine) {
    let pos = addRational(piece.sStart, multiplyRational(subtractRational(evalAt, piece.tStart), piece.rate));
    if (piece.wrap !== null && piece.wrapLen !== null) {
      pos = addRational(piece.wrap[0], moduloRational(subtractRational(pos, piece.wrap[0]), piece.wrapLen));
      if (sourceSide === "before" && compareRational(pos, piece.wrap[0]) === 0) return piece.wrap[1];
    }
    return pos;
  }
  const u = divideRational(subtractRational(evalAt, piece.tStart), piece.tLen);
  const om = subtractRational(ONE_RATIONAL, u);
  const u2 = multiplyRational(u, u);
  const u3 = multiplyRational(u2, u);
  const om2 = multiplyRational(om, om);
  const om3 = multiplyRational(om2, om);
  return addRational(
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

function evaluatePiecePosition(piece: TemporalMapPiece, target: Rational, sourceSide: TemporalMapSide): Rational {
  const tStart = exactTemporalRational(piece.target.start);
  const tEnd = exactTemporalRational(piece.target.end);
  const sStart = exactTemporalRational(piece.sourceAtStart);
  if (isAffineTemporalMapPiece(piece)) {
    const rate = rational(BigInt(piece.rate.numerator), BigInt(piece.rate.denominator));
    const wrap: readonly [Rational, Rational] | null = piece.wrap !== undefined
      ? [exactTemporalRational(piece.wrap.start), exactTemporalRational(piece.wrap.end)]
      : null;
    return evalCompiledPiecePosition({
      affine: true,
      tStart, tEnd, sStart, rate,
      dir: piece.rate.numerator > 0 ? 1 : piece.rate.numerator < 0 ? -1 : 0,
      holdSide: piece.holdSide ?? "after",
      wrap,
      wrapLen: wrap !== null ? subtractRational(wrap[1], wrap[0]) : null,
    }, target, sourceSide);
  }
  const c1 = exactTemporalRational(piece.sourceControl1);
  const c2 = exactTemporalRational(piece.sourceControl2);
  const sEnd = exactTemporalRational(piece.sourceAtEnd);
  const cmp = compareRational(sEnd, sStart);
  return evalCompiledPiecePosition({
    affine: false,
    tStart, tEnd, tLen: subtractRational(tEnd, tStart), sStart, c1, c2, sEnd,
    dir: cmp < 0 ? -1 : cmp > 0 ? 1 : 0,
  }, target, sourceSide);
}

export type PictureTimeMapEvaluation = RationalTemporalMapEvaluation & {
  readonly exact?: ExactTemporalValue;
};

/**
 * Single authoritative WeakMap-compiled exact rational sided evaluator for `PictureTimeMap`,
 * shared across Stage 2, Studio previews, and Stage 3 WebGPU compositor.
 */
export function evaluatePictureTimeMap(
  map: PictureTimeMap,
  targetAt: Rational,
  side: TemporalMapSide = "after",
): PictureTimeMapEvaluation | undefined {
  const compiled = getCompiledPictureTimeMap(map);
  if (compiled.constant !== undefined) {
    return { position: compiled.constant, sourceSide: "after", exact: compiled.constantExact };
  }
  let current = targetAt;
  let sourceSide: TemporalMapSide = side;
  for (let si = 0; si < compiled.stages.length; si += 1) {
    const stage = compiled.stages[si]!;
    if (stage.shift !== null) {
      current = addRational(current, stage.shift);
    }
    const piece = matchCompiledStagePiece(stage.pieces, current, sourceSide);
    if (piece === undefined) return undefined;
    let evalAt = current;
    let evalSide = sourceSide;
    if (stage.posterize !== null) {
      evalAt = quantizePosterizeRational(current, stage.posterize, sourceSide, piece.tStart, piece.tEnd);
      evalSide = "after";
    }
    sourceSide = piece.dir === 0
      ? (piece.affine ? piece.holdSide : "after")
      : piece.dir > 0
        ? evalSide
        : (evalSide === "before" ? "after" : "before");
    current = evalCompiledPiecePosition(piece, evalAt, sourceSide);
  }
  return { position: current, sourceSide };
}

/**
 * Exact chain-rule instantaneous playback velocity `ds/dt` (source seconds per programme second)
 * across linear, cubic Bezier, freeze (`0x`), posterized, and nested speed stages.
 */
export function evaluatePictureTimeMapVelocity(
  map: PictureTimeMap,
  targetAt: Rational,
  side: TemporalMapSide = "after",
): number {
  const compiled = getCompiledPictureTimeMap(map);
  if (compiled.constant !== undefined) return 0;
  let current = targetAt;
  let sourceSide: TemporalMapSide = side;
  let velocity = 1;
  for (let si = 0; si < compiled.stages.length; si += 1) {
    const stage = compiled.stages[si]!;
    if (stage.shift !== null) {
      current = addRational(current, stage.shift);
    }
    const piece = matchCompiledStagePiece(stage.pieces, current, sourceSide);
    if (piece === undefined) return 0;
    if (stage.posterize !== null) return 0;
    if (piece.affine) {
      velocity *= rationalToNumber(piece.rate);
      if (velocity === 0) return 0;
      sourceSide = piece.dir === 0
        ? piece.holdSide
        : piece.dir > 0
          ? sourceSide
          : (sourceSide === "before" ? "after" : "before");
      current = evalCompiledPiecePosition(piece, current, sourceSide);
    } else {
      const lenSec = rationalToNumber(piece.tLen);
      if (!(lenSec > 0)) return 0;
      const u = rationalToNumber(divideRational(subtractRational(current, piece.tStart), piece.tLen));
      const om = 1 - u;
      const p0 = rationalToNumber(piece.sStart);
      const p1 = rationalToNumber(piece.c1);
      const p2 = rationalToNumber(piece.c2);
      const p3 = rationalToNumber(piece.sEnd);
      const dBdu = 3 * om * om * (p1 - p0) + 6 * om * u * (p2 - p1) + 3 * u * u * (p3 - p2);
      velocity *= dBdu / lenSec;
      if (velocity === 0) return 0;
      sourceSide = piece.dir === 0
        ? "after"
        : piece.dir > 0
          ? sourceSide
          : (sourceSide === "before" ? "after" : "before");
      current = evalCompiledPiecePosition(piece, current, sourceSide);
    }
  }
  return Number.isFinite(velocity) ? velocity : 0;
}

function rationalPairKey(value: Rational): readonly [string, string] {
  return [value.numerator.toString(), value.denominator.toString()];
}

/**
 * Frame-rate-independent analytic classification of an `PictureTimeMap` over `[start, end)`.
 * Single unwrapped affine paths collapse to exact `(rate, intercept)` (or `const` when `rate === 0`).
 * Piecewise jumps, wraps, and cubics retain their exact stage representation so sub-frame trajectories stay distinct.
 */
export function analyzePictureTimeMapRange(
  map: PictureTimeMap,
  start: Rational,
  end: Rational,
): { readonly constant: boolean; readonly key: unknown } {
  if ("constant" in map) {
    const c = exactTemporalRational(map.constant);
    return { constant: true, key: ["const", rationalPairKey(c)] };
  }
  let curStart = start;
  let curEnd = end;
  let totalRate = rational(1n);
  let collapsed = true;
  let constantValue: Rational | undefined;

  for (let stageIndex = 0; stageIndex < map.stages.length; stageIndex++) {
    const stage = map.stages[stageIndex]!;
    if (stage.posterize !== undefined) {
      collapsed = false;
      break;
    }
    const shift = stage.shift === undefined ? rational(0n) : exactTemporalRational(stage.shift);
    const s = addRational(curStart, shift);
    const e = addRational(curEnd, shift);
    const lo = compareRational(s, e) <= 0 ? s : e;
    const hi = compareRational(s, e) <= 0 ? e : s;
    const covering = stage.pieces.find(piece => {
      const ps = exactTemporalRational(piece.target.start);
      const pe = exactTemporalRational(piece.target.end);
      return compareRational(ps, lo) <= 0 && compareRational(pe, hi) >= 0;
    });
    if (covering === undefined || !isAffineTemporalMapPiece(covering) || covering.wrap !== undefined) {
      collapsed = false;
      break;
    }
    const pieceRate = rational(BigInt(covering.rate.numerator), BigInt(covering.rate.denominator));
    const ps = exactTemporalRational(covering.target.start);
    const srcStart = exactTemporalRational(covering.sourceAtStart);
    curStart = addRational(srcStart, multiplyRational(subtractRational(s, ps), pieceRate));
    curEnd = addRational(srcStart, multiplyRational(subtractRational(e, ps), pieceRate));
    totalRate = multiplyRational(totalRate, pieceRate);
    if (pieceRate.numerator === 0n) {
      const rest: PictureTimeMap = { stages: map.stages.slice(stageIndex + 1) };
      if (rest.stages.length === 0) {
        constantValue = curStart;
      } else {
        const held = evaluatePictureTimeMap(rest, curStart, covering.holdSide ?? "after");
        if (held === undefined) return { constant: true, key: null };
        constantValue = held.position;
      }
      break;
    }
  }

  if (constantValue !== undefined) {
    return { constant: true, key: ["const", rationalPairKey(constantValue)] };
  }
  if (collapsed) {
    const intercept = subtractRational(curStart, multiplyRational(totalRate, start));
    return {
      constant: totalRate.numerator === 0n,
      key: totalRate.numerator === 0n
        ? ["const", rationalPairKey(intercept)]
        : ["affine", rationalPairKey(totalRate), rationalPairKey(intercept)],
    };
  }
  return { constant: false, key: ["map", map] };
}

/** Convert a finite decimal shutter angle in degrees `(0, 360]` to exact reduced frame fraction `angle / 360`. */
export function shutterAngleToExactWire(angle: number): ExactRationalWire {
  const angleRat = decimalToRational(angle);
  return formatExactRationalWire(rational(angleRat.numerator, angleRat.denominator * 360n));
}

/** True when output frame slot `frame` lies inside a declared `PictureArtifactUsage`. */
export function isFrameInUsage(usage: PictureArtifactUsage, frame: number): boolean {
  if (usage.kind === "always") return frame >= 0;
  if (usage.kind === "never") return false;
  for (let i = 0; i < usage.spans.length; i += 1) {
    const span = usage.spans[i]!;
    if (frame >= span.startFrame && frame < span.endFrameExclusive) return true;
  }
  return false;
}

/** Earliest active frame strictly greater than `afterFrame` and `< endExclusive`, or `null` if none. */
export function nextFrameInUsage(usage: PictureArtifactUsage, afterFrame: number, endExclusive: number): number | null {
  const start = afterFrame + 1;
  if (start >= endExclusive || usage.kind === "never") return null;
  if (usage.kind === "always") return Math.max(0, start);
  let earliest = Number.POSITIVE_INFINITY;
  for (let i = 0; i < usage.spans.length; i += 1) {
    const span = usage.spans[i]!;
    if (span.endFrameExclusive <= start || span.startFrame >= endExclusive) continue;
    const candidate = Math.max(start, span.startFrame);
    if (candidate < earliest) earliest = candidate;
  }
  return Number.isFinite(earliest) ? earliest : null;
}

export type PictureClockRef = {
  readonly frameRate: PictureFrameRate;
};

/** Exact rational programme timestamp for global ProgrammeFrame `frame` (`frame * D / N`). */
export function pictureFrameRationalTime(frame: number, clock: PictureClockRef): Rational {
  const dt = rational(BigInt(clock.frameRate.denominator), BigInt(clock.frameRate.numerator));
  return multiplyRational(rational(BigInt(frame)), dt);
}

/** Single-track exact evaluation of a video source's continuous `sourceTime` at programme frame `frame`. */
export function evaluateVideoSourceAtFrame(
  source: { readonly usage: PictureArtifactUsage; readonly sourceTime: PictureTimeMap },
  frame: number,
  clock: PictureClockRef,
): RationalTemporalMapEvaluation | undefined {
  if (!isFrameInUsage(source.usage, frame)) return undefined;
  return evaluatePictureTimeMap(source.sourceTime, pictureFrameRationalTime(frame, clock), "after");
}

function exactRatSeconds(value: ExactTemporalValue): number {
  return rationalToNumber(exactTemporalRational(value));
}

export type PictureTimeMapSpeedBounds = {
  readonly max: number;
  readonly minPositive?: number;
  readonly hasCubic: boolean;
  readonly hasWrap: boolean;
  /** Maximum cyclic wrap period in seconds across wrapped affine pieces, if any. */
  readonly maxWrapSpanSec?: number;
  readonly hasPosterize: boolean;
  /** True when a multi-piece stage has a boundary discontinuity (gap or source jump across adjacent pieces). */
  readonly hasPieceBoundaryJump: boolean;
  /** True when any piece evaluates with negative playback slope (reverse playback). */
  readonly hasNegativeRate: boolean;
};

/** Instantaneous speed bounds `|ds/dt|` over a `PictureTimeMap` (chain-rule product across stages). */
export function pictureTimeMapSpeedBounds(map: PictureTimeMap): PictureTimeMapSpeedBounds {
  if ("constant" in map) {
    return { max: 0, hasCubic: false, hasWrap: false, hasPosterize: false, hasPieceBoundaryJump: false, hasNegativeRate: false };
  }
  let combinedMax = 1;
  let combinedMin = 1;
  let hasMin = true;
  let hasCubic = false;
  let hasWrap = false;
  let maxWrapSpanSec = 0;
  let hasPosterize = false;
  let hasPieceBoundaryJump = false;
  let hasNegativeRate = false;

  for (const stage of map.stages) {
    if (stage.posterize !== undefined) hasPosterize = true;
    if (stage.pieces.length > 1) {
      for (let i = 0; i < stage.pieces.length - 1; i += 1) {
        const left = stage.pieces[i]!;
        const right = stage.pieces[i + 1]!;
        const leftEndTarget = exactTemporalRational(left.target.end);
        const rightStartTarget = exactTemporalRational(right.target.start);
        if (compareRational(leftEndTarget, rightStartTarget) !== 0) {
          hasPieceBoundaryJump = true;
          break;
        }
        const leftEndSource = evaluatePiecePosition(left, leftEndTarget, "before");
        const rightStartSource = evaluatePiecePosition(right, rightStartTarget, "after");
        if (compareRational(leftEndSource, rightStartSource) !== 0) {
          hasPieceBoundaryJump = true;
          break;
        }
      }
    }
    let stageMax = 0;
    let stageMin = Number.POSITIVE_INFINITY;
    for (const piece of stage.pieces) {
      if (isAffineTemporalMapPiece(piece)) {
        if (piece.wrap !== undefined) {
          hasWrap = true;
          const wrapLen = rationalToNumber(subtractRational(
            exactTemporalRational(piece.wrap.end),
            exactTemporalRational(piece.wrap.start),
          ));
          if (Number.isFinite(wrapLen) && wrapLen > maxWrapSpanSec) maxWrapSpanSec = wrapLen;
        }
        if (piece.rate.denominator <= 0) continue;
        if (piece.rate.numerator < 0) hasNegativeRate = true;
        const r = Math.abs(piece.rate.numerator / piece.rate.denominator);
        if (r > stageMax) stageMax = r;
        if (r > 1e-6 && r < stageMin) stageMin = r;
      } else {
        hasCubic = true;
        const dt = exactRatSeconds(piece.target.end) - exactRatSeconds(piece.target.start);
        if (!Number.isFinite(dt) || dt <= 1e-9) continue;
        const s0 = exactRatSeconds(piece.sourceAtStart);
        const c1 = exactRatSeconds(piece.sourceControl1);
        const c2 = exactRatSeconds(piece.sourceControl2);
        const s1 = exactRatSeconds(piece.sourceAtEnd);
        const d0 = c1 - s0;
        const d1 = c2 - c1;
        const d2 = s1 - c2;
        const evalSignedSlope = (u: number): number => {
          const om = 1 - u;
          const dsdu = 3 * (om * om * d0 + 2 * om * u * d1 + u * u * d2);
          return dsdu / dt;
        };
        const slopes = [evalSignedSlope(0), evalSignedSlope(1)];
        const denom = d0 - 2 * d1 + d2;
        if (Math.abs(denom) > 1e-12) {
          const uStar = (d0 - d1) / denom;
          if (uStar > 0 && uStar < 1) slopes.push(evalSignedSlope(uStar));
        }
        // Interior probes capture slow-motion interiors even when endpoints are ease-in/out near 0.
        slopes.push(evalSignedSlope(0.1), evalSignedSlope(0.5), evalSignedSlope(0.9));
        let minSigned = Number.POSITIVE_INFINITY;
        let maxSigned = Number.NEGATIVE_INFINITY;
        for (const signed of slopes) {
          if (!Number.isFinite(signed)) continue;
          if (signed < minSigned) minSigned = signed;
          if (signed > maxSigned) maxSigned = signed;
          if (signed < -1e-6) hasNegativeRate = true;
          const sp = Math.abs(signed);
          if (sp > stageMax) stageMax = sp;
          if (sp > 1e-4 && sp < stageMin) stageMin = sp;
        }
        if (minSigned < -1e-6 && maxSigned > 1e-6) {
          // Derivative crosses zero inside the piece (smooth ramp through momentary stop).
          stageMin = Math.min(stageMin, 0.01);
        }
      }
    }
    combinedMax *= stageMax;
    if (Number.isFinite(stageMin)) {
      combinedMin *= stageMin;
    } else {
      hasMin = false;
    }
  }
  return {
    max: combinedMax,
    ...(hasMin && combinedMax > 0 ? { minPositive: combinedMin } : {}),
    hasCubic,
    hasWrap,
    ...(maxWrapSpanSec > 0 ? { maxWrapSpanSec } : {}),
    hasPosterize,
    hasPieceBoundaryJump,
    hasNegativeRate,
  };
}

/** True when `map` evaluates to a single constant source timestamp across all frame intervals covered by `spans`. */
export function isPictureTimeMapConstantOnSpans(
  map: PictureTimeMap,
  spans: readonly PictureFrameSpan[],
  clock: PictureClockRef,
): boolean {
  if ("constant" in map || spans.length === 0) return true;
  let commonVal: string | null = null;
  const dt = rational(BigInt(clock.frameRate.denominator), BigInt(clock.frameRate.numerator));
  for (const span of spans) {
    if (span.endFrameExclusive <= span.startFrame) continue;
    const segStart = multiplyRational(rational(BigInt(span.startFrame)), dt);
    const segEnd = multiplyRational(rational(BigInt(span.endFrameExclusive)), dt);
    const info = analyzePictureTimeMapRange(map, segStart, segEnd);
    if (!info.constant) return false;
    const key = JSON.stringify(info.key);
    if (commonVal === null) commonVal = key;
    else if (commonVal !== key) return false;
  }
  return true;
}
