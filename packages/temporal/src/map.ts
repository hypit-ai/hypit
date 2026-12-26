import {
  assertExactTemporalValue,
  compareExactTemporalValues,
  exactTemporalRational,
  exactTemporalValue,
  exactTemporalZero,
  subtractExactTemporalValues,
} from "./exact.js";
import { add, ceilRational, compare, divide, floorRational, modulo, multiply, rational, subtract } from "./rational.js";
import type { Rational } from "./rational.js";
import { assertLocalTemporalDomain } from "./domain.js";
import type {
  ExactTemporalValue,
  LocalTemporalDomain,
  TemporalMap,
  TemporalAffineMapPiece,
  TemporalMapPiece,
  TemporalMapStage,
  TemporalRange,
  TemporalRate,
} from "./algebra-types.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export type TemporalMapSide = "before" | "after";

export type TemporalMapEvaluation = {
  readonly position: ExactTemporalValue;
  /** Which side of `position` is the image of the requested target side. */
  readonly sourceSide: TemporalMapSide;
};

export type RationalTemporalMapEvaluation = {
  readonly position: Rational;
  readonly sourceSide: TemporalMapSide;
};

/** One exact germ at a temporal position. `before` and `after` remain distinct at cuts. */
export type TemporalMapPoint = {
  readonly position: ExactTemporalValue;
  readonly side: TemporalMapSide;
};

/**
 * One inclusive interval in sided temporal order.
 *
 * At an equal position `before` sorts before `after`. Consequently a normal
 * piece occupies `[target.start/after, target.end/before]` without pretending
 * that either side across a cut belongs to the piece.
 */
export type TemporalMapRegion = {
  readonly start: TemporalMapPoint;
  readonly end: TemporalMapPoint;
};

export type TemporalMapRegionSet = {
  readonly domain: LocalTemporalDomain;
  readonly regions: readonly TemporalMapRegion[];
};

export type TemporalMapPreimage = TemporalMapRegionSet;

export function assertTemporalMapPoint(value: TemporalMapPoint, label = "Temporal Map point"): void {
  assert(value !== null && typeof value === "object", `${label} must be an object.`);
  assertExactTemporalValue(value.position, `${label}.position`);
  assert(value.side === "before" || value.side === "after", `${label}.side is invalid.`);
}

export function assertTemporalMapRegion(value: TemporalMapRegion, label = "Temporal Map region"): void {
  assert(value !== null && typeof value === "object", `${label} must be an object.`);
  assertTemporalMapPoint(value.start, `${label}.start`);
  assertTemporalMapPoint(value.end, `${label}.end`);
  assert(compareMapPoints(value.start, value.end) <= 0, `${label} is reversed.`);
}

export function assertTemporalMapPreimage(value: TemporalMapPreimage): void {
  assert(value !== null && typeof value === "object", "Temporal Map preimage must be an object.");
  assertLocalTemporalDomain(value.domain);
  for (const [index, region] of value.regions.entries()) {
    assertTemporalMapRegion(region, `Temporal Map preimage region ${index}`);
    assertMapPointInDomain(region.start, value.domain);
    assertMapPointInDomain(region.end, value.domain);
    if (index > 0) {
      assert(compareMapPoints(value.regions[index - 1]!.end, region.start) < 0,
        "Temporal Map preimage regions overlap or are out of order.");
    }
  }
}

export const assertTemporalMapRegionSet = assertTemporalMapPreimage;

/** One half-open exact range expressed in sided region order. */
export function temporalRangeRegionSet(
  domain: LocalTemporalDomain,
  range: TemporalRange,
): TemporalMapRegionSet {
  assertLocalTemporalDomain(domain);
  assertExactTemporalValue(range.start, "Temporal range region start");
  assertExactTemporalValue(range.end, "Temporal range region end");
  assert(compareExactTemporalValues(range.start, range.end) < 0,
    "Temporal range region must be positive.");
  const zero = exactTemporalZero();
  assert(compareExactTemporalValues(range.start, zero) >= 0
    && compareExactTemporalValues(range.end, domain.duration) <= 0,
  `Temporal range lies outside domain ${domain.id}.`);
  return {
    domain: structuredClone(domain),
    regions: [{
      start: { position: structuredClone(range.start), side: "after" },
      end: { position: structuredClone(range.end), side: "before" },
    }],
  };
}

export type TemporalMapEvaluator = (
  targetAt: ExactTemporalValue,
  side: TemporalMapSide,
) => TemporalMapEvaluation | undefined;

function stagePiece(
  stage: TemporalMapStage,
  target: Rational,
  side: TemporalMapSide,
): TemporalMapPiece | undefined {
  const inside = stage.pieces.find((candidate) => {
    const start = exactTemporalRational(candidate.target.start);
    const end = exactTemporalRational(candidate.target.end);
    return compare(target, start) > 0 && compare(target, end) < 0;
  });
  if (inside !== undefined) return inside;
  const begins = stage.pieces.find((candidate) =>
    compare(target, exactTemporalRational(candidate.target.start)) === 0);
  const ends = stage.pieces.findLast((candidate) =>
    compare(target, exactTemporalRational(candidate.target.end)) === 0);
  return side === "before" ? ends : begins;
}

export function isAffineTemporalMapPiece(piece: TemporalMapPiece): piece is TemporalAffineMapPiece {
  return "rate" in piece;
}

function cubicPosition(piece: Exclude<TemporalMapPiece, TemporalAffineMapPiece>, target: Rational): Rational {
  const start = exactTemporalRational(piece.target.start);
  const length = subtract(exactTemporalRational(piece.target.end), start);
  const u = divide(subtract(target, start), length);
  const oneMinusU = subtract(rational(1n), u);
  const square = (value: Rational) => multiply(value, value);
  const cube = (value: Rational) => multiply(square(value), value);
  const three = rational(3n);
  return add(
    add(multiply(cube(oneMinusU), exactTemporalRational(piece.sourceAtStart)),
      multiply(multiply(three, multiply(square(oneMinusU), u)), exactTemporalRational(piece.sourceControl1))),
    add(multiply(multiply(three, multiply(oneMinusU, square(u))), exactTemporalRational(piece.sourceControl2)),
      multiply(cube(u), exactTemporalRational(piece.sourceAtEnd))),
  );
}

function piecePosition(piece: TemporalMapPiece, target: Rational): Rational {
  if (!isAffineTemporalMapPiece(piece)) return cubicPosition(piece, target);
  const delta = subtract(target, exactTemporalRational(piece.target.start));
  const rate = rational(BigInt(piece.rate.numerator), BigInt(piece.rate.denominator));
  let source = add(exactTemporalRational(piece.sourceAtStart), multiply(delta, rate));
  if (piece.wrap !== undefined) {
    const wrapStart = exactTemporalRational(piece.wrap.start);
    const wrapEnd = exactTemporalRational(piece.wrap.end);
    const wrapLength = subtract(wrapEnd, wrapStart);
    source = add(wrapStart, modulo(subtract(source, wrapStart), wrapLength));
  }
  return source;
}

function pieceValue(piece: TemporalMapPiece, target: ExactTemporalValue): ExactTemporalValue {
  return exactTemporalValue(piecePosition(piece, exactTemporalRational(target)));
}

/** Evaluate or extrapolate one affine piece without attaching it to a complete Map stage. */
export function extrapolateTemporalAffineMapPiece(
  piece: TemporalAffineMapPiece,
  targetAt: ExactTemporalValue,
): ExactTemporalValue {
  assertExactTemporalValue(targetAt, "Temporal affine extrapolation position");
  return pieceValue(piece, targetAt);
}

function cubicPoint(points: readonly [Rational, Rational, Rational, Rational], amount: Rational): Rational {
  const oneMinus = subtract(rational(1n), amount);
  const square = (value: Rational) => multiply(value, value);
  const cube = (value: Rational) => multiply(square(value), value);
  const three = rational(3n);
  return add(
    add(multiply(cube(oneMinus), points[0]),
      multiply(multiply(three, multiply(square(oneMinus), amount)), points[1])),
    add(multiply(multiply(three, multiply(oneMinus, square(amount))), points[2]),
      multiply(cube(amount), points[3])),
  );
}

/** One third of the cubic derivative, used to reparameterize any rational interval, including extrapolation. */
function cubicDerivativeThird(
  points: readonly [Rational, Rational, Rational, Rational],
  amount: Rational,
): Rational {
  const oneMinus = subtract(rational(1n), amount);
  return add(
    add(multiply(multiply(oneMinus, oneMinus), subtract(points[1], points[0])),
      multiply(multiply(rational(2n), multiply(oneMinus, amount)), subtract(points[2], points[1]))),
    multiply(multiply(amount, amount), subtract(points[3], points[2])),
  );
}

function slicedCubicControls(
  piece: Exclude<TemporalMapPiece, TemporalAffineMapPiece>,
  start: ExactTemporalValue,
  end: ExactTemporalValue,
  encode: (value: Rational) => ExactTemporalValue,
): readonly [ExactTemporalValue, ExactTemporalValue, ExactTemporalValue, ExactTemporalValue] {
  const targetStart = exactTemporalRational(piece.target.start);
  const targetLength = subtract(exactTemporalRational(piece.target.end), targetStart);
  const from = divide(subtract(exactTemporalRational(start), targetStart), targetLength);
  const until = divide(subtract(exactTemporalRational(end), targetStart), targetLength);
  const controls = [
    exactTemporalRational(piece.sourceAtStart),
    exactTemporalRational(piece.sourceControl1),
    exactTemporalRational(piece.sourceControl2),
    exactTemporalRational(piece.sourceAtEnd),
  ] as const;
  const span = subtract(until, from);
  const sourceStart = cubicPoint(controls, from);
  const sourceEnd = cubicPoint(controls, until);
  const selected = [
    sourceStart,
    add(sourceStart, multiply(span, cubicDerivativeThird(controls, from))),
    subtract(sourceEnd, multiply(span, cubicDerivativeThird(controls, until))),
    sourceEnd,
  ] as const;
  return [encode(selected[0]), encode(selected[1]), encode(selected[2]), encode(selected[3])];
}

/** Restrict or polynomially extrapolate one piece over an exact target range. */
export function extrapolateTemporalMapPieceRange(
  piece: TemporalMapPiece,
  range: TemporalRange,
  encodeCubicPosition = exactTemporalValue,
): TemporalMapPiece {
  assertExactTemporalValue(range.start, "Temporal piece range start");
  assertExactTemporalValue(range.end, "Temporal piece range end");
  assert(compareExactTemporalValues(range.start, range.end) < 0, "Temporal piece range must be positive.");
  if (isAffineTemporalMapPiece(piece)) {
    return {
      target: structuredClone(range),
      sourceAtStart: extrapolateTemporalAffineMapPiece(piece, range.start),
      rate: structuredClone(piece.rate),
      ...(piece.wrap === undefined ? {} : { wrap: structuredClone(piece.wrap) }),
      ...(piece.holdSide === undefined ? {} : { holdSide: piece.holdSide }),
    };
  }
  const [sourceAtStart, sourceControl1, sourceControl2, sourceAtEnd] = slicedCubicControls(
    piece,
    range.start,
    range.end,
    encodeCubicPosition,
  );
  return { target: structuredClone(range), sourceAtStart, sourceControl1, sourceControl2, sourceAtEnd };
}

/** Intersect target-local pieces with a range and rebase the surviving target coordinates to range start. */
export function sliceTemporalMapPieces(
  pieces: readonly TemporalMapPiece[],
  range: TemporalRange,
  encodeCubicPosition = exactTemporalValue,
): readonly TemporalMapPiece[] {
  assertExactTemporalValue(range.start, "Temporal piece slice start");
  assertExactTemporalValue(range.end, "Temporal piece slice end");
  assert(compareExactTemporalValues(range.start, range.end) < 0,
    "Temporal piece slice range must be positive.");
  const result: TemporalMapPiece[] = [];
  for (const piece of pieces) {
    const start = compareExactTemporalValues(piece.target.start, range.start) > 0
      ? piece.target.start : range.start;
    const end = compareExactTemporalValues(piece.target.end, range.end) < 0
      ? piece.target.end : range.end;
    if (compareExactTemporalValues(start, end) >= 0) continue;
    const target = {
      start: subtractExactTemporalValues(start, range.start),
      end: subtractExactTemporalValues(end, range.start),
    };
    result.push({ ...extrapolateTemporalMapPieceRange(piece, { start, end }, encodeCubicPosition), target });
  }
  return result;
}

function sameRange(left: TemporalRange | undefined, right: TemporalRange | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return compareExactTemporalValues(left.start, right.start) === 0
    && compareExactTemporalValues(left.end, right.end) === 0;
}

/** Merge adjacent affine pieces only when doing so preserves the exact sided relation. */
export function coalesceTemporalMapPieces(pieces: readonly TemporalMapPiece[]): readonly TemporalMapPiece[] {
  const result: TemporalMapPiece[] = [];
  for (const piece of pieces) {
    const previous = result.at(-1);
    if (previous !== undefined
      && isAffineTemporalMapPiece(previous)
      && isAffineTemporalMapPiece(piece)
      && compareExactTemporalValues(previous.target.end, piece.target.start) === 0
      && previous.rate.numerator === piece.rate.numerator
      && previous.rate.denominator === piece.rate.denominator
      && sameRange(previous.wrap, piece.wrap)
      && previous.holdSide === piece.holdSide
      && compareExactTemporalValues(
        extrapolateTemporalAffineMapPiece(previous, piece.target.start),
        piece.sourceAtStart,
      ) === 0) {
      result[result.length - 1] = {
        ...previous,
        target: { start: previous.target.start, end: piece.target.end },
      };
    } else {
      result.push(structuredClone(piece));
    }
  }
  return result;
}

function sidedPiecePosition(
  piece: TemporalMapPiece,
  target: Rational,
  sourceSide: TemporalMapSide,
): Rational {
  const position = piecePosition(piece, target);
  if (!isAffineTemporalMapPiece(piece) || piece.wrap === undefined || sourceSide !== "before"
    || compare(position, exactTemporalRational(piece.wrap.start)) !== 0) return position;
  // wrap.start/after and wrap.end/before are the two exact representatives of
  // the cyclic seam. Keeping the representative and side together avoids a
  // renderer-specific "reverse endpoint" exception.
  return exactTemporalRational(piece.wrap.end);
}

function sidedPieceValue(piece: TemporalMapPiece, target: ExactTemporalValue, side: TemporalMapSide): ExactTemporalValue {
  return exactTemporalValue(sidedPiecePosition(piece, exactTemporalRational(target), side));
}

function pieceDirection(piece: TemporalMapPiece): -1 | 0 | 1 {
  return isAffineTemporalMapPiece(piece)
    ? Math.sign(piece.rate.numerator) as -1 | 0 | 1
    : compareExactTemporalValues(piece.sourceAtStart, piece.sourceAtEnd) < 0 ? 1
      : compareExactTemporalValues(piece.sourceAtStart, piece.sourceAtEnd) > 0 ? -1 : 0;
}

function heldSide(piece: TemporalMapPiece): TemporalMapSide {
  return isAffineTemporalMapPiece(piece) ? piece.holdSide ?? "after" : "after";
}

function assertPiece(
  piece: TemporalMapPiece,
  target: LocalTemporalDomain,
  source: LocalTemporalDomain | undefined,
  previousEnd: ExactTemporalValue | undefined,
): void {
  const targetStart = exactTemporalRational(piece.target.start);
  const targetEnd = exactTemporalRational(piece.target.end);
  assert(compare(targetStart, rational(0n)) >= 0 && compare(targetStart, targetEnd) < 0
    && compare(targetEnd, exactTemporalRational(target.duration)) <= 0,
  `Temporal Map piece lies outside target domain ${target.id}.`);
  if (previousEnd !== undefined) {
    assert(compareExactTemporalValues(previousEnd, piece.target.start) <= 0,
      `Temporal Map pieces overlap in target domain ${target.id}.`);
  }
  const sourceStart = exactTemporalRational(piece.sourceAtStart);
  const sourceDuration = source === undefined ? undefined : exactTemporalRational(source.duration);
  assert(compare(sourceStart, rational(0n)) >= 0
    && (sourceDuration === undefined || compare(sourceStart, sourceDuration) <= 0),
  source === undefined
    ? "Temporal Map source position must not be negative."
    : `Temporal Map source position lies outside source domain ${source.id}.`);
  if (!isAffineTemporalMapPiece(piece)) {
    const control1 = exactTemporalRational(piece.sourceControl1);
    const control2 = exactTemporalRational(piece.sourceControl2);
    const sourceEnd = exactTemporalRational(piece.sourceAtEnd);
    for (const value of [control1, control2, sourceEnd]) {
      assert(compare(value, rational(0n)) >= 0
        && (sourceDuration === undefined || compare(value, sourceDuration) <= 0),
      source === undefined
        ? "Temporal Map cubic positions must not be negative."
        : `Temporal Map cubic position lies outside source domain ${source.id}.`);
    }
    const increasing = compare(sourceStart, control1) <= 0 && compare(control1, control2) <= 0
      && compare(control2, sourceEnd) <= 0;
    const decreasing = compare(sourceStart, control1) >= 0 && compare(control1, control2) >= 0
      && compare(control2, sourceEnd) >= 0;
    assert(increasing || decreasing,
      "Temporal Map cubic controls must be monotone; split direction changes into adjacent pieces.");
    return;
  }
  assert(Number.isSafeInteger(piece.rate.numerator), "Temporal Map rate numerator is invalid.");
  assert(Number.isSafeInteger(piece.rate.denominator) && piece.rate.denominator > 0,
    "Temporal Map rate denominator is invalid.");
  assert(piece.holdSide === undefined || (piece.rate.numerator === 0
    && (piece.holdSide === "before" || piece.holdSide === "after")), "Temporal Map hold side requires a zero rate.");
  if (piece.wrap !== undefined) {
    const wrapStart = exactTemporalRational(piece.wrap.start);
    const wrapEnd = exactTemporalRational(piece.wrap.end);
    assert(compare(wrapStart, rational(0n)) >= 0 && compare(wrapStart, wrapEnd) < 0
      && (sourceDuration === undefined || compare(wrapEnd, sourceDuration) <= 0),
    source === undefined
      ? "Temporal Map wrap must be a positive non-empty source range."
      : `Temporal Map wrap lies outside source domain ${source.id}.`);
    assert(compare(sourceStart, wrapStart) >= 0 && compare(sourceStart, wrapEnd) <= 0,
      "Temporal Map wrapped source position must begin inside its wrap range.");
    return;
  }
  const delta = subtract(targetEnd, targetStart);
  const sourceEnd = add(sourceStart, multiply(delta,
    rational(BigInt(piece.rate.numerator), BigInt(piece.rate.denominator))));
  assert(compare(sourceEnd, rational(0n)) >= 0
    && (sourceDuration === undefined || compare(sourceEnd, sourceDuration) <= 0),
  source === undefined
    ? "Temporal Map piece leaves non-negative source time."
    : `Temporal Map piece leaves source domain ${source.id}.`);
}

/** Validate target-local pieces before a concrete Source domain is necessarily available. */
export function assertTemporalMapPieces(
  pieces: readonly TemporalMapPiece[],
  target: LocalTemporalDomain,
  source?: LocalTemporalDomain,
): void {
  assertLocalTemporalDomain(target);
  if (source !== undefined) assertLocalTemporalDomain(source);
  let previousEnd: ExactTemporalValue | undefined;
  for (const piece of pieces) {
    assertPiece(piece, target, source, previousEnd);
    previousEnd = piece.target.end;
  }
}

function assertTemporalPosterize(rate: TemporalRate, label = "Temporal Map posterize"): void {
  assert(rate !== null && typeof rate === "object" && !Array.isArray(rate), `${label} must be an object.`);
  assert(Number.isSafeInteger(rate.numerator) && rate.numerator > 0, `${label}.numerator must be a positive integer.`);
  assert(Number.isSafeInteger(rate.denominator) && rate.denominator > 0, `${label}.denominator must be a positive integer.`);
}

/** Quantize a rational timestamp to a positive rational step rate (Hz) clamped to `[minBound, maxBound]`. */
export function quantizePosterizeRational(
  value: Rational,
  rate: TemporalRate | Rational,
  side: TemporalMapSide,
  minBound: Rational,
  maxBound: Rational,
): Rational {
  const rateRat = typeof rate.numerator === "bigint"
    ? rate as Rational
    : rational(BigInt(rate.numerator), BigInt(rate.denominator));
  const scaled = multiply(value, rateRat);
  let q = floorRational(scaled);
  if (scaled.numerator % scaled.denominator === 0n && side === "before") q -= 1n;
  let quantized = divide(rational(q), rateRat);
  if (compare(quantized, minBound) < 0) quantized = minBound;
  if (compare(quantized, maxBound) > 0) quantized = maxBound;
  return quantized;
}

/** Validate one self-contained target-to-source relation. */
export function assertTemporalMap(value: TemporalMap): void {
  assert(value.stages.length > 0, "Temporal Map must contain at least one stage.");
  for (const [index, stage] of value.stages.entries()) {
    assertLocalTemporalDomain(stage.target);
    assertLocalTemporalDomain(stage.source);
    const target = stage.target;
    const source = stage.source;
    if (index > 0) {
      const previous = value.stages[index - 1]!.source;
      assert(previous.id === target.id
        && compareExactTemporalValues(previous.duration, target.duration) === 0,
        "Temporal Map stages do not form one composable chain.");
    }
    if (stage.posterize !== undefined) {
      assertTemporalPosterize(stage.posterize, `Temporal Map stage ${index} posterize`);
    }
    assertTemporalMapPieces(stage.pieces, target, source);
  }
}

export function sealTemporalMap(value: TemporalMap): TemporalMap {
  assertTemporalMap(value);
  return structuredClone(value);
}

export function identityTemporalMap(domain: LocalTemporalDomain): TemporalMap {
  assertLocalTemporalDomain(domain);
  return sealTemporalMap({
    stages: [{
      target: structuredClone(domain),
      source: structuredClone(domain),
      pieces: [{
        target: { start: exactTemporalZero(), end: domain.duration },
        sourceAtStart: exactTemporalZero(),
        rate: { numerator: 1, denominator: 1 },
      }],
    }],
  });
}

export function composeTemporalMaps(first: TemporalMap, second: TemporalMap): TemporalMap {
  assertTemporalMap(first);
  assertTemporalMap(second);
  const firstSource = first.stages.at(-1)!.source;
  const secondTarget = second.stages[0]!.target;
  assert(firstSource.id === secondTarget.id,
    `Cannot compose Temporal Maps through ${firstSource.id} and ${secondTarget.id}.`);
  assert(compareExactTemporalValues(firstSource.duration, secondTarget.duration) === 0,
  `Cannot compose Temporal Maps through differently sized domain ${firstSource.id}.`);
  return {
    stages: [...structuredClone(first.stages), ...structuredClone(second.stages)],
  };
}

/**
 * Evaluate one side of an exact target position through the complete Map.
 *
 * A TemporalMap is a piecewise relation, so an unsided value at a piece or gap
 * boundary is ambiguous. Content beginning at a frame or sample boundary uses
 * `after`; an exclusive interval end uses `before`. Reverse pieces flip the
 * side at every stage. A hold selects a fixed side, defaulting to `after`.
 */
function evaluateTemporalMapCore(
  value: TemporalMap,
  targetAt: Rational,
  side: TemporalMapSide,
): RationalTemporalMapEvaluation | undefined {
  let current = targetAt;
  let sourceSide = side;
  for (const stage of value.stages) {
    const piece = stagePiece(stage, current, sourceSide);
    if (piece === undefined) return undefined;
    let evalAt = current;
    let evalSide = sourceSide;
    if (stage.posterize !== undefined) {
      evalAt = quantizePosterizeRational(
        current,
        stage.posterize,
        sourceSide,
        exactTemporalRational(piece.target.start),
        exactTemporalRational(piece.target.end),
      );
      evalSide = "after";
    }
    const direction = pieceDirection(piece);
    sourceSide = direction === 0 ? heldSide(piece)
      : direction > 0 ? evalSide
        : evalSide === "before" ? "after" : "before";
    current = sidedPiecePosition(piece, evalAt, sourceSide);
  }
  return { position: current, sourceSide };
}

function evaluateWirePosition(value: TemporalMap, targetAt: ExactTemporalValue, side: TemporalMapSide): TemporalMapEvaluation | undefined {
  const sample = evaluateTemporalMapCore(value, exactTemporalRational(targetAt), side);
  return sample === undefined ? undefined : { position: exactTemporalValue(sample.position), sourceSide: sample.sourceSide };
}

export function evaluateTemporalMap(
  value: TemporalMap,
  targetAt: ExactTemporalValue,
  side: TemporalMapSide,
): TemporalMapEvaluation | undefined {
  assertTemporalMap(value);
  return evaluateWirePosition(value, targetAt, side);
}

/**
 * Validate one immutable Map at an execution boundary and bind its evaluator.
 *
 * This is the same sided evaluation engine as `evaluateTemporalMap`; it only
 * moves structural validation out of frame/sample hot loops. Callers must not
 * mutate the readonly Map after binding it.
 */
export function createTemporalMapEvaluator(value: TemporalMap): TemporalMapEvaluator {
  assertTemporalMap(value);
  return (targetAt, side) => evaluateWirePosition(value, targetAt, side);
}

/** Bind an evaluator whose intermediate and final positions stay on the exact rational clock. */
export function createRationalTemporalMapEvaluator(value: TemporalMap): (
  targetAt: Rational, side: TemporalMapSide,
) => RationalTemporalMapEvaluation | undefined {
  assertTemporalMap(value);
  return (targetAt, side) => evaluateTemporalMapCore(value, targetAt, side);
}

/** Encode a runtime sample at the output clock if its reduced rational exceeds the wire representation. */
export function projectTemporalMapSample(
  sample: RationalTemporalMapEvaluation,
  timeBase: ExactTemporalValue["timeBase"],
): TemporalMapEvaluation {
  const { position, sourceSide } = sample;
  if (position.denominator <= BigInt(Number.MAX_SAFE_INTEGER)) return { position: exactTemporalValue(position), sourceSide };
  const ticks = divide(position, rational(BigInt(timeBase.numerator), BigInt(timeBase.denominator)));
  const floor = floorRational(ticks);
  return { position: { ticks: floor.toString(), timeBase }, sourceSide: "after" };
}

function compareMapPoints(left: TemporalMapPoint, right: TemporalMapPoint): number {
  const position = compareExactTemporalValues(left.position, right.position);
  if (position !== 0) return position;
  return left.side === right.side ? 0 : left.side === "before" ? -1 : 1;
}

/** Exact ordering of sided positions; useful to domain owners building local schedules. */
export const compareTemporalMapPoints = compareMapPoints;

function flipMapSide(side: TemporalMapSide): TemporalMapSide {
  return side === "before" ? "after" : "before";
}

function mapPoint(position: ExactTemporalValue, side: TemporalMapSide): TemporalMapPoint {
  return { position: structuredClone(position), side };
}

function mapRegion(start: TemporalMapPoint, end: TemporalMapPoint): TemporalMapRegion {
  assert(compareMapPoints(start, end) <= 0, "Temporal Map region is reversed.");
  return { start, end };
}

function intersectMapRegions(
  left: TemporalMapRegion,
  right: TemporalMapRegion,
): TemporalMapRegion | undefined {
  const start = compareMapPoints(left.start, right.start) >= 0 ? left.start : right.start;
  const end = compareMapPoints(left.end, right.end) <= 0 ? left.end : right.end;
  return compareMapPoints(start, end) <= 0 ? mapRegion(start, end) : undefined;
}

function normalizeMapRegions(regions: readonly TemporalMapRegion[]): readonly TemporalMapRegion[] {
  const sorted = [...regions].sort((left, right) => compareMapPoints(left.start, right.start)
    || compareMapPoints(left.end, right.end));
  const result: TemporalMapRegion[] = [];
  for (const region of sorted) {
    const previous = result.at(-1);
    if (previous === undefined || compareMapPoints(region.start, previous.end) > 0) {
      result.push(mapRegion(region.start, region.end));
      continue;
    }
    if (compareMapPoints(region.end, previous.end) > 0) {
      result[result.length - 1] = mapRegion(previous.start, region.end);
    }
  }
  return result;
}

function assertSameRegionSetDomain(
  left: TemporalMapRegionSet,
  right: TemporalMapRegionSet,
): void {
  assert(left.domain.id === right.domain.id
    && compareExactTemporalValues(left.domain.duration, right.domain.duration) === 0,
  `Temporal region sets belong to ${left.domain.id} and ${right.domain.id}.`);
}

/** Exact set union for two demands in the same local temporal domain. */
export function unionTemporalMapRegionSets(
  left: TemporalMapRegionSet,
  right: TemporalMapRegionSet,
): TemporalMapRegionSet {
  assertTemporalMapRegionSet(left);
  assertTemporalMapRegionSet(right);
  assertSameRegionSetDomain(left, right);
  return {
    domain: structuredClone(left.domain),
    regions: structuredClone(normalizeMapRegions([...left.regions, ...right.regions])),
  };
}

/** Exact set intersection for two demands in the same local temporal domain. */
export function intersectTemporalMapRegionSets(
  left: TemporalMapRegionSet,
  right: TemporalMapRegionSet,
): TemporalMapRegionSet {
  assertTemporalMapRegionSet(left);
  assertTemporalMapRegionSet(right);
  assertSameRegionSetDomain(left, right);
  const regions = left.regions.flatMap((leftRegion) => right.regions.flatMap((rightRegion) => {
    const overlap = intersectMapRegions(leftRegion, rightRegion);
    return overlap === undefined ? [] : [overlap];
  }));
  return {
    domain: structuredClone(left.domain),
    regions: structuredClone(normalizeMapRegions(regions)),
  };
}

type AffineBranch = {
  readonly piece: TemporalAffineMapPiece;
  readonly target: TemporalMapRegion;
};

function rawAffinePosition(piece: TemporalAffineMapPiece, target: Rational): Rational {
  const rate = rational(BigInt(piece.rate.numerator), BigInt(piece.rate.denominator));
  return add(exactTemporalRational(piece.sourceAtStart), multiply(
    subtract(target, exactTemporalRational(piece.target.start)), rate,
  ));
}

function affinePointValue(piece: TemporalAffineMapPiece, target: TemporalMapPoint): TemporalMapPoint {
  const direction = Math.sign(piece.rate.numerator) as -1 | 0 | 1;
  const sourceSide = direction === 0 ? heldSide(piece)
    : direction > 0 ? target.side : flipMapSide(target.side);
  return mapPoint(sidedPieceValue(piece, target.position, sourceSide), sourceSide);
}

function affineBranches(piece: TemporalAffineMapPiece): readonly AffineBranch[] {
  const targetStart = exactTemporalRational(piece.target.start);
  const targetEnd = exactTemporalRational(piece.target.end);
  const boundaries: Rational[] = [targetStart, targetEnd];
  if (piece.wrap !== undefined && piece.rate.numerator !== 0) {
    const wrapStart = exactTemporalRational(piece.wrap.start);
    const wrapLength = subtract(exactTemporalRational(piece.wrap.end), wrapStart);
    const rawStart = rawAffinePosition(piece, targetStart);
    const rawEnd = rawAffinePosition(piece, targetEnd);
    const low = compare(rawStart, rawEnd) <= 0 ? rawStart : rawEnd;
    const high = compare(rawStart, rawEnd) >= 0 ? rawStart : rawEnd;
    const first = ceilRational(divide(subtract(low, wrapStart), wrapLength));
    const last = floorRational(divide(subtract(high, wrapStart), wrapLength));
    const rate = rational(BigInt(piece.rate.numerator), BigInt(piece.rate.denominator));
    for (let cycle = first; cycle <= last; cycle += 1n) {
      const seamSource = add(wrapStart, multiply(wrapLength, rational(cycle)));
      const seamTarget = add(targetStart, divide(
        subtract(seamSource, exactTemporalRational(piece.sourceAtStart)), rate,
      ));
      if (compare(seamTarget, targetStart) > 0 && compare(seamTarget, targetEnd) < 0) {
        boundaries.push(seamTarget);
      }
    }
    boundaries.sort(compare);
  }
  return boundaries.slice(0, -1).map((start, index) => ({
    piece,
    target: mapRegion(
      mapPoint(exactTemporalValue(start), "after"),
      mapPoint(exactTemporalValue(boundaries[index + 1]!), "before"),
    ),
  }));
}

function branchImage(branch: AffineBranch): TemporalMapRegion {
  const left = affinePointValue(branch.piece, branch.target.start);
  const right = affinePointValue(branch.piece, branch.target.end);
  return compareMapPoints(left, right) <= 0 ? mapRegion(left, right) : mapRegion(right, left);
}

function pointInsideRegion(point: TemporalMapPoint, region: TemporalMapRegion): boolean {
  return compareMapPoints(point, region.start) >= 0 && compareMapPoints(point, region.end) <= 0;
}

function inverseAffineBranchPoint(branch: AffineBranch, source: TemporalMapPoint): TemporalMapPoint {
  const piece = branch.piece;
  const rate = rational(BigInt(piece.rate.numerator), BigInt(piece.rate.denominator));
  assert(rate.numerator !== 0n, "A held Temporal Map branch has no point inverse.");
  const sourcePosition = exactTemporalRational(source.position);
  const candidates: Rational[] = [];
  if (piece.wrap === undefined) {
    candidates.push(sourcePosition);
  } else {
    const wrapStart = exactTemporalRational(piece.wrap.start);
    const wrapLength = subtract(exactTemporalRational(piece.wrap.end), wrapStart);
    const rawStart = rawAffinePosition(piece, exactTemporalRational(branch.target.start.position));
    const approximateCycle = floorRational(divide(subtract(rawStart, sourcePosition), wrapLength));
    for (let offset = -1n; offset <= 2n; offset += 1n) {
      candidates.push(add(sourcePosition, multiply(wrapLength, rational(approximateCycle + offset))));
    }
  }
  for (const rawSource of candidates) {
    const target = add(exactTemporalRational(piece.target.start), divide(
      subtract(rawSource, exactTemporalRational(piece.sourceAtStart)), rate,
    ));
    const result = mapPoint(exactTemporalValue(target),
      piece.rate.numerator > 0 ? source.side : flipMapSide(source.side));
    if (!pointInsideRegion(result, branch.target)) continue;
    const evaluated = affinePointValue(piece, result);
    if (compareMapPoints(evaluated, source) === 0) return result;
  }
  throw new Error("Temporal Map affine branch inverse is internally inconsistent.");
}

function affineBranchPreimage(
  branch: AffineBranch,
  source: TemporalMapRegion,
): TemporalMapRegion | undefined {
  const piece = branch.piece;
  if (piece.rate.numerator === 0) {
    const held = affinePointValue(piece, branch.target.start);
    return pointInsideRegion(held, source) ? branch.target : undefined;
  }
  const overlap = intersectMapRegions(branchImage(branch), source);
  if (overlap === undefined) return undefined;
  const left = inverseAffineBranchPoint(branch, overlap.start);
  const right = inverseAffineBranchPoint(branch, overlap.end);
  return compareMapPoints(left, right) <= 0 ? mapRegion(left, right) : mapRegion(right, left);
}

function pieceImage(piece: TemporalMapPiece): TemporalMapRegion {
  const direction = pieceDirection(piece);
  const start = mapPoint(piece.target.start, "after");
  const end = mapPoint(piece.target.end, "before");
  const left = mapPoint(sidedPieceValue(piece, start.position,
    direction === 0 ? heldSide(piece) : direction > 0 ? start.side : flipMapSide(start.side)),
  direction === 0 ? heldSide(piece) : direction > 0 ? start.side : flipMapSide(start.side));
  const right = mapPoint(sidedPieceValue(piece, end.position,
    direction === 0 ? heldSide(piece) : direction > 0 ? end.side : flipMapSide(end.side)),
  direction === 0 ? heldSide(piece) : direction > 0 ? end.side : flipMapSide(end.side));
  return compareMapPoints(left, right) <= 0 ? mapRegion(left, right) : mapRegion(right, left);
}

function expandPosterizeTarget(
  stage: TemporalMapStage,
  clampStart: ExactTemporalValue,
  clampEnd: ExactTemporalValue,
  overlap: TemporalMapRegion,
): TemporalMapRegion {
  if (stage.posterize === undefined) return overlap;
  const qStart = quantizePosterizeRational(
    exactTemporalRational(overlap.start.position),
    stage.posterize,
    overlap.start.side,
    exactTemporalRational(clampStart),
    exactTemporalRational(clampEnd),
  );
  const start = mapPoint(exactTemporalValue(qStart), "after");
  return compareMapPoints(start, overlap.start) < 0 ? mapRegion(start, overlap.end) : overlap;
}

function stageImage(
  stage: TemporalMapStage,
  target: readonly TemporalMapRegion[],
): readonly TemporalMapRegion[] {
  const results: TemporalMapRegion[] = [];
  for (const piece of stage.pieces) {
    if (isAffineTemporalMapPiece(piece)) {
      for (const branch of affineBranches(piece)) for (const region of target) {
        const rawOverlap = intersectMapRegions(branch.target, region);
        if (rawOverlap === undefined) continue;
        const overlap = expandPosterizeTarget(
          stage,
          branch.target.start.position,
          branch.target.end.position,
          rawOverlap,
        );
        const left = affinePointValue(piece, overlap.start);
        const right = affinePointValue(piece, overlap.end);
        results.push(compareMapPoints(left, right) <= 0
          ? mapRegion(left, right) : mapRegion(right, left));
      }
      continue;
    }
    const pieceTarget = mapRegion(
      mapPoint(piece.target.start, "after"),
      mapPoint(piece.target.end, "before"),
    );
    for (const region of target) {
      const rawOverlap = intersectMapRegions(pieceTarget, region);
      if (rawOverlap === undefined) continue;
      const overlap = expandPosterizeTarget(stage, piece.target.start, piece.target.end, rawOverlap);
      const direction = pieceDirection(piece);
      const sourcePoint = (point: TemporalMapPoint): TemporalMapPoint => {
        const sourceSide = direction === 0 ? heldSide(piece)
          : direction > 0 ? point.side : flipMapSide(point.side);
        return mapPoint(sidedPieceValue(piece, point.position, sourceSide), sourceSide);
      };
      const left = sourcePoint(overlap.start);
      const right = sourcePoint(overlap.end);
      results.push(compareMapPoints(left, right) <= 0
        ? mapRegion(left, right) : mapRegion(right, left));
    }
  }
  return normalizeMapRegions(results);
}

/**
 * Return the complete exact forward image of a target demand through a Map.
 *
 * Unlike point sampling, this preserves gaps, cuts, reverse pieces, holds,
 * wraps and composed stages. It is the temporal primitive used by execution
 * planners to ask a Source for only the regions consumed by an occurrence.
 */
export function imageTemporalMapRegions(
  value: TemporalMap,
  target: TemporalMapRegionSet,
): TemporalMapRegionSet {
  assertTemporalMap(value);
  assertTemporalMapRegionSet(target);
  const targetDomain = value.stages[0]!.target;
  assert(target.domain.id === targetDomain.id
    && compareExactTemporalValues(target.domain.duration, targetDomain.duration) === 0,
  `Temporal Map region set belongs to ${target.domain.id}, not target domain ${targetDomain.id}.`);
  let regions: readonly TemporalMapRegion[] = target.regions;
  for (const stage of value.stages) regions = stageImage(stage, regions);
  return {
    domain: structuredClone(value.stages.at(-1)!.source),
    regions: structuredClone(regions),
  };
}

function posterizePreimageRegions(
  stage: TemporalMapStage,
  piece: TemporalMapPiece,
  rawRegions: readonly TemporalMapRegion[],
): readonly TemporalMapRegion[] {
  if (stage.posterize === undefined || rawRegions.length === 0) return rawRegions;
  const rateRat = rational(BigInt(stage.posterize.numerator), BigInt(stage.posterize.denominator));
  const minBound = exactTemporalRational(piece.target.start);
  const maxBound = exactTemporalRational(piece.target.end);
  const qFirst = floorRational(multiply(minBound, rateRat));
  const qLast = ceilRational(multiply(maxBound, rateRat)) - 1n;
  if (qLast < qFirst) return [];
  const expanded: TemporalMapRegion[] = [];
  const minPoint = mapPoint(piece.target.start, "after");
  const clampEnd = (qNext: bigint): ExactTemporalValue => {
    const candidate = divide(rational(qNext), rateRat);
    return compare(candidate, maxBound) < 0 ? exactTemporalValue(candidate) : piece.target.end;
  };
  for (const region of rawRegions) {
    if (pointInsideRegion(minPoint, region)) {
      expanded.push(mapRegion(minPoint, mapPoint(clampEnd(qFirst + 1n), "before")));
    }
    const a = exactTemporalRational(region.start.position);
    const b = exactTemporalRational(region.end.position);
    const qStartRaw = ceilRational(multiply(a, rateRat));
    const qEndRaw = region.end.side === "after"
      ? floorRational(multiply(b, rateRat))
      : ceilRational(multiply(b, rateRat)) - 1n;
    const qLo = qStartRaw > qFirst + 1n ? qStartRaw : qFirst + 1n;
    const qHi = qEndRaw < qLast ? qEndRaw : qLast;
    if (qLo <= qHi) {
      expanded.push(mapRegion(
        mapPoint(exactTemporalValue(divide(rational(qLo), rateRat)), "after"),
        mapPoint(clampEnd(qHi + 1n), "before"),
      ));
    }
  }
  return expanded;
}

function stagePreimage(
  stage: TemporalMapStage,
  source: readonly TemporalMapRegion[],
): readonly TemporalMapRegion[] {
  const results: TemporalMapRegion[] = [];
  for (const piece of stage.pieces) {
    const pieceResults: TemporalMapRegion[] = [];
    if (isAffineTemporalMapPiece(piece)) {
      for (const branch of affineBranches(piece)) for (const region of source) {
        const inverse = affineBranchPreimage(branch, region);
        if (inverse !== undefined) pieceResults.push(inverse);
      }
      results.push(...posterizePreimageRegions(stage, piece, normalizeMapRegions(pieceResults)));
      continue;
    }
    const image = pieceImage(piece);
    const intersects = source.some((region) => intersectMapRegions(image, region) !== undefined);
    if (pieceDirection(piece) === 0) {
      const held = mapPoint(piece.sourceAtStart, heldSide(piece));
      if (source.some((region) => pointInsideRegion(held, region))) {
        pieceResults.push(mapRegion(mapPoint(piece.target.start, "after"), mapPoint(piece.target.end, "before")));
      }
    } else if (intersects) {
      throw new Error("Exact Temporal Map preimage does not approximate cubic roots; split or resolve the curve before inversion.");
    }
    results.push(...posterizePreimageRegions(stage, piece, normalizeMapRegions(pieceResults)));
  }
  return normalizeMapRegions(results);
}

function assertMapPointInDomain(point: TemporalMapPoint, domain: LocalTemporalDomain): void {
  const position = exactTemporalRational(point.position);
  assert(compare(position, rational(0n)) >= 0
    && compare(position, exactTemporalRational(domain.duration)) <= 0,
  `Temporal Map preimage query lies outside source domain ${domain.id}.`);
}

/**
 * Return the complete exact target set whose forward image lies in `source`.
 *
 * This is a bounded set-valued preimage, not a second serialized Map and not a
 * nearest-match policy. It preserves cuts, gaps, reverse direction, holds,
 * loops and every stage in the supplied Map. A point query is written as a
 * region whose start and end are the same sided point.
 *
 * Non-constant cubic position pieces are rejected when the query intersects
 * them: their exact roots are not generally rational, so silently sampling or
 * applying an epsilon would contradict this package's exact-time contract.
 */
export function preimageTemporalMap(
  value: TemporalMap,
  source: TemporalMapRegion,
): TemporalMapPreimage {
  assertTemporalMap(value);
  const sourceDomain = value.stages.at(-1)!.source;
  assertMapPointInDomain(source.start, sourceDomain);
  assertMapPointInDomain(source.end, sourceDomain);
  assert(compareMapPoints(source.start, source.end) <= 0, "Temporal Map preimage query is reversed.");
  let regions: readonly TemporalMapRegion[] = [mapRegion(source.start, source.end)];
  for (let index = value.stages.length - 1; index >= 0 && regions.length > 0; index -= 1) {
    regions = stagePreimage(value.stages[index]!, regions);
  }
  return {
    domain: structuredClone(value.stages[0]!.target),
    regions: structuredClone(regions),
  };
}

export function preimageTemporalMapRegions(
  value: TemporalMap,
  source: TemporalMapRegionSet,
): TemporalMapRegionSet {
  assertTemporalMap(value);
  assertTemporalMapRegionSet(source);
  const sourceDomain = value.stages.at(-1)!.source;
  assert(source.domain.id === sourceDomain.id
    && compareExactTemporalValues(source.domain.duration, sourceDomain.duration) === 0,
  `Temporal Map region set belongs to ${source.domain.id}, not source domain ${sourceDomain.id}.`);
  let regions: readonly TemporalMapRegion[] = source.regions;
  for (let index = value.stages.length - 1; index >= 0 && regions.length > 0; index -= 1) {
    regions = stagePreimage(value.stages[index]!, regions);
  }
  return {
    domain: structuredClone(value.stages[0]!.target),
    regions: structuredClone(regions),
  };
}

export function temporalMapPointRegion(point: TemporalMapPoint): TemporalMapRegion {
  assertTemporalMapPoint(point);
  return { start: structuredClone(point), end: structuredClone(point) };
}

export function temporalMapPointRegionSet(
  domain: LocalTemporalDomain,
  point: TemporalMapPoint,
): TemporalMapRegionSet {
  assertLocalTemporalDomain(domain);
  assertTemporalMapPoint(point);
  assertMapPointInDomain(point, domain);
  return {
    domain: structuredClone(domain),
    regions: [temporalMapPointRegion(point)],
  };
}

export function uniqueTemporalMapPreimagePoint(value: TemporalMapPreimage): TemporalMapPoint {
  assertTemporalMapPreimage(value);
  assert(value.regions.length === 1, value.regions.length === 0
    ? "Temporal Map preimage has no solution; exactly one point is required."
    : `Temporal Map preimage has ${value.regions.length} regions; exactly one point is required.`);
  const [region] = value.regions;
  assert(compareMapPoints(region!.start, region!.end) === 0,
    "Temporal Map preimage is a region; exactly one point is required.");
  return structuredClone(region!.start);
}

export const uniqueTemporalMapRegionSetPoint = uniqueTemporalMapPreimagePoint;

type StructuralRegion =
  | { readonly kind: "range"; readonly start: ExactTemporalValue; readonly end: ExactTemporalValue }
  | { readonly kind: "point"; readonly at: ExactTemporalValue };

function overlappingPieces(stage: TemporalMapStage, region: StructuralRegion): readonly {
  readonly piece: TemporalMapPiece;
  readonly start: ExactTemporalValue;
  readonly end: ExactTemporalValue;
}[] {
  if (region.kind === "point") {
    const at = exactTemporalRational(region.at);
    const pieces = [stagePiece(stage, at, "before"), stagePiece(stage, at, "after")]
      .filter((piece, index, all): piece is TemporalMapPiece => piece !== undefined && all.indexOf(piece) === index);
    return pieces.map((piece) => ({ piece, start: region.at, end: region.at }));
  }
  return stage.pieces.flatMap((piece) => {
    if (compareExactTemporalValues(piece.target.start, region.end) >= 0
      || compareExactTemporalValues(piece.target.end, region.start) <= 0) return [];
    return [{
      piece,
      start: compareExactTemporalValues(piece.target.start, region.start) > 0
        ? piece.target.start : region.start,
      end: compareExactTemporalValues(piece.target.end, region.end) < 0
        ? piece.target.end : region.end,
    }];
  });
}

function sourceRegion(
  piece: TemporalMapPiece,
  start: ExactTemporalValue,
  end: ExactTemporalValue,
): StructuralRegion {
  if (isAffineTemporalMapPiece(piece) && piece.wrap !== undefined) {
    return { kind: "range", start: piece.wrap.start, end: piece.wrap.end };
  }
  const left = pieceValue(piece, start);
  const right = pieceValue(piece, end);
  const order = compareExactTemporalValues(left, right);
  if (order === 0) return { kind: "point", at: left };
  return order < 0
    ? { kind: "range", start: left, end: right }
    : { kind: "range", start: right, end: left };
}

function stagesMayContain(
  stages: readonly TemporalMapStage[],
  index: number,
  region: StructuralRegion,
): boolean {
  const stage = stages[index]!;
  const overlaps = overlappingPieces(stage, region);
  if (overlaps.length === 0) return false;
  if (index === stages.length - 1) return true;
  return overlaps.some(({ piece, start, end }) => {
    let effectiveStart = start;
    if (stage.posterize !== undefined) {
      const qStart = quantizePosterizeRational(
        exactTemporalRational(start),
        stage.posterize,
        "after",
        exactTemporalRational(piece.target.start),
        exactTemporalRational(piece.target.end),
      );
      const quantized = exactTemporalValue(qStart);
      if (compareExactTemporalValues(quantized, start) < 0) effectiveStart = quantized;
    }
    return stagesMayContain(stages, index + 1, sourceRegion(piece, effectiveStart, end));
  });
}

/**
 * Conservatively answer whether any content relation crosses a target interval.
 *
 * This walks piece support and source envelopes; it never samples a frame or audio grid. Wrapped
 * pieces deliberately propagate their complete wrap interval, so `true` may prepare more source
 * data than a particular discrete clock reads, while `false` proves the whole interval is a gap.
 */
export function temporalMapMayContain(value: TemporalMap, target: TemporalRange): boolean {
  assertTemporalMap(value);
  if (compareExactTemporalValues(target.start, target.end) >= 0) return false;
  return stagesMayContain(value.stages, 0, { kind: "range", start: target.start, end: target.end });
}
