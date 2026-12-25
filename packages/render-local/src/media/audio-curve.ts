import { open } from "node:fs/promises";
import {
  addExactTemporalValues, addRational, compareExactTemporalValues, compareRational, createRationalTemporalMapEvaluator,
  exactTemporalRational, isAffineTemporalMapPiece, multiplyRational, rational, subtractRational,
  type ExactTemporalValue, type Rational, type TemporalMap, type TemporalMapPiece, type TemporalRange,
} from "@hypit/temporal/algebra";
import { pcmClockIndex } from "./pcm-clock.js";
import { runBoundedMediaProcess } from "./process.js";

type Samples = { readonly first: number; readonly end: number };

function pieceEnd(piece: TemporalMapPiece): Rational {
  if (!isAffineTemporalMapPiece(piece)) return exactTemporalRational(piece.sourceAtEnd);
  return addRational(exactTemporalRational(piece.sourceAtStart), multiplyRational(
    subtractRational(exactTemporalRational(piece.target.end), exactTemporalRational(piece.target.start)),
    rational(BigInt(piece.rate.numerator), BigInt(piece.rate.denominator)),
  ));
}

function continuousReads(pieces: readonly TemporalMapPiece[]): readonly TemporalRange[] {
  const ranges: TemporalRange[] = [];
  let previous: Rational | undefined;
  for (const piece of pieces) {
    const from = exactTemporalRational(piece.sourceAtStart), end = pieceEnd(piece);
    if (compareRational(from, end) >= 0 || (isAffineTemporalMapPiece(piece) && piece.wrap !== undefined)) {
      throw new Error("Curve Audio requires forward unwrapped source reads.");
    }
    const last = ranges.at(-1);
    if (last !== undefined && previous !== undefined && compareRational(from, previous) === 0
        && compareExactTemporalValues(last.end, piece.target.start) === 0) {
      ranges[ranges.length - 1] = { start: last.start, end: piece.target.end };
    } else ranges.push(piece.target);
    previous = end;
  }
  return ranges;
}

function firstAtOrAfter({ first, end }: Samples, position: (sample: number) => Rational, limit: Rational): number {
  while (first < end) {
    const middle = first + Math.floor((end - first) / 2);
    if (compareRational(position(middle), limit) < 0) first = middle + 1;
    else end = middle;
  }
  return first;
}

/** Intersect readable regions of successive clocks on the output PCM grid. */
export function prepareAudioCurveRead(map: TemporalMap, targetStart: ExactTemporalValue, range: TemporalRange, rate: number,
  boundaries: readonly ExactTemporalValue[] = []): readonly (Samples & { readonly at: (sample: number) => number })[] {
  if (boundaries.length === 0) return prepareCurveSection(map, targetStart, range, rate);
  const [stage, ...rest] = map.stages;
  const edges = [range.start, ...boundaries, range.end];
  return edges.slice(1).flatMap((end, index) => {
    const start = edges[index]!;
    const pieces = stage!.pieces.filter(piece => compareExactTemporalValues(piece.target.start, start) >= 0
      && compareExactTemporalValues(piece.target.end, end) <= 0);
    return prepareCurveSection({ stages: [{ ...stage!, pieces }, ...rest] }, targetStart, { start, end }, rate);
  });
}

function prepareCurveSection(map: TemporalMap, targetStart: ExactTemporalValue, range: TemporalRange, rate: number) {
  const origin = exactTemporalRational(targetStart);
  const start = exactTemporalRational(range.start);
  const time = (sample: number) => {
    const value = subtractRational(rational(BigInt(sample), BigInt(rate)), origin);
    return compareRational(start, value) > 0 ? start : value;
  };
  let position = time;
  let regions: readonly Samples[] = [{
    first: pcmClockIndex(addExactTemporalValues(targetStart, range.start), rate),
    end: pcmClockIndex(addExactTemporalValues(targetStart, range.end), rate),
  }];
  for (const [index, stage] of map.stages.entries()) {
    if (stage.posterize !== undefined) {
      throw new Error("Curve Audio does not support posterized time maps.");
    }
    const readable = continuousReads(stage.pieces).map(({ start, end }) => ({
      start: exactTemporalRational(start), end: exactTemporalRational(end),
    }));
    regions = regions.flatMap(region => readable.flatMap(window => {
      const first = firstAtOrAfter(region, position, window.start);
      const end = firstAtOrAfter({ first, end: region.end }, position, window.end);
      return first < end ? [{ first, end }] : [];
    }));
    const evaluate = createRationalTemporalMapEvaluator({ stages: map.stages.slice(0, index + 1) });
    position = (sample: number) => {
      const mapped = evaluate(time(sample), "after");
      if (mapped === undefined) throw new Error("Curve Audio sample is outside a readable region.");
      return mapped.position;
    };
  }
  const at = (sample: number) => {
    const mapped = position(sample);
    const index = Number((2n * mapped.numerator * BigInt(rate) + mapped.denominator) / (2n * mapped.denominator));
    if (!Number.isSafeInteger(index) || index < 0) throw new Error("Curve Audio source sample is outside the local range.");
    return index;
  };
  return regions.map(region => ({ ...region, at }));
}

type Pcm = { readonly data: Float32Array; readonly first: number; readonly channels: number };

async function decode(input: CurveAudioInput, range: Samples): Promise<Pcm> {
  const { ffmpeg, source, rate, channels, signal } = input;
  if ("pcm" in source) {
    signal?.throwIfAborted();
    const length = (range.end - range.first) * channels * 4;
    const file = await open(source.pcm, "r");
    try {
      const buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await file.read(buffer, offset, length - offset, range.first * channels * 4 + offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      return { data: new Float32Array(buffer.buffer, buffer.byteOffset, length / 4), first: range.first, channels };
    } finally { await file.close(); }
  }
  const bytes = await runBoundedMediaProcess({
    executable: ffmpeg,
    argv: ["-hide_banner", "-loglevel", "error", "-nostdin", "-i", source.address, "-map", `0:${source.stream}`,
      "-af", `asetpts=PTS-STARTPTS,aresample=${rate}:first_pts=0,atrim=start_sample=${range.first}:end_sample=${range.end}`,
      "-ac", String(channels), "-ar", String(rate), "-f", "f32le", "pipe:1"],
    timeoutMs: 90_000,
    maxStdoutBytes: (range.end - range.first) * channels * 4 + 32,
    ...(signal === undefined ? {} : { signal }),
  });
  return { data: new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4), first: range.first, channels };
}

async function readGrains(input: CurveAudioInput, centers: readonly number[], padding: number, readable: Samples): Promise<Pcm[]> {
  const result: Pcm[] = [];
  const maxGap = Math.round(input.rate / 16);
  for (let index = 0; index < centers.length; ) {
    const first = Math.max(readable.first, centers[index]! - padding);
    let end = Math.min(readable.end, centers[index]! + padding + 1);
    let next = index + 1;
    while (next < centers.length && centers[next]! - padding <= end + maxGap) {
      end = Math.min(readable.end, centers[next]! + padding + 1);
      next += 1;
    }
    const block = await decode(input, { first, end });
    for (; index < next; index += 1) result.push(block);
  }
  return result;
}

function pcmAt(pcm: Pcm, sample: number, channel: number): number {
  return pcm.data[(sample - pcm.first) * pcm.channels + channel] ?? 0;
}

/** Align the overlap while keeping each read near its clock-derived source position. */
function align(previousPcm: Pcm, currentPcm: Pcm, previous: number, nominal: number,
  hop: number, search: number, stride: number, bounds: Samples): number {
  const low = Math.max(bounds.first, nominal - search);
  const high = Math.min(bounds.end - 1, nominal + search);
  if (previousPcm.data.length === 0 || currentPcm.data.length === 0) return nominal;
  const channels = currentPcm.channels;
  const reference = new Float32Array(Math.ceil(hop / stride) * channels);
  let energy = 0;
  for (let at = 0, i = 0; at < hop; at += stride) {
    for (let channel = 0; channel < channels; channel += 1) {
      const value = pcmAt(previousPcm, previous + at, channel);
      reference[i++] = value;
      energy += value * value;
    }
  }
  if (energy < 1e-8) return nominal;
  let best = nominal;
  let similarity = Number.NEGATIVE_INFINITY;
  const evaluate = (candidate: number) => {
    let dot = 0, candidateEnergy = 0;
    for (let at = -hop, i = 0; at < 0; at += stride) {
      for (let channel = 0; channel < channels; channel += 1) {
        const value = pcmAt(currentPcm, candidate + at, channel);
        dot += value * reference[i++]!;
        candidateEnergy += value * value;
      }
    }
    if (candidateEnergy < 1e-8) return;
    const score = dot / Math.sqrt(energy * candidateEnergy) - 0.03 * Math.abs(candidate - nominal) / search;
    if (score > similarity) { similarity = score; best = candidate; }
  };
  evaluate(nominal);
  for (let offset = low; offset <= high; offset += stride) evaluate(offset);
  const coarse = best;
  for (let offset = Math.max(low, coarse - stride + 1); offset <= Math.min(high, coarse + stride - 1); offset += 1) evaluate(offset);
  return best;
}

type CurveAudioInput = {
  readonly ffmpeg: string;
  readonly source: { readonly address: string; readonly stream: number } | { readonly pcm: string };
  readonly rate: number;
  readonly channels: number;
  readonly map: TemporalMap;
  readonly targetStart: ExactTemporalValue;
  readonly targetRange: TemporalRange;
  readonly boundaries?: readonly ExactTemporalValue[];
  readonly requested: Samples;
  readonly destination: string;
  readonly signal?: AbortSignal;
};

/** Render overlapping, unit-pitch grains on a repeatable output grid shared by preview and delivery. */
export async function renderCurveAudio(input: CurveAudioInput): Promise<void> {
  const { rate, channels, requested, signal } = input;
  const regions = prepareAudioCurveRead(input.map, input.targetStart, input.targetRange, rate, input.boundaries);
  const hop = Math.max(1, Math.round(rate * 0.02));
  const search = Math.max(1, Math.round(rate * 0.01));
  const stride = Math.max(1, Math.round(rate / 12_000));
  const resetHops = 32;
  const bytesPerFrame = channels * 4;
  const output = await open(input.destination, "w");
  try {
    await output.truncate((requested.end - requested.first) * bytesPerFrame);
    for (const region of regions) {
      const { at } = region;
      const first = Math.max(region.first, requested.first);
      const end = Math.min(region.end, requested.end);
      if (first >= end) continue;
      const readable = { first: at(region.first), end: at(region.end - 1) + 1 };
      const center = (index: number) => Math.min(region.end - 1, region.first + index * hop);
      for (let cursor = first; cursor < end; ) {
        signal?.throwIfAborted();
        const firstHop = Math.floor((cursor - region.first) / hop / resetHops) * resetHops;
        const next = Math.min(end, center(firstHop + resetHops * 4) + 1);
        const lastHop = Math.ceil((next - 1 - region.first) / hop);
        const centers = Array.from({ length: lastHop - firstHop + 1 }, (_, index) => at(center(firstHop + index)));
        const blocks = await readGrains(input, centers, hop + search, readable);
        const buffer = Buffer.alloc((next - cursor) * bytesPerFrame);
        let previous = centers[0]!, previousCenter = center(firstHop);
        let previousPcm = blocks[0]!;
        if (previousCenter >= cursor) {
          for (let channel = 0; channel < channels; channel += 1) {
            buffer.writeFloatLE(pcmAt(previousPcm, previous, channel), channel * 4);
          }
        }
        for (let index = firstHop + 1; index <= lastHop; index += 1) {
          const currentCenter = center(index);
          const distance = currentCenter - previousCenter;
          const nominal = centers[index - firstHop]!;
          const pcm = blocks[index - firstHop]!;
          const current = index % resetHops === 0 || currentCenter === region.end - 1
            ? nominal : align(previousPcm, pcm, previous, nominal, distance, search, stride, readable);
          for (let sample = Math.max(previousCenter + 1, cursor); sample <= currentCenter && sample < next; sample += 1) {
            const elapsed = sample - previousCenter;
            const weight = (1 - Math.cos(Math.PI * elapsed / distance)) / 2;
            for (let channel = 0; channel < channels; channel += 1) {
              const value = pcmAt(previousPcm, previous + elapsed, channel) * (1 - weight)
                + pcmAt(pcm, current + elapsed - distance, channel) * weight;
              buffer.writeFloatLE(value, ((sample - cursor) * channels + channel) * 4);
            }
          }
          previous = current;
          previousCenter = currentCenter;
          previousPcm = pcm;
        }
        const position = (cursor - requested.first) * bytesPerFrame;
        for (let offset = 0; offset < buffer.length; ) {
          const { bytesWritten } = await output.write(buffer, offset, buffer.length - offset, position + offset);
          if (bytesWritten === 0) throw new Error("Could not write the rendered Curve Audio samples.");
          offset += bytesWritten;
        }
        cursor = next;
      }
    }
  } finally {
    await output.close();
  }
}
