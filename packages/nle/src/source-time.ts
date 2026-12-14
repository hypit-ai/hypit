import {
  addExactTemporalValues,
  assertTemporalMapPieces,
  coalesceTemporalMapPieces,
  compareExactTemporalValues,
  compareRational,
  createRationalTemporalMapEvaluator,
  exactTemporalRational,
  exactTemporalZero,
  extrapolateTemporalAffineMapPiece,
  extrapolateTemporalMapPieceRange,
  isAffineTemporalMapPiece,
  projectTemporalValue,
  rational,
  roundRationalToGrid,
  sealLocalTemporalDomain,
  sealTemporalMap,
  sliceTemporalMapPieces,
  subtractExactTemporalValues,
  type ExactTemporalValue,
  type LocalTemporalDomain,
  type TemporalMap,
  type Rational,
  type TemporalMapPiece,
  type TemporalRange,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import type { NleCompositionItem, NleCompositionPictureInput, NlePictureInput, NleTimeMapping } from "./types.js";

/** Readable time of a resolved Source. Timed Sources start at zero. */
export type NleSourceTimeBounds =
  | { readonly kind: "constant" }
  | { readonly kind: "timed"; readonly duration?: ExactTemporalValue };

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const unitRate = { numerator: 1, denominator: 1 } as const;

/** Grid for edited curve coordinates that exceed the exact wire representation. */
export const nleTimeProjectionDenominator = 1_000_000_000_000;

export function projectNleTime(value: Rational): ExactTemporalValue {
  return projectTemporalValue(value, nleTimeProjectionDenominator);
}

/** Encode an exact slope, rounding only when the exact rate cannot be stored. */
export function projectNleRate(value: Rational): TemporalRate {
  const reduced = rational(value.numerator, value.denominator);
  const max = BigInt(Number.MAX_SAFE_INTEGER);
  const magnitude = reduced.numerator < 0n ? -reduced.numerator : reduced.numerator;
  if (magnitude <= max && reduced.denominator <= max) {
    return { numerator: Number(reduced.numerator), denominator: Number(reduced.denominator) };
  }
  const ceiling = (magnitude + reduced.denominator - 1n) / reduced.denominator;
  const available = max / ceiling;
  assert(available > 0n, "NLE speed exceeds the wire representation.");
  const rounded = roundRationalToGrid(reduced, Math.min(Number(available), nleTimeProjectionDenominator));
  return { numerator: Number(rounded.numerator), denominator: Number(rounded.denominator) };
}

function domain(duration: ExactTemporalValue) {
  return sealLocalTemporalDomain({ id: "nle-source-time", duration: structuredClone(duration) });
}

function assertPosterizeRate(rate: TemporalRate, label: string): void {
  assert(rate !== null && typeof rate === "object" && !Array.isArray(rate), `${label}.posterize must be an object.`);
  assert(Number.isSafeInteger(rate.numerator) && rate.numerator > 0, `${label}.posterize.numerator must be a positive integer.`);
  assert(Number.isSafeInteger(rate.denominator) && rate.denominator > 0, `${label}.posterize.denominator must be a positive integer.`);
}

export function assertNleTimeMapping(
  value: NleTimeMapping,
  duration: ExactTemporalValue,
  label = "NLE source time",
): void {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object.`);
  const keys = Object.keys(value);
  assert(
    Array.isArray(value.pieces) && keys.every(key => key === "pieces" || key === "posterize"),
    `${label} must contain only pieces and optional posterize.`,
  );
  if (value.posterize !== undefined) assertPosterizeRate(value.posterize, label);
  assertTemporalMapPieces(value.pieces, domain(duration));
}

export function nleLinearTimeMapping(
  duration: ExactTemporalValue,
  sourceAtStart: ExactTemporalValue = exactTemporalZero(),
  rate: TemporalRate = unitRate,
  wrap?: TemporalRange,
): NleTimeMapping {
  const value: NleTimeMapping = {
    pieces: [{
      target: { start: exactTemporalZero(), end: structuredClone(duration) },
      sourceAtStart: structuredClone(sourceAtStart),
      rate: structuredClone(rate),
      ...(wrap === undefined ? {} : { wrap: structuredClone(wrap) }),
    }],
  };
  assertNleTimeMapping(value, duration);
  return value;
}

type CompositionClock = Pick<NleCompositionItem, "id" | "duration" | "sourceTime" | "sourceWindow">;

export function nleCompositionTimeWindow(item: CompositionClock) {
  return item.sourceWindow ?? { start: exactTemporalZero(), duration: item.duration };
}

/** Keep the source clock untouched when an edit only changes the visible window. */
export function sliceNleCompositionTime(item: CompositionClock, range: TemporalRange) {
  const window = nleCompositionTimeWindow(item);
  const { start, duration } = window;
  const first = addExactTemporalValues(start, range.start);
  const last = addExactTemporalValues(start, range.end);
  const zero = exactTemporalZero();
  const extendsStart = compareExactTemporalValues(first, zero) < 0;
  const extendsEnd = compareExactTemporalValues(last, duration) > 0;
  if (!extendsStart && !extendsEnd) {
    return { sourceTime: item.sourceTime, sourceWindow: { ...window, start: first } };
  }
  const from = extendsStart ? first : zero;
  const to = extendsEnd ? last : duration;
  const rebase = (at: ExactTemporalValue) => extendsStart ? subtractExactTemporalValues(at, from) : at;
  const pieces: TemporalMapPiece[] = [];
  if (extendsStart) pieces.push(extension(boundaryPiece(item.sourceTime.pieces, zero, "start"), from, zero, from));
  pieces.push(...item.sourceTime.pieces.map(piece => ({ ...piece,
    target: { start: rebase(piece.target.start), end: rebase(piece.target.end) } })));
  if (extendsEnd) pieces.push(extension(boundaryPiece(item.sourceTime.pieces, duration, "end"), duration, to, from));
  return {
    sourceTime: {
      pieces,
      ...(item.sourceTime.posterize === undefined ? {} : { posterize: structuredClone(item.sourceTime.posterize) }),
    },
    sourceWindow: {
      start: rebase(first), duration: rebase(to),
      boundaries: [...(extendsStart ? [rebase(zero)] : []), ...(window.boundaries ?? []).map(rebase),
        ...(extendsEnd ? [rebase(duration)] : [])],
    },
  };
}

/** Materialize the visible map when explicitly authoring new motion. */
export function nleVisibleCompositionTime(item: CompositionClock): NleTimeMapping {
  const { start, duration } = nleCompositionTimeWindow(item);
  const end = addExactTemporalValues(start, item.duration);
  return compareExactTemporalValues(start, exactTemporalZero()) === 0 && compareExactTemporalValues(end, duration) === 0
    ? item.sourceTime : sliceNleTimeMapping(item.sourceTime, duration, { start, end });
}

/** Compose the visible window with its original motion. Only that window must be readable. */
export function nleCompositionSourceMap(item: CompositionClock, source: LocalTemporalDomain): TemporalMap {
  const window = nleCompositionTimeWindow(item);
  const end = addExactTemporalValues(window.start, item.duration);
  const local = sealLocalTemporalDomain({ id: `${item.id}:time`, duration: item.duration });
  const motion = sealLocalTemporalDomain({ id: `${item.id}:source-clock`, duration: window.duration });
  const required = nleTimeMappingRequiredDuration(item.sourceTime);
  const available = compareExactTemporalValues(required, source.duration) > 0 ? { ...source, duration: required } : source;
  const basis = {
    target: motion,
    source: available,
    pieces: item.sourceTime.pieces,
    ...(item.sourceTime.posterize === undefined ? {} : { posterize: item.sourceTime.posterize }),
  };
  const limit = exactTemporalRational(source.duration);
  for (const piece of basis.pieces) {
    const first = compareExactTemporalValues(piece.target.start, window.start) > 0 ? piece.target.start : window.start;
    const last = compareExactTemporalValues(piece.target.end, end) < 0 ? piece.target.end : end;
    if (compareExactTemporalValues(first, last) >= 0) continue;
    const upper = isAffineTemporalMapPiece(piece) ? piece.wrap?.end : undefined;
    const evaluate = createRationalTemporalMapEvaluator({ stages: [{ ...basis, pieces: [piece] }] });
    const within = upper !== undefined ? compareExactTemporalValues(upper, source.duration) <= 0
      : ([[first, "after"], [last, "before"]] as const).every(([at, side]) => {
        const sample = evaluate(exactTemporalRational(at), side);
        return sample !== undefined && compareRational(sample.position, limit) <= 0;
      });
    assert(within, `NLE Item ${item.id} source time lies outside Composition ${source.id}.`);
  }
  return sealTemporalMap({ stages: [
    { target: local, source: motion, pieces: nleLinearTimeMapping(item.duration, window.start).pieces },
    basis,
  ] });
}

function maximum(left: ExactTemporalValue, right: ExactTemporalValue): ExactTemporalValue {
  return compareExactTemporalValues(left, right) >= 0 ? left : right;
}

/** Minimum resolved Source duration required to contain every persisted source coordinate. */
export function nleTimeMappingRequiredDuration(value: NleTimeMapping): ExactTemporalValue {
  let result = exactTemporalZero();
  for (const piece of value.pieces) {
    if (isAffineTemporalMapPiece(piece)) {
      result = maximum(result, piece.sourceAtStart);
      result = maximum(result, piece.wrap?.end
        ?? extrapolateTemporalAffineMapPiece(piece, piece.target.end));
      continue;
    }
    for (const position of [
      piece.sourceAtStart,
      piece.sourceControl1,
      piece.sourceControl2,
      piece.sourceAtEnd,
    ]) result = maximum(result, position);
  }
  return structuredClone(result);
}

function shiftPiece(piece: TemporalMapPiece, delta: ExactTemporalValue): TemporalMapPiece {
  if (isAffineTemporalMapPiece(piece)) {
    return {
      ...structuredClone(piece),
      sourceAtStart: addExactTemporalValues(piece.sourceAtStart, delta),
      ...(piece.wrap === undefined ? {} : { wrap: {
        start: addExactTemporalValues(piece.wrap.start, delta),
        end: addExactTemporalValues(piece.wrap.end, delta),
      } }),
    };
  }
  return {
    ...structuredClone(piece),
    sourceAtStart: addExactTemporalValues(piece.sourceAtStart, delta),
    sourceControl1: addExactTemporalValues(piece.sourceControl1, delta),
    sourceControl2: addExactTemporalValues(piece.sourceControl2, delta),
    sourceAtEnd: addExactTemporalValues(piece.sourceAtEnd, delta),
  };
}

export function shiftNleTimeMapping(
  value: NleTimeMapping,
  duration: ExactTemporalValue,
  delta: ExactTemporalValue,
): NleTimeMapping {
  const shifted: NleTimeMapping = {
    pieces: value.pieces.map((piece) => shiftPiece(piece, delta)),
    ...(value.posterize === undefined ? {} : { posterize: structuredClone(value.posterize) }),
  };
  assertNleTimeMapping(shifted, duration);
  return shifted;
}

function boundaryPiece(
  pieces: readonly TemporalMapPiece[],
  at: ExactTemporalValue,
  edge: "start" | "end",
): TemporalMapPiece {
  const piece = edge === "start"
    ? pieces.find((candidate) => compareExactTemporalValues(candidate.target.start, at) === 0)
    : pieces.findLast((candidate) => compareExactTemporalValues(candidate.target.end, at) === 0);
  assert(piece !== undefined, `NLE source-time ${edge} boundary is a gap and cannot be extended.`);
  return piece;
}

function extension(
  piece: TemporalMapPiece,
  start: ExactTemporalValue,
  end: ExactTemporalValue,
  rebase: ExactTemporalValue,
  holdAt?: "start" | "end",
): TemporalMapPiece {
  const target = {
    start: subtractExactTemporalValues(start, rebase),
    end: subtractExactTemporalValues(end, rebase),
  };
  if (holdAt === undefined) return { ...extrapolateTemporalMapPieceRange(piece, { start, end }, projectNleTime), target };
  const sourceAtStart = holdAt === "start" ? piece.sourceAtStart
    : isAffineTemporalMapPiece(piece) ? extrapolateTemporalAffineMapPiece(piece, piece.target.end) : piece.sourceAtEnd;
  return { target, sourceAtStart, rate: { numerator: 0, denominator: 1 } };
}

/** Select an Item-local range and preserve its authored piece boundaries. */
export function sliceNleTimeMapping(
  value: NleTimeMapping,
  oldDuration: ExactTemporalValue,
  range: TemporalRange,
  holdBoundary = false,
): NleTimeMapping {
  assert(compareExactTemporalValues(range.start, range.end) < 0, "NLE source-time slice must be positive.");
  const zero = exactTemporalZero();
  const extendsStart = compareExactTemporalValues(range.start, zero) < 0;
  const extendsEnd = compareExactTemporalValues(range.end, oldDuration) > 0;
  const first = extendsStart ? boundaryPiece(value.pieces, zero, "start") : undefined;
  const last = extendsEnd ? boundaryPiece(value.pieces, oldDuration, "end") : undefined;
  const duration = subtractExactTemporalValues(range.end, range.start);
  if (!holdBoundary && (extendsStart || extendsEnd)) {
    // Extend and restrict the same polynomial in one step. A former Item edge is not a new authored knot.
    const pieces = value.pieces.flatMap(piece => {
      const start = piece === first || compareExactTemporalValues(piece.target.start, range.start) < 0
        ? range.start : piece.target.start;
      const end = piece === last || compareExactTemporalValues(piece.target.end, range.end) > 0
        ? range.end : piece.target.end;
      return compareExactTemporalValues(start, end) < 0 ? [extension(piece, start, end, range.start)] : [];
    });
    const sliced: NleTimeMapping = {
      pieces,
      ...(value.posterize === undefined ? {} : { posterize: structuredClone(value.posterize) }),
    };
    assertNleTimeMapping(sliced, duration);
    return sliced;
  }
  const pieces: TemporalMapPiece[] = [];
  if (first !== undefined) {
    const until = compareExactTemporalValues(range.end, zero) < 0 ? range.end : zero;
    if (compareExactTemporalValues(range.start, until) < 0) {
      pieces.push(extension(first, range.start, until, range.start, "start"));
    }
  }
  const retained = sliceTemporalMapPieces(value.pieces, range, projectNleTime);
  if (pieces.length > 0 && retained.length > 0) {
    pieces.push(...coalesceTemporalMapPieces([pieces.pop()!, retained[0]!]), ...retained.slice(1));
  } else {
    pieces.push(...retained);
  }
  if (last !== undefined) {
    const from = compareExactTemporalValues(range.start, oldDuration) > 0 ? range.start : oldDuration;
    if (compareExactTemporalValues(from, range.end) < 0) {
      const tail = extension(last, from, range.end, range.start, "end");
      const previous = pieces.pop();
      pieces.push(...(previous === undefined ? [tail] : coalesceTemporalMapPieces([previous, tail])));
    }
  }
  const sliced: NleTimeMapping = {
    pieces,
    ...(value.posterize === undefined ? {} : { posterize: structuredClone(value.posterize) }),
  };
  assertNleTimeMapping(sliced, duration);
  return sliced;
}

function canExtendAuxiliaryPiece(piece: TemporalMapPiece | undefined): piece is TemporalMapPiece {
  return piece !== undefined && isAffineTemporalMapPiece(piece)
    && (piece.wrap !== undefined || piece.rate.numerator === 0);
}

/**
 * Slice an auxiliary `NleTimeMapping` (for `<picture-input>` or `<mask kind="picture">`).
 * Inward slices preserve exact piece boundaries; outward extensions extrapolate only looping (`wrap`)
 * or held (`rate === 0`) boundary pieces and leave non-looping moving ends as transparent gaps.
 */
export function sliceNleAuxiliaryTimeMapping(
  value: NleTimeMapping,
  oldDuration: ExactTemporalValue,
  range: TemporalRange,
): NleTimeMapping {
  assert(compareExactTemporalValues(range.start, range.end) < 0, "NLE source-time slice must be positive.");
  const zero = exactTemporalZero();
  const duration = subtractExactTemporalValues(range.end, range.start);
  const extendsStart = compareExactTemporalValues(range.start, zero) < 0;
  const extendsEnd = compareExactTemporalValues(range.end, oldDuration) > 0;
  const firstPiece = extendsStart
    ? value.pieces.find(candidate => compareExactTemporalValues(candidate.target.start, zero) === 0)
    : undefined;
  const lastPiece = extendsEnd
    ? value.pieces.findLast(candidate => compareExactTemporalValues(candidate.target.end, oldDuration) === 0)
    : undefined;
  const extendHead = extendsStart && canExtendAuxiliaryPiece(firstPiece);
  const extendTail = extendsEnd && canExtendAuxiliaryPiece(lastPiece);

  const pieces: TemporalMapPiece[] = [];
  if (extendHead && firstPiece !== undefined) {
    const until = compareExactTemporalValues(range.end, zero) < 0 ? range.end : zero;
    if (compareExactTemporalValues(range.start, until) < 0) {
      pieces.push(extension(firstPiece, range.start, until, range.start));
    }
  }
  const retained = sliceTemporalMapPieces(value.pieces, range, projectNleTime);
  if (pieces.length > 0 && retained.length > 0) {
    pieces.push(...coalesceTemporalMapPieces([pieces.pop()!, retained[0]!]), ...retained.slice(1));
  } else {
    pieces.push(...retained);
  }
  if (extendTail && lastPiece !== undefined) {
    const from = compareExactTemporalValues(range.start, oldDuration) > 0 ? range.start : oldDuration;
    if (compareExactTemporalValues(from, range.end) < 0) {
      const tail = extension(lastPiece, from, range.end, range.start);
      const previous = pieces.pop();
      pieces.push(...(previous === undefined ? [tail] : coalesceTemporalMapPieces([previous, tail])));
    }
  }
  const sliced: NleTimeMapping = {
    pieces,
    ...(value.posterize === undefined ? {} : { posterize: structuredClone(value.posterize) }),
  };
  assertNleTimeMapping(sliced, duration);
  return sliced;
}

/** Slice one `NlePictureInput` along its host scope's `(oldDuration, range)` trim/split edit. */
export function sliceNlePictureInput(
  input: NlePictureInput,
  oldDuration: ExactTemporalValue,
  range: TemporalRange,
  idLabel = "picture-input",
): NlePictureInput {
  if (input.source === "signal") return structuredClone(input);
  const zero = exactTemporalZero();
  const extendsStart = compareExactTemporalValues(range.start, zero) < 0;
  const extendsEnd = compareExactTemporalValues(range.end, oldDuration) > 0;
  if (input.source === "composition") {
    const clock: CompositionClock = {
      id: idLabel,
      duration: oldDuration,
      sourceTime: input.sourceTime,
      ...(input.sourceWindow === undefined ? {} : { sourceWindow: input.sourceWindow }),
    };
    if (!extendsStart && !extendsEnd) {
      const sliced = sliceNleCompositionTime(clock, range);
      return { ...structuredClone(input), sourceTime: sliced.sourceTime, sourceWindow: sliced.sourceWindow };
    }
    const window = nleCompositionTimeWindow(clock);
    const first = addExactTemporalValues(window.start, range.start);
    const last = addExactTemporalValues(window.start, range.end);
    const needsHeadExt = compareExactTemporalValues(first, zero) < 0;
    const needsTailExt = compareExactTemporalValues(last, window.duration) > 0;
    const headPiece = needsHeadExt
      ? input.sourceTime.pieces.find(candidate => compareExactTemporalValues(candidate.target.start, zero) === 0)
      : undefined;
    const tailPiece = needsTailExt
      ? input.sourceTime.pieces.findLast(candidate => compareExactTemporalValues(candidate.target.end, window.duration) === 0)
      : undefined;
    if ((!needsHeadExt || canExtendAuxiliaryPiece(headPiece)) && (!needsTailExt || canExtendAuxiliaryPiece(tailPiece))) {
      const sliced = sliceNleCompositionTime(clock, range);
      return { ...structuredClone(input), sourceTime: sliced.sourceTime, sourceWindow: sliced.sourceWindow };
    }
    const visible = nleVisibleCompositionTime(clock);
    const { sourceWindow: _oldWindow, ...rest } = structuredClone(input);
    return { ...rest, sourceTime: sliceNleAuxiliaryTimeMapping(visible, oldDuration, range) };
  }
  return {
    ...structuredClone(input),
    sourceTime: sliceNleAuxiliaryTimeMapping(input.sourceTime, oldDuration, range),
  };
}

/** Compose a Composition PictureInput's visible window with its source Composition clock. */
export function nlePictureInputSourceMap(
  input: NleCompositionPictureInput,
  duration: ExactTemporalValue,
  source: LocalTemporalDomain,
  id: string,
): TemporalMap {
  return nleCompositionSourceMap({
    id,
    duration,
    sourceTime: input.sourceTime,
    ...(input.sourceWindow === undefined ? {} : { sourceWindow: input.sourceWindow }),
  }, source);
}
