import { decimalToRational, rational, rationalToNumber, type Rational } from "@hypit/temporal/algebra";
import {
  readCachedSampleBytes,
  splitTrackUrl,
  tryReadCachedSampleBytesSync,
  warmByteRangeCacheAsync,
  type ByteRangeChunk,
} from "./byte-range-loader.js";
import {
  parseIsobmffVideoTrack,
  type WebCodecsParsedTrack,
  type WebCodecsVideoSample,
} from "./isobmff-demuxer.js";

export type { WebCodecsParsedTrack, WebCodecsVideoSample };

export type WebCodecsDecodeMode = "sequential" | "scrub";

export type WebCodecsVideoPoolStats = {
  readonly decoderResets: number;
  readonly decoderMode: "hw" | "sw" | "mixed" | "none";
  readonly peakInFlightSurfaces: number;
  readonly activeDecoders: number;
  readonly l1Frames: number;
  readonly peakL1Frames: number;
};

export type WebCodecsPoolDiagnosticEvent = {
  readonly kind: "decoder-stall" | "decoder-reset" | "decoder-fallback-sw";
  readonly detail?: string;
  readonly data?: Readonly<Record<string, string | number | boolean>>;
};

type DecoderLifecycle = "idle" | "configured" | "flushing" | "closed";

type DecodedL1Entry = {
  readonly decodeIndex: number;
  readonly ptsUs: number;
  readonly frame: VideoFrame;
  readonly insertedSeq: number;
  lastAccessSeq: number;
};

type FrameWaiter = {
  readonly targetDecodeIndex: number;
  readonly targetPtsUs: number;
  readonly toleranceUs: number;
  readonly resolve: (ownedFrame: VideoFrame) => void;
  readonly reject: (reason: unknown) => void;
};

type InFlightSubscriber = {
  readonly signal: AbortSignal | undefined;
  readonly onAbort: () => void;
  readonly resolve: (ownedFrame: VideoFrame) => void;
  readonly reject: (reason: unknown) => void;
};

type InFlightDecode = {
  readonly key: string;
  readonly controller: AbortController;
  readonly subscribers: Set<InFlightSubscriber>;
};

type TrackCache = {
  readonly url: string;
  trackPromise: Promise<WebCodecsParsedTrack | null>;
  track: WebCodecsParsedTrack | null;
  unsupported: boolean;
  readonly rangeCache: ByteRangeChunk[];
  rangeCacheBytes: number;
  prefetchingRange: boolean;
  /** Consecutive hardware decoder stalls observed on this track (drives per-track `prefer-software` escalation). */
  hwStallCount: number;
  /** Single-flight deduplication for concurrent decodes of identical `(url, decodeIndex)`. */
  readonly inFlightDecodes: Map<string, InFlightDecode>;
};

type DecoderStream = {
  key: string;
  readonly url: string;
  readonly trackCache: TrackCache;
  /** Stream-owned L1 decoded VideoFrame staging cache keyed by exact `decodeIndex`. */
  readonly l1Frames: Map<number, DecodedL1Entry>;
  /** Exact FIFO map from fed chunk `ptsUs` to queued `decodeIndex` values for unambiguous L1 keying on output. */
  readonly pendingDecodeByPts: Map<number, number[]>;
  decoder: VideoDecoder | null;
  decoderGen: number;
  /** Updates the bound closure generation when an idle, fully-drained decoder is safely reset in place. */
  onSafeReset: ((nextGen: number) => void) | null;
  /** Tombstone set by `releaseStream` / `releaseUrl` / `clear` so in-flight ops can never resurrect a detached stream. */
  released: boolean;
  configuredStsdIndex: number;
  lifecycle: DecoderLifecycle;
  streamStartIndex: number;
  lastFedDecodeIndex: number;
  needsKey: boolean;
  flushPromise: Promise<void> | null;
  decoderError: unknown;
  serial: Promise<void>;
  /** Active decode operations pinning this stream against LRU eviction. */
  activeOps: number;
  /** Monotonic sequence stamp of the most recent read or decode on this stream. */
  lastUsedSeq: number;
  /** Closed-loop AIMD in-flight surface window (L1 frames + decodeQueueSize). */
  windowSize: number;
  /** Frames strictly older than this PTS may be discarded in sequential mode. */
  minKeepPtsUs: number;
  /** Earliest PTS that may still be emitted or present without a decoder reset. */
  minRetainedPtsUs: number;
  /** Highest presentation timestamp already emitted by the current decoder instance. */
  maxEmittedPtsUs: number;
  /** EWMA of inter-output decode duration (ms) for adaptive stall detection. */
  ewmaDecodeMs: number;
  lastOutputAt: number;
  readonly waiters: Set<FrameWaiter>;
  readonly progressListeners: Set<() => void>;
};

export type WebCodecsVideoPoolDeps = {
  readonly waitForFrame: <T>(promise: Promise<T>, signal?: AbortSignal) => Promise<T>;
  readonly presentExternalFrame?: (source: CanvasImageSource, density: number) => boolean;
  /** Maximum concurrent hardware/software VideoDecoder instances inside this Worker. */
  readonly maxActiveDecoders?: number;
  /** When true (e.g. software WebGPU adapter such as WARP/SwiftShader), prefer software decoding first. */
  readonly preferSoftware?: () => boolean;
  /** Optional privacy-safe diagnostic callback for decoder stalls, sequential resets, and SW fallbacks. */
  readonly onDiagnostic?: (event: WebCodecsPoolDiagnosticEvent) => void;
};

export type WebCodecsResolvedSample = {
  readonly primaryDecodeIndex: number;
  readonly primaryPtsUs: number;
  /** Exact 0-based stream-local presentation time in seconds (`ptsTicks / timescale`). */
  readonly primaryPtsRat: Rational;
  /** Exact rational presentation duration to the next sample in seconds when available. */
  readonly frameDurationRat?: Rational;
  readonly secondaryDecodeIndex?: number;
  readonly secondaryPtsUs?: number;
  readonly blendAlpha?: number;
};

export type WebCodecsAcquiredFrame = {
  readonly frame: VideoFrame;
  readonly release: () => void;
};

export type WebCodecsReconstructionMode = "sided" | "nearest" | "frame-blend" | "optical-flow";

export type WebCodecsPrefetchTarget = {
  readonly targetTime: Rational;
  readonly side?: "before" | "after";
  readonly reconstruction?: WebCodecsReconstructionMode;
  readonly streamKey?: string;
  readonly mode?: WebCodecsDecodeMode;
  readonly signal?: AbortSignal;
};

export type WebCodecsVideoPool = {
  readonly supported: boolean;
  readonly maxActiveDecoders: number;
  setMaxActiveDecoders(limit: number): void;
  probe(url: string, signal?: AbortSignal): Promise<boolean>;
  /** Synchronous coded track dimensions when the container has already been parsed. */
  getTrackDimensions(url: string): { readonly width: number; readonly height: number } | null;
  /** Synchronous exact rational typical coded frame duration in seconds when parsed. */
  getTrackFrameDurationRat(url: string): Rational | null;
  prefetch(url: string, target?: WebCodecsPrefetchTarget): void;
  cancelPrefetches(): void;
  /** Synchronous exact-rational sample index lookup when the track container has already been parsed. */
  resolveSampleAtTime(
    url: string,
    targetTime: Rational,
    side: "before" | "after",
    reconstruction: WebCodecsReconstructionMode,
  ): WebCodecsResolvedSample | null;
  decodeAtDecodeIndex(
    url: string,
    decodeIndex: number,
    signal?: AbortSignal,
    streamKey?: string,
    mode?: WebCodecsDecodeMode,
    retainBehindUs?: number,
  ): Promise<WebCodecsAcquiredFrame | null>;
  decodeAtIndex(
    url: string,
    presentIndex: number,
    signal?: AbortSignal,
    streamKey?: string,
    mode?: WebCodecsDecodeMode,
    retainBehindUs?: number,
  ): Promise<WebCodecsAcquiredFrame | null>;
  presentAtIndex(
    url: string,
    presentIndex: number,
    density: number,
    signal?: AbortSignal,
  ): Promise<boolean>;
  getStats(): WebCodecsVideoPoolStats;
  resetStats(): void;
  /** Close all active VideoDecoders and clear L1 frames (e.g. on GPU device loss) while preserving parsed tracks. */
  resetDecoders(): void;
  releaseStream(streamKey: string): void;
  releaseUrl(url: string): void;
  clear(): void;
};

/**
 * Unified browser ISO BMFF (classic MP4/MOV + fragmented fMP4) Range-streaming demuxer,
 * decoupled generation-stamped WebCodecs VideoDecoder stream executor, and bounded
 * shared read-only L1 decoded-frame staging pool.
 * Shared identically by Export (Headless Chromium), Segment Cache, and Interactive Preview (Studio).
 */
export function createWebCodecsVideoPool(deps: WebCodecsVideoPoolDeps): WebCodecsVideoPool {
  let maxActiveDecoders = Math.max(1, Math.min(12, Math.floor(deps.maxActiveDecoders ?? 6)));
  // Keep global raw hardware VideoFrame staging tightly bounded inside D3D11/DXVA DPB limits
  // while scaling down proportionally on constrained integrated GPUs (`maxActiveDecoders <= 3`).
  let maxGlobalL1Frames = Math.max(12, Math.min(24, maxActiveDecoders * 5));
  const MAX_INTERNAL_PIPELINE_AHEAD = 32;

  const supported = typeof VideoDecoder === "function" && typeof EncodedVideoChunk === "function";
  const tracks = new Map<string, TrackCache>();
  const streams = new Map<string, DecoderStream>();
  const streamsByUrl = new Map<string, Set<DecoderStream>>();
  const activeDecoders = new Set<DecoderStream>();
  const pendingDecoderSlots = new Set<DecoderStream>();
  const activeAcquireStreams = new Map<string, number>();
  const activeProbeUrls = new Map<string, number>();
  const slotWaiters: Array<() => void> = [];
  const activePrefetches = new Map<string, Set<{ readonly controller: AbortController; readonly decodeIndex: number }>>();

  function cancelStreamPrefetches(ownKey: string, keepDecodeIndex?: number): void {
    const bucket = activePrefetches.get(ownKey);
    if (!bucket || bucket.size === 0) return;
    for (const entry of [...bucket]) {
      if (keepDecodeIndex !== undefined && entry.decodeIndex === keepDecodeIndex) continue;
      bucket.delete(entry);
      entry.controller.abort(new DOMException("Superseded by active decode.", "AbortError"));
    }
    if (bucket.size === 0) activePrefetches.delete(ownKey);
  }

  function cancelAllPrefetches(): void {
    for (const bucket of activePrefetches.values()) {
      for (const entry of bucket) {
        entry.controller.abort(new DOMException("Prefetch cancelled.", "AbortError"));
      }
      bucket.clear();
    }
    activePrefetches.clear();
  }

  let l1AccessSeq = 0;
  let statDecoderResets = 0;
  let statPeakInFlight = 0;
  let statPeakL1Frames = 0;
  let statUsedHw = false;
  let statUsedSw = false;

  function trackDiagData(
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

  function minWindowFor(track: WebCodecsParsedTrack): number {
    return Math.max(4, track.reorderDepth + 2);
  }

  function maxWindowFor(track: WebCodecsParsedTrack): number {
    // Derived strictly from container reorder depth so in-flight surfaces stay compact inside DXVA DPB pools.
    return Math.min(12, Math.max(minWindowFor(track) + 2, track.reorderDepth + 4));
  }

  async function parseTrack(url: string, signal?: AbortSignal): Promise<WebCodecsParsedTrack | null> {
    if (!supported) return null;
    return parseIsobmffVideoTrack(url, {
      preferSoftware: deps.preferSoftware?.() === true,
      ...(signal === undefined ? {} : { signal }),
    });
  }

  function closeL1Entry(entry: DecodedL1Entry | undefined): void {
    if (!entry) return;
    try { entry.frame.close(); } catch { /* ignore */ }
  }

  function clearStreamL1(stream: DecoderStream): void {
    for (const entry of stream.l1Frames.values()) closeL1Entry(entry);
    stream.l1Frames.clear();
  }

  function noteStreamEvictedPts(stream: DecoderStream, evictedPtsUs: number): void {
    const nextFloor = evictedPtsUs + 1;
    if (stream.decoder && stream.maxEmittedPtsUs >= evictedPtsUs && nextFloor > stream.minRetainedPtsUs) {
      stream.minRetainedPtsUs = nextFloor;
    }
  }

  function recordFedDecodeIndex(stream: DecoderStream, decodeIndex: number, ptsUs: number): void {
    let queue = stream.pendingDecodeByPts.get(ptsUs);
    if (!queue) {
      queue = [];
      stream.pendingDecodeByPts.set(ptsUs, queue);
    }
    queue.push(decodeIndex);
  }

  function resolveEmittedDecodeIndex(
    stream: DecoderStream,
    track: WebCodecsParsedTrack,
    framePtsUs: number,
  ): number {
    const exactQueue = stream.pendingDecodeByPts.get(framePtsUs);
    if (exactQueue && exactQueue.length > 0) {
      const idx = exactQueue.shift()!;
      if (exactQueue.length === 0) stream.pendingDecodeByPts.delete(framePtsUs);
      return idx;
    }
    // Defensive fallback if a decoder rounds timestamp slightly: pick closest pending chunk first.
    let bestPts: number | undefined;
    let bestDiff = 2_000;
    for (const [pts, queue] of stream.pendingDecodeByPts.entries()) {
      if (queue.length === 0) continue;
      const diff = Math.abs(pts - framePtsUs);
      if (diff <= bestDiff) {
        bestDiff = diff;
        bestPts = pts;
      }
    }
    if (bestPts !== undefined) {
      const queue = stream.pendingDecodeByPts.get(bestPts)!;
      const idx = queue.shift()!;
      if (queue.length === 0) stream.pendingDecodeByPts.delete(bestPts);
      return idx;
    }
    // Final fallback: binary search track's presentation-ordered samples by exact PTS.
    const order = track.presentOrder;
    let lo = 0;
    let hi = order.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (track.samples[order[mid]!]!.ptsUs < framePtsUs) lo = mid + 1;
      else hi = mid;
    }
    let chosen = order[lo]!;
    if (lo > 0) {
      const prev = order[lo - 1]!;
      if (Math.abs(track.samples[prev]!.ptsUs - framePtsUs) < Math.abs(track.samples[chosen]!.ptsUs - framePtsUs)) {
        chosen = prev;
      }
    }
    return chosen;
  }

  function pruneStreamL1Before(stream: DecoderStream, cutoffPtsUs: number): void {
    if (!Number.isFinite(cutoffPtsUs)) return;
    for (const [decodeIndex, entry] of [...stream.l1Frames.entries()]) {
      if (entry.ptsUs < cutoffPtsUs) {
        stream.l1Frames.delete(decodeIndex);
        closeL1Entry(entry);
        noteStreamEvictedPts(stream, entry.ptsUs);
      }
    }
  }

  function pruneStreamL1Outside(stream: DecoderStream, minPtsUs: number, maxPtsUs: number): void {
    for (const [decodeIndex, entry] of [...stream.l1Frames.entries()]) {
      if (entry.ptsUs < minPtsUs || entry.ptsUs > maxPtsUs) {
        stream.l1Frames.delete(decodeIndex);
        closeL1Entry(entry);
        noteStreamEvictedPts(stream, entry.ptsUs);
      }
    }
  }

  function totalGlobalL1Count(): number {
    let total = 0;
    for (const s of streams.values()) total += s.l1Frames.size;
    return total;
  }

  function hasWaiterForDecodeIndex(stream: DecoderStream, decodeIndex: number): boolean {
    for (const waiter of stream.waiters) {
      if (waiter.targetDecodeIndex === decodeIndex) return true;
    }
    return false;
  }

  function evictGlobalL1Overflow(protectedStream: DecoderStream | null, protectedDecodeIndex: number): void {
    let total = totalGlobalL1Count();
    while (total > maxGlobalL1Frames) {
      let victimStream: DecoderStream | null = null;
      let victimKey: number | undefined;
      let victimSeq = Infinity;
      // 1. Reclaim frames from streams without an active/configured decoder, or past sequential
      //    frames from other idle streams (never yanking lookahead from an active decode).
      for (const s of streams.values()) {
        if (s === protectedStream || s.activeOps > 0 || s.waiters.size > 0 || s.l1Frames.size === 0) continue;
        const isLiveConfigured = s.decoder !== null && (s.lifecycle === "configured" || s.lifecycle === "flushing");
        const protectedFloor = isLiveConfigured
          ? (Number.isFinite(s.minKeepPtsUs) ? s.minKeepPtsUs : -Infinity)
          : Infinity;
        for (const [decodeIndex, entry] of s.l1Frames.entries()) {
          if (entry.ptsUs >= protectedFloor) continue;
          if (entry.lastAccessSeq < victimSeq) {
            victimSeq = entry.lastAccessSeq;
            victimStream = s;
            victimKey = decodeIndex;
          }
        }
      }
      // 2a. Next, reclaim already-consumed frames (`lastAccessSeq > insertedSeq`) from idle live
      //     streams before ever touching unconsumed future lookahead (`k+1..k+n`), so forward
      //     sequential playback across concurrent tracks never loses its next frame and resets.
      if (victimStream === null || victimKey === undefined) {
        let oldestConsumedPts = Infinity;
        let oldestConsumedSeq = Infinity;
        for (const s of streams.values()) {
          if (s === protectedStream || s.activeOps > 0 || s.waiters.size > 0 || s.l1Frames.size === 0) continue;
          for (const [decodeIndex, entry] of s.l1Frames.entries()) {
            if (entry.lastAccessSeq <= entry.insertedSeq) continue;
            if (
              s.lastUsedSeq < oldestConsumedSeq
              || (s.lastUsedSeq === oldestConsumedSeq && entry.ptsUs < oldestConsumedPts)
            ) {
              oldestConsumedSeq = s.lastUsedSeq;
              oldestConsumedPts = entry.ptsUs;
              victimStream = s;
              victimKey = decodeIndex;
            }
          }
        }
      }
      // 2b. Multi-track concurrency guard: reclaim already-past (`< minKeepPtsUs`) or
      //     already-consumed (`lastAccessSeq > insertedSeq`) frames from active sibling streams
      //     (`activeOps > 0`) that have no active waiter — zero reset cost — before ever touching
      //     unconsumed future lookahead on idle streams.
      if (victimStream === null || victimKey === undefined) {
        for (const s of streams.values()) {
          if (s === protectedStream || s.l1Frames.size === 0) continue;
          const keepFloor = Number.isFinite(s.minKeepPtsUs) ? s.minKeepPtsUs : -Infinity;
          for (const [decodeIndex, entry] of s.l1Frames.entries()) {
            if (hasWaiterForDecodeIndex(s, decodeIndex)) continue;
            const isPast = entry.ptsUs < keepFloor;
            const isConsumed = entry.lastAccessSeq > entry.insertedSeq;
            if (!isPast && !isConsumed) continue;
            if (entry.lastAccessSeq < victimSeq) {
              victimSeq = entry.lastAccessSeq;
              victimStream = s;
              victimKey = decodeIndex;
            }
          }
        }
      }
      // 2c. Reclaim already-past or already-consumed frames from `protectedStream` itself
      //     (zero reset cost) before evicting any unconsumed future lookahead.
      if ((victimStream === null || victimKey === undefined) && protectedStream !== null) {
        const protectedFloor = Number.isFinite(protectedStream.minKeepPtsUs) ? protectedStream.minKeepPtsUs : -Infinity;
        for (const [decodeIndex, entry] of protectedStream.l1Frames.entries()) {
          if (decodeIndex === protectedDecodeIndex || hasWaiterForDecodeIndex(protectedStream, decodeIndex)) continue;
          const isPast = entry.ptsUs < protectedFloor;
          const isConsumed = entry.lastAccessSeq > entry.insertedSeq;
          if (!isPast && !isConsumed) continue;
          if (entry.insertedSeq < victimSeq) {
            victimSeq = entry.insertedSeq;
            victimStream = protectedStream;
            victimKey = decodeIndex;
          }
        }
      }
      // 3. Last resort (e.g. idle decoders left open by finished clips): reclaim from the
      //    least-recently-used idle stream, evicting its farthest-future speculative lookahead
      //    (`highest ptsUs`) rather than its imminent next frame (`k+1`).
      if (victimStream === null || victimKey === undefined) {
        let lruStream: DecoderStream | null = null;
        let lruStreamSeq = Infinity;
        for (const s of streams.values()) {
          if (s === protectedStream || s.activeOps > 0 || s.waiters.size > 0 || s.l1Frames.size === 0) continue;
          if (s.lastUsedSeq < lruStreamSeq) {
            lruStreamSeq = s.lastUsedSeq;
            lruStream = s;
          }
        }
        if (lruStream !== null) {
          let highestPts = -Infinity;
          for (const [decodeIndex, entry] of lruStream.l1Frames.entries()) {
            if (entry.ptsUs > highestPts) {
              highestPts = entry.ptsUs;
              victimStream = lruStream;
              victimKey = decodeIndex;
            }
          }
        }
      }
      if (victimStream === null || victimKey === undefined) break;
      const victim = victimStream.l1Frames.get(victimKey);
      victimStream.l1Frames.delete(victimKey);
      closeL1Entry(victim);
      if (victim) {
        // Only advance `minRetainedPtsUs` for monotone prefix evictions; evicting a future lookahead
        // frame from an idle stream must not poison `minRetainedPtsUs` for earlier retained frames.
        let hasEarlierRemaining = false;
        for (const rem of victimStream.l1Frames.values()) {
          if (rem.ptsUs < victim.ptsUs) {
            hasEarlierRemaining = true;
            break;
          }
        }
        if (!hasEarlierRemaining) {
          noteStreamEvictedPts(victimStream, victim.ptsUs);
        }
      }
      total -= 1;
    }
  }

  function reclaimIdleL1Frames(keepStream: DecoderStream, onlyConsumedOrPast = false): number {
    let reclaimed = 0;
    for (const s of streams.values()) {
      if (s === keepStream || s.activeOps > 0 || s.waiters.size > 0 || s.l1Frames.size === 0) continue;
      const keepFloor = Number.isFinite(s.minKeepPtsUs) ? s.minKeepPtsUs : -Infinity;
      for (const [decodeIndex, entry] of [...s.l1Frames.entries()]) {
        if (onlyConsumedOrPast && entry.ptsUs >= keepFloor && entry.lastAccessSeq <= entry.insertedSeq) {
          continue;
        }
        s.l1Frames.delete(decodeIndex);
        closeL1Entry(entry);
        let hasEarlierRemaining = false;
        for (const rem of s.l1Frames.values()) {
          if (rem.ptsUs < entry.ptsUs) {
            hasEarlierRemaining = true;
            break;
          }
        }
        if (!hasEarlierRemaining) {
          noteStreamEvictedPts(s, entry.ptsUs);
        }
        reclaimed += 1;
      }
    }
    return reclaimed;
  }

  function trimStreamL1ToCap(stream: DecoderStream, maxEntries: number, protectedDecodeIndex: number): void {
    while (stream.l1Frames.size > maxEntries) {
      let evictKey: number | undefined;
      let oldestPts = Infinity;
      for (const [k, entry] of stream.l1Frames.entries()) {
        if (k === protectedDecodeIndex) continue;
        if (entry.ptsUs < oldestPts) {
          oldestPts = entry.ptsUs;
          evictKey = k;
        }
      }
      if (evictKey === undefined) break;
      const victim = stream.l1Frames.get(evictKey);
      stream.l1Frames.delete(evictKey);
      closeL1Entry(victim);
      if (victim) {
        let hasEarlierRemaining = false;
        for (const rem of stream.l1Frames.values()) {
          if (rem.ptsUs < victim.ptsUs) {
            hasEarlierRemaining = true;
            break;
          }
        }
        if (!hasEarlierRemaining) {
          noteStreamEvictedPts(stream, victim.ptsUs);
        }
      }
    }
  }

  function putL1Frame(
    stream: DecoderStream,
    decodeIndex: number,
    frame: VideoFrame,
    perStreamCap: number,
    alreadyConsumed = false,
  ): void {
    if (stream.released) {
      try { frame.close(); } catch { /* ignore */ }
      return;
    }
    const ptsUs = frame.timestamp;
    if (ptsUs < stream.minKeepPtsUs) {
      noteStreamEvictedPts(stream, ptsUs);
      try { frame.close(); } catch { /* ignore */ }
      return;
    }
    const existing = stream.l1Frames.get(decodeIndex);
    if (existing) {
      if (existing.frame !== frame) closeL1Entry(existing);
      stream.l1Frames.delete(decodeIndex);
    }
    const insertedSeq = ++l1AccessSeq;
    const lastAccessSeq = alreadyConsumed ? ++l1AccessSeq : insertedSeq;
    stream.l1Frames.set(decodeIndex, { decodeIndex, ptsUs, frame, insertedSeq, lastAccessSeq });
    stream.lastUsedSeq = lastAccessSeq;

    // Evict strictly past frames (`entry.ptsUs < stream.minKeepPtsUs`) first; if still over `perStreamCap`,
    // evict by oldest `insertedSeq` (never evicting high-PTS future frames that already passed
    // `maxEmittedPtsUs`, which would guarantee a decoder reset when the playhead reaches them).
    while (stream.l1Frames.size > perStreamCap) {
      let evictKey: number | undefined;
      let oldestPast = Infinity;
      const keepFloor = Number.isFinite(stream.minKeepPtsUs) ? stream.minKeepPtsUs : -Infinity;
      for (const [k, entry] of stream.l1Frames.entries()) {
        if (k === decodeIndex || entry.ptsUs >= keepFloor) continue;
        if (entry.insertedSeq < oldestPast) {
          oldestPast = entry.insertedSeq;
          evictKey = k;
        }
      }
      if (evictKey === undefined) {
        let oldestInserted = Infinity;
        for (const [k, entry] of stream.l1Frames.entries()) {
          if (k === decodeIndex) continue;
          if (entry.insertedSeq < oldestInserted) {
            oldestInserted = entry.insertedSeq;
            evictKey = k;
          }
        }
      }
      if (evictKey === undefined) break;
      const victim = stream.l1Frames.get(evictKey);
      stream.l1Frames.delete(evictKey);
      closeL1Entry(victim);
      if (victim) noteStreamEvictedPts(stream, victim.ptsUs);
    }
    evictGlobalL1Overflow(stream, decodeIndex);
    const totalL1 = totalGlobalL1Count();
    if (totalL1 > statPeakL1Frames) statPeakL1Frames = totalL1;
  }

  function findAndCloneInStreamL1(
    stream: DecoderStream,
    targetDecodeIndex: number,
  ): VideoFrame | null {
    const exact = stream.l1Frames.get(targetDecodeIndex);
    if (!exact) return null;
    try {
      const owned = exact.frame.clone();
      const seq = ++l1AccessSeq;
      exact.lastAccessSeq = seq;
      stream.lastUsedSeq = seq;
      return owned;
    } catch {
      stream.l1Frames.delete(targetDecodeIndex);
      closeL1Entry(exact);
      return null;
    }
  }

  function findAndCloneInUrlL1(
    url: string,
    preferredStream: DecoderStream | undefined,
    targetDecodeIndex: number,
  ): { readonly frame: VideoFrame; readonly donor: DecoderStream } | null {
    if (preferredStream) {
      const hit = findAndCloneInStreamL1(preferredStream, targetDecodeIndex);
      if (hit) return { frame: hit, donor: preferredStream };
    }
    const urlStreams = streamsByUrl.get(url);
    if (!urlStreams) return null;
    for (const s of urlStreams) {
      if (s === preferredStream || s.l1Frames.size === 0) continue;
      const hit = findAndCloneInStreamL1(s, targetDecodeIndex);
      if (hit) return { frame: hit, donor: s };
    }
    return null;
  }

  function notifySlotWaiters(count = 1): void {
    let woken = 0;
    while (woken < count && slotWaiters.length > 0) {
      const next = slotWaiters.shift();
      if (next) {
        woken += 1;
        next();
      }
    }
  }

  function closeStreamDecoder(stream: DecoderStream): void {
    stream.decoderGen += 1;
    activeDecoders.delete(stream);
    pendingDecoderSlots.delete(stream);
    const dec = stream.decoder;
    stream.decoder = null;
    stream.onSafeReset = null;
    stream.configuredStsdIndex = -1;
    stream.lifecycle = "closed";
    stream.flushPromise = null;
    if (dec) {
      dec.ondequeue = null;
      try { dec.close(); } catch { /* ignore */ }
    }
    for (const waiter of stream.waiters) {
      waiter.reject(new DOMException("Decoder closed.", "AbortError"));
    }
    stream.waiters.clear();
    stream.progressListeners.clear();
    stream.pendingDecodeByPts.clear();
    stream.streamStartIndex = -1;
    stream.lastFedDecodeIndex = -1;
    stream.needsKey = true;
    stream.decoderError = null;
    stream.minKeepPtsUs = -Infinity;
    stream.minRetainedPtsUs = -Infinity;
    stream.maxEmittedPtsUs = -Infinity;
    stream.lastOutputAt = 0;
    notifySlotWaiters();
  }

  function notifyProgress(stream: DecoderStream): void {
    for (const listener of [...stream.progressListeners]) {
      try { listener(); } catch { /* ignore */ }
    }
  }

  function evictOneIdleDecoder(keep?: DecoderStream): boolean {
    let victim: DecoderStream | undefined;
    let victimSeq = Infinity;
    for (const candidate of activeDecoders) {
      if (candidate === keep || candidate.activeOps > 0 || candidate.waiters.size > 0) continue;
      if (candidate.lastUsedSeq < victimSeq) {
        victimSeq = candidate.lastUsedSeq;
        victim = candidate;
      }
    }
    if (!victim) return false;
    closeStreamDecoder(victim);
    clearStreamL1(victim);
    return true;
  }

  async function acquireDecoderSlot(stream: DecoderStream, signal?: AbortSignal): Promise<void> {
    while (true) {
      signal?.throwIfAborted();
      if (activeDecoders.has(stream) || pendingDecoderSlots.has(stream)) return;
      while (activeDecoders.size + pendingDecoderSlots.size >= maxActiveDecoders) {
        if (!evictOneIdleDecoder(stream)) break;
      }
      if (activeDecoders.size + pendingDecoderSlots.size < maxActiveDecoders) {
        // Reserve atomically before yielding or instantiating VideoDecoder so concurrent streams
        // never overshoot `maxActiveDecoders`.
        pendingDecoderSlots.add(stream);
        return;
      }
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          const idx = slotWaiters.indexOf(wake);
          if (idx >= 0) slotWaiters.splice(idx, 1);
          reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        };
        slotWaiters.push(wake);
        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }
      });
    }
  }

  function noteTrackAccel(track: WebCodecsParsedTrack): void {
    if (track.hardwareAcceleration === "prefer-hardware") statUsedHw = true;
    else statUsedSw = true;
  }

  function recordInFlight(stream: DecoderStream): number {
    const queue = stream.decoder?.decodeQueueSize ?? 0;
    const total = stream.l1Frames.size + queue;
    if (total > statPeakInFlight) statPeakInFlight = total;
    return total;
  }

  function l1CapForTrack(track: WebCodecsParsedTrack): number {
    // Keep L1 VideoFrame staging strictly bounded by container reorder depth;
    // multi-frame temporal and scrub retention lives exclusively in WebGPU L2 GPUTextures.
    return Math.min(12, Math.max(maxWindowFor(track) + 1, track.reorderDepth + 4));
  }

  function isTargetSkippedPast(
    stream: DecoderStream,
    targetDecodeIndex: number,
    targetPtsUs: number,
    toleranceUs: number,
  ): boolean {
    return stream.lastFedDecodeIndex >= targetDecodeIndex
      && stream.maxEmittedPtsUs > targetPtsUs + Math.max(toleranceUs, 2_000)
      && !stream.l1Frames.has(targetDecodeIndex);
  }

  async function tryEscalateTrackToSoftware(
    track: WebCodecsParsedTrack,
    detail: string,
  ): Promise<boolean> {
    if (track.hardwareAcceleration !== "prefer-hardware") return false;
    const swConfig: VideoDecoderConfig = { ...track.config, hardwareAcceleration: "prefer-software" };
    let swSupported = false;
    try {
      swSupported = (await VideoDecoder.isConfigSupported(swConfig)).supported === true;
    } catch {
      swSupported = false;
    }
    if (!swSupported) return false;
    track.config = swConfig;
    track.stsdConfigs = track.stsdConfigs.map(cfg => ({ ...cfg, hardwareAcceleration: "prefer-software" }));
    track.hardwareAcceleration = "prefer-software";
    deps.onDiagnostic?.({
      kind: "decoder-fallback-sw",
      detail,
      data: trackDiagData(track),
    });
    return true;
  }

  function configForStsd(track: WebCodecsParsedTrack, stsdIndex: number): VideoDecoderConfig {
    return track.stsdConfigs[stsdIndex] ?? track.config;
  }

  function sampleToleranceUs(durationUs: number): number {
    const fortyPct = Math.floor(durationUs * 0.4);
    if (fortyPct >= 10) return fortyPct;
    return Math.max(1, Math.min(fortyPct, Math.floor(durationUs * 0.45)));
  }

  async function ensureDecoderAsync(
    stream: DecoderStream,
    track: WebCodecsParsedTrack,
    stsdIndex: number,
    signal?: AbortSignal,
  ): Promise<VideoDecoder> {
    if (stream.released) {
      throw new DOMException("Video stream released.", "AbortError");
    }
    if (stream.windowSize <= 0) {
      stream.windowSize = minWindowFor(track);
    }
    if (
      stream.decoder
      && stream.lifecycle === "configured"
      && stream.decoder.state === "configured"
      && stream.configuredStsdIndex === stsdIndex
      && !stream.decoderError
    ) {
      activeDecoders.delete(stream);
      activeDecoders.add(stream);
      return stream.decoder;
    }
    if (stream.decoder) {
      closeStreamDecoder(stream);
    }
    await acquireDecoderSlot(stream, signal);
    let promoted = false;
    try {
      signal?.throwIfAborted();
      if (stream.released) {
        throw new DOMException("Video stream released.", "AbortError");
      }
      if (track.hardwareAcceleration === "prefer-hardware" && deps.preferSoftware?.() === true) {
        const swConfig: VideoDecoderConfig = { ...configForStsd(track, stsdIndex), hardwareAcceleration: "prefer-software" };
        try {
          if ((await VideoDecoder.isConfigSupported(swConfig)).supported === true) {
            track.config = { ...track.config, hardwareAcceleration: "prefer-software" };
            track.stsdConfigs = track.stsdConfigs.map(cfg => ({ ...cfg, hardwareAcceleration: "prefer-software" }));
            track.hardwareAcceleration = "prefer-software";
          }
        } catch {
          // Keep existing acceleration mode if probe throws.
        }
        signal?.throwIfAborted();
        if (stream.released) {
          throw new DOMException("Video stream released.", "AbortError");
        }
      }
      const perStreamCap = l1CapForTrack(track);
      stream.decoderGen += 1;
      let acceptedGen = stream.decoderGen;
      const dec = new VideoDecoder({
        output(frame) {
          if (stream.released || stream.decoder !== dec || stream.decoderGen !== acceptedGen) {
            try { frame.close(); } catch { /* ignore */ }
            return;
          }
          track.hasDecodedFrame = true;
          stream.trackCache.hwStallCount = 0;
          noteTrackAccel(track);
          const now = performance.now();
          if (stream.lastOutputAt > 0) {
            const dt = Math.max(0.1, now - stream.lastOutputAt);
            stream.ewmaDecodeMs = stream.ewmaDecodeMs > 0
              ? stream.ewmaDecodeMs * 0.8 + dt * 0.2
              : dt;
          }
          stream.lastOutputAt = now;
          if (frame.timestamp > stream.maxEmittedPtsUs) {
            stream.maxEmittedPtsUs = frame.timestamp;
          }

          const decodeIndex = resolveEmittedDecodeIndex(stream, track, frame.timestamp);

          // Synchronously clone caller-owned frames BEFORE L1 storage or eviction can close `frame`.
          let deliveredToWaiter = false;
          for (const waiter of [...stream.waiters]) {
            if (waiter.targetDecodeIndex === decodeIndex) {
              stream.waiters.delete(waiter);
              try {
                const owned = frame.clone();
                deliveredToWaiter = true;
                waiter.resolve(owned);
              } catch (cloneErr) {
                waiter.reject(cloneErr);
              }
            }
          }

          putL1Frame(stream, decodeIndex, frame, perStreamCap, deliveredToWaiter);
          // WebCodecs emits frames in monotonic PTS order: once emitted PTS passes a fed waiter's
          // target PTS beyond tolerance without emitting it, fail fast instead of waiting 6s.
          for (const waiter of [...stream.waiters]) {
            if (isTargetSkippedPast(stream, waiter.targetDecodeIndex, waiter.targetPtsUs, waiter.toleranceUs)) {
              stream.waiters.delete(waiter);
              const skipErr = new Error(
                `WebCodecs decoder skipped past pts ${waiter.targetPtsUs}us (emitted ${frame.timestamp}us).`,
              );
              skipErr.name = "WebCodecsDecoderMissError";
              waiter.reject(skipErr);
            }
          }
          recordInFlight(stream);
          notifyProgress(stream);
        },
        error(err) {
          if (stream.released || stream.decoder !== dec || stream.decoderGen !== acceptedGen) return;
          stream.decoderError = err;
          stream.lifecycle = "closed";
          for (const waiter of stream.waiters) waiter.reject(err);
          stream.waiters.clear();
          notifyProgress(stream);
        },
      });
      dec.ondequeue = () => {
        if (stream.released || stream.decoder !== dec || stream.decoderGen !== acceptedGen) return;
        notifyProgress(stream);
      };
      try {
        dec.configure(configForStsd(track, stsdIndex));
      } catch (err) {
        try { dec.close(); } catch { /* ignore */ }
        throw err;
      }
      if (stream.released) {
        try { dec.close(); } catch { /* ignore */ }
        throw new DOMException("Video stream released.", "AbortError");
      }
      stream.decoder = dec;
      stream.onSafeReset = (nextGen: number) => {
        acceptedGen = nextGen;
      };
      stream.configuredStsdIndex = stsdIndex;
      stream.lifecycle = "configured";
      stream.streamStartIndex = -1;
      stream.lastFedDecodeIndex = -1;
      stream.needsKey = true;
      stream.flushPromise = null;
      stream.decoderError = null;
      stream.minKeepPtsUs = -Infinity;
      stream.minRetainedPtsUs = -Infinity;
      stream.maxEmittedPtsUs = -Infinity;
      stream.lastOutputAt = 0;
      pendingDecoderSlots.delete(stream);
      activeDecoders.add(stream);
      promoted = true;
      return dec;
    } finally {
      if (!promoted && pendingDecoderSlots.delete(stream)) {
        notifySlotWaiters();
      }
    }
  }

  function tryReadSampleBytesSync(
    stream: DecoderStream,
    track: WebCodecsParsedTrack,
    startIndex: number,
    endIndex: number,
  ): Uint8Array[] | null {
    return tryReadCachedSampleBytesSync(stream.trackCache, track.fullBuffer, track.samples, startIndex, endIndex);
  }

  function warmRangeCacheAsync(stream: DecoderStream, track: WebCodecsParsedTrack, sampleIndex: number): void {
    warmByteRangeCacheAsync(stream.trackCache, track, sampleIndex);
  }

  async function readSampleBytes(
    stream: DecoderStream,
    track: WebCodecsParsedTrack,
    startIndex: number,
    endIndex: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array[]> {
    return readCachedSampleBytes(stream.trackCache, track, startIndex, endIndex, signal);
  }

  function startStreamFlush(stream: DecoderStream, dec: VideoDecoder): Promise<void> {
    if (stream.flushPromise) return stream.flushPromise;
    if (stream.lifecycle !== "configured" || dec.state !== "configured" || stream.decoder !== dec) {
      return Promise.resolve();
    }
    const myGen = stream.decoderGen;
    stream.lifecycle = "flushing";
    const p = dec.flush().then(
      () => {
        if (stream.decoderGen !== myGen || stream.decoder !== dec) return;
        if (stream.flushPromise === p) stream.flushPromise = null;
        stream.lifecycle = "idle";
        stream.needsKey = true;
        notifyProgress(stream);
      },
      (err) => {
        if (stream.decoderGen !== myGen || stream.decoder !== dec) return;
        if (stream.flushPromise === p) stream.flushPromise = null;
        stream.lifecycle = "closed";
        stream.needsKey = true;
        const flushErr = err instanceof Error
          ? Object.assign(new Error(err.message || "WebCodecs decoder error during flush.", { cause: err }), {
              name: "WebCodecsDecoderFlushError",
            })
          : Object.assign(new Error(String(err)), { name: "WebCodecsDecoderFlushError" });
        stream.decoderError = flushErr;
        for (const waiter of stream.waiters) waiter.reject(flushErr);
        stream.waiters.clear();
        notifyProgress(stream);
      },
    );
    stream.flushPromise = p;
    return p;
  }

  /**
   * Maximum lookahead frames past the caller's decode index that can remain in flight
   * (emitted in L1 + queued + buffered inside the hardware decoder's internal DPB)
   * without overflowing either `l1CapForTrack(track)` or this stream's fair share of
   * `MAX_GLOBAL_L1_FRAMES` across live decoders.
   * Exact conservation bound: `max(1, keptAtOrBefore) + reorderDepth + futureSpan <= effectiveCap`.
   */
  function maxSafeLookaheadFor(
    stream: DecoderStream,
    track: WebCodecsParsedTrack,
    targetPtsUs: number,
    toleranceUs: number,
    keepCutoff: number,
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
    for (const s of activeDecoders) {
      liveKeys.add(s.key);
      activeUrls.add(s.url);
    }
    for (const s of pendingDecoderSlots) {
      liveKeys.add(s.key);
      activeUrls.add(s.url);
    }
    for (const key of activeAcquireStreams.keys()) {
      liveKeys.add(key);
      const sepIdx = key.indexOf("\u0000");
      activeUrls.add(sepIdx >= 0 ? key.slice(sepIdx + 1) : key);
    }
    let concurrentCount = liveKeys.size;
    for (const url of activeProbeUrls.keys()) {
      if (!activeUrls.has(url)) concurrentCount += 1;
    }
    const liveDecoders = Math.max(1, Math.min(maxActiveDecoders, concurrentCount));
    const effectiveCap = Math.min(l1CapForTrack(track), Math.floor(maxGlobalL1Frames / liveDecoders));
    return Math.max(0, effectiveCap - reservedAtOrBefore - track.reorderDepth);
  }

  function feedSyncTopUp(
    stream: DecoderStream,
    track: WebCodecsParsedTrack,
    anchorDecodeIndex: number,
    targetPtsUs: number,
    toleranceUs: number,
    keepCutoff: number,
  ): void {
    const dec = stream.decoder;
    if (
      !dec
      || stream.lifecycle !== "configured"
      || dec.state !== "configured"
      || stream.needsKey
      || stream.flushPromise !== null
      || stream.decoderError
    ) {
      return;
    }
    if (stream.lastFedDecodeIndex < 0) return;
    if (stream.lastFedDecodeIndex >= track.samples.length - 1) {
      void startStreamFlush(stream, dec);
      return;
    }
    const maxAhead = Math.min(
      stream.windowSize,
      maxSafeLookaheadFor(stream, track, targetPtsUs, toleranceUs, keepCutoff),
    );
    const queueRoom = stream.windowSize - dec.decodeQueueSize;
    const aheadRoom = (anchorDecodeIndex + maxAhead) - stream.lastFedDecodeIndex;
    const room = Math.min(queueRoom, aheadRoom);
    if (room <= 0) return;
    const nextStart = stream.lastFedDecodeIndex + 1;
    let nextEnd = Math.min(track.samples.length - 1, nextStart + room - 1);
    // Stop top-up before crossing an `stsd` sample-description boundary (multi-stsd spliced MP4).
    for (let i = nextStart; i <= nextEnd; i++) {
      if (track.samples[i]!.stsdIndex !== stream.configuredStsdIndex) {
        nextEnd = i - 1;
        break;
      }
    }
    if (nextEnd < nextStart) {
      void startStreamFlush(stream, dec);
      return;
    }
    const chunks = tryReadSampleBytesSync(stream, track, nextStart, nextEnd);
    if (chunks === null) {
      warmRangeCacheAsync(stream, track, nextStart);
      return;
    }
    try {
      for (let i = nextStart; i <= nextEnd; i++) {
        if (shouldSkipOpenGopRaslSample(stream, track, i)) continue;
        const s = track.samples[i]!;
        recordFedDecodeIndex(stream, i, s.ptsUs);
        dec.decode(new EncodedVideoChunk({
          type: s.isKey ? "key" : "delta",
          timestamp: s.ptsUs,
          duration: s.durationUs,
          data: chunks[i - nextStart]!,
        }));
      }
    } catch {
      closeStreamDecoder(stream);
      return;
    }
    stream.lastFedDecodeIndex = nextEnd;
    recordInFlight(stream);
    if (nextEnd >= track.samples.length - 1) {
      void startStreamFlush(stream, dec);
    } else {
      warmRangeCacheAsync(stream, track, nextEnd + 1);
    }
  }

  function findPresentIndexForTime(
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

  function findPresentPairForTime(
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

  function canStreamContinue(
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

  function shouldSkipOpenGopRaslSample(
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

  /**
   * Decodes `targetDecodeIndex` on `stream` and ALWAYS returns a caller-exclusive cloned `VideoFrame`.
   * Callers are solely responsible for closing the returned `VideoFrame`.
   */
  async function decodeDecodeIndex(
    stream: DecoderStream,
    track: WebCodecsParsedTrack,
    targetDecodeIndex: number,
    mode: WebCodecsDecodeMode,
    signal?: AbortSignal,
    retainBehindUs = 0,
    startKeyOverride?: number,
  ): Promise<VideoFrame> {
    signal?.throwIfAborted();
    stream.lastUsedSeq = ++l1AccessSeq;
    const target = track.samples[targetDecodeIndex]!;
    const targetStsdIndex = target.stsdIndex;
    const toleranceUs = sampleToleranceUs(target.durationUs);
    const effectiveRetainUs = Math.max(0, retainBehindUs);
    const keepCutoff = target.ptsUs - toleranceUs - effectiveRetainUs;
    const minWin = minWindowFor(track);
    const maxWin = maxWindowFor(track);
    if (stream.windowSize < minWin) stream.windowSize = minWin;

    // Always prune strictly older L1 hardware surfaces immediately in both sequential and scrub
    // modes so DXVA/DPB slots stay lean; historical and scrub retention lives in WebGPU L2 textures.
    stream.minKeepPtsUs = keepCutoff;
    pruneStreamL1Before(stream, keepCutoff);

    const cachedOwned = findAndCloneInStreamL1(stream, targetDecodeIndex);
    if (cachedOwned) {
      noteTrackAccel(track);
      if (mode === "sequential") {
        feedSyncTopUp(stream, track, targetDecodeIndex, target.ptsUs, toleranceUs, keepCutoff);
      }
      return cachedOwned;
    }

    const waitStart = performance.now();
    const canContinue = canStreamContinue(stream, track, targetDecodeIndex);
    let didReset = false;

    if (!canContinue) {
      if (stream.lastFedDecodeIndex >= 0 && stream.streamStartIndex >= 0) {
        statDecoderResets += 1;
        didReset = true;
        if (mode === "sequential") {
          deps.onDiagnostic?.({
            kind: "decoder-reset",
            detail: "sequential-reset",
            data: trackDiagData(track, {
              targetIndex: targetDecodeIndex,
              lastFedIndex: stream.lastFedDecodeIndex,
              activeDecoders: activeDecoders.size,
              l1Frames: totalGlobalL1Count(),
            }),
          });
        }
      }
      const canSafeReset = stream.decoder !== null
        && !stream.released
        && stream.lifecycle === "configured"
        && stream.flushPromise === null
        && stream.decoderError === null
        && stream.decoder.state === "configured"
        && stream.decoder.decodeQueueSize === 0
        && stream.pendingDecodeByPts.size === 0;
      if (canSafeReset && stream.lastFedDecodeIndex >= 0) {
        try {
          stream.decoderGen += 1;
          stream.pendingDecodeByPts.clear();
          stream.decoder!.reset();
          stream.onSafeReset?.(stream.decoderGen);
          stream.decoder!.configure(configForStsd(track, targetStsdIndex));
          stream.configuredStsdIndex = targetStsdIndex;
          stream.lifecycle = "configured";
          noteTrackAccel(track);
        } catch {
          closeStreamDecoder(stream);
        }
      } else if (stream.decoder !== null && (stream.lastFedDecodeIndex >= 0 || stream.lifecycle !== "configured" || stream.flushPromise !== null || stream.decoderError !== null || stream.configuredStsdIndex !== targetStsdIndex || stream.decoder.decodeQueueSize > 0 || stream.pendingDecodeByPts.size > 0)) {
        // Close and re-instantiate whenever any chunks are still in flight (guaranteed generational isolation)
        // or when the decoder is flushing, errored, or switching stsd configs.
        closeStreamDecoder(stream);
      }
      // Drop stale frames outside the new seek/wrap/warm-pass window on this stream immediately
      // so hardware DPB surfaces are freed and lookahead starts unpoisoned.
      pruneStreamL1Outside(stream, keepCutoff, target.ptsUs + toleranceUs);
      await ensureDecoderAsync(stream, track, targetStsdIndex, signal);
      noteTrackAccel(track);
      let startKey = startKeyOverride !== undefined ? Math.max(0, Math.min(target.keyIndex, startKeyOverride)) : target.keyIndex;
      while (startKey < targetDecodeIndex && track.samples[startKey]!.stsdIndex !== targetStsdIndex) {
        startKey += 1;
      }
      stream.streamStartIndex = startKey;
      stream.lastFedDecodeIndex = startKey - 1;
      stream.needsKey = false;
      stream.minRetainedPtsUs = -Infinity;
      stream.maxEmittedPtsUs = -Infinity;
      stream.minKeepPtsUs = keepCutoff;
    } else {
      noteTrackAccel(track);
    }

    const activeDec = stream.lifecycle === "flushing" && stream.decoder !== null
      ? stream.decoder
      : await ensureDecoderAsync(stream, track, targetStsdIndex, signal);
    signal?.throwIfAborted();
    if (stream.decoderError) throw stream.decoderError;
    const activeGen = stream.decoderGen;

    // Re-check L1 after awaiting decoder slot (another concurrent decode or late output may have populated it).
    const lateHit = findAndCloneInStreamL1(stream, targetDecodeIndex);
    if (lateHit) {
      if (mode === "sequential") {
        feedSyncTopUp(stream, track, targetDecodeIndex, target.ptsUs, toleranceUs, keepCutoff);
      }
      return lateHit;
    }
    if (!activeDec || activeDec.state !== "configured" || (stream.lifecycle !== "configured" && stream.lifecycle !== "flushing")) {
      const err = new Error(`WebCodecs decoder unavailable (${stream.lifecycle}) before decoding pts ${target.ptsUs}us.`);
      err.name = "WebCodecsDecoderMissError";
      throw err;
    }

    let waiter: FrameWaiter | undefined;
    let done = false;
    let cancelled = false;
    let flushed = stream.lifecycle === "flushing" || stream.flushPromise !== null;
    let pumping = false;
    let pumpRequested = false;
    let forceStepRequested = false;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    let nudgeTimer: ReturnType<typeof setTimeout> | undefined;

    const clearStallTimer = () => {
      if (stallTimer !== undefined) {
        clearTimeout(stallTimer);
        stallTimer = undefined;
      }
    };

    const clearNudgeTimer = () => {
      if (nudgeTimer !== undefined) {
        clearTimeout(nudgeTimer);
        nudgeTimer = undefined;
      }
    };

    const framePromise = new Promise<VideoFrame>((resolve, reject) => {
      waiter = {
        targetDecodeIndex,
        targetPtsUs: target.ptsUs,
        toleranceUs,
        resolve(ownedFrame) {
          if (done || cancelled || signal?.aborted) {
            try { ownedFrame.close(); } catch { /* ignore */ }
            return;
          }
          done = true;
          clearStallTimer();
          clearNudgeTimer();
          resolve(ownedFrame);
        },
        reject(reason) {
          if (done) return;
          done = true;
          clearStallTimer();
          clearNudgeTimer();
          reject(reason);
        },
      };
      stream.waiters.add(waiter);
    });

    const onSignalAbort = () => {
      cancelled = true;
      clearStallTimer();
      clearNudgeTimer();
      if (waiter) {
        stream.waiters.delete(waiter);
        waiter.reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      }
    };
    if (signal) {
      if (signal.aborted) {
        onSignalAbort();
      } else {
        signal.addEventListener("abort", onSignalAbort, { once: true });
      }
    }

    const armStallWatchdog = () => {
      clearStallTimer();
      if (done || cancelled || signal?.aborted) return;
      const stallMs = stream.ewmaDecodeMs > 0
        ? Math.max(4_000, Math.min(12_000, Math.round(stream.ewmaDecodeMs * 32)))
        : 6_000;
      stallTimer = setTimeout(() => {
        if (done || !waiter || !stream.waiters.has(waiter)) return;
        stream.waiters.delete(waiter);
        deps.onDiagnostic?.({
          kind: "decoder-stall",
          detail: `stalled after ${stallMs}ms`,
          data: trackDiagData(track, {
            mode,
            stallMs,
            decodeQueueSize: activeDec.decodeQueueSize,
            ahead: stream.lastFedDecodeIndex - targetDecodeIndex,
            windowSize: stream.windowSize,
            activeDecoders: activeDecoders.size,
            l1Frames: totalGlobalL1Count(),
          }),
        });
        const err = new Error(`WebCodecs decoder stalled waiting for pts ${target.ptsUs}us.`);
        err.name = "WebCodecsDecoderStallError";
        waiter.reject(err);
      }, stallMs);
    };

    const isStillMyDecoder = (): boolean =>
      !stream.released && stream.decoder === activeDec && stream.decoderGen === activeGen && activeDec.state === "configured";

    const feedRange = (startIdx: number, endIdx: number, chunks: readonly Uint8Array[]) => {
      if (!isStillMyDecoder() || stream.lifecycle !== "configured") return;
      for (let i = startIdx; i <= endIdx; i++) {
        if (shouldSkipOpenGopRaslSample(stream, track, i)) continue;
        const s = track.samples[i]!;
        const data = chunks[i - startIdx]!;
        recordFedDecodeIndex(stream, i, s.ptsUs);
        activeDec.decode(new EncodedVideoChunk({
          type: s.isKey ? "key" : "delta",
          timestamp: s.ptsUs,
          duration: s.durationUs,
          data,
        }));
      }
      if (startIdx <= endIdx) {
        stream.lastFedDecodeIndex = endIdx;
        recordInFlight(stream);
      }
    };

    const attachFlushSettlement = (flushP: Promise<void>) => {
      void flushP.finally(() => {
        if (done || cancelled || !waiter || !stream.waiters.has(waiter)) return;
        const late = findAndCloneInStreamL1(stream, targetDecodeIndex);
        if (late) {
          stream.waiters.delete(waiter);
          waiter.resolve(late);
          return;
        }
        stream.waiters.delete(waiter);
        if (stream.decoderError) {
          waiter.reject(stream.decoderError);
          return;
        }
        const err = new Error(`WebCodecs decoder flushed without emitting pts ${target.ptsUs}us.`);
        err.name = "WebCodecsDecoderMissError";
        waiter.reject(err);
      });
    };

    const requestFlush = () => {
      if (flushed || done || cancelled || !isStillMyDecoder()) return;
      flushed = true;
      clearNudgeTimer();
      attachFlushSettlement(startStreamFlush(stream, activeDec));
    };

    const armNudgeTimer = () => {
      clearNudgeTimer();
      if (done || cancelled || flushed || signal?.aborted || !isStillMyDecoder() || stream.lifecycle !== "configured") {
        return;
      }
      const nudgeMs = stream.ewmaDecodeMs > 0
        ? Math.max(150, Math.min(400, Math.round(stream.ewmaDecodeMs * 10)))
        : 200;
      nudgeTimer = setTimeout(() => {
        nudgeTimer = undefined;
        if (done || cancelled || flushed || signal?.aborted || !isStillMyDecoder() || stream.lifecycle !== "configured") {
          return;
        }
        forceStepRequested = true;
        void pump();
      }, nudgeMs);
    };

    // If joining an already-flushing pipeline for a frame already fed into it, wait for flush settlement only.
    if (flushed) {
      if (stream.flushPromise) {
        attachFlushSettlement(stream.flushPromise);
      } else {
        const missErr = new Error(`WebCodecs decoder flush completed without emitting pts ${target.ptsUs}us.`);
        missErr.name = "WebCodecsDecoderMissError";
        if (waiter) {
          stream.waiters.delete(waiter);
          waiter.reject(missErr);
        }
      }
    }

    const pump = async () => {
      if (pumping) {
        pumpRequested = true;
        return;
      }
      pumping = true;
      try {
        do {
          pumpRequested = false;
          while (!done && !cancelled && !flushed && !signal?.aborted && isStillMyDecoder() && stream.lifecycle === "configured") {
            const found = findAndCloneInStreamL1(stream, targetDecodeIndex);
            if (found) {
              if (waiter && stream.waiters.has(waiter)) {
                stream.waiters.delete(waiter);
                waiter.resolve(found);
              } else {
                try { found.close(); } catch { /* ignore */ }
              }
              return;
            }
            if (isTargetSkippedPast(stream, targetDecodeIndex, target.ptsUs, toleranceUs)) {
              if (waiter && stream.waiters.has(waiter)) {
                stream.waiters.delete(waiter);
                const skipErr = new Error(
                  `WebCodecs decoder skipped past pts ${target.ptsUs}us (maxEmitted ${stream.maxEmittedPtsUs}us).`,
                );
                skipErr.name = "WebCodecsDecoderMissError";
                waiter.reject(skipErr);
              }
              return;
            }
            if (stream.lastFedDecodeIndex >= track.samples.length - 1) {
              requestFlush();
              return;
            }
            const ahead = stream.lastFedDecodeIndex - targetDecodeIndex;
            if (ahead >= MAX_INTERNAL_PIPELINE_AHEAD) {
              requestFlush();
              return;
            }
            let futureRingCount = 0;
            let retainedRingCount = 0;
            for (const entry of stream.l1Frames.values()) {
              if (entry.ptsUs >= target.ptsUs - toleranceUs) futureRingCount++;
              if (entry.ptsUs >= keepCutoff) retainedRingCount++;
            }
            const ringBudget = Math.max(stream.windowSize, l1CapForTrack(track));
            while (stream.l1Frames.size + activeDec.decodeQueueSize >= ringBudget && retainedRingCount < stream.l1Frames.size) {
              let oldestPastKey: number | undefined;
              let oldestPastPts = Infinity;
              for (const [k, entry] of stream.l1Frames.entries()) {
                if (entry.ptsUs < keepCutoff && entry.ptsUs < oldestPastPts) {
                  oldestPastPts = entry.ptsUs;
                  oldestPastKey = k;
                }
              }
              if (oldestPastKey === undefined) break;
              const victim = stream.l1Frames.get(oldestPastKey);
              stream.l1Frames.delete(oldestPastKey);
              closeL1Entry(victim);
              if (victim) noteStreamEvictedPts(stream, victim.ptsUs);
            }
            const starvingForTarget = futureRingCount === 0;
            const rawRoom = starvingForTarget
              ? stream.windowSize - activeDec.decodeQueueSize
              : stream.windowSize - (futureRingCount + activeDec.decodeQueueSize);
            let room = rawRoom <= 0 && activeDec.decodeQueueSize === 0 ? 1 : rawRoom;
            const forced = forceStepRequested;
            if (forced) {
              forceStepRequested = false;
              // Release already-past/consumed L1 surfaces held by idle sibling streams without
              // evicting their unconsumed future lookahead (which would force sequential resets).
              reclaimIdleL1Frames(stream, true);
            }
            if (room <= 0) {
              if (forced) {
                if (stream.lastFedDecodeIndex < targetDecodeIndex) {
                  // Windows MFT / HW decoders can buffer more than initial `windowSize` packets
                  // before emitting the first output frame on a cold long-GOP seek. Expand up to
                  // `maxWindowFor(track)` (or step 1 packet up to `maxWindow + 4`) instead of
                  // deadlocking until the 6s stall watchdog fires.
                  const maxWin = maxWindowFor(track);
                  if (stream.windowSize < maxWin) {
                    stream.windowSize = Math.min(maxWin, Math.max(stream.windowSize + 1, activeDec.decodeQueueSize + 1));
                    room = Math.max(1, stream.windowSize - activeDec.decodeQueueSize);
                  } else if (activeDec.decodeQueueSize < maxWin + 4) {
                    room = 1;
                  } else {
                    break;
                  }
                } else {
                  if (ahead >= MAX_INTERNAL_PIPELINE_AHEAD) {
                    requestFlush();
                    return;
                  }
                  if (activeDec.decodeQueueSize >= stream.windowSize + 4) {
                    // Decoder already has a deep backlog (busy HW/VM); wait for output/stall watchdog
                    // rather than prematurely flushing mid-stream and forcing a sequential GOP reset.
                    break;
                  }
                  room = 1;
                }
              } else {
                break;
              }
            }

            const nextStart = stream.lastFedDecodeIndex + 1;
            let maxFeedThisStep: number;
            if (stream.lastFedDecodeIndex < targetDecodeIndex) {
              maxFeedThisStep = Math.min(targetDecodeIndex - stream.lastFedDecodeIndex, room);
            } else {
              // Once `targetDecodeIndex` is already fed, bound lookahead to L1 conservation capacity;
              // if the decoder stops making progress with `decodeQueueSize > 0`, the liveness nudge
              // either advances 1 chunk at a time or escalates cleanly to `flush()`.
              const safeAhead = Math.max(
                track.reorderDepth + 1,
                maxSafeLookaheadFor(stream, track, target.ptsUs, toleranceUs, keepCutoff),
              );
              if (ahead < safeAhead) {
                maxFeedThisStep = Math.min(room, safeAhead - ahead);
              } else if (activeDec.decodeQueueSize === 0) {
                maxFeedThisStep = Math.min(1, MAX_INTERNAL_PIPELINE_AHEAD - ahead);
              } else if (forced) {
                if (ahead >= MAX_INTERNAL_PIPELINE_AHEAD) {
                  requestFlush();
                  return;
                }
                maxFeedThisStep = activeDec.decodeQueueSize < stream.windowSize + 4 ? 1 : 0;
              } else {
                maxFeedThisStep = 0;
              }
            }
            if (maxFeedThisStep <= 0) break;
            let nextEnd = Math.min(track.samples.length - 1, nextStart + maxFeedThisStep - 1);
            if (track.stsdConfigs.length > 1) {
              for (let i = nextStart; i <= nextEnd; i++) {
                if (track.samples[i]!.stsdIndex !== stream.configuredStsdIndex) {
                  nextEnd = i - 1;
                  break;
                }
              }
              if (nextEnd < nextStart) {
                requestFlush();
                return;
              }
            }
            clearStallTimer();
            clearNudgeTimer();
            const chunks = await readSampleBytes(stream, track, nextStart, nextEnd, signal);
            if (done || cancelled || flushed || signal?.aborted || !isStillMyDecoder() || stream.lifecycle !== "configured") return;
            feedRange(nextStart, nextEnd, chunks);
            armStallWatchdog();
            if (stream.lastFedDecodeIndex >= track.samples.length - 1) {
              requestFlush();
              return;
            }
            if (starvingForTarget
              ? activeDec.decodeQueueSize >= stream.windowSize
              : (futureRingCount + activeDec.decodeQueueSize) >= stream.windowSize) {
              break;
            }
          }
        } while (pumpRequested && !done && !cancelled && !flushed && !signal?.aborted && isStillMyDecoder() && stream.lifecycle === "configured");
        if (!done && !cancelled && !flushed && !signal?.aborted && isStillMyDecoder() && stream.lifecycle === "configured") {
          armNudgeTimer();
        }
      } catch (error) {
        if (!done && waiter && stream.waiters.has(waiter)) {
          stream.waiters.delete(waiter);
          waiter.reject(error);
        }
      } finally {
        pumping = false;
      }
    };

    const onProgress = () => {
      if (!done && !cancelled && !flushed && !signal?.aborted) {
        forceStepRequested = false;
        clearNudgeTimer();
        armStallWatchdog();
        void pump();
      }
    };
    stream.progressListeners.add(onProgress);
    armStallWatchdog();
    if (!flushed) void pump();

    try {
      const ownedFrame = await framePromise;
      if (signal?.aborted) {
        try { ownedFrame.close(); } catch { /* ignore */ }
        signal.throwIfAborted();
      }
      const waitMs = performance.now() - waitStart;
      if (mode === "sequential" && !didReset && waitMs > 1.5 && stream.windowSize < maxWin) {
        stream.windowSize += 1;
      }
      pruneStreamL1Before(stream, keepCutoff);
      if (mode === "sequential") {
        feedSyncTopUp(stream, track, targetDecodeIndex, target.ptsUs, toleranceUs, keepCutoff);
      } else if (effectiveRetainUs === 0) {
        trimStreamL1ToCap(stream, Math.max(2, track.reorderDepth + 1), targetDecodeIndex);
      }
      return ownedFrame;
    } catch (error) {
      if (waiter) stream.waiters.delete(waiter);
      clearStallTimer();
      clearNudgeTimer();
      // Always close a flushing or errored decoder on abort so the next seek never collides with an in-flight flush.
      if (!signal?.aborted || flushed || stream.lifecycle === "flushing" || stream.flushPromise !== null || stream.decoderError !== null) {
        closeStreamDecoder(stream);
      }
      throw error;
    } finally {
      done = true;
      clearStallTimer();
      clearNudgeTimer();
      signal?.removeEventListener("abort", onSignalAbort);
      stream.progressListeners.delete(onProgress);
    }
  }

  function getOrCreateTrack(url: string): TrackCache {
    let tc = tracks.get(url);
    if (tc) return tc;
    const created: TrackCache = {
      url,
      trackPromise: Promise.resolve(null),
      track: null,
      unsupported: false,
      rangeCache: [],
      rangeCacheBytes: 0,
      prefetchingRange: false,
      hwStallCount: 0,
      inFlightDecodes: new Map(),
    };
    created.trackPromise = parseTrack(url).then((track) => {
      created.track = track;
      if (track === null) created.unsupported = true;
      return track;
    }, () => {
      created.unsupported = true;
      return null;
    });
    tracks.set(url, created);
    return created;
  }

  function getOrCreateStream(url: string, streamKey?: string): DecoderStream {
    const key = streamKey ? `${streamKey}\u0000${url}` : url;
    let stream = streams.get(key);
    if (stream) return stream;
    const created: DecoderStream = {
      key,
      url,
      trackCache: getOrCreateTrack(url),
      l1Frames: new Map(),
      pendingDecodeByPts: new Map(),
      decoder: null,
      decoderGen: 0,
      onSafeReset: null,
      released: false,
      configuredStsdIndex: -1,
      lifecycle: "closed",
      streamStartIndex: -1,
      lastFedDecodeIndex: -1,
      needsKey: true,
      flushPromise: null,
      decoderError: null,
      serial: Promise.resolve(),
      activeOps: 0,
      lastUsedSeq: 0,
      windowSize: 0,
      minKeepPtsUs: -Infinity,
      minRetainedPtsUs: -Infinity,
      maxEmittedPtsUs: -Infinity,
      ewmaDecodeMs: 0,
      lastOutputAt: 0,
      waiters: new Set(),
      progressListeners: new Set(),
    };
    streams.set(key, created);
    let set = streamsByUrl.get(url);
    if (!set) {
      set = new Set();
      streamsByUrl.set(url, set);
    }
    set.add(created);
    return created;
  }

  /**
   * Transfers exclusive ownership of an idle unowned `prefetch(url)` stream (`key === url`)
   * to a named clip (`targetKey`). Once adopted, no sibling clip can hijack it.
   */
  function adoptPrefetchStream(unowned: DecoderStream, targetKey: string): DecoderStream {
    const existingOwn = streams.get(targetKey);
    if (existingOwn && existingOwn !== unowned) {
      if (existingOwn.activeOps > 0 || existingOwn.waiters.size > 0 || existingOwn.decoder !== null || existingOwn.l1Frames.size > 0) {
        return existingOwn;
      }
      streams.delete(targetKey);
      streamsByUrl.get(existingOwn.url)?.delete(existingOwn);
    }
    streams.delete(unowned.key);
    unowned.key = targetKey;
    streams.set(targetKey, unowned);
    return unowned;
  }

  function selectStreamForDecode(
    url: string,
    track: WebCodecsParsedTrack,
    decodeIdx: number,
    streamKey?: string,
  ): DecoderStream {
    const own = getOrCreateStream(url, streamKey);
    if (canStreamContinue(own, track, decodeIdx)) return own;
    // Strict single-clip ownership: a named clip may adopt an idle unowned `prefetch(url)` stream
    // already positioned to continue seamlessly, but never hijacks another named clip's stream.
    if (streamKey) {
      const unowned = streams.get(url);
      if (
        unowned
        && unowned !== own
        && unowned.activeOps === 0
        && unowned.waiters.size === 0
        && canStreamContinue(unowned, track, decodeIdx)
      ) {
        return adoptPrefetchStream(unowned, own.key);
      }
    }
    return own;
  }

  function isUnsupportedDecoderConfigError(error: unknown): boolean {
    if (typeof error !== "object" || error === null) return false;
    const name = (error as { readonly name?: unknown }).name;
    const message = (error as { readonly message?: unknown }).message;
    return name === "NotSupportedError"
      || name === "OperationError"
      || (typeof message === "string" && /unsupported configuration/i.test(message));
  }

  async function executeDecodeWithRecovery(
    stream: DecoderStream,
    track: WebCodecsParsedTrack,
    decodeIdx: number,
    mode: WebCodecsDecodeMode,
    signal: AbortSignal | undefined,
    retainBehindUs: number,
  ): Promise<VideoFrame> {
    const runAttempt = async (startKeyOverride?: number): Promise<VideoFrame> => {
      if (stream.released) {
        throw new DOMException("Video stream released.", "AbortError");
      }
      stream.activeOps += 1;
      try {
        return await decodeDecodeIndex(stream, track, decodeIdx, mode, signal, retainBehindUs, startKeyOverride);
      } finally {
        stream.activeOps = Math.max(0, stream.activeOps - 1);
        if (stream.activeOps === 0) notifySlotWaiters();
      }
    };

    try {
      return await runAttempt();
    } catch (error) {
      if (signal?.aborted || stream.released) throw error;
      const minWin = minWindowFor(track);
      let retryStartKey: number | undefined;
      const targetSample = track.samples[decodeIdx];
      const anchorSample = targetSample !== undefined ? track.samples[targetSample.keyIndex] : undefined;
      const isStall = error instanceof Error && error.name === "WebCodecsDecoderStallError";
      const isMiss = error instanceof Error && error.name === "WebCodecsDecoderMissError";
      const isUnsupportedHwConfig = track.hardwareAcceleration === "prefer-hardware"
        && !track.hasDecodedFrame
        && isUnsupportedDecoderConfigError(error);
      const isOpenGopRecovery = anchorSample?.openGopKey === true
        && anchorSample.prevKeyIndex !== undefined
        && anchorSample.prevKeyIndex < targetSample!.keyIndex;
      if (!isUnsupportedHwConfig && !isOpenGopRecovery && !isStall && !isMiss) {
        // Non-decoder errors (e.g. HTTP 404, range I/O failures, corrupt bitstreams) fail fast without blind retry.
        throw error;
      }
      let escalatedToSw = false;

      if (isUnsupportedHwConfig) {
        // WebCodecs `isConfigSupported()` is heuristic on some platforms (e.g. Windows WARP or
        // unsupported hardware codec profiles) and `configure()` may reject `prefer-hardware`
        // before frame 0. Switch this track once to `prefer-software` and retry cleanly.
        escalatedToSw = await tryEscalateTrackToSoftware(track, "unsupported-hw-config");
      } else if (isOpenGopRecovery) {
        // Hardware decoders (e.g. VideoToolbox) can reject non-IDR open-GOP recovery-point I-slices
        // as an initial `type:"key"` chunk. Back up to the preceding sync sample (or software decoder
        // if the open-GOP chain is long) so frame-exact decode succeeds cleanly.
        if (track.hardwareAcceleration === "prefer-hardware" && (targetSample!.keyIndex - anchorSample.prevKeyIndex) <= 120) {
          retryStartKey = anchorSample.prevKeyIndex;
        } else if (track.hardwareAcceleration === "prefer-hardware") {
          escalatedToSw = await tryEscalateTrackToSoftware(track, "long-open-gop");
          if (!escalatedToSw) retryStartKey = anchorSample.prevKeyIndex;
        } else {
          retryStartKey = anchorSample.prevKeyIndex;
        }
      } else if (isStall) {
        reclaimIdleL1Frames(stream);
        if (stream.windowSize > minWin) {
          stream.windowSize = Math.max(minWin, Math.floor(stream.windowSize / 2));
        }
        if (track.hardwareAcceleration === "prefer-hardware") {
          stream.trackCache.hwStallCount += 1;
          if (stream.trackCache.hwStallCount >= 2) {
            escalatedToSw = await tryEscalateTrackToSoftware(track, "repeated-hw-stall");
          }
        }
      }
      closeStreamDecoder(stream);
      try {
        return await runAttempt(retryStartKey);
      } catch (retryError) {
        if (signal?.aborted || stream.released || escalatedToSw) throw retryError;
        const retryStall = retryError instanceof Error && retryError.name === "WebCodecsDecoderStallError";
        const retryMiss = retryError instanceof Error && retryError.name === "WebCodecsDecoderMissError";
        if (track.hardwareAcceleration === "prefer-hardware" && (retryStall || (isMiss && retryMiss))) {
          if (retryStall) stream.trackCache.hwStallCount += 1;
          const switched = await tryEscalateTrackToSoftware(
            track,
            retryStall ? "hw-stall-retry-failed" : "hw-miss-fallback",
          );
          if (switched) {
            closeStreamDecoder(stream);
            return await runAttempt(retryStartKey);
          }
        }
        throw retryError;
      }
    }
  }

  function wrapOwnedFrame(frame: VideoFrame): WebCodecsAcquiredFrame {
    let released = false;
    return {
      frame,
      release() {
        if (released) return;
        released = true;
        try { frame.close(); } catch { /* ignore */ }
      },
    };
  }

  async function acquireFromDecodeIndex(
    url: string,
    getDecodeIndex: (track: WebCodecsParsedTrack) => number,
    signal?: AbortSignal,
    streamKey?: string,
    mode: WebCodecsDecodeMode = "scrub",
    retainBehindUs = 0,
    isPrefetch = false,
  ): Promise<WebCodecsAcquiredFrame | null> {
    if (!supported || !url) return null;
    const ownKey = streamKey ? `${streamKey}\u0000${url}` : url;
    if (!isPrefetch) {
      activeAcquireStreams.set(ownKey, (activeAcquireStreams.get(ownKey) ?? 0) + 1);
    }
    try {
      const tc = getOrCreateTrack(url);
      if (tc.unsupported) return null;
      const track = await deps.waitForFrame(tc.trackPromise, signal);
      signal?.throwIfAborted();
      if (!track) return null;

      const decodeIdx = Math.max(0, Math.min(track.samples.length - 1, getDecodeIndex(track)));
      const target = track.samples[decodeIdx]!;
      const toleranceUs = sampleToleranceUs(target.durationUs);

      // 1. Lock-free L1 read-only cache hit (checks own stream first, then sibling streams on same URL).
      if (!isPrefetch) {
        cancelStreamPrefetches(ownKey, decodeIdx);
      }
      let own = streams.get(ownKey);
      const fastHit = findAndCloneInUrlL1(url, own, decodeIdx);
      if (fastHit) {
        noteTrackAccel(track);
        if (
          streamKey
          && own === undefined
          && fastHit.donor.key === url
          && fastHit.donor.activeOps === 0
          && fastHit.donor.waiters.size === 0
        ) {
          own = adoptPrefetchStream(fastHit.donor, ownKey);
        }
        if (mode === "sequential" && fastHit.donor === own && own.activeOps === 0 && own.lifecycle === "configured") {
          const effectiveRetain = Math.max(0, retainBehindUs);
          const keepCutoff = target.ptsUs - toleranceUs - effectiveRetain;
          own.minKeepPtsUs = keepCutoff;
          pruneStreamL1Before(own, keepCutoff);
          feedSyncTopUp(own, track, decodeIdx, target.ptsUs, toleranceUs, keepCutoff);
        }
        return wrapOwnedFrame(fastHit.frame);
      }

      // 2. Single-flight coalescing per `(streamKey, decodeIdx, mode, retainBehindUs, cancellable)` so
      //    concurrent readers coalesce safely without letting uncancellable/zero-retain prefetches
      //    downgrade or stall explicit callers.
      const retainKey = Math.max(0, Math.round(retainBehindUs));
      const cancellableKey = signal !== undefined ? 1 : 0;
      const flightKey = `${ownKey}\u0000${decodeIdx}\u0000${mode}\u0000${retainKey}\u0000${cancellableKey}`;
      const existingFlight = tc.inFlightDecodes.get(flightKey);
      let flight = existingFlight && !existingFlight.controller.signal.aborted ? existingFlight : undefined;
      const isInitiator = flight === undefined;
      if (!flight) {
        flight = {
          key: flightKey,
          controller: new AbortController(),
          subscribers: new Set(),
        };
        tc.inFlightDecodes.set(flightKey, flight);
      }
      const activeFlight = flight;

      const callerFramePromise = new Promise<VideoFrame>((resolve, reject) => {
        const onAbort = () => {
          activeFlight.subscribers.delete(sub);
          reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
          if (activeFlight.subscribers.size === 0) {
            if (tc.inFlightDecodes.get(flightKey) === activeFlight) {
              tc.inFlightDecodes.delete(flightKey);
            }
            activeFlight.controller.abort(signal?.reason ?? new DOMException("Aborted", "AbortError"));
          }
        };
        const sub: InFlightSubscriber = { signal, onAbort, resolve, reject };
        activeFlight.subscribers.add(sub);
        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }
      });

      if (isInitiator) {
        const stream = selectStreamForDecode(url, track, decodeIdx, streamKey);
        const flightSignal = activeFlight.controller.signal;
        const op = stream.serial.then(() =>
          executeDecodeWithRecovery(stream, track, decodeIdx, mode, flightSignal, retainBehindUs),
        );
        stream.serial = op.then(() => undefined, () => undefined);

        void op.then(
          (ownedMaster) => {
            if (tc.inFlightDecodes.get(flightKey) === activeFlight) {
              tc.inFlightDecodes.delete(flightKey);
            }
            const subs = [...activeFlight.subscribers];
            activeFlight.subscribers.clear();
            try {
              for (const sub of subs) {
                sub.signal?.removeEventListener("abort", sub.onAbort);
                if (sub.signal?.aborted) continue;
                try {
                  sub.resolve(ownedMaster.clone());
                } catch (cloneErr) {
                  sub.reject(cloneErr);
                }
              }
            } finally {
              try { ownedMaster.close(); } catch { /* ignore */ }
            }
          },
          (err) => {
            if (tc.inFlightDecodes.get(flightKey) === activeFlight) {
              tc.inFlightDecodes.delete(flightKey);
            }
            const subs = [...activeFlight.subscribers];
            activeFlight.subscribers.clear();
            for (const sub of subs) {
              sub.signal?.removeEventListener("abort", sub.onAbort);
              sub.reject(err);
            }
          },
        );
      }

      const ownedFrame = await callerFramePromise;
      if (signal?.aborted) {
        try { ownedFrame.close(); } catch { /* ignore */ }
        signal.throwIfAborted();
      }
      return wrapOwnedFrame(ownedFrame);
    } finally {
      if (!isPrefetch) {
        const next = (activeAcquireStreams.get(ownKey) ?? 1) - 1;
        if (next <= 0) activeAcquireStreams.delete(ownKey);
        else activeAcquireStreams.set(ownKey, next);
      }
    }
  }

  function resolveSampleForTrack(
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

  function hasUrlL1DecodeIndex(url: string, decodeIndex: number): boolean {
    const urlStreams = streamsByUrl.get(url);
    if (!urlStreams) return false;
    for (const s of urlStreams) {
      if (s.l1Frames.has(decodeIndex)) return true;
    }
    return false;
  }

  return {
    supported,
    get maxActiveDecoders() { return maxActiveDecoders; },
    setMaxActiveDecoders(limit: number) {
      const next = Math.max(1, Math.min(12, Math.floor(limit)));
      if (next === maxActiveDecoders) return;
      maxActiveDecoders = next;
      maxGlobalL1Frames = Math.max(12, Math.min(24, maxActiveDecoders * 5));
      evictGlobalL1Overflow(null, -1);
    },
    async probe(url, signal) {
      if (!supported || !url) return false;
      activeProbeUrls.set(url, (activeProbeUrls.get(url) ?? 0) + 1);
      try {
        const tc = getOrCreateTrack(url);
        if (tc.unsupported) return false;
        const track = await deps.waitForFrame(tc.trackPromise, signal);
        return track !== null;
      } finally {
        const next = (activeProbeUrls.get(url) ?? 1) - 1;
        if (next <= 0) activeProbeUrls.delete(url);
        else activeProbeUrls.set(url, next);
      }
    },
    getTrackDimensions(url) {
      const track = tracks.get(url)?.track;
      const w = track?.config.codedWidth;
      const h = track?.config.codedHeight;
      return w && h ? { width: w, height: h } : null;
    },
    getTrackFrameDurationRat(url) {
      const track = tracks.get(url)?.track;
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
    },
    prefetch(url, target) {
      if (!supported || !url) return;
      const tc = getOrCreateTrack(url);
      if (tc.unsupported) return;
      const runPrefetch = (track: WebCodecsParsedTrack): void => {
        if (tc.unsupported || track.presentOrder.length === 0) return;
        const decodeIdx = target !== undefined
          ? (resolveSampleForTrack(
              track,
              target.targetTime,
              target.side ?? "before",
              target.reconstruction ?? "sided",
            )?.primaryDecodeIndex ?? track.presentOrder[0]!)
          : track.presentOrder[0]!;
        const streamKey = target?.streamKey;
        const ownKey = streamKey ? `${streamKey}\u0000${url}` : url;
        const own = streams.get(ownKey);
        if (own) {
          if (own.l1Frames.has(decodeIdx) || own.activeOps > 0 || own.waiters.size > 0) return;
          if (canStreamContinue(own, track, decodeIdx)) return;
        } else if (streamKey === undefined && hasUrlL1DecodeIndex(url, decodeIdx)) {
          return;
        }
        const inFlightPrefix = `${ownKey}\u0000${decodeIdx}\u0000`;
        for (const key of tc.inFlightDecodes.keys()) {
          if (key.startsWith(inFlightPrefix)) return;
        }
        // Non-preemptive slot and L1 headroom guard: never evict or pressure active live tracks.
        if (activeDecoders.size + pendingDecoderSlots.size >= maxActiveDecoders) return;
        if (totalGlobalL1Count() + 4 > maxGlobalL1Frames) return;
        const decodeMode: WebCodecsDecodeMode = target?.mode ?? "sequential";
        const parentSignal = target?.signal;
        if (parentSignal?.aborted) return;
        const controller = new AbortController();
        const entry = { controller, decodeIndex: decodeIdx };
        let bucket = activePrefetches.get(ownKey);
        if (!bucket) {
          bucket = new Set();
          activePrefetches.set(ownKey, bucket);
        }
        bucket.add(entry);
        const onParentAbort = () => controller.abort(parentSignal?.reason);
        parentSignal?.addEventListener("abort", onParentAbort, { once: true });
        void acquireFromDecodeIndex(url, () => decodeIdx, controller.signal, streamKey, decodeMode, 0, true)
          .then((acquired) => { acquired?.release(); })
          .catch(() => undefined)
          .finally(() => {
            parentSignal?.removeEventListener("abort", onParentAbort);
            const current = activePrefetches.get(ownKey);
            if (current) {
              current.delete(entry);
              if (current.size === 0) activePrefetches.delete(ownKey);
            }
          });
      };
      if (tc.track !== null) {
        runPrefetch(tc.track);
      } else {
        void tc.trackPromise.then((track) => {
          if (track !== null && !target?.signal?.aborted) runPrefetch(track);
        }).catch(() => undefined);
      }
    },
    cancelPrefetches() {
      cancelAllPrefetches();
    },
    resolveSampleAtTime(url, targetTime, side, reconstruction) {
      if (!supported || !url) return null;
      const tc = tracks.get(url);
      const track = tc?.track;
      if (!track || track.presentOrder.length === 0) return null;
      return resolveSampleForTrack(track, targetTime, side, reconstruction);
    },
    decodeAtDecodeIndex(url, decodeIndex, signal, streamKey, mode = "scrub", retainBehindUs = 0) {
      return acquireFromDecodeIndex(
        url,
        () => decodeIndex,
        signal,
        streamKey,
        mode,
        retainBehindUs,
      );
    },
    decodeAtIndex(url, presentIndex, signal, streamKey, mode = "scrub", retainBehindUs = 0) {
      return acquireFromDecodeIndex(
        url,
        (track) => {
          const clamped = Math.max(0, Math.min(track.presentOrder.length - 1, presentIndex));
          return track.presentOrder[clamped]!;
        },
        signal,
        streamKey,
        mode,
        retainBehindUs,
      );
    },
    async presentAtIndex(url, presentIndex, density, signal) {
      if (!deps.presentExternalFrame) return false;
      const acquired = await this.decodeAtIndex(url, presentIndex, signal, undefined, "sequential");
      if (!acquired) return false;
      try {
        signal?.throwIfAborted();
        return deps.presentExternalFrame(acquired.frame, density);
      } finally {
        acquired.release();
      }
    },
    getStats() {
      const decoderMode: WebCodecsVideoPoolStats["decoderMode"] = statUsedHw && statUsedSw
        ? "mixed"
        : statUsedHw
          ? "hw"
          : statUsedSw
            ? "sw"
            : "none";
      return {
        decoderResets: statDecoderResets,
        decoderMode,
        peakInFlightSurfaces: statPeakInFlight,
        activeDecoders: activeDecoders.size,
        l1Frames: totalGlobalL1Count(),
        peakL1Frames: statPeakL1Frames,
      };
    },
    resetStats() {
      statDecoderResets = 0;
      statPeakInFlight = 0;
      statPeakL1Frames = totalGlobalL1Count();
      statUsedHw = false;
      statUsedSw = false;
    },
    resetDecoders() {
      cancelAllPrefetches();
      for (const stream of streams.values()) {
        closeStreamDecoder(stream);
        clearStreamL1(stream);
      }
    },
    releaseStream(streamKey) {
      if (!streamKey) return;
      const prefix = `${streamKey}\u0000`;
      for (const [key, stream] of [...streams.entries()]) {
        if (!key.startsWith(prefix)) continue;
        stream.released = true;
        cancelStreamPrefetches(key);
        closeStreamDecoder(stream);
        clearStreamL1(stream);
        const flightPrefix = `${key}\u0000`;
        for (const [flightKey, flight] of [...stream.trackCache.inFlightDecodes.entries()]) {
          if (!flightKey.startsWith(flightPrefix)) continue;
          stream.trackCache.inFlightDecodes.delete(flightKey);
          flight.controller.abort(new DOMException("Video stream released.", "AbortError"));
        }
        streams.delete(key);
        const urlSet = streamsByUrl.get(stream.url);
        if (urlSet) {
          urlSet.delete(stream);
          if (urlSet.size === 0) streamsByUrl.delete(stream.url);
        }
      }
    },
    releaseUrl(url) {
      const parsed = splitTrackUrl(url);
      const matches = (candidateUrl: string): boolean => parsed.streamIndex !== undefined
        ? candidateUrl === url
        : (candidateUrl === url || splitTrackUrl(candidateUrl).fetchUrl === parsed.fetchUrl);
      for (const [candidateUrl, urlStreams] of [...streamsByUrl.entries()]) {
        if (!matches(candidateUrl)) continue;
        for (const stream of [...urlStreams]) {
          stream.released = true;
          cancelStreamPrefetches(stream.key);
          closeStreamDecoder(stream);
          clearStreamL1(stream);
          streams.delete(stream.key);
        }
        streamsByUrl.delete(candidateUrl);
      }
      for (const [candidateUrl, tc] of [...tracks.entries()]) {
        if (!matches(candidateUrl)) continue;
        for (const flight of tc.inFlightDecodes.values()) {
          flight.controller.abort(new DOMException("Video track released.", "AbortError"));
        }
        tc.inFlightDecodes.clear();
        tc.rangeCache.length = 0;
        tc.rangeCacheBytes = 0;
        tracks.delete(candidateUrl);
      }
    },
    clear() {
      cancelAllPrefetches();
      for (const stream of streams.values()) {
        stream.released = true;
        closeStreamDecoder(stream);
        clearStreamL1(stream);
      }
      streams.clear();
      streamsByUrl.clear();
      for (const tc of tracks.values()) {
        for (const flight of tc.inFlightDecodes.values()) {
          flight.controller.abort(new DOMException("Video pool cleared.", "AbortError"));
        }
        tc.inFlightDecodes.clear();
        tc.rangeCache.length = 0;
        tc.rangeCacheBytes = 0;
      }
      tracks.clear();
    },
  };
}
