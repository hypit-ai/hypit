import type { WebCodecsParsedTrack } from "./isobmff-demuxer.js";
import type { DecodedL1Entry, DecoderStream } from "./webcodecs-pool-types.js";

export function closeL1Entry(entry: DecodedL1Entry | undefined): void {
  if (!entry) return;
  try { entry.frame.close(); } catch { /* ignore */ }
}

export function clearStreamL1(stream: DecoderStream): void {
  for (const entry of stream.l1Frames.values()) closeL1Entry(entry);
  stream.l1Frames.clear();
}

export function noteStreamEvictedPts(stream: DecoderStream, evictedPtsUs: number): void {
  const nextFloor = evictedPtsUs + 1;
  if (stream.decoder && stream.maxEmittedPtsUs >= evictedPtsUs && nextFloor > stream.minRetainedPtsUs) {
    stream.minRetainedPtsUs = nextFloor;
  }
}

export function recordFedDecodeIndex(stream: DecoderStream, decodeIndex: number, ptsUs: number): void {
  let queue = stream.pendingDecodeByPts.get(ptsUs);
  if (!queue) {
    queue = [];
    stream.pendingDecodeByPts.set(ptsUs, queue);
  }
  queue.push(decodeIndex);
}

export function resolveEmittedDecodeIndex(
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

export function pruneStreamL1Before(stream: DecoderStream, cutoffPtsUs: number): void {
  if (!Number.isFinite(cutoffPtsUs)) return;
  for (const [decodeIndex, entry] of [...stream.l1Frames.entries()]) {
    if (entry.ptsUs < cutoffPtsUs) {
      stream.l1Frames.delete(decodeIndex);
      closeL1Entry(entry);
      noteStreamEvictedPts(stream, entry.ptsUs);
    }
  }
}

export function pruneStreamL1Outside(stream: DecoderStream, minPtsUs: number, maxPtsUs: number): void {
  for (const [decodeIndex, entry] of [...stream.l1Frames.entries()]) {
    if (entry.ptsUs < minPtsUs || entry.ptsUs > maxPtsUs) {
      stream.l1Frames.delete(decodeIndex);
      closeL1Entry(entry);
      noteStreamEvictedPts(stream, entry.ptsUs);
    }
  }
}

function hasWaiterForDecodeIndex(stream: DecoderStream, decodeIndex: number): boolean {
  for (const waiter of stream.waiters) {
    if (waiter.targetDecodeIndex === decodeIndex) return true;
  }
  return false;
}

/**
 * Latest real-reader access sequence on `stream`, or `-Infinity` if no cached frame has been read yet.
 * That entry is the clip's current active frame (still reread by held, slowed, or incoming-transition clips),
 * so it must not be treated as a zero-reset-cost consumed eviction candidate while within `minKeepPtsUs`.
 */
function streamActiveReadSeq(stream: DecoderStream): number {
  let lastReadSeq = -Infinity;
  for (const entry of stream.l1Frames.values()) {
    if (entry.lastAccessSeq > entry.insertedSeq && entry.lastAccessSeq > lastReadSeq) {
      lastReadSeq = entry.lastAccessSeq;
    }
  }
  return lastReadSeq;
}

/** True when `entry` was consumed by a real reader and already superseded by a newer read on the same stream. */
function isSupersededConsumedEntry(entry: DecodedL1Entry, activeReadSeq: number): boolean {
  return entry.lastAccessSeq > entry.insertedSeq && entry.lastAccessSeq < activeReadSeq;
}

function noteMonotoneEviction(stream: DecoderStream, evictedPtsUs: number): void {
  // Only advance `minRetainedPtsUs` for monotone prefix evictions; evicting a future lookahead
  // frame from an idle stream must not poison `minRetainedPtsUs` for earlier retained frames.
  for (const rem of stream.l1Frames.values()) {
    if (rem.ptsUs < evictedPtsUs) return;
  }
  noteStreamEvictedPts(stream, evictedPtsUs);
}

export type WebCodecsL1CacheDeps = {
  readonly streams: ReadonlyMap<string, DecoderStream>;
  readonly streamsByUrl: ReadonlyMap<string, ReadonlySet<DecoderStream>>;
  readonly getMaxGlobalL1Frames: () => number;
  readonly isStreamFinished: (stream: DecoderStream) => boolean;
};

export type WebCodecsL1Cache = {
  nextAccessSeq(): number;
  totalGlobalL1Count(): number;
  getPeakL1Frames(): number;
  resetPeakL1Frames(): void;
  evictGlobalL1Overflow(protectedStream: DecoderStream | null, protectedDecodeIndex: number): void;
  reclaimIdleL1Frames(keepStream: DecoderStream, onlyConsumedOrPast?: boolean): number;
  trimStreamL1ToCap(stream: DecoderStream, maxEntries: number, protectedDecodeIndex: number): void;
  putL1Frame(
    stream: DecoderStream,
    decodeIndex: number,
    frame: VideoFrame,
    perStreamCap: number,
  ): void;
  findAndCloneInStreamL1(stream: DecoderStream, targetDecodeIndex: number): VideoFrame | null;
  findAndCloneInUrlL1(
    url: string,
    preferredStream: DecoderStream | undefined,
    targetDecodeIndex: number,
  ): { readonly frame: VideoFrame; readonly donor: DecoderStream } | null;
  markStreamL1Accessed(stream: DecoderStream, decodeIndex: number): void;
  hasUrlL1DecodeIndex(url: string, decodeIndex: number): boolean;
};

export function createWebCodecsL1Cache(deps: WebCodecsL1CacheDeps): WebCodecsL1Cache {
  const { streams, streamsByUrl, getMaxGlobalL1Frames, isStreamFinished } = deps;
  let l1AccessSeq = 0;
  let statPeakL1Frames = 0;

  function totalGlobalL1Count(): number {
    let total = 0;
    for (const s of streams.values()) total += s.l1Frames.size;
    return total;
  }

  function evictGlobalL1Overflow(protectedStream: DecoderStream | null, protectedDecodeIndex: number): void {
    const maxGlobalL1Frames = getMaxGlobalL1Frames();
    let total = totalGlobalL1Count();
    while (total > maxGlobalL1Frames) {
      let victimStream: DecoderStream | null = null;
      let victimKey: number | undefined;
      let victimSeq = Infinity;
      // 1. Reclaim frames from finished streams, streams without an active/configured decoder,
      //    or strictly past frames from other idle streams (never yanking lookahead from live streams).
      for (const s of streams.values()) {
        if (s === protectedStream || s.activeOps > 0 || s.waiters.size > 0 || s.l1Frames.size === 0) continue;
        const isLiveWanted = !isStreamFinished(s)
          && s.decoder !== null
          && (s.lifecycle === "configured" || s.lifecycle === "flushing");
        const protectedFloor = isLiveWanted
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
      // 2a. Next, reclaim superseded consumed frames from idle live streams before touching the
      //     stream's active current frame or unconsumed future lookahead (`k+1..k+n`), so forward
      //     sequential playback and held/incoming clips never lose their needed frame and reset.
      if (victimStream === null || victimKey === undefined) {
        let oldestConsumedPts = Infinity;
        let oldestConsumedSeq = Infinity;
        for (const s of streams.values()) {
          if (s === protectedStream || s.activeOps > 0 || s.waiters.size > 0 || s.l1Frames.size === 0) continue;
          const activeReadSeq = streamActiveReadSeq(s);
          for (const [decodeIndex, entry] of s.l1Frames.entries()) {
            if (!isSupersededConsumedEntry(entry, activeReadSeq)) continue;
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
      //     superseded consumed frames from active sibling streams (`activeOps > 0`) that have no
      //     active waiter — zero reset cost — before ever touching active/unconsumed frames.
      if (victimStream === null || victimKey === undefined) {
        for (const s of streams.values()) {
          if (s === protectedStream || s.l1Frames.size === 0) continue;
          const keepFloor = Number.isFinite(s.minKeepPtsUs) ? s.minKeepPtsUs : -Infinity;
          const activeReadSeq = streamActiveReadSeq(s);
          for (const [decodeIndex, entry] of s.l1Frames.entries()) {
            if (hasWaiterForDecodeIndex(s, decodeIndex)) continue;
            const isPast = entry.ptsUs < keepFloor;
            const isSuperseded = isSupersededConsumedEntry(entry, activeReadSeq);
            if (!isPast && !isSuperseded) continue;
            if (entry.lastAccessSeq < victimSeq) {
              victimSeq = entry.lastAccessSeq;
              victimStream = s;
              victimKey = decodeIndex;
            }
          }
        }
      }
      // 2c. Reclaim already-past or superseded consumed frames from `protectedStream` itself
      //     (zero reset cost) before evicting any active frame or unconsumed future lookahead.
      if ((victimStream === null || victimKey === undefined) && protectedStream !== null) {
        const protectedFloor = Number.isFinite(protectedStream.minKeepPtsUs) ? protectedStream.minKeepPtsUs : -Infinity;
        const activeReadSeq = streamActiveReadSeq(protectedStream);
        for (const [decodeIndex, entry] of protectedStream.l1Frames.entries()) {
          if (decodeIndex === protectedDecodeIndex || hasWaiterForDecodeIndex(protectedStream, decodeIndex)) continue;
          const isPast = entry.ptsUs < protectedFloor;
          const isSuperseded = isSupersededConsumedEntry(entry, activeReadSeq);
          if (!isPast && !isSuperseded) continue;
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
      if (victim) noteMonotoneEviction(victimStream, victim.ptsUs);
      total -= 1;
    }
  }

  function reclaimIdleL1Frames(keepStream: DecoderStream, onlyConsumedOrPast = false): number {
    let reclaimed = 0;
    for (const s of streams.values()) {
      if (s === keepStream || s.activeOps > 0 || s.waiters.size > 0 || s.l1Frames.size === 0) continue;
      const finished = isStreamFinished(s);
      const keepFloor = Number.isFinite(s.minKeepPtsUs) ? s.minKeepPtsUs : -Infinity;
      const activeReadSeq = onlyConsumedOrPast && !finished ? streamActiveReadSeq(s) : -Infinity;
      for (const [decodeIndex, entry] of [...s.l1Frames.entries()]) {
        if (
          onlyConsumedOrPast
          && !finished
          && entry.ptsUs >= keepFloor
          && !isSupersededConsumedEntry(entry, activeReadSeq)
        ) {
          continue;
        }
        s.l1Frames.delete(decodeIndex);
        closeL1Entry(entry);
        noteMonotoneEviction(s, entry.ptsUs);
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
      if (victim) noteMonotoneEviction(stream, victim.ptsUs);
    }
  }

  function putL1Frame(
    stream: DecoderStream,
    decodeIndex: number,
    frame: VideoFrame,
    perStreamCap: number,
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
    stream.l1Frames.set(decodeIndex, { decodeIndex, ptsUs, frame, insertedSeq, lastAccessSeq: insertedSeq });
    stream.lastUsedSeq = insertedSeq;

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
      return exact.frame.clone();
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

  function markStreamL1Accessed(stream: DecoderStream, decodeIndex: number): void {
    const exact = stream.l1Frames.get(decodeIndex);
    if (!exact) return;
    const seq = ++l1AccessSeq;
    exact.lastAccessSeq = seq;
    stream.lastUsedSeq = seq;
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
    nextAccessSeq: () => ++l1AccessSeq,
    totalGlobalL1Count,
    getPeakL1Frames: () => statPeakL1Frames,
    resetPeakL1Frames: () => { statPeakL1Frames = totalGlobalL1Count(); },
    evictGlobalL1Overflow,
    reclaimIdleL1Frames,
    trimStreamL1ToCap,
    putL1Frame,
    findAndCloneInStreamL1,
    findAndCloneInUrlL1,
    markStreamL1Accessed,
    hasUrlL1DecodeIndex,
  };
}
