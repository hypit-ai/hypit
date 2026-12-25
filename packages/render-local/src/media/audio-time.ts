import {
  addExactTemporalValues, addRational, assertTemporalMap, coalesceTemporalMapPieces, compareExactTemporalValues,
  compareRational, divideRational, exactTemporalRational, exactTemporalValue, extrapolateTemporalAffineMapPiece,
  isAffineTemporalMapPiece, multiplyRational, rational, scaleExactTemporalValue, subtractExactTemporalValues,
  subtractRational,
  type ExactTemporalValue, type Rational, type TemporalAffineMapPiece, type TemporalMap, type TemporalRange, type TemporalRate,
} from "@hypit/temporal/algebra";

const unit = { numerator: 1, denominator: 1 };
const MAX_UNFOLDED_WRAP_CYCLES = 100_000;

function floorDiv(value: Rational): bigint {
  let q = value.numerator / value.denominator;
  if (value.numerator < 0n && value.numerator % value.denominator !== 0n) q -= 1n;
  return q;
}

function ceilDiv(value: Rational): bigint {
  let q = value.numerator / value.denominator;
  if (value.numerator > 0n && value.numerator % value.denominator !== 0n) q += 1n;
  return q;
}

function multiplyRates(left: TemporalRate, right: TemporalRate): TemporalRate {
  const product = exactTemporalValue({
    numerator: BigInt(left.numerator) * BigInt(right.numerator),
    denominator: BigInt(left.denominator) * BigInt(right.denominator),
  });
  const numerator = Number(product.ticks);
  if (!Number.isSafeInteger(numerator)) throw new Error("Composed Audio rate exceeds the exact local range.");
  return { numerator, denominator: product.timeBase.denominator };
}

function intersect(left: TemporalRange, right: TemporalRange): TemporalRange | undefined {
  const start = compareExactTemporalValues(left.start, right.start) >= 0 ? left.start : right.start;
  const end = compareExactTemporalValues(left.end, right.end) <= 0 ? left.end : right.end;
  if (compareExactTemporalValues(start, end) < 0) return { start, end };
}

/** Unfold one affine piece (including cyclic `wrap`) over `target` into exact unwrapped affine pieces. */
function unfoldAffinePiece(
  piece: TemporalAffineMapPiece,
  target: TemporalRange,
): readonly TemporalAffineMapPiece[] {
  if (piece.wrap === undefined) {
    return [{
      target,
      sourceAtStart: extrapolateTemporalAffineMapPiece(piece, target.start),
      rate: piece.rate,
      ...(piece.holdSide === undefined ? {} : { holdSide: piece.holdSide }),
    }];
  }
  const w0 = exactTemporalRational(piece.wrap.start);
  const w1 = exactTemporalRational(piece.wrap.end);
  const wrapLength = subtractRational(w1, w0);
  if (wrapLength.numerator <= 0n) throw new Error("has an empty wrap range.");

  if (piece.rate.numerator === 0) {
    const raw = exactTemporalRational(piece.sourceAtStart);
    const k = floorDiv(divideRational(subtractRational(raw, w0), wrapLength));
    const wrapped = subtractRational(raw, multiplyRational(wrapLength, rational(k)));
    return [{
      target,
      sourceAtStart: exactTemporalValue(wrapped),
      rate: piece.rate,
      ...(piece.holdSide === undefined ? {} : { holdSide: piece.holdSide }),
    }];
  }

  const pieceStart = exactTemporalRational(piece.target.start);
  const t0 = exactTemporalRational(target.start);
  const t1 = exactTemporalRational(target.end);
  const rateR = rational(BigInt(piece.rate.numerator), BigInt(piece.rate.denominator));
  const rawStart = exactTemporalRational(piece.sourceAtStart);
  const u0 = addRational(rawStart, multiplyRational(subtractRational(t0, pieceStart), rateR));
  const u1 = addRational(rawStart, multiplyRational(subtractRational(t1, pieceStart), rateR));

  const out: TemporalAffineMapPiece[] = [];
  if (piece.rate.numerator > 0) {
    const kStart = floorDiv(divideRational(subtractRational(u0, w0), wrapLength));
    const kEnd = ceilDiv(divideRational(subtractRational(u1, w0), wrapLength)) - 1n;
    if (kEnd - kStart + 1n > BigInt(MAX_UNFOLDED_WRAP_CYCLES)) {
      throw new Error("exceeds the maximum supported audio wrap cycle count.");
    }
    for (let k = kStart; k <= kEnd; k += 1n) {
      const shift = multiplyRational(wrapLength, rational(k));
      const cycleLo = addRational(w0, shift);
      const cycleHi = addRational(cycleLo, wrapLength);
      const sLo = compareRational(u0, cycleLo) >= 0 ? u0 : cycleLo;
      const sHi = compareRational(u1, cycleHi) <= 0 ? u1 : cycleHi;
      if (compareRational(sLo, sHi) >= 0) continue;
      const subStart = addRational(t0, divideRational(subtractRational(sLo, u0), rateR));
      const subEnd = addRational(t0, divideRational(subtractRational(sHi, u0), rateR));
      out.push({
        target: { start: exactTemporalValue(subStart), end: exactTemporalValue(subEnd) },
        sourceAtStart: exactTemporalValue(subtractRational(sLo, shift)),
        rate: piece.rate,
      });
    }
  } else {
    const kHigh = ceilDiv(divideRational(subtractRational(u0, w0), wrapLength)) - 1n;
    const kLow = floorDiv(divideRational(subtractRational(u1, w0), wrapLength));
    if (kHigh - kLow + 1n > BigInt(MAX_UNFOLDED_WRAP_CYCLES)) {
      throw new Error("exceeds the maximum supported audio wrap cycle count.");
    }
    for (let k = kHigh; k >= kLow; k -= 1n) {
      const shift = multiplyRational(wrapLength, rational(k));
      const cycleLo = addRational(w0, shift);
      const cycleHi = addRational(cycleLo, wrapLength);
      const sHi = compareRational(u0, cycleHi) <= 0 ? u0 : cycleHi;
      const sLo = compareRational(u1, cycleLo) >= 0 ? u1 : cycleLo;
      if (compareRational(sHi, sLo) <= 0) continue;
      const subStart = addRational(t0, divideRational(subtractRational(sHi, u0), rateR));
      const subEnd = addRational(t0, divideRational(subtractRational(sLo, u0), rateR));
      out.push({
        target: { start: exactTemporalValue(subStart), end: exactTemporalValue(subEnd) },
        sourceAtStart: exactTemporalValue(subtractRational(sHi, shift)),
        rate: piece.rate,
      });
    }
  }
  return out;
}

function pullback(
  segment: TemporalAffineMapPiece,
  pieces: readonly TemporalAffineMapPiece[],
): readonly TemporalAffineMapPiece[] {
  const { rate, target, sourceAtStart } = segment;
  if (rate.numerator === 0) {
    const useBefore = segment.holdSide === "before";
    const piece = pieces.find(({ target }) => useBefore
      ? compareExactTemporalValues(sourceAtStart, target.start) > 0 && compareExactTemporalValues(sourceAtStart, target.end) <= 0
      : compareExactTemporalValues(sourceAtStart, target.start) >= 0 && compareExactTemporalValues(sourceAtStart, target.end) < 0);
    if (piece === undefined) return [];
    let mapped = extrapolateTemporalAffineMapPiece(piece, sourceAtStart);
    if (piece.wrap !== undefined) {
      const w0 = exactTemporalRational(piece.wrap.start);
      const w1 = exactTemporalRational(piece.wrap.end);
      const wrapLength = subtractRational(w1, w0);
      if (wrapLength.numerator <= 0n) throw new Error("has an empty wrap range.");
      const raw = exactTemporalRational(mapped);
      const k = floorDiv(divideRational(subtractRational(raw, w0), wrapLength));
      mapped = exactTemporalValue(subtractRational(raw, multiplyRational(wrapLength, rational(k))));
    }
    const nextHoldSide = piece.rate.numerator === 0 ? piece.holdSide : (piece.rate.numerator < 0 ? (useBefore ? "after" : "before") : segment.holdSide);
    return [{
      target,
      sourceAtStart: mapped,
      rate,
      ...(nextHoldSide === undefined ? {} : { holdSide: nextHoldSide }),
    }];
  }

  const reversed = rate.numerator < 0;
  const sourceEnd = extrapolateTemporalAffineMapPiece(segment, target.end);
  const covered = reversed ? { start: sourceEnd, end: sourceAtStart } : { start: sourceAtStart, end: sourceEnd };
  const inverse = { numerator: reversed ? -rate.denominator : rate.denominator, denominator: Math.abs(rate.numerator) };
  const toTarget = (time: ExactTemporalValue) => addExactTemporalValues(target.start,
    scaleExactTemporalValue(subtractExactTemporalValues(time, sourceAtStart), inverse));
  const result: TemporalAffineMapPiece[] = [];
  for (const piece of reversed ? [...pieces].reverse() : pieces) {
    const intersection = intersect(covered, piece.target);
    if (intersection === undefined) continue;
    const unfolded = unfoldAffinePiece(piece, intersection);
    for (const sub of reversed ? [...unfolded].reverse() : unfolded) {
      const start = reversed ? sub.target.end : sub.target.start;
      const end = reversed ? sub.target.start : sub.target.end;
      result.push({
        target: { start: toTarget(start), end: toTarget(end) },
        sourceAtStart: extrapolateTemporalAffineMapPiece(sub, start),
        rate: multiplyRates(rate, sub.rate),
      });
    }
  }
  return result;
}

/** Close the supported piecewise-affine relation (unfolding cyclic wraps) before quantizing PCM boundaries or emitting filter expressions. */
export function audioTimeSegments(map: TemporalMap, target: TemporalRange, subject: string): readonly TemporalAffineMapPiece[] {
  try {
    assertTemporalMap(map);
    let segments: readonly TemporalAffineMapPiece[] = [{ target, sourceAtStart: target.start, rate: unit }];
    for (const stage of map.stages) {
      if (stage.posterize !== undefined) {
        throw new Error("does not support posterized time maps.");
      }
      const pieces = stage.pieces.map(piece => {
        if (!isAffineTemporalMapPiece(piece)) {
          throw new Error("requires affine time pieces.");
        }
        return piece;
      });
      segments = segments.flatMap(segment => pullback(segment, pieces));
    }
    return coalesceTemporalMapPieces(segments) as readonly TemporalAffineMapPiece[];
  } catch (error) {
    throw new Error(`${subject} ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** FFmpeg's bounded tempo factors preserve pitch for positive constant-speed reads. */
export function audioTempo(numerator: number, denominator: number): string[] {
  if (numerator === denominator) return [];
  let remaining = numerator / denominator;
  const filters: string[] = [];
  while (remaining > 2) {
    filters.push("atempo=2");
    remaining /= 2;
  }
  while (remaining < 0.5) {
    filters.push("atempo=0.5");
    remaining /= 0.5;
  }
  if (remaining !== 1) filters.push(`atempo=${remaining.toPrecision(15)}`);
  return filters;
}
