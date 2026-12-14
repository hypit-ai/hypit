import { mediaPreviewSampleRate, picturePreviewRates, waveformPeaksPerBlock, waveformPreviewResolution, type PicturePreviewRate } from "@hypit/media";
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
  sourceBlock,
  type PreviewSource,
  type SourcePreviewBlock,
} from "../shared/source-preview.js";
import type { TimelinePreviewTrim } from "./timeline-layout.js";

export type FastAffinePiece = {
  readonly start: number;
  readonly end: number;
  readonly sourceAtStart: number;
  readonly rate: number;
};

export function compileFastAffineMap(clock: TemporalMap | undefined): readonly (readonly FastAffinePiece[])[] | undefined {
  if (clock === undefined) return undefined;
  const stages: FastAffinePiece[][] = [];
  for (const stage of clock.stages) {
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

export function evaluateFastAffineMap(stages: readonly (readonly FastAffinePiece[])[], targetSeconds: number): number | undefined {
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

export function trimSourceTime(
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
        const item = {
          id: stage.target.id,
          duration: stage.target.duration,
          sourceTime: { pieces: basis.pieces },
          sourceWindow: { start: stage.pieces[0]!.sourceAtStart, duration: basis.target.duration },
        };
        clock = nleCompositionSourceMap(
          { ...item, ...sliceNleCompositionTime(item, range), duration },
          { ...basis.source, duration: sourceDuration ?? basis.source.duration },
        );
      } else {
        const { pieces } = sliceNleTimeMapping({ pieces: stage.pieces }, stage.target.duration, range);
        clock = { stages: [{ ...stage, target: { ...stage.target, duration }, pieces }] };
      }
    }
    if (edge === "start") start = at;
  }
  return { start, clock };
}

export type FilmstripSamples = { readonly density: PicturePreviewRate; readonly blocks: readonly SourcePreviewBlock[] };
export type PictureSample = {
  readonly block: SourcePreviewBlock;
  readonly density: PicturePreviewRate;
  readonly tile: number | null;
};
export type TimedPictureSample = PictureSample & { readonly at: number };

export function sampleFilmstripAt(sources: readonly FilmstripSamples[], seconds: number): PictureSample | undefined {
  for (const { blocks, density } of sources) {
    const block = sourceBlock(blocks, seconds);
    if (block === undefined) continue;
    if (block.image === undefined) return { block, density, tile: null };
    const { atlas, positions, tileBySeconds } = block;
    if (atlas === undefined) return { block, density, tile: 0 };
    const index = Math.max(0, Math.min((positions?.length ?? 1) - 1,
      Math.floor((seconds - block.start) * density + 1e-8)));
    const at = positions?.[index];
    const atSeconds = at === undefined ? undefined : mediaSeconds(at);
    const tile = atSeconds === undefined ? undefined
      : tileBySeconds !== undefined ? tileBySeconds.get(atSeconds)
      : atlas.samples.find(sample => mediaSeconds(sample.at) === atSeconds)?.tile;
    return { block, density, tile: tile ?? null };
  }
  return undefined;
}

export function availableFilmstripPictures(sources: readonly FilmstripSamples[]): TimedPictureSample[] {
  const pictures: TimedPictureSample[] = [];
  const seen = new Set<SourcePreviewBlock>();
  for (const { blocks, density } of sources) {
    for (const block of blocks) {
      if (block.image === undefined || seen.has(block)) continue;
      seen.add(block);
      if (block.atlas !== undefined) {
        for (const { at, tile } of block.atlas.samples) pictures.push({ block, density, tile, at: mediaSeconds(at) });
      } else {
        const at = block.positions?.[0];
        pictures.push({
          block,
          density,
          tile: 0,
          at: at === undefined ? (Number.isFinite(block.start) ? block.start : 0) : mediaSeconds(at),
        });
      }
    }
  }
  if (pictures.length > 1) pictures.sort((left, right) => left.at - right.at);
  return pictures;
}

export function nearestFilmstripPicture(pictures: readonly TimedPictureSample[], seconds: number): PictureSample | undefined {
  const n = pictures.length;
  if (n === 0) return undefined;
  if (n === 1) return pictures[0];
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (pictures[mid]!.at < seconds) lo = mid + 1;
    else hi = mid;
  }
  const right = pictures[lo]!;
  if (lo === 0) return right;
  const left = pictures[lo - 1]!;
  return Math.abs(left.at - seconds) <= Math.abs(right.at - seconds) ? left : right;
}

export function selectFilmstripDensity(
  timed: boolean,
  spanWidth: number,
  tileWidth: number,
  tileCount: number,
  sampleSec: (px: number) => number | undefined,
): PicturePreviewRate {
  if (!timed || spanWidth <= 0 || tileWidth <= 0) return 2;
  let step = Infinity;
  for (let left = 0; left + tileWidth <= spanWidth; left += tileWidth) {
    const first = sampleSec(left + tileWidth / 4);
    const last = sampleSec(left + 3 * tileWidth / 4);
    if (first === undefined || last === undefined) continue;
    const difference = Math.abs(last - first);
    if (difference > 1e-6) step = Math.min(step, 2 * difference);
  }
  if (step === Infinity && tileCount === 1) {
    const first = sampleSec(spanWidth / 4);
    const last = sampleSec(3 * spanWidth / 4);
    if (first !== undefined && last !== undefined) {
      const difference = Math.abs(last - first);
      if (difference > 1e-6) step = 2 * difference * tileWidth / spanWidth;
    }
  }
  return picturePreviewRates.find(rate => step * rate >= 1) ?? picturePreviewRates.at(-1)!;
}

export type WaveformSpan = {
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
  const offset = basis === undefined ? 0 : mediaSeconds(windowStage.pieces[0]!.sourceAtStart);
  const spans: WaveformSpan[] = [];
  for (const piece of (basis ?? windowStage).pieces) {
    const itemStart = mediaSeconds(piece.target.start) - offset;
    const itemEnd = mediaSeconds(piece.target.end) - offset;
    const sourceStart = mediaSeconds(piece.sourceAtStart);
    let start = Math.max(0, fromPx / pixelsPerSecond, itemStart);
    let end = Math.min(mediaSeconds(windowStage.target.duration), untilPx / pixelsPerSecond, itemEnd);
    let at: (time: number) => number;
    let curved = false;
    if (isAffineTemporalMapPiece(piece)) {
      if (piece.wrap !== undefined || piece.rate.numerator === 0) continue;
      const rate = piece.rate.numerator / piece.rate.denominator;
      const zeroAt = itemStart - sourceStart / rate;
      const endAt = itemStart + (duration - sourceStart) / rate;
      start = Math.max(start, Math.min(zeroAt, endAt));
      end = Math.min(end, Math.max(zeroAt, endAt));
      at = time => sourceStart + (time - itemStart) * rate;
    } else {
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

export function buildWaveformSelection(duration: number, from: number, to: number, samplesPerPeak: number) {
  const blockSamples = samplesPerPeak * waveformPeaksPerBlock;
  const first = Math.max(0, Math.floor(Math.min(from, to) * mediaPreviewSampleRate / blockSamples) - 1);
  const last = Math.min(
    Math.ceil(Math.round(duration * mediaPreviewSampleRate) / blockSamples),
    Math.ceil(Math.max(from, to) * mediaPreviewSampleRate / blockSamples) + 1,
  );
  if (last <= first) return undefined;
  return {
    preset: "waveform" as const,
    samplesPerPeak,
    blocks: Array.from({ length: last - first }, (_, i) => first + i),
  };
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

  return { clock, drafted, range, sourceTime, sourceSecondsAt };
}

export function previewSourceForPicture(picture: NonNullable<NleStudioTimelinePreview["picture"]>, generation: number): PreviewSource {
  return "target" in picture ? picture : { media: picture.media, generation, version: picture.version };
}

export function previewSourceForAudio(audio: NleStudioTimelineAudioPreviewSource, generation: number): PreviewSource {
  return "target" in audio ? audio : { media: audio.media, generation, version: audio.version };
}

export { waveformPreviewResolution, sampleTime, exactTemporalZero };
