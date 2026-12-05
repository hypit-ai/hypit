import type { ExactTemporalValue } from "@hypit/temporal/algebra";

export function pcmSampleIndex(value: ExactTemporalValue, rate: number): number {
  if (BigInt(value.ticks) < 0n) throw new Error("Media PCM sample address is outside the local range.");
  return pcmClockIndex(value, rate);
}

/** An authored clock can begin before the Programme, even though its visible reads cannot. */
export function pcmClockIndex(value: ExactTemporalValue, rate: number): number {
  const numerator = BigInt(value.ticks) * BigInt(value.timeBase.numerator) * BigInt(rate);
  const denominator = BigInt(value.timeBase.denominator);
  const top = 2n * numerator + denominator;
  const bottom = 2n * denominator;
  const sample = Number(top / bottom - (top < 0n && top % bottom !== 0n ? 1n : 0n));
  if (!Number.isSafeInteger(sample)) {
    throw new Error("Media PCM sample address is outside the local range.");
  }
  return sample;
}
