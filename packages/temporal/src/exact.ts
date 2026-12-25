import {
  add,
  ceilBoundary,
  ceilRational,
  compare,
  floorRational,
  modulo,
  multiply,
  rational,
  subtract,
} from "./rational.js";
import type { Rational } from "./rational.js";
import type {
  ExactTemporalValue,
  TemporalRate,
} from "./algebra-types.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** Canonical wire representation of an exact rational `[numerator, denominator]` (base-10 BigInt strings, denominator > 0). */
export type ExactRationalWire = readonly [string, string];

export function assertExactRationalWire(value: unknown, label = "ExactRationalWire"): asserts value is ExactRationalWire {
  assert(
    Array.isArray(value)
    && value.length === 2
    && typeof value[0] === "string"
    && typeof value[1] === "string"
    && /^(?:0|-?[1-9][0-9]*)$/u.test(value[0])
    && /^[1-9][0-9]*$/u.test(value[1]),
    `${label} must be an exact rational [numerator, positiveDenominator] string tuple.`,
  );
}

export function parseExactRationalWire(value: ExactRationalWire, label = "ExactRationalWire"): Rational {
  assertExactRationalWire(value, label);
  return rational(BigInt(value[0]), BigInt(value[1]));
}

export function formatExactRationalWire(value: Rational): ExactRationalWire {
  const reduced = rational(value.numerator, value.denominator);
  return [reduced.numerator.toString(), reduced.denominator.toString()];
}

export function assertExactTemporalValue(value: ExactTemporalValue, label = "ExactTemporalValue"): void {
  assert(typeof value === "object" && value !== null, `${label} must be an object.`);
  assert(/^-?(?:0|[1-9][0-9]*)$/u.test(value.ticks), `${label}.ticks must be a decimal integer string.`);
  assert(Number.isSafeInteger(value.timeBase.numerator) && value.timeBase.numerator > 0,
    `${label}.timeBase.numerator must be a positive safe integer.`);
  assert(Number.isSafeInteger(value.timeBase.denominator) && value.timeBase.denominator > 0,
    `${label}.timeBase.denominator must be a positive safe integer.`);
}

export function exactTemporalRational(value: ExactTemporalValue): Rational {
  assertExactTemporalValue(value);
  return rational(
    BigInt(value.ticks) * BigInt(value.timeBase.numerator),
    BigInt(value.timeBase.denominator),
  );
}

/** Canonical exact seconds. The denominator must remain JSON-safe after reduction. */
export function exactTemporalValue(value: Rational): ExactTemporalValue {
  const reduced = rational(value.numerator, value.denominator);
  assert(reduced.denominator <= BigInt(Number.MAX_SAFE_INTEGER),
    "Exact temporal value denominator exceeds the wire representation.");
  return {
    ticks: reduced.numerator.toString(),
    timeBase: { numerator: 1, denominator: Number(reduced.denominator) },
  };
}

/** Read a decimal or fraction in seconds without passing through floating point. */
export function parseNonnegativeRationalSeconds(text: string): Rational | undefined {
  const value = text.trim();
  const fraction = /^(\d+)\/([1-9]\d*)$/u.exec(value);
  const decimal = /^(?:(\d+)(?:\.(\d{0,15}))?|\.(\d{1,15}))$/u.exec(value);
  if (fraction === null && decimal === null) return undefined;
  const decimals = decimal?.[2] ?? decimal?.[3] ?? "";
  const seconds = fraction !== null
    ? rational(BigInt(fraction[1]!), BigInt(fraction[2]!))
    : rational(BigInt((decimal?.[1] ?? "0") + decimals), 10n ** BigInt(decimals.length));
  return seconds.denominator <= BigInt(Number.MAX_SAFE_INTEGER) ? seconds : undefined;
}

/** Keep the exact value when encodable and otherwise use the nearest point on the caller's grid. */
export function projectTemporalValue(value: Rational, denominator: number): ExactTemporalValue {
  const reduced = rational(value.numerator, value.denominator);
  if (reduced.denominator <= BigInt(Number.MAX_SAFE_INTEGER)) return exactTemporalValue(reduced);
  return exactTemporalValue(roundRationalToGrid(reduced, denominator));
}

export function roundRationalToGrid(value: Rational, denominator: number): Rational {
  assert(Number.isSafeInteger(denominator) && denominator > 0, "Temporal projection requires a positive safe denominator.");
  const grid = BigInt(denominator);
  const magnitude = value.numerator < 0n ? -value.numerator : value.numerator;
  const ticks = (2n * magnitude * grid + value.denominator) / (2n * value.denominator);
  return rational(value.numerator < 0n ? -ticks : ticks, grid);
}

export function exactTemporalZero(): ExactTemporalValue {
  return { ticks: "0", timeBase: { numerator: 1, denominator: 1 } };
}

export function compareExactTemporalValues(left: ExactTemporalValue, right: ExactTemporalValue): number {
  return compare(exactTemporalRational(left), exactTemporalRational(right));
}

export function addExactTemporalValues(left: ExactTemporalValue, right: ExactTemporalValue): ExactTemporalValue {
  return exactTemporalValue(add(exactTemporalRational(left), exactTemporalRational(right)));
}

export function subtractExactTemporalValues(left: ExactTemporalValue, right: ExactTemporalValue): ExactTemporalValue {
  return exactTemporalValue(subtract(exactTemporalRational(left), exactTemporalRational(right)));
}

/** Euclidean remainder on exact time. The result is always in [0, modulus). */
export function moduloExactTemporalValue(value: ExactTemporalValue, modulus: ExactTemporalValue): ExactTemporalValue {
  const dividend = exactTemporalRational(value);
  const divisor = exactTemporalRational(modulus);
  assert(divisor.numerator > 0n, "Exact temporal modulus must be positive.");
  return exactTemporalValue(modulo(dividend, divisor));
}

export function scaleExactTemporalValue(value: ExactTemporalValue, rate: TemporalRate): ExactTemporalValue {
  assert(Number.isSafeInteger(rate.numerator), "Temporal rate numerator must be a safe integer.");
  assert(Number.isSafeInteger(rate.denominator) && rate.denominator > 0,
    "Temporal rate denominator must be a positive safe integer.");
  return exactTemporalValue(multiply(exactTemporalRational(value), rational(
    BigInt(rate.numerator), BigInt(rate.denominator),
  )));
}

/**
 * Canonical exact-rational time-to-frame boundary conversion (`ceil` for half-open [start, end)
 * boundary / frame counts; `floor` for the containing frame index of an interior instant).
 */
export function exactTemporalFrameIndex(
  value: ExactTemporalValue | Rational,
  rate: TemporalRate,
  rounding: "ceil" | "floor" = "ceil",
): number {
  assert(Number.isSafeInteger(rate.numerator) && rate.numerator > 0
    && Number.isSafeInteger(rate.denominator) && rate.denominator > 0, "Frame rate must be a positive rational.");
  const r = "ticks" in value ? exactTemporalRational(value) : value;
  const scaled = multiply(r, rational(BigInt(rate.numerator), BigInt(rate.denominator)));
  const index = rounding === "ceil" ? ceilRational(scaled) : floorRational(scaled);
  assert(index >= BigInt(Number.MIN_SAFE_INTEGER) && index <= BigInt(Number.MAX_SAFE_INTEGER),
    "Temporal frame index exceeds safe integer range.");
  return Number(index);
}

/** Number of zero-origin frame samples covering a non-negative duration. */
export function exactTemporalFrameCount(duration: ExactTemporalValue, rate: TemporalRate): number {
  assert(Number.isSafeInteger(rate.numerator) && rate.numerator > 0
    && Number.isSafeInteger(rate.denominator) && rate.denominator > 0, "Frame rate must be a positive rational.");
  return ceilBoundary(multiply(exactTemporalRational(duration),
    rational(BigInt(rate.numerator), BigInt(rate.denominator))));
}
