import { mediaPreviewSampleRate, waveformPeaksPerBlock, waveformPreviewResolution } from "@hypit/media";
import { nleCompositionSourceMap, sliceNleCompositionTime, sliceNleTimeMapping } from "@hypit/nle";
import { compareExactTemporalValues, createRationalTemporalMapEvaluator,
  exactTemporalRational, exactTemporalZero, isAffineTemporalMapPiece, projectTemporalMapSample,
  subtractExactTemporalValues, type ExactTemporalValue, type TemporalMap, type TemporalRate } from "@hypit/temporal/algebra";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { NleTimelineSceneTrack } from "@hypit/nle/surface";
import type { NleStudioTimelineAudioPreviewSource, NleStudioTimelinePreview, NleStudioTimelineProjection } from "@hypit/nle/session/protocol";
import { studioFrameTime } from "@hypit/nle/session/shared";
import { SourceWaveform } from "./SourceWaveform.js";
import { SourceFilmstrip } from "./SourceFilmstrip.js";
import { mediaSeconds, sampleTime, setBackgroundPreviewPrefetch, type BackgroundPreviewPrefetch } from "./source-preview.js";
import { rowSize, rulerHeight } from "./timelineGeometry.js";
import { buildTrackItemIndices, selectVirtualizedTrackItems } from "./timeline-virtualization.js";
import type { TimelineViewport } from "./useTimelineViewport.js";

type PreviewWindow = { readonly left: number; readonly right: number };
export type TimelinePreviewTrim = { readonly edge: "start" | "end"; readonly position: number; readonly at: ExactTemporalValue };
const minHorizontalOverscan = 480;
const minVerticalOverscan = 900;
const interactiveHorizontalOverscan = 96;
const interactiveVerticalOverscan = 64;
const retainedPreviews = 96;
const backgroundPrefetchDelayMs = 180;
const maxBackgroundFilmstripSamplesPerClip = 240;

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

export function useTimelineMedia(
  { previewSources, scene }: NleStudioTimelineProjection,
  tracks: readonly NleTimelineSceneTrack[],
  frameWidth: number,
  viewport: TimelineViewport,
  trackPadding: number,
  interacting = false,
) {
  const horizOverscan = interacting ? interactiveHorizontalOverscan : Math.max(minHorizontalOverscan, Math.round(viewport.width * 0.75));
  const vertOverscan = interacting ? interactiveVerticalOverscan : Math.max(minVerticalOverscan, Math.round(viewport.height * 0.5));
  const left = Math.max(0, viewport.left - horizOverscan);
  const right = viewport.left + viewport.width + horizOverscan;
  const top = viewport.top + rulerHeight - vertOverscan;
  const bottom = viewport.top + viewport.height + vertOverscan;
  const indexedTracks = useMemo(() => buildTrackItemIndices(tracks), [tracks]);
  const { active, visible } = useMemo(() => {
    const active = new Set<string>();
    const visible = new Set<string>();
    if (viewport.height === 0) return { active, visible };
    const emptyPinned = new Set<string>();
    let y = rulerHeight + trackPadding;
    for (const track of tracks) {
      const end = y + rowSize(track);
      if (y >= bottom) break;
      if (end > top) {
        const visibleRow = end > viewport.top + rulerHeight && y < viewport.top + viewport.height;
        const indexed = indexedTracks.get(track.id);
        const candidates = indexed === undefined ? track.items : selectVirtualizedTrackItems(indexed, {
          trackVerticallyVisible: true,
          viewLeftPx: left,
          viewRightPx: right,
          pixels: frameWidth,
          pinnedClipIds: emptyPinned,
        });
        for (const item of candidates) {
          const startX = item.startFrame * frameWidth;
          const endX = (item.startFrame + item.durationFrames) * frameWidth;
          if (previewSources[item.id] === undefined || startX >= right || endX <= left) continue;
          active.add(item.id);
          if (visibleRow && startX < viewport.left + viewport.width && endX > viewport.left) visible.add(item.id);
        }
      }
      y = end;
    }
    return { active, visible };
  }, [previewSources, tracks, indexedTracks, frameWidth, viewport.height, viewport.left, viewport.top, viewport.width, trackPadding, left, right, top, bottom]);

  const [held, setHeld] = useState<{ composition: string; items: ReadonlySet<string> }>();
  const composition = scene.composition;
  useLayoutEffect(() => {
    setHeld(previous => {
      const recent = previous?.composition === composition
        ? [...previous.items].filter(id => !active.has(id) && previewSources[id] !== undefined) : [];
      const items = new Set([...recent.slice(-retainedPreviews), ...active]);
      if (previous?.composition === composition && previous.items.size === items.size
        && [...items].every(id => previous.items.has(id))) return previous;
      return { composition, items };
    });
  }, [active, composition, previewSources]);
  const retained = held?.composition === composition ? held.items : active;
  return useMemo(() => ({ left, right, active, visible, retained }), [left, right, active, visible, retained]);
}

function buildWaveformPrefetchBlocks(duration: number, from: number, to: number, samplesPerPeak: number): number[] {
  const blockSamples = samplesPerPeak * waveformPeaksPerBlock;
  const first = Math.max(0, Math.floor(Math.min(from, to) * mediaPreviewSampleRate / blockSamples) - 1);
  const last = Math.min(
    Math.ceil(Math.round(duration * mediaPreviewSampleRate) / blockSamples),
    Math.ceil(Math.max(from, to) * mediaPreviewSampleRate / blockSamples) + 1,
  );
  if (last <= first) return [];
  return Array.from({ length: last - first }, (_, i) => first + i);
}

/**
 * Gently warm off-screen timeline thumbnails and audio waveforms while idle so scrolling
 * horizontally or vertically hits memory cache immediately instead of fetching on arrival.
 */
export function useTimelineBackgroundPrefetch(
  { previewSources }: NleStudioTimelineProjection,
  tracks: readonly NleTimelineSceneTrack[],
  frameWidth: number,
  viewport: TimelineViewport,
  trackPadding: number,
  generation: number,
  editRate: TemporalRate,
  enabled: boolean,
) {
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const ready = enabled && viewport.height > 0 && viewport.width > 0 && frameWidth > 0;
  useEffect(() => {
    if (!ready) {
      setBackgroundPreviewPrefetch([]);
      return;
    }
    const timer = window.setTimeout(() => {
      const currentViewport = viewportRef.current;
      const ratio = window.devicePixelRatio || 1;
      const pixelsPerSecond = frameWidth * editRate.numerator / editRate.denominator;
      if (pixelsPerSecond <= 0) return;
      const viewCenterX = currentViewport.left + currentViewport.width / 2;
      const viewCenterY = currentViewport.top + currentViewport.height / 2;
      const candidates: { distance: number; entries: BackgroundPreviewPrefetch[] }[] = [];
      let y = rulerHeight + trackPadding;
      for (const track of tracks) {
        const trackHeight = rowSize(track);
        const trackCenterY = y + trackHeight / 2;
        const dy = Math.abs(trackCenterY - viewCenterY);
        for (const item of track.items) {
          const preview = previewSources[item.id];
          if (preview === undefined) continue;
          const startX = item.startFrame * frameWidth;
          const endX = (item.startFrame + item.durationFrames) * frameWidth;
          const dx = viewCenterX < startX ? startX - viewCenterX : viewCenterX > endX ? viewCenterX - endX : 0;
          const distance = dx + dy * 2;
          const clipSeconds = item.durationFrames * editRate.denominator / editRate.numerator;
          const entries: BackgroundPreviewPrefetch[] = [];

          if (preview.picture !== undefined) {
            const picture = preview.picture;
            const pictureSource = "target" in picture ? picture : { media: picture.media, generation, version: picture.version };
            const range = "range" in picture ? picture.range : undefined;
            const positions: ExactTemporalValue[] = [];
            const seenHalfSec = new Set<number>();
            const stepSec = Math.max(0.5, clipSeconds / maxBackgroundFilmstripSamplesPerClip);
            if (range !== undefined) {
              const startSec = mediaSeconds(preview.start);
              const endSec = mediaSeconds(range.end);
              for (let t = 0; t < clipSeconds; t += stepSec) {
                const sec = startSec + t;
                if (sec >= endSec) break;
                const bucket = Math.floor(sec * 2);
                if (seenHalfSec.has(bucket)) continue;
                seenHalfSec.add(bucket);
                positions.push(sampleTime(sec));
              }
            } else if (picture.sourceTime === undefined) {
              positions.push(exactTemporalZero());
            } else if (picture.duration !== undefined) {
              const fastStages = compileFastAffineMap(picture.sourceTime);
              const sourceDurSec = mediaSeconds(picture.duration);
              if (fastStages !== undefined) {
                for (let t = 0; t < clipSeconds; t += stepSec) {
                  const sec = evaluateFastAffineMap(fastStages, t);
                  if (sec === undefined || sec >= sourceDurSec - 1e-9) continue;
                  const bucket = Math.floor(sec * 2);
                  if (seenHalfSec.has(bucket)) continue;
                  seenHalfSec.add(bucket);
                  positions.push(sampleTime(sec));
                }
              }
            }
            if (positions.length > 0) {
              entries.push({ source: pictureSource, selection: { preset: "filmstrip", positions } });
            }
          }

          if (preview.audio !== undefined) {
            const audio = preview.audio;
            const audioSource = "target" in audio ? audio : { media: audio.media, generation, version: audio.version };
            const duration = mediaSeconds(audio.duration);
            const [windowStage, basis] = audio.sourceTime.stages;
            if (windowStage !== undefined && duration > 0) {
              const offset = basis === undefined ? 0 : mediaSeconds(windowStage.pieces[0]!.sourceAtStart);
              const totalDur = mediaSeconds(windowStage.target.duration);
              const secondsPerPixel = 1 / Math.max(1, pixelsPerSecond * ratio);
              const fineRes = waveformPreviewResolution(secondsPerPixel / 2);
              const coarseRes = waveformPreviewResolution(secondsPerPixel * 2);
              const fineBlocks = new Set<number>();
              const coarseBlocks = new Set<number>();
              for (const piece of (basis ?? windowStage).pieces) {
                const itemStart = mediaSeconds(piece.target.start) - offset;
                const itemEnd = mediaSeconds(piece.target.end) - offset;
                const sourceStart = mediaSeconds(piece.sourceAtStart);
                const start = Math.max(0, itemStart);
                const end = Math.min(totalDur, itemEnd);
                if (!(end > start)) continue;
                let fromSec: number;
                let toSec: number;
                if (isAffineTemporalMapPiece(piece)) {
                  if (piece.wrap !== undefined || piece.rate.numerator === 0) continue;
                  const rate = piece.rate.numerator / piece.rate.denominator;
                  fromSec = Math.max(0, Math.min(duration, sourceStart + (start - itemStart) * rate));
                  toSec = Math.max(0, Math.min(duration, sourceStart + (end - itemStart) * rate));
                } else {
                  fromSec = Math.max(0, Math.min(duration, sourceStart));
                  toSec = Math.max(0, Math.min(duration, mediaSeconds(piece.sourceAtEnd)));
                }
                for (const b of buildWaveformPrefetchBlocks(duration, fromSec, toSec, fineRes)) fineBlocks.add(b);
                if (coarseRes > fineRes) {
                  for (const b of buildWaveformPrefetchBlocks(duration, fromSec, toSec, coarseRes)) coarseBlocks.add(b);
                }
              }
              if (coarseBlocks.size > 0) {
                entries.push({ source: audioSource, selection: { preset: "waveform", samplesPerPeak: coarseRes, blocks: [...coarseBlocks].sort((a, b) => a - b) } });
              }
              if (fineBlocks.size > 0) {
                entries.push({ source: audioSource, selection: { preset: "waveform", samplesPerPeak: fineRes, blocks: [...fineBlocks].sort((a, b) => a - b) } });
              }
            }
          }

          if (entries.length > 0) candidates.push({ distance, entries });
        }
        y += trackHeight;
      }
      candidates.sort((a, b) => a.distance - b.distance);
      // Merge identical source+preset entries so shared media clips prefetch all ranges together.
      const mergedFilmstrips = new Map<string, { source: BackgroundPreviewPrefetch["source"]; positions: Map<number, ExactTemporalValue> }>();
      const mergedWaveforms = new Map<string, { source: BackgroundPreviewPrefetch["source"]; samplesPerPeak: number; blocks: Set<number> }>();
      const orderedKeys: { kind: "filmstrip" | "waveform"; key: string }[] = [];
      for (const { entries } of candidates) {
        for (const entry of entries) {
          const srcKey = entry.source.target !== undefined
            ? JSON.stringify([entry.source.target, entry.source.version])
            : JSON.stringify([entry.source.media, entry.source.version ?? entry.source.generation]);
          if (entry.selection.preset === "filmstrip") {
            let group = mergedFilmstrips.get(srcKey);
            if (group === undefined) {
              group = { source: entry.source, positions: new Map() };
              mergedFilmstrips.set(srcKey, group);
              orderedKeys.push({ kind: "filmstrip", key: srcKey });
            }
            for (const p of entry.selection.positions) group.positions.set(mediaSeconds(p), p);
          } else {
            const wKey = `${srcKey}:${entry.selection.samplesPerPeak}`;
            let group = mergedWaveforms.get(wKey);
            if (group === undefined) {
              group = { source: entry.source, samplesPerPeak: entry.selection.samplesPerPeak, blocks: new Set() };
              mergedWaveforms.set(wKey, group);
              orderedKeys.push({ kind: "waveform", key: wKey });
            }
            for (const b of entry.selection.blocks) group.blocks.add(b);
          }
        }
      }
      const plan: BackgroundPreviewPrefetch[] = [];
      for (const { kind, key } of orderedKeys) {
        if (kind === "filmstrip") {
          const g = mergedFilmstrips.get(key)!;
          plan.push({ source: g.source, selection: { preset: "filmstrip", positions: [...g.positions.values()] } });
        } else {
          const g = mergedWaveforms.get(key)!;
          plan.push({ source: g.source, selection: { preset: "waveform", samplesPerPeak: g.samplesPerPeak, blocks: [...g.blocks].sort((a, b) => a - b) } });
        }
      }
      setBackgroundPreviewPrefetch(plan);
    }, backgroundPrefetchDelayMs);
    return () => {
      clearTimeout(timer);
    };
  }, [previewSources, tracks, frameWidth, trackPadding, generation, editRate, ready]);
  useEffect(() => () => setBackgroundPreviewPrefetch([]), []);
}

function trimSourceTime(source: TemporalMap | undefined, start: ExactTemporalValue,
  trims: readonly TimelinePreviewTrim[] | undefined, sourceDuration: ExactTemporalValue | undefined) {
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
        const item = { id: stage.target.id, duration: stage.target.duration, sourceTime: { pieces: basis.pieces },
          sourceWindow: { start: stage.pieces[0]!.sourceAtStart, duration: basis.target.duration } };
        clock = nleCompositionSourceMap({ ...item, ...sliceNleCompositionTime(item, range), duration },
          { ...basis.source, duration: sourceDuration ?? basis.source.duration });
      } else {
        const { pieces } = sliceNleTimeMapping({ pieces: stage.pieces }, stage.target.duration, range);
        clock = { stages: [{ ...stage, target: { ...stage.target, duration }, pieces }] };
      }
    }
    if (edge === "start") start = at;
  }
  return { start, clock };
}

const TimelineAudio = memo(function TimelineAudio({ source, clock, generation, pixelsPerSecond, stripHeight, from, until, active, visible, interacting }: {
  readonly source: NleStudioTimelineAudioPreviewSource;
  readonly clock: TemporalMap;
  readonly generation: number;
  readonly pixelsPerSecond: number;
  readonly stripHeight: number;
  readonly from: number;
  readonly until: number;
  readonly active: boolean;
  readonly visible: boolean;
  readonly interacting: boolean;
}) {
  const duration = mediaSeconds(source.duration);
  const audioSource = useMemo(() => "target" in source ? source : { media: source.media, generation, version: source.version },
    [source, generation]);
  const windows = useMemo(() => {
    const [window, basis] = clock.stages;
    if (window === undefined) return [];
    const offset = basis === undefined ? 0 : mediaSeconds(window.pieces[0]!.sourceAtStart);
    return (basis ?? window).pieces.flatMap((piece, index) => {
      const itemStart = mediaSeconds(piece.target.start) - offset, itemEnd = mediaSeconds(piece.target.end) - offset;
      const sourceStart = mediaSeconds(piece.sourceAtStart);
      let start = Math.max(0, from / pixelsPerSecond, itemStart);
      let end = Math.min(mediaSeconds(window.target.duration), until / pixelsPerSecond, itemEnd);
      let at: (time: number) => number;
      let curved = false;
      if (isAffineTemporalMapPiece(piece)) {
        if (piece.wrap !== undefined || piece.rate.numerator === 0) return [];
        const rate = piece.rate.numerator / piece.rate.denominator;
        const zeroAt = itemStart - sourceStart / rate, endAt = itemStart + (duration - sourceStart) / rate;
        start = Math.max(start, Math.min(zeroAt, endAt));
        end = Math.min(end, Math.max(zeroAt, endAt));
        at = time => sourceStart + (time - itemStart) * rate;
      } else {
        const first = mediaSeconds(piece.sourceControl1), second = mediaSeconds(piece.sourceControl2);
        const last = mediaSeconds(piece.sourceAtEnd);
        curved = true;
        at = time => {
          const t = (time - itemStart) / (itemEnd - itemStart), u = 1 - t;
          return u ** 3 * sourceStart + 3 * u * t * (u * first + t * second) + t ** 3 * last;
        };
      }
      if (!(end > start)) return [];
      const sample = (fraction: number) => Math.max(0, Math.min(duration, at(start + (end - start) * fraction)));
      const width = (end - start) * pixelsPerSecond;
      const layout = stripHeight > 0 ? { width, height: stripHeight * 0.82 } : undefined;
      return [{ index, start, width, layout, first: sample(0), last: sample(1), sourceAt: curved ? sample : undefined }];
    });
  }, [clock, duration, from, until, pixelsPerSecond, stripHeight]);
  return windows.map(({ index, start, width, layout, first, last, sourceAt }) => <span key={index} className="nle-clip-media waveform"
    style={{ left: start * pixelsPerSecond - from, width }}>
    <SourceWaveform source={audioSource} duration={duration} active={active} interacting={interacting} bucketWidth prioritize={visible}
      fromSeconds={first} toSeconds={last}
      {...(layout === undefined ? {} : { layout })}
      {...(sourceAt === undefined ? {} : { sourceAt })}/>
  </span>);
});

const stampSize = 24;
const stampLayout = { width: stampSize, height: stampSize } as const;

const TimelineStampPreview = memo(function TimelineStampPreview({ picture, generation, active, visible, interacting }: {
  readonly picture: NonNullable<NleStudioTimelinePreview["picture"]>;
  readonly generation: number;
  readonly active: boolean;
  readonly visible: boolean;
  readonly interacting: boolean;
}) {
  const range = "range" in picture ? picture.range : undefined;
  const pictureSource = useMemo(() => "target" in picture ? picture : { media: picture.media, generation, version: picture.version },
    [picture, generation]);
  const stampAt = useCallback(() => range?.start ?? exactTemporalZero(), [range]);
  return <span className="nle-clip-stamp" aria-hidden="true">
    <SourceFilmstrip className="nle-clip-filmstrip" active={active} interacting={interacting} firstPicture={visible ? "visible" : "nearby"}
      source={pictureSource} sourceAt={stampAt} tileRatio={1} layout={stampLayout}
      timed={false} fit="contain" backdrop="none"/>
  </span>;
});

export const TimelineSourcePreview = memo(function TimelineSourcePreview({ source, stamp = false, stripHeight, generation, authored, window, trims, frameWidth, editRate, viewport, active, visible = true, interacting = false }: {
  readonly source: NleStudioTimelinePreview;
  readonly stamp?: boolean;
  readonly stripHeight?: number | undefined;
  readonly generation: number;
  readonly authored: { readonly startFrame: number; readonly durationFrames: number };
  readonly window: { readonly start: number; readonly duration: number };
  readonly trims?: readonly TimelinePreviewTrim[] | undefined;
  readonly frameWidth: number;
  readonly editRate: TemporalRate;
  readonly viewport: PreviewWindow;
  readonly active: boolean;
  readonly visible?: boolean;
  readonly interacting?: boolean;
}) {
  const { picture, audio } = source;
  const strip = useRef<HTMLSpanElement>(null);
  const [measuredHeight, setMeasuredHeight] = useState(0);
  useLayoutEffect(() => {
    const element = strip.current;
    if (element === null || stamp || stripHeight !== undefined) return;
    const measure = () => {
      const next = element.getBoundingClientRect().height;
      setMeasuredHeight(previous => previous === next ? previous : next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [stamp, stripHeight]);
  const height = stripHeight ?? measuredHeight;
  const sourceTime = picture?.sourceTime ?? audio?.sourceTime;
  const sourceDuration = picture?.duration;
  const clockDuration = sourceDuration ?? audio?.duration;
  const sample = useMemo(() => {
    try {
      const { start, clock } = trimSourceTime(sourceTime, source.start, trims, clockDuration);
      const fastStages = compileFastAffineMap(clock);
      return { start, startSec: mediaSeconds(start), clock, fastStages,
        evaluate: clock === undefined || fastStages !== undefined ? undefined : createRationalTemporalMapEvaluator(clock), drafted: true };
    } catch (error) {
      // A queued trim can briefly outlive the accepted window it was planned against.
      if (trims === undefined) throw error;
      const fastStages = compileFastAffineMap(sourceTime);
      return { start: source.start, startSec: mediaSeconds(source.start), clock: sourceTime, fastStages,
        evaluate: sourceTime === undefined || fastStages !== undefined ? undefined : createRationalTemporalMapEvaluator(sourceTime), drafted: false };
    }
  }, [sourceTime, source.start, trims, clockDuration]);
  const origin = sample.drafted ? window.start : authored.startFrame;
  const duration = sample.drafted ? window.duration : authored.durationFrames;
  const targetKey = picture !== undefined && "target" in picture ? JSON.stringify(picture.target) : undefined;
  const [extent, setExtent] = useState<{ readonly target: string; readonly aspect: number }>();
  const onPictureAspect = useCallback((aspect: number) => {
    if (targetKey === undefined || !Number.isFinite(aspect) || aspect <= 0) return;
    setExtent(previous => previous?.target === targetKey && previous.aspect === aspect ? previous : { target: targetKey, aspect });
  }, [targetKey]);
  const aspect = picture?.displayAspectRatio ?? (extent?.target === targetKey ? extent?.aspect : undefined);
  const tileRatio = Math.min(2, Math.max(1 / 2, aspect ?? 1));
  const cellWidth = picture === undefined ? 64 : height * tileRatio;
  const from = cellWidth === 0 ? 0 : Math.max(0, Math.floor((viewport.left - origin * frameWidth) / cellWidth) * cellWidth);
  const until = cellWidth === 0 ? 0 : Math.min(duration * frameWidth,
    Math.ceil((viewport.right - origin * frameWidth) / cellWidth) * cellWidth);
  const drawing = active && from < until;
  const lastWindowRef = useRef<readonly [number, number]>(undefined);
  useLayoutEffect(() => {
    if (drawing) lastWindowRef.current = [from, until];
  }, [drawing, from, until]);
  const drawFrom = drawing ? from : lastWindowRef.current?.[0] ?? 0;
  const drawUntil = drawing ? until : lastWindowRef.current?.[1] ?? 0;
  const { numerator, denominator } = editRate;
  const pixelsPerSecond = frameWidth * numerator / denominator;
  const range = picture !== undefined && "range" in picture ? picture.range : undefined;
  const pictureKey = picture === undefined ? undefined
    : "target" in picture
      ? JSON.stringify([picture.target, picture.version])
      : JSON.stringify([picture.media, generation, picture.version]);
  const pictureSource = useMemo(() => picture === undefined ? undefined
    : "target" in picture ? picture : { media: picture.media, generation, version: picture.version },
    // Stabilize reference across timeline JSON refreshes when target/version did not change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pictureKey]);
  const rangeStartKey = range === undefined ? undefined : `${range.start.ticks}/${range.start.timeBase.numerator}/${range.start.timeBase.denominator}`;
  const rangeEndKey = range === undefined ? undefined : `${range.end.ticks}/${range.end.timeBase.numerator}/${range.end.timeBase.denominator}`;
  const rangeBounds = useMemo(() => {
    if (range === undefined) return undefined;
    const startSec = mediaSeconds(range.start);
    const endSec = mediaSeconds(range.end);
    const last = subtractExactTemporalValues(range.end, studioFrameTime(1, editRate));
    const lastSec = compareExactTemporalValues(last, range.start) > 0 ? mediaSeconds(last) : startSec;
    return { startSec, endSec, lastSec };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rangeStartKey, rangeEndKey, editRate.numerator, editRate.denominator]);
  const sourceDurationSec = useMemo(() => sourceDuration === undefined ? undefined : mediaSeconds(sourceDuration), [sourceDuration]);
  const sampleStartSec = sample.startSec;
  const sampleDrafted = sample.drafted;
  const sampleFastStages = sample.fastStages;
  const sampleEvaluate = sample.evaluate;
  const hasPictureSourceTime = picture?.sourceTime !== undefined;
  const sourceSecondsAt = useCallback((pixels: number): number | undefined => {
    const localSec = (drawFrom + pixels) / pixelsPerSecond;
    if (rangeBounds !== undefined) {
      const timeSec = sampleStartSec + localSec;
      if (trims !== undefined && sampleDrafted) {
        // Component frames outside the committed window do not exist until the edit is published.
        if (timeSec < rangeBounds.startSec) return rangeBounds.startSec;
        if (timeSec >= rangeBounds.endSec) return rangeBounds.lastSec;
      }
      return timeSec < rangeBounds.endSec ? timeSec : undefined;
    }
    if (!hasPictureSourceTime) return 0;
    if (sampleFastStages !== undefined) {
      const sec = evaluateFastAffineMap(sampleFastStages, localSec);
      return sec !== undefined && sourceDurationSec !== undefined && sec < sourceDurationSec - 1e-9 ? sec : undefined;
    }
    const local = sampleTime(localSec);
    const mapped = sampleEvaluate?.(exactTemporalRational(local), "after");
    const time = mapped === undefined ? undefined : projectTemporalMapSample(mapped, local.timeBase).position;
    return time !== undefined && sourceDuration !== undefined && compareExactTemporalValues(time, sourceDuration) < 0 ? mediaSeconds(time) : undefined;
  }, [sampleStartSec, sampleDrafted, sampleFastStages, sampleEvaluate, pixelsPerSecond, drawFrom, sourceDuration, sourceDurationSec, hasPictureSourceTime, rangeBounds, trims]);
  const stripWidth = Math.max(0, drawUntil - drawFrom);
  const pictureLayout = useMemo(() => ({ width: stripWidth, height }), [stripWidth, height]);
  const waveform = drawFrom < drawUntil && audio !== undefined && sample.clock !== undefined
    ? <TimelineAudio source={audio} clock={sample.clock} generation={generation} pixelsPerSecond={pixelsPerSecond}
        stripHeight={height} from={drawFrom} until={drawUntil} active={drawing} visible={visible} interacting={interacting}/>
    : undefined;
  if (stamp) {
    if (picture === undefined) return null;
    return <TimelineStampPreview picture={picture} generation={generation} active={active} visible={visible} interacting={interacting}/>;
  }
  return <span ref={strip} className="nle-clip-media" aria-hidden="true"
    style={{ left: (origin - window.start) * frameWidth + drawFrom, width: stripWidth }}>
    {pictureSource !== undefined
      ? (drawFrom < drawUntil && <SourceFilmstrip className="nle-clip-filmstrip" active={drawing} interacting={interacting} bucketWidth firstPicture={visible ? "visible" : "nearby"}
          source={pictureSource} sourceSecondsAt={sourceSecondsAt} tileRatio={tileRatio} layout={pictureLayout}
          timed={range !== undefined || sourceTime !== undefined} onPictureAspect={onPictureAspect}/>)
      : waveform}
  </span>;
});
