import { decimalToRational, rational, rationalToNumber, type Rational } from "@hypit/temporal/algebra";
import { isOpfsUrl, parseOpfsKey, readOpfsFileRange } from "./opfs-cache.js";

export type WebCodecsVideoSample = {
  readonly decodeIndex: number;
  readonly offset: number;
  readonly size: number;
  /** Exact 0-based stream-local container DTS ticks in `track.timescale`. */
  readonly dtsTicks: bigint;
  /** Exact 0-based stream-local container PTS ticks in `track.timescale`. */
  readonly ptsTicks: bigint;
  /** Exact container sample duration ticks in `track.timescale`. */
  readonly durationTicks: bigint;
  readonly dtsUs: number;
  readonly ptsUs: number;
  readonly durationUs: number;
  readonly isKey: boolean;
  readonly keyIndex: number;
  /** Zero-based `stsd` sample description entry index (0 for single-stsd or fMP4 tracks). */
  readonly stsdIndex: number;
};

export type WebCodecsParsedTrack = {
  readonly url: string;
  readonly fileSize: number;
  readonly fullBuffer: Uint8Array | null;
  /** Exact container video track timescale (ticks per second). */
  readonly timescale: bigint;
  config: VideoDecoderConfig;
  /** Per-`stsd`-entry decoder configs for multi-stsd spliced MP4 containers (length >= 1). */
  stsdConfigs: VideoDecoderConfig[];
  hardwareAcceleration: HardwareAcceleration;
  /** True once this track has successfully emitted at least one decoded frame. */
  hasDecodedFrame: boolean;
  readonly samples: readonly WebCodecsVideoSample[];
  /** Sample indices sorted by exact presentation timestamp (`ptsTicks`) ascending. */
  readonly presentOrder: readonly number[];
  readonly hasBFrames: boolean;
  /** Exact maximum |presentIndex - decodeIndex| reorder lag derived from container timestamps. */
  readonly reorderDepth: number;
  readonly durationUs: number;
};

export type WebCodecsDecodeMode = "sequential" | "scrub";

export type WebCodecsVideoPoolStats = {
  readonly decoderResets: number;
  readonly decoderMode: "hw" | "sw" | "mixed" | "none";
  readonly peakInFlightSurfaces: number;
};

type ByteRangeChunk = {
  readonly start: number;
  readonly end: number;
  readonly bytes: Uint8Array;
};

type DecoderLifecycle = "idle" | "configured" | "flushing" | "closed";

type DecodedL1Entry = {
  readonly ptsUs: number;
  readonly frame: VideoFrame;
  readonly insertedSeq: number;
  lastAccessSeq: number;
};

type FrameWaiter = {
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
  /** Single-flight deduplication for concurrent decodes of identical `(url, decodeIndex)`. */
  readonly inFlightDecodes: Map<string, InFlightDecode>;
};

type DecoderStream = {
  key: string;
  readonly url: string;
  readonly trackCache: TrackCache;
  /** Stream-owned L1 decoded VideoFrame staging cache keyed by PTS (us). */
  readonly l1Frames: Map<number, DecodedL1Entry>;
  decoder: VideoDecoder | null;
  decoderGen: number;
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
};

export type WebCodecsResolvedSample = {
  readonly primaryDecodeIndex: number;
  readonly primaryPtsUs: number;
  /** Exact 0-based stream-local presentation time in seconds (`ptsTicks / timescale`). */
  readonly primaryPtsRat: Rational;
  /** Exact presentation duration to the next sample in microseconds when available (supports VFR shutter centering). */
  readonly frameDurationUs?: number;
  /** Exact rational presentation duration to the next sample in seconds when available. */
  readonly frameDurationRat?: Rational;
  readonly secondaryDecodeIndex?: number;
  readonly secondaryPtsUs?: number;
  readonly blendAlpha?: number;
};

export type WebCodecsAcquiredFrame = {
  readonly frame: VideoFrame;
  /** Optional bracketing next VideoFrame for `frame-blend` / `optical-flow` reconstruction. */
  readonly secondaryFrame?: VideoFrame;
  /** Exact linear interpolation weight in `(0, 1)` from `frame` toward `secondaryFrame`. */
  readonly blendAlpha?: number;
  readonly release: () => void;
};

export type WebCodecsReconstructionMode = "sided" | "nearest" | "frame-blend" | "optical-flow";

export type WebCodecsVideoPool = {
  readonly supported: boolean;
  readonly maxActiveDecoders: number;
  probe(url: string, signal?: AbortSignal): Promise<boolean>;
  /** Synchronous coded track dimensions when the container has already been parsed. */
  getTrackDimensions(url: string): { readonly width: number; readonly height: number } | null;
  /** Synchronous typical coded frame duration in seconds when the container has already been parsed. */
  getTrackFrameDurationSec(url: string): number | null;
  /** Synchronous exact rational typical coded frame duration in seconds when parsed. */
  getTrackFrameDurationRat(url: string): Rational | null;
  prefetch(url: string): void;
  /** Synchronous exact-rational sample index lookup when the track container has already been parsed. */
  resolveSampleAtTime(
    url: string,
    targetTime: Rational | number,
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
  decodeAtTime(
    url: string,
    targetTime: Rational | number,
    side: "before" | "after",
    reconstruction: WebCodecsReconstructionMode,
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
  const maxActiveDecoders = Math.max(1, Math.min(12, Math.floor(deps.maxActiveDecoders ?? 6)));
  const MAX_GLOBAL_L1_FRAMES = Math.max(32, Math.min(64, maxActiveDecoders * 10));
  const MAX_RANGE_CACHE_BYTES = 8 * 1024 * 1024;
  const INITIAL_PROBE_BYTES = 65536;
  const GOP_READ_BYTES = 1024 * 1024;
  const MAX_INTERNAL_PIPELINE_AHEAD = 48;

  const supported = typeof VideoDecoder === "function" && typeof EncodedVideoChunk === "function";
  const tracks = new Map<string, TrackCache>();
  const streams = new Map<string, DecoderStream>();
  const streamsByUrl = new Map<string, Set<DecoderStream>>();
  const activeDecoders = new Set<DecoderStream>();
  const pendingDecoderSlots = new Set<DecoderStream>();
  const slotWaiters: Array<() => void> = [];

  let l1AccessSeq = 0;
  let statDecoderResets = 0;
  let statPeakInFlight = 0;
  let statUsedHw = false;
  let statUsedSw = false;

  const hex2 = (v: number): string => (v & 0xff).toString(16).padStart(2, "0");

  function minWindowFor(track: WebCodecsParsedTrack): number {
    return Math.max(2, track.reorderDepth + 2);
  }

  function maxWindowFor(track: WebCodecsParsedTrack): number {
    // Bounded safely inside D3D11 / MediaFoundation hardware DPB pools while leaving headroom for B-frames.
    return Math.max(minWindowFor(track) + 4, Math.min(16, track.reorderDepth + 12));
  }

  function readBoxType(view: DataView, offset: number): string {
    return String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3),
    );
  }

  function readUint64(view: DataView, offset: number): number {
    return view.getUint32(offset) * 4294967296 + view.getUint32(offset + 4);
  }

  function readBigUint64(view: DataView, offset: number): bigint {
    return (BigInt(view.getUint32(offset)) << 32n) | BigInt(view.getUint32(offset + 4));
  }

  function readBigInt64(view: DataView, offset: number): bigint {
    return (BigInt(view.getInt32(offset)) << 32n) | BigInt(view.getUint32(offset + 4));
  }

  function ticksToUs(ticks: bigint, timescale: bigint): number {
    const scaled = ticks * 1_000_000n;
    const rounded = scaled >= 0n
      ? (scaled * 2n + timescale) / (timescale * 2n)
      : -((-scaled * 2n + timescale) / (timescale * 2n));
    return Number(rounded);
  }

  function iterBoxes(
    view: DataView,
    start: number,
    end: number,
    fn: (type: string, contentStart: number, boxEnd: number, boxStart: number) => void,
  ): void {
    let pos = start;
    while (pos + 8 <= end) {
      let size = view.getUint32(pos);
      const type = readBoxType(view, pos + 4);
      let header = 8;
      if (size === 1 && pos + 16 <= end) {
        size = readUint64(view, pos + 8);
        header = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < header || pos + size > end) break;
      fn(type, pos + header, pos + size, pos);
      pos += size;
    }
  }

  function parseHevcCodecString(boxType: string, desc: Uint8Array): string | null {
    if (desc.byteLength < 13) return null;
    const generalProfileSpace = (desc[1]! >> 6) & 0x3;
    const generalTierFlag = (desc[1]! >> 5) & 0x1;
    const generalProfileIdc = desc[1]! & 0x1f;
    const compatBits =
      ((desc[2]! << 24) | (desc[3]! << 16) | (desc[4]! << 8) | desc[5]!) >>> 0;
    let reversedCompat = 0;
    for (let i = 0; i < 32; i++) {
      if ((compatBits >>> i) & 1) reversedCompat |= (1 << (31 - i));
    }
    const generalLevelIdc = desc[12]!;
    const spacePrefix = generalProfileSpace === 1 ? "A" : generalProfileSpace === 2 ? "B" : generalProfileSpace === 3 ? "C" : "";
    const tierChar = generalTierFlag ? "H" : "L";
    const constraintBytes: string[] = [];
    let lastNonZero = 6;
    for (let i = 11; i >= 6; i--) {
      if (desc[i] !== 0) {
        lastNonZero = i;
        break;
      }
    }
    for (let i = 6; i <= lastNonZero; i++) {
      constraintBytes.push((desc[i] ?? 0).toString(16).toUpperCase());
    }
    return `${boxType}.${spacePrefix}${generalProfileIdc}.${(reversedCompat >>> 0).toString(16).toUpperCase()}.${tierChar}${generalLevelIdc}.${constraintBytes.join(".")}`;
  }

  function parseVp9CodecString(desc: Uint8Array): string | null {
    if (desc.byteLength < 8) return null;
    const profile = desc[4]!;
    const level = desc[5]!;
    const bitDepth = (desc[6]! >> 4) & 0x0f;
    return `vp09.${String(profile).padStart(2, "0")}.${String(level).padStart(2, "0")}.${String(bitDepth).padStart(2, "0")}`;
  }

  function parseAv1CodecString(desc: Uint8Array): string | null {
    if (desc.byteLength < 4) return null;
    const seqProfile = (desc[1]! >> 5) & 0x07;
    const seqLevelIdx0 = desc[1]! & 0x1f;
    const seqTier0 = (desc[2]! >> 7) & 0x01;
    const highBitDepth = (desc[2]! >> 6) & 0x01;
    const twelveBit = (desc[2]! >> 5) & 0x01;
    const bitDepth = highBitDepth ? (twelveBit ? 12 : 10) : 8;
    const tier = seqTier0 ? "H" : "M";
    return `av01.${seqProfile}.${String(seqLevelIdx0).padStart(2, "0")}${tier}.${String(bitDepth).padStart(2, "0")}`;
  }

  function splitTrackUrl(trackUrl: string): { readonly fetchUrl: string; readonly streamIndex?: number } {
    const marker = "#hypit-stream=";
    const idx = trackUrl.indexOf(marker);
    if (idx < 0) return { fetchUrl: trackUrl };
    const parsed = Number(trackUrl.slice(idx + marker.length));
    const fetchUrl = trackUrl.slice(0, idx);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? { fetchUrl, streamIndex: parsed } : { fetchUrl };
  }

  async function fetchRange(
    url: string,
    start: number,
    endInclusive: number,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; totalSize: number; isFull: boolean }> {
    const fetchUrl = splitTrackUrl(url).fetchUrl;
    if (isOpfsUrl(fetchUrl)) {
      signal?.throwIfAborted();
      const key = parseOpfsKey(fetchUrl);
      const hit = await readOpfsFileRange(key, start, endInclusive + 1);
      if (hit === null) {
        throw new Error(`OPFS cached media not found for ${fetchUrl}.`);
      }
      signal?.throwIfAborted();
      return {
        bytes: hit.bytes,
        totalSize: hit.totalSize,
        isFull: start === 0 && hit.bytes.byteLength === hit.totalSize,
      };
    }
    const res = await fetch(fetchUrl, {
      headers: { Range: `bytes=${start}-${endInclusive}` },
      ...(signal === undefined ? {} : { signal }),
    });
    if (res.status === 200) {
      const bytes = new Uint8Array(await res.arrayBuffer());
      return { bytes, totalSize: bytes.byteLength, isFull: true };
    }
    if (res.status !== 206) {
      throw new Error(`Range fetch failed (${res.status}) for ${fetchUrl}.`);
    }
    const contentRange = res.headers.get("content-range") ?? "";
    const match = /\/(\d+)$/u.exec(contentRange);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!match) {
      throw new Error(`Range response missing readable Content-Range header for ${url}.`);
    }
    const totalSize = Number(match[1]);
    return { bytes, totalSize, isFull: start === 0 && bytes.byteLength >= totalSize };
  }

  async function loadMoovBox(url: string, signal?: AbortSignal): Promise<{
    moovBytes: Uint8Array;
    fileSize: number;
    fullBuffer: Uint8Array | null;
    initialBytes: Uint8Array;
  } | null> {
    const first = await fetchRange(url, 0, INITIAL_PROBE_BYTES - 1, signal);
    const fileSize = first.totalSize;
    const fullBuffer = first.isFull ? first.bytes : null;

    if (fullBuffer !== null) {
      const view = new DataView(fullBuffer.buffer, fullBuffer.byteOffset, fullBuffer.byteLength);
      let found: Uint8Array | null = null;
      iterBoxes(view, 0, fullBuffer.byteLength, (type, contentStart, boxEnd) => {
        if (type === "moov" && found === null) {
          found = fullBuffer.subarray(contentStart, boxEnd);
        }
      });
      return found ? { moovBytes: found, fileSize, fullBuffer, initialBytes: first.bytes } : null;
    }

    let pos = 0;
    let guard = 0;
    while (pos + 8 <= fileSize && guard < 256) {
      guard++;
      let headerBytes: Uint8Array;
      let headerOffset = 0;
      if (pos + 16 <= first.bytes.byteLength) {
        headerBytes = first.bytes;
        headerOffset = pos;
      } else {
        const probe = await fetchRange(url, pos, Math.min(fileSize - 1, pos + 15), signal);
        headerBytes = probe.bytes;
        headerOffset = 0;
      }
      if (headerBytes.byteLength - headerOffset < 8) break;
      const view = new DataView(headerBytes.buffer, headerBytes.byteOffset + headerOffset, headerBytes.byteLength - headerOffset);
      let size = view.getUint32(0);
      const type = readBoxType(view, 4);
      let headerLen = 8;
      if (size === 1) {
        if (view.byteLength < 16) break;
        size = readUint64(view, 8);
        headerLen = 16;
      } else if (size === 0) {
        size = fileSize - pos;
      }
      if (size < headerLen || pos + size > fileSize) break;
      if (type === "moov") {
        const contentStart = pos + headerLen;
        const contentEnd = pos + size;
        if (contentEnd <= first.bytes.byteLength) {
          return { moovBytes: first.bytes.subarray(contentStart, contentEnd), fileSize, fullBuffer: null, initialBytes: first.bytes };
        }
        const fetched = await fetchRange(url, contentStart, contentEnd - 1, signal);
        return { moovBytes: fetched.bytes, fileSize, fullBuffer: null, initialBytes: first.bytes };
      }
      pos += size;
    }
    return null;
  }

  type TrexDefaults = {
    readonly defaultDuration: number;
    readonly defaultSize: number;
    readonly defaultFlags: number;
  };

  type RawFragmentSample = {
    readonly offset: number;
    readonly size: number;
    readonly rawDts: bigint;
    readonly rawPts: bigint;
    readonly dur: bigint;
    readonly isKey: boolean;
  };

  async function scanFragmentedMoofSamples(input: {
    readonly url: string;
    readonly fileSize: number;
    readonly fullBuffer: Uint8Array | null;
    readonly initialBytes: Uint8Array;
    readonly videoTrackId: number;
    readonly trex: TrexDefaults | undefined;
    readonly signal?: AbortSignal;
  }): Promise<RawFragmentSample[]> {
    const rawSamples: RawFragmentSample[] = [];
    let dtsCursor = 0n;

    const parseMoof = (moofOffset: number, moofBytes: Uint8Array): void => {
      const view = new DataView(moofBytes.buffer, moofBytes.byteOffset, moofBytes.byteLength);
      iterBoxes(view, 0, moofBytes.byteLength, (type, a, b) => {
        if (type !== "traf") return;
        let trackId = 0;
        let baseDataOffset = moofOffset;
        let defaultDuration = input.trex?.defaultDuration ?? 0;
        let defaultSize = input.trex?.defaultSize ?? 0;
        let defaultFlags = input.trex?.defaultFlags ?? 0;
        let hasTfdt = false;
        let tfdtTime = 0n;
        const truns: { readonly start: number; readonly end: number }[] = [];

        iterBoxes(view, a, b, (tt, ta, tb) => {
          if (tt === "tfhd" && ta + 8 <= tb) {
            const flags = (view.getUint8(ta + 1) << 16) | (view.getUint8(ta + 2) << 8) | view.getUint8(ta + 3);
            trackId = view.getUint32(ta + 4);
            let cur = ta + 8;
            if ((flags & 0x000001) !== 0 && cur + 8 <= tb) {
              baseDataOffset = readUint64(view, cur);
              cur += 8;
            }
            if ((flags & 0x000002) !== 0 && cur + 4 <= tb) cur += 4;
            if ((flags & 0x000008) !== 0 && cur + 4 <= tb) {
              defaultDuration = view.getUint32(cur);
              cur += 4;
            }
            if ((flags & 0x000010) !== 0 && cur + 4 <= tb) {
              defaultSize = view.getUint32(cur);
              cur += 4;
            }
            if ((flags & 0x000020) !== 0 && cur + 4 <= tb) {
              defaultFlags = view.getUint32(cur);
              cur += 4;
            }
          } else if (tt === "tfdt" && ta + 8 <= tb) {
            const ver = view.getUint8(ta);
            if (ver === 1 && ta + 12 <= tb) {
              tfdtTime = readBigUint64(view, ta + 4);
              hasTfdt = true;
            } else {
              tfdtTime = BigInt(view.getUint32(ta + 4));
              hasTfdt = true;
            }
          } else if (tt === "trun" && ta + 8 <= tb) {
            truns.push({ start: ta, end: tb });
          }
        });

        if (trackId !== input.videoTrackId || truns.length === 0) return;
        if (hasTfdt) dtsCursor = tfdtTime;
        let nextSampleOffset = baseDataOffset;

        for (const trun of truns) {
          const ta = trun.start;
          const tb = trun.end;
          const ver = view.getUint8(ta);
          const flags = (view.getUint8(ta + 1) << 16) | (view.getUint8(ta + 2) << 8) | view.getUint8(ta + 3);
          const count = view.getUint32(ta + 4);
          let cur = ta + 8;
          const hasDataOffset = (flags & 0x000001) !== 0;
          const dataOffset = hasDataOffset && cur + 4 <= tb ? (cur += 4, view.getInt32(cur - 4)) : 0;
          const hasFirstFlags = (flags & 0x000004) !== 0;
          const firstSampleFlags = hasFirstFlags && cur + 4 <= tb ? (cur += 4, view.getUint32(cur - 4)) : null;

          const hasDuration = (flags & 0x000100) !== 0;
          const hasSize = (flags & 0x000200) !== 0;
          const hasSampleFlags = (flags & 0x000400) !== 0;
          const hasCto = (flags & 0x000800) !== 0;

          let sampleOffset = hasDataOffset ? baseDataOffset + dataOffset : nextSampleOffset;
          for (let i = 0; i < count; i++) {
            const dur = hasDuration && cur + 4 <= tb ? (cur += 4, view.getUint32(cur - 4)) : defaultDuration;
            const size = hasSize && cur + 4 <= tb ? (cur += 4, view.getUint32(cur - 4)) : defaultSize;
            const sFlags = hasSampleFlags && cur + 4 <= tb
              ? (cur += 4, view.getUint32(cur - 4))
              : (i === 0 && firstSampleFlags !== null ? firstSampleFlags : defaultFlags);
            const cto = hasCto && cur + 4 <= tb
              ? (cur += 4, ver === 1 ? view.getInt32(cur - 4) : view.getUint32(cur - 4))
              : 0;
            const nonSync = (sFlags >>> 16) & 1;
            const dependsOn = (sFlags >>> 24) & 3;
            const isKey = rawSamples.length === 0 || (nonSync === 0 && dependsOn !== 1);
            const durTicks = BigInt(dur > 0 ? dur : 3000);
            if (size > 0 && sampleOffset >= 0 && sampleOffset + size <= input.fileSize) {
              rawSamples.push({
                offset: sampleOffset,
                size,
                rawDts: dtsCursor,
                rawPts: dtsCursor + BigInt(cto),
                dur: durTicks,
                isKey,
              });
            }
            dtsCursor += durTicks;
            sampleOffset += size;
          }
          nextSampleOffset = sampleOffset;
        }
      });
    };

    if (input.fullBuffer !== null) {
      const view = new DataView(input.fullBuffer.buffer, input.fullBuffer.byteOffset, input.fullBuffer.byteLength);
      iterBoxes(view, 0, input.fullBuffer.byteLength, (type, contentStart, boxEnd, boxStart) => {
        if (type === "moof") {
          parseMoof(boxStart, input.fullBuffer!.subarray(contentStart, boxEnd));
        }
      });
      return rawSamples;
    }

    let pos = 0;
    let guard = 0;
    while (pos + 8 <= input.fileSize && guard < 16_384) {
      guard++;
      input.signal?.throwIfAborted();
      let headerBytes: Uint8Array;
      let headerOffset = 0;
      if (pos + 16 <= input.initialBytes.byteLength) {
        headerBytes = input.initialBytes;
        headerOffset = pos;
      } else {
        const probe = await fetchRange(input.url, pos, Math.min(input.fileSize - 1, pos + 15), input.signal);
        headerBytes = probe.bytes;
        headerOffset = 0;
      }
      if (headerBytes.byteLength - headerOffset < 8) break;
      const view = new DataView(headerBytes.buffer, headerBytes.byteOffset + headerOffset, headerBytes.byteLength - headerOffset);
      let size = view.getUint32(0);
      const type = readBoxType(view, 4);
      let headerLen = 8;
      if (size === 1) {
        if (view.byteLength < 16) break;
        size = readUint64(view, 8);
        headerLen = 16;
      } else if (size === 0) {
        size = input.fileSize - pos;
      }
      if (size < headerLen || pos + size > input.fileSize) break;
      if (type === "moof") {
        const contentStart = pos + headerLen;
        const contentEnd = pos + size;
        if (contentEnd <= input.initialBytes.byteLength) {
          parseMoof(pos, input.initialBytes.subarray(contentStart, contentEnd));
        } else {
          const fetched = await fetchRange(input.url, contentStart, contentEnd - 1, input.signal);
          parseMoof(pos, fetched.bytes);
        }
      }
      pos += size;
    }
    return rawSamples;
  }

  function computeReorderDepth(presentOrder: readonly number[]): number {
    let maxLag = 0;
    for (let p = 0; p < presentOrder.length; p++) {
      const lag = Math.abs(presentOrder[p]! - p);
      if (lag > maxLag) maxLag = lag;
    }
    return Math.min(16, maxLag);
  }

  async function parseTrack(url: string, signal?: AbortSignal): Promise<WebCodecsParsedTrack | null> {
    if (!supported) return null;
    const loaded = await loadMoovBox(url, signal);
    if (!loaded) return null;

    const bytes = loaded.moovBytes;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const trexByTrackId = new Map<number, TrexDefaults>();
    iterBoxes(view, 0, bytes.byteLength, (type, a, b) => {
      if (type === "mvex") {
        iterBoxes(view, a, b, (mt, ma, mb) => {
          if (mt === "trex" && ma + 24 <= mb) {
            const trackId = view.getUint32(ma + 4);
            trexByTrackId.set(trackId, {
              defaultDuration: view.getUint32(ma + 12),
              defaultSize: view.getUint32(ma + 16),
              defaultFlags: view.getUint32(ma + 20),
            });
          }
        });
      }
    });

    type ParsedCandidate = {
      readonly timescale: bigint;
      readonly config: VideoDecoderConfig;
      readonly stsdConfigs: readonly VideoDecoderConfig[];
      readonly samples: WebCodecsVideoSample[];
      readonly presentOrder: number[];
      readonly hasBFrames: boolean;
      readonly reorderDepth: number;
      readonly durationUs: number;
    };

    type FragmentedTrackHeader = {
      readonly trackId: number;
      readonly timescale: number;
      readonly codec: string;
      readonly description: Uint8Array | null;
      readonly codedWidth: number;
      readonly codedHeight: number;
      readonly colorSpace: VideoColorSpaceInit | null;
      readonly elstMediaTime: bigint | null;
    };

    const parseColrBox = (ca: number, cb: number): VideoColorSpaceInit | null => {
      if (ca + 10 > cb) return null;
      const colorType = readBoxType(view, ca);
      if (colorType !== "nclx" && colorType !== "nclc") return null;
      const primCode = view.getUint16(ca + 4);
      const trcCode = view.getUint16(ca + 6);
      const matCode = view.getUint16(ca + 8);
      const primaries = (
        primCode === 1 ? "bt709"
          : primCode === 5 ? "bt470bg"
          : primCode === 6 ? "smpte170m"
          : primCode === 9 ? "bt2020"
          : primCode === 12 ? "smpte432"
          : undefined
      ) as VideoColorPrimaries | undefined;
      const transfer = (
        trcCode === 1 ? "bt709"
          : trcCode === 6 ? "smpte170m"
          : trcCode === 13 ? "iec61966-2-1"
          : trcCode === 16 ? "pq"
          : trcCode === 18 ? "hlg"
          : undefined
      ) as VideoTransferCharacteristics | undefined;
      const matrix = (
        matCode === 0 ? "rgb"
          : matCode === 1 ? "bt709"
          : matCode === 5 ? "bt470bg"
          : matCode === 6 ? "smpte170m"
          : matCode === 9 ? "bt2020-ncl"
          : undefined
      ) as VideoMatrixCoefficients | undefined;
      const fullRange = colorType === "nclx" && ca + 11 <= cb ? (view.getUint8(ca + 10) & 0x80) !== 0 : undefined;
      if (primaries === undefined && transfer === undefined && matrix === undefined && fullRange === undefined) return null;
      return {
        ...(primaries === undefined ? {} : { primaries }),
        ...(transfer === undefined ? {} : { transfer }),
        ...(matrix === undefined ? {} : { matrix }),
        ...(fullRange === undefined ? {} : { fullRange }),
      };
    };

    const { streamIndex: preferredStreamIndex } = splitTrackUrl(url);
    let firstCandidate: ParsedCandidate | null = null;
    let matchedCandidate: ParsedCandidate | null = null;
    let firstFragmentedHeader: FragmentedTrackHeader | null = null;
    let matchedFragmentedHeader: FragmentedTrackHeader | null = null;

    const parseTrak = (tStart: number, tEnd: number, trakOrdinal: number): void => {
      let trackId = 0;
      let timescale = 90_000;
      let isVideo = false;
      type ParsedStsdEntry = {
        readonly codec: string;
        readonly description: Uint8Array | null;
        readonly codedWidth: number;
        readonly codedHeight: number;
        readonly colorSpace: VideoColorSpaceInit | null;
      };
      const stsdEntries: ParsedStsdEntry[] = [];
      let elstMediaTime: bigint | null = null;

      const stts: { count: number; delta: number }[] = [];
      const ctts: { count: number; offset: number }[] = [];
      let cttsVersion = 0;
      const stsz: number[] = [];
      const stsc: { firstChunk: number; samplesPerChunk: number; sampleDescriptionIndex: number }[] = [];
      const chunkOffsets: number[] = [];
      const syncSamples = new Set<number>();
      let uniformSize = 0;
      let sampleCount = 0;
      let hasStss = false;

      const parseStbl = (sStart: number, sEnd: number): void => {
        iterBoxes(view, sStart, sEnd, (type, a, b) => {
          if (type === "stsd" && a + 16 <= b) {
            const count = view.getUint32(a + 4);
            if (count >= 1) {
              iterBoxes(view, a + 8, b, (eType, ea, eb) => {
                let entryCodec: string | null = null;
                let entryDesc: Uint8Array | null = null;
                let entryW = 0;
                let entryH = 0;
                let entryColor: VideoColorSpaceInit | null = null;
                if (eType === "avc1" || eType === "avc3") {
                  if (ea + 28 <= eb) {
                    entryW = view.getUint16(ea + 24);
                    entryH = view.getUint16(ea + 26);
                  }
                  if (ea + 78 < eb) {
                    iterBoxes(view, ea + 78, eb, (cType, ca, cb) => {
                      if (cType === "avcC" && ca + 4 <= cb) {
                        const desc = bytes.slice(ca, cb);
                        entryDesc = desc;
                        entryCodec = `avc1.${hex2(desc[1] ?? 0)}${hex2(desc[2] ?? 0)}${hex2(desc[3] ?? 0)}`;
                      } else if (cType === "colr" && entryColor === null) {
                        entryColor = parseColrBox(ca, cb);
                      }
                    });
                  }
                } else if (eType === "hvc1" || eType === "hev1") {
                  if (ea + 28 <= eb) {
                    entryW = view.getUint16(ea + 24);
                    entryH = view.getUint16(ea + 26);
                  }
                  if (ea + 78 < eb) {
                    iterBoxes(view, ea + 78, eb, (cType, ca, cb) => {
                      if (cType === "hvcC" && ca + 13 <= cb) {
                        const desc = bytes.slice(ca, cb);
                        entryDesc = desc;
                        entryCodec = parseHevcCodecString(eType, desc);
                      } else if (cType === "colr" && entryColor === null) {
                        entryColor = parseColrBox(ca, cb);
                      }
                    });
                  }
                } else if (eType === "vp09") {
                  if (ea + 28 <= eb) {
                    entryW = view.getUint16(ea + 24);
                    entryH = view.getUint16(ea + 26);
                  }
                  if (ea + 78 < eb) {
                    iterBoxes(view, ea + 78, eb, (cType, ca, cb) => {
                      if (cType === "vpcC" && ca + 8 <= cb) {
                        const desc = bytes.slice(ca, cb);
                        entryCodec = parseVp9CodecString(desc);
                      } else if (cType === "colr" && entryColor === null) {
                        entryColor = parseColrBox(ca, cb);
                      }
                    });
                  }
                } else if (eType === "av01") {
                  if (ea + 28 <= eb) {
                    entryW = view.getUint16(ea + 24);
                    entryH = view.getUint16(ea + 26);
                  }
                  if (ea + 78 < eb) {
                    iterBoxes(view, ea + 78, eb, (cType, ca, cb) => {
                      if (cType === "av1C" && ca + 4 <= cb) {
                        const desc = bytes.slice(ca, cb);
                        entryCodec = parseAv1CodecString(desc);
                      } else if (cType === "colr" && entryColor === null) {
                        entryColor = parseColrBox(ca, cb);
                      }
                    });
                  }
                }
                if (entryCodec !== null) {
                  stsdEntries.push({
                    codec: entryCodec,
                    description: entryDesc,
                    codedWidth: entryW,
                    codedHeight: entryH,
                    colorSpace: entryColor,
                  });
                }
              });
            }
          } else if (type === "stts" && a + 8 <= b) {
            const n = view.getUint32(a + 4);
            for (let i = 0; i < n && a + 8 + (i + 1) * 8 <= b; i++) {
              stts.push({ count: view.getUint32(a + 8 + i * 8), delta: view.getUint32(a + 12 + i * 8) });
            }
          } else if (type === "ctts" && a + 8 <= b) {
            cttsVersion = view.getUint8(a);
            const n = view.getUint32(a + 4);
            for (let i = 0; i < n && a + 8 + (i + 1) * 8 <= b; i++) {
              const count = view.getUint32(a + 8 + i * 8);
              const offset = cttsVersion === 1
                ? view.getInt32(a + 12 + i * 8)
                : view.getUint32(a + 12 + i * 8);
              ctts.push({ count, offset });
            }
          } else if (type === "stsz" && a + 12 <= b) {
            uniformSize = view.getUint32(a + 4);
            sampleCount = view.getUint32(a + 8);
            if (uniformSize === 0) {
              for (let i = 0; i < sampleCount && a + 12 + (i + 1) * 4 <= b; i++) {
                stsz.push(view.getUint32(a + 12 + i * 4));
              }
            }
          } else if (type === "stsc" && a + 8 <= b) {
            const n = view.getUint32(a + 4);
            for (let i = 0; i < n && a + 8 + (i + 1) * 12 <= b; i++) {
              stsc.push({
                firstChunk: view.getUint32(a + 8 + i * 12),
                samplesPerChunk: view.getUint32(a + 12 + i * 12),
                sampleDescriptionIndex: view.getUint32(a + 16 + i * 12),
              });
            }
          } else if (type === "stco" && a + 8 <= b) {
            const n = view.getUint32(a + 4);
            for (let i = 0; i < n && a + 8 + (i + 1) * 4 <= b; i++) {
              chunkOffsets.push(view.getUint32(a + 8 + i * 4));
            }
          } else if (type === "co64" && a + 8 <= b) {
            const n = view.getUint32(a + 4);
            for (let i = 0; i < n && a + 8 + (i + 1) * 8 <= b; i++) {
              chunkOffsets.push(readUint64(view, a + 8 + i * 8));
            }
          } else if (type === "stss" && a + 8 <= b) {
            hasStss = true;
            const n = view.getUint32(a + 4);
            for (let i = 0; i < n && a + 8 + (i + 1) * 4 <= b; i++) {
              syncSamples.add(view.getUint32(a + 8 + i * 4) - 1);
            }
          }
        });
      };

      const parseEdts = (eStart: number, eEnd: number): void => {
        iterBoxes(view, eStart, eEnd, (type, a, b) => {
          if (type !== "elst" || a + 8 > b) return;
          const ver = view.getUint8(a);
          const count = view.getUint32(a + 4);
          let pos = a + 8;
          for (let i = 0; i < count; i++) {
            const mediaTime = ver === 1
              ? (pos + 20 <= b ? readBigInt64(view, pos + 8) : -1n)
              : (pos + 12 <= b ? BigInt(view.getInt32(pos + 4)) : -1n);
            pos += ver === 1 ? 20 : 12;
            // Empty edits (`media_time === -1`) are already stripped by MediaInterpretation.picture.map
            // into 0-based stream-local `sourceTime`; anchor stream-local ticks strictly at the first
            // presented `media_time >= 0` so `sourceTime = 0` always hits the first presented frame.
            if (mediaTime >= 0n && elstMediaTime === null) {
              elstMediaTime = mediaTime;
            }
          }
        });
      };

      const parseMdia = (mStart: number, mEnd: number): void => {
        iterBoxes(view, mStart, mEnd, (type, a, b) => {
          if (type === "mdhd" && a + 16 <= b) {
            const ver = view.getUint8(a);
            timescale = ver === 1 ? (a + 24 <= b ? view.getUint32(a + 20) : 90_000) : view.getUint32(a + 12);
          } else if (type === "hdlr" && a + 12 <= b) {
            isVideo = readBoxType(view, a + 8) === "vide";
          } else if (type === "minf") {
            iterBoxes(view, a, b, (mt, ma, mb) => { if (mt === "stbl") parseStbl(ma, mb); });
          }
        });
      };

      iterBoxes(view, tStart, tEnd, (type, a, b) => {
        if (type === "tkhd" && a + 16 <= b) {
          const ver = view.getUint8(a);
          trackId = ver === 1 ? (a + 24 <= b ? view.getUint32(a + 20) : 0) : view.getUint32(a + 12);
        } else if (type === "mdia") {
          parseMdia(a, b);
        } else if (type === "edts") {
          parseEdts(a, b);
        }
      });
      if (!isVideo || stsdEntries.length === 0) return;
      const firstStsd = stsdEntries[0]!;

      if (sampleCount <= 0 || chunkOffsets.length === 0) {
        if (trackId > 0) {
          const hdr: FragmentedTrackHeader = {
            trackId,
            timescale,
            codec: firstStsd.codec,
            description: firstStsd.description,
            codedWidth: firstStsd.codedWidth,
            codedHeight: firstStsd.codedHeight,
            colorSpace: firstStsd.colorSpace,
            elstMediaTime,
          };
          if (firstFragmentedHeader === null) firstFragmentedHeader = hdr;
          if (preferredStreamIndex !== undefined && trakOrdinal === preferredStreamIndex) {
            matchedFragmentedHeader = hdr;
          }
        }
        return;
      }

      const durations: number[] = [];
      for (const run of stts) {
        for (let i = 0; i < run.count && durations.length < sampleCount; i++) durations.push(run.delta);
      }
      const compOffsets: number[] = [];
      if (ctts.length > 0) {
        for (const run of ctts) {
          for (let i = 0; i < run.count && compOffsets.length < sampleCount; i++) compOffsets.push(run.offset);
        }
      }

      const rawPts: bigint[] = new Array(sampleCount);
      const rawDts: bigint[] = new Array(sampleCount);
      let dtsCursor = 0n;
      let minRawPts: bigint | null = null;
      for (let i = 0; i < sampleCount; i++) {
        const dur = BigInt(durations[i] ?? (durations[durations.length - 1] ?? 3000));
        const cto = BigInt(compOffsets[i] ?? 0);
        rawDts[i] = dtsCursor;
        const pts = dtsCursor + cto;
        rawPts[i] = pts;
        if (minRawPts === null || pts < minRawPts) minRawPts = pts;
        dtsCursor += dur;
      }

      const safeTimescale = BigInt(Math.max(1, timescale));
      const basePtsTicks = elstMediaTime !== null ? elstMediaTime : (minRawPts ?? 0n);

      const samples: WebCodecsVideoSample[] = [];
      let sampleIdx = 0;
      let stscIdx = 0;
      let currentKeyIdx = 0;
      let hasBFrames = false;
      let prevPtsTicks: bigint | null = null;

      for (let chunkIdx = 0; chunkIdx < chunkOffsets.length && sampleIdx < sampleCount; chunkIdx++) {
        const chunkNum = chunkIdx + 1;
        while (stscIdx + 1 < stsc.length && (stsc[stscIdx + 1]?.firstChunk ?? Infinity) <= chunkNum) stscIdx++;
        const stscEntry = stsc[stscIdx];
        const perChunk = stscEntry?.samplesPerChunk ?? 1;
        const rawStsdIdx = (stscEntry?.sampleDescriptionIndex ?? 1) - 1;
        const stsdIndex = rawStsdIdx >= 0 && rawStsdIdx < stsdEntries.length ? rawStsdIdx : 0;
        let offset = chunkOffsets[chunkIdx] ?? 0;
        for (let j = 0; j < perChunk && sampleIdx < sampleCount; j++) {
          const size = uniformSize > 0 ? uniformSize : (stsz[sampleIdx] ?? 0);
          const durTicks = BigInt(durations[sampleIdx] ?? (durations[durations.length - 1] ?? 3000));
          const isKey = !hasStss || syncSamples.has(sampleIdx);
          if (isKey) currentKeyIdx = sampleIdx;
          const dtsTicks = rawDts[sampleIdx]! - basePtsTicks;
          const ptsTicks = rawPts[sampleIdx]! - basePtsTicks;
          const dtsUs = ticksToUs(dtsTicks, safeTimescale);
          const ptsUs = ticksToUs(ptsTicks, safeTimescale);
          const durationUs = Math.max(1, ticksToUs(durTicks, safeTimescale));
          if (prevPtsTicks !== null && ptsTicks < prevPtsTicks) hasBFrames = true;
          prevPtsTicks = ptsTicks;
          samples.push({
            decodeIndex: sampleIdx,
            offset,
            size,
            dtsTicks,
            ptsTicks,
            durationTicks: durTicks,
            dtsUs,
            ptsUs,
            durationUs,
            isKey,
            keyIndex: currentKeyIdx,
            stsdIndex,
          });
          offset += size;
          sampleIdx++;
        }
      }

      if (samples.length === 0) return;
      let presentOrder = samples.map((_, idx) => idx);
      if (hasBFrames) {
        presentOrder.sort((a, b) => {
          const pa = samples[a]!.ptsTicks;
          const pb = samples[b]!.ptsTicks;
          return pa < pb ? -1 : pa > pb ? 1 : a - b;
        });
      }
      // Compute true bitstream reorder depth BEFORE stripping pre-roll frames via `elst`,
      // otherwise `Math.abs(presentOrder[p] - p)` inflates by the stripped pre-roll count.
      const reorderDepth = hasBFrames ? computeReorderDepth(presentOrder) : 0;
      if (elstMediaTime !== null) {
        const presented = presentOrder.filter(idx => samples[idx]!.ptsTicks >= 0n);
        if (presented.length > 0) presentOrder = presented;
      }
      const firstPts = samples[presentOrder[0]!]!.ptsUs;
      const lastSample = samples[presentOrder[presentOrder.length - 1]!]!;
      const durationUs = Math.max(1, (lastSample.ptsUs - firstPts) + lastSample.durationUs);
      const stsdConfigs: VideoDecoderConfig[] = stsdEntries.map(entry => ({
        codec: entry.codec,
        ...(entry.description !== null ? { description: entry.description } : {}),
        ...(entry.codedWidth > 0 ? { codedWidth: entry.codedWidth } : {}),
        ...(entry.codedHeight > 0 ? { codedHeight: entry.codedHeight } : {}),
        ...(entry.colorSpace !== null ? { colorSpace: entry.colorSpace } : {}),
        optimizeForLatency: !hasBFrames,
      }));
      const baseConfig = stsdConfigs[0]!;
      const parsed: ParsedCandidate = { timescale: safeTimescale, config: baseConfig, stsdConfigs, samples, presentOrder, hasBFrames, reorderDepth, durationUs };
      if (firstCandidate === null) firstCandidate = parsed;
      if (preferredStreamIndex !== undefined && trakOrdinal === preferredStreamIndex) {
        matchedCandidate = parsed;
      }
    };

    let trakOrdinal = 0;
    iterBoxes(view, 0, bytes.byteLength, (type, a, b) => {
      if (type === "trak") {
        const idx = trakOrdinal++;
        if (matchedCandidate !== null) return;
        if (preferredStreamIndex === undefined && firstCandidate !== null) return;
        parseTrak(a, b, idx);
      }
    });

    let candidate: ParsedCandidate | null = matchedCandidate ?? firstCandidate;
    const fragmentedHeader: FragmentedTrackHeader | null = matchedFragmentedHeader ?? firstFragmentedHeader;

    // Native fragmented MP4 (fMP4 / DASH / MSE) fallback when `moov/stbl` carries 0 samples.
    if (candidate === null && fragmentedHeader !== null) {
      const hdr: FragmentedTrackHeader = fragmentedHeader;
      const rawFrag = await scanFragmentedMoofSamples({
        url,
        fileSize: loaded.fileSize,
        fullBuffer: loaded.fullBuffer,
        initialBytes: loaded.initialBytes,
        videoTrackId: hdr.trackId,
        trex: trexByTrackId.get(hdr.trackId),
        ...(signal === undefined ? {} : { signal }),
      });
      if (rawFrag.length > 0) {
        let minRawPts: bigint | null = null;
        for (const s of rawFrag) {
          if (minRawPts === null || s.rawPts < minRawPts) minRawPts = s.rawPts;
        }
        const safeTimescale = BigInt(Math.max(1, hdr.timescale));
        const basePtsTicks = hdr.elstMediaTime !== null ? hdr.elstMediaTime : (minRawPts ?? 0n);

        const samples: WebCodecsVideoSample[] = [];
        let currentKeyIdx = 0;
        let hasBFrames = false;
        let prevPtsTicks: bigint | null = null;
        for (let i = 0; i < rawFrag.length; i++) {
          const s = rawFrag[i]!;
          if (s.isKey) currentKeyIdx = i;
          const dtsTicks = s.rawDts - basePtsTicks;
          const ptsTicks = s.rawPts - basePtsTicks;
          const dtsUs = ticksToUs(dtsTicks, safeTimescale);
          const ptsUs = ticksToUs(ptsTicks, safeTimescale);
          const durationUs = Math.max(1, ticksToUs(s.dur, safeTimescale));
          if (prevPtsTicks !== null && ptsTicks < prevPtsTicks) hasBFrames = true;
          prevPtsTicks = ptsTicks;
          samples.push({
            decodeIndex: i,
            offset: s.offset,
            size: s.size,
            dtsTicks,
            ptsTicks,
            durationTicks: s.dur,
            dtsUs,
            ptsUs,
            durationUs,
            isKey: s.isKey,
            keyIndex: currentKeyIdx,
            stsdIndex: 0,
          });
        }
        let presentOrder = samples.map((_, idx) => idx);
        if (hasBFrames) {
          presentOrder.sort((a, b) => {
            const pa = samples[a]!.ptsTicks;
            const pb = samples[b]!.ptsTicks;
            return pa < pb ? -1 : pa > pb ? 1 : a - b;
          });
        }
        const reorderDepth = hasBFrames ? computeReorderDepth(presentOrder) : 0;
        if (hdr.elstMediaTime !== null) {
          const presented = presentOrder.filter(idx => samples[idx]!.ptsTicks >= 0n);
          if (presented.length > 0) presentOrder = presented;
        }
        const firstPts = samples[presentOrder[0]!]!.ptsUs;
        const lastSample = samples[presentOrder[presentOrder.length - 1]!]!;
        const durationUs = Math.max(1, (lastSample.ptsUs - firstPts) + lastSample.durationUs);
        const baseConfig: VideoDecoderConfig = {
          codec: hdr.codec,
          ...(hdr.description !== null ? { description: hdr.description } : {}),
          ...(hdr.codedWidth > 0 ? { codedWidth: hdr.codedWidth } : {}),
          ...(hdr.codedHeight > 0 ? { codedHeight: hdr.codedHeight } : {}),
          ...(hdr.colorSpace !== null ? { colorSpace: hdr.colorSpace } : {}),
          optimizeForLatency: !hasBFrames,
        };
        candidate = { timescale: safeTimescale, config: baseConfig, stsdConfigs: [baseConfig], samples, presentOrder, hasBFrames, reorderDepth, durationUs };
      }
    }

    if (candidate === null) return null;

    const chosen: ParsedCandidate = candidate;
    const isPlanarHighBitDepthCodec = (codec: string): boolean => {
      if (codec.startsWith("vp09.") || codec.startsWith("av01.")) {
        const parts = codec.split(".");
        return Number(parts[3]) >= 10;
      }
      return false;
    };
    // 10/12-bit VP9 & AV1 must prefer Chromium's deterministic software decoder (`libvpx` / `dav1d`)
    // so `VideoFrame.format` exposes exact planar `I420P10`/`I420P12` integer samples rather than
    // opaque OS hardware surfaces (`format === null`) that destructively SDR-tonemap PQ/HLG.
    const preferSoftware = deps.preferSoftware?.() === true || isPlanarHighBitDepthCodec(chosen.config.codec);
    const accelOrder: readonly HardwareAcceleration[] = preferSoftware
      ? ["prefer-software", "no-preference", "prefer-hardware"]
      : ["prefer-hardware", "prefer-software", "no-preference"];
    let selectedAccel: HardwareAcceleration | null = null;
    for (const accel of accelOrder) {
      try {
        const check = await VideoDecoder.isConfigSupported({ ...chosen.config, hardwareAcceleration: accel });
        if (check.supported) {
          selectedAccel = accel;
          break;
        }
      } catch {
        // Try next acceleration mode.
      }
    }
    if (selectedAccel === null) return null;

    return {
      url,
      fileSize: loaded.fileSize,
      fullBuffer: loaded.fullBuffer,
      timescale: chosen.timescale,
      config: { ...chosen.config, hardwareAcceleration: selectedAccel },
      stsdConfigs: chosen.stsdConfigs.map(cfg => ({ ...cfg, hardwareAcceleration: selectedAccel })),
      hardwareAcceleration: selectedAccel,
      hasDecodedFrame: false,
      samples: chosen.samples,
      presentOrder: chosen.presentOrder,
      hasBFrames: chosen.hasBFrames,
      reorderDepth: chosen.reorderDepth,
      durationUs: chosen.durationUs,
    };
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

  function pruneStreamL1Before(stream: DecoderStream, cutoffPtsUs: number): void {
    if (!Number.isFinite(cutoffPtsUs)) return;
    for (const [ptsUs, entry] of [...stream.l1Frames.entries()]) {
      if (ptsUs < cutoffPtsUs) {
        stream.l1Frames.delete(ptsUs);
        closeL1Entry(entry);
        noteStreamEvictedPts(stream, ptsUs);
      }
    }
  }

  function pruneStreamL1Outside(stream: DecoderStream, minPtsUs: number, maxPtsUs: number): void {
    for (const [ptsUs, entry] of [...stream.l1Frames.entries()]) {
      if (ptsUs < minPtsUs || ptsUs > maxPtsUs) {
        stream.l1Frames.delete(ptsUs);
        closeL1Entry(entry);
        noteStreamEvictedPts(stream, ptsUs);
      }
    }
  }

  function totalGlobalL1Count(): number {
    let total = 0;
    for (const s of streams.values()) total += s.l1Frames.size;
    return total;
  }

  function hasUrlL1Frames(url: string): boolean {
    const urlStreams = streamsByUrl.get(url);
    if (!urlStreams) return false;
    for (const s of urlStreams) {
      if (s.l1Frames.size > 0) return true;
    }
    return false;
  }

  function evictGlobalL1Overflow(protectedStream: DecoderStream, protectedPtsUs: number): void {
    let total = totalGlobalL1Count();
    while (total > MAX_GLOBAL_L1_FRAMES) {
      let victimStream: DecoderStream | null = null;
      let victimKey: number | undefined;
      let victimSeq = Infinity;
      // 1. Reclaim frames from streams without an active/configured decoder, or past sequential
      //    frames from other idle streams (never yanking lookahead from an active decode).
      for (const s of streams.values()) {
        if (s === protectedStream || s.activeOps > 0 || s.waiters.size > 0 || s.l1Frames.size === 0) continue;
        const isLiveConfigured = s.decoder !== null && (s.lifecycle === "configured" || s.lifecycle === "flushing");
        const protectedFloor = isLiveConfigured && Number.isFinite(s.minKeepPtsUs) ? s.minKeepPtsUs : Infinity;
        for (const [ptsUs, entry] of s.l1Frames.entries()) {
          if (ptsUs >= protectedFloor) continue;
          if (entry.lastAccessSeq < victimSeq) {
            victimSeq = entry.lastAccessSeq;
            victimStream = s;
            victimKey = ptsUs;
          }
        }
      }
      // 2. If still over global cap (e.g. idle decoders left open by finished clips), reclaim
      //    from the least-recently-used idle stream first (least-recently-accessed frame within it,
      //    so repeated/freeze frames at the playhead are never evicted ahead of speculative lookahead).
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
          let oldestAccess = Infinity;
          for (const [ptsUs, entry] of lruStream.l1Frames.entries()) {
            if (entry.lastAccessSeq < oldestAccess) {
              oldestAccess = entry.lastAccessSeq;
              victimStream = lruStream;
              victimKey = ptsUs;
            }
          }
        }
      }
      // 3. Last resort: reclaim already-past frames from `protectedStream` itself.
      if (victimStream === null || victimKey === undefined) {
        const protectedFloor = Number.isFinite(protectedStream.minKeepPtsUs) ? protectedStream.minKeepPtsUs : Infinity;
        for (const [ptsUs, entry] of protectedStream.l1Frames.entries()) {
          if (ptsUs === protectedPtsUs || ptsUs >= protectedFloor) continue;
          if (entry.insertedSeq < victimSeq) {
            victimSeq = entry.insertedSeq;
            victimStream = protectedStream;
            victimKey = ptsUs;
          }
        }
      }
      if (victimStream === null || victimKey === undefined) break;
      const victim = victimStream.l1Frames.get(victimKey);
      victimStream.l1Frames.delete(victimKey);
      closeL1Entry(victim);
      // Only advance `minRetainedPtsUs` for monotone prefix evictions; evicting a future lookahead
      // frame from an idle stream must not poison `minRetainedPtsUs` for earlier retained frames.
      let hasEarlierRemaining = false;
      for (const remPts of victimStream.l1Frames.keys()) {
        if (remPts < victimKey) {
          hasEarlierRemaining = true;
          break;
        }
      }
      if (!hasEarlierRemaining) {
        noteStreamEvictedPts(victimStream, victimKey);
      }
      total -= 1;
    }
  }

  function putL1Frame(stream: DecoderStream, frame: VideoFrame, perStreamCap: number): void {
    const ptsUs = frame.timestamp;
    if (ptsUs < stream.minKeepPtsUs) {
      noteStreamEvictedPts(stream, ptsUs);
      try { frame.close(); } catch { /* ignore */ }
      return;
    }
    const existing = stream.l1Frames.get(ptsUs);
    if (existing) {
      if (existing.frame !== frame) closeL1Entry(existing);
      stream.l1Frames.delete(ptsUs);
    }
    const seq = ++l1AccessSeq;
    stream.l1Frames.set(ptsUs, { ptsUs, frame, insertedSeq: seq, lastAccessSeq: seq });
    stream.lastUsedSeq = seq;

    // Evict strictly past frames (`< stream.minKeepPtsUs`) first; if still over `perStreamCap`,
    // evict by oldest `insertedSeq` (never evicting high-PTS future frames that already passed
    // `maxEmittedPtsUs`, which would guarantee a decoder reset when the playhead reaches them).
    while (stream.l1Frames.size > perStreamCap) {
      let evictKey: number | undefined;
      let oldestPast = Infinity;
      const keepFloor = Number.isFinite(stream.minKeepPtsUs) ? stream.minKeepPtsUs : -Infinity;
      for (const [k, entry] of stream.l1Frames.entries()) {
        if (k === ptsUs || k >= keepFloor) continue;
        if (entry.insertedSeq < oldestPast) {
          oldestPast = entry.insertedSeq;
          evictKey = k;
        }
      }
      if (evictKey === undefined) {
        let oldestInserted = Infinity;
        for (const [k, entry] of stream.l1Frames.entries()) {
          if (k === ptsUs) continue;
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
      noteStreamEvictedPts(stream, evictKey);
    }
    evictGlobalL1Overflow(stream, ptsUs);
  }

  function findAndCloneInStreamL1(
    stream: DecoderStream,
    targetPtsUs: number,
    toleranceUs: number,
  ): VideoFrame | null {
    const exact = stream.l1Frames.get(targetPtsUs);
    if (exact) {
      try {
        const owned = exact.frame.clone();
        const seq = ++l1AccessSeq;
        exact.lastAccessSeq = seq;
        stream.lastUsedSeq = seq;
        return owned;
      } catch {
        stream.l1Frames.delete(targetPtsUs);
        closeL1Entry(exact);
      }
    }
    let best: DecodedL1Entry | null = null;
    let bestDiff = toleranceUs + 1;
    for (const entry of stream.l1Frames.values()) {
      const diff = Math.abs(entry.ptsUs - targetPtsUs);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = entry;
      }
    }
    if (!best) return null;
    try {
      const owned = best.frame.clone();
      const seq = ++l1AccessSeq;
      best.lastAccessSeq = seq;
      stream.lastUsedSeq = seq;
      return owned;
    } catch {
      stream.l1Frames.delete(best.ptsUs);
      closeL1Entry(best);
      return null;
    }
  }

  function findAndCloneInUrlL1(
    url: string,
    preferredStream: DecoderStream | undefined,
    targetPtsUs: number,
    toleranceUs: number,
  ): { readonly frame: VideoFrame; readonly donor: DecoderStream } | null {
    if (preferredStream) {
      const hit = findAndCloneInStreamL1(preferredStream, targetPtsUs, toleranceUs);
      if (hit) return { frame: hit, donor: preferredStream };
    }
    const urlStreams = streamsByUrl.get(url);
    if (!urlStreams) return null;
    for (const s of urlStreams) {
      if (s === preferredStream || s.l1Frames.size === 0) continue;
      const hit = findAndCloneInStreamL1(s, targetPtsUs, toleranceUs);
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
    // Keep L1 VideoFrame staging tightly bounded inside hardware DPB limits;
    // multi-frame temporal / scrub retention lives in WebGPU L2 GPUTextures.
    return Math.min(20, Math.max(maxWindowFor(track) + 2, 16));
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
      }
      const perStreamCap = l1CapForTrack(track);
      stream.decoderGen += 1;
      const dec = new VideoDecoder({
        output(frame) {
          if (stream.decoder !== dec) {
            try { frame.close(); } catch { /* ignore */ }
            return;
          }
          track.hasDecodedFrame = true;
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

          // Synchronously clone caller-owned frames BEFORE L1 storage or eviction can close `frame`.
          for (const waiter of [...stream.waiters]) {
            if (Math.abs(frame.timestamp - waiter.targetPtsUs) <= waiter.toleranceUs) {
              stream.waiters.delete(waiter);
              try {
                const owned = frame.clone();
                waiter.resolve(owned);
              } catch (cloneErr) {
                waiter.reject(cloneErr);
              }
            }
          }

          putL1Frame(stream, frame, perStreamCap);
          recordInFlight(stream);
          notifyProgress(stream);
        },
        error(err) {
          if (stream.decoder !== dec) return;
          stream.decoderError = err;
          stream.lifecycle = "closed";
          for (const waiter of stream.waiters) waiter.reject(err);
          stream.waiters.clear();
          notifyProgress(stream);
        },
      });
      dec.ondequeue = () => {
        if (stream.decoder !== dec) return;
        notifyProgress(stream);
      };
      try {
        dec.configure(configForStsd(track, stsdIndex));
      } catch (err) {
        try { dec.close(); } catch { /* ignore */ }
        throw err;
      }
      stream.decoder = dec;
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
    if (startIndex > endIndex) return [];
    if (track.fullBuffer !== null) {
      const out: Uint8Array[] = [];
      for (let i = startIndex; i <= endIndex; i++) {
        const s = track.samples[i]!;
        out.push(track.fullBuffer.subarray(s.offset, s.offset + s.size));
      }
      return out;
    }
    const first = track.samples[startIndex]!;
    const last = track.samples[endIndex]!;
    const reqStart = first.offset;
    const reqEnd = last.offset + last.size;
    let covering: ByteRangeChunk | undefined;
    for (const chunk of stream.trackCache.rangeCache) {
      if (chunk.start <= reqStart && chunk.end >= reqEnd) {
        covering = chunk;
        break;
      }
    }
    if (!covering) return null;
    const out: Uint8Array[] = [];
    for (let i = startIndex; i <= endIndex; i++) {
      const s = track.samples[i]!;
      if (s.offset < covering.start || s.offset + s.size > covering.end) return null;
      const rel = s.offset - covering.start;
      out.push(covering.bytes.subarray(rel, rel + s.size));
    }
    return out;
  }

  function warmRangeCacheAsync(stream: DecoderStream, track: WebCodecsParsedTrack, sampleIndex: number): void {
    const tc = stream.trackCache;
    if (track.fullBuffer !== null || tc.prefetchingRange || sampleIndex >= track.samples.length) return;
    const s = track.samples[sampleIndex]!;
    for (const chunk of tc.rangeCache) {
      if (chunk.start <= s.offset && chunk.end >= s.offset + s.size) return;
    }
    tc.prefetchingRange = true;
    const fetchEnd = Math.min(track.fileSize - 1, s.offset + GOP_READ_BYTES - 1);
    void fetchRange(track.url, s.offset, fetchEnd).then((fetched) => {
      const chunkStart = fetched.isFull ? 0 : s.offset;
      const covering: ByteRangeChunk = {
        start: chunkStart,
        end: chunkStart + fetched.bytes.byteLength,
        bytes: fetched.bytes,
      };
      tc.rangeCache.push(covering);
      tc.rangeCacheBytes += covering.bytes.byteLength;
      while (tc.rangeCacheBytes > MAX_RANGE_CACHE_BYTES && tc.rangeCache.length > 1) {
        const dropped = tc.rangeCache.shift();
        if (dropped) tc.rangeCacheBytes -= dropped.bytes.byteLength;
      }
    }).catch(() => undefined).finally(() => {
      tc.prefetchingRange = false;
    });
  }

  async function readSampleBytes(
    stream: DecoderStream,
    track: WebCodecsParsedTrack,
    startIndex: number,
    endIndex: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array[]> {
    const sync = tryReadSampleBytesSync(stream, track, startIndex, endIndex);
    if (sync !== null) return sync;

    const first = track.samples[startIndex]!;
    const last = track.samples[endIndex]!;
    const reqStart = first.offset;
    const reqEnd = last.offset + last.size;
    const tc = stream.trackCache;
    const fetchEnd = Math.min(track.fileSize - 1, Math.max(reqEnd - 1, reqStart + GOP_READ_BYTES - 1));
    const fetched = await fetchRange(track.url, reqStart, fetchEnd, signal);
    const chunkStart = fetched.isFull ? 0 : reqStart;
    const covering: ByteRangeChunk = {
      start: chunkStart,
      end: chunkStart + fetched.bytes.byteLength,
      bytes: fetched.bytes,
    };
    tc.rangeCache.push(covering);
    tc.rangeCacheBytes += covering.bytes.byteLength;
    while (tc.rangeCacheBytes > MAX_RANGE_CACHE_BYTES && tc.rangeCache.length > 1) {
      const dropped = tc.rangeCache.shift();
      if (dropped) tc.rangeCacheBytes -= dropped.bytes.byteLength;
    }

    const out: Uint8Array[] = [];
    for (let i = startIndex; i <= endIndex; i++) {
      const s = track.samples[i]!;
      if (s.offset >= covering.start && s.offset + s.size <= covering.end) {
        const rel = s.offset - covering.start;
        out.push(covering.bytes.subarray(rel, rel + s.size));
      } else {
        const single = await fetchRange(track.url, s.offset, s.offset + s.size - 1, signal);
        out.push(single.bytes);
      }
    }
    return out;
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
    for (const pts of stream.l1Frames.keys()) {
      if (pts >= keepCutoff && pts <= upperPts) keptAtOrBefore++;
    }
    // Always reserve at least 1 slot for the target frame itself (even before it emits into L1).
    const reservedAtOrBefore = Math.max(1, keptAtOrBefore);
    const liveDecoders = Math.max(1, activeDecoders.size + pendingDecoderSlots.size);
    const effectiveCap = Math.min(l1CapForTrack(track), Math.floor(MAX_GLOBAL_L1_FRAMES / liveDecoders));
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
        const s = track.samples[i]!;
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

  function normalizeTargetTime(targetTime: Rational | number): Rational {
    return typeof targetTime === "number" ? decimalToRational(targetTime) : targetTime;
  }

  function findPresentIndexForTime(
    track: WebCodecsParsedTrack,
    targetTime: Rational | number,
    side: "before" | "after",
    reconstruction: "sided" | "nearest",
  ): number {
    const order = track.presentOrder;
    const target = normalizeTargetTime(targetTime);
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
    targetTime: Rational | number,
  ): { readonly primaryIndex: number; readonly secondaryIndex?: number; readonly alpha: number; readonly spanUs: number } {
    const order = track.presentOrder;
    const target = normalizeTargetTime(targetTime);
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
      && (targetDecodeIndex <= stream.lastFedDecodeIndex + 96 || target.keyIndex <= stream.lastFedDecodeIndex + 1);
    // WebCodecs VideoDecoder emits frames in strictly monotonic PTS order echoing EncodedVideoChunk.timestamp.
    // Once maxEmittedPtsUs is passed (and L1 missed), any target.ptsUs <= maxEmittedPtsUs or < minRetainedPtsUs
    // can never emerge from the current pipeline without resetting.
    const stillInReorderPipeline = targetDecodeIndex <= stream.lastFedDecodeIndex
      && target.ptsUs >= stream.minRetainedPtsUs
      && target.ptsUs > stream.maxEmittedPtsUs;
    return inCurrentGopOrAhead || stillInReorderPipeline;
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

    // In sequential mode, release strictly older L1 surfaces on this stream immediately so DPB stays lean.
    if (mode === "sequential") {
      stream.minKeepPtsUs = keepCutoff;
      pruneStreamL1Before(stream, keepCutoff);
    } else {
      stream.minKeepPtsUs = -Infinity;
    }

    const cachedOwned = findAndCloneInStreamL1(stream, target.ptsUs, toleranceUs);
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
      }
      const canSafeReset = stream.decoder !== null
        && stream.lifecycle === "configured"
        && stream.flushPromise === null
        && stream.decoderError === null
        && stream.decoder.state === "configured";
      if (canSafeReset && stream.lastFedDecodeIndex >= 0) {
        try {
          stream.decoderGen += 1;
          stream.decoder!.reset();
          stream.decoder!.configure(configForStsd(track, targetStsdIndex));
          stream.configuredStsdIndex = targetStsdIndex;
          stream.lifecycle = "configured";
          noteTrackAccel(track);
        } catch {
          closeStreamDecoder(stream);
        }
      } else if (stream.decoder !== null && (stream.lastFedDecodeIndex >= 0 || stream.lifecycle !== "configured" || stream.flushPromise !== null || stream.decoderError !== null || stream.configuredStsdIndex !== targetStsdIndex)) {
        // Never call reset()/configure() on a flushing or errored decoder: close cleanly and re-instantiate.
        closeStreamDecoder(stream);
      }
      if (mode === "sequential") {
        // Drop stale frames outside the new seek/wrap/warm-pass window on this stream immediately
        // so hardware DPB surfaces are freed and lookahead starts unpoisoned.
        pruneStreamL1Outside(stream, keepCutoff, target.ptsUs + toleranceUs);
      }
      await ensureDecoderAsync(stream, track, targetStsdIndex, signal);
      noteTrackAccel(track);
      let startKey = target.keyIndex;
      while (startKey < targetDecodeIndex && track.samples[startKey]!.stsdIndex !== targetStsdIndex) {
        startKey += 1;
      }
      stream.streamStartIndex = startKey;
      stream.lastFedDecodeIndex = startKey - 1;
      stream.needsKey = false;
      stream.minRetainedPtsUs = -Infinity;
      stream.maxEmittedPtsUs = -Infinity;
      stream.minKeepPtsUs = mode === "sequential" ? keepCutoff : -Infinity;
    } else {
      noteTrackAccel(track);
    }

    const activeDec = stream.lifecycle === "flushing"
      ? stream.decoder!
      : await ensureDecoderAsync(stream, track, targetStsdIndex, signal);
    signal?.throwIfAborted();
    if (stream.decoderError) throw stream.decoderError;
    const activeGen = stream.decoderGen;

    // Re-check L1 after awaiting decoder slot (another concurrent decode or late output may have populated it).
    const lateHit = findAndCloneInStreamL1(stream, target.ptsUs, toleranceUs);
    if (lateHit) {
      if (mode === "sequential") {
        feedSyncTopUp(stream, track, targetDecodeIndex, target.ptsUs, toleranceUs, keepCutoff);
      }
      return lateHit;
    }
    if (!activeDec || activeDec.state !== "configured") {
      const err = new Error(`WebCodecs decoder closed before decoding pts ${target.ptsUs}us.`);
      err.name = "WebCodecsDecoderMissError";
      throw err;
    }

    let waiter: FrameWaiter | undefined;
    let done = false;
    let cancelled = false;
    let flushed = stream.lifecycle === "flushing" || stream.flushPromise !== null;
    let pumping = false;
    let pumpRequested = false;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;

    const clearStallTimer = () => {
      if (stallTimer !== undefined) {
        clearTimeout(stallTimer);
        stallTimer = undefined;
      }
    };

    const framePromise = new Promise<VideoFrame>((resolve, reject) => {
      waiter = {
        targetPtsUs: target.ptsUs,
        toleranceUs,
        resolve(ownedFrame) {
          if (done || cancelled || signal?.aborted) {
            try { ownedFrame.close(); } catch { /* ignore */ }
            return;
          }
          done = true;
          clearStallTimer();
          resolve(ownedFrame);
        },
        reject(reason) {
          if (done) return;
          done = true;
          clearStallTimer();
          reject(reason);
        },
      };
      stream.waiters.add(waiter);
    });

    const onSignalAbort = () => {
      cancelled = true;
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
        const err = new Error(`WebCodecs decoder stalled waiting for pts ${target.ptsUs}us.`);
        err.name = "WebCodecsDecoderStallError";
        waiter.reject(err);
      }, stallMs);
    };

    const isStillMyDecoder = (): boolean =>
      stream.decoder === activeDec && stream.decoderGen === activeGen && activeDec.state === "configured";

    const feedRange = (startIdx: number, endIdx: number, chunks: readonly Uint8Array[]) => {
      if (!isStillMyDecoder() || stream.lifecycle !== "configured") return;
      for (let i = startIdx; i <= endIdx; i++) {
        const s = track.samples[i]!;
        const data = chunks[i - startIdx]!;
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
        const late = findAndCloneInStreamL1(stream, target.ptsUs, toleranceUs);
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
      attachFlushSettlement(startStreamFlush(stream, activeDec));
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
            const found = findAndCloneInStreamL1(stream, target.ptsUs, toleranceUs);
            if (found) {
              if (waiter && stream.waiters.has(waiter)) {
                stream.waiters.delete(waiter);
                waiter.resolve(found);
              } else {
                try { found.close(); } catch { /* ignore */ }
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
            for (const pts of stream.l1Frames.keys()) {
              if (pts >= target.ptsUs - toleranceUs) futureRingCount++;
              if (pts >= keepCutoff) retainedRingCount++;
            }
            const ringBudget = Math.min(20, Math.max(stream.windowSize, 16));
            while (stream.l1Frames.size + activeDec.decodeQueueSize >= ringBudget && retainedRingCount < stream.l1Frames.size) {
              let oldestPast: number | undefined;
              for (const pts of stream.l1Frames.keys()) {
                if (pts < keepCutoff && (oldestPast === undefined || pts < oldestPast)) {
                  oldestPast = pts;
                }
              }
              if (oldestPast === undefined) break;
              const victim = stream.l1Frames.get(oldestPast);
              stream.l1Frames.delete(oldestPast);
              closeL1Entry(victim);
              noteStreamEvictedPts(stream, oldestPast);
            }
            const starvingForTarget = futureRingCount === 0;
            const rawRoom = starvingForTarget
              ? stream.windowSize - activeDec.decodeQueueSize
              : stream.windowSize - (futureRingCount + activeDec.decodeQueueSize);
            const room = rawRoom <= 0 && activeDec.decodeQueueSize === 0 ? 1 : rawRoom;
            if (room <= 0) break;

            const nextStart = stream.lastFedDecodeIndex + 1;
            let maxFeedThisStep: number;
            if (stream.lastFedDecodeIndex < targetDecodeIndex) {
              maxFeedThisStep = Math.min(targetDecodeIndex - stream.lastFedDecodeIndex, room);
            } else {
              // Once `targetDecodeIndex` is already fed, bound lookahead to the L1 conservation
              // capacity; if the hardware decoder still has not emitted `target`, step 1 frame
              // at a time only when its input queue drains so we never burst-overflow `perStreamCap`.
              const safeAhead = Math.max(
                track.reorderDepth + 1,
                maxSafeLookaheadFor(stream, track, target.ptsUs, toleranceUs, keepCutoff),
              );
              if (ahead < safeAhead) {
                maxFeedThisStep = Math.min(room, safeAhead - ahead);
              } else if (activeDec.decodeQueueSize === 0) {
                maxFeedThisStep = Math.min(1, MAX_INTERNAL_PIPELINE_AHEAD - ahead);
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
      if (mode === "sequential") {
        pruneStreamL1Before(stream, keepCutoff);
        feedSyncTopUp(stream, track, targetDecodeIndex, target.ptsUs, toleranceUs, keepCutoff);
      }
      return ownedFrame;
    } catch (error) {
      if (waiter) stream.waiters.delete(waiter);
      clearStallTimer();
      // Always close a flushing or errored decoder on abort so the next seek never collides with an in-flight flush.
      if (!signal?.aborted || flushed || stream.lifecycle === "flushing" || stream.flushPromise !== null || stream.decoderError !== null) {
        closeStreamDecoder(stream);
      }
      throw error;
    } finally {
      done = true;
      clearStallTimer();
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
      decoder: null,
      decoderGen: 0,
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
    const runAttempt = async (): Promise<VideoFrame> => {
      stream.activeOps += 1;
      try {
        return await decodeDecodeIndex(stream, track, decodeIdx, mode, signal, retainBehindUs);
      } finally {
        stream.activeOps = Math.max(0, stream.activeOps - 1);
        if (stream.activeOps === 0) notifySlotWaiters();
      }
    };

    try {
      return await runAttempt();
    } catch (error) {
      if (signal?.aborted) throw error;
      const minWin = minWindowFor(track);
      if (
        track.hardwareAcceleration === "prefer-hardware"
        && !track.hasDecodedFrame
        && isUnsupportedDecoderConfigError(error)
      ) {
        // WebCodecs `isConfigSupported()` is heuristic on some platforms (e.g. Windows WARP or
        // unsupported hardware codec profiles) and `configure()` may reject `prefer-hardware`
        // before frame 0. Switch this track once to `prefer-software` and retry cleanly.
        const swConfig: VideoDecoderConfig = { ...track.config, hardwareAcceleration: "prefer-software" };
        let swSupported = false;
        try {
          swSupported = (await VideoDecoder.isConfigSupported(swConfig)).supported === true;
        } catch {
          swSupported = false;
        }
        if (swSupported) {
          track.config = swConfig;
          track.stsdConfigs = track.stsdConfigs.map(cfg => ({ ...cfg, hardwareAcceleration: "prefer-software" }));
          track.hardwareAcceleration = "prefer-software";
        }
      } else if (error instanceof Error && error.name === "WebCodecsDecoderStallError" && stream.windowSize > minWin) {
        // Clean single retry on a fresh decoder instance with AIMD window backoff on stalls, then fail honestly.
        stream.windowSize = Math.max(minWin, Math.floor(stream.windowSize / 2));
      }
      closeStreamDecoder(stream);
      return await runAttempt();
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
  ): Promise<WebCodecsAcquiredFrame | null> {
    if (!supported || !url) return null;
    const tc = getOrCreateTrack(url);
    if (tc.unsupported) return null;
    const track = await deps.waitForFrame(tc.trackPromise, signal);
    signal?.throwIfAborted();
    if (!track) return null;

    const decodeIdx = Math.max(0, Math.min(track.samples.length - 1, getDecodeIndex(track)));
    const target = track.samples[decodeIdx]!;
    const toleranceUs = sampleToleranceUs(target.durationUs);

    // 1. Lock-free L1 read-only cache hit (checks own stream first, then sibling streams on same URL).
    const ownKey = streamKey ? `${streamKey}\u0000${url}` : url;
    let own = streams.get(ownKey);
    const fastHit = findAndCloneInUrlL1(url, own, target.ptsUs, toleranceUs);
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

    // 2. Single-flight coalescing per `(streamKey, decodeIdx)` so concurrent readers on the same
    //    stream coalesce without colliding across independent sequential clip streams.
    const flightKey = `${ownKey}\u0000${decodeIdx}`;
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
  }

  return {
    supported,
    get maxActiveDecoders() { return maxActiveDecoders; },
    async probe(url, signal) {
      if (!supported || !url) return false;
      const tc = getOrCreateTrack(url);
      if (tc.unsupported) return false;
      const track = await deps.waitForFrame(tc.trackPromise, signal);
      return track !== null;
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
    getTrackFrameDurationSec(url) {
      const r = this.getTrackFrameDurationRat(url);
      return r === null ? null : rationalToNumber(r);
    },
    prefetch(url) {
      if (!supported || !url) return;
      const tc = getOrCreateTrack(url);
      if (tc.unsupported) return;
      // Already warm in L1 or already has a configured sequential stream for this URL.
      if (hasUrlL1Frames(url)) return;
      const own = streams.get(url);
      if (own && own.lifecycle === "configured" && own.lastFedDecodeIndex >= 0) return;
      // Non-preemptive slot guard: only pre-decode frame 0 into L1 when a decoder slot
      // is strictly available so green-segment lookahead never evicts or stalls active live tracks.
      if (activeDecoders.size + pendingDecoderSlots.size >= maxActiveDecoders) return;
      void this.decodeAtIndex(url, 0, undefined, undefined, "sequential")
        .then((acquired) => { acquired?.release(); })
        .catch(() => undefined);
    },
    resolveSampleAtTime(url, targetTime, side, reconstruction) {
      if (!supported || !url) return null;
      const tc = tracks.get(url);
      const track = tc?.track;
      if (!track || track.presentOrder.length === 0) return null;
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
      const nextPtsUs = nextSample?.ptsUs;
      const frameDurationUs = nextPtsUs !== undefined && nextPtsUs > primaryPtsUs ? nextPtsUs - primaryPtsUs : undefined;
      const frameDurationRat = nextSample !== undefined && nextSample.ptsTicks > primarySample.ptsTicks
        ? rational(nextSample.ptsTicks - primarySample.ptsTicks, track.timescale)
        : undefined;
      return {
        primaryDecodeIndex,
        primaryPtsUs,
        primaryPtsRat,
        ...(frameDurationUs === undefined ? {} : { frameDurationUs }),
        ...(frameDurationRat === undefined ? {} : { frameDurationRat }),
      };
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
    async decodeAtTime(url, targetTime, side, reconstruction, signal, streamKey, mode = "scrub", retainBehindUs = 0) {
      if (reconstruction === "frame-blend" || reconstruction === "optical-flow") {
        if (!supported || !url) return null;
        const tc = getOrCreateTrack(url);
        if (tc.unsupported) return null;
        const track = await deps.waitForFrame(tc.trackPromise, signal);
        signal?.throwIfAborted();
        if (!track) return null;
        const pair = findPresentPairForTime(track, targetTime);
        const primaryDecodeIdx = track.presentOrder[pair.primaryIndex]!;
        if (pair.secondaryIndex === undefined || pair.alpha <= 1e-4) {
          return acquireFromDecodeIndex(url, () => primaryDecodeIdx, signal, streamKey, mode, retainBehindUs);
        }
        const secondaryDecodeIdx = track.presentOrder[pair.secondaryIndex]!;
        const pairRetain = Math.max(retainBehindUs, Math.ceil(pair.spanUs) + 150_000);
        const acqA = await acquireFromDecodeIndex(url, () => primaryDecodeIdx, signal, streamKey, mode, pairRetain);
        if (!acqA) return null;
        let acqB: WebCodecsAcquiredFrame | null;
        try {
          acqB = await acquireFromDecodeIndex(url, () => secondaryDecodeIdx, signal, streamKey, mode, pairRetain);
        } catch (err) {
          acqA.release();
          throw err;
        }
        if (!acqB) {
          acqA.release();
          return null;
        }
        let released = false;
        return {
          frame: acqA.frame,
          secondaryFrame: acqB.frame,
          blendAlpha: pair.alpha,
          release() {
            if (released) return;
            released = true;
            acqA.release();
            acqB.release();
          },
        };
      }
      return acquireFromDecodeIndex(
        url,
        (track) => {
          const presentIdx = findPresentIndexForTime(track, targetTime, side, reconstruction);
          return track.presentOrder[presentIdx]!;
        },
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
      };
    },
    resetStats() {
      statDecoderResets = 0;
      statPeakInFlight = 0;
      statUsedHw = false;
      statUsedSw = false;
    },
    resetDecoders() {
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
        closeStreamDecoder(stream);
        clearStreamL1(stream);
        streams.delete(key);
        const urlSet = streamsByUrl.get(stream.url);
        if (urlSet) {
          urlSet.delete(stream);
          if (urlSet.size === 0) streamsByUrl.delete(stream.url);
        }
      }
    },
    releaseUrl(url) {
      const base = splitTrackUrl(url).fetchUrl;
      const matches = (candidateUrl: string): boolean => candidateUrl === url || splitTrackUrl(candidateUrl).fetchUrl === base;
      for (const [candidateUrl, urlStreams] of [...streamsByUrl.entries()]) {
        if (!matches(candidateUrl)) continue;
        for (const stream of [...urlStreams]) {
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
      for (const stream of streams.values()) {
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
