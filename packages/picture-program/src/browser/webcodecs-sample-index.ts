import { rational, rationalToNumber, type Rational } from "@hypit/temporal/algebra";
import type { WebCodecsParsedTrack } from "./isobmff-demuxer.js";
import type {
  DecoderStream,
  WebCodecsReconstructionMode,
  WebCodecsResolvedSample,
} from "./webcodecs-pool-types.js";

export type LookaheadBudgetContext = {
  readonly activeDecoders: ReadonlySet<DecoderStream>;
  readonly pendingDecoderSlots: ReadonlySet<DecoderStream>;
  readonly activeAcquireStreams: ReadonlyMap<string, number>;
  readonly activeProbeUrls: ReadonlyMap<string, number>;
  readonly maxActiveDecoders: number;
  readonly maxGlobalL1Frames: number;
};

export function trackDiagData(
  track: WebCodecsParsedTrack,
  extra?: Readonly<Record<string, string | number | boolean>>,
): Readonly<Record<string, string | number | boolean>> {
  return {
    codec: track.config.codec,
    width: track.config.codedWidth ?? 0,
    height: track.config.codedHeight ?? 0,
    reorderDepth: track.reorderDepth,
    samples: track.samples.length,
    accel: track.hardwareAcceleration,
    ...(extra ?? {}),
  };
}

export function minWindowFor(track: WebCodecsParsedTrack): number {
  return Math.max(4, track.reorderDepth + 2);
}

export function maxWindowFor(track: WebCodecsParsedTrack): number {
  // Derived strictly from container reorder depth so in-flight surfaces stay compact inside DXVA DPB pools.
  return Math.min(12, Math.max(minWindowFor(track) + 2, track.reorderDepth + 4));
}

export function l1CapForTrack(track: WebCodecsParsedTrack): number {
  // Keep L1 VideoFrame staging strictly bounded by container reorder depth;
  // multi-frame temporal and scrub retention lives exclusively in L2 GPU textures.
  return Math.min(12, Math.max(maxWindowFor(track) + 1, track.reorderDepth + 4));
}

export function configForStsd(track: WebCodecsParsedTrack, stsdIndex: number): VideoDecoderConfig {
  return track.stsdConfigs[stsdIndex] ?? track.config;
}

export function sampleToleranceUs(durationUs: number): number {
  const fortyPct = Math.floor(durationUs * 0.4);
  if (fortyPct >= 10) return fortyPct;
  return Math.max(1, Math.min(fortyPct, Math.floor(durationUs * 0.45)));
}

export function isTargetSkippedPast(
  stream: DecoderStream,
  targetDecodeIndex: number,
  targetPtsUs: number,
  toleranceUs: number,
): boolean {
  return stream.lastFedDecodeIndex >= targetDecodeIndex
    && stream.maxEmittedPtsUs > targetPtsUs + Math.max(toleranceUs, 2_000)
    && !stream.l1Frames.has(targetDecodeIndex);
}

/**
 * Maximum lookahead frames past the caller's decode index that can remain in flight
 * (emitted in L1 + queued + buffered inside the hardware decoder's internal DPB)
 * without overflowing either `l1CapForTrack(track)` or this stream's fair share of
 * `maxGlobalL1Frames` across live decoders.
 * Exact conservation bound: `max(1, keptAtOrBefore) + reorderDepth + futureSpan <= effectiveCap`.
 */
export function computeMaxSafeLookahead(
  stream: DecoderStream,
  track: WebCodecsParsedTrack,
  targetPtsUs: number,
  toleranceUs: number,
  keepCutoff: number,
  budget: LookaheadBudgetContext,
): number {
  let keptAtOrBefore = 0;
  const upperPts = targetPtsUs + toleranceUs;
  for (const entry of stream.l1Frames.values()) {
    if (entry.ptsUs >= keepCutoff && entry.ptsUs <= upperPts) keptAtOrBefore++;
  }
  // Always reserve at least 1 slot for the target frame itself (even before it emits into L1).
  const reservedAtOrBefore = Math.max(1, keptAtOrBefore);
  // Count concurrently-acquiring streams alongside active/pending decoder slots so frame-0
  // ramp-up across N concurrent tracks divides `maxGlobalL1Frames` fairly before all tracks
  // finish container header parsing (preventing Track 1 from over-feeding and overflowing L1).
  const liveKeys = new Set<string>();
  const activeUrls = new Set<string>();
  for (const s of budget.activeDecoders) {
    liveKeys.add(s.key);
    activeUrls.add(s.url);
  }
  for (const s of budget.pendingDecoderSlots) {
    liveKeys.add(s.key);
    activeUrls.add(s.url);
  }
  for (const key of budget.activeAcquireStreams.keys()) {
    liveKeys.add(key);
    const sepIdx = key.indexOf("\u0000");
    activeUrls.add(sepIdx >= 0 ? key.slice(sepIdx + 1) : key);
  }
  let concurrentCount = liveKeys.size;
  for (const url of budget.activeProbeUrls.keys()) {
    if (!activeUrls.has(url)) concurrentCount += 1;
  }
  const liveDecoders = Math.max(1, Math.min(budget.maxActiveDecoders, concurrentCount));
  const effectiveCap = Math.min(l1CapForTrack(track), Math.floor(budget.maxGlobalL1Frames / liveDecoders));
  return Math.max(0, effectiveCap - reservedAtOrBefore - track.reorderDepth);
}

export function findPresentIndexForTime(
  track: WebCodecsParsedTrack,
  target: Rational,
  side: "before" | "after",
  reconstruction: "sided" | "nearest",
): number {
  const order = track.presentOrder;
  const tNum = target.numerator;
  const tDen = target.denominator;
  const ts = track.timescale;
  const cmpAt = (idx: number): bigint => track.samples[order[idx]!]!.ptsTicks * tDen - tNum * ts;
  let low = 0;
  let high = order.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const cmp = cmpAt(mid);
    if (cmp < 0n || (cmp === 0n && side === "after" && reconstruction === "sided")) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  const lower = Math.max(0, low - 1);
  if (reconstruction === "nearest") {
    const upper = Math.min(order.length - 1, low);
    const rawLow = cmpAt(lower);
    const rawHigh = cmpAt(upper);
    const dLow = rawLow < 0n ? -rawLow : rawLow;
    const dHigh = rawHigh < 0n ? -rawHigh : rawHigh;
    return dLow <= dHigh ? lower : upper;
  }
  return lower;
}

export function findPresentPairForTime(
  track: WebCodecsParsedTrack,
  target: Rational,
): { readonly primaryIndex: number; readonly secondaryIndex?: number; readonly alpha: number; readonly spanUs: number } {
  const order = track.presentOrder;
  const tNum = target.numerator;
  const tDen = target.denominator;
  const ts = track.timescale;
  const cmpAt = (idx: number): bigint => track.samples[order[idx]!]!.ptsTicks * tDen - tNum * ts;
  let low = 0;
  let high = order.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (cmpAt(mid) < 0n) low = mid + 1;
    else high = mid;
  }
  if (low < order.length && cmpAt(low) === 0n) {
    return { primaryIndex: low, alpha: 0, spanUs: 0 };
  }
  const lower = Math.max(0, low - 1);
  const upper = Math.min(order.length - 1, low);
  if (lower === upper) {
    return { primaryIndex: lower, alpha: 0, spanUs: 0 };
  }
  const sampleA = track.samples[order[lower]!]!;
  const sampleB = track.samples[order[upper]!]!;
  const spanTicks = sampleB.ptsTicks - sampleA.ptsTicks;
  if (spanTicks <= 0n) {
    return { primaryIndex: lower, alpha: 0, spanUs: 0 };
  }
  const alphaNum = tNum * ts - sampleA.ptsTicks * tDen;
  const alphaDen = spanTicks * tDen;
  const alpha = Math.max(0, Math.min(1, rationalToNumber(rational(alphaNum, alphaDen))));
  // Symmetric boundary snap at both bracket endpoints.
  if (alpha <= 1e-4) return { primaryIndex: lower, alpha: 0, spanUs: 0 };
  if (alpha >= 1 - 1e-4) return { primaryIndex: upper, alpha: 0, spanUs: 0 };
  return { primaryIndex: lower, secondaryIndex: upper, alpha, spanUs: Math.max(0, sampleB.ptsUs - sampleA.ptsUs) };
}

export function shouldSkipOpenGopRaslSample(
  stream: DecoderStream,
  track: WebCodecsParsedTrack,
  sampleIndex: number,
): boolean {
  const startIdx = stream.streamStartIndex;
  if (startIdx <= 0 || sampleIndex <= startIdx) return false;
  const startSample = track.samples[startIdx];
  const sample = track.samples[sampleIndex];
  return startSample?.openGopKey === true
    && sample?.isRasl === true
    && sample.openGopAnchorIndex === startIdx;
}

export function canStreamContinue(
  stream: DecoderStream,
  track: WebCodecsParsedTrack,
  targetDecodeIndex: number,
): boolean {
  if (!stream.decoder || stream.decoder.state !== "configured" || stream.decoderError !== null) return false;
  if (stream.needsKey || stream.streamStartIndex < 0 || targetDecodeIndex < stream.streamStartIndex) return false;
  const target = track.samples[targetDecodeIndex]!;
  if (target.stsdIndex !== stream.configuredStsdIndex) return false;
  if (targetDecodeIndex > stream.lastFedDecodeIndex && track.stsdConfigs.length > 1) {
    for (let i = stream.lastFedDecodeIndex + 1; i <= targetDecodeIndex; i++) {
      if (track.samples[i]!.stsdIndex !== stream.configuredStsdIndex) return false;
    }
  }
  const isFlushing = stream.lifecycle === "flushing" || stream.flushPromise !== null;
  if (isFlushing) {
    // A flushing decoder can ONLY drain frames already fed into its reorder pipeline — never accept new chunks.
    return targetDecodeIndex <= stream.lastFedDecodeIndex
      && target.ptsUs >= stream.minRetainedPtsUs
      && target.ptsUs > stream.maxEmittedPtsUs;
  }
  if (stream.lifecycle !== "configured") return false;
  const inCurrentGopOrAhead = targetDecodeIndex > stream.lastFedDecodeIndex
    && (targetDecodeIndex <= stream.lastFedDecodeIndex + 96 || target.keyIndex <= stream.lastFedDecodeIndex + 1)
    && !shouldSkipOpenGopRaslSample(stream, track, targetDecodeIndex);
  // WebCodecs VideoDecoder emits frames in strictly monotonic PTS order echoing EncodedVideoChunk.timestamp.
  // Once maxEmittedPtsUs is passed (and L1 missed), any target.ptsUs <= maxEmittedPtsUs or < minRetainedPtsUs
  // can never emerge from the current pipeline without resetting.
  const stillInReorderPipeline = targetDecodeIndex <= stream.lastFedDecodeIndex
    && !shouldSkipOpenGopRaslSample(stream, track, targetDecodeIndex)
    && target.ptsUs >= stream.minRetainedPtsUs
    && target.ptsUs > stream.maxEmittedPtsUs;
  return inCurrentGopOrAhead || stillInReorderPipeline;
}

export function isUnsupportedDecoderConfigError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const name = (error as { readonly name?: unknown }).name;
  const message = (error as { readonly message?: unknown }).message;
  return name === "NotSupportedError"
    || name === "OperationError"
    || (typeof message === "string" && /unsupported configuration/i.test(message));
}

export function resolveSampleForTrack(
  track: WebCodecsParsedTrack,
  targetTime: Rational,
  side: "before" | "after",
  reconstruction: WebCodecsReconstructionMode,
): WebCodecsResolvedSample | null {
  if (track.presentOrder.length === 0) return null;
  if (reconstruction === "frame-blend" || reconstruction === "optical-flow") {
    const pair = findPresentPairForTime(track, targetTime);
    const primaryDecodeIndex = track.presentOrder[pair.primaryIndex]!;
    const primarySample = track.samples[primaryDecodeIndex]!;
    const primaryPtsRat = rational(primarySample.ptsTicks, track.timescale);
    if (pair.secondaryIndex === undefined || pair.alpha <= 1e-4) {
      return { primaryDecodeIndex, primaryPtsUs: primarySample.ptsUs, primaryPtsRat };
    }
    const secondaryDecodeIndex = track.presentOrder[pair.secondaryIndex]!;
    const secondaryPtsUs = track.samples[secondaryDecodeIndex]!.ptsUs;
    return {
      primaryDecodeIndex,
      primaryPtsUs: primarySample.ptsUs,
      primaryPtsRat,
      secondaryDecodeIndex,
      secondaryPtsUs,
      blendAlpha: pair.alpha,
    };
  }
  const presentIdx = findPresentIndexForTime(track, targetTime, side, reconstruction);
  const primaryDecodeIndex = track.presentOrder[presentIdx]!;
  const primarySample = track.samples[primaryDecodeIndex]!;
  const primaryPtsUs = primarySample.ptsUs;
  const primaryPtsRat = rational(primarySample.ptsTicks, track.timescale);
  const nextPresentIdx = presentIdx + 1 < track.presentOrder.length ? presentIdx + 1 : -1;
  const nextSample = nextPresentIdx >= 0 ? track.samples[track.presentOrder[nextPresentIdx]!] : undefined;
  const frameDurationRat = nextSample !== undefined && nextSample.ptsTicks > primarySample.ptsTicks
    ? rational(nextSample.ptsTicks - primarySample.ptsTicks, track.timescale)
    : undefined;
  return {
    primaryDecodeIndex,
    primaryPtsUs,
    primaryPtsRat,
    ...(frameDurationRat === undefined ? {} : { frameDurationRat }),
  };
}

export function computeTrackFrameDurationRat(track: WebCodecsParsedTrack | null | undefined): Rational | null {
  if (!track || track.presentOrder.length < 2) return null;
  const order = track.presentOrder;
  const limit = Math.min(order.length - 1, 16);
  let sumTicks = 0n;
  let count = 0n;
  for (let i = 0; i < limit; i++) {
    const a = track.samples[order[i]!]!.ptsTicks;
    const b = track.samples[order[i + 1]!]!.ptsTicks;
    if (b > a) { sumTicks += b - a; count += 1n; }
  }
  if (count > 0n) return rational(sumTicks, track.timescale * count);
  const first = track.samples[order[0]!]!.ptsTicks;
  const last = track.samples[order[order.length - 1]!]!.ptsTicks;
  return last > first ? rational(last - first, track.timescale * BigInt(order.length - 1)) : null;
}
