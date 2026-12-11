import { picturePreviewRates, type PicturePreviewRate } from "@hypit/media";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { readCheckerThemeColors, usePreviewThemeRevision } from "./preview-theme.js";
import { mediaSeconds, previewImageSize, sampleTime, sourceBlock, useSourcePreview, type PreviewSource, type SourcePreviewBlock } from "./source-preview.js";

type FilmstripSize = { readonly width: number; readonly height: number };
type FilmstripSamples = { readonly density: PicturePreviewRate; readonly blocks: readonly SourcePreviewBlock[] };
type PictureSample = {
  readonly block: SourcePreviewBlock;
  readonly density: PicturePreviewRate;
  readonly tile: number | null;
};
type TimedPictureSample = PictureSample & { readonly at: number };

const checkerSize = 6;
const maxCanvasWidth = 8192;
const backingStep = 512;
const backingShrinkThreshold = 1024;
let checkerTile: { readonly base: string; readonly contrast: string; readonly canvas: HTMLCanvasElement } | undefined;
const checkerPatterns = new WeakMap<CanvasRenderingContext2D, {
  tile: HTMLCanvasElement;
  scaleX: number;
  scaleY: number;
  pattern: CanvasPattern;
}>();

function bucketCanvasWidth(current: number, needed: number, interacting: boolean): number {
  if (needed <= 0) return 0;
  if (needed >= maxCanvasWidth) return maxCanvasWidth;
  if (current >= needed && current <= maxCanvasWidth) {
    if (interacting || current - needed < backingShrinkThreshold) return current;
  }
  if (needed <= 128) return 128;
  if (needed <= 256) return 256;
  return Math.min(maxCanvasWidth, Math.ceil(needed / backingStep) * backingStep);
}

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
  const cached = checkerPatterns.get(context);
  if (cached !== undefined && cached.tile === checkerTile.canvas) {
    if (cached.scaleX !== scaleX || cached.scaleY !== scaleY) {
      cached.pattern.setTransform(new DOMMatrix([scaleX, 0, 0, scaleY, 0, 0]));
      cached.scaleX = scaleX;
      cached.scaleY = scaleY;
    }
    return cached.pattern;
  }
  const pattern = context.createPattern(checkerTile.canvas, "repeat");
  if (pattern === null) return null;
  pattern.setTransform(new DOMMatrix([scaleX, 0, 0, scaleY, 0, 0]));
  checkerPatterns.set(context, { tile: checkerTile.canvas, scaleX, scaleY, pattern });
  return pattern;
}

function sampleAt(sources: readonly FilmstripSamples[], seconds: number): PictureSample | undefined {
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
}

function availablePictures(sources: readonly FilmstripSamples[]): TimedPictureSample[] {
  const pictures: TimedPictureSample[] = [];
  const seen = new Set<SourcePreviewBlock>();
  for (const { blocks, density } of sources) for (const block of blocks) {
    if (block.image === undefined || seen.has(block)) continue;
    seen.add(block);
    if (block.atlas !== undefined) {
      for (const { at, tile } of block.atlas.samples) pictures.push({ block, density, tile, at: mediaSeconds(at) });
    } else {
      const at = block.positions?.[0];
      pictures.push({ block, density, tile: 0,
        at: at === undefined ? (Number.isFinite(block.start) ? block.start : 0) : mediaSeconds(at) });
    }
  }
  if (pictures.length > 1) pictures.sort((left, right) => left.at - right.at);
  return pictures;
}

function nearestPicture(pictures: readonly TimedPictureSample[], seconds: number): PictureSample | undefined {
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

export const SourceFilmstrip = memo(function SourceFilmstrip({ source, sourceAt, sourceSecondsAt, tileRatio, layout,
  active = true, interacting = false, bucketWidth = false, firstPicture, timed = false, fit = "cover", backdrop: backdropMode = "checker", onPictureAspect, className, placeholder }: {
  readonly source: PreviewSource;
  readonly sourceAt?: (pixels: number, spanWidth: number) => ExactTemporalValue | undefined;
  readonly sourceSecondsAt?: (pixels: number, spanWidth: number) => number | undefined;
  readonly tileRatio: number | "fill";
  readonly layout?: FilmstripSize;
  readonly active?: boolean;
  readonly interacting?: boolean;
  readonly bucketWidth?: boolean;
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
  const paintedIdentity = useRef<string>(undefined);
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
        if (sec !== undefined && !interacting) exact.push(sampleTime(sec));
      }
    } else if (sourceAt !== undefined) {
      for (let index = 0; index < count; index += 1) {
        const left = index * width;
        const pos = sourceAt((left + Math.min(spanWidth, left + width)) / 2, spanWidth);
        if (pos !== undefined) {
          secs[index] = mediaSeconds(pos);
          if (!interacting) exact.push(pos);
        }
      }
    }
    return { positions: secs, exactPositions: exact };
  }, [interacting, sourceAt, sourceSecondsAt, spanWidth, tileRatio, width]);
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
    // Use local source-clock motion within each tile. Cuts and gaps do not define the sampling scale.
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
  const allowFetch = !interacting;
  const coarse = useSourcePreview(source, selection, active,
    firstPicture === "visible" ? "picture" : firstPicture === "nearby" ? "nearby-picture" : "detail", allowFetch);
  const fine = useSourcePreview(source, fineSelection, active, "detail", allowFetch);
  const actualAspect = (fine.find(block => block.displayAspectRatio !== undefined)
    ?? coarse.find(block => block.displayAspectRatio !== undefined))?.displayAspectRatio;
  useLayoutEffect(() => {
    if (actualAspect !== undefined) onPictureAspect?.(actualAspect);
  }, [actualAspect, onPictureAspect]);

  const useBucket = !observeSize && (bucketWidth || spanWidth > 64);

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
      // A resolved gap has a null tile. Only a missing sample borrows a nearby picture.
      const sample = sampleAt(sources, seconds) ?? nearestPicture(pictures ??= availablePictures(sources), seconds);
      if (sample === undefined) continue;
      const blocks = used.get(sample.density) ?? new Set<SourcePreviewBlock>();
      blocks.add(sample.block);
      used.set(sample.density, blocks);
      if (sample.block.image === undefined || sample.tile === null) continue;
      resolved.push({ index, sample });
    }
    // Never clear an already-painted canvas for the same source identity while waiting for replacement frames.
    if (resolved.length === 0 && paintedIdentity.current === sourceIdentity && fine.length === 0 && coarse.length === 0) return;
    const ratio = window.devicePixelRatio || 1;
    const pixelWidth = Math.min(maxCanvasWidth, Math.ceil(spanWidth * ratio));
    const pixelHeight = Math.ceil(spanHeight * ratio);
    const pixelScale = pixelWidth / spanWidth;
    const allocWidth = useBucket ? bucketCanvasWidth(element.width, pixelWidth, interacting) : pixelWidth;
    if (element.width !== allocWidth) element.width = allocWidth;
    if (element.height !== pixelHeight) element.height = pixelHeight;
    if (useBucket && allocWidth !== pixelWidth) {
      const cssWidth = `${allocWidth / pixelScale}px`;
      if (element.style.width !== cssWidth) element.style.width = cssWidth;
      if (element.style.maxWidth !== "none") element.style.maxWidth = "none";
    } else {
      if (element.style.width) element.style.width = "";
      if (element.style.maxWidth) element.style.maxWidth = "";
    }
    const context = element.getContext("2d");
    if (context === null) return;
    context.clearRect(0, 0, allocWidth, pixelHeight);
    context.imageSmoothingQuality = interacting ? "low" : "high";
    const clipped = allocWidth > pixelWidth;
    if (clipped) {
      context.save();
      context.beginPath();
      context.rect(0, 0, pixelWidth, pixelHeight);
      context.clip();
    }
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
    if (clipped) context.restore();
    if (painted) paintedIdentity.current = sourceIdentity;
    if (used.size > 0) retained.current = { identity: sourceIdentity,
      samples: [...used].sort(([left], [right]) => right - left).map(([density, blocks]) => ({ density, blocks: [...blocks] })) };
    if (hasPlaceholder) setPresented(painted);
  }, [active, backdropMode, coarse, density, fine, fit, hasPlaceholder, interacting, positions, sourceIdentity, spanWidth, spanHeight, themeRev, useBucket, width]);

  return <><canvas ref={canvas} className={className} aria-hidden="true"/>{!presented && placeholder}</>;
});
