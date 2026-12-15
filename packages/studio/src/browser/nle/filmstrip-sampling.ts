import { picturePreviewRates, type PicturePreviewRate } from "@hypit/media";
import { mediaSeconds, previewImageSize, sampleTime, sourceBlock, type SourcePreviewBlock } from "../shared/source-preview.js";

type FilmstripSamples = { readonly density: PicturePreviewRate; readonly blocks: readonly SourcePreviewBlock[] };
type PictureSample = {
  readonly block: SourcePreviewBlock;
  readonly density: PicturePreviewRate;
  readonly tile: number | null;
};
type TimedPictureSample = PictureSample & { readonly at: number };

function sampleFilmstripAt(sources: readonly FilmstripSamples[], seconds: number): PictureSample | undefined {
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

function availableFilmstripPictures(sources: readonly FilmstripSamples[]): TimedPictureSample[] {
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

function nearestFilmstripPicture(pictures: readonly TimedPictureSample[], seconds: number): PictureSample | undefined {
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

function selectFilmstripDensity(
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

export function planFilmstrip(timed: boolean, spanWidth: number, tileWidth: number, at: (px: number) => number | undefined) {
  const count = tileWidth > 0 ? Math.ceil(spanWidth / tileWidth) : 0;
  const times = Array.from({ length: count }, (_, i) => {
    const left = i * tileWidth;
    return at((left + Math.min(spanWidth, left + tileWidth)) / 2);
  });
  const positions = times.flatMap(sec => sec === undefined ? [] : [sampleTime(sec)]);
  const density = selectFilmstripDensity(timed, spanWidth, tileWidth, count, at);
  const coarse = { preset: "filmstrip" as const, positions };
  const fine = density === 2 ? undefined : { ...coarse, samplesPerSecond: density };
  return { times, coarse, fine, density, tileWidth };
}

export function drawFilmstrip(ctx: CanvasRenderingContext2D, plan: ReturnType<typeof planFilmstrip>,
  coarse: readonly SourcePreviewBlock[], fine: readonly SourcePreviewBlock[], height: number, scale: number,
  checker: CanvasPattern | null, contain = false, smoothingQuality: ImageSmoothingQuality = "high") {
  const { times, density, tileWidth } = plan;
  const sources: FilmstripSamples[] = [{ density, blocks: fine }, { density: 2, blocks: coarse }];
  let pictures: TimedPictureSample[] | undefined;
  let painted = false;
  ctx.imageSmoothingQuality = smoothingQuality;
  if (checker) ctx.fillStyle = checker;
  for (let i = 0; i < times.length; i++) {
    const seconds = times[i];
    if (seconds === undefined) continue;
    // Only borrow for a missing sample. A resolved gap has a null tile.
    const sample = sampleFilmstripAt(sources, seconds) ?? nearestFilmstripPicture(pictures ??= availableFilmstripPictures(sources), seconds);
    if (!sample || sample.tile === null || !sample.block.image) continue;
    const { image, atlas } = sample.block;
    const columns = atlas?.columns ?? 1;
    const natural = atlas === undefined ? previewImageSize(image) : undefined;
    const sw = atlas?.tileWidth ?? natural!.width;
    const sh = atlas?.tileHeight ?? natural!.height;
    const x = Math.round(i * tileWidth * scale) / scale;
    const width = Math.round((i + 1) * tileWidth * scale) / scale - x;
    if (width <= 0) continue;
    const ratio = contain ? Math.min(width / sw, height / sh) : Math.max(width / sw, height / sh);
    const dw = contain ? sw * ratio : width, dh = contain ? sh * ratio : height;
    const dx = x + (width - dw) / 2, dy = (height - dh) / 2;
    const cropW = dw / ratio, cropH = dh / ratio;
    if (checker) ctx.fillRect(dx, dy, dw, dh);
    ctx.drawImage(image, (sample.tile % columns) * sw + (sw - cropW) / 2,
      Math.floor(sample.tile / columns) * sh + (sh - cropH) / 2, cropW, cropH, dx, dy, dw, dh);
    painted = true;
  }
  return painted;
}
