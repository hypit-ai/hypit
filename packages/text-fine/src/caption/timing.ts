import { compareRational, exactTemporalRational } from "@hypit/temporal";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";

export type CaptionSegmentTiming = {
  readonly start: ExactTemporalValue;
  readonly end: ExactTemporalValue;
};

function captionTime(value: unknown, label: string) {
  const input = value as { readonly ticks?: unknown; readonly timeBase?: { readonly numerator?: unknown; readonly denominator?: unknown } } | null | undefined;
  const base = input?.timeBase;
  if (typeof input?.ticks !== "string" || !/^(?:0|[1-9]\d*)$/u.test(input.ticks)
      || typeof base?.numerator !== "number" || !Number.isSafeInteger(base.numerator) || base.numerator <= 0
      || typeof base?.denominator !== "number" || !Number.isSafeInteger(base.denominator) || base.denominator <= 0) {
    throw new Error(`${label} requires non-negative exact time.`);
  }
  return exactTemporalRational(input as ExactTemporalValue);
}

export function validateCaptionSegmentTime(timing: unknown, label: string): ReturnType<typeof exactTemporalRational> {
  if (timing === null || typeof timing !== "object" || Array.isArray(timing) || Object.keys(timing).length !== 2) {
    throw new Error(`${label} requires start and end times.`);
  }
  const input = timing as Readonly<Record<string, unknown>>;
  const start = captionTime(input.start, `${label} start`);
  const end = captionTime(input.end, `${label} end`);
  if (compareRational(start, end) >= 0) throw new Error(`${label} requires a positive time interval.`);
  return start;
}

/** Equal starts retain display order so the later segment wins a current-mode handoff. */
export function captionSegmentsInPlaybackOrder<T extends { readonly timing?: CaptionSegmentTiming | undefined }>(
  segments: readonly T[],
): readonly (T & { readonly timing: CaptionSegmentTiming })[] {
  return segments
    .filter((segment): segment is T & { readonly timing: CaptionSegmentTiming } => segment.timing !== undefined)
    .map(segment => ({ segment, start: captionTime(segment.timing.start, "Caption segment") }))
    .sort((left, right) => compareRational(left.start, right.start))
    .map(({ segment }) => segment);
}
