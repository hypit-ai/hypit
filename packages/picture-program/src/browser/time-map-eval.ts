import {
  compareRational,
  multiplyRational,
  rational,
  rationalToNumber,
  type ExactTemporalValue,
  type Rational,
} from "@hypit/temporal/algebra";
import type { SampleInstant } from "../temporal-footprint.js";
import {
  evaluatePictureTimeMap,
  evaluatePictureTimeMapVelocity,
  projectRationalToExact,
  type PictureTimeMap,
} from "../time-map.js";

/** Browser compositor clock adapter over the shared compiled `PictureTimeMap` evaluator. */

export { projectRationalToExact };

const ZERO_RATIONAL: Rational = rational(0n, 1n);

export type TimeMapEvalResult = {
  readonly pos: Rational;
  readonly side: "before" | "after";
  readonly exact?: ExactTemporalValue;
};

export function evalCompiledTimeMap(
  map: PictureTimeMap,
  targetRat: Rational,
  side: "before" | "after" = "after",
): TimeMapEvalResult | null {
  const res = evaluatePictureTimeMap(map, targetRat, side);
  if (res === undefined) return null;
  return {
    pos: res.position,
    side: res.sourceSide,
    ...(res.exact === undefined ? {} : { exact: res.exact }),
  };
}

export function evalCompiledTimeMapVelocity(
  map: PictureTimeMap,
  targetRat: Rational,
  side: "before" | "after" = "after",
): number {
  return evaluatePictureTimeMapVelocity(map, targetRat, side);
}

export type TimeMapClockDeps = {
  readonly getFrameRate: () => { readonly numerator: number; readonly denominator: number };
  readonly getTimeMaps: () => readonly PictureTimeMap[];
};

export type TimeMapEvaluator = {
  programmeFrameRatToTimeRat(pfRat: Rational): Rational;
  evalTimeMapAtInstant(
    map: PictureTimeMap | undefined,
    instant: SampleInstant,
    fallback?: SampleInstant,
  ): TimeMapEvalResult | null;
  evalTimeMapAtProgrammeFrameRat(
    map: PictureTimeMap | undefined,
    pfRat: Rational,
    fallbackPfRat?: Rational,
  ): TimeMapEvalResult | null;
  controlPosition(
    controls: Readonly<Record<string, number>> | undefined,
    name: string,
    instant: SampleInstant,
  ): ExactTemporalValue | undefined;
  readControlTimeRat(
    controls: Readonly<Record<string, number>> | undefined,
    name: string,
    instant: SampleInstant,
  ): Rational;
  readSourceTimeExact(
    sourceTimeIndex: number | undefined,
    instant: SampleInstant,
    fallback?: SampleInstant,
  ): ExactTemporalValue | null;
  readSourceTimeSec(
    sourceTimeIndex: number | undefined,
    instant: SampleInstant,
    fallback?: SampleInstant,
  ): number | null;
  evalTimeMapVelocityAtInstant(
    map: PictureTimeMap | undefined,
    instant: SampleInstant,
  ): number | null;
  readSourceTimeVelocity(
    sourceTimeIndex: number | undefined,
    instant: SampleInstant,
  ): number | null;
};

export function createTimeMapEvaluator(deps: TimeMapClockDeps): TimeMapEvaluator {
  function programmeFrameRatToTimeRat(pfRat: Rational): Rational {
    const frameRate = deps.getFrameRate();
    const dtRat = rational(BigInt(frameRate.denominator), BigInt(frameRate.numerator));
    return multiplyRational(pfRat, dtRat);
  }

  function evalTimeMapAtProgrammeFrameRat(
    map: PictureTimeMap | undefined,
    pfRat: Rational,
    fallbackPfRat?: Rational,
  ): TimeMapEvalResult | null {
    if (!map) return null;
    const hit = evalCompiledTimeMap(map, programmeFrameRatToTimeRat(pfRat), "after");
    if (hit !== null) return hit;
    if (fallbackPfRat !== undefined && compareRational(fallbackPfRat, pfRat) !== 0) {
      return evalCompiledTimeMap(map, programmeFrameRatToTimeRat(fallbackPfRat), "after");
    }
    return null;
  }

  function evalTimeMapAtInstant(
    map: PictureTimeMap | undefined,
    instant: SampleInstant,
    fallback?: SampleInstant,
  ): TimeMapEvalResult | null {
    if (!map) return null;
    const primaryTimeRat = instant.timeRat;
    const hit = evalCompiledTimeMap(map, primaryTimeRat, "after");
    if (hit !== null) return hit;
    let fallbackTimeRat: Rational | undefined;
    if (fallback !== undefined) {
      fallbackTimeRat = fallback.timeRat;
    } else if (instant.shutterHost !== undefined) {
      fallbackTimeRat = instant.shutterHost.timeRat;
    } else if (instant.progFrameRat.denominator !== 1n) {
      fallbackTimeRat = programmeFrameRatToTimeRat(rational(BigInt(Math.round(instant.progFrame))));
    }
    if (fallbackTimeRat !== undefined && compareRational(fallbackTimeRat, primaryTimeRat) !== 0) {
      return evalCompiledTimeMap(map, fallbackTimeRat, "after");
    }
    return null;
  }

  function controlPosition(
    controls: Readonly<Record<string, number>> | undefined,
    name: string,
    instant: SampleInstant,
  ): ExactTemporalValue | undefined {
    const index = controls?.[name];
    if (index === undefined) throw new Error("Undeclared Control " + name);
    const map = deps.getTimeMaps()[index];
    if (!map) throw new Error("Undeclared Control " + name);
    const res = evalTimeMapAtInstant(map, instant);
    if (res === null) return undefined;
    return res.exact !== undefined ? res.exact : projectRationalToExact(res.pos);
  }

  function readControlTimeRat(
    controls: Readonly<Record<string, number>> | undefined,
    name: string,
    instant: SampleInstant,
  ): Rational {
    const index = controls?.[name];
    const map = index === undefined ? undefined : deps.getTimeMaps()[index];
    if (map === undefined) {
      return instant.timeRat;
    }
    const res = evalTimeMapAtInstant(map, instant);
    return res === null ? ZERO_RATIONAL : res.pos;
  }

  function readSourceTimeExact(
    sourceTimeIndex: number | undefined,
    instant: SampleInstant,
    fallback?: SampleInstant,
  ): ExactTemporalValue | null {
    if (sourceTimeIndex === undefined) return null;
    const map = deps.getTimeMaps()[sourceTimeIndex];
    if (!map) return null;
    const res = evalTimeMapAtInstant(map, instant, fallback);
    if (res === null) return null;
    return res.exact !== undefined ? res.exact : projectRationalToExact(res.pos);
  }

  function readSourceTimeSec(
    sourceTimeIndex: number | undefined,
    instant: SampleInstant,
    fallback?: SampleInstant,
  ): number | null {
    if (sourceTimeIndex === undefined) return null;
    const map = deps.getTimeMaps()[sourceTimeIndex];
    if (!map) return null;
    const res = evalTimeMapAtInstant(map, instant, fallback);
    return res === null ? null : rationalToNumber(res.pos);
  }

  function evalTimeMapVelocityAtInstant(
    map: PictureTimeMap | undefined,
    instant: SampleInstant,
  ): number | null {
    if (!map) return null;
    return evaluatePictureTimeMapVelocity(map, instant.timeRat, "after");
  }

  function readSourceTimeVelocity(
    sourceTimeIndex: number | undefined,
    instant: SampleInstant,
  ): number | null {
    if (sourceTimeIndex === undefined) return null;
    const map = deps.getTimeMaps()[sourceTimeIndex];
    if (!map) return null;
    return evaluatePictureTimeMapVelocity(map, instant.timeRat, "after");
  }

  return {
    programmeFrameRatToTimeRat,
    evalTimeMapAtInstant,
    evalTimeMapAtProgrammeFrameRat,
    controlPosition,
    readControlTimeRat,
    readSourceTimeExact,
    readSourceTimeSec,
    evalTimeMapVelocityAtInstant,
    readSourceTimeVelocity,
  };
}
