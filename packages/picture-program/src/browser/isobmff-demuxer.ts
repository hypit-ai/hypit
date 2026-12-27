import { fetchRange, splitTrackUrl } from "./byte-range-loader.js";

/**
 * Pure ISOBMFF / MP4 & fragmented MP4 (`moov`/`stbl`/`elst`/`colr`/`moof`/`trun`) demuxer
 * producing exact rational-tick sample tables and WebCodecs `VideoDecoderConfig` descriptors.
 */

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
  /** True on an open-GOP recovery-point sync sample followed by RASL leading pictures (`pts < key.pts`). */
  readonly openGopKey?: boolean;
  /** Preceding sync sample decode index for an open-GOP keyframe (used when pre-roll from prior GOP is required). */
  readonly prevKeyIndex?: number;
  /** True on an open-GOP RASL leading picture presenting before its anchor sync sample. */
  readonly isRasl?: boolean;
  /** Decode index of the open-GOP sync sample immediately preceding this RASL picture. */
  readonly openGopAnchorIndex?: number;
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

const INITIAL_PROBE_BYTES = 65536;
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
  const chromaSubsampling = (desc[6]! >> 1) & 0x07;
  return `vp09.${String(profile).padStart(2, "0")}.${String(level).padStart(2, "0")}.${String(bitDepth).padStart(2, "0")}.${String(chromaSubsampling).padStart(2, "0")}`;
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

function annotateOpenGopSamples(samples: WebCodecsVideoSample[]): void {
  let prevKeyIdx = 0;
  let curKeyIdx = -1;
  let curKeyPts = 0n;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    if (s.isKey) {
      if (curKeyIdx >= 0) prevKeyIdx = curKeyIdx;
      curKeyIdx = i;
      curKeyPts = s.ptsTicks;
    } else if (curKeyIdx > 0 && s.ptsTicks < curKeyPts) {
      // Open-GOP RASL leading picture presenting before its anchor sync sample:
      // depends on references from the preceding GOP, so direct seeks to this sample must
      // start at `prevKeyIdx`, while mid-stream starts at `curKeyIdx` must skip feeding it.
      const anchor = samples[curKeyIdx]!;
      if (!anchor.openGopKey) {
        samples[curKeyIdx] = { ...anchor, openGopKey: true, prevKeyIndex: prevKeyIdx };
      }
      samples[i] = { ...s, keyIndex: prevKeyIdx, isRasl: true, openGopAnchorIndex: curKeyIdx };
    }
  }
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
      headerOffset = probe.isFull ? pos : 0;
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
      const moovBytes = fetched.isFull ? fetched.bytes.subarray(contentStart, contentEnd) : fetched.bytes;
      return { moovBytes, fileSize, fullBuffer: fetched.isFull ? fetched.bytes : null, initialBytes: first.bytes };
    }
    pos += size;
  }
  return null;
}

type TrexDefaults = {
  readonly defaultSampleDescriptionIndex: number;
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
  readonly stsdIndex: number;
};

async function scanFragmentedMoofSamples(input: {
  readonly url: string;
  readonly fileSize: number;
  readonly fullBuffer: Uint8Array | null;
  readonly initialBytes: Uint8Array;
  readonly videoTrackId: number;
  readonly timescale: number;
  readonly stsdCount: number;
  readonly trex: TrexDefaults | undefined;
  readonly signal?: AbortSignal;
}): Promise<RawFragmentSample[]> {
  const rawSamples: RawFragmentSample[] = [];
  let dtsCursor = 0n;
  let lastKnownDuration = Math.max(1, Math.round(input.timescale / 30));

  const parseMoof = (moofOffset: number, moofBytes: Uint8Array): void => {
    const view = new DataView(moofBytes.buffer, moofBytes.byteOffset, moofBytes.byteLength);
    let prevTrafEndOffset = moofOffset;
    let seenAnyTraf = false;
    iterBoxes(view, 0, moofBytes.byteLength, (type, a, b) => {
      if (type !== "traf") return;
      let trackId = 0;
      let hasBaseDataOffset = false;
      let defaultBaseIsMoof = false;
      let baseDataOffset = moofOffset;
      let sampleDescIdx = input.trex?.defaultSampleDescriptionIndex ?? 1;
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
          defaultBaseIsMoof = (flags & 0x020000) !== 0;
          let cur = ta + 8;
          if ((flags & 0x000001) !== 0 && cur + 8 <= tb) {
            baseDataOffset = readUint64(view, cur);
            hasBaseDataOffset = true;
            cur += 8;
          }
          if ((flags & 0x000002) !== 0 && cur + 4 <= tb) {
            sampleDescIdx = view.getUint32(cur);
            cur += 4;
          }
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

      if (!hasBaseDataOffset) {
        baseDataOffset = (!seenAnyTraf || defaultBaseIsMoof) ? moofOffset : prevTrafEndOffset;
      }
      seenAnyTraf = true;
      let nextSampleOffset = baseDataOffset;
      const isTargetTrack = trackId === input.videoTrackId;
      if (isTargetTrack && hasTfdt) dtsCursor = tfdtTime;
      const rawStsdIndex = sampleDescIdx - 1;
      const stsdIndex = rawStsdIndex >= 0 && rawStsdIndex < input.stsdCount ? rawStsdIndex : 0;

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
          const rawCto = hasCto && cur + 4 <= tb
            ? (cur += 4, ver === 1 ? view.getInt32(cur - 4) : view.getUint32(cur - 4))
            : 0;
          const cto = ver === 0 && rawCto >= 0x80000000 ? rawCto - 0x100000000 : rawCto;
          if (isTargetTrack) {
            const hasExplicitFlags = hasSampleFlags || (i === 0 && firstSampleFlags !== null) || defaultFlags !== 0;
            const nonSync = (sFlags >>> 16) & 1;
            const dependsOn = (sFlags >>> 24) & 3;
            const isKey = rawSamples.length === 0
              || (hasExplicitFlags ? (nonSync === 0 && dependsOn !== 1) : i === 0);
            if (dur > 0) lastKnownDuration = dur;
            const durTicks = BigInt(dur > 0 ? dur : lastKnownDuration);
            if (size > 0 && sampleOffset >= 0 && sampleOffset + size <= input.fileSize) {
              rawSamples.push({
                offset: sampleOffset,
                size,
                rawDts: dtsCursor,
                rawPts: dtsCursor + BigInt(cto),
                dur: durTicks,
                isKey,
                stsdIndex,
              });
            }
            dtsCursor += durTicks;
          }
          sampleOffset += size;
        }
        nextSampleOffset = sampleOffset;
      }
      prevTrafEndOffset = nextSampleOffset;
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
      headerOffset = probe.isFull ? pos : 0;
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
        parseMoof(pos, fetched.isFull ? fetched.bytes.subarray(contentStart, contentEnd) : fetched.bytes);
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

function isPlanarHighBitDepthCodec(codec: string): boolean {
  if (codec.startsWith("vp09.") || codec.startsWith("av01.")) {
    const parts = codec.split(".");
    return Number(parts[3]) >= 10;
  }
  return false;
}

export async function parseIsobmffVideoTrack(
  url: string,
  options: { readonly preferSoftware: boolean; readonly signal?: AbortSignal },
): Promise<WebCodecsParsedTrack | null> {
  const { signal } = options;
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
            defaultSampleDescriptionIndex: view.getUint32(ma + 8),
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

  type ParsedStsdEntry = {
    readonly codec: string;
    readonly description: Uint8Array | null;
    readonly codedWidth: number;
    readonly codedHeight: number;
    readonly colorSpace: VideoColorSpaceInit | null;
  };

  type FragmentedTrackHeader = {
    readonly trackId: number;
    readonly timescale: number;
    readonly stsdEntries: readonly ParsedStsdEntry[];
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
            const rawOffset = cttsVersion === 1
              ? view.getInt32(a + 12 + i * 8)
              : view.getUint32(a + 12 + i * 8);
            const offset = cttsVersion === 0 && rawOffset >= 0x80000000
              ? rawOffset - 0x100000000
              : rawOffset;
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

    if (sampleCount <= 0 || chunkOffsets.length === 0) {
      if (trackId > 0) {
        const hdr: FragmentedTrackHeader = {
          trackId,
          timescale,
          stsdEntries,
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
    const basePtsTicks = elstMediaTime !== null && minRawPts !== null
      ? (elstMediaTime > minRawPts ? elstMediaTime : minRawPts)
      : (elstMediaTime ?? minRawPts ?? 0n);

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
    if (hasBFrames) annotateOpenGopSamples(samples);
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
      timescale: Math.max(1, hdr.timescale),
      stsdCount: hdr.stsdEntries.length,
      trex: trexByTrackId.get(hdr.trackId),
      ...(signal === undefined ? {} : { signal }),
    });
    if (rawFrag.length > 0) {
      let minRawPts: bigint | null = null;
      for (const s of rawFrag) {
        if (minRawPts === null || s.rawPts < minRawPts) minRawPts = s.rawPts;
      }
      const safeTimescale = BigInt(Math.max(1, hdr.timescale));
      const basePtsTicks = hdr.elstMediaTime !== null && minRawPts !== null
        ? (hdr.elstMediaTime > minRawPts ? hdr.elstMediaTime : minRawPts)
        : (hdr.elstMediaTime ?? minRawPts ?? 0n);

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
          stsdIndex: s.stsdIndex,
        });
      }
      if (hasBFrames) annotateOpenGopSamples(samples);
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
      const stsdConfigs: VideoDecoderConfig[] = hdr.stsdEntries.map(entry => ({
        codec: entry.codec,
        ...(entry.description !== null ? { description: entry.description } : {}),
        ...(entry.codedWidth > 0 ? { codedWidth: entry.codedWidth } : {}),
        ...(entry.codedHeight > 0 ? { codedHeight: entry.codedHeight } : {}),
        ...(entry.colorSpace !== null ? { colorSpace: entry.colorSpace } : {}),
        optimizeForLatency: !hasBFrames,
      }));
      const baseConfig = stsdConfigs[0]!;
      candidate = { timescale: safeTimescale, config: baseConfig, stsdConfigs, samples, presentOrder, hasBFrames, reorderDepth, durationUs };
    }
  }

  if (candidate === null) return null;

  const chosen: ParsedCandidate = candidate;
  // 10/12-bit VP9 & AV1 must prefer Chromium's deterministic software decoder (`libvpx` / `dav1d`)
  // so `VideoFrame.format` exposes exact planar `I420P10`/`I420P12` integer samples rather than
  // opaque OS hardware surfaces (`format === null`) that destructively SDR-tonemap PQ/HLG.
  const preferSoftware = options.preferSoftware || isPlanarHighBitDepthCodec(chosen.config.codec);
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
