import { multiplyRational, rational, type Rational, type TemporalRate } from "@hypit/temporal/algebra";

export type TimecodeRate = TemporalRate | number;

/** Nominal integer frames-per-second timebase for SMPTE non-drop-frame (`:ff`) timecode formatting. */
export function nominalTimecodeFps(rate: TimecodeRate): number {
  const fps = typeof rate === "number"
    ? rate
    : (rate.denominator > 0 ? rate.numerator / rate.denominator : 30);
  return Math.max(1, Math.round(fps));
}

/** Exact rational timestamp (seconds) for integer `frame` at rational `rate`. */
export function frameToRationalSeconds(frame: number, rate: TemporalRate): Rational {
  if (!(rate.numerator > 0 && rate.denominator > 0)) return rational(0n);
  return multiplyRational(
    rational(BigInt(Math.max(0, Math.floor(frame)))),
    rational(BigInt(rate.denominator), BigInt(rate.numerator)),
  );
}

/** `hh:mm:ss:ff` (or compact `mm:ss:ff` when `compactHours` is true and duration < 1h) at rational or numeric rate. */
export function formatFrameTimecode(
  frame: number,
  rate: TimecodeRate,
  options: { readonly compactHours?: boolean; readonly totalFrames?: number } = {},
): string {
  const nominal = nominalTimecodeFps(rate);
  const value = Math.max(0, Math.round(frame));
  const seconds = Math.floor(value / nominal);
  const hours = Math.floor(seconds / 3600);
  const showHours = !options.compactHours
    || hours > 0
    || (options.totalFrames !== undefined && Math.floor(Math.max(0, Math.round(options.totalFrames)) / nominal) >= 3600);
  const parts = showHours
    ? [hours, Math.floor(seconds / 60) % 60, seconds % 60, value % nominal]
    : [Math.floor(seconds / 60), seconds % 60, value % nominal];
  return parts.map(part => String(part).padStart(2, "0")).join(":");
}

/** `hh:mm:ss:ff` for a frame count at the given rational or numeric frame rate. */
export function timecode(frame: number, rate: TimecodeRate): string {
  return formatFrameTimecode(frame, rate);
}
