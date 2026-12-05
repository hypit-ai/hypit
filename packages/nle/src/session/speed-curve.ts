import { nleTimeProjectionDenominator, nleVisibleCompositionTime, projectNleRate, projectNleTime, type NleItem, type NleTimeMapping } from "../index.js";
import {
  addRational, compareExactTemporalValues, compareRational, divideRational, exactTemporalRational, exactTemporalZero,
  isAffineTemporalMapPiece, multiplyRational, rational, subtractRational,
  type ExactTemporalValue, type Rational, type TemporalMapPiece, type TemporalRate,
} from "@hypit/temporal/algebra";
import type { NleStudioSpeedCurve, NleStudioSpeedPoint } from "./protocol.js";

const compare = compareExactTemporalValues;
const zero = exactTemporalZero();
const precise = exactTemporalRational;
const third = rational(1n, 3n);
const half = rational(1n, 2n);
const three = rational(3n);
const grid = rational(1n, BigInt(nleTimeProjectionDenominator));

export function equalSpeed(left: TemporalRate, right: TemporalRate): boolean {
  return BigInt(left.numerator) * BigInt(right.denominator) === BigInt(right.numerator) * BigInt(left.denominator);
}

function rateValue(value: TemporalRate): Rational {
  return rational(BigInt(value.numerator), BigInt(value.denominator));
}

function distance(left: Rational, right: Rational): Rational {
  const difference = subtractRational(left, right);
  return { numerator: difference.numerator < 0n ? -difference.numerator : difference.numerator,
    denominator: difference.denominator };
}

type SpeedEdges = { readonly end: ExactTemporalValue; readonly firstRate: Rational; readonly lastRate: Rational; readonly duration: Rational };

function speedEdges(piece: TemporalMapPiece): SpeedEdges | undefined {
  const duration = subtractRational(precise(piece.target.end), precise(piece.target.start));
  const start = precise(piece.sourceAtStart);
  if (isAffineTemporalMapPiece(piece)) {
    if (piece.wrap !== undefined || piece.rate.numerator <= 0) return undefined;
    const speed = rateValue(piece.rate);
    const end = projectNleTime(addRational(start, multiplyRational(duration, speed)));
    return { end, firstRate: speed, lastRate: speed, duration };
  }
  const first = precise(piece.sourceControl1), second = precise(piece.sourceControl2), end = precise(piece.sourceAtEnd);
  const sourceSpan = subtractRational(end, start);
  const middle = multiplyRational(three, subtractRational(second, first));
  // Each of the four stored positions can contribute half a grid tick to the third difference.
  if (compareRational(distance(sourceSpan, middle), multiplyRational(grid, rational(4n))) > 0) return undefined;
  const slope = (span: Rational) => divideRational(multiplyRational(three, span), duration);
  const firstRate = slope(subtractRational(first, start)), lastRate = slope(subtractRational(end, second));
  if (firstRate.numerator <= 0n || lastRate.numerator <= 0n) return undefined;
  return { end: piece.sourceAtEnd, firstRate, lastRate, duration };
}

function speedJoinConnects(left: SpeedEdges, right: SpeedEdges): boolean {
  const duration = compareRational(left.duration, right.duration) <= 0 ? left.duration : right.duration;
  const speedError = multiplyRational(distance(left.lastRate, right.firstRate), duration);
  // Bound the apparent speed mismatch in source seconds over the shorter segment.
  const rounding = multiplyRational(grid, addRational(rational(6n), addRational(left.lastRate, right.firstRate)));
  return compareRational(speedError, rounding) <= 0;
}

/** Project source anchors only when the curve can be edited without changing its shape. */
export function projectSpeedCurve(item: NleItem): NleStudioSpeedCurve | undefined {
  if (item.kind !== "present" || (item.source !== "media" && item.source !== "composition")) return undefined;
  const points: NleStudioSpeedCurve["points"][number][] = [];
  let previous: SpeedEdges | undefined;
  let end = zero;
  try {
    const mapping = item.source === "composition" ? nleVisibleCompositionTime(item) : item.sourceTime;
    for (const piece of mapping.pieces) {
      const edges = speedEdges(piece);
      if (edges === undefined || compare(piece.target.start, end) !== 0) return undefined;
      if (previous !== undefined
        && (compare(piece.sourceAtStart, previous.end) !== 0 || !speedJoinConnects(previous, edges))) return undefined;
      points.push({ source: piece.sourceAtStart, rate: projectNleRate(edges.firstRate), itemTime: piece.target.start });
      previous = edges;
      end = piece.target.end;
    }
    if (previous === undefined || compare(end, item.duration) !== 0) return undefined;
    points.push({ source: previous.end, itemTime: end, rate: projectNleRate(previous.lastRate) });
  } catch {
    // Some exact maps have endpoint slopes outside the wire representation of a rate.
    return undefined;
  }
  return { start: item.start, points };
}

export function materializeSpeedCurve(points: readonly NleStudioSpeedPoint[]): {
  readonly duration: ExactTemporalValue;
  readonly time: NleTimeMapping;
} {
  if (points.length < 2) throw new Error("A speed curve requires the two Source edges.");
  for (const { rate } of points) {
    if (!Number.isSafeInteger(rate.numerator) || rate.numerator <= 0
        || !Number.isSafeInteger(rate.denominator) || rate.denominator <= 0) {
      throw new Error("Curve speed must be a positive rational.");
    }
  }
  let duration = zero;
  let elapsed = rational(0n);
  const pieces: TemporalMapPiece[] = [];
  for (let index = 1; index < points.length; index += 1) {
    const left = points[index - 1]!, right = points[index]!;
    const from = precise(left.source), to = precise(right.source);
    const sourceSpan = subtractRational(to, from);
    if (sourceSpan.numerator <= 0n) throw new Error("Speed curve points must be in increasing Source order.");
    const firstRate = rateValue(left.rate), lastRate = rateValue(right.rate);
    const length = divideRational(sourceSpan, multiplyRational(half, addRational(firstRate, lastRate)));
    elapsed = addRational(elapsed, length);
    const end = projectNleTime(elapsed);
    const target = { start: duration, end };
    if (equalSpeed(left.rate, right.rate) && compareRational(length, subtractRational(precise(end), precise(duration))) === 0) {
      pieces.push({ target, sourceAtStart: left.source, rate: left.rate });
    } else {
      const width = multiplyRational(third, length);
      pieces.push({ target, sourceAtStart: left.source, sourceAtEnd: right.source,
        sourceControl1: projectNleTime(addRational(from, multiplyRational(width, firstRate))),
        sourceControl2: projectNleTime(subtractRational(to, multiplyRational(width, lastRate))) });
    }
    duration = end;
  }
  return { duration, time: { pieces } };
}

/** Sample a new knot on the existing ramp, so inserting a point leaves the curve unchanged. */
export function speedPointAt(curve: NleStudioSpeedCurve, itemTime: ExactTemporalValue): NleStudioSpeedPoint | undefined {
  const rightIndex = curve.points.findIndex(point => compare(point.itemTime, itemTime) > 0);
  if (rightIndex <= 0) return undefined;
  const left = curve.points[rightIndex - 1]!, right = curve.points[rightIndex]!;
  const start = precise(left.itemTime);
  const elapsed = subtractRational(precise(itemTime), start);
  if (elapsed.numerator <= 0n) return undefined;
  const fraction = divideRational(elapsed, subtractRational(precise(right.itemTime), start));
  const initial = rateValue(left.rate);
  const speed = addRational(initial, multiplyRational(fraction, subtractRational(rateValue(right.rate), initial)));
  const average = multiplyRational(half, addRational(initial, speed));
  return { rate: projectNleRate(speed), source: projectNleTime(addRational(precise(left.source), multiplyRational(elapsed, average))) };
}
