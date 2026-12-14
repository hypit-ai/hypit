import {
  addRational,
  assertExactTemporalValue,
  compareRational,
  divideRational,
  exactTemporalRational,
  isAffineTemporalMapPiece,
  multiplyRational,
  rational,
  subtractRational,
  type ExactTemporalValue,
  type Rational,
  type RationalTemporalMapEvaluation,
  type TemporalMapPiece,
  type TemporalMapSide,
  type TemporalRange,
  type TemporalRate,
} from "@hypit/temporal/algebra";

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

function moduloRational(value: Rational, length: Rational): Rational {
  const scaledNumerator = value.numerator * length.denominator;
  const scaledDenominator = value.denominator * length.numerator;
  let quotient = scaledNumerator / scaledDenominator;
  if (scaledNumerator < 0n && scaledNumerator % scaledDenominator !== 0n) quotient -= 1n;
  return subtractRational(value, multiplyRational(length, rational(quotient)));
}

function stagePiece(pieces: readonly TemporalMapPiece[], target: Rational, side: TemporalMapSide): TemporalMapPiece | undefined {
  for (const candidate of pieces) {
    const start = exactTemporalRational(candidate.target.start);
    const end = exactTemporalRational(candidate.target.end);
    if (compareRational(target, start) > 0 && compareRational(target, end) < 0) return candidate;
  }
  if (side === "before") {
    for (let i = pieces.length - 1; i >= 0; i--) {
      if (compareRational(target, exactTemporalRational(pieces[i]!.target.end)) === 0) return pieces[i];
    }
    return undefined;
  }
  for (const candidate of pieces) {
    if (compareRational(target, exactTemporalRational(candidate.target.start)) === 0) return candidate;
  }
  return undefined;
}

function evaluatePiecePosition(piece: TemporalMapPiece, target: Rational, sourceSide: TemporalMapSide): Rational {
  if (!isAffineTemporalMapPiece(piece)) {
    const start = exactTemporalRational(piece.target.start);
    const length = subtractRational(exactTemporalRational(piece.target.end), start);
    const u = divideRational(subtractRational(target, start), length);
    const oneMinusU = subtractRational(rational(1n), u);
    const sq = (v: Rational) => multiplyRational(v, v);
    const cu = (v: Rational) => multiplyRational(sq(v), v);
    const three = rational(3n);
    return addRational(
      addRational(
        multiplyRational(cu(oneMinusU), exactTemporalRational(piece.sourceAtStart)),
        multiplyRational(multiplyRational(three, multiplyRational(sq(oneMinusU), u)), exactTemporalRational(piece.sourceControl1)),
      ),
      addRational(
        multiplyRational(multiplyRational(three, multiplyRational(oneMinusU, sq(u))), exactTemporalRational(piece.sourceControl2)),
        multiplyRational(cu(u), exactTemporalRational(piece.sourceAtEnd)),
      ),
    );
  }
  const delta = subtractRational(target, exactTemporalRational(piece.target.start));
  const rate = rational(BigInt(piece.rate.numerator), BigInt(piece.rate.denominator));
  let pos = addRational(exactTemporalRational(piece.sourceAtStart), multiplyRational(delta, rate));
  if (piece.wrap !== undefined) {
    const wrapStart = exactTemporalRational(piece.wrap.start);
    const wrapEnd = exactTemporalRational(piece.wrap.end);
    pos = addRational(wrapStart, moduloRational(subtractRational(pos, wrapStart), subtractRational(wrapEnd, wrapStart)));
    if (sourceSide === "before" && compareRational(pos, wrapStart) === 0) return wrapEnd;
  }
  return pos;
}

function quantizePosterizeRational(
  value: Rational,
  rate: TemporalRate,
  side: TemporalMapSide,
  minBound: Rational,
  maxBound: Rational,
): Rational {
  const rateRat = rational(BigInt(rate.numerator), BigInt(rate.denominator));
  const scaled = multiplyRational(value, rateRat);
  let q = scaled.numerator / scaled.denominator;
  const rem = scaled.numerator % scaled.denominator;
  if (rem < 0n) q -= 1n;
  else if (rem === 0n && side === "before") q -= 1n;
  let quantized = divideRational(rational(q), rateRat);
  if (compareRational(quantized, minBound) < 0) quantized = minBound;
  if (compareRational(quantized, maxBound) > 0) quantized = maxBound;
  return quantized;
}

/** Exact rational sided evaluation matching `@hypit/temporal/algebra`. */
export function evaluatePictureTimeMap(
  map: PictureTimeMap,
  targetAt: Rational,
  side: TemporalMapSide = "after",
): RationalTemporalMapEvaluation | undefined {
  if ("constant" in map) {
    return { position: exactTemporalRational(map.constant), sourceSide: "after" };
  }
  let current = targetAt;
  let sourceSide: TemporalMapSide = side;
  for (const stage of map.stages) {
    if (stage.shift !== undefined) {
      current = addRational(current, exactTemporalRational(stage.shift));
    }
    const piece = stagePiece(stage.pieces, current, sourceSide);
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
    const direction = isAffineTemporalMapPiece(piece)
      ? Math.sign(piece.rate.numerator)
      : compareRational(exactTemporalRational(piece.sourceAtEnd), exactTemporalRational(piece.sourceAtStart));
    sourceSide = direction === 0
      ? (isAffineTemporalMapPiece(piece) ? piece.holdSide ?? "after" : "after")
      : direction > 0
        ? evalSide
        : evalSide === "before" ? "after" : "before";
    current = evaluatePiecePosition(piece, evalAt, sourceSide);
  }
  return { position: current, sourceSide };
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
export function shutterAngleToRatio(angle: number): { readonly numerator: number; readonly denominator: number } {
  const [digits, exponent = "0"] = String(angle).split("e");
  const [whole, fraction = ""] = digits!.split(".");
  const power = Number(exponent) - fraction.length;
  const num = BigInt(whole! + fraction) * 10n ** BigInt(Math.max(0, power));
  const den = 10n ** BigInt(Math.max(0, -power)) * 360n;
  const reduced = rational(num, den);
  return { numerator: Number(reduced.numerator), denominator: Number(reduced.denominator) };
}
