import { exactTemporalRational, type ExactTemporalValue, type TemporalRate } from "@hypit/temporal/algebra";

export function studioFramePosition(value: ExactTemporalValue, rate: TemporalRate): number {
  const { numerator, denominator } = exactTemporalRational(value);
  return Number(numerator * BigInt(rate.numerator)) / Number(denominator * BigInt(rate.denominator));
}

export function studioFrameBoundary(value: ExactTemporalValue, rate: TemporalRate, ceil: boolean): number {
  const { numerator, denominator } = exactTemporalRational(value);
  const n = numerator * BigInt(rate.numerator);
  const d = denominator * BigInt(rate.denominator);
  const rem = n % d;
  return Number(n / d + (ceil && rem > 0n ? 1n : !ceil && rem < 0n ? -1n : 0n));
}

export function studioFrameTime(frame: number, rate: TemporalRate): ExactTemporalValue {
  if (!Number.isSafeInteger(frame)) throw new Error("NLE Studio frame must be a safe integer.");
  return { ticks: String(BigInt(frame) * BigInt(rate.denominator)), timeBase: { numerator: 1, denominator: rate.numerator } };
}
