import { picturePreviewRates, type PicturePreviewRate } from "@hypit/media";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { readCheckerThemeColors, usePreviewThemeRevision } from "./preview-theme.js";
import { mediaSeconds, previewImageSize, sampleTime, useSourcePreview, type PreviewSource, type SourcePreviewBlock } from "./source-preview.js";
import {
  availableFilmstripPictures,
  nearestFilmstripPicture,
  sampleFilmstripAt,
  type FilmstripSamples,
  type PictureSample,
  type TimedPictureSample,
} from "./timeline-preview-sampling.js";

type FilmstripSize = { readonly width: number; readonly height: number };

const checkerSize = 6;
const maxCanvasWidth = 8192;
let checkerTile: { readonly base: string; readonly contrast: string; readonly canvas: HTMLCanvasElement } | undefined;

function transparencyPattern(context: CanvasRenderingContext2D, element: HTMLCanvasElement, scaleX: number, scaleY: number) {
  const { base, contrast } = readCheckerThemeColors(element);
  if (checkerTile?.base !== base || checkerTile.contrast !== contrast) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = checkerSize * 2;
    const tile = canvas.getContext("2d");
    if (tile === null) return null;
    tile.fillStyle = base;
    tile.fillRect(0, 0, canvas.width, canvas.height);
    tile.fillStyle = contrast;
    tile.fillRect(0, 0, checkerSize, checkerSize);
    tile.fillRect(checkerSize, checkerSize, checkerSize, checkerSize);
    checkerTile = { base, contrast, canvas };
  }
  const pattern = context.createPattern(checkerTile.canvas, "repeat");
  if (pattern === null) return null;
  pattern.setTransform(new DOMMatrix([scaleX, 0, 0, scaleY, 0, 0]));
  return pattern;
}

/** Lean filmstrip renderer for Media Bin thumbnails and drag placement floaters. */
export const SourceFilmstrip = memo(function SourceFilmstrip({ source, sourceAt, sourceSecondsAt, tileRatio, layout,
  active = true, firstPicture, timed = false, fit = "cover", backdrop: backdropMode = "checker", onPictureAspect, className, placeholder }: {
  readonly source: PreviewSource;
  readonly sourceAt?: (pixels: number, spanWidth: number) => ExactTemporalValue | undefined;
  readonly sourceSecondsAt?: (pixels: number, spanWidth: number) => number | undefined;
  readonly tileRatio: number | "fill";
  readonly layout?: FilmstripSize;
  readonly active?: boolean;
  readonly firstPicture?: "visible" | "nearby";
  readonly timed?: boolean;
  readonly fit?: "cover" | "contain";
  readonly backdrop?: "checker" | "none";
  readonly onPictureAspect?: (aspect: number) => void;
  readonly className: string;
  readonly placeholder?: ReactNode;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const retained = useRef<{ readonly identity: string; readonly samples: readonly FilmstripSamples[] }>(undefined);
  const sourceIdentity = source.target === undefined ? JSON.stringify([source.media, source.version ?? source.generation])
    : JSON.stringify(source.target);
  const [presented, setPresented] = useState(false);
  const hasPlaceholder = placeholder !== undefined;
  const themeRev = usePreviewThemeRevision();
  const [measured, setMeasured] = useState({ width: 0, height: 0 });
  const { width: spanWidth, height: spanHeight } = layout ?? measured;
  const observeSize = layout === undefined;
  useLayoutEffect(() => {
    const element = canvas.current;
    if (element === null || !observeSize) return;
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      setMeasured(previous => previous.width === width && previous.height === height ? previous : { width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [observeSize]);

  const width = tileRatio === "fill" ? spanWidth : spanHeight * tileRatio;
  const { positions, exactPositions } = useMemo(() => {
    if (width <= 0 || spanWidth <= 0) return { positions: [] as readonly (number | undefined)[], exactPositions: [] as readonly ExactTemporalValue[] };
    const count = tileRatio === "fill" ? 1 : Math.ceil(spanWidth / width);
    const secs = new Array<number | undefined>(count);
    const exact: ExactTemporalValue[] = [];
    if (sourceSecondsAt !== undefined) {
      for (let index = 0; index < count; index += 1) {
        const left = index * width;
        const sec = sourceSecondsAt((left + Math.min(spanWidth, left + width)) / 2, spanWidth);
        secs[index] = sec;
        if (sec !== undefined) exact.push(sampleTime(sec));
      }
    } else if (sourceAt !== undefined) {
      for (let index = 0; index < count; index += 1) {
        const left = index * width;
        const pos = sourceAt((left + Math.min(spanWidth, left + width)) / 2, spanWidth);
        if (pos !== undefined) {
          secs[index] = mediaSeconds(pos);
          exact.push(pos);
        }
      }
    }
    return { positions: secs, exactPositions: exact };
  }, [sourceAt, sourceSecondsAt, spanWidth, tileRatio, width]);
  const selection = useMemo(() => ({ preset: "filmstrip" as const, positions: exactPositions }), [exactPositions]);
  const density = useMemo((): PicturePreviewRate => {
    if (!timed || spanWidth <= 0 || width <= 0) return 2;
    const sampleSec = sourceSecondsAt !== undefined
      ? sourceSecondsAt
      : (px: number, sw: number) => {
        const value = sourceAt?.(px, sw);
        return value === undefined ? undefined : mediaSeconds(value);
      };
    let step = Infinity;
    for (let left = 0; left + width <= spanWidth; left += width) {
      const first = sampleSec(left + width / 4, spanWidth);
      const last = sampleSec(left + 3 * width / 4, spanWidth);
      if (first === undefined || last === undefined) continue;
      const difference = Math.abs(last - first);
      if (difference > 1e-6) step = Math.min(step, 2 * difference);
    }
    if (step === Infinity && positions.length === 1) {
      const first = sampleSec(spanWidth / 4, spanWidth);
      const last = sampleSec(3 * spanWidth / 4, spanWidth);
      if (first !== undefined && last !== undefined) {
        const difference = Math.abs(last - first);
        if (difference > 1e-6) step = 2 * difference * width / spanWidth;
      }
    }
    return picturePreviewRates.find(rate => step * rate >= 1) ?? picturePreviewRates.at(-1)!;
  }, [positions.length, sourceAt, sourceSecondsAt, spanWidth, timed, width]);
  const fineSelection = useMemo(() => density === 2 ? undefined : { ...selection, samplesPerSecond: density }, [density, selection]);
  const coarse = useSourcePreview(source, selection, active,
    firstPicture === "visible" ? "picture" : firstPicture === "nearby" ? "nearby-picture" : "detail");
  const fine = useSourcePreview(source, fineSelection, active, "detail");
  const actualAspect = (fine.find(block => block.displayAspectRatio !== undefined)
    ?? coarse.find(block => block.displayAspectRatio !== undefined))?.displayAspectRatio;
  useLayoutEffect(() => {
    if (actualAspect !== undefined) onPictureAspect?.(actualAspect);
  }, [actualAspect, onPictureAspect]);

  useLayoutEffect(() => {
    const element = canvas.current;
    const hasCachedBlocks = coarse.length > 0 || fine.length > 0;
    if ((!active && !hasCachedBlocks) || !element || spanWidth <= 0 || spanHeight <= 0 || width <= 0) return;
    const previous = retained.current?.identity === sourceIdentity ? retained.current.samples : [];
    const previousFine = density > 2 && fine.length === 0 ? previous.filter(entry => entry.density >= density) : [];
    const previousOther = previousFine.length > 0 ? previous.filter(entry => entry.density < density) : previous;
    const sources: readonly FilmstripSamples[] = [
      { density, blocks: fine },
      ...previousFine,
      { density: 2 as const, blocks: coarse },
      ...previousOther,
    ];
    const used = new Map<PicturePreviewRate, Set<SourcePreviewBlock>>();
    let pictures: TimedPictureSample[] | undefined;
    const resolved: { readonly index: number; readonly sample: PictureSample }[] = [];
    for (const [index, seconds] of positions.entries()) {
      if (seconds === undefined) continue;
      const sample = sampleFilmstripAt(sources, seconds) ?? nearestFilmstripPicture(pictures ??= availableFilmstripPictures(sources), seconds);
      if (sample === undefined) continue;
      const blocks = used.get(sample.density) ?? new Set<SourcePreviewBlock>();
      blocks.add(sample.block);
      used.set(sample.density, blocks);
      if (sample.block.image === undefined || sample.tile === null) continue;
      resolved.push({ index, sample });
    }
    const ratio = window.devicePixelRatio || 1;
    const pixelWidth = Math.min(maxCanvasWidth, Math.ceil(spanWidth * ratio));
    const pixelHeight = Math.ceil(spanHeight * ratio);
    const pixelScale = pixelWidth / spanWidth;
    if (element.width !== pixelWidth) element.width = pixelWidth;
    if (element.height !== pixelHeight) element.height = pixelHeight;
    const context = element.getContext("2d");
    if (context === null) return;
    context.clearRect(0, 0, pixelWidth, pixelHeight);
    context.imageSmoothingQuality = "high";
    const backdrop = backdropMode === "checker" ? transparencyPattern(context, element, pixelScale, pixelHeight / spanHeight) : null;
    if (backdrop !== null) context.fillStyle = backdrop;
    const aspect = width / spanHeight;
    let painted = false;
    for (const { index, sample } of resolved) {
      const { block, tile } = sample;
      const { image, atlas } = block;
      if (image === undefined || tile === null) continue;
      const left = Math.round(index * width * pixelScale);
      const right = Math.round((index + 1) * width * pixelScale);
      if (right <= left) continue;
      painted = true;
      const columns = atlas?.columns ?? 1;
      const natural = atlas === undefined ? previewImageSize(image) : undefined;
      const sourceWidth = atlas?.tileWidth ?? natural!.width;
      const sourceHeight = atlas?.tileHeight ?? natural!.height;
      if (fit === "contain") {
        const pad = backdropMode === "none" ? Math.round(2 * pixelScale) : 0;
        const boxW = Math.max(1, right - left - pad * 2);
        const boxH = Math.max(1, pixelHeight - pad * 2);
        const scale = Math.min(boxW / sourceWidth, boxH / sourceHeight);
        const drawW = sourceWidth * scale;
        const drawH = sourceHeight * scale;
        const drawX = left + pad + (boxW - drawW) / 2;
        const drawY = pad + (boxH - drawH) / 2;
        if (backdrop !== null) context.fillRect(drawX, drawY, drawW, drawH);
        context.drawImage(
          image,
          (tile % columns) * sourceWidth,
          Math.floor(tile / columns) * sourceHeight,
          sourceWidth,
          sourceHeight,
          drawX,
          drawY,
          drawW,
          drawH,
        );
      } else {
        if (backdrop !== null) context.fillRect(left, 0, right - left, pixelHeight);
        const cropWidth = Math.min(sourceWidth, sourceHeight * aspect);
        const cropHeight = Math.min(sourceHeight, sourceWidth / aspect);
        context.drawImage(image, (tile % columns) * sourceWidth + (sourceWidth - cropWidth) / 2,
          Math.floor(tile / columns) * sourceHeight + (sourceHeight - cropHeight) / 2, cropWidth, cropHeight,
          left, 0, right - left, pixelHeight);
      }
    }
    if (used.size > 0) retained.current = { identity: sourceIdentity,
      samples: [...used].sort(([left], [right]) => right - left).map(([density, blocks]) => ({ density, blocks: [...blocks] })) };
    if (hasPlaceholder) setPresented(painted);
  }, [active, backdropMode, coarse, density, fine, fit, hasPlaceholder, positions, sourceIdentity, spanWidth, spanHeight, themeRev, width]);

  return <><canvas ref={canvas} className={className} aria-hidden="true"/>{!presented && placeholder}</>;
});
