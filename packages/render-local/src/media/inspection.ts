import { open, type FileHandle } from "node:fs/promises";
import type { MediaInspection, MediaRational } from "@hypit/media";
import { exactTemporalZero, type ExactTemporalValue } from "@hypit/temporal/algebra";
import { RefCountedSingleFlight } from "../single-flight.js";
import { runBoundedMediaProcess, runMediaProcessLines } from "./process.js";
import { createMediaInspectionCollector, parseMediaContainerIndex } from "./probe.js";

type InspectionOptions = {
  readonly ffprobePath?: string;
  readonly timeoutMs?: number;
  readonly maxProbeOutputBytes?: number;
  readonly signal?: AbortSignal;
};

function object(value: unknown, subject: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${subject} must be an object.`);
  }
  return value as Record<string, unknown>;
}

async function jsonProbe(
  executable: string,
  argv: readonly string[],
  options: Required<Pick<InspectionOptions, "timeoutMs" | "maxProbeOutputBytes">> & Pick<InspectionOptions, "signal">,
): Promise<Record<string, unknown>> {
  const bytes = await runBoundedMediaProcess({
    executable,
    argv,
    timeoutMs: options.timeoutMs,
    maxStdoutBytes: options.maxProbeOutputBytes,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  try {
    return object(JSON.parse(Buffer.from(bytes).toString("utf8")), "ffprobe response");
  } catch (error) {
    throw new Error("ffprobe returned invalid JSON.", { cause: error });
  }
}

const resolvedPixelFormatsByExecutable = new Map<string, readonly unknown[]>();
const pixelFormatProbeFlights = new RefCountedSingleFlight<readonly unknown[]>();

async function pixelFormats(
  executable: string,
  options: Required<Pick<InspectionOptions, "timeoutMs" | "maxProbeOutputBytes">> & Pick<InspectionOptions, "signal">,
): Promise<readonly unknown[]> {
  const cached = resolvedPixelFormatsByExecutable.get(executable);
  if (cached !== undefined) return cached;
  return await pixelFormatProbeFlights.run(
    executable,
    async (flightSignal) => {
      const value = await jsonProbe(executable, [
        "-v", "error", "-f", "lavfi", "-i", "color=s=2x2:d=0.001",
        "-print_format", "json", "-show_pixel_formats", "-show_entries",
        "pixel_format=name:pixel_format_flags=alpha,rgb:component=bit_depth",
      ], {
        timeoutMs: options.timeoutMs,
        maxProbeOutputBytes: options.maxProbeOutputBytes,
        signal: flightSignal,
      });
      const list = Array.isArray(value.pixel_formats) ? value.pixel_formats : [];
      resolvedPixelFormatsByExecutable.set(executable, list);
      return list;
    },
    options.signal,
  );
}

function resolvedOptions(options: InspectionOptions) {
  return {
    executable: options.ffprobePath ?? "ffprobe",
    timeoutMs: options.timeoutMs ?? 300_000,
    maxProbeOutputBytes: options.maxProbeOutputBytes ?? 16 * 1024 * 1024,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
}

const MAX_ISOBMFF_MOOV_BYTES = 64 * 1024 * 1024;
const ISOBMFF_LEADING_BOXES = new Set(["ftyp", "moov", "wide", "free", "skip", "mdat"]);

async function readExact(fh: FileHandle, buffer: Buffer, length: number, position: number): Promise<boolean> {
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await fh.read(buffer, offset, length - offset, position + offset);
    if (bytesRead <= 0) return false;
    offset += bytesRead;
  }
  return true;
}

type IsoBoxSlice = {
  readonly type: string;
  readonly payloadStart: number;
  readonly end: number;
};

function* iterIsoBoxes(buf: Buffer, start: number, end: number): Generator<IsoBoxSlice> {
  let pos = start;
  while (pos + 8 <= end) {
    const size32 = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    let headerSize = 8;
    let boxSize = size32;
    if (size32 === 1) {
      if (pos + 16 > end) break;
      const big = buf.readBigUInt64BE(pos + 8);
      if (big > BigInt(end - pos)) break;
      boxSize = Number(big);
      headerSize = 16;
    } else if (size32 === 0) {
      boxSize = end - pos;
    }
    if (boxSize < headerSize || pos + boxSize > end) break;
    yield { type, payloadStart: pos + headerSize, end: pos + boxSize };
    pos += boxSize;
  }
}

type VideoStreamDescriptor = {
  readonly index: number;
  readonly trackId?: number;
};

function parseStreamTrackId(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) return raw;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (/^0x[0-9a-f]+$/iu.test(trimmed)) {
    const n = Number.parseInt(trimmed, 16);
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  }
  if (/^[1-9]\d*$/u.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  }
  return undefined;
}

function extractVideoStreamDescriptors(metadata: Record<string, unknown>): readonly VideoStreamDescriptor[] {
  const streams = Array.isArray(metadata.streams) ? metadata.streams : [];
  const result: VideoStreamDescriptor[] = [];
  for (const raw of streams) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const s = raw as {
      readonly index?: unknown;
      readonly id?: unknown;
      readonly codec_type?: unknown;
      readonly disposition?: { readonly attached_pic?: unknown };
    };
    if (s.codec_type !== "video") continue;
    if (s.disposition?.attached_pic === 1 || s.disposition?.attached_pic === "1") continue;
    if (typeof s.index !== "number" || !Number.isSafeInteger(s.index) || s.index < 0) continue;
    const trackId = parseStreamTrackId(s.id);
    result.push({ index: s.index, ...(trackId === undefined ? {} : { trackId }) });
  }
  return result;
}

/**
 * Fast O(moov) ISOBMFF `stss`/`stsz` reader: derives exact `maxGopFrames` from container sync-sample
 * tables without touching `mdat` payload bytes (sub-millisecond even on multi-gigabyte 4K MOV/MP4).
 * Returns `null` for non-ISOBMFF or fragmented MP4 (`mvex` / `sampleCount === 0`) so packet fallback runs.
 */
async function probeIsobmffVideoMaxGopFrames(
  path: string,
  videoStreams: readonly VideoStreamDescriptor[],
): Promise<Map<number, number> | null> {
  let fh: FileHandle | undefined;
  try {
    fh = await open(path, "r");
    const fileSize = (await fh.stat()).size;
    if (fileSize < 16) return null;
    const headerBuf = Buffer.allocUnsafe(16);
    let pos = 0;
    let firstBox = true;
    let moovBuf: Buffer | null = null;
    while (pos + 8 <= fileSize) {
      const readLen = Math.min(16, fileSize - pos);
      if (!(await readExact(fh, headerBuf, readLen, pos))) break;
      const size32 = headerBuf.readUInt32BE(0);
      const type = headerBuf.toString("ascii", 4, 8);
      if (firstBox) {
        firstBox = false;
        if (!ISOBMFF_LEADING_BOXES.has(type)) return null;
      }
      let headerSize = 8;
      let boxSize = size32;
      if (size32 === 1) {
        if (readLen < 16) break;
        const big = headerBuf.readBigUInt64BE(8);
        if (big > BigInt(fileSize - pos)) break;
        boxSize = Number(big);
        headerSize = 16;
      } else if (size32 === 0) {
        boxSize = fileSize - pos;
      }
      if (boxSize < headerSize || pos + boxSize > fileSize) break;
      if (type === "moov") {
        const payloadLen = boxSize - headerSize;
        if (payloadLen <= 0 || payloadLen > MAX_ISOBMFF_MOOV_BYTES) return null;
        moovBuf = Buffer.allocUnsafe(payloadLen);
        if (!(await readExact(fh, moovBuf, payloadLen, pos + headerSize))) return null;
        break;
      }
      pos += boxSize;
    }
    if (moovBuf === null) return null;

    const parsedTracks: { readonly trackId?: number; readonly maxGopFrames: number }[] = [];
    for (const child of iterIsoBoxes(moovBuf, 0, moovBuf.length)) {
      if (child.type === "mvex") return null;
      if (child.type !== "trak") continue;
      let trackId: number | undefined;
      let isVideo = false;
      let sampleCount: number | undefined;
      let stssSlice: IsoBoxSlice | undefined;

      for (const trakChild of iterIsoBoxes(moovBuf, child.payloadStart, child.end)) {
        if (trakChild.type === "tkhd" && trakChild.end - trakChild.payloadStart >= 20) {
          const version = moovBuf.readUInt8(trakChild.payloadStart);
          if (version === 0) {
            trackId = moovBuf.readUInt32BE(trakChild.payloadStart + 12);
          } else if (version === 1 && trakChild.end - trakChild.payloadStart >= 28) {
            trackId = moovBuf.readUInt32BE(trakChild.payloadStart + 20);
          }
        } else if (trakChild.type === "mdia") {
          for (const mdiaChild of iterIsoBoxes(moovBuf, trakChild.payloadStart, trakChild.end)) {
            if (mdiaChild.type === "hdlr" && mdiaChild.end - mdiaChild.payloadStart >= 12) {
              isVideo = moovBuf.toString("ascii", mdiaChild.payloadStart + 8, mdiaChild.payloadStart + 12) === "vide";
            } else if (mdiaChild.type === "minf") {
              for (const minfChild of iterIsoBoxes(moovBuf, mdiaChild.payloadStart, mdiaChild.end)) {
                if (minfChild.type !== "stbl") continue;
                for (const stblChild of iterIsoBoxes(moovBuf, minfChild.payloadStart, minfChild.end)) {
                  if ((stblChild.type === "stsz" || stblChild.type === "stz2")
                    && stblChild.end - stblChild.payloadStart >= 12) {
                    sampleCount = moovBuf.readUInt32BE(stblChild.payloadStart + 8);
                  } else if (stblChild.type === "stss") {
                    stssSlice = stblChild;
                  }
                }
              }
            }
          }
        }
      }
      if (!isVideo) continue;
      if (sampleCount === undefined || sampleCount <= 0) return null;

      let maxGopFrames = 1;
      if (stssSlice !== undefined && stssSlice.end - stssSlice.payloadStart >= 8) {
        const entryCount = moovBuf.readUInt32BE(stssSlice.payloadStart + 4);
        const maxEntries = Math.floor((stssSlice.end - (stssSlice.payloadStart + 8)) / 4);
        const count = Math.min(entryCount, maxEntries);
        if (count <= 0) {
          maxGopFrames = sampleCount;
        } else {
          let maxGap = 1;
          let prevSync = 0;
          for (let i = 0; i < count; i++) {
            const syncSample = moovBuf.readUInt32BE(stssSlice.payloadStart + 8 + i * 4);
            if (syncSample === 0) continue;
            if (prevSync === 0) {
              if (syncSample > 1) maxGap = Math.max(maxGap, syncSample - 1);
            } else if (syncSample > prevSync) {
              maxGap = Math.max(maxGap, syncSample - prevSync);
            }
            prevSync = syncSample;
          }
          if (prevSync > 0 && sampleCount >= prevSync) {
            maxGap = Math.max(maxGap, sampleCount - prevSync + 1);
          } else if (prevSync === 0) {
            maxGap = sampleCount;
          }
          maxGopFrames = maxGap;
        }
      }
      parsedTracks.push({ ...(trackId === undefined ? {} : { trackId }), maxGopFrames });
    }

    if (parsedTracks.length === 0) return null;
    const byStreamIndex = new Map<number, number>();
    const byTrackId = new Map<number, number>();
    for (const track of parsedTracks) {
      if (track.trackId !== undefined) byTrackId.set(track.trackId, track.maxGopFrames);
    }
    for (const stream of videoStreams) {
      if (stream.trackId !== undefined) {
        const hit = byTrackId.get(stream.trackId);
        if (hit !== undefined) byStreamIndex.set(stream.index, hit);
      }
    }
    if (byStreamIndex.size < videoStreams.length && parsedTracks.length === videoStreams.length) {
      for (let i = 0; i < videoStreams.length; i++) {
        const stream = videoStreams[i]!;
        if (!byStreamIndex.has(stream.index)) {
          byStreamIndex.set(stream.index, parsedTracks[i]!.maxGopFrames);
        }
      }
    }
    return byStreamIndex.size > 0 ? byStreamIndex : null;
  } catch {
    return null;
  } finally {
    if (fh !== undefined) await fh.close().catch(() => undefined);
  }
}

/**
 * Bounded streaming packet-flag fallback for fragmented MP4 and non-ISOBMFF containers (MKV/WebM/TS/AVI).
 * Scans at most the opening 30 seconds of video packet flags (zero pixel decoding) in O(1) memory.
 */
async function probePacketIndexMaxGopFrames(
  path: string,
  targetStreams: ReadonlySet<number>,
  selected: Required<Pick<InspectionOptions, "timeoutMs" | "maxProbeOutputBytes">> & Pick<InspectionOptions, "signal"> & { readonly executable: string },
): Promise<Map<number, number>> {
  const stats = new Map<number, { count: number; lastKeyIndex: number; maxGap: number }>();
  try {
    await runMediaProcessLines({
      executable: selected.executable,
      argv: [
        "-v", "error",
        "-select_streams", "v",
        "-read_intervals", "%+30",
        "-show_entries", "packet=stream_index,flags",
        "-of", "compact=p=0:nk=0",
        path,
      ],
      timeoutMs: Math.min(selected.timeoutMs, 30_000),
      maxLineBytes: 16_384,
      onLine(line) {
        if (line.length === 0) return;
        let streamIndex: number | undefined;
        let flags = "";
        for (const field of line.split("|")) {
          const sep = field.indexOf("=");
          if (sep <= 0) continue;
          const k = field.slice(0, sep);
          const v = field.slice(sep + 1);
          if (k === "stream_index") {
            const n = Number(v);
            if (Number.isSafeInteger(n) && n >= 0) streamIndex = n;
          } else if (k === "flags") {
            flags = v;
          }
        }
        if (streamIndex === undefined || !targetStreams.has(streamIndex)) return;
        let state = stats.get(streamIndex);
        if (state === undefined) {
          state = { count: 0, lastKeyIndex: -1, maxGap: 0 };
          stats.set(streamIndex, state);
        }
        const i = state.count;
        state.count += 1;
        if (flags.includes("K")) {
          if (state.lastKeyIndex >= 0) {
            const gap = i - state.lastKeyIndex;
            if (gap > state.maxGap) state.maxGap = gap;
          } else if (i > 0 && i > state.maxGap) {
            state.maxGap = i;
          }
          state.lastKeyIndex = i;
        }
      },
      ...(selected.signal === undefined ? {} : { signal: selected.signal }),
    });
  } catch (error) {
    if (selected.signal?.aborted) throw error;
  }
  const result = new Map<number, number>();
  for (const [streamIndex, state] of stats) {
    if (state.count <= 0) continue;
    const trailing = state.lastKeyIndex >= 0 ? state.count - state.lastKeyIndex : state.count;
    const maxGap = Math.max(1, state.maxGap, trailing);
    result.set(streamIndex, maxGap);
  }
  return result;
}

async function measureVideoMaxGopFramesByStream(
  path: string,
  metadata: Record<string, unknown>,
  selected: Required<Pick<InspectionOptions, "timeoutMs" | "maxProbeOutputBytes">> & Pick<InspectionOptions, "signal"> & { readonly executable: string },
): Promise<ReadonlyMap<number, number> | undefined> {
  const videoStreams = extractVideoStreamDescriptors(metadata);
  if (videoStreams.length === 0) return undefined;
  const isoResult = await probeIsobmffVideoMaxGopFrames(path, videoStreams);
  const resolved = new Map<number, number>(isoResult ?? []);
  const missing = new Set<number>();
  for (const stream of videoStreams) {
    if (!resolved.has(stream.index)) missing.add(stream.index);
  }
  if (missing.size > 0) {
    const packetResult = await probePacketIndexMaxGopFrames(path, missing, selected);
    for (const [idx, gop] of packetResult) resolved.set(idx, gop);
  }
  return resolved.size > 0 ? resolved : undefined;
}

export async function inspectMediaFileFromContainerIndex(
  path: string,
  options: InspectionOptions & { readonly constantPicture?: boolean } = {},
): Promise<MediaInspection> {
  const selected = resolvedOptions(options);
  const [metadata, formats] = await Promise.all([
    jsonProbe(selected.executable, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", path], selected),
    pixelFormats(selected.executable, selected),
  ]);
  const maxGopFramesByStream = options.constantPicture === true
    ? undefined
    : await measureVideoMaxGopFramesByStream(path, metadata, selected);
  return parseMediaContainerIndex({ ...metadata, pixel_formats: formats }, {
    ...(options.constantPicture === undefined ? {} : { constantPicture: options.constantPicture }),
    ...(maxGopFramesByStream === undefined ? {} : { maxGopFramesByStream }),
  });
}

export async function inspectMediaFileByDecodedUnits(
  path: string,
  options: InspectionOptions = {},
): Promise<MediaInspection> {
  const selected = resolvedOptions(options);
  const [metadata, formats] = await Promise.all([
    jsonProbe(selected.executable, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", path], selected),
    pixelFormats(selected.executable, selected),
  ]);
  const collector = createMediaInspectionCollector({ ...metadata, pixel_formats: formats }, {
    timingSource: "decoded-frames",
  });
  await runMediaProcessLines({
    executable: selected.executable,
    argv: [
      "-v", "error", "-show_frames",
      "-show_entries", "frame=media_type,stream_index,pts,best_effort_timestamp,duration,pkt_duration,nb_samples,key_frame",
      "-of", "compact=p=0:nk=0", path,
    ],
    timeoutMs: selected.timeoutMs,
    maxLineBytes: selected.maxProbeOutputBytes,
    onLine(line) {
      if (line.length === 0) return;
      const frame: Record<string, string> = {};
      for (const field of line.split("|")) {
        const separator = field.indexOf("=");
        if (separator > 0) frame[field.slice(0, separator)] = field.slice(separator + 1);
      }
      collector.observe(frame);
    },
    ...(selected.signal === undefined ? {} : { signal: selected.signal }),
  });
  return collector.finish();
}

/** Inspect the primary signal and establish its timing for project adoption. */
export async function inspectMediaFileForAdoption(
  path: string, mediaType: string, options: InspectionOptions = {},
): Promise<MediaInspection> {
  const constantPicture = mediaType.startsWith("image/");
  const inspection = await inspectMediaFileFromContainerIndex(path, { ...options, constantPicture });
  const primary = mediaType.startsWith("audio/") ? "audio" : "picture";
  const hasTimedPrimary = inspection.streams.some(stream =>
    stream.kind === primary && !stream.disposition.attachedPicture && stream.startPts !== undefined && stream.endPts !== undefined);
  const audioStreamsComplete = inspection.streams.every(stream =>
    stream.kind !== "audio" || (stream.startPts !== undefined && stream.endPts !== undefined));
  if (constantPicture || (hasTimedPrimary && audioStreamsComplete)) {
    return inspection;
  }
  return await inspectMediaFileByDecodedUnits(path, options);
}

export type LocalVideoStreamSummary = {
  readonly codec?: string;
  readonly pixFmt?: string;
  readonly avgFrameRate?: MediaRational;
  readonly presentationStart?: ExactTemporalValue;
};

const maximumCachedStreamSummaries = 256;
const videoStreamSummaryCache = new Map<string, LocalVideoStreamSummary>();

function parsePositiveRational(raw: unknown): MediaRational | undefined {
  if (typeof raw !== "string") return undefined;
  const match = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(raw);
  if (match === null) return undefined;
  const numerator = Number(match[1]);
  const denominator = Number(match[2]);
  return Number.isSafeInteger(numerator) && Number.isSafeInteger(denominator)
    ? { numerator, denominator }
    : undefined;
}

/**
 * Single cached lightweight container-header video stream probe owned by `@hypit/render-local/media`.
 * Reads codec, pixel format, average frame rate, and exact `presentationStart` without decoding frames.
 */
export async function probeLocalVideoStreamSummary(input: {
  readonly sourcePath: string;
  readonly streamIndex: number;
  readonly sourceVersion?: string;
  readonly ffprobePath?: string;
  readonly signal?: AbortSignal;
}): Promise<LocalVideoStreamSummary> {
  const executable = input.ffprobePath ?? "ffprobe";
  const cacheKey = input.sourceVersion === undefined
    ? undefined
    : `${executable}\u0000${input.sourceVersion}\u0000${input.streamIndex}`;
  if (cacheKey !== undefined) {
    const hit = videoStreamSummaryCache.get(cacheKey);
    if (hit !== undefined) {
      videoStreamSummaryCache.delete(cacheKey);
      videoStreamSummaryCache.set(cacheKey, hit);
      return hit;
    }
  }
  try {
    const parsed = await jsonProbe(executable, [
      "-v", "error",
      "-select_streams", String(input.streamIndex),
      "-show_entries", "stream=codec_name,pix_fmt,avg_frame_rate,start_pts,time_base",
      "-of", "json",
      input.sourcePath,
    ], {
      timeoutMs: 15_000,
      maxProbeOutputBytes: 1024 * 1024,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const stream = streams[0] as {
      readonly codec_name?: unknown;
      readonly pix_fmt?: unknown;
      readonly avg_frame_rate?: unknown;
      readonly start_pts?: unknown;
      readonly time_base?: unknown;
    } | undefined;
    const avgFrameRate = parsePositiveRational(stream?.avg_frame_rate);
    const timeBase = parsePositiveRational(stream?.time_base);
    let presentationStart: ExactTemporalValue | undefined;
    const rawStartPts = stream?.start_pts;
    if (timeBase !== undefined && (typeof rawStartPts === "number" || typeof rawStartPts === "string")) {
      const rawStr = typeof rawStartPts === "number" ? String(Math.trunc(rawStartPts)) : rawStartPts.trim();
      if (/^-?\d+$/u.test(rawStr)) {
        const ticksBig = BigInt(rawStr);
        presentationStart = ticksBig === 0n ? exactTemporalZero() : { ticks: ticksBig.toString(), timeBase };
      }
    }
    const info: LocalVideoStreamSummary = {
      ...(typeof stream?.codec_name === "string" && stream.codec_name.length > 0 ? { codec: stream.codec_name.toLowerCase() } : {}),
      ...(typeof stream?.pix_fmt === "string" && stream.pix_fmt.length > 0 ? { pixFmt: stream.pix_fmt.toLowerCase() } : {}),
      ...(avgFrameRate === undefined ? {} : { avgFrameRate }),
      ...(presentationStart === undefined ? {} : { presentationStart }),
    };
    if (cacheKey !== undefined) {
      videoStreamSummaryCache.set(cacheKey, info);
      while (videoStreamSummaryCache.size > maximumCachedStreamSummaries) {
        const oldest = videoStreamSummaryCache.keys().next().value;
        if (oldest === undefined) break;
        videoStreamSummaryCache.delete(oldest);
      }
    }
    return info;
  } catch (error) {
    if (input.signal?.aborted) throw error;
    return {};
  }
}
