import { waveformPreviewResolution } from "@hypit/media";
import { exactTemporalZero, isAffineTemporalMapPiece, type ExactTemporalValue, type TemporalRate } from "@hypit/temporal/algebra";
import { useEffect, useRef, type RefObject } from "react";
import type { NleTimelineSceneTrack } from "@hypit/nle/surface";
import type { NleStudioTimelineProjection } from "@hypit/nle/session/protocol";
import { mediaSeconds, sampleTime, setBackgroundPreviewPrefetch, type BackgroundPreviewPrefetch } from "./source-preview.js";
import { buildWaveformSelection, compileFastAffineMap, evaluateFastAffineMap } from "./timeline-preview-sampling.js";
import { rowSize, rulerHeight, timelineStartPadding } from "./timelineGeometry.js";
import type { TimelineCamera } from "./timeline-camera.js";

const backgroundPrefetchDelayMs = 180;
const maxBackgroundFilmstripSamplesPerClip = 240;

/**
 * Gently warm off-screen timeline thumbnails and audio waveforms while idle so scrolling
 * horizontally or vertically hits memory cache immediately instead of fetching on arrival.
 */
export function useTimelineBackgroundPrefetch(
  { previewSources }: NleStudioTimelineProjection,
  tracks: readonly NleTimelineSceneTrack[],
  camera: TimelineCamera,
  trackPadding: number,
  generation: number,
  editRate: TemporalRate,
  enabled: boolean,
  scroller?: RefObject<HTMLDivElement | null>,
) {
  useEffect(() => {
    if (!enabled) {
      setBackgroundPreviewPrefetch([]);
      return;
    }
    let timer: number | undefined;
    const schedule = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = undefined;
        const snap = camera.getSnapshot();
        const frameWidth = snap.pixels;
        if (snap.viewportHeight <= 0 || snap.viewportWidth <= 0 || frameWidth <= 0) return;
        const scrollerEl = scroller?.current;
        const liveLeft = snap.scrollLeft - timelineStartPadding;
        const liveTop = scrollerEl ? scrollerEl.scrollTop : 0;
        const ratio = window.devicePixelRatio || 1;
        const pixelsPerSecond = frameWidth * editRate.numerator / editRate.denominator;
        if (pixelsPerSecond <= 0) return;
        const viewCenterX = liveLeft + snap.viewportWidth / 2;
        const viewCenterY = liveTop + snap.viewportHeight / 2;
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
                const startSec = mediaSeconds(range.start);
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
                  for (const b of buildWaveformSelection(duration, fromSec, toSec, fineRes)?.blocks ?? []) fineBlocks.add(b);
                  if (coarseRes > fineRes) {
                    for (const b of buildWaveformSelection(duration, fromSec, toSec, coarseRes)?.blocks ?? []) coarseBlocks.add(b);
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
    };
    schedule();
    const unsubZoom = camera.subscribeZoom(schedule);
    return () => {
      unsubZoom();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [previewSources, tracks, camera, trackPadding, generation, editRate, enabled, scroller]);
  useEffect(() => () => setBackgroundPreviewPrefetch([]), []);
}
