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
  readonly durationUs: number;
};

type ByteRangeChunk = {
  readonly start: number;
  readonly end: number;
  readonly bytes: Uint8Array;
};

type DecodedRingEntry = {
  readonly ptsUs: number;
  readonly frame: VideoFrame;
};

type FrameWaiter = {
  readonly targetPtsUs: number;
  readonly toleranceUs: number;
  readonly resolve: (frame: VideoFrame) => void;
  readonly reject: (reason: unknown) => void;
};

type TrackCache = {
  readonly url: string;
  trackPromise: Promise<WebCodecsParsedTrack | null>;
  track: WebCodecsParsedTrack | null;
  unsupported: boolean;
  readonly rangeCache: ByteRangeChunk[];
  rangeCacheBytes: number;
};

type SourceHandle = {
  readonly key: string;
  readonly url: string;
  readonly trackCache: TrackCache;
  decoder: VideoDecoder | null;
  streamStartIndex: number;
  lastFedDecodeIndex: number;
  needsKey: boolean;
  decoderError: unknown;
  serial: Promise<void>;
  readonly ring: Map<number, DecodedRingEntry>;
  readonly waiters: Set<FrameWaiter>;
  readonly progressListeners: Set<() => void>;
};

export type WebCodecsVideoPoolDeps = {
  readonly waitForFrame: <T>(promise: Promise<T>, signal?: AbortSignal) => Promise<T>;
  readonly presentExternalFrame?: (source: CanvasImageSource, density: number) => boolean;
};

export type WebCodecsAcquiredFrame = {
  readonly frame: VideoFrame;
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
    reconstruction: "sided" | "nearest",
    signal?: AbortSignal,
    streamKey?: string,
  ): Promise<WebCodecsAcquiredFrame | null>;
  decodeAtIndex(
    url: string,
    presentIndex: number,
    signal?: AbortSignal,
    streamKey?: string,
  ): Promise<WebCodecsAcquiredFrame | null>;
  presentAtIndex(
    url: string,
    presentIndex: number,
    density: number,
    signal?: AbortSignal,
  ): Promise<boolean>;
  releaseUrl(url: string): void;
  clear(): void;
};

/**
 * Unified self-contained browser ISO BMFF (MP4/MOV) Range-streaming demuxer + hardware WebCodecs VideoDecoder pool.
 * Shared identically by Export (Headless Chromium) and Interactive Preview (Studio).
 * Must remain free of outer module-level runtime captures so it can be embedded directly in programme documents.
 */
export function createWebCodecsVideoPool(deps: WebCodecsVideoPoolDeps): WebCodecsVideoPool {
  const MAX_ACTIVE_DECODERS = 6;
  const MAX_RING_FRAMES = 64;
  const DECODER_QUEUE_HIGH_WATER = 8;
  const MAX_AHEAD_PACKETS = MAX_RING_FRAMES - DECODER_QUEUE_HIGH_WATER;
  const MAX_RANGE_CACHE_BYTES = 8 * 1024 * 1024;
  const INITIAL_PROBE_BYTES = 65536;
  const GOP_READ_BYTES = 1024 * 1024;

  const supported = typeof VideoDecoder === "function" && typeof EncodedVideoChunk === "function";
  const tracks = new Map<string, TrackCache>();
  const sources = new Map<string, SourceHandle>();
  const activeDecoders = new Set<SourceHandle>();

  const hex2 = (v: number): string => (v & 0xff).toString(16).padStart(2, "0");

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
    fn: (type: string, contentStart: number, boxEnd: number) => void,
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
      fn(type, pos + header, pos + size);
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
      return found ? { moovBytes: found, fileSize, fullBuffer } : null;
    }

    let pos = 0;
    let guard = 0;
    while (pos + 8 <= fileSize && guard < 128) {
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
          return { moovBytes: first.bytes.subarray(contentStart, contentEnd), fileSize, fullBuffer: null };
        }
        const fetched = await fetchRange(url, contentStart, contentEnd - 1, signal);
        return { moovBytes: fetched.bytes, fileSize, fullBuffer: null };
      }
      pos += size;
    }
    return null;
  }

  async function parseTrack(url: string, signal?: AbortSignal): Promise<WebCodecsParsedTrack | null> {
    if (!supported) return null;
    const loaded = await loadMoovBox(url, signal);
    if (!loaded) return null;

    const bytes = loaded.moovBytes;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let movieTimescale = 1000;
    iterBoxes(view, 0, bytes.byteLength, (type, a, b) => {
      if (type === "mvhd" && a + 16 <= b) {
        const ver = view.getUint8(a);
        movieTimescale = ver === 1 ? (a + 24 <= b ? view.getUint32(a + 20) : 1000) : view.getUint32(a + 12);
      }
    });

    let candidate: {
      config: VideoDecoderConfig;
      samples: WebCodecsVideoSample[];
      presentOrder: number[];
      hasBFrames: boolean;
      durationUs: number;
    } | null = null;

    const parseTrak = (tStart: number, tEnd: number): void => {
      let timescale = 90_000;
      let isVideo = false;
      let codec: string | null = null;
      let description: Uint8Array | null = null;
      let codedWidth = 0;
      let codedHeight = 0;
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
        if (type === "mdia") parseMdia(a, b);
        else if (type === "edts") parseEdts(a, b);
      });
      if (!isVideo || !codec || sampleCount <= 0 || chunkOffsets.length === 0) return;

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
      const firstPts = samples[presentOrder[0]!]!.ptsUs;
      const lastSample = samples[presentOrder[presentOrder.length - 1]!]!;
      const durationUs = Math.max(1, (lastSample.ptsUs - firstPts) + lastSample.durationUs);
      const baseConfig: VideoDecoderConfig = {
        codec,
        ...(description !== null ? { description } : {}),
        ...(codedWidth > 0 ? { codedWidth } : {}),
        ...(codedHeight > 0 ? { codedHeight } : {}),
        optimizeForLatency: !hasBFrames,
      };
      candidate = { config: baseConfig, samples, presentOrder, hasBFrames, durationUs };
    };

    iterBoxes(view, 0, bytes.byteLength, (type, a, b) => {
      if (type === "trak" && candidate === null) parseTrak(a, b);
    });
    if (candidate === null) return null;

    const chosen: {
      config: VideoDecoderConfig;
      samples: WebCodecsVideoSample[];
      presentOrder: number[];
      hasBFrames: boolean;
      durationUs: number;
    } = candidate;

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
      durationUs: chosen.durationUs,
    };
  }

  function clearRing(handle: SourceHandle): void {
    for (const entry of handle.ring.values()) {
      try { entry.frame.close(); } catch { /* ignore */ }
    }
    handle.ring.clear();
  }

  function putRingFrame(handle: SourceHandle, frame: VideoFrame): void {
    const ptsUs = frame.timestamp;
    const existing = handle.ring.get(ptsUs);
    if (existing) {
      if (existing.frame !== frame) {
        try { existing.frame.close(); } catch { /* ignore */ }
      }
      handle.ring.delete(ptsUs);
    }
    handle.ring.set(ptsUs, { ptsUs, frame });
    while (handle.ring.size > MAX_RING_FRAMES) {
      const oldestKey = handle.ring.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = handle.ring.get(oldestKey);
      handle.ring.delete(oldestKey);
      if (oldest) {
        try { oldest.frame.close(); } catch { /* ignore */ }
      }
    }
  }

  function findInRing(handle: SourceHandle, targetPtsUs: number, toleranceUs: number): VideoFrame | null {
    const exact = handle.ring.get(targetPtsUs);
    if (exact) {
      handle.ring.delete(targetPtsUs);
      handle.ring.set(targetPtsUs, exact);
      return exact.frame;
    }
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

  function closeDecoderOnly(handle: SourceHandle): void {
    activeDecoders.delete(handle);
    if (handle.decoder) {
      handle.decoder.ondequeue = null;
      try { handle.decoder.close(); } catch { /* ignore */ }
      handle.decoder = null;
    }
    for (const waiter of handle.waiters) {
      waiter.reject(new DOMException("Decoder closed.", "AbortError"));
    }
    handle.waiters.clear();
    handle.progressListeners.clear();
    clearRing(handle);
    handle.streamStartIndex = -1;
    handle.lastFedDecodeIndex = -1;
    handle.needsKey = true;
    handle.decoderError = null;
  }

  function notifyProgress(handle: SourceHandle): void {
    for (const listener of [...handle.progressListeners]) {
      try { listener(); } catch { /* ignore */ }
    }
  }

  function evictIdleDecoders(keep: SourceHandle): void {
    if (activeDecoders.size <= MAX_ACTIVE_DECODERS) return;
    for (const handle of activeDecoders) {
      if (activeDecoders.size <= MAX_ACTIVE_DECODERS) break;
      if (handle === keep || handle.waiters.size > 0) continue;
      closeDecoderOnly(handle);
    }
  }

  function ensureDecoder(handle: SourceHandle, track: WebCodecsParsedTrack): VideoDecoder {
    if (handle.decoder && handle.decoder.state === "configured" && !handle.decoderError) {
      activeDecoders.delete(handle);
      activeDecoders.add(handle);
      return handle.decoder;
    }
    closeDecoderOnly(handle);
    const dec = new VideoDecoder({
      output(frame) {
        putRingFrame(handle, frame);
        for (const waiter of [...handle.waiters]) {
          if (Math.abs(frame.timestamp - waiter.targetPtsUs) <= waiter.toleranceUs) {
            handle.waiters.delete(waiter);
            waiter.resolve(frame);
          }
        }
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
    handle.decoder = dec;
    handle.streamStartIndex = -1;
    handle.lastFedDecodeIndex = -1;
    handle.needsKey = true;
    activeDecoders.add(handle);
    evictIdleDecoders(handle);
    return dec;
  }

  async function readSampleBytes(
    handle: SourceHandle,
    track: WebCodecsParsedTrack,
    startIndex: number,
    endIndex: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array[]> {
    const first = track.samples[startIndex]!;
    const last = track.samples[endIndex]!;
    if (track.fullBuffer !== null) {
      const out: Uint8Array[] = [];
      for (let i = startIndex; i <= endIndex; i++) {
        const s = track.samples[i]!;
        out.push(track.fullBuffer.subarray(s.offset, s.offset + s.size));
      }
      return out;
    }

    const reqStart = first.offset;
    const reqEnd = last.offset + last.size;
    // Check if our shared URL range cache already covers [reqStart, reqEnd).
    const tc = handle.trackCache;
    let covering: ByteRangeChunk | undefined;
    for (const chunk of tc.rangeCache) {
      if (chunk.start <= reqStart && chunk.end >= reqEnd) {
        covering = chunk;
        break;
      }
    }
    if (!covering) {
      const fetchEnd = Math.min(track.fileSize - 1, Math.max(reqEnd - 1, reqStart + GOP_READ_BYTES - 1));
      const fetched = await fetchRange(track.url, reqStart, fetchEnd, signal);
      const chunkStart = fetched.isFull ? 0 : reqStart;
      covering = {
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

  async function decodeDecodeIndex(
    handle: SourceHandle,
    track: WebCodecsParsedTrack,
    targetDecodeIndex: number,
    signal?: AbortSignal,
  ): Promise<VideoFrame> {
    signal?.throwIfAborted();
    const target = track.samples[targetDecodeIndex]!;
    const toleranceUs = Math.max(1000, Math.floor(target.durationUs * 0.4));

    const cached = findInRing(handle, target.ptsUs, toleranceUs);
    if (cached) return cached;

    const dec = ensureDecoder(handle, track);
    const canContinue = !handle.needsKey
      && handle.streamStartIndex >= 0
      && targetDecodeIndex >= handle.streamStartIndex
      && targetDecodeIndex <= handle.lastFedDecodeIndex + 96
      && (handle.lastFedDecodeIndex - targetDecodeIndex) < MAX_RING_FRAMES;

    if (!canContinue) {
      if (handle.lastFedDecodeIndex >= 0 || handle.needsKey) {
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
    }

    const activeDec = ensureDecoder(handle, track);

    let waiter: FrameWaiter | undefined;
    let done = false;
    let flushed = false;
    let pumping = false;
    let pumpRequested = false;

    const framePromise = new Promise<VideoFrame>((resolve, reject) => {
      waiter = {
        targetPtsUs: target.ptsUs,
        toleranceUs,
        resolve(frame) {
          done = true;
          resolve(frame);
        },
        reject(reason) {
          done = true;
          reject(reason);
        },
      };
      handle.waiters.add(waiter);
    });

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
      }
    };

    const requestFlush = () => {
      if (flushed || done || activeDec.state !== "configured") return;
      flushed = true;
      handle.needsKey = true;
      void activeDec.flush().catch(() => undefined);
    };

    // Pure backpressure/event-driven feeder: feeds packets whenever `decodeQueueSize` has room
    // and wakes immediately on `ondequeue` / `output`, adapting automatically to any hardware
    // reorder queue or many-core software decoder thread buffer without magic lookahead numbers or timers.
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
                waiter.resolve(found);
              }
              return;
            }
            if (handle.lastFedDecodeIndex >= track.samples.length - 1) {
              requestFlush();
              return;
            }
            if (handle.lastFedDecodeIndex - targetDecodeIndex >= MAX_AHEAD_PACKETS) {
              requestFlush();
              return;
            }
            const queueRoom = DECODER_QUEUE_HIGH_WATER - activeDec.decodeQueueSize;
            if (queueRoom <= 0) {
              // Decoder queue is full; native `ondequeue` / `output` will wake `pump` immediately.
              break;
            }
            const nextStart = handle.lastFedDecodeIndex + 1;
            const batchSize = handle.lastFedDecodeIndex < targetDecodeIndex
              ? Math.min(targetDecodeIndex - handle.lastFedDecodeIndex, Math.max(queueRoom, 8))
              : Math.min(queueRoom, MAX_AHEAD_PACKETS - (handle.lastFedDecodeIndex - targetDecodeIndex));
            const nextEnd = Math.min(track.samples.length - 1, nextStart + Math.max(1, batchSize) - 1);
            const chunks = await readSampleBytes(handle, track, nextStart, nextEnd, signal);
            if (done || flushed || signal?.aborted || activeDec.state !== "configured") return;
            feedRange(nextStart, nextEnd, chunks);
            if (handle.lastFedDecodeIndex >= track.samples.length - 1) {
              requestFlush();
              return;
            }
            if (activeDec.decodeQueueSize >= DECODER_QUEUE_HIGH_WATER) {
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
        void pump();
      }
    };
    handle.progressListeners.add(onProgress);
    void pump();

    try {
      const frame = await deps.waitForFrame(framePromise, signal);
      return frame;
    } catch (error) {
      if (waiter) handle.waiters.delete(waiter);
      if (!signal?.aborted) closeDecoderOnly(handle);
      throw error;
    } finally {
      done = true;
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
      decoderError: null,
      serial: Promise.resolve(),
      ring: new Map(),
      waiters: new Set(),
      progressListeners: new Set(),
    };
    sources.set(key, created);
    return created;
  }

  async function acquireFromDecodeIndex(
    url: string,
    getDecodeIndex: (track: WebCodecsParsedTrack) => number,
    signal?: AbortSignal,
    streamKey?: string,
  ): Promise<WebCodecsAcquiredFrame | null> {
    if (!supported || !url) return null;
    const handle = getOrCreateSource(url, streamKey);
    if (handle.trackCache.unsupported) return null;
    const track = await deps.waitForFrame(handle.trackCache.trackPromise, signal);
    signal?.throwIfAborted();
    if (!track) return null;
    const decodeIdx = Math.max(0, Math.min(track.samples.length - 1, getDecodeIndex(track)));
    const op = handle.serial.then(async () => {
      let ringFrame: VideoFrame;
      try {
        ringFrame = await decodeDecodeIndex(handle, track, decodeIdx, signal);
      } catch (error) {
        if (signal?.aborted || track.hardwareAcceleration !== "prefer-hardware") throw error;
        // Runtime hardware VideoDecoder failure (common on Windows MediaFoundation/D3D11):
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
        closeDecoderOnly(handle);
        ringFrame = await decodeDecodeIndex(handle, track, decodeIdx, signal);
      }
      // Clone for caller ownership so ring eviction never invalidates an in-flight WebGL upload.
      const cloned = ringFrame.clone();
      return cloned;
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
      getOrCreateTrack(url);
    },
    decodeAtTime(url, targetSeconds, side, reconstruction, signal, streamKey) {
      return acquireFromDecodeIndex(
        url,
        (track) => {
          const presentIdx = findPresentIndexForTime(track, targetSeconds, side, reconstruction);
          return track.presentOrder[presentIdx]!;
        },
        signal,
        streamKey,
      );
    },
    decodeAtIndex(url, presentIndex, signal, streamKey) {
      return acquireFromDecodeIndex(
        url,
        (track) => {
          const clamped = Math.max(0, Math.min(track.presentOrder.length - 1, presentIndex));
          return track.presentOrder[clamped]!;
        },
        signal,
        streamKey,
      );
    },
    async presentAtIndex(url, presentIndex, density, signal) {
      if (!deps.presentExternalFrame) return false;
      const acquired = await this.decodeAtIndex(url, presentIndex, signal);
      if (!acquired) return false;
      try {
        signal?.throwIfAborted();
        return deps.presentExternalFrame(acquired.frame, density);
      } finally {
        acquired.release();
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
