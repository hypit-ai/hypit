import type { NleTimelineScene } from "../surface/projection-types.js";
import { compareExactTemporalValues, exactTemporalZero, exactTemporalFrameCount, exactTemporalRational, type ExactTemporalValue, type TemporalRate } from "@hypit/temporal/algebra";

export function studioFramePosition(value: ExactTemporalValue, rate: TemporalRate): number {
  const { numerator, denominator } = exactTemporalRational(value);
  return Number(numerator * BigInt(rate.numerator)) / Number(denominator * BigInt(rate.denominator));
}

export function studioFrameTime(frame: number, rate: TemporalRate): ExactTemporalValue {
  if (!Number.isSafeInteger(frame)) throw new Error("NLE Studio frame must be a safe integer.");
  return { ticks: String(BigInt(frame) * BigInt(rate.denominator)), timeBase: { numerator: 1, denominator: rate.numerator } };
}

/** Only programmeEndFrame is a sample count. Hidden tracks may extend the
 * editable range past that boundary by an arbitrary fraction of a frame. */
export function clampStudioTime(at: ExactTemporalValue, scene: NleTimelineScene): ExactTemporalValue {
  const zero = exactTemporalZero();
  if (compareExactTemporalValues(at, zero) < 0) return zero;
  const playbackEnd = studioFrameTime(scene.programmeEndFrame, scene.editRate);
  const end = compareExactTemporalValues(scene.editEnd, playbackEnd) > 0 ? scene.editEnd : playbackEnd;
  return compareExactTemporalValues(at, end) > 0 ? end : at;
}

/** Pointer precision is a UI policy; authored snap targets retain their exact values. */
export const studioPointerTimeBase = 1_000_000;
export function studioPositionTime(position: number, rate: TemporalRate): ExactTemporalValue {
  if (Number.isSafeInteger(position)) return studioFrameTime(position, rate);
  const ticks = Math.round(position * rate.denominator / rate.numerator * studioPointerTimeBase);
  if (!Number.isSafeInteger(ticks)) throw new Error("NLE Studio pointer position exceeds the editable time range.");
  return { ticks: String(ticks), timeBase: { numerator: 1, denominator: studioPointerTimeBase } };
}

export function studioGridPosition(position: number, rate: TemporalRate, frameGrid: boolean): number {
  return frameGrid ? Math.round(position) : studioFramePosition(studioPositionTime(position, rate), rate);
}

/** Single-owner default duration (seconds) when placing untimed media (e.g. still images) on a timeline. */
export const DEFAULT_MEDIA_PLACEMENT_SECONDS = 5;

export function defaultMediaPlacementFrames(rate: TemporalRate): number {
  return Math.max(1, exactTemporalFrameCount(
    { ticks: String(DEFAULT_MEDIA_PLACEMENT_SECONDS), timeBase: { numerator: 1, denominator: 1 } },
    rate,
  ));
}

export function defaultMediaPlacementTime(rate: TemporalRate): ExactTemporalValue {
  return studioFrameTime(defaultMediaPlacementFrames(rate), rate);
}
