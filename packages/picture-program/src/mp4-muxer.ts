import type { PictureFrameRate, PictureOutputColorimetry } from "./types.js";

/**
 * Zero-dependency, DOM-free ISO-BMFF (MP4) muxer and H.264/AAC bitstream utilities.
 *
 * Shared identically by Dedicated Web Workers (W5a OPFS segment caching), Studio browser
 * local-download muxing (W5c zero-video-upload streaming to `FileSystemWritableFileStream`),
 * and Node verification tools.
 *
 * Guarantees:
 * - Exact rational video timescale (`mdhd` / `stts`) with zero floating-point drift;
 * - Explicit BT.709 `colr` (`nclx`) + `pasp` (1:1) metadata matching FFmpeg/QuickTime;
 * - 64-bit `co64` chunk offsets and 64-bit `mdat` sizing (supports >4 GiB streaming files);
 * - Multi-`stsd` `avc1` sample descriptions for lossless splicing across segments;
 * - Both `faststart` (in-memory `ftyp + moov + mdat`) and O(1)-RAM streaming (`ftyp + mdat + moov`).
 */

export type Mp4MuxerStreamingSink = {
  /** Append sequential bytes to the end of the output file. */
  write(chunk: Uint8Array): void | Promise<void>;
  /** Overwrite bytes at an absolute file offset (used to patch the 64-bit `mdat` box size). */
  patch(position: number, chunk: Uint8Array): void | Promise<void>;
  /** Optional flush/close hook invoked after `finalize()` writes `moov`. */
  close?(): void | Promise<void>;
};

export type Mp4MuxerVideoConfig = {
  readonly width: number;
  readonly height: number;
  readonly frameRate: PictureFrameRate;
  /** Optional initial `avcC` decoder configuration record (extracted automatically from Annex-B SPS/PPS if omitted). */
  readonly avcC?: Uint8Array;
  readonly colorimetry?: PictureOutputColorimetry;
};

export type Mp4MuxerAudioConfig = {
  readonly sampleRate: number;
  readonly channels: number;
  /** 2-byte (or longer) MPEG-4 AudioSpecificConfig (derived automatically if omitted). */
  readonly audioSpecificConfig?: Uint8Array;
  /** Audio object type when deriving `audioSpecificConfig` (defaults to 2 = AAC-LC). */
  readonly objectType?: number;
  /** Samples per AAC access unit (defaults to 1024 for AAC-LC). */
  readonly samplesPerFrame?: number;
};

export type Mp4MuxerOptions = {
  readonly video: Mp4MuxerVideoConfig;
  readonly audio?: Mp4MuxerAudioConfig;
  /**
   * Output layout:
   * - `"faststart"` (default when no `sink` is given): buffers chunks in memory and emits `ftyp + moov + mdat`.
   * - `"streaming"` (requires `sink`): streams `mdat` payloads immediately with O(1) RAM, patches the
   *   64-bit `mdat` size on finalize, and appends `moov` at EOF.
   */
  readonly layout?: "faststart" | "streaming";
  readonly sink?: Mp4MuxerStreamingSink;
};

export type AnnexBFrameAvcc = {
  readonly avccData: Uint8Array;
  readonly sps: readonly Uint8Array[];
  readonly pps: readonly Uint8Array[];
  readonly isKey: boolean;
};

export type ParsedAdtsStream = {
  readonly sampleRate: number;
  readonly channels: number;
  readonly objectType: number;
  readonly audioSpecificConfig: Uint8Array;
  readonly frames: readonly Uint8Array[];
};

export type ExtractedMp4H264Sample = {
  readonly offset: number;
  readonly size: number;
  readonly durationTicks: number;
  readonly compositionOffsetTicks: number;
  readonly isKey: boolean;
  readonly descIndex: number;
};

export type ExtractedMp4H264Track = {
  readonly width: number;
  readonly height: number;
  readonly timescale: number;
  readonly avcCList: readonly Uint8Array[];
  readonly colorimetryList: readonly (PictureOutputColorimetry | undefined)[];
  readonly samples: readonly ExtractedMp4H264Sample[];
};

const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050,
  16000, 12000, 11025, 8000, 7350,
] as const;

const HIGH_PROFILES = new Set([100, 110, 122, 144, 244]);

// ---------------------------------------------------------------------------
// Low-level Big-Endian & ISO-BMFF Box Builders
// ---------------------------------------------------------------------------

function asciiBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    out[i] = text.charCodeAt(i) & 0xff;
  }
  return out;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (let i = 0; i < parts.length; i += 1) total += parts[i]!.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function writeU16(view: DataView, offset: number, value: number): void {
  view.setUint16(offset, value >>> 0, false);
}

function writeU32(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value >>> 0, false);
}

function writeI32(view: DataView, offset: number, value: number): void {
  view.setInt32(offset, value | 0, false);
}

function writeU64(view: DataView, offset: number, value: number): void {
  const hi = Math.floor(value / 0x100000000);
  const lo = value >>> 0;
  view.setUint32(offset, hi >>> 0, false);
  view.setUint32(offset + 4, lo, false);
}

function box(type: string, ...parts: readonly Uint8Array[]): Uint8Array {
  let payloadLen = 0;
  for (let i = 0; i < parts.length; i += 1) payloadLen += parts[i]!.byteLength;
  const total = 8 + payloadLen;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  writeU32(view, 0, total);
  out[4] = type.charCodeAt(0) & 0xff;
  out[5] = type.charCodeAt(1) & 0xff;
  out[6] = type.charCodeAt(2) & 0xff;
  out[7] = type.charCodeAt(3) & 0xff;
  let offset = 8;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function fullBox(type: string, version: number, flags: number, ...parts: readonly Uint8Array[]): Uint8Array {
  const header = new Uint8Array(4);
  header[0] = version & 0xff;
  header[1] = (flags >>> 16) & 0xff;
  header[2] = (flags >>> 8) & 0xff;
  header[3] = flags & 0xff;
  return box(type, header, ...parts);
}

function buildFtyp(): Uint8Array {
  const body = new Uint8Array(20);
  const view = new DataView(body.buffer);
  body.set(asciiBytes("isom"), 0);
  writeU32(view, 4, 512);
  body.set(asciiBytes("isom"), 8);
  body.set(asciiBytes("iso2"), 12);
  body.set(asciiBytes("avc1"), 16);
  return box("ftyp", body, asciiBytes("mp41"));
}

function buildColr(colorimetry?: PictureOutputColorimetry): Uint8Array {
  // Always tag BT.709 primaries / transfer / matrix per Hypit's unified SDR BT.709 contract
  // unless an explicit bt601 matrix or full range was reported by the hardware encoder.
  const primaries = 1; // bt709
  const transfer = colorimetry?.transfer === "srgb" ? 13 : 1; // iec61966-2-1 vs bt709
  const matrix = colorimetry?.matrix === "bt601" ? 6 : 1; // smpte170m vs bt709
  const fullRange = colorimetry?.range === "full" ? 0x80 : 0x00;

  const body = new Uint8Array(11);
  const view = new DataView(body.buffer);
  body.set(asciiBytes("nclx"), 0);
  writeU16(view, 4, primaries);
  writeU16(view, 6, transfer);
  writeU16(view, 8, matrix);
  body[10] = fullRange;
  return box("colr", body);
}

function buildPasp(): Uint8Array {
  const body = new Uint8Array(8);
  const view = new DataView(body.buffer);
  writeU32(view, 0, 1);
  writeU32(view, 4, 1);
  return box("pasp", body);
}

// ---------------------------------------------------------------------------
// H.264 Annex-B / AVCC Bitstream Helpers
// ---------------------------------------------------------------------------

function parseH264SpsChromaAndBitDepth(sps: Uint8Array): {
  readonly chromaFormatIdc: number;
  readonly bitDepthLumaMinus8: number;
  readonly bitDepthChromaMinus8: number;
} {
  const fallback = { chromaFormatIdc: 1, bitDepthLumaMinus8: 0, bitDepthChromaMinus8: 0 };
  if (sps.byteLength < 5) return fallback;
  const rbsp: number[] = [];
  for (let i = 4; i < sps.byteLength; i += 1) {
    if (i >= 6 && sps[i - 2] === 0 && sps[i - 1] === 0 && sps[i] === 3) continue;
    rbsp.push(sps[i]!);
  }
  let bitPos = 0;
  const totalBits = rbsp.length * 8;
  const readBit = (): number | undefined => {
    if (bitPos >= totalBits) return undefined;
    const bit = (rbsp[bitPos >> 3]! >> (7 - (bitPos & 7))) & 1;
    bitPos += 1;
    return bit;
  };
  const readUe = (): number | undefined => {
    let zeros = 0;
    while (true) {
      const b = readBit();
      if (b === undefined || zeros > 30) return undefined;
      if (b === 1) break;
      zeros += 1;
    }
    let val = 0;
    for (let i = 0; i < zeros; i += 1) {
      const b = readBit();
      if (b === undefined) return undefined;
      val = (val << 1) | b;
    }
    return ((1 << zeros) - 1) + val;
  };
  if (readUe() === undefined) return fallback; // seq_parameter_set_id
  const chromaFormatIdc = readUe();
  if (chromaFormatIdc === undefined || chromaFormatIdc > 3) return fallback;
  if (chromaFormatIdc === 3 && readBit() === undefined) return fallback; // separate_colour_plane_flag
  const bitDepthLumaMinus8 = readUe();
  const bitDepthChromaMinus8 = readUe();
  if (bitDepthLumaMinus8 === undefined || bitDepthChromaMinus8 === undefined
    || bitDepthLumaMinus8 > 6 || bitDepthChromaMinus8 > 6) {
    return fallback;
  }
  return { chromaFormatIdc, bitDepthLumaMinus8, bitDepthChromaMinus8 };
}

function parseColrBox(bytes: Uint8Array, start: number, end: number): PictureOutputColorimetry | undefined {
  if (end - start < 11) return undefined;
  if (readFourcc(bytes, start) !== "nclx") return undefined;
  const transferCode = (bytes[start + 6]! << 8) | bytes[start + 7]!;
  const matrixCode = (bytes[start + 8]! << 8) | bytes[start + 9]!;
  const fullRangeFlag = (bytes[start + 10]! & 0x80) !== 0;
  return {
    primaries: "bt709",
    transfer: transferCode === 13 ? "srgb" : "bt709",
    matrix: matrixCode === 5 || matrixCode === 6 ? "bt601" : "bt709",
    range: fullRangeFlag ? "full" : "limited",
    bitDepth: 8,
  };
}

function colorimetryEqual(a: PictureOutputColorimetry | undefined, b: PictureOutputColorimetry | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return a.primaries === b.primaries
    && a.transfer === b.transfer
    && a.matrix === b.matrix
    && a.range === b.range
    && a.bitDepth === b.bitDepth;
}

/** Build an ISO 14496-15 `AVCDecoderConfigurationRecord` (`avcC` payload) from SPS and PPS NAL units. */
export function buildAvcDecoderConfigRecord(
  spsList: readonly Uint8Array[],
  ppsList: readonly Uint8Array[],
): Uint8Array {
  if (spsList.length === 0 || ppsList.length === 0) {
    throw new Error("Cannot build avcC record without at least one SPS and one PPS NAL unit.");
  }
  const firstSps = spsList[0]!;
  if (firstSps.byteLength < 4) {
    throw new Error("Invalid H.264 SPS NAL unit (too short).");
  }
  const profileIdc = firstSps[1]!;
  const profileCompat = firstSps[2]!;
  const levelIdc = firstSps[3]!;
  const needsHighExt = HIGH_PROFILES.has(profileIdc);

  let size = 7 + (needsHighExt ? 4 : 0);
  for (const sps of spsList) size += 2 + sps.byteLength;
  for (const pps of ppsList) size += 2 + pps.byteLength;

  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  let pos = 0;
  out[pos++] = 1; // configurationVersion
  out[pos++] = profileIdc;
  out[pos++] = profileCompat;
  out[pos++] = levelIdc;
  out[pos++] = 0xff; // 6 reserved '1' bits + lengthSizeMinusOne (3 -> 4-byte lengths)
  out[pos++] = 0xe0 | (spsList.length & 0x1f);
  for (const sps of spsList) {
    writeU16(view, pos, sps.byteLength);
    pos += 2;
    out.set(sps, pos);
    pos += sps.byteLength;
  }
  out[pos++] = ppsList.length & 0xff;
  for (const pps of ppsList) {
    writeU16(view, pos, pps.byteLength);
    pos += 2;
    out.set(pps, pos);
    pos += pps.byteLength;
  }
  if (needsHighExt) {
    const ext = parseH264SpsChromaAndBitDepth(firstSps);
    out[pos++] = 0xfc | (ext.chromaFormatIdc & 0x03);
    out[pos++] = 0xf8 | (ext.bitDepthLumaMinus8 & 0x07);
    out[pos++] = 0xf8 | (ext.bitDepthChromaMinus8 & 0x07);
    out[pos++] = 0x00; // numOfSequenceParameterSetExt = 0
  }
  return out;
}

/** Split an Annex-B byte buffer into raw NAL units (start codes stripped). */
export function splitAnnexBNalUnits(bytes: Uint8Array): Uint8Array[] {
  const nals: Uint8Array[] = [];
  const len = bytes.byteLength;
  let i = 0;
  let nalStart = -1;

  while (i < len) {
    let scLen = 0;
    if (i + 2 < len && bytes[i] === 0 && bytes[i + 1] === 0) {
      if (bytes[i + 2] === 1) {
        scLen = 3;
      } else if (i + 3 < len && bytes[i + 2] === 0 && bytes[i + 3] === 1) {
        scLen = 4;
      }
    }
    if (scLen > 0) {
      if (nalStart >= 0 && i > nalStart) {
        let end = i;
        while (end > nalStart && bytes[end - 1] === 0) end -= 1;
        if (end > nalStart) nals.push(bytes.subarray(nalStart, end));
      }
      i += scLen;
      nalStart = i;
    } else {
      i += 1;
    }
  }
  if (nalStart >= 0 && len > nalStart) {
    let end = len;
    while (end > nalStart && bytes[end - 1] === 0) end -= 1;
    if (end > nalStart) nals.push(bytes.subarray(nalStart, end));
  }
  return nals;
}

function packLengthPrefixedNals(nals: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (let i = 0; i < nals.length; i += 1) total += 4 + nals[i]!.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let pos = 0;
  for (let i = 0; i < nals.length; i += 1) {
    const nal = nals[i]!;
    writeU32(view, pos, nal.byteLength);
    pos += 4;
    out.set(nal, pos);
    pos += nal.byteLength;
  }
  return out;
}

/**
 * Convert a single Annex-B encoded H.264 access unit into 4-byte length-prefixed AVCC bytes,
 * extracting SPS/PPS NAL units for `avcC` and stripping AUD/SPS/PPS from the sample payload.
 */
export function annexBFrameToAvcc(annexB: Uint8Array): AnnexBFrameAvcc {
  const nals = splitAnnexBNalUnits(annexB);
  const sps: Uint8Array[] = [];
  const pps: Uint8Array[] = [];
  const sampleNals: Uint8Array[] = [];
  let isKey = false;
  for (const nal of nals) {
    if (nal.byteLength === 0) continue;
    const nalType = nal[0]! & 0x1f;
    if (nalType === 7) {
      sps.push(nal);
    } else if (nalType === 8) {
      pps.push(nal);
    } else if (nalType === 9) {
      // AUD is Annex-B framing only; omit from MP4 avc1 sample payload.
      continue;
    } else {
      if (nalType === 5) isKey = true;
      sampleNals.push(nal);
    }
  }
  return {
    avccData: packLengthPrefixedNals(sampleNals),
    sps,
    pps,
    isKey,
  };
}

/**
 * Split a concatenated multi-frame H.264 Annex-B elementary stream into individual AVCC frames
 * plus extracted SPS/PPS lists.
 */
export function splitAnnexBStreamToAvccFrames(annexB: Uint8Array): {
  readonly frames: readonly { readonly avccData: Uint8Array; readonly isKey: boolean }[];
  readonly sps: readonly Uint8Array[];
  readonly pps: readonly Uint8Array[];
} {
  const nals = splitAnnexBNalUnits(annexB);
  const sps: Uint8Array[] = [];
  const pps: Uint8Array[] = [];
  const frames: { readonly avccData: Uint8Array; readonly isKey: boolean }[] = [];

  let currentNals: Uint8Array[] = [];
  let currentHasVcl = false;
  let currentIsKey = false;

  const flushFrame = () => {
    if (!currentHasVcl || currentNals.length === 0) return;
    frames.push({
      avccData: packLengthPrefixedNals(currentNals),
      isKey: currentIsKey,
    });
    currentNals = [];
    currentHasVcl = false;
    currentIsKey = false;
  };

  for (const nal of nals) {
    if (nal.byteLength === 0) continue;
    const nalType = nal[0]! & 0x1f;
    if (nalType === 9) {
      // Access Unit Delimiter always starts a new frame.
      flushFrame();
      continue;
    }
    if (nalType === 7) {
      if (currentHasVcl) flushFrame();
      if (!sps.some((existing) => bytesEqual(existing, nal))) sps.push(nal);
      continue;
    }
    if (nalType === 8) {
      if (currentHasVcl) flushFrame();
      if (!pps.some((existing) => bytesEqual(existing, nal))) pps.push(nal);
      continue;
    }
    if (nalType === 6) {
      if (currentHasVcl) flushFrame();
      currentNals.push(nal);
      continue;
    }
    const isVcl = nalType >= 1 && nalType <= 5;
    if (isVcl) {
      // In H.264 slice headers, Exp-Golomb first_mb_in_slice == 0 starts with MSB 1 (0x80).
      const startsNewPicture = nal.byteLength > 1 && (nal[1]! & 0x80) !== 0;
      if (currentHasVcl && startsNewPicture) {
        flushFrame();
      }
      if (nalType === 5) currentIsKey = true;
      currentHasVcl = true;
      currentNals.push(nal);
    } else {
      currentNals.push(nal);
    }
  }
  flushFrame();
  return { frames, sps, pps };
}

// ---------------------------------------------------------------------------
// AAC ADTS Bitstream Helpers
// ---------------------------------------------------------------------------

/** Build a 2-byte MPEG-4 AudioSpecificConfig for AAC-LC/Main/SSR. */
export function buildAacAudioSpecificConfig(
  sampleRate: number,
  channels: number,
  objectType = 2,
): Uint8Array {
  const freqIdx = AAC_SAMPLE_RATES.indexOf(sampleRate as (typeof AAC_SAMPLE_RATES)[number]);
  if (freqIdx < 0) {
    throw new Error(`Unsupported AAC sample rate ${sampleRate} Hz.`);
  }
  const ch = Math.max(1, Math.min(7, channels));
  const value = ((objectType & 0x1f) << 11) | ((freqIdx & 0x0f) << 7) | ((ch & 0x0f) << 3);
  return new Uint8Array([(value >>> 8) & 0xff, value & 0xff]);
}

/** Parse an ADTS `.aac` stream into raw AAC frames + MPEG-4 AudioSpecificConfig. */
export function parseAdtsStream(adts: Uint8Array): ParsedAdtsStream {
  const frames: Uint8Array[] = [];
  let sampleRate = 48000;
  let channels = 2;
  let objectType = 2;
  let offset = 0;

  while (offset + 7 <= adts.byteLength) {
    if (adts[offset] !== 0xff || (adts[offset + 1]! & 0xf0) !== 0xf0) {
      offset += 1;
      continue;
    }
    const protectionAbsent = (adts[offset + 1]! & 0x01) !== 0;
    const headerLen = protectionAbsent ? 7 : 9;
    const profileMinus1 = (adts[offset + 2]! >>> 6) & 0x03;
    const freqIdx = (adts[offset + 2]! >>> 2) & 0x0f;
    const ch = ((adts[offset + 2]! & 0x01) << 2) | ((adts[offset + 3]! >>> 6) & 0x03);
    const frameLength =
      ((adts[offset + 3]! & 0x03) << 11)
      | (adts[offset + 4]! << 3)
      | ((adts[offset + 5]! >>> 5) & 0x07);
    if (frameLength < headerLen || offset + frameLength > adts.byteLength) {
      break;
    }
    if (frames.length === 0) {
      objectType = profileMinus1 + 1;
      sampleRate = AAC_SAMPLE_RATES[freqIdx] ?? 48000;
      channels = ch > 0 ? ch : 2;
    }
    frames.push(adts.subarray(offset + headerLen, offset + frameLength));
    offset += frameLength;
  }

  return {
    sampleRate,
    channels,
    objectType,
    audioSpecificConfig: buildAacAudioSpecificConfig(sampleRate, channels, objectType),
    frames,
  };
}

// ---------------------------------------------------------------------------
// Minimal ISO-BMFF H.264 Video Track Extractor (for lossless segment splicing)
// ---------------------------------------------------------------------------

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) >>> 0)
    + (bytes[offset + 1]! << 16)
    + (bytes[offset + 2]! << 8)
    + bytes[offset + 3]!
  );
}

function readI32(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! << 24)
    | (bytes[offset + 1]! << 16)
    | (bytes[offset + 2]! << 8)
    | bytes[offset + 3]!
  );
}

function readU64(bytes: Uint8Array, offset: number): number {
  return readU32(bytes, offset) * 0x100000000 + readU32(bytes, offset + 4);
}

function readFourcc(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!,
  );
}

type Mp4BoxSlice = {
  readonly type: string;
  readonly start: number;
  readonly headerSize: number;
  readonly end: number;
};

function iterateBoxes(bytes: Uint8Array, start: number, end: number): Mp4BoxSlice[] {
  const out: Mp4BoxSlice[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    const size32 = readU32(bytes, pos);
    const type = readFourcc(bytes, pos + 4);
    let boxSize = size32;
    let headerSize = 8;
    if (size32 === 1) {
      if (pos + 16 > end) break;
      boxSize = readU64(bytes, pos + 8);
      headerSize = 16;
    } else if (size32 === 0) {
      boxSize = end - pos;
    }
    if (boxSize < headerSize || pos + boxSize > end) break;
    out.push({ type, start: pos, headerSize, end: pos + boxSize });
    pos += boxSize;
  }
  return out;
}

/**
 * Read the video track `mdhd` timescale from an MP4 buffer without unpacking sample tables.
 * Returns `undefined` if `moov` or a `vide` track `mdhd` box is not present in the provided bytes.
 */
export function readMp4VideoTimescale(mp4Bytes: Uint8Array): number | undefined {
  const top = iterateBoxes(mp4Bytes, 0, mp4Bytes.byteLength);
  const moov = top.find((b) => b.type === "moov");
  if (moov === undefined) return undefined;
  for (const trak of iterateBoxes(mp4Bytes, moov.start + moov.headerSize, moov.end)) {
    if (trak.type !== "trak") continue;
    const mdia = iterateBoxes(mp4Bytes, trak.start + trak.headerSize, trak.end).find((b) => b.type === "mdia");
    if (mdia === undefined) continue;
    const mdiaChildren = iterateBoxes(mp4Bytes, mdia.start + mdia.headerSize, mdia.end);
    const hdlr = mdiaChildren.find((b) => b.type === "hdlr");
    if (hdlr === undefined) continue;
    const hdlrBody = hdlr.start + hdlr.headerSize;
    if (hdlrBody + 12 > hdlr.end || readFourcc(mp4Bytes, hdlrBody + 8) !== "vide") continue;
    const mdhd = mdiaChildren.find((b) => b.type === "mdhd");
    if (mdhd === undefined) return undefined;
    const mdhdBody = mdhd.start + mdhd.headerSize;
    if (mdhdBody + 24 > mdhd.end && (mdhdBody + 16 > mdhd.end || mp4Bytes[mdhdBody] === 1)) return undefined;
    const mdhdVer = mp4Bytes[mdhdBody]!;
    const timescale = mdhdVer === 1 ? readU32(mp4Bytes, mdhdBody + 20) : readU32(mp4Bytes, mdhdBody + 12);
    return timescale > 0 ? timescale : undefined;
  }
  return undefined;
}

/**
 * Extract the H.264 (`avc1`/`avc3`) video track sample table and `avcC` records from an MP4 buffer.
 * Enables zero-reencode splicing of OPFS cached segments and passthrough clips into `Mp4Muxer`.
 */
export function extractMp4H264Track(mp4Bytes: Uint8Array): ExtractedMp4H264Track {
  const top = iterateBoxes(mp4Bytes, 0, mp4Bytes.byteLength);
  const moov = top.find((b) => b.type === "moov");
  if (moov === undefined) throw new Error("MP4 buffer is missing moov box.");

  for (const trak of iterateBoxes(mp4Bytes, moov.start + moov.headerSize, moov.end)) {
    if (trak.type !== "trak") continue;
    const trakChildren = iterateBoxes(mp4Bytes, trak.start + trak.headerSize, trak.end);
    const mdia = trakChildren.find((b) => b.type === "mdia");
    if (mdia === undefined) continue;
    const mdiaChildren = iterateBoxes(mp4Bytes, mdia.start + mdia.headerSize, mdia.end);
    const hdlr = mdiaChildren.find((b) => b.type === "hdlr");
    if (hdlr === undefined) continue;
    const hdlrBody = hdlr.start + hdlr.headerSize;
    if (readFourcc(mp4Bytes, hdlrBody + 8) !== "vide") continue;

    const mdhd = mdiaChildren.find((b) => b.type === "mdhd");
    if (mdhd === undefined) throw new Error("MP4 video track is missing mdhd.");
    const mdhdBody = mdhd.start + mdhd.headerSize;
    const mdhdVer = mp4Bytes[mdhdBody]!;
    const timescale = mdhdVer === 1 ? readU32(mp4Bytes, mdhdBody + 20) : readU32(mp4Bytes, mdhdBody + 12);

    const minf = mdiaChildren.find((b) => b.type === "minf");
    if (minf === undefined) continue;
    const stbl = iterateBoxes(mp4Bytes, minf.start + minf.headerSize, minf.end).find((b) => b.type === "stbl");
    if (stbl === undefined) continue;
    const stblBoxes = iterateBoxes(mp4Bytes, stbl.start + stbl.headerSize, stbl.end);

    const stsd = stblBoxes.find((b) => b.type === "stsd");
    if (stsd === undefined) throw new Error("MP4 video track is missing stsd.");
    const stsdBody = stsd.start + stsd.headerSize;
    const entryBoxes = iterateBoxes(mp4Bytes, stsdBody + 8, stsd.end);
    let width = 0;
    let height = 0;
    const avcCList: Uint8Array[] = [];
    const colorimetryList: (PictureOutputColorimetry | undefined)[] = [];
    for (const entry of entryBoxes) {
      if (entry.type !== "avc1" && entry.type !== "avc3") continue;
      const body = entry.start + entry.headerSize;
      if (width === 0) {
        width = (mp4Bytes[body + 24]! << 8) | mp4Bytes[body + 25]!;
        height = (mp4Bytes[body + 26]! << 8) | mp4Bytes[body + 27]!;
      }
      const entryChildren = iterateBoxes(mp4Bytes, body + 78, entry.end);
      const avcCBox = entryChildren.find((b) => b.type === "avcC");
      const colrBox = entryChildren.find((b) => b.type === "colr");
      if (avcCBox !== undefined) {
        avcCList.push(mp4Bytes.subarray(avcCBox.start + avcCBox.headerSize, avcCBox.end));
        colorimetryList.push(colrBox === undefined
          ? undefined
          : parseColrBox(mp4Bytes, colrBox.start + colrBox.headerSize, colrBox.end));
      }
    }
    if (avcCList.length === 0) throw new Error("MP4 video track does not contain an avcC configuration.");

    // stsz
    const stsz = stblBoxes.find((b) => b.type === "stsz");
    if (stsz === undefined) throw new Error("MP4 video track is missing stsz.");
    const stszBody = stsz.start + stsz.headerSize;
    const uniformSize = readU32(mp4Bytes, stszBody + 4);
    const sampleCount = readU32(mp4Bytes, stszBody + 8);
    const sizes = new Uint32Array(sampleCount);
    if (uniformSize > 0) {
      sizes.fill(uniformSize);
    } else {
      for (let i = 0; i < sampleCount; i += 1) {
        sizes[i] = readU32(mp4Bytes, stszBody + 12 + i * 4);
      }
    }

    // stts
    const stts = stblBoxes.find((b) => b.type === "stts");
    const durations = new Uint32Array(sampleCount);
    if (stts !== undefined) {
      const sttsBody = stts.start + stts.headerSize;
      const count = readU32(mp4Bytes, sttsBody + 4);
      let idx = 0;
      for (let i = 0; i < count && idx < sampleCount; i += 1) {
        const run = readU32(mp4Bytes, sttsBody + 8 + i * 8);
        const delta = readU32(mp4Bytes, sttsBody + 12 + i * 8);
        for (let r = 0; r < run && idx < sampleCount; r += 1) durations[idx++] = delta;
      }
    }

    // ctts (optional)
    const ctts = stblBoxes.find((b) => b.type === "ctts");
    const cto = new Int32Array(sampleCount);
    if (ctts !== undefined) {
      const cttsBody = ctts.start + ctts.headerSize;
      const ver = mp4Bytes[cttsBody]!;
      const count = readU32(mp4Bytes, cttsBody + 4);
      let idx = 0;
      for (let i = 0; i < count && idx < sampleCount; i += 1) {
        const run = readU32(mp4Bytes, cttsBody + 8 + i * 8);
        const rawVal = ver === 1 ? readI32(mp4Bytes, cttsBody + 12 + i * 8) : readU32(mp4Bytes, cttsBody + 12 + i * 8);
        const val = ver === 0 && rawVal >= 0x80000000 ? rawVal - 0x100000000 : rawVal;
        for (let r = 0; r < run && idx < sampleCount; r += 1) cto[idx++] = val;
      }
    }

    // stss (optional: absent means all samples are sync samples)
    const stss = stblBoxes.find((b) => b.type === "stss");
    let syncSet: Set<number> | undefined;
    if (stss !== undefined) {
      syncSet = new Set<number>();
      const stssBody = stss.start + stss.headerSize;
      const count = readU32(mp4Bytes, stssBody + 4);
      for (let i = 0; i < count; i += 1) {
        syncSet.add(readU32(mp4Bytes, stssBody + 8 + i * 4) - 1);
      }
    }

    // stco / co64
    const stco = stblBoxes.find((b) => b.type === "stco");
    const co64 = stblBoxes.find((b) => b.type === "co64");
    const chunkOffsets: number[] = [];
    if (co64 !== undefined) {
      const body = co64.start + co64.headerSize;
      const count = readU32(mp4Bytes, body + 4);
      for (let i = 0; i < count; i += 1) chunkOffsets.push(readU64(mp4Bytes, body + 8 + i * 8));
    } else if (stco !== undefined) {
      const body = stco.start + stco.headerSize;
      const count = readU32(mp4Bytes, body + 4);
      for (let i = 0; i < count; i += 1) chunkOffsets.push(readU32(mp4Bytes, body + 8 + i * 4));
    }

    // stsc
    const stsc = stblBoxes.find((b) => b.type === "stsc");
    if (stsc === undefined) throw new Error("MP4 video track is missing stsc.");
    const stscBody = stsc.start + stsc.headerSize;
    const stscCount = readU32(mp4Bytes, stscBody + 4);
    const stscEntries: { readonly firstChunk: number; readonly samplesPerChunk: number; readonly descIndex: number }[] = [];
    for (let i = 0; i < stscCount; i += 1) {
      stscEntries.push({
        firstChunk: readU32(mp4Bytes, stscBody + 8 + i * 12),
        samplesPerChunk: readU32(mp4Bytes, stscBody + 12 + i * 12),
        descIndex: readU32(mp4Bytes, stscBody + 16 + i * 12),
      });
    }

    if (stscEntries.length === 0) {
      throw new Error("MP4 video track stsc table is empty.");
    }

    const samples: ExtractedMp4H264Sample[] = [];
    let sampleIdx = 0;
    for (let c = 0; c < chunkOffsets.length && sampleIdx < sampleCount; c += 1) {
      const chunkNum = c + 1;
      let activeRule = stscEntries[0]!;
      for (let r = 0; r < stscEntries.length; r += 1) {
        if (stscEntries[r]!.firstChunk <= chunkNum) activeRule = stscEntries[r]!;
        else break;
      }
      let offset = chunkOffsets[c]!;
      for (let s = 0; s < activeRule.samplesPerChunk && sampleIdx < sampleCount; s += 1) {
        const size = sizes[sampleIdx]!;
        if (offset < 0 || size < 0 || offset + size > mp4Bytes.byteLength) {
          throw new Error(`MP4 sample ${sampleIdx} byte range [${offset}, ${offset + size}) exceeds buffer size ${mp4Bytes.byteLength}.`);
        }
        samples.push({
          offset,
          size,
          durationTicks: durations[sampleIdx]!,
          compositionOffsetTicks: cto[sampleIdx]!,
          isKey: syncSet === undefined ? true : syncSet.has(sampleIdx),
          descIndex: Math.max(1, Math.min(avcCList.length, activeRule.descIndex)),
        });
        offset += size;
        sampleIdx += 1;
      }
    }

    return { width, height, timescale, avcCList, colorimetryList, samples };
  }

  throw new Error("MP4 buffer does not contain an H.264 video track.");
}

// ---------------------------------------------------------------------------
// Mp4Muxer Implementation
// ---------------------------------------------------------------------------

type RecordedSample = {
  /** Byte offset relative to the start of `mdat` payload bytes (i.e. after the `mdat` header). */
  readonly mdatRelOffset: number;
  readonly size: number;
  readonly durationTicks: number;
  readonly compositionOffsetTicks: number;
  readonly isKey: boolean;
  /** 1-based index into `stsd` sample descriptions. */
  readonly descIndex: number;
};

type CompressedChunk = {
  readonly mdatRelOffset: number;
  readonly sampleCount: number;
  readonly descIndex: number;
};

/**
 * Single canonical rational MP4 video timing shared by browser `Mp4Muxer` OPFS segments,
 * host `remuxAnnexBToMp4` gap/disk segments, and passthrough extraction so FFmpeg lossless
 * concat always sees identical video track timescales.
 */
function gcdPositiveInt(a: number, b: number): number {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

function roundDivBigInt(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new Error("MP4 tick division requires positive denominator.");
  if (numerator >= 0n) return (numerator * 2n + denominator) / (denominator * 2n);
  return -((-numerator * 2n + denominator) / (denominator * 2n));
}

export function computeCanonicalVideoTiming(frameRate: PictureFrameRate): {
  readonly timescale: number;
  readonly frameDurationTicks: number;
} {
  const MAX_CANONICAL_TIMESCALE = 1_000_000;
  const rawNum = Math.max(1, Math.round(frameRate.numerator));
  const rawDen = Math.max(1, Math.round(frameRate.denominator));
  const g = gcdPositiveInt(rawNum, rawDen);
  let num = rawNum / g;
  let den = rawDen / g;
  if (num > MAX_CANONICAL_TIMESCALE || den > MAX_CANONICAL_TIMESCALE) {
    // Quantize pathological VFR average frame rates (e.g. 12345678 / 411523) onto a clean
    // microsecond-resolution timescale well inside ISO BMFF / FFmpeg 32-bit timescale limits.
    const fps = num / den;
    const approxDur = Math.min(0x7fffffff, Math.max(1, Math.round(MAX_CANONICAL_TIMESCALE / fps)));
    const g2 = gcdPositiveInt(MAX_CANONICAL_TIMESCALE, approxDur);
    num = MAX_CANONICAL_TIMESCALE / g2;
    den = approxDur / g2;
  }
  const scaleFactor = num < 1000 ? Math.ceil(10_000 / num) : 1;
  return {
    timescale: num * scaleFactor,
    frameDurationTicks: den * scaleFactor,
  };
}

function buildTrackSampleChunks(samples: readonly RecordedSample[]): readonly CompressedChunk[] {
  const chunks: CompressedChunk[] = [];
  let i = 0;
  while (i < samples.length) {
    const first = samples[i]!;
    let endOffset = first.mdatRelOffset + first.size;
    let count = 1;
    i += 1;
    while (
      i < samples.length
      && samples[i]!.descIndex === first.descIndex
      && samples[i]!.mdatRelOffset === endOffset
    ) {
      endOffset += samples[i]!.size;
      count += 1;
      i += 1;
    }
    chunks.push({
      mdatRelOffset: first.mdatRelOffset,
      sampleCount: count,
      descIndex: first.descIndex,
    });
  }
  return chunks;
}

function buildAvc1Entry(
  width: number,
  height: number,
  avcC: Uint8Array,
  colorimetry?: PictureOutputColorimetry,
): Uint8Array {
  const header = new Uint8Array(78);
  const view = new DataView(header.buffer);
  writeU16(view, 6, 1); // data_reference_index
  writeU16(view, 24, width);
  writeU16(view, 26, height);
  writeU32(view, 28, 0x00480000); // horizresolution 72 dpi
  writeU32(view, 32, 0x00480000); // vertresolution 72 dpi
  writeU16(view, 40, 1); // frame_count
  writeU16(view, 74, 0x0018); // depth = 24
  view.setInt16(76, -1, false); // pre_defined = -1
  return box("avc1", header, box("avcC", avcC), buildPasp(), buildColr(colorimetry));
}

function buildEsds(asc: Uint8Array, avgBitrate: number): Uint8Array {
  const decSpecificLen = asc.byteLength;
  // Tag 0x05 (DecSpecificInfo): 2 + ascLen
  const decSpec = new Uint8Array(2 + decSpecificLen);
  decSpec[0] = 0x05;
  decSpec[1] = decSpecificLen;
  decSpec.set(asc, 2);

  // Tag 0x04 (DecoderConfigDescr): 2 + 13 + decSpec.length
  const decCfgPayloadLen = 13 + decSpec.byteLength;
  const decCfg = new Uint8Array(2 + decCfgPayloadLen);
  const decCfgView = new DataView(decCfg.buffer);
  decCfg[0] = 0x04;
  decCfg[1] = decCfgPayloadLen;
  decCfg[2] = 0x40; // objectTypeIndication: MPEG-4 Audio
  decCfg[3] = 0x15; // streamType = 0x05 (Audio) << 2 | 1
  // bufferSizeDB (3 bytes) = 0
  writeU32(decCfgView, 7, Math.max(avgBitrate, 192_000));
  writeU32(decCfgView, 11, Math.max(avgBitrate, 64_000));
  decCfg.set(decSpec, 15);

  // Tag 0x06 (SLConfigDescr): [0x06, 0x01, 0x02]
  const slCfg = new Uint8Array([0x06, 0x01, 0x02]);

  // Tag 0x03 (ES_Descr): 2 + 3 + decCfg + slCfg
  const esPayloadLen = 3 + decCfg.byteLength + slCfg.byteLength;
  const esDescr = new Uint8Array(2 + esPayloadLen);
  const esView = new DataView(esDescr.buffer);
  esDescr[0] = 0x03;
  esDescr[1] = esPayloadLen;
  writeU16(esView, 2, 2); // ES_ID
  esDescr[4] = 0x00; // flags
  esDescr.set(decCfg, 5);
  esDescr.set(slCfg, 5 + decCfg.byteLength);

  return fullBox("esds", 0, 0, esDescr);
}

function buildMp4aEntry(channels: number, sampleRate: number, asc: Uint8Array, avgBitrate: number): Uint8Array {
  const header = new Uint8Array(28);
  const view = new DataView(header.buffer);
  writeU16(view, 6, 1); // data_reference_index
  writeU16(view, 16, channels);
  writeU16(view, 18, 16); // sampleSize
  // ISO 14496-12 §12.2.3: AudioSampleEntry.samplerate is 16.16 fixed-point; sample rates > 65535 Hz
  // (e.g. 88.2/96 kHz) write 0 here while `mdhd.timescale` and `esds` carry the authoritative rate.
  writeU32(view, 24, sampleRate <= 0xffff ? (sampleRate << 16) : 0);
  return box("mp4a", header, buildEsds(asc, avgBitrate));
}

function buildIdentityMatrix(): Uint8Array {
  const m = new Uint8Array(36);
  const view = new DataView(m.buffer);
  writeU32(view, 0, 0x00010000);
  writeU32(view, 16, 0x00010000);
  writeU32(view, 32, 0x40000000);
  return m;
}

function buildMvhd(movieTimescale: number, movieDuration: number, nextTrackId: number): Uint8Array {
  const use64 = movieDuration > 0x7fffffff;
  if (!use64) {
    const body = new Uint8Array(96);
    const view = new DataView(body.buffer);
    writeU32(view, 8, movieTimescale);
    writeU32(view, 12, movieDuration);
    writeU32(view, 16, 0x00010000); // rate 1.0
    writeU16(view, 20, 0x0100); // volume 1.0
    body.set(buildIdentityMatrix(), 32);
    writeU32(view, 92, nextTrackId);
    return fullBox("mvhd", 0, 0, body);
  }
  const body = new Uint8Array(108);
  const view = new DataView(body.buffer);
  writeU32(view, 16, movieTimescale);
  writeU64(view, 20, movieDuration);
  writeU32(view, 28, 0x00010000);
  writeU16(view, 32, 0x0100);
  body.set(buildIdentityMatrix(), 44);
  writeU32(view, 104, nextTrackId);
  return fullBox("mvhd", 1, 0, body);
}

function buildTkhd(input: {
  readonly trackId: number;
  readonly durationMovieTicks: number;
  readonly isAudio: boolean;
  readonly width: number;
  readonly height: number;
}): Uint8Array {
  const use64 = input.durationMovieTicks > 0x7fffffff;
  if (!use64) {
    const body = new Uint8Array(80);
    const view = new DataView(body.buffer);
    writeU32(view, 8, input.trackId);
    writeU32(view, 16, input.durationMovieTicks);
    writeU16(view, 32, input.isAudio ? 0x0100 : 0);
    body.set(buildIdentityMatrix(), 36);
    writeU32(view, 72, input.isAudio ? 0 : ((input.width & 0xffff) << 16));
    writeU32(view, 76, input.isAudio ? 0 : ((input.height & 0xffff) << 16));
    return fullBox("tkhd", 0, 0x000003, body);
  }
  const body = new Uint8Array(92);
  const view = new DataView(body.buffer);
  writeU32(view, 16, input.trackId);
  writeU64(view, 24, input.durationMovieTicks);
  writeU16(view, 44, input.isAudio ? 0x0100 : 0);
  body.set(buildIdentityMatrix(), 48);
  writeU32(view, 84, input.isAudio ? 0 : ((input.width & 0xffff) << 16));
  writeU32(view, 88, input.isAudio ? 0 : ((input.height & 0xffff) << 16));
  return fullBox("tkhd", 1, 0x000003, body);
}

function buildMdhd(timescale: number, durationTicks: number): Uint8Array {
  const use64 = durationTicks > 0x7fffffff;
  if (!use64) {
    const body = new Uint8Array(20);
    const view = new DataView(body.buffer);
    writeU32(view, 8, timescale);
    writeU32(view, 12, durationTicks);
    writeU16(view, 16, 0x55c4); // "und"
    return fullBox("mdhd", 0, 0, body);
  }
  const body = new Uint8Array(32);
  const view = new DataView(body.buffer);
  writeU32(view, 16, timescale);
  writeU64(view, 20, durationTicks);
  writeU16(view, 28, 0x55c4);
  return fullBox("mdhd", 1, 0, body);
}

function buildHdlr(handlerType: "vide" | "soun", name: string): Uint8Array {
  const nameBytes = asciiBytes(`${name}\0`);
  const body = new Uint8Array(20 + nameBytes.byteLength);
  body.set(asciiBytes(handlerType), 4);
  body.set(nameBytes, 20);
  return fullBox("hdlr", 0, 0, body);
}

function buildDinf(): Uint8Array {
  const urlBox = fullBox("url ", 0, 0x000001);
  const count = new Uint8Array(4);
  writeU32(new DataView(count.buffer), 0, 1);
  return box("dinf", fullBox("dref", 0, 0, count, urlBox));
}

function buildStts(samples: readonly RecordedSample[]): Uint8Array {
  const runs: { count: number; delta: number }[] = [];
  for (let i = 0; i < samples.length; i += 1) {
    const delta = Math.max(1, samples[i]!.durationTicks);
    const prev = runs.at(-1);
    if (prev !== undefined && prev.delta === delta) {
      prev.count += 1;
    } else {
      runs.push({ count: 1, delta });
    }
  }
  const body = new Uint8Array(4 + runs.length * 8);
  const view = new DataView(body.buffer);
  writeU32(view, 0, runs.length);
  for (let i = 0; i < runs.length; i += 1) {
    writeU32(view, 4 + i * 8, runs[i]!.count);
    writeU32(view, 8 + i * 8, runs[i]!.delta);
  }
  return fullBox("stts", 0, 0, body);
}

function buildCtts(samples: readonly RecordedSample[]): Uint8Array | undefined {
  let hasNonZero = false;
  let hasNegative = false;
  for (let i = 0; i < samples.length; i += 1) {
    const cto = samples[i]!.compositionOffsetTicks;
    if (cto !== 0) hasNonZero = true;
    if (cto < 0) hasNegative = true;
  }
  if (!hasNonZero) return undefined;
  const runs: { count: number; offset: number }[] = [];
  for (let i = 0; i < samples.length; i += 1) {
    const offset = samples[i]!.compositionOffsetTicks;
    const prev = runs.at(-1);
    if (prev !== undefined && prev.offset === offset) prev.count += 1;
    else runs.push({ count: 1, offset });
  }
  const body = new Uint8Array(4 + runs.length * 8);
  const view = new DataView(body.buffer);
  writeU32(view, 0, runs.length);
  for (let i = 0; i < runs.length; i += 1) {
    writeU32(view, 4 + i * 8, runs[i]!.count);
    if (hasNegative) writeI32(view, 8 + i * 8, runs[i]!.offset);
    else writeU32(view, 8 + i * 8, runs[i]!.offset);
  }
  return fullBox("ctts", hasNegative ? 1 : 0, 0, body);
}

function buildStss(samples: readonly RecordedSample[]): Uint8Array {
  const keys: number[] = [];
  for (let i = 0; i < samples.length; i += 1) {
    if (samples[i]!.isKey) keys.push(i + 1);
  }
  const body = new Uint8Array(4 + keys.length * 4);
  const view = new DataView(body.buffer);
  writeU32(view, 0, keys.length);
  for (let i = 0; i < keys.length; i += 1) {
    writeU32(view, 4 + i * 4, keys[i]!);
  }
  return fullBox("stss", 0, 0, body);
}

function buildStsc(chunks: readonly CompressedChunk[]): Uint8Array {
  const entries: { firstChunk: number; samplesPerChunk: number; descIndex: number }[] = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i]!;
    const prev = entries.at(-1);
    if (prev !== undefined && prev.samplesPerChunk === chunk.sampleCount && prev.descIndex === chunk.descIndex) {
      continue;
    }
    entries.push({ firstChunk: i + 1, samplesPerChunk: chunk.sampleCount, descIndex: chunk.descIndex });
  }
  const body = new Uint8Array(4 + entries.length * 12);
  const view = new DataView(body.buffer);
  writeU32(view, 0, entries.length);
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    writeU32(view, 4 + i * 12, entry.firstChunk);
    writeU32(view, 8 + i * 12, entry.samplesPerChunk);
    writeU32(view, 12 + i * 12, entry.descIndex);
  }
  return fullBox("stsc", 0, 0, body);
}

function buildStsz(samples: readonly RecordedSample[]): Uint8Array {
  const body = new Uint8Array(8 + samples.length * 4);
  const view = new DataView(body.buffer);
  writeU32(view, 0, 0);
  writeU32(view, 4, samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    writeU32(view, 8 + i * 4, samples[i]!.size);
  }
  return fullBox("stsz", 0, 0, body);
}

function buildCo64(chunks: readonly CompressedChunk[], mdatDataStartOffset: number): Uint8Array {
  const body = new Uint8Array(4 + chunks.length * 8);
  const view = new DataView(body.buffer);
  writeU32(view, 0, chunks.length);
  for (let i = 0; i < chunks.length; i += 1) {
    writeU64(view, 4 + i * 8, mdatDataStartOffset + chunks[i]!.mdatRelOffset);
  }
  return fullBox("co64", 0, 0, body);
}

function buildStsd(entries: readonly Uint8Array[]): Uint8Array {
  const count = new Uint8Array(4);
  writeU32(new DataView(count.buffer), 0, entries.length);
  return fullBox("stsd", 0, 0, count, ...entries);
}

function buildEdtsElst(segmentDurationMovieTicks: number, mediaTimeTicks: number): Uint8Array {
  const use64 = segmentDurationMovieTicks > 0x7fffffff || mediaTimeTicks > 0x7fffffff || mediaTimeTicks < -0x80000000;
  if (!use64) {
    const body = new Uint8Array(16);
    const view = new DataView(body.buffer);
    writeU32(view, 0, 1); // entry_count
    writeU32(view, 4, segmentDurationMovieTicks);
    writeI32(view, 8, mediaTimeTicks);
    writeU16(view, 12, 1); // media_rate_integer = 1
    writeU16(view, 14, 0); // media_rate_fraction = 0
    return box("edts", fullBox("elst", 0, 0, body));
  }
  const body = new Uint8Array(24);
  const view = new DataView(body.buffer);
  writeU32(view, 0, 1);
  writeU64(view, 4, segmentDurationMovieTicks);
  const hi = Math.floor(mediaTimeTicks / 4294967296);
  const lo = mediaTimeTicks - hi * 4294967296;
  view.setInt32(12, hi, false);
  view.setUint32(16, lo >>> 0, false);
  writeU16(view, 20, 1);
  writeU16(view, 22, 0);
  return box("edts", fullBox("elst", 1, 0, body));
}

export class Mp4Muxer {
  readonly #width: number;
  readonly #height: number;
  readonly #colorimetry: PictureOutputColorimetry | undefined;
  readonly #videoTimescale: number;
  readonly #videoFrameDurationTicks: number;
  readonly #audioConfig: {
    readonly sampleRate: number;
    readonly channels: number;
    readonly audioSpecificConfig: Uint8Array;
    readonly samplesPerFrame: number;
  } | undefined;
  readonly #layout: "faststart" | "streaming";
  readonly #sink: Mp4MuxerStreamingSink | undefined;

  readonly #videoEntries: { readonly avcC: Uint8Array; readonly colorimetry: PictureOutputColorimetry | undefined }[] = [];
  readonly #videoSamples: RecordedSample[] = [];
  readonly #audioSamples: RecordedSample[] = [];
  readonly #bufferedChunks: Uint8Array[] = [];

  #lastVideoDescIndex = 1;
  #mdatBytesWritten = 0;
  #headerWritten = false;
  #mdatHeaderFileOffset = 0;
  #mdatDataFileOffset = 0;
  #finalized = false;

  constructor(options: Mp4MuxerOptions) {
    this.#width = Math.max(2, Math.round(options.video.width));
    this.#height = Math.max(2, Math.round(options.video.height));
    this.#colorimetry = options.video.colorimetry;
    const timing = computeCanonicalVideoTiming(options.video.frameRate);
    this.#videoTimescale = timing.timescale;
    this.#videoFrameDurationTicks = timing.frameDurationTicks;
    if (options.video.avcC !== undefined && options.video.avcC.byteLength > 0) {
      this.#videoEntries.push({ avcC: options.video.avcC, colorimetry: options.video.colorimetry });
    }
    if (options.audio !== undefined) {
      const asc = options.audio.audioSpecificConfig ?? buildAacAudioSpecificConfig(
        options.audio.sampleRate,
        options.audio.channels,
        options.audio.objectType ?? 2,
      );
      this.#audioConfig = {
        sampleRate: options.audio.sampleRate,
        channels: options.audio.channels,
        audioSpecificConfig: asc,
        samplesPerFrame: options.audio.samplesPerFrame ?? 1024,
      };
    }
    this.#layout = options.layout ?? (options.sink !== undefined ? "streaming" : "faststart");
    if (this.#layout === "streaming" && options.sink === undefined) {
      throw new Error('Mp4Muxer streaming layout requires a "sink".');
    }
    this.#sink = options.sink;
  }

  /** Register an `avcC` decoder configuration record and return its 1-based `stsd` description index. */
  registerAvcC(avcC: Uint8Array, colorimetry?: PictureOutputColorimetry): number {
    const effectiveColorimetry = colorimetry ?? this.#colorimetry;
    for (let i = 0; i < this.#videoEntries.length; i += 1) {
      const existing = this.#videoEntries[i]!;
      if (bytesEqual(existing.avcC, avcC) && colorimetryEqual(existing.colorimetry, effectiveColorimetry)) {
        this.#lastVideoDescIndex = i + 1;
        return i + 1;
      }
    }
    this.#videoEntries.push({ avcC: avcC.slice(), colorimetry: effectiveColorimetry });
    this.#lastVideoDescIndex = this.#videoEntries.length;
    return this.#videoEntries.length;
  }

  async #ensureStreamingHeader(): Promise<void> {
    if (this.#headerWritten || this.#layout !== "streaming" || this.#sink === undefined) return;
    this.#headerWritten = true;
    const ftyp = buildFtyp();
    await this.#sink.write(ftyp);
    this.#mdatHeaderFileOffset = ftyp.byteLength;
    // 16-byte extended 64-bit mdat header: size=1, type='mdat', largesize=placeholder
    const mdatHeader = new Uint8Array(16);
    const view = new DataView(mdatHeader.buffer);
    writeU32(view, 0, 1);
    mdatHeader.set(asciiBytes("mdat"), 4);
    writeU64(view, 8, 16);
    await this.#sink.write(mdatHeader);
    this.#mdatDataFileOffset = this.#mdatHeaderFileOffset + 16;
  }

  async #appendMdatBytes(bytes: Uint8Array): Promise<number> {
    if (this.#finalized) throw new Error("Mp4Muxer is already finalized.");
    const relOffset = this.#mdatBytesWritten;
    if (this.#layout === "streaming") {
      await this.#ensureStreamingHeader();
      await this.#sink!.write(bytes);
    } else {
      this.#bufferedChunks.push(bytes.slice());
    }
    this.#mdatBytesWritten += bytes.byteLength;
    return relOffset;
  }

  /** Append one AVCC (4-byte length-prefixed) H.264 video sample. */
  async addAvccVideoSample(input: {
    readonly data: Uint8Array;
    readonly isKey: boolean;
    readonly avcC?: Uint8Array;
    readonly descIndex?: number;
    readonly durationTicks?: number;
    readonly compositionOffsetTicks?: number;
  }): Promise<void> {
    if (input.data.byteLength === 0) return;
    const descIndex = input.avcC !== undefined
      ? this.registerAvcC(input.avcC)
      : (input.descIndex ?? this.#lastVideoDescIndex);
    this.#lastVideoDescIndex = descIndex;
    const mdatRelOffset = await this.#appendMdatBytes(input.data);
    this.#videoSamples.push({
      mdatRelOffset,
      size: input.data.byteLength,
      durationTicks: input.durationTicks ?? this.#videoFrameDurationTicks,
      compositionOffsetTicks: input.compositionOffsetTicks ?? 0,
      isKey: input.isKey,
      descIndex,
    });
  }

  /** Convert and append one Annex-B H.264 access unit (auto-extracting SPS/PPS into `avcC`). */
  async addAnnexBVideoFrame(input: {
    readonly data: Uint8Array;
    readonly isKey?: boolean;
    readonly durationTicks?: number;
    readonly compositionOffsetTicks?: number;
  }): Promise<void> {
    const parsed = annexBFrameToAvcc(input.data);
    let descIndex: number | undefined;
    if (parsed.sps.length > 0 && parsed.pps.length > 0) {
      descIndex = this.registerAvcC(buildAvcDecoderConfigRecord(parsed.sps, parsed.pps));
    }
    if (parsed.avccData.byteLength === 0) return;
    await this.addAvccVideoSample({
      data: parsed.avccData,
      isKey: input.isKey ?? parsed.isKey,
      ...(descIndex === undefined ? {} : { descIndex }),
      ...(input.durationTicks === undefined ? {} : { durationTicks: input.durationTicks }),
      ...(input.compositionOffsetTicks === undefined ? {} : { compositionOffsetTicks: input.compositionOffsetTicks }),
    });
  }

  /**
   * Losslessly splice samples from an existing MP4 buffer (e.g. an OPFS cached segment or
   * passthrough source clip) directly into this muxer without re-encoding.
   */
  async spliceMp4VideoTrack(
    mp4Bytes: Uint8Array,
    range?: { readonly startSample?: number; readonly endSampleExclusive?: number },
    fallbackColorimetry?: PictureOutputColorimetry,
  ): Promise<number> {
    const track = extractMp4H264Track(mp4Bytes);
    const start = Math.max(0, range?.startSample ?? 0);
    const end = Math.min(track.samples.length, range?.endSampleExclusive ?? track.samples.length);
    const descMap = track.avcCList.map((avcC, idx) =>
      this.registerAvcC(avcC, track.colorimetryList[idx] ?? fallbackColorimetry),
    );
    const sameTimescale = track.timescale === this.#videoTimescale;
    const srcTs = BigInt(track.timescale);
    const dstTs = BigInt(this.#videoTimescale);
    let srcDtsCursor = 0n;
    let dstDtsCursor = 0n;
    let added = 0;
    for (let i = start; i < end; i += 1) {
      const sample = track.samples[i]!;
      let durationTicks: number;
      let compositionOffsetTicks: number;
      if (sameTimescale) {
        durationTicks = sample.durationTicks;
        compositionOffsetTicks = sample.compositionOffsetTicks;
      } else {
        const nextSrcDts = srcDtsCursor + BigInt(sample.durationTicks);
        const nextDstDts = roundDivBigInt(nextSrcDts * dstTs, srcTs);
        durationTicks = Math.max(1, Number(nextDstDts - dstDtsCursor));
        if (sample.compositionOffsetTicks === 0) {
          compositionOffsetTicks = 0;
        } else {
          const srcPts = srcDtsCursor + BigInt(sample.compositionOffsetTicks);
          const dstPts = roundDivBigInt(srcPts * dstTs, srcTs);
          compositionOffsetTicks = Number(dstPts - dstDtsCursor);
        }
        srcDtsCursor = nextSrcDts;
        dstDtsCursor += BigInt(durationTicks);
      }
      await this.addAvccVideoSample({
        data: mp4Bytes.subarray(sample.offset, sample.offset + sample.size),
        isKey: sample.isKey,
        descIndex: descMap[Math.max(0, sample.descIndex - 1)] ?? 1,
        durationTicks,
        compositionOffsetTicks,
      });
      added += 1;
    }
    return added;
  }

  /** Append one raw AAC frame payload (without ADTS header). */
  async addAacAudioFrame(data: Uint8Array, durationSamples?: number): Promise<void> {
    if (this.#audioConfig === undefined) {
      throw new Error("Mp4Muxer audio track was not configured.");
    }
    if (data.byteLength === 0) return;
    const mdatRelOffset = await this.#appendMdatBytes(data);
    this.#audioSamples.push({
      mdatRelOffset,
      size: data.byteLength,
      durationTicks: durationSamples ?? this.#audioConfig.samplesPerFrame,
      compositionOffsetTicks: 0,
      isKey: true,
      descIndex: 1,
    });
  }

  #buildMoov(mdatDataStartOffset: number): Uint8Array {
    if (this.#videoEntries.length === 0) {
      throw new Error("Mp4Muxer cannot finalize without an H.264 avcC configuration (no SPS/PPS received).");
    }
    const movieTimescale = this.#videoTimescale;
    let videoDurationTicks = 0;
    for (let i = 0; i < this.#videoSamples.length; i += 1) {
      videoDurationTicks += this.#videoSamples[i]!.durationTicks;
    }
    let audioDurationTicks = 0;
    for (let i = 0; i < this.#audioSamples.length; i += 1) {
      audioDurationTicks += this.#audioSamples[i]!.durationTicks;
    }
    const audioDurationMovieTicks = this.#audioConfig === undefined || audioDurationTicks === 0
      ? 0
      : Number(roundDivBigInt(BigInt(audioDurationTicks) * BigInt(movieTimescale), BigInt(this.#audioConfig.sampleRate)));
    const movieDuration = Math.max(videoDurationTicks, audioDurationMovieTicks);

    const videoEntries = this.#videoEntries.map(({ avcC, colorimetry }) =>
      buildAvc1Entry(this.#width, this.#height, avcC, colorimetry ?? this.#colorimetry),
    );
    const videoChunks = buildTrackSampleChunks(this.#videoSamples);
    const videoCtts = buildCtts(this.#videoSamples);
    let minVideoPtsTicks: number | undefined;
    if (videoCtts !== undefined) {
      let dtsCursor = 0;
      for (let i = 0; i < this.#videoSamples.length; i += 1) {
        const sample = this.#videoSamples[i]!;
        const pts = dtsCursor + sample.compositionOffsetTicks;
        if (minVideoPtsTicks === undefined || pts < minVideoPtsTicks) minVideoPtsTicks = pts;
        dtsCursor += sample.durationTicks;
      }
    }
    const videoEdts = minVideoPtsTicks !== undefined && minVideoPtsTicks > 0 && videoDurationTicks > 0
      ? buildEdtsElst(videoDurationTicks, minVideoPtsTicks)
      : undefined;
    const videoStblParts: Uint8Array[] = [
      buildStsd(videoEntries),
      buildStts(this.#videoSamples),
      ...(videoCtts === undefined ? [] : [videoCtts]),
      buildStss(this.#videoSamples),
      buildStsc(videoChunks),
      buildStsz(this.#videoSamples),
      buildCo64(videoChunks, mdatDataStartOffset),
    ];
    const vmhd = fullBox("vmhd", 0, 1, new Uint8Array(8));
    const videoTrak = box(
      "trak",
      buildTkhd({
        trackId: 1,
        durationMovieTicks: videoDurationTicks,
        isAudio: false,
        width: this.#width,
        height: this.#height,
      }),
      ...(videoEdts === undefined ? [] : [videoEdts]),
      box(
        "mdia",
        buildMdhd(this.#videoTimescale, videoDurationTicks),
        buildHdlr("vide", "VideoHandler"),
        box("minf", vmhd, buildDinf(), box("stbl", ...videoStblParts)),
      ),
    );

    const tracks: Uint8Array[] = [videoTrak];
    if (this.#audioConfig !== undefined && this.#audioSamples.length > 0) {
      let totalAudioBytes = 0;
      for (let i = 0; i < this.#audioSamples.length; i += 1) totalAudioBytes += this.#audioSamples[i]!.size;
      const audioSec = Math.max(0.001, audioDurationTicks / this.#audioConfig.sampleRate);
      const avgBitrate = Math.round((totalAudioBytes * 8) / audioSec);
      const audioChunks = buildTrackSampleChunks(this.#audioSamples);
      const audioStbl = box(
        "stbl",
        buildStsd([
          buildMp4aEntry(
            this.#audioConfig.channels,
            this.#audioConfig.sampleRate,
            this.#audioConfig.audioSpecificConfig,
            avgBitrate,
          ),
        ]),
        buildStts(this.#audioSamples),
        buildStsc(audioChunks),
        buildStsz(this.#audioSamples),
        buildCo64(audioChunks, mdatDataStartOffset),
      );
      const smhd = fullBox("smhd", 0, 0, new Uint8Array(4));
      const audioTrak = box(
        "trak",
        buildTkhd({
          trackId: 2,
          durationMovieTicks: audioDurationMovieTicks,
          isAudio: true,
          width: 0,
          height: 0,
        }),
        box(
          "mdia",
          buildMdhd(this.#audioConfig.sampleRate, audioDurationTicks),
          buildHdlr("soun", "SoundHandler"),
          box("minf", smhd, buildDinf(), audioStbl),
        ),
      );
      tracks.push(audioTrak);
    }

    const mvhd = buildMvhd(movieTimescale, movieDuration, tracks.length + 1);
    return box("moov", mvhd, ...tracks);
  }

  /**
   * Finalize the MP4 container.
   * - In `"faststart"` layout: returns the complete `ftyp + moov + mdat` buffer (`Uint8Array`).
   * - In `"streaming"` layout: patches the 64-bit `mdat` size, appends `moov`, closes `sink`,
   *   and returns `undefined`.
   */
  async finalize(): Promise<Uint8Array | undefined> {
    if (this.#finalized) throw new Error("Mp4Muxer is already finalized.");
    this.#finalized = true;

    if (this.#layout === "streaming") {
      await this.#ensureStreamingHeader();
      const totalMdatSize = 16 + this.#mdatBytesWritten;
      const sizeBytes = new Uint8Array(8);
      writeU64(new DataView(sizeBytes.buffer), 0, totalMdatSize);
      await this.#sink!.patch(this.#mdatHeaderFileOffset + 8, sizeBytes);
      const moov = this.#buildMoov(this.#mdatDataFileOffset);
      await this.#sink!.write(moov);
      await this.#sink!.close?.();
      return undefined;
    }

    const ftyp = buildFtyp();
    // 16-byte extended 64-bit mdat header keeps moov offset computation exact for any payload size.
    const mdatHeaderSize = 16;
    // Pass 1: measure moov byte length (fixed size regardless of co64 offset values).
    const probeMoov = this.#buildMoov(0);
    const mdatDataStartOffset = ftyp.byteLength + probeMoov.byteLength + mdatHeaderSize;
    // Pass 2: build final moov with exact absolute co64 file offsets.
    const moov = this.#buildMoov(mdatDataStartOffset);
    const mdatHeader = new Uint8Array(mdatHeaderSize);
    const mdatView = new DataView(mdatHeader.buffer);
    writeU32(mdatView, 0, 1);
    mdatHeader.set(asciiBytes("mdat"), 4);
    writeU64(mdatView, 8, mdatHeaderSize + this.#mdatBytesWritten);

    return concatBytes([ftyp, moov, mdatHeader, ...this.#bufferedChunks]);
  }
}
