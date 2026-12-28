import { pictureNeedsColorSpaceTransform } from "@hypit/media";
import type { PictureProgramVideoSourceState } from "../program.js";
import type { DecodedImage16, PlanarYuvFrame } from "./compositor/types.js";

/** Pure Worker-side 16-bit PNG & planar 10/12-bit YUV pixel extractors for GPU upload. */

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decode standard non-interlaced 16-bit PNGs into exact RGBA16 straight samples using built-in `DecompressionStream`. */
export async function tryDecode16BitPng(bytes: Uint8Array): Promise<DecodedImage16 | null> {
  if (bytes.byteLength < 33) return null;
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_MAGIC[i]) return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return null; // "IHDR"
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  const bitDepth = bytes[24]!;
  const colorType = bytes[25]!;
  const compression = bytes[26]!;
  const filterMethod = bytes[27]!;
  const interlace = bytes[28]!;
  if (
    bitDepth !== 16
    || compression !== 0
    || filterMethod !== 0
    || interlace !== 0
    || width <= 0
    || height <= 0
    || width > 16384
    || height > 16384
    || (colorType !== 0 && colorType !== 2 && colorType !== 4 && colorType !== 6)
  ) {
    return null;
  }
  if (typeof DecompressionStream !== "function") return null;

  const idatChunks: Uint8Array[] = [];
  let trnsGray: number | null = null;
  let trnsRgb: readonly [number, number, number] | null = null;
  let pos = 8;
  while (pos + 12 <= bytes.byteLength) {
    const len = view.getUint32(pos);
    const type = view.getUint32(pos + 4);
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.byteLength) break;
    if (type === 0x49444154) { // "IDAT"
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === 0x74524e53) { // "tRNS"
      if (colorType === 0 && len >= 2) {
        trnsGray = view.getUint16(dataStart);
      } else if (colorType === 2 && len >= 6) {
        trnsRgb = [
          view.getUint16(dataStart),
          view.getUint16(dataStart + 2),
          view.getUint16(dataStart + 4),
        ];
      }
    } else if (type === 0x49454e44) { // "IEND"
      break;
    }
    pos = dataEnd + 4;
  }
  if (idatChunks.length === 0) return null;

  const totalIdat = idatChunks.reduce((sum, c) => sum + c.byteLength, 0);
  const compressed = new Uint8Array(totalIdat);
  let writeOff = 0;
  for (const chunk of idatChunks) {
    compressed.set(chunk, writeOff);
    writeOff += chunk.byteLength;
  }

  let inflated: Uint8Array;
  try {
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate"));
    inflated = new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }

  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
  const bpp = channels * 2;
  const rowBytes = width * bpp;
  if (inflated.byteLength < height * (rowBytes + 1)) return null;

  const recon = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const srcRow = y * (rowBytes + 1);
    const filter = inflated[srcRow]!;
    if (filter > 4) return null;
    const dstRow = y * rowBytes;
    const prevRow = (y - 1) * rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const raw = inflated[srcRow + 1 + x]!;
      const a = x >= bpp ? recon[dstRow + x - bpp]! : 0;
      const b = y > 0 ? recon[prevRow + x]! : 0;
      const c = (x >= bpp && y > 0) ? recon[prevRow + x - bpp]! : 0;
      let val = raw;
      if (filter === 1) val = (raw + a) & 0xff;
      else if (filter === 2) val = (raw + b) & 0xff;
      else if (filter === 3) val = (raw + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (raw + paethPredictor(a, b, c)) & 0xff;
      recon[dstRow + x] = val;
    }
  }

  const out = new Uint16Array(width * height * 4);
  const readBe16 = (off: number): number => (recon[off]! << 8) | recon[off + 1]!;
  let dst = 0;
  for (let y = 0; y < height; y++) {
    let src = y * rowBytes;
    for (let x = 0; x < width; x++) {
      if (colorType === 6) {
        out[dst++] = readBe16(src);
        out[dst++] = readBe16(src + 2);
        out[dst++] = readBe16(src + 4);
        out[dst++] = readBe16(src + 6);
        src += 8;
      } else if (colorType === 2) {
        const r = readBe16(src);
        const g = readBe16(src + 2);
        const b = readBe16(src + 4);
        out[dst++] = r;
        out[dst++] = g;
        out[dst++] = b;
        out[dst++] = (trnsRgb !== null && r === trnsRgb[0] && g === trnsRgb[1] && b === trnsRgb[2]) ? 0 : 65535;
        src += 6;
      } else if (colorType === 4) {
        const g = readBe16(src);
        out[dst++] = g;
        out[dst++] = g;
        out[dst++] = g;
        out[dst++] = readBe16(src + 2);
        src += 4;
      } else {
        const g = readBe16(src);
        out[dst++] = g;
        out[dst++] = g;
        out[dst++] = g;
        out[dst++] = (trnsGray !== null && g === trnsGray) ? 0 : 65535;
        src += 2;
      }
    }
  }
  return { width, height, data: out };
}

type PlanarYuvFormatSpec = {
  readonly format: PlanarYuvFrame["format"];
  readonly bitDepth: 8 | 10 | 12;
  readonly bitShift: 0 | 6;
  readonly biplanar: boolean;
  readonly subX: 1 | 2;
  readonly subY: 1 | 2;
  readonly bytesPerSample: 1 | 2;
  readonly highBitDepth: boolean;
};

const PLANAR_YUV_FORMAT_SPECS: Readonly<Record<string, PlanarYuvFormatSpec>> = {
  I420P10: { format: "I420P10", bitDepth: 10, bitShift: 0, biplanar: false, subX: 2, subY: 2, bytesPerSample: 2, highBitDepth: true },
  I420P12: { format: "I420P12", bitDepth: 12, bitShift: 0, biplanar: false, subX: 2, subY: 2, bytesPerSample: 2, highBitDepth: true },
  I422P10: { format: "I422P10", bitDepth: 10, bitShift: 0, biplanar: false, subX: 2, subY: 1, bytesPerSample: 2, highBitDepth: true },
  I422P12: { format: "I422P12", bitDepth: 12, bitShift: 0, biplanar: false, subX: 2, subY: 1, bytesPerSample: 2, highBitDepth: true },
  I444P10: { format: "I444P10", bitDepth: 10, bitShift: 0, biplanar: false, subX: 1, subY: 1, bytesPerSample: 2, highBitDepth: true },
  I444P12: { format: "I444P12", bitDepth: 12, bitShift: 0, biplanar: false, subX: 1, subY: 1, bytesPerSample: 2, highBitDepth: true },
  P010: { format: "P010", bitDepth: 10, bitShift: 6, biplanar: true, subX: 2, subY: 2, bytesPerSample: 2, highBitDepth: true },
  I420: { format: "I420", bitDepth: 8, bitShift: 0, biplanar: false, subX: 2, subY: 2, bytesPerSample: 1, highBitDepth: false },
  I422: { format: "I422", bitDepth: 8, bitShift: 0, biplanar: false, subX: 2, subY: 1, bytesPerSample: 1, highBitDepth: false },
  I444: { format: "I444", bitDepth: 8, bitShift: 0, biplanar: false, subX: 1, subY: 1, bytesPerSample: 1, highBitDepth: false },
  NV12: { format: "NV12", bitDepth: 8, bitShift: 0, biplanar: true, subX: 2, subY: 2, bytesPerSample: 1, highBitDepth: false },
};

const MAX_POOLED_YUV_BUFFERS = 4;
const MAX_POOLED_YUV_TOTAL_BYTES = 64 * 1024 * 1024;
const pooledYuvBuffers: Uint8Array[] = [];
let pooledYuvTotalBytes = 0;

function acquireYuvBuffer(byteLength: number): Uint8Array {
  for (let i = pooledYuvBuffers.length - 1; i >= 0; i -= 1) {
    const candidate = pooledYuvBuffers[i]!;
    if (candidate.byteLength >= byteLength && candidate.byteLength <= byteLength * 2) {
      pooledYuvBuffers.splice(i, 1);
      pooledYuvTotalBytes = Math.max(0, pooledYuvTotalBytes - candidate.byteLength);
      return candidate.byteLength === byteLength ? candidate : candidate.subarray(0, byteLength);
    }
  }
  return new Uint8Array(byteLength);
}

function recycleYuvBuffer(buf: Uint8Array): void {
  const full = buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength
    ? buf
    : new Uint8Array(buf.buffer);
  if (full.byteLength === 0 || full.byteLength > MAX_POOLED_YUV_TOTAL_BYTES) return;
  while (
    pooledYuvBuffers.length >= MAX_POOLED_YUV_BUFFERS
    || pooledYuvTotalBytes + full.byteLength > MAX_POOLED_YUV_TOTAL_BYTES
  ) {
    const evicted = pooledYuvBuffers.shift();
    if (!evicted) break;
    pooledYuvTotalBytes = Math.max(0, pooledYuvTotalBytes - evicted.byteLength);
  }
  pooledYuvBuffers.push(full);
  pooledYuvTotalBytes += full.byteLength;
}

export function clearPlanarYuvBufferPool(): void {
  pooledYuvBuffers.length = 0;
  pooledYuvTotalBytes = 0;
}

export async function maybeExtractPlanarYuvFrame(
  frame: VideoFrame,
  interpretation: PictureProgramVideoSourceState["interpretation"] | undefined,
): Promise<PlanarYuvFrame | null> {
  const fmt = frame.format;
  if (typeof fmt !== "string") return null;
  const spec = PLANAR_YUV_FORMAT_SPECS[fmt];
  if (!spec) return null;
  const pic = interpretation?.picture;
  const needsCst = pic !== undefined && pictureNeedsColorSpaceTransform(pic);
  // Keep plain 8-bit SDR BT.709 on zero-copy `importExternalTexture`; extract raw planar YUV for all
  // 10/12-bit frames and any video requiring CST (HDR, Camera Log, Display P3, BT.2020, Linear) so
  // browser `importExternalTexture` never double-converts primaries or tone-maps behind our GPU CST.
  if (!spec.highBitDepth && !needsCst) return null;
  const vis = frame.visibleRect;
  const width = vis ? vis.width : frame.codedWidth;
  const height = vis ? vis.height : frame.codedHeight;
  if (width <= 0 || height <= 0) return null;
  const alloc = frame.allocationSize();
  if (alloc <= 0) return null;
  const buffer = acquireYuvBuffer(alloc);
  try {
    const layouts = await frame.copyTo(buffer);
    if (!layouts || layouts.length < (spec.biplanar ? 2 : 3)) {
      recycleYuvBuffer(buffer);
      return null;
    }
    let released = false;
    return {
      format: spec.format,
      bitDepth: spec.bitDepth,
      bitShift: spec.bitShift,
      biplanar: spec.biplanar,
      width,
      height,
      chromaWidth: Math.max(1, Math.ceil(width / spec.subX)),
      chromaHeight: Math.max(1, Math.ceil(height / spec.subY)),
      bytesPerSample: spec.bytesPerSample,
      buffer,
      planes: layouts.map(l => ({ offset: l.offset, stride: l.stride })),
      release() {
        if (released) return;
        released = true;
        recycleYuvBuffer(buffer);
      },
    };
  } catch {
    recycleYuvBuffer(buffer);
    return null;
  }
}
