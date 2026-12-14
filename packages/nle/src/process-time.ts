import {
  compareExactTemporalValues,
  exactTemporalRational,
  exactTemporalValue,
  exactTemporalZero,
  scaleExactTemporalValue,
  sliceTemporalMapPieces,
  subtractExactTemporalValues,
  type ExactTemporalValue,
  type TemporalAffineMapPiece,
  type TemporalRange,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import { nleLinearTimeMapping, nleTimeMappingRequiredDuration, projectNleTime, sliceNleTimeMapping } from "./source-time.js";
import type { NleProcessControlTime, NleTimeMapping } from "./types.js";

type EdgeControlTime = Extract<NleProcessControlTime, { readonly edge: string }>;

export function nleProcessControlDuration(
  time: NleProcessControlTime | undefined,
  fallbackDuration: ExactTemporalValue = exactTemporalZero(),
): ExactTemporalValue {
  if (time === undefined) return fallbackDuration;
  if ("edge" in time) return time.controlDuration;
  return time.controlDuration ?? nleTimeMappingRequiredDuration(time);
}

function controlRate(time: EdgeControlTime): TemporalRate {
  const control = exactTemporalRational(time.controlDuration);
  const placement = exactTemporalRational(time.duration);
  const ratio = exactTemporalValue({
    numerator: control.numerator * placement.denominator,
    denominator: control.denominator * placement.numerator,
  });
  const numerator = Number(ratio.ticks);
  if (!Number.isSafeInteger(numerator)) throw new Error("NLE Control rate exceeds the exact rate representation.");
  return { numerator, denominator: ratio.timeBase.denominator };
}

/** Resolve visible Item-local positions into the stable Control domain. */
export function resolveNleProcessTime(
  time: NleProcessControlTime | undefined,
  itemDuration: ExactTemporalValue,
): NleTimeMapping {
  if (time === undefined) return nleLinearTimeMapping(itemDuration);
  const zero = exactTemporalZero();
  if ("pieces" in time) {
    const end = time.pieces.at(-1)?.target.end;
    return {
      pieces: end !== undefined && compareExactTemporalValues(end, itemDuration) > 0
        ? sliceTemporalMapPieces(time.pieces, { start: zero, end: itemDuration }, projectNleTime)
        : time.pieces,
      ...(time.posterize === undefined ? {} : { posterize: structuredClone(time.posterize) }),
    };
  }
  const wholeItem = compareExactTemporalValues(time.duration, itemDuration) >= 0;
  const visibleDuration = wholeItem ? itemDuration : time.duration;
  const fromStart = time.edge === "start";
  const start = fromStart ? zero : subtractExactTemporalValues(itemDuration, visibleDuration);
  const end = fromStart ? visibleDuration : itemDuration;
  const rate = controlRate(time);
  const sourceAtStart = fromStart ? zero
    : scaleExactTemporalValue(subtractExactTemporalValues(time.duration, visibleDuration), rate);
  const pieces: TemporalAffineMapPiece[] = [{ target: { start, end }, sourceAtStart, rate }];
  const hold = { numerator: 0, denominator: 1 };
  if (!wholeItem && fromStart) {
    pieces.push({ target: { start: end, end: itemDuration }, sourceAtStart: time.controlDuration, rate: hold });
  }
  if (!wholeItem && !fromStart) {
    pieces.unshift({ target: { start: zero, end: start }, sourceAtStart: zero, rate: hold });
  }
  return {
    pieces,
    ...(time.posterize === undefined ? {} : { posterize: structuredClone(time.posterize) }),
  };
}

/** Keep alignment on the fragment with its original edge and slice the other fragment's resolved curve. */
export function sliceNleProcessTime(
  time: NleProcessControlTime | undefined,
  itemDuration: ExactTemporalValue,
  range: TemporalRange,
  splitFragment?: "start" | "end",
): NleProcessControlTime | undefined {
  if (time === undefined) return undefined;
  if ("edge" in time && (splitFragment === undefined || splitFragment === time.edge)) return time;
  const authored = "pieces" in time ? time : resolveNleProcessTime(time, itemDuration);
  const end = authored.pieces.at(-1)?.target.end;
  const posterizePatch = time.posterize === undefined ? {} : { posterize: structuredClone(time.posterize) };
  if (end === undefined) {
    return time.controlDuration === undefined
      ? { pieces: [], ...posterizePatch }
      : { pieces: [], controlDuration: time.controlDuration, ...posterizePatch };
  }
  const duration = compareExactTemporalValues(end, itemDuration) > 0 ? end : itemDuration;
  const effectiveRange = compareExactTemporalValues(range.end, end) > 0 && compareExactTemporalValues(end, itemDuration) < 0
    ? { start: range.start, end } : range;
  if (compareExactTemporalValues(effectiveRange.start, effectiveRange.end) >= 0) {
    return time.controlDuration === undefined
      ? { pieces: [], ...posterizePatch }
      : { pieces: [], controlDuration: time.controlDuration, ...posterizePatch };
  }
  const mapping = sliceNleTimeMapping(
    { pieces: authored.pieces, ...posterizePatch },
    duration,
    effectiveRange,
    time.controlDuration !== undefined,
  );
  return time.controlDuration === undefined ? mapping : { ...mapping, controlDuration: time.controlDuration };
}

/** Intersect and shift an item-local Process activeRange against a trim/split window. Returns undefined if disjoint. */
export function sliceNleActiveRange(
  activeRange: TemporalRange,
  sliceRange: TemporalRange,
): TemporalRange | undefined {
  const start = compareExactTemporalValues(activeRange.start, sliceRange.start) > 0 ? activeRange.start : sliceRange.start;
  const end = compareExactTemporalValues(activeRange.end, sliceRange.end) < 0 ? activeRange.end : sliceRange.end;
  if (compareExactTemporalValues(start, end) >= 0) return undefined;
  return {
    start: subtractExactTemporalValues(start, sliceRange.start),
    end: subtractExactTemporalValues(end, sliceRange.start),
  };
}

export type NleProcessSliceWindow = {
  readonly oldDuration: ExactTemporalValue;
  readonly range: TemporalRange;
  readonly activeRange?: TemporalRange;
  readonly splitFragment?: "start" | "end";
};

/** Resolve a Process's local slicing window and shifted activeRange against an item trim/split range. Returns undefined when disjoint. */
export function sliceNleProcessWindow(
  activeRange: TemporalRange | undefined,
  itemDuration: ExactTemporalValue,
  range: TemporalRange,
  splitFragment?: "start" | "end",
): NleProcessSliceWindow | undefined {
  if (activeRange === undefined) {
    return {
      oldDuration: itemDuration,
      range,
      ...(splitFragment === undefined ? {} : { splitFragment }),
    };
  }
  const slicedRange = sliceNleActiveRange(activeRange, range);
  if (slicedRange === undefined) return undefined;
  const winStart = compareExactTemporalValues(activeRange.start, range.start) > 0 ? activeRange.start : range.start;
  const winEnd = compareExactTemporalValues(activeRange.end, range.end) < 0 ? activeRange.end : range.end;
  let procSplitFragment = splitFragment;
  if (splitFragment === "start" && compareExactTemporalValues(winEnd, activeRange.end) === 0) {
    procSplitFragment = undefined;
  } else if (splitFragment === "end" && compareExactTemporalValues(winStart, activeRange.start) === 0) {
    procSplitFragment = undefined;
  }
  return {
    oldDuration: subtractExactTemporalValues(activeRange.end, activeRange.start),
    range: {
      start: subtractExactTemporalValues(winStart, activeRange.start),
      end: subtractExactTemporalValues(winEnd, activeRange.start),
    },
    activeRange: slicedRange,
    ...(procSplitFragment === undefined ? {} : { splitFragment: procSplitFragment }),
  };
}
