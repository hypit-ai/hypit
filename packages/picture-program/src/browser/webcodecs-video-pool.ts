import {
  readCachedSampleBytes,
  splitTrackUrl,
  tryReadCachedSampleBytesSync,
  warmByteRangeCacheAsync,
} from "./byte-range-loader.js";
import {
  parseIsobmffVideoTrack,
  type WebCodecsParsedTrack,
  type WebCodecsVideoSample,
} from "./isobmff-demuxer.js";
import {
  clearStreamL1,
  closeL1Entry,
  createWebCodecsL1Cache,
  noteStreamEvictedPts,
  pruneStreamL1Before,
  pruneStreamL1Outside,
  recordFedDecodeIndex,
  resolveEmittedDecodeIndex,
} from "./webcodecs-l1-cache.js";
import type {
  DecoderStream,
  FrameWaiter,
  InFlightSubscriber,
  TrackCache,
  WebCodecsAcquiredFrame,
  WebCodecsDecodeMode,
  WebCodecsPoolDiagnosticEvent,
  WebCodecsPrefetchTarget,
  WebCodecsReconstructionMode,
  WebCodecsResolvedSample,
  WebCodecsVideoPool,
  WebCodecsVideoPoolDeps,
  WebCodecsVideoPoolStats,
} from "./webcodecs-pool-types.js";
import {
  canStreamContinue,
  computeMaxSafeLookahead,
  computeTrackFrameDurationRat,
  configForStsd,
  isTargetSkippedPast,
  isUnsupportedDecoderConfigError,
  l1CapForTrack,
  maxWindowFor,
  minWindowFor,
  resolveSampleForTrack,
  sampleToleranceUs,
  shouldSkipOpenGopRaslSample,
  trackDiagData,
} from "./webcodecs-sample-index.js";

export type {
  WebCodecsAcquiredFrame,
  WebCodecsDecodeMode,
  WebCodecsParsedTrack,
  WebCodecsPoolDiagnosticEvent,
  WebCodecsPrefetchTarget,
  WebCodecsReconstructionMode,
  WebCodecsResolvedSample,
  WebCodecsVideoPool,
  WebCodecsVideoPoolDeps,
  WebCodecsVideoPoolStats,
  WebCodecsVideoSample,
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
  /** Active/upcoming clip and segment stream keys declared by the planner; `null` until declared. */
  let wantedClips: ReadonlySet<string> | null = null;
  let wantedSegments: ReadonlySet<string> | null = null;
  let presentedSegment: string | undefined;
  const streamKeyFor = (url: string, streamKey?: string): string => streamKey ? `${streamKey}\u0000${url}` : url;
  const activePrefetches = new Map<string, Set<{ readonly controller: AbortController; readonly decodeIndex: number }>>();

  function isStreamFinished(stream: DecoderStream): boolean {
    if (stream.activeOps > 0 || stream.waiters.size > 0) return false;
    if (stream.key.includes("\u0000")) {
      return wantedClips !== null && !wantedClips.has(stream.key);
    }
    return wantedSegments !== null && !wantedSegments.has(stream.key);
  }

  const l1Cache = createWebCodecsL1Cache({
    streams,
    streamsByUrl,
    getMaxGlobalL1Frames: () => maxGlobalL1Frames,
    isStreamFinished,
  });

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

  let statDecoderResets = 0;
  let statPeakInFlight = 0;
  let statUsedHw = false;
  let statUsedSw = false;

  async function parseTrack(url: string, signal?: AbortSignal): Promise<WebCodecsParsedTrack | null> {
    if (!supported) return null;
    return parseIsobmffVideoTrack(url, {
      preferSoftware: deps.preferSoftware?.() === true,
      ...(signal === undefined ? {} : { signal }),
    });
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

  function evictOneIdleDecoder(keep?: DecoderStream, finishedOnly = false): boolean {
    let victim: DecoderStream | undefined;
    let victimFinished = false;
    let victimSeq = Infinity;
    for (const candidate of activeDecoders) {
      if (candidate === keep || candidate.activeOps > 0 || candidate.waiters.size > 0) continue;
      const finished = isStreamFinished(candidate);
      if (finishedOnly && !finished) continue;
      if (
        (finished && !victimFinished)
        || (finished === victimFinished && candidate.lastUsedSeq < victimSeq)
      ) {
        victimFinished = finished;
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
          for (const waiter of [...stream.waiters]) {
            if (waiter.targetDecodeIndex === decodeIndex) {
              stream.waiters.delete(waiter);
              try {
                waiter.resolve(frame.clone());
              } catch (cloneErr) {
                waiter.reject(cloneErr);
              }
            }
          }

          l1Cache.putL1Frame(stream, decodeIndex, frame, perStreamCap);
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

  function maxSafeLookaheadFor(
    stream: DecoderStream,
    track: WebCodecsParsedTrack,
    targetPtsUs: number,
    toleranceUs: number,
    keepCutoff: number,
  ): number {
    return computeMaxSafeLookahead(stream, track, targetPtsUs, toleranceUs, keepCutoff, {
      activeDecoders,
      pendingDecoderSlots,
      activeAcquireStreams,
      activeProbeUrls,
      maxActiveDecoders,
      maxGlobalL1Frames,
    });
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
    const chunks = tryReadCachedSampleBytesSync(stream.trackCache, track.fullBuffer, track.samples, nextStart, nextEnd);
    if (chunks === null) {
      warmByteRangeCacheAsync(stream.trackCache, track, nextStart);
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
      warmByteRangeCacheAsync(stream.trackCache, track, nextEnd + 1);
    }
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
    stream.lastUsedSeq = l1Cache.nextAccessSeq();
    const target = track.samples[targetDecodeIndex]!;
    const targetStsdIndex = target.stsdIndex;
    const toleranceUs = sampleToleranceUs(target.durationUs);
    const effectiveRetainUs = Math.max(0, retainBehindUs);
    const keepCutoff = target.ptsUs - toleranceUs - effectiveRetainUs;
    const minWin = minWindowFor(track);
    const maxWin = maxWindowFor(track);
    if (stream.windowSize < minWin) stream.windowSize = minWin;

    // Always prune strictly older L1 hardware surfaces immediately in both sequential and scrub
    // modes so DXVA/DPB slots stay lean; historical and scrub retention lives in L2 GPU textures.
    stream.minKeepPtsUs = keepCutoff;
    pruneStreamL1Before(stream, keepCutoff);

    const cachedOwned = l1Cache.findAndCloneInStreamL1(stream, targetDecodeIndex);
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
              l1Frames: l1Cache.totalGlobalL1Count(),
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
    const lateHit = l1Cache.findAndCloneInStreamL1(stream, targetDecodeIndex);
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
            l1Frames: l1Cache.totalGlobalL1Count(),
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
        const late = l1Cache.findAndCloneInStreamL1(stream, targetDecodeIndex);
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
            const found = l1Cache.findAndCloneInStreamL1(stream, targetDecodeIndex);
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
              l1Cache.reclaimIdleL1Frames(stream, true);
            }
            if (room <= 0) {
              if (forced) {
                if (stream.lastFedDecodeIndex < targetDecodeIndex) {
                  // Windows MFT / HW decoders can buffer more than initial `windowSize` packets
                  // before emitting the first output frame on a cold long-GOP seek. Expand up to
                  // `maxWindowFor(track)` (or step 1 packet up to `maxWindow + 4`) instead of
                  // deadlocking until the 6s stall watchdog fires.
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
            const chunks = await readCachedSampleBytes(stream.trackCache, track, nextStart, nextEnd, signal);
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
        l1Cache.trimStreamL1ToCap(stream, Math.max(2, track.reorderDepth + 1), targetDecodeIndex);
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
        l1Cache.reclaimIdleL1Frames(stream);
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

  async function resolveDecodedFrame(
    tc: TrackCache,
    url: string,
    track: WebCodecsParsedTrack,
    decodeIdx: number,
    streamKey: string | undefined,
    mode: WebCodecsDecodeMode,
    retainBehindUs: number,
    signal?: AbortSignal,
  ): Promise<{ readonly frame: VideoFrame; readonly stream: DecoderStream }> {
    const ownKey = streamKeyFor(url, streamKey);
    const target = track.samples[decodeIdx]!;
    const toleranceUs = sampleToleranceUs(target.durationUs);

    // 1. Lock-free L1 read-only cache hit (checks own stream first, then sibling streams on same URL).
    let own = streams.get(ownKey);
    const fastHit = l1Cache.findAndCloneInUrlL1(url, own, decodeIdx);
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
      return { frame: fastHit.frame, stream: fastHit.donor };
    }

    // 2. Single-flight coalescing per `(streamKey, decodeIdx, mode, retainBehindUs, cancellable)` so
    //    concurrent callers coalesce safely without letting uncancellable/zero-retain prefetches
    //    downgrade or stall explicit callers.
    const retainKey = Math.max(0, Math.round(retainBehindUs));
    const cancellableKey = signal !== undefined ? 1 : 0;
    const flightKey = `${ownKey}\u0000${decodeIdx}\u0000${mode}\u0000${retainKey}\u0000${cancellableKey}`;
    const existingFlight = tc.inFlightDecodes.get(flightKey);
    let flight = existingFlight && !existingFlight.controller.signal.aborted ? existingFlight : undefined;
    const isInitiator = flight === undefined;
    if (!flight) {
      const stream = selectStreamForDecode(url, track, decodeIdx, streamKey);
      flight = {
        key: flightKey,
        stream,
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
      const stream = activeFlight.stream;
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
    return { frame: ownedFrame, stream: activeFlight.stream };
  }

  async function acquireFromDecodeIndex(
    url: string,
    getDecodeIndex: (track: WebCodecsParsedTrack) => number,
    signal?: AbortSignal,
    streamKey?: string,
    mode: WebCodecsDecodeMode = "scrub",
    retainBehindUs = 0,
  ): Promise<WebCodecsAcquiredFrame | null> {
    if (!supported || !url) return null;
    const ownKey = streamKeyFor(url, streamKey);
    activeAcquireStreams.set(ownKey, (activeAcquireStreams.get(ownKey) ?? 0) + 1);
    try {
      const tc = getOrCreateTrack(url);
      if (tc.unsupported) return null;
      const track = await deps.waitForFrame(tc.trackPromise, signal);
      signal?.throwIfAborted();
      if (!track) return null;

      const decodeIdx = Math.max(0, Math.min(track.samples.length - 1, getDecodeIndex(track)));
      cancelStreamPrefetches(ownKey, decodeIdx);
      const resolved = await resolveDecodedFrame(tc, url, track, decodeIdx, streamKey, mode, retainBehindUs, signal);
      if (resolved.stream.key === ownKey) {
        l1Cache.markStreamL1Accessed(resolved.stream, decodeIdx);
      } else {
        resolved.stream.lastUsedSeq = l1Cache.nextAccessSeq();
      }
      return wrapOwnedFrame(resolved.frame);
    } finally {
      const next = (activeAcquireStreams.get(ownKey) ?? 1) - 1;
      if (next <= 0) activeAcquireStreams.delete(ownKey);
      else activeAcquireStreams.set(ownKey, next);
    }
  }

  return {
    supported,
    get maxActiveDecoders() { return maxActiveDecoders; },
    setMaxActiveDecoders(limit: number) {
      const next = Math.max(1, Math.min(12, Math.floor(limit)));
      if (next === maxActiveDecoders) return;
      maxActiveDecoders = next;
      maxGlobalL1Frames = Math.max(12, Math.min(24, maxActiveDecoders * 5));
      l1Cache.evictGlobalL1Overflow(null, -1);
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
      return computeTrackFrameDurationRat(tracks.get(url)?.track);
    },
    streamKeyFor,
    keepClipStreams(keys) {
      wantedClips = new Set(keys);
    },
    prefetch(url, target) {
      if (!supported || !url) return;
      if (target === undefined) wantedSegments = new Set([...(presentedSegment === undefined ? [] : [presentedSegment]), url]);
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
        const ownKey = streamKeyFor(url, streamKey);
        const own = streams.get(ownKey);
        if (own) {
          if (own.l1Frames.has(decodeIdx) || own.activeOps > 0 || own.waiters.size > 0) return;
          if (canStreamContinue(own, track, decodeIdx)) return;
        } else if (streamKey === undefined && l1Cache.hasUrlL1DecodeIndex(url, decodeIdx)) {
          return;
        }
        const inFlightPrefix = `${ownKey}\u0000${decodeIdx}\u0000`;
        for (const key of tc.inFlightDecodes.keys()) {
          if (key.startsWith(inFlightPrefix)) return;
        }
        // Preparing ahead may only replace streams that have finished playing.
        while (activeDecoders.size + pendingDecoderSlots.size >= maxActiveDecoders) {
          if (!evictOneIdleDecoder(own, true)) return;
        }
        if (l1Cache.totalGlobalL1Count() + 4 > maxGlobalL1Frames) {
          for (const s of streams.values()) {
            if (s === own || !isStreamFinished(s)) continue;
            if (s.decoder === null && s.l1Frames.size > 0) clearStreamL1(s);
          }
          while (l1Cache.totalGlobalL1Count() + 4 > maxGlobalL1Frames) {
            if (!evictOneIdleDecoder(own, true)) return;
          }
        }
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
        void resolveDecodedFrame(tc, url, track, decodeIdx, streamKey, decodeMode, 0, controller.signal)
          .then(({ frame }) => {
            try { frame.close(); } catch { /* ignore */ }
          })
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
      if (presentedSegment !== url) {
        presentedSegment = url;
        wantedSegments = new Set([url]);
      }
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
        l1Frames: l1Cache.totalGlobalL1Count(),
        peakL1Frames: l1Cache.getPeakL1Frames(),
      };
    },
    resetStats() {
      statDecoderResets = 0;
      statPeakInFlight = 0;
      l1Cache.resetPeakL1Frames();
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
      wantedClips = null;
      wantedSegments = null;
      presentedSegment = undefined;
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
