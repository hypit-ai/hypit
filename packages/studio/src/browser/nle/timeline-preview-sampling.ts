import { nleCompositionSourceMap, sliceNleCompositionTime, sliceNleTimeMapping } from "@hypit/nle";
import type { NleStudioTimelineAudioPreviewSource, NleStudioTimelinePreview } from "@hypit/nle/session/protocol";
import { studioFrameTime } from "@hypit/nle/session/shared";
import {
  compareExactTemporalValues,
  createRationalTemporalMapEvaluator,
  exactTemporalRational,
  exactTemporalZero,
  isAffineTemporalMapPiece,
  projectTemporalMapSample,
  subtractExactTemporalValues,
  type ExactTemporalValue,
  type TemporalMap,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import {
  mediaSeconds,
  sampleTime,
  type PreviewSource,
} from "../shared/source-preview.js";
import type { TimelinePreviewTrim } from "@hypit/nle/timeline";

type FastAffinePiece = {
  readonly start: number;
  readonly end: number;
  readonly sourceAtStart: number;
  readonly rate: number;
};

function compileFastAffineMap(clock: TemporalMap | undefined): readonly (readonly FastAffinePiece[])[] | undefined {
  if (clock === undefined) return undefined;
  const stages: FastAffinePiece[][] = [];
  for (const stage of clock.stages) {
    if (stage.posterize !== undefined) return undefined;
    const pieces: FastAffinePiece[] = [];
    for (const piece of stage.pieces) {
      if (!isAffineTemporalMapPiece(piece) || piece.wrap !== undefined) return undefined;
      const rate = piece.rate.numerator / piece.rate.denominator;
      if (rate < 0) return undefined;
      pieces.push({
        start: mediaSeconds(piece.target.start),
        end: mediaSeconds(piece.target.end),
        sourceAtStart: mediaSeconds(piece.sourceAtStart),
        rate,
      });
    }
    stages.push(pieces);
  }
  return stages;
}

function evaluateFastAffineMap(stages: readonly (readonly FastAffinePiece[])[], targetSeconds: number): number | undefined {
  let current = targetSeconds;
  for (let s = 0; s < stages.length; s += 1) {
    const pieces = stages[s]!;
    let matched = false;
    for (let i = 0; i < pieces.length; i += 1) {
      const p = pieces[i]!;
      if (current >= p.start - 1e-9 && current < p.end - 1e-9) {
        current = p.sourceAtStart + (current - p.start) * p.rate;
        matched = true;
        break;
      }
    }
    if (!matched) return undefined;
  }
  return current;
}

function trimSourceTime(
  source: TemporalMap | undefined,
  start: ExactTemporalValue,
  trims: readonly TimelinePreviewTrim[] | undefined,
  sourceDuration: ExactTemporalValue | undefined,
) {
  let clock = source;
  for (const { edge, at } of trims ?? []) {
    const offset = subtractExactTemporalValues(at, start);
    const [stage, basis] = clock?.stages ?? [];
    if (stage !== undefined) {
      const range = edge === "start"
        ? { start: offset, end: stage.target.duration }
        : { start: exactTemporalZero(), end: offset };
      const duration = subtractExactTemporalValues(range.end, range.start);
      if (basis !== undefined) {
        const firstWindowPiece = stage.pieces[0];
        if (firstWindowPiece === undefined) {
          clock = { stages: [] };
        } else {
          const item = {
            id: stage.target.id,
            duration: stage.target.duration,
            sourceTime: {
              pieces: basis.pieces,
              ...(basis.posterize === undefined ? {} : { posterize: basis.posterize }),
            },
            sourceWindow: { start: firstWindowPiece.sourceAtStart, duration: basis.target.duration },
          };
          clock = nleCompositionSourceMap(
            { ...item, ...sliceNleCompositionTime(item, range), duration },
            { ...basis.source, duration: sourceDuration ?? basis.source.duration },
          );
        }
      } else {
        if (stage.pieces.length === 0) {
          clock = { stages: [{ ...stage, target: { ...stage.target, duration }, pieces: [] }] };
        } else {
          const sliced = sliceNleTimeMapping(
            { pieces: stage.pieces, ...(stage.posterize === undefined ? {} : { posterize: stage.posterize }) },
            stage.target.duration,
            range,
          );
          const { posterize: _prevPosterize, ...restStage } = stage;
          clock = {
            stages: [{
              ...restStage,
              target: { ...stage.target, duration },
              pieces: sliced.pieces,
              ...(sliced.posterize === undefined ? {} : { posterize: sliced.posterize }),
            }],
          };
        }
      }
    }
    if (edge === "start") start = at;
  }
  return { start, clock };
}

type WaveformSpan = {
  readonly leftPx: number;
  readonly widthPx: number;
  readonly fromSeconds: number;
  readonly toSeconds: number;
  readonly sourceAt?: (fraction: number) => number;
};

export function computeWaveformSpans(
  clock: TemporalMap,
  duration: number,
  pixelsPerSecond: number,
  fromPx: number,
  untilPx: number,
): readonly WaveformSpan[] {
  const [windowStage, basis] = clock.stages;
  if (windowStage === undefined) return [];
  const firstWindowPiece = windowStage.pieces[0];
  if (basis !== undefined && firstWindowPiece === undefined) return [];
  const offset = basis === undefined ? 0 : mediaSeconds(firstWindowPiece!.sourceAtStart);
  const activeStage = basis ?? windowStage;
  if (activeStage.pieces.length === 0) return [];
  const spans: WaveformSpan[] = [];
  for (const piece of activeStage.pieces) {
    const itemStart = mediaSeconds(piece.target.start) - offset;
    const itemEnd = mediaSeconds(piece.target.end) - offset;
    const sourceStart = mediaSeconds(piece.sourceAtStart);
    let start = Math.max(0, fromPx / pixelsPerSecond, itemStart);
    let end = Math.min(mediaSeconds(windowStage.target.duration), untilPx / pixelsPerSecond, itemEnd);
    let at: (time: number) => number;
    let curved = false;
    if (isAffineTemporalMapPiece(piece)) {
      if (piece.rate.numerator === 0) continue;
      const rate = piece.rate.numerator / piece.rate.denominator;
      if (piece.wrap !== undefined) {
        if (!(end > start)) continue;
        const w0 = mediaSeconds(piece.wrap.start);
        const w1 = mediaSeconds(piece.wrap.end);
        const wrapLen = w1 - w0;
        if (!(wrapLen > 1e-9)) continue;
        const clampW0 = Math.max(0, w0);
        const clampW1 = Math.min(duration, w1);
        if (!(clampW1 > clampW0)) continue;
        const u0 = sourceStart + (start - itemStart) * rate;
        const u1 = sourceStart + (end - itemStart) * rate;
        const maxCycles = 2048;
        if (rate > 0) {
          const kStart = Math.floor((u0 - w0) / wrapLen);
          const kEnd = Math.ceil((u1 - w0) / wrapLen) - 1;
          if (kEnd - kStart + 1 > maxCycles) continue;
          for (let k = kStart; k <= kEnd; k += 1) {
            const shift = k * wrapLen;
            const sLo = Math.max(u0, clampW0 + shift);
            const sHi = Math.min(u1, clampW1 + shift);
            if (!(sHi > sLo)) continue;
            const tLo = start + (sLo - u0) / rate;
            const tHi = start + (sHi - u0) / rate;
            if (tHi > tLo) {
              spans.push({
                leftPx: tLo * pixelsPerSecond,
                widthPx: (tHi - tLo) * pixelsPerSecond,
                fromSeconds: Math.max(0, Math.min(duration, sLo - shift)),
                toSeconds: Math.max(0, Math.min(duration, sHi - shift)),
              });
            }
          }
        } else {
          const kHigh = Math.ceil((u0 - w0) / wrapLen) - 1;
          const kLow = Math.floor((u1 - w0) / wrapLen);
          if (kHigh - kLow + 1 > maxCycles) continue;
          for (let k = kHigh; k >= kLow; k -= 1) {
            const shift = k * wrapLen;
            const sHi = Math.min(u0, clampW1 + shift);
            const sLo = Math.max(u1, clampW0 + shift);
            if (!(sHi > sLo)) continue;
            const tLo = start + (sHi - u0) / rate;
            const tHi = start + (sLo - u0) / rate;
            if (tHi > tLo) {
              spans.push({
                leftPx: tLo * pixelsPerSecond,
                widthPx: (tHi - tLo) * pixelsPerSecond,
                fromSeconds: Math.max(0, Math.min(duration, sHi - shift)),
                toSeconds: Math.max(0, Math.min(duration, sLo - shift)),
              });
            }
          }
        }
        continue;
      }
      const zeroAt = itemStart - sourceStart / rate;
      const endAt = itemStart + (duration - sourceStart) / rate;
      start = Math.max(start, Math.min(zeroAt, endAt));
      end = Math.min(end, Math.max(zeroAt, endAt));
      at = time => sourceStart + (time - itemStart) * rate;
    } else {
      if (!(itemEnd > itemStart)) continue;
      const first = mediaSeconds(piece.sourceControl1);
      const second = mediaSeconds(piece.sourceControl2);
      const last = mediaSeconds(piece.sourceAtEnd);
      curved = true;
      at = time => {
        const t = (time - itemStart) / (itemEnd - itemStart);
        const u = 1 - t;
        return u ** 3 * sourceStart + 3 * u * t * (u * first + t * second) + t ** 3 * last;
      };
    }
    if (!(end > start)) continue;
    const sample = (fraction: number) => Math.max(0, Math.min(duration, at(start + (end - start) * fraction)));
    spans.push({
      leftPx: start * pixelsPerSecond,
      widthPx: (end - start) * pixelsPerSecond,
      fromSeconds: sample(0),
      toSeconds: sample(1),
      ...(curved ? { sourceAt: sample } : {}),
    });
  }
  return spans;
}

export function createClipPictureSampler(
  source: NleStudioTimelinePreview,
  trims: readonly TimelinePreviewTrim[] | undefined,
  editRate: TemporalRate,
  pixelsPerSecond: number,
  drawFromPx: number,
) {
  const { picture, audio } = source;
  const sourceTime = picture?.sourceTime ?? audio?.sourceTime;
  const sourceDuration = picture?.duration;
  const clockDuration = sourceDuration ?? audio?.duration;
  let start = source.start;
  let clock = sourceTime;
  let drafted = true;
  try {
    const trimmed = trimSourceTime(sourceTime, source.start, trims, clockDuration);
    start = trimmed.start;
    clock = trimmed.clock;
  } catch (error) {
    if (trims === undefined) throw error;
    drafted = false;
  }
  const fastStages = compileFastAffineMap(clock);
  const evaluate = clock === undefined || fastStages !== undefined ? undefined : createRationalTemporalMapEvaluator(clock);
  const trimOffsetSec = mediaSeconds(start) - mediaSeconds(source.start);
  const range = picture !== undefined && "range" in picture ? picture.range : undefined;
  const rangeBounds = range === undefined ? undefined : (() => {
    const startS = mediaSeconds(range.start);
    const endS = mediaSeconds(range.end);
    const last = subtractExactTemporalValues(range.end, studioFrameTime(1, editRate));
    const lastS = compareExactTemporalValues(last, range.start) > 0 ? mediaSeconds(last) : startS;
    return { startSec: startS, endSec: endS, lastSec: lastS };
  })();
  const sourceDurationSec = sourceDuration === undefined ? undefined : mediaSeconds(sourceDuration);
  const hasPictureSourceTime = picture?.sourceTime !== undefined;

  const sourceSecondsAt = (pixels: number): number | undefined => {
    const localSec = (drawFromPx + pixels) / pixelsPerSecond;
    if (rangeBounds !== undefined) {
      const timeSec = rangeBounds.startSec + trimOffsetSec + localSec;
      if (trims !== undefined && drafted) {
        if (timeSec < rangeBounds.startSec) return rangeBounds.startSec;
        if (timeSec >= rangeBounds.endSec) return rangeBounds.lastSec;
      }
      return timeSec < rangeBounds.endSec ? timeSec : undefined;
    }
    if (!hasPictureSourceTime) return 0;
    if (fastStages !== undefined) {
      const sec = evaluateFastAffineMap(fastStages, localSec);
      return sec !== undefined && sourceDurationSec !== undefined && sec < sourceDurationSec - 1e-9 ? sec : undefined;
    }
    const local = sampleTime(localSec);
    const mapped = evaluate?.(exactTemporalRational(local), "after");
    const time = mapped === undefined ? undefined : projectTemporalMapSample(mapped, local.timeBase).position;
    return time !== undefined && sourceDuration !== undefined && compareExactTemporalValues(time, sourceDuration) < 0 ? mediaSeconds(time) : undefined;
  };

  return { clock, timed: range !== undefined || sourceTime !== undefined, sourceSecondsAt };
}

export function previewSourceForPicture(
  projectId: string,
  picture: NonNullable<NleStudioTimelinePreview["picture"]>,
  generation: number,
): PreviewSource {
  return "target" in picture
    ? { projectId, ...picture }
    : { projectId, media: picture.media, generation, version: picture.version };
}

export function previewSourceForAudio(
  projectId: string,
  audio: NleStudioTimelineAudioPreviewSource,
  generation: number,
): PreviewSource {
  return "target" in audio
    ? { projectId, ...audio }
    : { projectId, media: audio.media, generation, version: audio.version, audioStream: audio.audioStream };
}
