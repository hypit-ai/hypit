import type { MediaSourcePreviewBlock } from "@hypit/media";

/** One preview block plus optional raw payload bytes (PNG image or UTF-8 JSON peaks). */
export type PreviewWireBlock = MediaSourcePreviewBlock & {
  readonly mediaType?: string;
  readonly bytes?: Uint8Array;
};

type WireHeaderBlock = MediaSourcePreviewBlock & {
  readonly mediaType?: string;
  readonly byteLength?: number;
};

type WireHeader = {
  readonly version: 1;
  readonly blocks: readonly WireHeaderBlock[];
};

const wireEncoder = new TextEncoder();
const wireDecoder = new TextDecoder();

/**
 * Framed binary wire format for single-hop content-addressed preview GET responses:
 *   [4-byte uint32 LE headerByteLength][UTF-8 JSON WireHeader][concatenated raw block bytes]
 */
export function encodePreviewBlocks(blocks: readonly PreviewWireBlock[]): Uint8Array {
  let payloadLength = 0;
  const headerBlocks: WireHeaderBlock[] = [];
  for (const { bytes, ...metadata } of blocks) {
    if (bytes !== undefined) {
      payloadLength += bytes.byteLength;
      headerBlocks.push({ ...metadata, byteLength: bytes.byteLength });
    } else {
      headerBlocks.push(metadata);
    }
  }
  const headerBytes = wireEncoder.encode(JSON.stringify({ version: 1, blocks: headerBlocks } satisfies WireHeader));
  const out = new Uint8Array(4 + headerBytes.byteLength + payloadLength);
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(0, headerBytes.byteLength, true);
  out.set(headerBytes, 4);
  let offset = 4 + headerBytes.byteLength;
  for (const block of blocks) {
    if (block.bytes === undefined) continue;
    out.set(block.bytes, offset);
    offset += block.bytes.byteLength;
  }
  return out;
}

/** Decode a framed binary preview response with zero-copy byte slices. */
export function decodePreviewBlocks(buffer: Uint8Array): readonly PreviewWireBlock[] {
  if (buffer.byteLength < 4) throw new Error("Preview response is truncated.");
  const headerLength = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).getUint32(0, true);
  if (4 + headerLength > buffer.byteLength) throw new Error("Preview response header exceeds payload.");
  const parsed = JSON.parse(wireDecoder.decode(buffer.subarray(4, 4 + headerLength))) as Partial<WireHeader>;
  if (parsed.version !== 1 || !Array.isArray(parsed.blocks)) {
    throw new Error("Preview response header is invalid.");
  }
  let offset = 4 + headerLength;
  const blocks: PreviewWireBlock[] = [];
  for (const entry of parsed.blocks) {
    const { byteLength, ...metadata } = entry;
    if (byteLength === undefined) {
      blocks.push(metadata);
      continue;
    }
    if (!Number.isSafeInteger(byteLength) || byteLength < 0 || offset + byteLength > buffer.byteLength) {
      throw new Error("Preview response block payload exceeds buffer bounds.");
    }
    blocks.push({ ...metadata, bytes: buffer.subarray(offset, offset + byteLength) });
    offset += byteLength;
  }
  if (offset !== buffer.byteLength) throw new Error("Preview response has trailing bytes.");
  return blocks;
}
