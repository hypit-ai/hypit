import type { PictureFrameRate, PictureFrameSpan } from "@hypit/picture-program";
import {
  compareExactTemporalValues,
  exactTemporalZero,
  exactTemporalFrameCount,
  temporalRangeRegionSet,
  type ExactTemporalValue,
  type TemporalRange,
} from "@hypit/temporal/algebra";
import type { CompilationGraph } from "./types.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertFrameRate(value: PictureFrameRate): void {
  assert(Number.isSafeInteger(value.numerator) && value.numerator > 0
    && Number.isSafeInteger(value.denominator) && value.denominator > 0,
  "Picture frame rate is invalid.");
}

/** Exact global physical timestamp of global ProgrammeFrame `frame` (`frame * D / N`). */
export function pictureFrameTime(frame: number, rate: PictureFrameRate): ExactTemporalValue {
  assertFrameRate(rate);
  assert(Number.isSafeInteger(frame) && frame >= 0, "Picture frame is invalid.");
  return {
    ticks: String(BigInt(frame) * BigInt(rate.denominator)),
    timeBase: { numerator: 1, denominator: rate.numerator },
  };
}

/** Map a non-empty TemporalRange `[a, b)` inside `program.domain` onto the global half-open ProgrammeFrame span `[ceil(a*N/D), ceil(b*N/D))`. */
export function pictureRangeFrameSpan(
  program: CompilationGraph,
  rate: PictureFrameRate,
  range: TemporalRange = { start: exactTemporalZero(), end: structuredClone(program.domain.duration) },
): PictureFrameSpan {
  assertFrameRate(rate);
  assert(program.picture !== undefined && program.pictureDomain !== undefined,
    `Programme ${program.id} has no Picture output.`);
  temporalRangeRegionSet(program.domain, range);
  assert(compareExactTemporalValues(range.start, range.end) < 0,
    "Picture output range must be positive.");
  const totalFrames = exactTemporalFrameCount(program.domain.duration, rate);
  const startFrame = exactTemporalFrameCount(range.start, rate);
  const endFrameExclusive = Math.min(totalFrames, exactTemporalFrameCount(range.end, rate));
  assert(startFrame >= 0 && endFrameExclusive > startFrame,
    "Picture output range contains no frame samples on the selected frame rate grid.");
  return { startFrame, endFrameExclusive };
}

/** Close an invocation-selected global Picture frame span or explicit global frame subset into exact global timestamps. */
export function pictureFramePositions(
  program: CompilationGraph,
  rate: PictureFrameRate,
  span?: PictureFrameSpan,
  frames?: readonly number[],
): readonly ExactTemporalValue[] {
  assertFrameRate(rate);
  assert(program.picture !== undefined && program.pictureDomain !== undefined,
    `Programme ${program.id} has no Picture output.`);
  const totalFrames = exactTemporalFrameCount(program.domain.duration, rate);
  assert(Number.isSafeInteger(totalFrames) && totalFrames > 0, "Picture output frame count is invalid.");
  if (frames !== undefined) {
    assert(frames.length > 0 && frames.every((frame, index) => Number.isSafeInteger(frame)
      && frame >= 0 && frame < totalFrames && (index === 0 || frame > frames[index - 1]!)),
    "Picture samples require strictly increasing global frame indices inside the Programme domain.");
    return frames.map(frame => pictureFrameTime(frame, rate));
  }
  const activeSpan = span ?? { startFrame: 0, endFrameExclusive: totalFrames };
  assert(Number.isSafeInteger(activeSpan.startFrame) && Number.isSafeInteger(activeSpan.endFrameExclusive)
    && activeSpan.startFrame >= 0 && activeSpan.endFrameExclusive > activeSpan.startFrame
    && activeSpan.endFrameExclusive <= totalFrames,
  "Picture output frame span is outside the Programme domain.");
  const count = activeSpan.endFrameExclusive - activeSpan.startFrame;
  return Array.from({ length: count }, (_, idx) => pictureFrameTime(activeSpan.startFrame + idx, rate));
}
