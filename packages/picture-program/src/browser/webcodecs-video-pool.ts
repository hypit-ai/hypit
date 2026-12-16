import { GPU_CACHE_POOL_BUDGET_BYTES } from "./compositor/gpu-context.js";
import { isDetachedGpuVideoFrame, type DetachedGpuVideoFrame } from "./compositor/types.js";
import { isOpfsUrl, parseOpfsKey, readOpfsFileRange } from "./opfs-cache.js";

export type WebCodecsDecodedFrame = VideoFrame | DetachedGpuVideoFrame;

export type WebCodecsVideoSample = {
  readonly decodeIndex: number;
  readonly offset: number;
  readonly size: number;
  readonly dtsUs: number;
  readonly ptsUs: number;
  readonly durationUs: number;
  readonly isKey: boolean;
  readonly keyIndex: number;
};

export type WebCodecsParsedTrack = {
  readonly url: string;
  readonly fileSize: number;
  readonly fullBuffer: Uint8Array | null;
  config: VideoDecoderConfig;
  hardwareAcceleration: HardwareAcceleration;
  readonly samples: readonly WebCodecsVideoSample[];
  /** Sample indices sorted by presentation timestamp (`ptsUs`) ascending. */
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

type DecodedRingEntry = {
  readonly ptsUs: number;
  readonly frame: WebCodecsDecodedFrame;
};

type FrameWaiter = {
  readonly targetPtsUs: number;
  readonly toleranceUs: number;
  readonly resolve: (frame: WebCodecsDecodedFrame) => void;
  readonly reject: (reason: unknown) => void;
};

type TrackCache = {
  readonly url: string;
  trackPromise: Promise<WebCodecsParsedTrack | null>;
  track: WebCodecsParsedTrack | null;
  unsupported: boolean;
  readonly rangeCache: ByteRangeChunk[];
  rangeCacheBytes: number;
  prefetchingRange: boolean;
};

type SourceHandle = {
  readonly key: string;
  readonly url: string;
  readonly trackCache: TrackCache;
  decoder: VideoDecoder | null;
  streamStartIndex: number;
  lastFedDecodeIndex: number;
  needsKey: boolean;
  eofFlushed: boolean;
  eofFlushPromise: Promise<void> | null;
  decoderError: unknown;
  serial: Promise<void>;
  /** Closed-loop AIMD in-flight surface window (unconsumed ring frames + decodeQueueSize). */
  windowSize: number;
  /** Frames strictly older than this PTS are discarded immediately on output in sequential mode. */
  minKeepPtsUs: number;
  /** Optional historical PTS retention window (us) for multi-frame temporal effects (echo / frame-blend). */
  retainBehindUs: number;
  /** Optional Stage 2 planned decoded-frame ring floor for multi-frame temporal windows. */
  ringCapOverride: number;
  /** Earliest PTS that may still be emitted or present in the ring without a decoder reset. */
  minRetainedPtsUs: number;
  /** Highest presentation timestamp already emitted by the current decoder instance. */
  maxEmittedPtsUs: number;
  /** Last presentation timestamp requested from this source handle, used for access-direction tracking. */
  lastRequestedPtsUs: number;
  /** Forward playhead high-water PTS so multi-tap echo reads (`[f-K..f]`) keep the full active window protected. */
  highWaterPtsUs: number;
  /** True while this source handle is stepping backward through presentation timestamps (reverse playback). */
  reverseAccess: boolean;
  /** True while this source handle is servicing interactive scrub requests. */
  scrubMode: boolean;
  /** Total VRAM bytes currently held by detached `GPUTexture` frames in `ring` for this handle. */
  ringDetachedBytes: number;
  /** EWMA of inter-output decode duration (ms) for adaptive stall detection. */
  ewmaDecodeMs: number;
  lastOutputAt: number;
  readonly ring: Map<number, DecodedRingEntry>;
  readonly waiters: Set<FrameWaiter>;
  readonly progressListeners: Set<() => void>;
  /** Monotonic access sequence for LRU ordering when reclaiming detached VRAM across sources. */
  lastAccessSeq: number;
  inFlightOps: number;
};

export type WebCodecsVideoPoolDeps = {
  readonly waitForFrame: <T>(promise: Promise<T>, signal?: AbortSignal) => Promise<T>;
  readonly presentExternalFrame?: (source: CanvasImageSource | DetachedGpuVideoFrame, density: number) => boolean;
  /**
   * Detaches a decoded `VideoFrame` into an independent ref-counted WebGPU texture owned by
   * the compositor so the hardware decoder's DPB surface can be closed immediately while the
   * frame remains cached in `ring` for multi-frame consumers (reverse playback, echo, frame-blend).
   */
  readonly detachFrame?: (frame: VideoFrame) => DetachedGpuVideoFrame | null;
  readonly maxActiveDecoders?: number;
};

export type WebCodecsAcquiredFrame = {
  readonly frame: WebCodecsDecodedFrame;
  /** Optional bracketing next decoded frame for `frame-blend` reconstruction. */
  readonly secondaryFrame?: WebCodecsDecodedFrame;
  /** Exact linear interpolation weight in `(0, 1)` from `frame` toward `secondaryFrame`. */
  readonly blendAlpha?: number;
  readonly release: () => void;
};

export type WebCodecsVideoPool = {
  readonly supported: boolean;
  probe(url: string, signal?: AbortSignal): Promise<boolean>;
  prefetch(url: string): void;
  decodeAtTime(
    url: string,
    targetSeconds: number,
    side: "before" | "after",
    reconstruction: "sided" | "nearest" | "frame-blend",
    signal?: AbortSignal,
    streamKey?: string,
    mode?: WebCodecsDecodeMode,
    retainBehindUs?: number,
    requiredRingFrames?: number,
  ): Promise<WebCodecsAcquiredFrame | null>;
  decodeAtIndex(
    url: string,
    presentIndex: number,
    signal?: AbortSignal,
    streamKey?: string,
    mode?: WebCodecsDecodeMode,
    retainBehindUs?: number,
    requiredRingFrames?: number,
  ): Promise<WebCodecsAcquiredFrame | null>;
  presentAtIndex(
    url: string,
    presentIndex: number,
    density: number,
    signal?: AbortSignal,
  ): Promise<boolean>;
  getStats(): WebCodecsVideoPoolStats;
  resetStats(): void;
  /** Close all active VideoDecoders and ring frames (e.g. on GPU device loss / GPU process restart) while preserving parsed tracks. */
  resetDecoders(): void;
  releaseStream(streamKey: string): void;
  releaseUrl(url: string): void;
  clear(): void;
};

/**
 * Unified browser ISO BMFF (classic MP4/MOV + fragmented fMP4) Range-streaming demuxer
 * and closed-loop surface-budget WebCodecs VideoDecoder pool.
 * Shared identically by Export (Headless Chromium), Segment Cache, and Interactive Preview (Studio).
 */
export function createWebCodecsVideoPool(deps: WebCodecsVideoPoolDeps): WebCodecsVideoPool {
  const maxActiveDecoders = Math.max(1, Math.min(12, Math.floor(deps.maxActiveDecoders ?? 6)));
  const MAX_RANGE_CACHE_BYTES = 8 * 1024 * 1024;
  /** Pool-wide VRAM byte budget for detached GPU texture frames (shared with compositor caches). */
  const MAX_DETACHED_RING_BYTES = GPU_CACHE_POOL_BUDGET_BYTES;
  const INITIAL_PROBE_BYTES = 65536;
  const GOP_READ_BYTES = 1024 * 1024;
  const MAX_INTERNAL_PIPELINE_AHEAD = 48;

  const supported = typeof VideoDecoder === "function" && typeof EncodedVideoChunk === "function";
  const tracks = new Map<string, TrackCache>();
  const sources = new Map<string, SourceHandle>();
  const activeDecoders = new Set<SourceHandle>();
  const pendingDecoderSlots = new Set<SourceHandle>();
  const decoderSlotWaiters = new Set<() => void>();
  let totalDetachedRingBytes = 0;
  let accessSeq = 0;

  let statDecoderResets = 0;
  let statPeakInFlight = 0;
  let statUsedHw = false;
  let statUsedSw = false;

  const hex2 = (v: number): string => (v & 0xff).toString(16).padStart(2, "0");

  function cloneOrRetainFrame(frame: WebCodecsDecodedFrame): WebCodecsDecodedFrame {
    return isDetachedGpuVideoFrame(frame) ? frame.retain() : frame.clone();
  }

  function minWindowFor(track: WebCodecsParsedTrack): number {
    return Math.max(2, track.reorderDepth + 2);
  }

  function maxWindowFor(track: WebCodecsParsedTrack): number {
    // Bounded safely inside D3D11 / MediaFoundation hardware DPB pools while leaving headroom for B-frames.
    return Math.max(minWindowFor(track) + 4, Math.min(16, track.reorderDepth + 12));
  }

  function estimatedDetachedFrameBytes(track: WebCodecsParsedTrack): number {
    const w = Math.max(1, track.config.codedWidth ?? 1920);
    const h = Math.max(1, track.config.codedHeight ?? 1080);
    const transfer: string | null | undefined = track.config.colorSpace?.transfer;
    const codec = track.config.codec ?? "";
    const highPrecision = transfer === "pq"
      || transfer === "hlg"
      || /\.(?:10|12)\b/u.test(codec)
      || /^hvc1\.2\./u.test(codec)
      || /^hev1\.2\./u.test(codec);
    return w * h * (highPrecision ? 8 : 4);
  }

  function detachedWindowFramesFor(track: WebCodecsParsedTrack): number {
    return Math.max(1, Math.floor(MAX_DETACHED_RING_BYTES / estimatedDetachedFrameBytes(track)));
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

  function readInt64(view: DataView, offset: number): number {
    return view.getInt32(offset) * 4294967296 + view.getUint32(offset + 4);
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

  async function fetchRange(
    url: string,
    start: number,
    endInclusive: number,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; totalSize: number; isFull: boolean }> {
    if (isOpfsUrl(url)) {
      signal?.throwIfAborted();
      const key = parseOpfsKey(url);
      const hit = await readOpfsFileRange(key, start, endInclusive + 1);
      if (hit === null) {
        throw new Error(`OPFS cached media not found for ${url}.`);
      }
      signal?.throwIfAborted();
      return {
        bytes: hit.bytes,
        totalSize: hit.totalSize,
        isFull: start === 0 && hit.bytes.byteLength === hit.totalSize,
      };
    }
    const res = await fetch(url, {
      headers: { Range: `bytes=${start}-${endInclusive}` },
      ...(signal === undefined ? {} : { signal }),
    });
    if (res.status === 200) {
      const bytes = new Uint8Array(await res.arrayBuffer());
      return { bytes, totalSize: bytes.byteLength, isFull: true };
    }
    if (res.status !== 206) {
      throw new Error(`Range fetch failed (${res.status}) for ${url}.`);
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
    readonly rawDts: number;
    readonly rawPts: number;
    readonly dur: number;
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
    let dtsCursor = 0;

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
        let tfdtTime = 0;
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
              tfdtTime = readUint64(view, ta + 4);
              hasTfdt = true;
            } else {
              tfdtTime = view.getUint32(ta + 4);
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
            if (size > 0 && sampleOffset >= 0 && sampleOffset + size <= input.fileSize) {
              rawSamples.push({
                offset: sampleOffset,
                size,
                rawDts: dtsCursor,
                rawPts: dtsCursor + cto,
                dur: dur > 0 ? dur : 3000,
                isKey,
              });
            }
            dtsCursor += dur > 0 ? dur : 3000;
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
    let movieTimescale = 1000;
    const trexByTrackId = new Map<number, TrexDefaults>();
    iterBoxes(view, 0, bytes.byteLength, (type, a, b) => {
      if (type === "mvhd" && a + 16 <= b) {
        const ver = view.getUint8(a);
        movieTimescale = ver === 1 ? (a + 24 <= b ? view.getUint32(a + 20) : 1000) : view.getUint32(a + 12);
      } else if (type === "mvex") {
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
      readonly config: VideoDecoderConfig;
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
      readonly elstMediaTime: number | null;
      readonly elstEmptyShiftMovieTicks: number;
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

    let candidate: ParsedCandidate | null = null;
    let fragmentedHeader: FragmentedTrackHeader | null = null;

    const parseTrak = (tStart: number, tEnd: number): void => {
      let trackId = 0;
      let timescale = 90_000;
      let isVideo = false;
      let codec: string | null = null;
      let description: Uint8Array | null = null;
      let codedWidth = 0;
      let codedHeight = 0;
      let colorSpace: VideoColorSpaceInit | null = null;
      let elstMediaTime: number | null = null;
      let elstEmptyShiftMovieTicks = 0;

      const stts: { count: number; delta: number }[] = [];
      const ctts: { count: number; offset: number }[] = [];
      let cttsVersion = 0;
      const stsz: number[] = [];
      const stsc: { firstChunk: number; samplesPerChunk: number }[] = [];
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
                if (codec !== null) return;
                if (eType === "avc1" || eType === "avc3") {
                  if (ea + 28 <= eb) {
                    codedWidth = view.getUint16(ea + 24);
                    codedHeight = view.getUint16(ea + 26);
                  }
                  if (ea + 78 < eb) {
                    iterBoxes(view, ea + 78, eb, (cType, ca, cb) => {
                      if (cType === "avcC" && ca + 4 <= cb) {
                        const desc = bytes.slice(ca, cb);
                        description = desc;
                        codec = `avc1.${hex2(desc[1] ?? 0)}${hex2(desc[2] ?? 0)}${hex2(desc[3] ?? 0)}`;
                      } else if (cType === "colr" && colorSpace === null) {
                        colorSpace = parseColrBox(ca, cb);
                      }
                    });
                  }
                } else if (eType === "hvc1" || eType === "hev1") {
                  if (ea + 28 <= eb) {
                    codedWidth = view.getUint16(ea + 24);
                    codedHeight = view.getUint16(ea + 26);
                  }
                  if (ea + 78 < eb) {
                    iterBoxes(view, ea + 78, eb, (cType, ca, cb) => {
                      if (cType === "hvcC" && ca + 13 <= cb) {
                        const desc = bytes.slice(ca, cb);
                        description = desc;
                        codec = parseHevcCodecString(eType, desc);
                      } else if (cType === "colr" && colorSpace === null) {
                        colorSpace = parseColrBox(ca, cb);
                      }
                    });
                  }
                } else if (eType === "vp09") {
                  if (ea + 28 <= eb) {
                    codedWidth = view.getUint16(ea + 24);
                    codedHeight = view.getUint16(ea + 26);
                  }
                  if (ea + 78 < eb) {
                    iterBoxes(view, ea + 78, eb, (cType, ca, cb) => {
                      if (cType === "vpcC" && ca + 8 <= cb) {
                        const desc = bytes.slice(ca, cb);
                        codec = parseVp9CodecString(desc);
                      } else if (cType === "colr" && colorSpace === null) {
                        colorSpace = parseColrBox(ca, cb);
                      }
                    });
                  }
                } else if (eType === "av01") {
                  if (ea + 28 <= eb) {
                    codedWidth = view.getUint16(ea + 24);
                    codedHeight = view.getUint16(ea + 26);
                  }
                  if (ea + 78 < eb) {
                    iterBoxes(view, ea + 78, eb, (cType, ca, cb) => {
                      if (cType === "av1C" && ca + 4 <= cb) {
                        const desc = bytes.slice(ca, cb);
                        codec = parseAv1CodecString(desc);
                      } else if (cType === "colr" && colorSpace === null) {
                        colorSpace = parseColrBox(ca, cb);
                      }
                    });
                  }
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
            const segDur = ver === 1 ? (pos + 20 <= b ? readUint64(view, pos) : 0) : (pos + 12 <= b ? view.getUint32(pos) : 0);
            const mediaTime = ver === 1 ? (pos + 20 <= b ? readInt64(view, pos + 8) : -1) : (pos + 12 <= b ? view.getInt32(pos + 4) : -1);
            pos += ver === 1 ? 20 : 12;
            if (mediaTime < 0) {
              if (elstMediaTime === null) elstEmptyShiftMovieTicks += segDur;
            } else if (elstMediaTime === null) {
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
      if (!isVideo || !codec) return;

      if (sampleCount <= 0 || chunkOffsets.length === 0) {
        if (fragmentedHeader === null && trackId > 0) {
          fragmentedHeader = {
            trackId,
            timescale,
            codec,
            description,
            codedWidth,
            codedHeight,
            colorSpace,
            elstMediaTime,
            elstEmptyShiftMovieTicks,
          };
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

      const rawPts: number[] = new Array(sampleCount);
      const rawDts: number[] = new Array(sampleCount);
      let dtsCursor = 0;
      let minRawPts = Infinity;
      for (let i = 0; i < sampleCount; i++) {
        const dur = durations[i] ?? (durations[durations.length - 1] ?? 3000);
        const cto = compOffsets[i] ?? 0;
        rawDts[i] = dtsCursor;
        const pts = dtsCursor + cto;
        rawPts[i] = pts;
        if (pts < minRawPts) minRawPts = pts;
        dtsCursor += dur;
      }

      const safeTimescale = Math.max(1, timescale);
      const elstShiftTicks = elstMediaTime !== null
        ? elstMediaTime - Math.round((elstEmptyShiftMovieTicks * safeTimescale) / Math.max(1, movieTimescale))
        : (Number.isFinite(minRawPts) ? minRawPts : 0);

      const samples: WebCodecsVideoSample[] = [];
      let sampleIdx = 0;
      let stscIdx = 0;
      let currentKeyIdx = 0;
      let hasBFrames = false;
      let prevPtsUs = -Infinity;

      for (let chunkIdx = 0; chunkIdx < chunkOffsets.length && sampleIdx < sampleCount; chunkIdx++) {
        const chunkNum = chunkIdx + 1;
        while (stscIdx + 1 < stsc.length && (stsc[stscIdx + 1]?.firstChunk ?? Infinity) <= chunkNum) stscIdx++;
        const perChunk = stsc[stscIdx]?.samplesPerChunk ?? 1;
        let offset = chunkOffsets[chunkIdx] ?? 0;
        for (let j = 0; j < perChunk && sampleIdx < sampleCount; j++) {
          const size = uniformSize > 0 ? uniformSize : (stsz[sampleIdx] ?? 0);
          const dur = durations[sampleIdx] ?? (durations[durations.length - 1] ?? 3000);
          const isKey = !hasStss || syncSamples.has(sampleIdx);
          if (isKey) currentKeyIdx = sampleIdx;
          const dtsUs = Math.round(((rawDts[sampleIdx]! - elstShiftTicks) * 1e6) / safeTimescale);
          const ptsUs = Math.round(((rawPts[sampleIdx]! - elstShiftTicks) * 1e6) / safeTimescale);
          const durationUs = Math.max(1, Math.round((dur * 1e6) / safeTimescale));
          if (ptsUs < prevPtsUs) hasBFrames = true;
          prevPtsUs = ptsUs;
          samples.push({
            decodeIndex: sampleIdx,
            offset,
            size,
            dtsUs,
            ptsUs,
            durationUs,
            isKey,
            keyIndex: currentKeyIdx,
          });
          offset += size;
          sampleIdx++;
        }
      }

      if (samples.length === 0) return;
      const presentOrder = samples.map((_, idx) => idx);
      if (hasBFrames) {
        presentOrder.sort((a, b) => samples[a]!.ptsUs - samples[b]!.ptsUs || a - b);
      }
      const reorderDepth = hasBFrames ? computeReorderDepth(presentOrder) : 0;
      const firstPts = samples[presentOrder[0]!]!.ptsUs;
      const lastSample = samples[presentOrder[presentOrder.length - 1]!]!;
      const durationUs = Math.max(1, (lastSample.ptsUs - firstPts) + lastSample.durationUs);
      const baseConfig: VideoDecoderConfig = {
        codec,
        ...(description !== null ? { description } : {}),
        ...(codedWidth > 0 ? { codedWidth } : {}),
        ...(codedHeight > 0 ? { codedHeight } : {}),
        ...(colorSpace !== null ? { colorSpace } : {}),
        optimizeForLatency: !hasBFrames,
      };
      candidate = { config: baseConfig, samples, presentOrder, hasBFrames, reorderDepth, durationUs };
    };

    iterBoxes(view, 0, bytes.byteLength, (type, a, b) => {
      if (type === "trak" && candidate === null) parseTrak(a, b);
    });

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
        let minRawPts = Infinity;
        for (const s of rawFrag) {
          if (s.rawPts < minRawPts) minRawPts = s.rawPts;
        }
        const safeTimescale = Math.max(1, hdr.timescale);
        const elstShiftTicks = hdr.elstMediaTime !== null
          ? hdr.elstMediaTime - Math.round((hdr.elstEmptyShiftMovieTicks * safeTimescale) / Math.max(1, movieTimescale))
          : (Number.isFinite(minRawPts) ? minRawPts : 0);

        const samples: WebCodecsVideoSample[] = [];
        let currentKeyIdx = 0;
        let hasBFrames = false;
        let prevPtsUs = -Infinity;
        for (let i = 0; i < rawFrag.length; i++) {
          const s = rawFrag[i]!;
          if (s.isKey) currentKeyIdx = i;
          const dtsUs = Math.round(((s.rawDts - elstShiftTicks) * 1e6) / safeTimescale);
          const ptsUs = Math.round(((s.rawPts - elstShiftTicks) * 1e6) / safeTimescale);
          const durationUs = Math.max(1, Math.round((s.dur * 1e6) / safeTimescale));
          if (ptsUs < prevPtsUs) hasBFrames = true;
          prevPtsUs = ptsUs;
          samples.push({
            decodeIndex: i,
            offset: s.offset,
            size: s.size,
            dtsUs,
            ptsUs,
            durationUs,
            isKey: s.isKey,
            keyIndex: currentKeyIdx,
          });
        }
        const presentOrder = samples.map((_, idx) => idx);
        if (hasBFrames) {
          presentOrder.sort((a, b) => samples[a]!.ptsUs - samples[b]!.ptsUs || a - b);
        }
        const reorderDepth = hasBFrames ? computeReorderDepth(presentOrder) : 0;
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
        candidate = { config: baseConfig, samples, presentOrder, hasBFrames, reorderDepth, durationUs };
      }
    }

    if (candidate === null) return null;

    const chosen: ParsedCandidate = candidate;
    let selectedAccel: HardwareAcceleration | null = null;
    for (const accel of ["prefer-hardware", "prefer-software", "no-preference"] as const) {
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
      config: { ...chosen.config, hardwareAcceleration: selectedAccel },
      hardwareAcceleration: selectedAccel,
      samples: chosen.samples,
      presentOrder: chosen.presentOrder,
      hasBFrames: chosen.hasBFrames,
      reorderDepth: chosen.reorderDepth,
      durationUs: chosen.durationUs,
    };
  }

  function deleteRingEntry(handle: SourceHandle, ptsUs: number): void {
    const entry = handle.ring.get(ptsUs);
    if (!entry) return;
    handle.ring.delete(ptsUs);
    if (isDetachedGpuVideoFrame(entry.frame)) {
      handle.ringDetachedBytes = Math.max(0, handle.ringDetachedBytes - entry.frame.byteSize);
      totalDetachedRingBytes = Math.max(0, totalDetachedRingBytes - entry.frame.byteSize);
    }
    try { entry.frame.close(); } catch { /* ignore */ }
  }

  function liveHardwareRingCount(handle: SourceHandle): number {
    let count = 0;
    for (const entry of handle.ring.values()) {
      if (!isDetachedGpuVideoFrame(entry.frame)) count += 1;
    }
    return count;
  }

  function clearRing(handle: SourceHandle): void {
    for (const entry of handle.ring.values()) {
      try { entry.frame.close(); } catch { /* ignore */ }
    }
    totalDetachedRingBytes = Math.max(0, totalDetachedRingBytes - handle.ringDetachedBytes);
    handle.ringDetachedBytes = 0;
    handle.ring.clear();
  }

  function pruneRingBefore(handle: SourceHandle, cutoffPtsUs: number): void {
    for (const ptsUs of [...handle.ring.keys()]) {
      if (ptsUs < cutoffPtsUs) {
        deleteRingEntry(handle, ptsUs);
      }
    }
    if (cutoffPtsUs > handle.minRetainedPtsUs) {
      handle.minRetainedPtsUs = cutoffPtsUs;
    }
  }

  function pruneRingAfter(handle: SourceHandle, cutoffPtsUs: number): void {
    for (const ptsUs of [...handle.ring.keys()]) {
      if (ptsUs > cutoffPtsUs) {
        deleteRingEntry(handle, ptsUs);
      }
    }
  }

  function shouldDetachHandle(handle: SourceHandle): boolean {
    return deps.detachFrame !== undefined
      && (handle.reverseAccess || handle.scrubMode || handle.retainBehindUs > 0 || handle.ringCapOverride > 0);
  }

  function activeWindowBounds(handle: SourceHandle): readonly [number, number] | null {
    if (!Number.isFinite(handle.lastRequestedPtsUs)) return null;
    const padUs = 100_000;
    if (handle.reverseAccess) {
      const lo = Number.isFinite(handle.minKeepPtsUs)
        ? handle.minKeepPtsUs
        : handle.lastRequestedPtsUs - handle.retainBehindUs - padUs;
      return [lo, handle.lastRequestedPtsUs + handle.retainBehindUs + padUs];
    }
    const playhead = Math.max(handle.lastRequestedPtsUs, handle.highWaterPtsUs);
    return [
      playhead - handle.retainBehindUs - padUs,
      playhead + padUs,
    ];
  }

  function evictDetachedIn(
    handle: SourceHandle,
    mode: "out-of-window" | "furthest",
    skipPtsUs?: number,
  ): boolean {
    let evictKey: number | undefined;
    if (mode === "out-of-window") {
      const bounds = activeWindowBounds(handle);
      if (bounds === null) {
        for (const [k, entry] of handle.ring.entries()) {
          if (!isDetachedGpuVideoFrame(entry.frame)) continue;
          if (skipPtsUs !== undefined && k === skipPtsUs) continue;
          if (evictKey === undefined || k < evictKey) evictKey = k;
        }
      } else {
        const [winLo, winHi] = bounds;
        // 1. Prefer already-consumed past frames strictly below the active window (oldest first).
        for (const [k, entry] of handle.ring.entries()) {
          if (!isDetachedGpuVideoFrame(entry.frame)) continue;
          if (skipPtsUs !== undefined && k === skipPtsUs) continue;
          if (k < winLo && (evictKey === undefined || k < evictKey)) evictKey = k;
        }
        // 2. Next prefer speculative future frames strictly beyond the active window (furthest first,
        //    preserving the immediate next playhead frame).
        if (evictKey === undefined) {
          for (const [k, entry] of handle.ring.entries()) {
            if (!isDetachedGpuVideoFrame(entry.frame)) continue;
            if (skipPtsUs !== undefined && k === skipPtsUs) continue;
            if (k > winHi && (evictKey === undefined || k > evictKey)) evictKey = k;
          }
        }
      }
    } else {
      const anchor = Number.isFinite(handle.lastRequestedPtsUs) ? handle.lastRequestedPtsUs : 0;
      let bestDist = -1;
      for (const [k, entry] of handle.ring.entries()) {
        if (!isDetachedGpuVideoFrame(entry.frame)) continue;
        if (skipPtsUs !== undefined && k === skipPtsUs) continue;
        const dist = Math.abs(k - anchor);
        if (dist > bestDist || (dist === bestDist && (evictKey === undefined || k < evictKey))) {
          bestDist = dist;
          evictKey = k;
        }
      }
    }
    if (evictKey === undefined) return false;
    deleteRingEntry(handle, evictKey);
    // Only advance `minRetainedPtsUs` when evicting at or behind the playhead;
    // evicting speculative far-future frames must not invalidate historical continuity checks.
    if ((!Number.isFinite(handle.lastRequestedPtsUs) || evictKey <= handle.lastRequestedPtsUs)
      && evictKey + 1 > handle.minRetainedPtsUs) {
      handle.minRetainedPtsUs = evictKey + 1;
    }
    return true;
  }

  function evictDetachedOverBudget(keepHandle: SourceHandle, keepPtsUs: number): void {
    if (totalDetachedRingBytes <= MAX_DETACHED_RING_BYTES) return;
    const others = [...sources.values()]
      .filter((s) => s !== keepHandle && s.ringDetachedBytes > 0)
      .sort((a, b) => a.lastAccessSeq - b.lastAccessSeq);
    // Tiers 1-3: reclaim frames outside active working sets (LRU source first) before ever touching a live playhead window.
    for (const mode of ["out-of-window", "furthest"] as const) {
      for (const other of others) {
        if (totalDetachedRingBytes <= MAX_DETACHED_RING_BYTES) return;
        if (other.ringDetachedBytes <= 0 || other.inFlightOps > 0) continue;
        while (totalDetachedRingBytes > MAX_DETACHED_RING_BYTES && evictDetachedIn(other, mode)) {
          // continue reclaiming
        }
      }
      for (const other of others) {
        if (totalDetachedRingBytes <= MAX_DETACHED_RING_BYTES) return;
        if (other.ringDetachedBytes <= 0) continue;
        while (totalDetachedRingBytes > MAX_DETACHED_RING_BYTES && evictDetachedIn(other, mode)) {
          // continue reclaiming
        }
      }
      while (totalDetachedRingBytes > MAX_DETACHED_RING_BYTES && evictDetachedIn(keepHandle, mode, keepPtsUs)) {
        // keep the newly inserted frame; reclaim out-of-window / furthest entries first
      }
    }
  }

  function putRingFrame(handle: SourceHandle, frame: WebCodecsDecodedFrame, hwRingLimit: number): void {
    const ptsUs = frame.timestamp;
    if (ptsUs < handle.minKeepPtsUs) {
      if (ptsUs + 1 > handle.minRetainedPtsUs) {
        handle.minRetainedPtsUs = ptsUs + 1;
      }
      try { frame.close(); } catch { /* ignore */ }
      return;
    }
    const existing = handle.ring.get(ptsUs);
    if (existing) {
      if (existing.frame !== frame) {
        deleteRingEntry(handle, ptsUs);
      } else {
        return;
      }
    }
    handle.ring.set(ptsUs, { ptsUs, frame });
    if (isDetachedGpuVideoFrame(frame)) {
      handle.ringDetachedBytes += frame.byteSize;
      totalDetachedRingBytes += frame.byteSize;
      evictDetachedOverBudget(handle, ptsUs);
      return;
    }

    // Evict only when strictly over hardware ring cap, ALWAYS preferring oldest PTS
    // non-detached VideoFrames rather than unconsumed future frames.
    while (liveHardwareRingCount(handle) > hwRingLimit) {
      let evictKey: number | undefined;
      for (const [k, entry] of handle.ring.entries()) {
        if (isDetachedGpuVideoFrame(entry.frame)) continue;
        if (evictKey === undefined || k < evictKey) evictKey = k;
      }
      if (evictKey === undefined) break;
      deleteRingEntry(handle, evictKey);
      if (evictKey + 1 > handle.minRetainedPtsUs) {
        handle.minRetainedPtsUs = evictKey + 1;
      }
    }
  }

  function findInRing(handle: SourceHandle, targetPtsUs: number, toleranceUs: number): WebCodecsDecodedFrame | null {
    const exact = handle.ring.get(targetPtsUs);
    if (exact) return exact.frame;
    let best: DecodedRingEntry | null = null;
    let bestDiff = toleranceUs + 1;
    for (const entry of handle.ring.values()) {
      const diff = Math.abs(entry.ptsUs - targetPtsUs);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = entry;
      }
    }
    return best ? best.frame : null;
  }

  function notifyDecoderSlotWaiters(): void {
    if (decoderSlotWaiters.size === 0) return;
    for (const wake of [...decoderSlotWaiters]) {
      decoderSlotWaiters.delete(wake);
      wake();
    }
  }

  async function acquireDecoderSlot(handle: SourceHandle, signal?: AbortSignal): Promise<void> {
    while (true) {
      signal?.throwIfAborted();
      if (handle.decoder && handle.decoder.state === "configured" && !handle.decoderError) return;
      if (activeDecoders.has(handle) || pendingDecoderSlots.has(handle)) return;
      evictIdleDecoders(handle, Math.max(0, maxActiveDecoders - 1 - pendingDecoderSlots.size));
      if (activeDecoders.size + pendingDecoderSlots.size < maxActiveDecoders) {
        pendingDecoderSlots.add(handle);
        return;
      }
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          decoderSlotWaiters.delete(wake);
          reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        };
        decoderSlotWaiters.add(wake);
        if (signal?.aborted) {
          onAbort();
        } else {
          signal?.addEventListener("abort", onAbort, { once: true });
        }
      });
    }
  }

  function closeDecoderOnly(handle: SourceHandle, resetForRecovery = false, resetSession = false): void {
    const removedActive = activeDecoders.delete(handle);
    const removedPending = pendingDecoderSlots.delete(handle);
    if (handle.decoder) {
      handle.decoder.ondequeue = null;
      try { handle.decoder.close(); } catch { /* ignore */ }
      handle.decoder = null;
    }
    const rejectReason = resetForRecovery
      ? Object.assign(new Error("WebCodecs decoder reset."), { name: "WebCodecsDecoderResetError" })
      : new DOMException("Decoder closed.", "AbortError");
    for (const waiter of handle.waiters) {
      waiter.reject(rejectReason);
    }
    handle.waiters.clear();
    handle.progressListeners.clear();
    clearRing(handle);
    handle.streamStartIndex = -1;
    handle.lastFedDecodeIndex = -1;
    handle.needsKey = true;
    handle.eofFlushed = false;
    handle.eofFlushPromise = null;
    handle.decoderError = null;
    handle.minKeepPtsUs = -Infinity;
    handle.minRetainedPtsUs = -Infinity;
    handle.maxEmittedPtsUs = -Infinity;
    handle.lastOutputAt = 0;
    if (resetSession) {
      handle.lastRequestedPtsUs = -Infinity;
      handle.highWaterPtsUs = -Infinity;
      handle.reverseAccess = false;
      handle.scrubMode = false;
      handle.retainBehindUs = 0;
      handle.ringCapOverride = 0;
    }
    if (removedActive || removedPending) notifyDecoderSlotWaiters();
  }

  function notifyProgress(handle: SourceHandle): void {
    for (const listener of [...handle.progressListeners]) {
      try { listener(); } catch { /* ignore */ }
    }
  }

  function evictIdleDecoders(keep?: SourceHandle, targetLimit = maxActiveDecoders): void {
    const limit = Math.max(0, targetLimit);
    if (activeDecoders.size <= limit) return;
    for (const handle of activeDecoders) {
      if (activeDecoders.size <= limit) break;
      if (handle === keep || handle.waiters.size > 0 || handle.inFlightOps > 0) continue;
      closeDecoderOnly(handle, false, true);
    }
  }

  function recordInFlight(handle: SourceHandle): number {
    const queue = handle.decoder?.decodeQueueSize ?? 0;
    const total = liveHardwareRingCount(handle) + queue;
    if (total > statPeakInFlight) statPeakInFlight = total;
    return total;
  }

  function ensureDecoder(handle: SourceHandle, track: WebCodecsParsedTrack): VideoDecoder {
    try {
      if (handle.windowSize <= 0) {
        handle.windowSize = minWindowFor(track);
      }
      if (handle.decoder && handle.decoder.state === "configured" && !handle.decoderError) {
        activeDecoders.delete(handle);
        activeDecoders.add(handle);
        return handle.decoder;
      }
      closeDecoderOnly(handle);
      // Evict idle decoders BEFORE creating/configuring the new VideoDecoder so the
      // worker never transiently exceeds `maxActiveDecoders`.
      evictIdleDecoders(handle, Math.max(0, maxActiveDecoders - 1));
    const ringHardCap = Math.max(maxWindowFor(track) + 8, 24);
    const dec = new VideoDecoder({
      output(frame) {
        const now = performance.now();
        if (handle.lastOutputAt > 0) {
          const dt = Math.max(0.1, now - handle.lastOutputAt);
          handle.ewmaDecodeMs = handle.ewmaDecodeMs > 0
            ? handle.ewmaDecodeMs * 0.8 + dt * 0.2
            : dt;
        }
        handle.lastOutputAt = now;
        if (frame.timestamp > handle.maxEmittedPtsUs) {
          handle.maxEmittedPtsUs = frame.timestamp;
        }

        let matched = false;
        for (const waiter of [...handle.waiters]) {
          if (Math.abs(frame.timestamp - waiter.targetPtsUs) <= waiter.toleranceUs) {
            matched = true;
            break;
          }
        }
        if (matched || frame.timestamp >= handle.minKeepPtsUs) {
          const multiFrameRetention = handle.retainBehindUs > 0 || handle.ringCapOverride > 0;
          const shouldDetach = shouldDetachHandle(handle);
          if (matched && !multiFrameRetention) {
            for (const waiter of [...handle.waiters]) {
              if (Math.abs(frame.timestamp - waiter.targetPtsUs) <= waiter.toleranceUs) {
                handle.waiters.delete(waiter);
                try {
                  waiter.resolve(frame.clone());
                } catch (cloneErr) {
                  waiter.reject(cloneErr);
                }
              }
            }
          }
          let stored: WebCodecsDecodedFrame = frame;
          if (shouldDetach) {
            const detached = deps.detachFrame!(frame);
            if (detached !== null) {
              try { frame.close(); } catch { /* ignore */ }
              stored = detached;
            }
          }
          for (const waiter of [...handle.waiters]) {
            if (Math.abs(stored.timestamp - waiter.targetPtsUs) <= waiter.toleranceUs) {
              handle.waiters.delete(waiter);
              // Retain/clone synchronously while `stored` is guaranteed alive so subsequent ring
              // eviction or decoder close before the microtask resumes can never close it.
              try {
                waiter.resolve(cloneOrRetainFrame(stored));
              } catch (cloneErr) {
                waiter.reject(cloneErr);
              }
            }
          }
          const avgFrameUs = track.samples.length > 0 && track.durationUs > 0
            ? Math.max(4_000, track.durationUs / track.samples.length)
            : 33_333;
          const dynamicNeed = handle.retainBehindUs > 0
            ? Math.ceil(handle.retainBehindUs / avgFrameUs) + 12
            : 0;
          const hwCap = Math.min(96, Math.max(ringHardCap, handle.ringCapOverride, dynamicNeed));
          putRingFrame(handle, stored, hwCap);
        } else {
          if (frame.timestamp + 1 > handle.minRetainedPtsUs) {
            handle.minRetainedPtsUs = frame.timestamp + 1;
          }
          try { frame.close(); } catch { /* ignore */ }
        }
        recordInFlight(handle);
        notifyProgress(handle);
      },
      error(err) {
        handle.decoderError = err;
        for (const waiter of handle.waiters) waiter.reject(err);
        handle.waiters.clear();
        notifyProgress(handle);
      },
    });
    dec.ondequeue = () => {
      notifyProgress(handle);
    };
    dec.configure(track.config);
    if (track.hardwareAcceleration === "prefer-hardware") statUsedHw = true;
    else statUsedSw = true;
    handle.decoder = dec;
    handle.streamStartIndex = -1;
    handle.lastFedDecodeIndex = -1;
    handle.needsKey = true;
    handle.eofFlushed = false;
    handle.eofFlushPromise = null;
    handle.minKeepPtsUs = -Infinity;
    handle.minRetainedPtsUs = -Infinity;
    handle.maxEmittedPtsUs = -Infinity;
    handle.lastOutputAt = 0;
      activeDecoders.add(handle);
      evictIdleDecoders(handle);
      return dec;
    } finally {
      if (pendingDecoderSlots.delete(handle) && !activeDecoders.has(handle)) {
        notifyDecoderSlotWaiters();
      }
    }
  }

  function tryReadSampleBytesSync(
    handle: SourceHandle,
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
    for (const chunk of handle.trackCache.rangeCache) {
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

  function warmRangeCacheAsync(handle: SourceHandle, track: WebCodecsParsedTrack, sampleIndex: number): void {
    const tc = handle.trackCache;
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
    handle: SourceHandle,
    track: WebCodecsParsedTrack,
    startIndex: number,
    endIndex: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array[]> {
    const sync = tryReadSampleBytesSync(handle, track, startIndex, endIndex);
    if (sync !== null) return sync;

    const first = track.samples[startIndex]!;
    const last = track.samples[endIndex]!;
    const reqStart = first.offset;
    const reqEnd = last.offset + last.size;
    const tc = handle.trackCache;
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

  function triggerEofFlush(handle: SourceHandle, dec: VideoDecoder): Promise<void> {
    if (handle.eofFlushPromise) return handle.eofFlushPromise;
    if (handle.eofFlushed || dec.state !== "configured") return Promise.resolve();
    handle.eofFlushed = true;
    const p = dec.flush().catch(() => undefined).finally(() => {
      if (handle.decoder === dec) {
        if (handle.eofFlushPromise === p) handle.eofFlushPromise = null;
        if (handle.eofFlushed) {
          handle.needsKey = true;
          notifyProgress(handle);
        }
      }
    });
    handle.eofFlushPromise = p;
    return p;
  }

  function feedSyncTopUp(handle: SourceHandle, track: WebCodecsParsedTrack): void {
    const dec = handle.decoder;
    if (!dec || dec.state !== "configured" || handle.needsKey || handle.eofFlushed || handle.decoderError) return;
    if (handle.lastFedDecodeIndex < 0) return;
    if (handle.lastFedDecodeIndex >= track.samples.length - 1) {
      triggerEofFlush(handle, dec);
      return;
    }
    let futureRingCount = 0;
    for (const entry of handle.ring.values()) {
      if (entry.ptsUs > handle.lastRequestedPtsUs) futureRingCount += 1;
    }
    const hwRoom = handle.windowSize - (liveHardwareRingCount(handle) + dec.decodeQueueSize);
    const detaching = shouldDetachHandle(handle);
    const maxSpeculativeFuture = detaching
      ? Math.min(handle.windowSize, minWindowFor(track) + 1)
      : handle.windowSize;
    const futureRoom = maxSpeculativeFuture - (futureRingCount + dec.decodeQueueSize);
    let room = Math.min(hwRoom, futureRoom);
    if (detaching) {
      // Admission backpressure: never let speculative read-ahead push detached VRAM over budget
      // and evict live working-set frames from this or other active sources.
      const frameBytes = Math.max(1, estimatedDetachedFrameBytes(track));
      const headroomBytes = Math.max(0, MAX_DETACHED_RING_BYTES - totalDetachedRingBytes);
      const budgetRoom = Math.floor(headroomBytes / frameBytes) - dec.decodeQueueSize;
      room = Math.min(room, budgetRoom);
    }
    if (room <= 0) return;
    const nextStart = handle.lastFedDecodeIndex + 1;
    const nextEnd = Math.min(track.samples.length - 1, nextStart + room - 1);
    const chunks = tryReadSampleBytesSync(handle, track, nextStart, nextEnd);
    if (chunks === null) {
      warmRangeCacheAsync(handle, track, nextStart);
      return;
    }
    for (let i = nextStart; i <= nextEnd; i++) {
      const s = track.samples[i]!;
      dec.decode(new EncodedVideoChunk({
        type: s.isKey ? "key" : "delta",
        timestamp: s.ptsUs,
        duration: s.durationUs,
        data: chunks[i - nextStart]!,
      }));
    }
    handle.lastFedDecodeIndex = nextEnd;
    recordInFlight(handle);
    if (nextEnd >= track.samples.length - 1) {
      triggerEofFlush(handle, dec);
    } else {
      warmRangeCacheAsync(handle, track, nextEnd + 1);
    }
  }

  function findPresentIndexForTime(
    track: WebCodecsParsedTrack,
    targetSeconds: number,
    side: "before" | "after",
    reconstruction: "sided" | "nearest",
  ): number {
    const order = track.presentOrder;
    const targetUs = Math.round(targetSeconds * 1e6);
    let low = 0;
    let high = order.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const pts = track.samples[order[mid]!]!.ptsUs;
      if (pts < targetUs || (pts === targetUs && side === "after" && reconstruction === "sided")) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    const lower = Math.max(0, low - 1);
    if (reconstruction === "nearest") {
      const upper = Math.min(order.length - 1, low);
      const dLow = Math.abs(track.samples[order[lower]!]!.ptsUs - targetUs);
      const dHigh = Math.abs(track.samples[order[upper]!]!.ptsUs - targetUs);
      return dLow <= dHigh ? lower : upper;
    }
    return lower;
  }

  function findPresentPairForTime(
    track: WebCodecsParsedTrack,
    targetSeconds: number,
  ): { readonly primaryIndex: number; readonly secondaryIndex?: number; readonly alpha: number; readonly spanUs: number } {
    const order = track.presentOrder;
    const targetUs = targetSeconds * 1e6;
    let low = 0;
    let high = order.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const pts = track.samples[order[mid]!]!.ptsUs;
      if (pts < targetUs) low = mid + 1;
      else high = mid;
    }
    if (low < order.length && Math.abs(track.samples[order[low]!]!.ptsUs - targetUs) <= 100) {
      return { primaryIndex: low, alpha: 0, spanUs: 0 };
    }
    const lower = Math.max(0, low - 1);
    const upper = Math.min(order.length - 1, low);
    if (lower === upper) {
      return { primaryIndex: lower, alpha: 0, spanUs: 0 };
    }
    const ptsA = track.samples[order[lower]!]!.ptsUs;
    const ptsB = track.samples[order[upper]!]!.ptsUs;
    const spanUs = ptsB - ptsA;
    if (spanUs <= 0) {
      return { primaryIndex: lower, alpha: 0, spanUs: 0 };
    }
    const alpha = Math.max(0, Math.min(1, (targetUs - ptsA) / spanUs));
    if (alpha <= 1e-4) return { primaryIndex: lower, alpha: 0, spanUs: 0 };
    if (alpha >= 1 - 1e-4) return { primaryIndex: upper, alpha: 0, spanUs: 0 };
    return { primaryIndex: lower, secondaryIndex: upper, alpha, spanUs };
  }

  function findPresentIndexForSample(track: WebCodecsParsedTrack, decodeIndex: number): number {
    if (!track.hasBFrames) return decodeIndex;
    const pts = track.samples[decodeIndex]!.ptsUs;
    const order = track.presentOrder;
    let low = 0;
    let high = order.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (track.samples[order[mid]!]!.ptsUs < pts) low = mid + 1;
      else high = mid;
    }
    for (let i = low; i < order.length && track.samples[order[i]!]!.ptsUs === pts; i++) {
      if (order[i] === decodeIndex) return i;
    }
    return Math.min(low, Math.max(0, order.length - 1));
  }

  async function decodeDecodeIndex(
    handle: SourceHandle,
    track: WebCodecsParsedTrack,
    targetDecodeIndex: number,
    mode: WebCodecsDecodeMode,
    signal?: AbortSignal,
    retainBehindUs = 0,
  ): Promise<WebCodecsDecodedFrame> {
    signal?.throwIfAborted();
    const target = track.samples[targetDecodeIndex]!;
    handle.lastAccessSeq = ++accessSeq;
    const toleranceUs = Math.max(1000, Math.floor(target.durationUs * 0.4));
    const effectiveRetainUs = Math.max(0, retainBehindUs);
    if (effectiveRetainUs > handle.retainBehindUs) {
      handle.retainBehindUs = effectiveRetainUs;
    }

    // Track presentation access direction so reverse playback detaches a VRAM-budgeted window
    // of preceding GOP frames without holding hardware decoder DPB slots.
    // Stepping back to an already-retained temporal tap (e.g. forward `echo` / `frame-blend`)
    // is intra-window access, not reverse playback.
    const REVERSE_STEP_MAX_US = 5_000_000;
    const alreadyInRing = findInRing(handle, target.ptsUs, toleranceUs) !== null;
    const prevRequestedPtsUs = handle.lastRequestedPtsUs;
    const isStationaryRead = prevRequestedPtsUs !== -Infinity
      && Math.abs(target.ptsUs - prevRequestedPtsUs) <= toleranceUs;
    if (prevRequestedPtsUs !== -Infinity) {
      if (target.ptsUs < prevRequestedPtsUs - toleranceUs) {
        const backwardUs = prevRequestedPtsUs - target.ptsUs;
        if (handle.reverseAccess) {
          handle.reverseAccess = backwardUs <= REVERSE_STEP_MAX_US;
        } else if (!alreadyInRing && backwardUs <= REVERSE_STEP_MAX_US && targetDecodeIndex > target.keyIndex) {
          handle.reverseAccess = true;
        }
      } else if (target.ptsUs > prevRequestedPtsUs + toleranceUs + effectiveRetainUs) {
        handle.reverseAccess = false;
      }
    }
    handle.lastRequestedPtsUs = target.ptsUs;
    if (handle.reverseAccess) {
      handle.highWaterPtsUs = target.ptsUs;
    } else if (target.ptsUs > handle.highWaterPtsUs) {
      handle.highWaterPtsUs = target.ptsUs;
    }

    handle.scrubMode = mode === "scrub";
    const canRetainWindow = (handle.reverseAccess || handle.scrubMode) && deps.detachFrame !== undefined;
    let keepCutoff = target.ptsUs - toleranceUs - effectiveRetainUs;
    if (canRetainWindow) {
      const windowFrames = detachedWindowFramesFor(track);
      const pIdx = findPresentIndexForSample(track, targetDecodeIndex);
      const startP = Math.max(0, pIdx - windowFrames + 1);
      const windowStartPts = track.samples[track.presentOrder[startP]!]!.ptsUs;
      const keyPts = track.samples[target.keyIndex]!.ptsUs;
      const windowKeepCutoff = Math.max(keyPts, windowStartPts) - toleranceUs;
      keepCutoff = Math.min(windowKeepCutoff, keepCutoff);
    }

    const minWin = minWindowFor(track);
    const maxWin = maxWindowFor(track);
    if (handle.windowSize < minWin) handle.windowSize = minWin;

    // Release frames on the already-consumed side of the playhead.
    handle.minKeepPtsUs = keepCutoff;
    if (mode === "sequential") {
      if (handle.reverseAccess && deps.detachFrame !== undefined) {
        pruneRingAfter(handle, target.ptsUs + toleranceUs + effectiveRetainUs);
      } else {
        pruneRingBefore(handle, keepCutoff);
      }
    } else if (deps.detachFrame === undefined) {
      pruneRingBefore(handle, keepCutoff);
    }

    const cached = findInRing(handle, target.ptsUs, toleranceUs);
    if (cached) {
      // Retain/clone synchronously before `feedSyncTopUp` / async return so ring eviction cannot close it.
      const owned = cloneOrRetainFrame(cached);
      // Zero consumer wait: do NOT inflate windowSize, just keep decoder pipelined in background.
      // Skip speculative top-up on stationary/freeze-frame reads so future frames are not decoded into VRAM.
      if (mode === "sequential" && !handle.reverseAccess && !isStationaryRead) feedSyncTopUp(handle, track);
      return owned;
    }

    const waitStart = performance.now();
    await acquireDecoderSlot(handle, signal);
    const dec = ensureDecoder(handle, track);
    const inCurrentGopOrAhead = targetDecodeIndex > handle.lastFedDecodeIndex
      && (targetDecodeIndex <= handle.lastFedDecodeIndex + 96 || target.keyIndex <= handle.lastFedDecodeIndex + 1);
    // WebCodecs VideoDecoder emits frames in strictly monotonic presentation timestamp (PTS) order
    // echoing EncodedVideoChunk.timestamp exactly. Once `maxEmittedPtsUs` is reached (and `findInRing`
    // above already missed), any `target.ptsUs <= maxEmittedPtsUs` or `< minRetainedPtsUs` was already
    // emitted and pruned/evicted and can never emerge from the current pipeline without resetting.
    const stillInReorderPipeline = targetDecodeIndex <= handle.lastFedDecodeIndex
      && target.ptsUs >= handle.minRetainedPtsUs
      && target.ptsUs > handle.maxEmittedPtsUs;
    // An in-flight EOF flush (`eofFlushPromise !== null`) is still draining remaining frames into `ring`;
    // once `flush()` settles, `triggerEofFlush` clears `eofFlushPromise` and sets `needsKey = true`.
    const canContinue = !handle.needsKey
      && (!handle.eofFlushed || handle.eofFlushPromise !== null)
      && handle.streamStartIndex >= 0
      && targetDecodeIndex >= handle.streamStartIndex
      && (inCurrentGopOrAhead || stillInReorderPipeline);

    let didReset = false;
    if (!canContinue) {
      if (handle.lastFedDecodeIndex >= 0) {
        if (handle.streamStartIndex >= 0) statDecoderResets += 1;
        didReset = true;
        try {
          dec.reset();
          dec.configure(track.config);
        } catch {
          closeDecoderOnly(handle);
          ensureDecoder(handle, track);
        }
        clearRing(handle);
      }
      handle.streamStartIndex = target.keyIndex;
      handle.lastFedDecodeIndex = target.keyIndex - 1;
      handle.needsKey = false;
      handle.eofFlushed = false;
      handle.eofFlushPromise = null;
      handle.minRetainedPtsUs = -Infinity;
      handle.maxEmittedPtsUs = -Infinity;
      handle.minKeepPtsUs = keepCutoff;
      handle.highWaterPtsUs = target.ptsUs;
    }

    const activeDec = ensureDecoder(handle, track);

    let waiter: FrameWaiter | undefined;
    let done = false;
    let flushed = false;
    let pumping = false;
    let pumpRequested = false;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;

    const clearStallTimer = () => {
      if (stallTimer !== undefined) {
        clearTimeout(stallTimer);
        stallTimer = undefined;
      }
    };

    const framePromise = new Promise<WebCodecsDecodedFrame>((resolve, reject) => {
      waiter = {
        targetPtsUs: target.ptsUs,
        toleranceUs,
        resolve(frame) {
          done = true;
          clearStallTimer();
          resolve(frame);
        },
        reject(reason) {
          done = true;
          clearStallTimer();
          reject(reason);
        },
      };
      handle.waiters.add(waiter);
    });

    const armStallWatchdog = () => {
      clearStallTimer();
      if (done || signal?.aborted) return;
      // Liveness circuit-breaker only: fires solely when the decoder has in-flight work
      // and emits neither `output` nor `ondequeue` (e.g. wedged GPU driver).
      const stallMs = handle.ewmaDecodeMs > 0
        ? Math.max(4_000, Math.min(12_000, Math.round(handle.ewmaDecodeMs * 32)))
        : 6_000;
      stallTimer = setTimeout(() => {
        if (done || !waiter || !handle.waiters.has(waiter)) return;
        handle.waiters.delete(waiter);
        const err = new Error(`WebCodecs decoder stalled waiting for pts ${target.ptsUs}us.`);
        err.name = "WebCodecsDecoderStallError";
        waiter.reject(err);
      }, stallMs);
    };

    const feedRange = (startIdx: number, endIdx: number, chunks: readonly Uint8Array[]) => {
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
        handle.lastFedDecodeIndex = endIdx;
        recordInFlight(handle);
      }
    };

    const requestFlush = (isEof: boolean) => {
      if (flushed || done || activeDec.state !== "configured") return;
      flushed = true;
      const onFlushDone = () => {
        if (done || !waiter || !handle.waiters.has(waiter)) return;
        const late = findInRing(handle, target.ptsUs, toleranceUs);
        if (late) {
          handle.waiters.delete(waiter);
          try {
            waiter.resolve(cloneOrRetainFrame(late));
          } catch (cloneErr) {
            waiter.reject(cloneErr);
          }
          return;
        }
        handle.waiters.delete(waiter);
        const err = new Error(`WebCodecs decoder flushed without emitting pts ${target.ptsUs}us.`);
        err.name = "WebCodecsDecoderMissError";
        waiter.reject(err);
      };
      if (isEof) {
        void triggerEofFlush(handle, activeDec).finally(onFlushDone);
      } else {
        handle.needsKey = true;
        void activeDec.flush().catch(() => undefined).finally(onFlushDone);
      }
    };

    // Closed-loop surface-budget feeder:
    // 1. Respects `ring.size + decodeQueueSize < windowSize` once frames are flowing (zero overflow/eviction).
    // 2. While `ring.size === 0` and we are still waiting for the target (e.g. preroll or deep SW thread pool),
    //    feeds whenever `decodeQueueSize < windowSize` up to MAX_INTERNAL_PIPELINE_AHEAD before flushing.
    const pump = async () => {
      if (pumping) {
        pumpRequested = true;
        return;
      }
      pumping = true;
      try {
        do {
          pumpRequested = false;
          while (!done && !flushed && !signal?.aborted && activeDec.state === "configured") {
            const found = findInRing(handle, target.ptsUs, toleranceUs);
            if (found) {
              if (waiter && handle.waiters.has(waiter)) {
                handle.waiters.delete(waiter);
                try {
                  waiter.resolve(cloneOrRetainFrame(found));
                } catch (cloneErr) {
                  waiter.reject(cloneErr);
                }
              }
              return;
            }
            if (handle.lastFedDecodeIndex >= track.samples.length - 1) {
              requestFlush(true);
              return;
            }
            const ahead = handle.lastFedDecodeIndex - targetDecodeIndex;
            if (ahead >= MAX_INTERNAL_PIPELINE_AHEAD) {
              requestFlush(false);
              return;
            }
            let futureHwRingCount = 0;
            let liveHwRingCount = 0;
            let retainedHwRingCount = 0;
            for (const entry of handle.ring.values()) {
              if (isDetachedGpuVideoFrame(entry.frame)) continue;
              liveHwRingCount += 1;
              if (entry.ptsUs >= target.ptsUs - toleranceUs) futureHwRingCount += 1;
              if (entry.ptsUs >= keepCutoff) retainedHwRingCount += 1;
            }
            const hwRingBudget = effectiveRetainUs > 0 && deps.detachFrame === undefined
              ? Math.max(handle.windowSize, 48)
              : handle.windowSize;
            // Trim strictly-past non-detached VideoFrames so live hardware DPB occupancy stays
            // inside `hwRingBudget`; detached VRAM textures do not occupy decoder DPB slots.
            while (liveHwRingCount + activeDec.decodeQueueSize >= hwRingBudget && retainedHwRingCount < liveHwRingCount) {
              let oldestPast: number | undefined;
              for (const entry of handle.ring.values()) {
                if (isDetachedGpuVideoFrame(entry.frame)) continue;
                if (entry.ptsUs < keepCutoff && (oldestPast === undefined || entry.ptsUs < oldestPast)) {
                  oldestPast = entry.ptsUs;
                }
              }
              if (oldestPast === undefined) break;
              deleteRingEntry(handle, oldestPast);
              liveHwRingCount -= 1;
              if (oldestPast + 1 > handle.minRetainedPtsUs) {
                handle.minRetainedPtsUs = oldestPast + 1;
              }
            }
            const starvingForTarget = futureHwRingCount === 0;
            const rawRoom = starvingForTarget
              ? handle.windowSize - activeDec.decodeQueueSize
              : handle.windowSize - (futureHwRingCount + activeDec.decodeQueueSize);
            // If the decoder is completely idle (decodeQueueSize === 0) and we still haven't seen the target,
            // feed at least 1 more sample (up to MAX_INTERNAL_PIPELINE_AHEAD -> flush) instead of deadlocking.
            const room = rawRoom <= 0 && activeDec.decodeQueueSize === 0 ? 1 : rawRoom;
            if (room <= 0) break;

            const nextStart = handle.lastFedDecodeIndex + 1;
            const maxFeedThisStep = handle.lastFedDecodeIndex < targetDecodeIndex
              ? Math.min(targetDecodeIndex - handle.lastFedDecodeIndex, room)
              : Math.min(room, MAX_INTERNAL_PIPELINE_AHEAD - Math.max(0, ahead));
            if (maxFeedThisStep <= 0) break;
            const nextEnd = Math.min(track.samples.length - 1, nextStart + maxFeedThisStep - 1);
            const chunks = await readSampleBytes(handle, track, nextStart, nextEnd, signal);
            if (done || flushed || signal?.aborted || activeDec.state !== "configured") return;
            feedRange(nextStart, nextEnd, chunks);
            armStallWatchdog();
            if (handle.lastFedDecodeIndex >= track.samples.length - 1) {
              requestFlush(true);
              return;
            }
            if (starvingForTarget
              ? activeDec.decodeQueueSize >= handle.windowSize
              : (futureHwRingCount + activeDec.decodeQueueSize) >= handle.windowSize) {
              break;
            }
          }
        } while (pumpRequested && !done && !flushed && !signal?.aborted && activeDec.state === "configured");
      } catch (error) {
        if (!done && waiter && handle.waiters.has(waiter)) {
          handle.waiters.delete(waiter);
          waiter.reject(error);
        }
      } finally {
        pumping = false;
      }
    };

    const onProgress = () => {
      if (!done && !flushed && !signal?.aborted) {
        armStallWatchdog();
        void pump();
      }
    };
    handle.progressListeners.add(onProgress);
    armStallWatchdog();
    void pump();

    try {
      const frame = await deps.waitForFrame(framePromise, signal);
      // AIMD Additive Increase: only grow window when sequential consumer actually waited for decode.
      const waitMs = performance.now() - waitStart;
      if (mode === "sequential" && !didReset && waitMs > 1.5 && handle.windowSize < maxWin) {
        handle.windowSize += 1;
      }
      if (mode === "sequential") {
        if (handle.reverseAccess && deps.detachFrame !== undefined) {
          pruneRingAfter(handle, target.ptsUs + toleranceUs + effectiveRetainUs);
        } else {
          pruneRingBefore(handle, keepCutoff);
          if (!isStationaryRead) feedSyncTopUp(handle, track);
        }
      }
      return frame;
    } catch (error) {
      if (waiter) handle.waiters.delete(waiter);
      // If `framePromise` resolved with a caller-owned clone right as `signal` aborted, close it to avoid leaks.
      void framePromise.then((owned) => { try { owned.close(); } catch { /* ignore */ } }, () => undefined);
      clearStallTimer();
      if (!signal?.aborted) closeDecoderOnly(handle);
      throw error;
    } finally {
      done = true;
      clearStallTimer();
      handle.progressListeners.delete(onProgress);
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

  function getOrCreateSource(url: string, streamKey?: string): SourceHandle {
    const key = streamKey ? `${streamKey}\u0000${url}` : url;
    let handle = sources.get(key);
    if (handle) return handle;
    const created: SourceHandle = {
      key,
      url,
      trackCache: getOrCreateTrack(url),
      decoder: null,
      streamStartIndex: -1,
      lastFedDecodeIndex: -1,
      needsKey: true,
      eofFlushed: false,
      eofFlushPromise: null,
      decoderError: null,
      serial: Promise.resolve(),
      windowSize: 0,
      minKeepPtsUs: -Infinity,
      retainBehindUs: 0,
      ringCapOverride: 0,
      minRetainedPtsUs: -Infinity,
      maxEmittedPtsUs: -Infinity,
      lastRequestedPtsUs: -Infinity,
      highWaterPtsUs: -Infinity,
      reverseAccess: false,
      scrubMode: false,
      ringDetachedBytes: 0,
      ewmaDecodeMs: 0,
      lastOutputAt: 0,
      ring: new Map(),
      waiters: new Set(),
      progressListeners: new Set(),
      lastAccessSeq: 0,
      inFlightOps: 0,
    };
    sources.set(key, created);
    return created;
  }

  async function acquireFromDecodeIndex(
    url: string,
    getDecodeIndex: (track: WebCodecsParsedTrack) => number,
    signal?: AbortSignal,
    streamKey?: string,
    mode: WebCodecsDecodeMode = "scrub",
    retainBehindUs = 0,
    requiredRingFrames = 0,
  ): Promise<WebCodecsAcquiredFrame | null> {
    if (!supported || !url) return null;
    const handle = getOrCreateSource(url, streamKey);
    if (requiredRingFrames > 0) {
      const clampedRing = Math.min(96, Math.ceil(requiredRingFrames));
      if (clampedRing > handle.ringCapOverride) handle.ringCapOverride = clampedRing;
    }
    if (handle.trackCache.unsupported) return null;
    const track = await deps.waitForFrame(handle.trackCache.trackPromise, signal);
    signal?.throwIfAborted();
    if (!track) return null;
    const decodeIdx = Math.max(0, Math.min(track.samples.length - 1, getDecodeIndex(track)));
    handle.lastAccessSeq = ++accessSeq;
    handle.inFlightOps += 1;
    const op = handle.serial.then(async () => {
      try {
        return await decodeDecodeIndex(handle, track, decodeIdx, mode, signal, retainBehindUs);
      } catch (error) {
        if (signal?.aborted) throw error;
        const minWin = minWindowFor(track);
        // Fast clean recovery if a continued stream flushed without emitting the target PTS
        // or the pool was reset during GPU device recovery: restart from the target keyframe
        // without downgrading hardware acceleration.
        if (error instanceof Error && (error.name === "WebCodecsDecoderMissError" || error.name === "WebCodecsDecoderResetError")) {
          closeDecoderOnly(handle);
          try {
            return await decodeDecodeIndex(handle, track, decodeIdx, mode, signal, retainBehindUs);
          } catch (retryError) {
            if (signal?.aborted || track.hardwareAcceleration !== "prefer-hardware") throw retryError;
            error = retryError;
          }
        }
        // AIMD Multiplicative Decrease on stall before falling back to software decoding.
        if (error instanceof Error && error.name === "WebCodecsDecoderStallError" && handle.windowSize > minWin) {
          handle.windowSize = Math.max(minWin, Math.floor(handle.windowSize / 2));
          closeDecoderOnly(handle);
          try {
            return await decodeDecodeIndex(handle, track, decodeIdx, mode, signal, retainBehindUs);
          } catch (retryError) {
            if (signal?.aborted || track.hardwareAcceleration !== "prefer-hardware") throw retryError;
            error = retryError;
          }
        }
        if (track.hardwareAcceleration !== "prefer-hardware") throw error;
        // Runtime hardware VideoDecoder failure/stall (common on Windows MediaFoundation/D3D11):
        // cleanly downgrade this track to software WebCodecs instead of falling off WebCodecs.
        const swConfig: VideoDecoderConfig = { ...track.config, hardwareAcceleration: "prefer-software" };
        let swSupported = false;
        try {
          swSupported = (await VideoDecoder.isConfigSupported(swConfig)).supported === true;
        } catch {
          swSupported = false;
        }
        if (!swSupported) throw error;
        track.config = swConfig;
        track.hardwareAcceleration = "prefer-software";
        handle.windowSize = minWin;
        closeDecoderOnly(handle);
        return await decodeDecodeIndex(handle, track, decodeIdx, mode, signal, retainBehindUs);
      }
    }).finally(() => {
      handle.inFlightOps = Math.max(0, handle.inFlightOps - 1);
      if (handle.inFlightOps === 0) notifyDecoderSlotWaiters();
    });
    handle.serial = op.then(() => undefined, () => undefined);
    const frame = await op;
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

  return {
    supported,
    async probe(url, signal) {
      if (!supported || !url) return false;
      const tc = getOrCreateTrack(url);
      if (tc.unsupported) return false;
      const track = await deps.waitForFrame(tc.trackPromise, signal);
      return track !== null;
    },
    prefetch(url) {
      if (!supported || !url) return;
      const existing = sources.get(url);
      if (existing !== undefined && existing.lastFedDecodeIndex >= 0 && existing.decoder?.state === "configured") {
        return;
      }
      const tc = getOrCreateTrack(url);
      if (tc.unsupported) return;
      // Pre-decode frame 0 into the sequential ring so crossing a green segment boundary
      // hits RAM in <1ms instead of incurring a 30-50ms VideoDecoder cold-start stall.
      void this.decodeAtIndex(url, 0, undefined, undefined, "sequential")
        .then((acquired) => { acquired?.release(); })
        .catch(() => undefined);
    },
    async decodeAtTime(url, targetSeconds, side, reconstruction, signal, streamKey, mode = "scrub", retainBehindUs = 0, requiredRingFrames = 0) {
      if (reconstruction === "frame-blend") {
        if (!supported || !url) return null;
        const tc = getOrCreateTrack(url);
        if (tc.unsupported) return null;
        const track = await deps.waitForFrame(tc.trackPromise, signal);
        signal?.throwIfAborted();
        if (!track) return null;
        const pair = findPresentPairForTime(track, targetSeconds);
        const primaryDecodeIdx = track.presentOrder[pair.primaryIndex]!;
        if (pair.secondaryIndex === undefined || pair.alpha <= 1e-4) {
          return acquireFromDecodeIndex(url, () => primaryDecodeIdx, signal, streamKey, mode, retainBehindUs, requiredRingFrames);
        }
        const secondaryDecodeIdx = track.presentOrder[pair.secondaryIndex]!;
        const pairRetain = Math.max(retainBehindUs, Math.ceil(pair.spanUs) + 150_000);
        const acqA = await acquireFromDecodeIndex(url, () => primaryDecodeIdx, signal, streamKey, mode, pairRetain, requiredRingFrames);
        if (!acqA) return null;
        let acqB: WebCodecsAcquiredFrame | null;
        try {
          acqB = await acquireFromDecodeIndex(url, () => secondaryDecodeIdx, signal, streamKey, mode, pairRetain, requiredRingFrames);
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
          const presentIdx = findPresentIndexForTime(track, targetSeconds, side, reconstruction);
          return track.presentOrder[presentIdx]!;
        },
        signal,
        streamKey,
        mode,
        retainBehindUs,
        requiredRingFrames,
      );
    },
    decodeAtIndex(url, presentIndex, signal, streamKey, mode = "scrub", retainBehindUs = 0, requiredRingFrames = 0) {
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
        requiredRingFrames,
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
      for (const handle of sources.values()) {
        closeDecoderOnly(handle, true, true);
      }
    },
    releaseStream(streamKey) {
      if (!streamKey) return;
      const prefix = `${streamKey}\u0000`;
      for (const [key, handle] of [...sources.entries()]) {
        if (!key.startsWith(prefix)) continue;
        closeDecoderOnly(handle);
        sources.delete(key);
      }
    },
    releaseUrl(url) {
      for (const [key, handle] of [...sources.entries()]) {
        if (handle.url !== url) continue;
        closeDecoderOnly(handle);
        sources.delete(key);
      }
      const tc = tracks.get(url);
      if (tc) {
        tc.rangeCache.length = 0;
        tc.rangeCacheBytes = 0;
        tracks.delete(url);
      }
    },
    clear() {
      for (const handle of sources.values()) {
        closeDecoderOnly(handle);
      }
      sources.clear();
      for (const tc of tracks.values()) {
        tc.rangeCache.length = 0;
        tc.rangeCacheBytes = 0;
      }
      tracks.clear();
    },
  };
}
