import { mediaPreviewSampleRate, waveformPeaksPerBlock, waveformPreviewResolution, type MediaAudioPeaks } from "@hypit/media";

/** Build a Media waveform block selection covering [0, duration] at the coarsest tier with >= 2 peaks per column. */
export function fullClipWaveformSelection(duration: number, columns: number): {
  readonly preset: "waveform";
  readonly samplesPerPeak: number;
  readonly blocks: readonly number[];
} | undefined {
  if (!(duration > 0) || !(columns > 0)) return undefined;
  const samplesPerPeak = waveformPreviewResolution(duration / columns / 2);
  const blockSamples = samplesPerPeak * waveformPeaksPerBlock;
  const blockCount = Math.min(64, Math.ceil(Math.round(duration * mediaPreviewSampleRate) / blockSamples));
  if (blockCount <= 0) return undefined;
  return {
    preset: "waveform",
    samplesPerPeak,
    blocks: Array.from({ length: blockCount }, (_, i) => i),
  };
}

type WaveformBlock = { readonly start: number; readonly envelope?: MediaAudioPeaks };

export type WaveformTier = {
  readonly resolution: number;
  readonly tiles: ReadonlyMap<number, MediaAudioPeaks>;
  readonly sortedTiles: readonly (readonly [number, MediaAudioPeaks])[];
};

/** Prefer the finest complete tier. With only partial data, show the tier covering the most time. */
export function selectWaveformTier(blocks: readonly WaveformBlock[], from: number, to: number): WaveformTier | undefined {
  const tiers = new Map<number, { tiles: Map<number, MediaAudioPeaks>; coverage: number }>();
  const first = Math.min(from, to) * mediaPreviewSampleRate;
  const last = Math.max(from, to) * mediaPreviewSampleRate;
  for (const block of blocks) {
    const envelope = block.envelope;
    if (envelope === undefined) continue;
    const resolution = envelope.samplesPerPeak;
    const tile = Math.round(block.start * mediaPreviewSampleRate / (resolution * waveformPeaksPerBlock));
    const start = tile * resolution * waveformPeaksPerBlock;
    const end = start + envelope.sampleCount;
    const tier = tiers.get(resolution) ?? { tiles: new Map(), coverage: 0 };
    tier.tiles.set(tile, envelope);
    tier.coverage += Math.max(0, Math.min(last, end) - Math.max(first, start));
    tiers.set(resolution, tier);
  }
  const best = [...tiers].filter(([, tier]) => tier.coverage > 0).sort(([a, left], [b, right]) => {
    // The last PCM bucket ends at the nearest sample on the accepted Media clock.
    const complete = (coverage: number) => coverage >= last - first - 0.5;
    if (complete(left.coverage) && complete(right.coverage)) return a - b;
    return right.coverage - left.coverage || a - b;
  })[0];
  return best === undefined ? undefined : {
    resolution: best[0],
    tiles: best[1].tiles,
    sortedTiles: [...best[1].tiles].sort(([a], [b]) => a - b),
  };
}

/** Rasterize the source envelope over adjacent display-column boundaries. */
export function rasterizeWaveform(
  tier: WaveformTier, from: number, to: number, columns: number, sourceAt?: (fraction: number) => number,
): Float32Array {
  const { resolution, tiles, sortedTiles: samples } = tier;
  const forward = to >= from;
  const scale = mediaPreviewSampleRate / resolution;
  const span = to - from;
  const invColumns = 1 / columns;
  const position = sourceAt !== undefined
    ? (x: number) => sourceAt((forward ? x : columns - x) * invColumns) * scale
    : (x: number) => (from + span * ((forward ? x : columns - x) * invColumns)) * scale;
  let cachedTileId = -1;
  let cachedTile: MediaAudioPeaks | undefined;
  const getTile = (tile: number): MediaAudioPeaks | undefined => {
    if (tile === cachedTileId) return cachedTile;
    cachedTileId = tile;
    cachedTile = tiles.get(tile);
    return cachedTile;
  };
  const boundary = (at: number) => {
    const index = Math.floor(at);
    const tile = Math.floor(index / waveformPeaksPerBlock);
    const current = getTile(tile);
    const head = index - tile * waveformPeaksPerBlock;
    if (current === undefined || head >= current.peaks.length) return 0;
    const here = index + Math.min(1, current.sampleCount / resolution - head) * 0.5;
    const amplitude = current.peaks[head]!;
    const adjacent = at < here ? index - 1 : index + 1;
    const nextTile = Math.floor(adjacent / waveformPeaksPerBlock);
    const next = nextTile === tile ? current : getTile(nextTile);
    const nextHead = adjacent - nextTile * waveformPeaksPerBlock;
    const other = next?.peaks[nextHead];
    if (next === undefined || other === undefined) return amplitude;
    const nextCenter = adjacent + Math.min(1, next.sampleCount / resolution - nextHead) * 0.5;
    const fraction = (at - here) / (nextCenter - here);
    return amplitude + (other - amplitude) * fraction;
  };

  const result = new Float32Array(columns);
  let cursor = 0;
  let left = position(0);
  let leftBoundaryPeak = boundary(left);
  const sampleLen = samples.length;
  for (let x = 0; x < columns; x += 1) {
    const right = position(x + 1);
    const rightBoundaryPeak = boundary(right);
    let peak = leftBoundaryPeak > rightBoundaryPeak ? leftBoundaryPeak : rightBoundaryPeak;
    while (cursor < sampleLen && (samples[cursor]![0] + 1) * waveformPeaksPerBlock <= left) cursor += 1;
    for (let i = cursor; i < sampleLen; i += 1) {
      const [tile, envelope] = samples[i]!;
      const offset = tile * waveformPeaksPerBlock;
      if (offset > right) break;
      const peaks = envelope.peaks;
      const first = Math.max(0, Math.floor(left - offset));
      const last = Math.min(peaks.length - 1, Math.floor(right - offset));
      const envelopeSamples = envelope.sampleCount / resolution;
      for (let j = first; j <= last; j += 1) {
        const rem = envelopeSamples - j;
        const at = offset + j + (rem >= 1 ? 0.5 : rem * 0.5);
        if (at >= left && at <= right) {
          const p = peaks[j]!;
          if (p > peak) peak = p;
        }
      }
    }
    // Make quiet peaks readable in compact bands while keeping silence at zero.
    result[forward ? x : columns - 1 - x] = Math.cbrt(peak);
    left = right;
    leftBoundaryPeak = rightBoundaryPeak;
  }
  return result;
}
