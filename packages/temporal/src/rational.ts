export type Rational = {
  readonly numerator: bigint;
  readonly denominator: bigint;
};

const ZERO_RATIONAL: Rational = Object.freeze({ numerator: 0n, denominator: 1n });
const MAX_SAFE_BIGINT = 9007199254740991n;

function divisor(left: bigint, right: bigint): bigint {
  let a = left < 0n ? -left : left;
  let b = right < 0n ? -right : right;
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

export function rational(numerator: bigint, denominator = 1n): Rational {
  if (denominator === 0n) throw new Error("Temporal rational denominator must not be zero.");
  if (numerator === 0n) return ZERO_RATIONAL;
  const sign = denominator < 0n ? -1n : 1n;
  const normalizedNumerator = numerator * sign;
  const normalizedDenominator = denominator * sign;
  const gcd = divisor(normalizedNumerator, normalizedDenominator);
  return {
    numerator: normalizedNumerator / gcd,
    denominator: normalizedDenominator / gcd,
  };
}

export function add(left: Rational, right: Rational): Rational {
  return rational(
    left.numerator * right.denominator + right.numerator * left.denominator,
    left.denominator * right.denominator,
  );
}

export function subtract(left: Rational, right: Rational): Rational {
  return rational(
    left.numerator * right.denominator - right.numerator * left.denominator,
    left.denominator * right.denominator,
  );
}

export function multiply(left: Rational, right: Rational): Rational {
  return rational(left.numerator * right.numerator, left.denominator * right.denominator);
}

export function divide(left: Rational, right: Rational): Rational {
  if (right.numerator === 0n) throw new Error("Cannot divide a temporal rational by zero.");
  return rational(left.numerator * right.denominator, left.denominator * right.numerator);
}

export function compare(left: Rational, right: Rational): number {
  const difference = left.numerator * right.denominator - right.numerator * left.denominator;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

export function maximum(left: Rational, right: Rational): Rational {
  return compare(left, right) >= 0 ? left : right;
}

export function minimum(left: Rational, right: Rational): Rational {
  return compare(left, right) <= 0 ? left : right;
}

/** Nearest frame boundary; an exact half lands on the later boundary. Input must be non-negative. */
export function quantizeBoundary(value: Rational): number {
  if (value.numerator < 0n) throw new Error("Cannot quantize a negative clipped frame boundary.");
  const rounded = (value.numerator * 2n + value.denominator) / (value.denominator * 2n);
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Temporal boundary exceeds safe frame arithmetic.");
  return Number(rounded);
}

export function floorBoundary(value: Rational): number {
  if (value.numerator < 0n) throw new Error("Cannot resolve a negative temporal boundary.");
  const result = value.numerator / value.denominator;
  if (result > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Temporal boundary exceeds safe frame arithmetic.");
  return Number(result);
}

export function ceilBoundary(value: Rational): number {
  if (value.numerator < 0n) throw new Error("Cannot resolve a negative temporal boundary.");
  const result = (value.numerator + value.denominator - 1n) / value.denominator;
  if (result > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Temporal boundary exceeds safe frame arithmetic.");
  return Number(result);
}

/** Exact integer floor `floor(value)` for any signed rational. */
export function floorRational(value: Rational): bigint {
  let quotient = value.numerator / value.denominator;
  if (value.numerator < 0n && value.numerator % value.denominator !== 0n) quotient -= 1n;
  return quotient;
}

/** Exact integer ceiling `ceil(value)` for any signed rational. */
export function ceilRational(value: Rational): bigint {
  return -floorRational(rational(-value.numerator, value.denominator));
}

/** Floor quotient `floor(left / right)` in exact rational arithmetic. */
export function floorDivide(left: Rational, right: Rational): bigint {
  if (right.numerator === 0n) throw new Error("Cannot divide a temporal rational by zero.");
  let num = left.numerator * right.denominator;
  let den = left.denominator * right.numerator;
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  let q = num / den;
  if (num < 0n && num % den !== 0n) q -= 1n;
  return q;
}

/** Euclidean remainder `value - modulus * floor(value / modulus)` in `[0, modulus)`. */
export function modulo(value: Rational, modulus: Rational): Rational {
  if (modulus.numerator <= 0n) throw new Error("Temporal rational modulus must be positive.");
  const q = floorDivide(value, modulus);
  return subtract(value, rational(modulus.numerator * q, modulus.denominator));
}

/** Convert a finite decimal JavaScript number to its exact decimal rational representation. */
export function decimalToRational(value: number): Rational {
  if (!Number.isFinite(value)) throw new Error("Cannot convert a non-finite number to a temporal rational.");
  if (value === 0) return ZERO_RATIONAL;
  if (Number.isInteger(value)) return { numerator: BigInt(value), denominator: 1n };
  const neg = value < 0;
  const text = String(neg ? -value : value);
  const [mantissa, expPart] = text.split(/[eE]/u);
  const [whole, frac = ""] = mantissa!.split(".");
  const exp = (expPart !== undefined ? Number(expPart) : 0) - frac.length;
  const digits = BigInt((whole ?? "0") + frac);
  const num = (neg ? -digits : digits) * (exp >= 0 ? 10n ** BigInt(exp) : 1n);
  const den = exp < 0 ? 10n ** BigInt(-exp) : 1n;
  return rational(num, den);
}

/** Exact nearest IEEE-754 float64 conversion for an arbitrary BigInt rational (ties-to-even). */
export function rationalToNumber(value: Rational): number {
  const { numerator: n, denominator: d } = value;
  if (n === 0n) return 0;
  const neg = n < 0n;
  const an = neg ? -n : n;
  if (an <= MAX_SAFE_BIGINT && d <= MAX_SAFE_BIGINT) {
    const result = Number(an) / Number(d);
    return neg ? -result : result;
  }
  let shift = 53 - (an.toString(2).length - d.toString(2).length);
  const computeDiv = (s: number): { q: bigint; rem: bigint; denom: bigint } => {
    if (s >= 0) {
      const scaled = an << BigInt(s);
      return { q: scaled / d, rem: scaled % d, denom: d };
    }
    const denom = d << BigInt(-s);
    return { q: an / denom, rem: an % denom, denom };
  };
  let { q, rem, denom } = computeDiv(shift);
  if (q >= (1n << 53n)) {
    shift -= 1;
    ({ q, rem, denom } = computeDiv(shift));
  } else if (q < (1n << 52n)) {
    shift += 1;
    ({ q, rem, denom } = computeDiv(shift));
  }
  const twiceRem = rem << 1n;
  if (twiceRem > denom || (twiceRem === denom && (q & 1n) === 1n)) {
    q += 1n;
  }
  const result = Math.abs(shift) <= 1022
    ? Number(q) * Math.pow(2, -shift)
    : Number(q) * Math.pow(2, -(shift >> 1)) * Math.pow(2, -(shift - (shift >> 1)));
  return neg ? -result : result;
}
