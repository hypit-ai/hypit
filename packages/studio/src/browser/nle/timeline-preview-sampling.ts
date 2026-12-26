import { nleCompositionSourceMap, sliceNleCompositionTime, sliceNleTimeMapping } from "@hypit/nle";
import type { NleStudioTimelineAudioPreviewSource, NleStudioTimelinePreview } from "@hypit/nle/session/protocol";
import { studioFrameTime } from "@hypit/nle/session/shared";
import { evaluatePictureTimeMap } from "@hypit/picture-program";
import {
  compareExactTemporalValues,
  compareRational,
  decimalToRational,
  exactTemporalRational,
  exactTemporalZero,
  isAffineTemporalMapPiece,
  rationalToNumber,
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
  const hasPosterize = clock.stages.some(stage => stage.posterize !== undefined);
  const evalClockSeconds = (timeSec: number): number => {
    const mapped = evaluatePictureTimeMap(clock, decimalToRational(Math.max(0, timeSec)), "after");
    if (mapped === undefined) return 0;
    return Math.max(0, Math.min(duration, rationalToNumber(mapped.position)));
  };
  const spans: WaveformSpan[] = [];
  for (const piece of activeStage.pieces) {
    const itemStart = mediaSeconds(piece.target.start) - offset;
    const itemEnd = mediaSeconds(piece.target.end) - offset;
    const sourceStart = mediaSeconds(piece.sourceAtStart);
    let start = Math.max(0, fromPx / pixelsPerSecond, itemStart);
    let end = Math.min(mediaSeconds(windowStage.target.duration), untilPx / pixelsPerSecond, itemEnd);
    let at: (time: number) => number;
    let curved = hasPosterize;
    if (isAffineTemporalMapPiece(piece)) {
      if (piece.rate.numerator === 0) continue;
      const rate = piece.rate.numerator / piece.rate.denominator;
      if (piece.wrap !== undefined && !hasPosterize) {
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
      if (piece.wrap === undefined && !hasPosterize) {
        const zeroAt = itemStart - sourceStart / rate;
        const endAt = itemStart + (duration - sourceStart) / rate;
        start = Math.max(start, Math.min(zeroAt, endAt));
        end = Math.min(end, Math.max(zeroAt, endAt));
        at = time => sourceStart + (time - itemStart) * rate;
      } else {
        curved = true;
        at = evalClockSeconds;
      }
    } else {
      if (!(itemEnd > itemStart)) continue;
      curved = true;
      at = evalClockSeconds;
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
  const trimOffsetSec = mediaSeconds(start) - mediaSeconds(source.start);
  const range = picture !== undefined && "range" in picture ? picture.range : undefined;
  const rangeBounds = range === undefined ? undefined : (() => {
    const startS = mediaSeconds(range.start);
    const endS = mediaSeconds(range.end);
    const last = subtractExactTemporalValues(range.end, studioFrameTime(1, editRate));
    const lastS = compareExactTemporalValues(last, range.start) > 0 ? mediaSeconds(last) : startS;
    return { startSec: startS, endSec: endS, lastSec: lastS };
  })();
  const sourceDurationRat = sourceDuration === undefined ? undefined : exactTemporalRational(sourceDuration);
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
    if (clock === undefined || sourceDurationRat === undefined) return undefined;
    const local = sampleTime(localSec);
    const mapped = evaluatePictureTimeMap(clock, exactTemporalRational(local), "after");
    if (mapped === undefined || compareRational(mapped.position, sourceDurationRat) >= 0) return undefined;
    return rationalToNumber(mapped.position);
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
