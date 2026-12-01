import { compareRational, exactTemporalRational } from "@hypit/temporal";

function captionTime(value, label) {
  const base = value?.timeBase;
  if (typeof value?.ticks !== "string" || !/^(?:0|[1-9]\d*)$/u.test(value.ticks)
      || !Number.isSafeInteger(base?.numerator) || base.numerator <= 0
      || !Number.isSafeInteger(base?.denominator) || base.denominator <= 0) {
    throw new Error(`${label} requires non-negative exact time.`);
  }
  return exactTemporalRational(value);
}

export function validateCaptionSegmentTime(timing, label) {
  if (timing === null || typeof timing !== "object" || Object.keys(timing).length !== 2) {
    throw new Error(`${label} requires start and end times.`);
  }
  const start = captionTime(timing.start, `${label} start`);
  const end = captionTime(timing.end, `${label} end`);
  if (compareRational(start, end) >= 0) throw new Error(`${label} requires a positive time interval.`);
  return start;
}

/** Equal starts retain display order so the later segment wins a current-mode handoff. */
export function captionSegmentsInPlaybackOrder(segments) {
  return segments.filter(segment => segment.timing !== undefined)
    .map(segment => ({ segment, start: captionTime(segment.timing.start, "Caption segment") }))
    .sort((left, right) => compareRational(left.start, right.start))
    .map(({ segment }) => segment);
}
