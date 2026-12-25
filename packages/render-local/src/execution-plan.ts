import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, open, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  computeCanonicalVideoTiming,
  evaluateVideoSourceAtFrame,
  isIdentityMat4,
  readMp4VideoTimescale,
  rectContains,
  type PictureFrameRate,
  type PictureFrameSpan,
  type PictureProgram,
  type PictureRasterRequest,
  type PictureVideoSource,
  type PictureCompositorNode,
  type PictureOutputColorimetry,
} from "@hypit/picture-program";
import {
  computeH264TargetBitrate,
  videoDeliveryFormatSpec,
  type PictureRenderSegmentArtifact,
  type PictureRenderSegmentStore,
  type PictureVideoDeliveryCacheHint,
  type PictureVideoFormat,
} from "@hypit/picture-program/video";
import {
  rational,
  rationalToNumber,
} from "@hypit/temporal/algebra";
import { localVideoFrameOrdinal } from "./media/index.js";
import type { PictureSourceFrameIndexReader } from "./types.js";

const execFileAsync = promisify(execFile);

export type DeliveryExecutionSegment =
  | {
      readonly kind: "cached-segment";
      readonly startFrame: number;
      readonly endFrameExclusive: number;
      readonly signature: string;
      readonly artifact: PictureRenderSegmentArtifact;
    }
  | {
      readonly kind: "passthrough-copy";
      readonly startFrame: number;
      readonly endFrameExclusive: number;
      readonly sourceAddress: string;
      readonly streamIndex: number;
      readonly sourceStartSec: number;
      readonly startAtOrigin: boolean;
      readonly coversFullSource: boolean;
      readonly frameCount: number;
      readonly codec: string;
      readonly timeBaseKey?: string;
    }
  | {
      readonly kind: "gpu-render";
      readonly startFrame: number;
      readonly endFrameExclusive: number;
    };

export type DeliveryExecutionPlan = {
  readonly range: PictureFrameSpan;
  readonly segments: readonly DeliveryExecutionSegment[];
  readonly cachedFrames: number;
  readonly passthroughFrames: number;
  readonly gpuFrames: number;
  /** Observed codec/colorimetry required for bitstream-homogeneous lossless concat when cached segments are present. */
  readonly expectedCodec?: string;
  readonly expectedColorimetry?: PictureOutputColorimetry;
};

export type PlanDeliveryExecutionInput = {
  readonly program: PictureProgram;
  readonly range: PictureFrameSpan;
  readonly quality: PictureRasterRequest["quality"];
  readonly format: PictureVideoFormat;
  readonly alpha: "opaque" | "straight";
  /** Allow stream-copy passthrough and cached MP4 segment reuse (true for opaque WebCodecs MP4). */
  readonly allowEncodedReuse?: boolean;
  readonly smartRender?: boolean;
  readonly segmentStore?: PictureRenderSegmentStore;
  readonly cache?: PictureVideoDeliveryCacheHint;
  /** Materialize `client-opfs` cached segments onto host disk via on-demand upload (defaults to true for Host delivery; false for client-side local muxing). */
  readonly materializeClientOpfs?: boolean;
  readonly indexVideoFrames?: PictureSourceFrameIndexReader;
  readonly ffprobePath?: string;
  readonly signal?: AbortSignal;
};

function colorimetryKey(value: PictureOutputColorimetry | undefined): string {
  if (value === undefined) return "default";
  return `${value.primaries}:${value.transfer}:${value.matrix}:${value.range}`;
}

function escapeConcatPath(filePath: string): string {
  return filePath.replaceAll("'", "'\\''");
}

function spansOverlapRange(spans: readonly PictureFrameSpan[] | undefined, startFrame: number, endFrameExclusive: number): boolean {
  if (spans === undefined || spans.length === 0) return false;
  return spans.some(span => span.startFrame < endFrameExclusive && span.endFrameExclusive > startFrame);
}

function spansCoverRange(spans: readonly PictureFrameSpan[] | undefined, startFrame: number, endFrameExclusive: number): boolean {
  if (spans === undefined || spans.length === 0) return false;
  let cursor = startFrame;
  for (const span of spans) {
    if (span.endFrameExclusive <= cursor) continue;
    if (span.startFrame > cursor) return false;
    cursor = Math.min(endFrameExclusive, span.endFrameExclusive);
    if (cursor >= endFrameExclusive) return true;
  }
  return false;
}

function findSoleUnmodifiedVideoSource(
  program: PictureProgram,
  startFrame: number,
  endFrameExclusive: number,
): PictureVideoSource | undefined {
  const { compositor, spans } = program.document;
  if ((program.document.workingSpace?.colorSpace ?? compositor.workingSpace?.colorSpace) === "linear-srgb") {
    return undefined;
  }
  const canvasRect = { x: 0, y: 0, width: program.canvas.width, height: program.canvas.height };
  const videoById = new Map(program.videoSources.map(src => [src.id, src] as const));
  let curId: string | undefined = compositor.root;
  const seen = new Set<string>();
  while (curId !== undefined) {
    if (seen.has(curId)) return undefined;
    seen.add(curId);
    const node: PictureCompositorNode | undefined = compositor.nodes[curId];
    if (node === undefined) return undefined;
    if (!spansCoverRange(spans[curId], startFrame, endFrameExclusive)) return undefined;
    if (node.kind === "box") {
      if (node.opacity !== undefined && Math.abs(node.opacity - 1) >= 1e-6) return undefined;
      if (node.blendMode !== undefined && node.blendMode !== "normal") return undefined;
      if (node.clip === true && !rectContains(node.reference, canvasRect)) return undefined;
      if (node.matrix !== undefined && !isIdentityMat4(node.matrix)) return undefined;
      if (node.scale !== undefined && Math.abs(node.scale - 1) >= 1e-6) return undefined;
      if (node.offset !== undefined && (Math.abs(node.offset[0]) >= 1e-6 || Math.abs(node.offset[1]) >= 1e-6)) return undefined;
      const activeChildren: readonly string[] = node.children.filter(
        (cid: string) => spansOverlapRange(spans[cid], startFrame, endFrameExclusive),
      );
      if (activeChildren.length !== 1) return undefined;
      curId = activeChildren[0];
      continue;
    }
    if (node.kind === "remap") {
      if (!isIdentityMat4(node.matrix)) return undefined;
      curId = node.input;
      continue;
    }
    if (node.kind === "crop") {
      if (!rectContains(node.rect, canvasRect)) return undefined;
      curId = node.input;
      continue;
    }
    if (node.kind !== "video") return undefined;
    if (
      Math.abs(node.reference.x) >= 1e-6
      || Math.abs(node.reference.y) >= 1e-6
      || Math.abs(node.reference.width - program.canvas.width) >= 1e-6
      || Math.abs(node.reference.height - program.canvas.height) >= 1e-6
    ) {
      return undefined;
    }
    const src = videoById.get(node.sourceId);
    if (src === undefined) return undefined;
    const isMp4 = src.resource.mediaType === "video/mp4" || src.resource.address.toLowerCase().endsWith(".mp4");
    if (!isMp4) return undefined;
    const interp = src.interpretation;
    if (
      interp.codedWidth !== program.canvas.width
      || interp.codedHeight !== program.canvas.height
      || interp.rotationDegrees !== 0
      || interp.sampleAspectRatio.numerator !== interp.sampleAspectRatio.denominator
      || interp.picture.alphaMode !== "opaque"
      || interp.picture.bitDepth !== 8
      || interp.picture.colorPrimaries !== "bt709"
      || (interp.picture.colorTransfer !== "bt709" && interp.picture.colorTransfer !== "srgb")
      || interp.picture.colorMatrix !== "bt709"
      || interp.picture.colorRange !== "limited"
    ) {
      return undefined;
    }
    const clock = { frameRate: program.frameRate };
    for (let f = startFrame; f < endFrameExclusive; f += 1) {
      if (evaluateVideoSourceAtFrame(src, f, clock) === undefined) return undefined;
    }
    return src;
  }
  return undefined;
}

type ProbedH264PassthroughSource = {
  readonly index: {
    readonly codec: string;
    readonly width: number;
    readonly height: number;
    readonly timestamps: readonly bigint[];
    readonly keyframes: readonly number[];
    readonly timeBase: { readonly numerator: bigint; readonly denominator: bigint };
    readonly avgFrameRate?: { readonly numerator: bigint; readonly denominator: bigint };
  };
  readonly profileKey: string;
  readonly timeBaseKey: string;
};

/**
 * Fast container-level H.264 stream + packet index probe (zero pixel decoding).
 * Reads stream profile/level/pix_fmt/extradata_hash and packet PTS/keyframe flags
 * in a single ~30-50ms ffprobe pass instead of decoding every frame on CPU.
 */
async function probeH264PassthroughSource(
  address: string,
  streamIndex: number,
  ffprobePath: string,
  signal?: AbortSignal,
): Promise<ProbedH264PassthroughSource | undefined> {
  try {
    const { stdout } = await execFileAsync(ffprobePath, [
      "-v", "error",
      "-select_streams", String(streamIndex),
      "-show_data_hash", "sha256",
      "-show_entries", "stream=index,codec_name,profile,level,pix_fmt,width,height,time_base,avg_frame_rate,start_pts,start_time,extradata_hash,color_primaries,color_transfer,color_space,color_range:packet=pts,dts,flags",
      "-of", "compact=print_section=1:nokey=0",
      address,
    ], {
      timeout: 30_000,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      ...(signal === undefined ? {} : { signal }),
    });

    let codec: string | undefined;
    let profile = "";
    let level = "";
    let pixFmt = "";
    let width = 0;
    let height = 0;
    let timeBase: { readonly numerator: bigint; readonly denominator: bigint } | undefined;
    let avgFrameRate: { readonly numerator: bigint; readonly denominator: bigint } | undefined;
    let timeBaseKey = "";
    let startPts: bigint | undefined;
    let startTime = 0;
    let extradataHash = "";
    let colorPrimaries = "";
    let colorTransfer = "";
    let colorSpace = "";
    let colorRange = "";
    const packets: { readonly pts: bigint; readonly key: boolean; openGop: boolean }[] = [];
    let needsSort = false;
    let lastKeyIndex = -1;
    let lastKeyPts: bigint | undefined;

    for (const line of stdout.split(/\r?\n/u)) {
      if (line.length === 0) continue;
      if (line.startsWith("packet|")) {
        let ptsStr: string | undefined;
        let flagsStr = "";
        for (const field of line.split("|").slice(1)) {
          const eq = field.indexOf("=");
          if (eq <= 0) continue;
          const k = field.slice(0, eq);
          const v = field.slice(eq + 1);
          if (k === "pts") ptsStr = v;
          else if (k === "flags") flagsStr = v;
        }
        if (ptsStr === undefined || !/^-?\d+$/u.test(ptsStr)) return undefined;
        const pts = BigInt(ptsStr);
        const isKey = flagsStr.includes("K");
        const prev = packets.at(-1);
        if (prev !== undefined && pts < prev.pts) needsSort = true;
        if (isKey) {
          lastKeyIndex = packets.length;
          lastKeyPts = pts;
        } else if (lastKeyPts !== undefined && pts < lastKeyPts && lastKeyIndex >= 0) {
          // Open-GOP leading RASL B-frame whose presentation precedes its anchor keyframe:
          // stream-copying from this keyframe would drop preceding reference pictures.
          packets[lastKeyIndex]!.openGop = true;
        }
        packets.push({ pts, key: isKey, openGop: false });
        continue;
      }
      if (line.startsWith("stream|")) {
        const fields = new Map<string, string>();
        for (const field of line.split("|").slice(1)) {
          const eq = field.indexOf("=");
          if (eq > 0) fields.set(field.slice(0, eq), field.slice(eq + 1));
        }
        if (Number(fields.get("index")) !== streamIndex) continue;
        codec = fields.get("codec_name");
        profile = fields.get("profile") ?? "";
        level = fields.get("level") ?? "";
        pixFmt = fields.get("pix_fmt") ?? "";
        width = Number(fields.get("width") ?? 0);
        height = Number(fields.get("height") ?? 0);
        const startPtsStr = fields.get("start_pts");
        if (startPtsStr !== undefined && /^-?\d+$/u.test(startPtsStr)) startPts = BigInt(startPtsStr);
        startTime = Number(fields.get("start_time") ?? 0);
        extradataHash = fields.get("extradata_hash") ?? "";
        colorPrimaries = (fields.get("color_primaries") ?? "").toLowerCase();
        colorTransfer = (fields.get("color_transfer") ?? "").toLowerCase();
        colorSpace = (fields.get("color_space") ?? "").toLowerCase();
        colorRange = (fields.get("color_range") ?? "").toLowerCase();
        const tbRaw = fields.get("time_base") ?? "";
        const base = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(tbRaw);
        if (base !== null) {
          timeBase = { numerator: BigInt(base[1]!), denominator: BigInt(base[2]!) };
          timeBaseKey = tbRaw;
        }
        const afrRaw = fields.get("avg_frame_rate") ?? "";
        const afr = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(afrRaw);
        if (afr !== null) {
          avgFrameRate = { numerator: BigInt(afr[1]!), denominator: BigInt(afr[2]!) };
        }
      }
    }

    if (
      codec !== "h264"
      || pixFmt !== "yuv420p"
      || profile.length === 0
      || !Number.isSafeInteger(width) || width <= 0
      || !Number.isSafeInteger(height) || height <= 0
      || timeBase === undefined
      || packets.length === 0
      || extradataHash.length === 0
    ) {
      return undefined;
    }
    if ((startPts !== undefined && startPts !== 0n) || !Number.isFinite(startTime) || Math.abs(startTime) > 1e-6) {
      return undefined;
    }
    // Reject bitstreams whose actual container colorimetry contradicts SDR BT.709 limited delivery
    // (prevents `asset.reinterpret` overrides on BT.601/PQ/HLG/full-range footage from bypassing GPU CST).
    const isUnknownOrEmpty = (v: string): boolean => v.length === 0 || v === "unknown" || v === "reserved" || v === "unspecified";
    if (!isUnknownOrEmpty(colorPrimaries) && colorPrimaries !== "bt709") return undefined;
    if (!isUnknownOrEmpty(colorTransfer) && colorTransfer !== "bt709" && colorTransfer !== "iec61966-2-1") return undefined;
    if (!isUnknownOrEmpty(colorSpace) && colorSpace !== "bt709") return undefined;
    if (!isUnknownOrEmpty(colorRange) && colorRange !== "tv") return undefined;

    if (needsSort) {
      packets.sort((a, b) => (a.pts < b.pts ? -1 : a.pts > b.pts ? 1 : 0));
    }
    const timestamps: bigint[] = [];
    const keyframes: number[] = [];
    for (let i = 0; i < packets.length; i += 1) {
      const pkt = packets[i]!;
      if (i > 0 && pkt.pts <= timestamps[i - 1]!) return undefined;
      if (pkt.key && !pkt.openGop) keyframes.push(i);
      timestamps.push(pkt.pts);
    }
    if (keyframes.length === 0) return undefined;

    return {
      index: {
        codec,
        width,
        height,
        timestamps,
        keyframes,
        timeBase,
        ...(avgFrameRate === undefined ? {} : { avgFrameRate }),
      },
      profileKey: `${codec}:${profile}:${level}:${pixFmt}:${width}x${height}:${extradataHash}:${colorPrimaries || "unknown"}:${colorTransfer || "unknown"}:${colorSpace || "unknown"}:${colorRange || "unknown"}`,
      timeBaseKey,
    };
  } catch {
    return undefined;
  }
}

async function tryPlanFullPassthrough(input: {
  readonly program: PictureProgram;
  readonly range: PictureFrameSpan;
  readonly ffprobePath: string;
  readonly signal?: AbortSignal;
}): Promise<readonly Extract<DeliveryExecutionSegment, { readonly kind: "passthrough-copy" }>[] | undefined> {
  const { program, range, ffprobePath, signal } = input;
  if (program.document.workingSpace?.colorSpace === "linear-srgb") return undefined;
  const boundaries = new Set<number>([range.startFrame, range.endFrameExclusive]);
  for (const nodeSpans of Object.values(program.document.spans)) {
    for (const span of nodeSpans) {
      if (span.startFrame > range.startFrame && span.startFrame < range.endFrameExclusive) {
        boundaries.add(span.startFrame);
      }
      if (span.endFrameExclusive > range.startFrame && span.endFrameExclusive < range.endFrameExclusive) {
        boundaries.add(span.endFrameExclusive);
      }
    }
  }
  const sorted = [...boundaries].sort((a, b) => a - b);
  const rawSpans: { startFrame: number; endFrameExclusive: number; source: PictureVideoSource }[] = [];
  for (let i = 0; i + 1 < sorted.length; i += 1) {
    const s = sorted[i]!;
    const e = sorted[i + 1]!;
    if (e <= s) continue;
    const src = findSoleUnmodifiedVideoSource(program, s, e);
    if (src === undefined) return undefined;
    const prev = rawSpans.at(-1);
    if (prev !== undefined && prev.source.id === src.id && prev.endFrameExclusive === s) {
      prev.endFrameExclusive = e;
    } else {
      rawSpans.push({ startFrame: s, endFrameExclusive: e, source: src });
    }
  }
  if (rawSpans.length === 0) return undefined;

  // Probe all distinct sources in parallel using container-level packet index (zero pixel decoding).
  const distinctKeys = new Map<string, { readonly address: string; readonly streamIndex: number }>();
  for (const span of rawSpans) {
    const k = `${span.source.resource.address}#${span.source.streamIndex}`;
    if (!distinctKeys.has(k)) {
      distinctKeys.set(k, { address: span.source.resource.address, streamIndex: span.source.streamIndex });
    }
  }
  const probedEntries = await Promise.all(
    [...distinctKeys.entries()].map(async ([k, target]) => [
      k,
      await probeH264PassthroughSource(target.address, target.streamIndex, ffprobePath, signal),
    ] as const),
  );
  const probedBySource = new Map<string, ProbedH264PassthroughSource>();
  let commonProfileKey: string | undefined;
  for (const [k, probed] of probedEntries) {
    if (probed === undefined) return undefined;
    if (commonProfileKey === undefined) commonProfileKey = probed.profileKey;
    else if (probed.profileKey !== commonProfileKey) return undefined;
    probedBySource.set(k, probed);
  }

  const progNum = BigInt(program.frameRate.numerator);
  const progDen = BigInt(program.frameRate.denominator);
  const segments: Extract<DeliveryExecutionSegment, { readonly kind: "passthrough-copy" }>[] = [];

  for (const span of rawSpans) {
    signal?.throwIfAborted();
    const { source, startFrame, endFrameExclusive } = span;
    const frameCount = endFrameExclusive - startFrame;
    const probed = probedBySource.get(`${source.resource.address}#${source.streamIndex}`);
    if (probed === undefined) return undefined;
    const { index, timeBaseKey } = probed;
    if (
      index.codec !== "h264"
      || index.width !== program.canvas.width
      || index.height !== program.canvas.height
      || index.keyframes.length === 0
    ) {
      return undefined;
    }
    if (source.reconstruction?.kind === "frame-blend" || source.reconstruction?.kind === "optical-flow") {
      return undefined; // Frame-blend and optical-flow interpolation always execute on the GPU compositor.
    }
    const clock = { frameRate: program.frameRate };
    const ordinals: number[] = [];
    for (let f = startFrame; f < endFrameExclusive; f += 1) {
      const sample = evaluateVideoSourceAtFrame(source, f, clock);
      if (sample === undefined) return undefined;
      const ord = localVideoFrameOrdinal(
        index,
        sample.position,
        sample.sourceSide,
        source.reconstruction?.kind,
        source.presentationStart,
      );
      if (ordinals.length > 0 && ord !== ordinals[ordinals.length - 1]! + 1) {
        return undefined; // Non-1:1 cadence (speed ramp, VFR drop/dup, or CFR conversion) -> must GPU render.
      }
      ordinals.push(ord);
    }
    const ordStart = ordinals[0]!;
    const ordEndExclusive = ordinals[ordinals.length - 1]! + 1;
    const keyframeSet = new Set(index.keyframes);
    const startAligned = keyframeSet.has(ordStart);
    const endAligned = ordEndExclusive === index.timestamps.length || keyframeSet.has(ordEndExclusive);
    if (!startAligned || !endAligned) return undefined;

    // Verify exact rational CFR cadence against output frame rate with zero floating-point tolerance.
    const tbNum = index.timeBase.numerator;
    const tbDen = index.timeBase.denominator;
    if (frameCount > 1) {
      const expectedScaled = tbDen * progDen;
      for (let ord = ordStart; ord + 1 < ordEndExclusive; ord += 1) {
        const deltaPts = index.timestamps[ord + 1]! - index.timestamps[ord]!;
        if (deltaPts * tbNum * progNum !== expectedScaled) {
          return undefined;
        }
      }
    } else if (
      index.avgFrameRate === undefined
      || index.avgFrameRate.numerator * progDen !== index.avgFrameRate.denominator * progNum
    ) {
      return undefined;
    }

    const sourceStartSec = Math.max(0, rationalToNumber(rational(index.timestamps[ordStart]! * tbNum, tbDen)));
    segments.push({
      kind: "passthrough-copy",
      startFrame,
      endFrameExclusive,
      sourceAddress: source.resource.address,
      streamIndex: source.streamIndex,
      sourceStartSec,
      startAtOrigin: ordStart === 0,
      coversFullSource: ordStart === 0 && ordEndExclusive === index.timestamps.length,
      frameCount,
      codec: "h264",
      timeBaseKey,
    });
  }

  return segments;
}

/**
 * Losslessly extract an IDR-aligned H.264 segment into an MP4 via `-c:v copy` (zero re-encoding).
 */
export async function extractPassthroughMp4Segment(input: {
  readonly segment: Extract<DeliveryExecutionSegment, { readonly kind: "passthrough-copy" }>;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly destination: string;
  readonly ffmpegPath: string;
  readonly audioPath?: string;
  readonly faststart?: boolean;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const { segment, frameRate, destination, ffmpegPath, audioPath, faststart = true, signal } = input;
  const args: string[] = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y"];
  if (!segment.startAtOrigin) {
    // Half-millisecond forward nudge keeps AVSEEK_FLAG_BACKWARD locked onto exact keyframe PTS under rational rounding.
    const seekSec = (segment.sourceStartSec + 0.0005).toFixed(6);
    args.push("-ss", seekSec);
  }
  args.push("-i", segment.sourceAddress);
  if (audioPath !== undefined) {
    args.push("-i", audioPath, "-map", `0:${segment.streamIndex}`, "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac");
  } else {
    args.push("-map", `0:${segment.streamIndex}`, "-an", "-c:v", "copy");
  }
  if (!segment.coversFullSource) {
    args.push("-frames:v", String(segment.frameCount));
  }
  if (!segment.startAtOrigin) {
    args.push("-avoid_negative_ts", "make_zero");
  }
  args.push("-video_track_timescale", String(computeCanonicalVideoTiming(frameRate).timescale));
  if (faststart) {
    args.push("-movflags", "+faststart");
  }
  args.push(destination);
  await execFileAsync(ffmpegPath, args, {
    timeout: 120_000,
    windowsHide: true,
    ...(signal === undefined ? {} : { signal }),
  });
}

/**
 * Stream-concatenate ordered raw binary files (e.g. homogeneous Annex-B H.264 chunks) directly
 * into one file in Node.js without spawning intermediate FFmpeg remux processes.
 */
export async function concatBinaryFiles(
  sources: readonly string[],
  destination: string,
  signal?: AbortSignal,
): Promise<void> {
  if (sources.length === 0) {
    throw new Error("Cannot concat an empty list of binary files.");
  }
  signal?.throwIfAborted();
  const out = createWriteStream(destination);
  let writeError: unknown = null;
  const onError = (err: unknown) => {
    if (writeError === null) writeError = err;
  };
  out.on("error", onError);
  try {
    for (const src of sources) {
      signal?.throwIfAborted();
      if (writeError !== null) throw writeError;
      const reader = createReadStream(src);
      try {
        for await (const chunk of reader) {
          signal?.throwIfAborted();
          if (writeError !== null) throw writeError;
          if (!out.write(chunk)) {
            await once(out, "drain");
          }
        }
      } finally {
        reader.destroy();
      }
    }
    if (writeError !== null) throw writeError;
    await new Promise<void>((resolve, reject) => {
      out.once("error", reject);
      out.end(() => resolve());
    });
  } catch (error) {
    out.destroy();
    await rm(destination, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readMp4FileVideoTimescale(filePath: string): Promise<number | undefined> {
  let fh;
  try {
    fh = await open(filePath, "r");
    const info = await fh.stat();
    const fileSize = info.size;
    if (fileSize < 16) return undefined;
    const headLen = Math.min(fileSize, 262_144);
    const head = Buffer.allocUnsafe(headLen);
    const { bytesRead } = await fh.read(head, 0, headLen, 0);
    const headHit = readMp4VideoTimescale(head.subarray(0, bytesRead));
    if (headHit !== undefined || bytesRead >= fileSize) return headHit;
    // Trailing moov (non-faststart MP4): walk top-level box headers to locate moov in O(boxes).
    let pos = 0;
    const hdr = Buffer.allocUnsafe(16);
    while (pos + 8 <= fileSize) {
      const readRes = await fh.read(hdr, 0, Math.min(16, fileSize - pos), pos);
      if (readRes.bytesRead < 8) break;
      let size = hdr.readUInt32BE(0);
      const type = hdr.toString("ascii", 4, 8);
      if (size === 1) {
        if (readRes.bytesRead < 16) break;
        const hi = hdr.readUInt32BE(8);
        const lo = hdr.readUInt32BE(12);
        size = hi * 0x1_0000_0000 + lo;
      } else if (size === 0) {
        size = fileSize - pos;
      }
      if (size < 8 || pos + size > fileSize) break;
      if (type === "moov") {
        if (size > 32 * 1024 * 1024) return undefined;
        const moovBuf = Buffer.allocUnsafe(size);
        let filled = 0;
        while (filled < size) {
          const chunk = await fh.read(moovBuf, filled, size - filled, pos + filled);
          if (chunk.bytesRead <= 0) break;
          filled += chunk.bytesRead;
        }
        return readMp4VideoTimescale(moovBuf.subarray(0, filled));
      }
      pos += size;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

/**
 * Losslessly splice homogeneous closed-GOP/intra-frame video segments (MP4, ProRes 4444 MOV, or VP9 Alpha WebM)
 * via FFmpeg's concat demuxer (`-c:v copy`, zero re-encoding), optionally muxing audio in the same pass.
 * For MP4, verifies all inputs share the same video track `mdhd` timescale (normalizing any mismatched
 * legacy/source segment losslessly first) because FFmpeg's concat demuxer does not rescale packet ticks
 * across heterogeneous MP4 timescales.
 */
export async function concatMediaSegmentsLosslessly(input: {
  readonly format: PictureVideoFormat;
  readonly segmentPaths: readonly string[];
  readonly destination: string;
  readonly ffmpegPath: string;
  readonly frameRate?: PictureFrameRate;
  readonly audioPath?: string;
  readonly signal?: AbortSignal;
}): Promise<void> {
  if (input.segmentPaths.length === 0) {
    throw new Error("Cannot concat an empty list of media segments.");
  }
  input.signal?.throwIfAborted();
  const spec = videoDeliveryFormatSpec(input.format);
  const canonicalTimescale = input.format === "mp4" && input.frameRate !== undefined
    ? computeCanonicalVideoTiming(input.frameRate).timescale
    : undefined;
  const audioArgs = input.audioPath === undefined || !spec.supportsAudio
    ? ["-an", "-c:v", "copy"]
    : spec.audioCodec === "pcm_s24le"
      ? ["-i", input.audioPath, "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "pcm_s24le"]
      : spec.audioCodec === "libopus"
        ? ["-i", input.audioPath, "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "libopus", "-b:a", "192k"]
        : ["-i", input.audioPath, "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac"];
  const timescaleArgs = canonicalTimescale !== undefined
    ? ["-video_track_timescale", String(canonicalTimescale)]
    : [];
  const containerArgs = spec.faststart ? ["-movflags", "+faststart"] : [];
  if (input.segmentPaths.length === 1) {
    if (input.audioPath === undefined) {
      await copyFile(input.segmentPaths[0]!, input.destination);
      return;
    }
    await execFileAsync(input.ffmpegPath, [
      "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
      "-i", input.segmentPaths[0]!,
      ...audioArgs,
      ...timescaleArgs,
      ...containerArgs,
      input.destination,
    ], {
      timeout: 180_000,
      windowsHide: true,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    return;
  }

  let effectiveSegmentPaths: readonly string[] = input.segmentPaths;
  const normalizedTempPaths: string[] = [];
  let targetTimescale = canonicalTimescale;
  if (input.format === "mp4") {
    const timescales = await Promise.all(input.segmentPaths.map((p) => readMp4FileVideoTimescale(p)));
    if (targetTimescale === undefined) {
      targetTimescale = timescales.find((ts) => ts !== undefined);
    }
    if (targetTimescale !== undefined && timescales.some((ts) => ts !== undefined && ts !== targetTimescale)) {
      const resolvedPaths = [...input.segmentPaths];
      const baseDir = dirname(input.destination);
      const batchId = randomUUID();
      await Promise.all(resolvedPaths.map(async (srcPath, idx) => {
        const ts = timescales[idx];
        if (ts === undefined || ts === targetTimescale) return;
        input.signal?.throwIfAborted();
        const normPath = join(baseDir, `.concat-ts-${batchId}-${idx}.mp4`);
        normalizedTempPaths.push(normPath);
        await execFileAsync(input.ffmpegPath, [
          "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
          "-i", srcPath,
          "-an", "-c:v", "copy",
          "-video_track_timescale", String(targetTimescale),
          normPath,
        ], {
          timeout: 120_000,
          windowsHide: true,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
        resolvedPaths[idx] = normPath;
      }));
      effectiveSegmentPaths = resolvedPaths;
    }
  }

  const listPath = join(dirname(input.destination), `.concat-${randomUUID()}.txt`);
  const body = effectiveSegmentPaths.map(filePath => `file '${escapeConcatPath(filePath)}'`).join("\n") + "\n";
  await writeFile(listPath, body, "utf8");
  try {
    const finalTimescaleArgs = input.format === "mp4" && targetTimescale !== undefined
      ? ["-video_track_timescale", String(targetTimescale)]
      : timescaleArgs;
    const args = [
      "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
      "-f", "concat", "-safe", "0",
      "-i", listPath,
      ...audioArgs,
      ...finalTimescaleArgs,
      ...containerArgs,
      input.destination,
    ];
    await execFileAsync(input.ffmpegPath, args, {
      timeout: 180_000,
      windowsHide: true,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  } finally {
    await rm(listPath, { force: true }).catch(() => undefined);
    await Promise.all(normalizedTempPaths.map((p) => rm(p, { force: true }).catch(() => undefined)));
  }
}

/**
 * Stage 3 Execution Planner: maps any compiled PictureProgram + delivery range + RenderCache
 * into an ordered sequence of `passthrough-copy`, `cached-segment`, and `gpu-render` segments.
 */
export async function planDeliveryExecution(input: PlanDeliveryExecutionInput): Promise<DeliveryExecutionPlan> {
  const { program, range, quality, format, alpha, segmentStore, cache, signal } = input;
  const totalFrames = range.endFrameExclusive - range.startFrame;
  if (totalFrames <= 0) {
    return { range, segments: [], cachedFrames: 0, passthroughFrames: 0, gpuFrames: 0 };
  }

  const allowEncodedReuse = input.allowEncodedReuse ?? (format === "mp4" && alpha !== "straight");

  // Stage 3 Smart Render: lossless H.264 stream-copy on unmodified IDR-aligned spans (zero re-encoding).
  const allowSmartRender = input.smartRender ?? (quality !== "draft");
  if (
    allowEncodedReuse
    && allowSmartRender
    && format === "mp4"
    && alpha !== "straight"
    && program.videoSources.length > 0
  ) {
    const passthrough = await tryPlanFullPassthrough({
      program,
      range,
      ffprobePath: input.ffprobePath ?? "ffprobe",
      ...(signal === undefined ? {} : { signal }),
    }).catch(() => undefined);
    if (passthrough !== undefined && passthrough.length > 0) {
      return {
        range,
        segments: passthrough,
        cachedFrames: 0,
        passthroughFrames: totalFrames,
        gpuFrames: 0,
        expectedCodec: "h264",
      };
    }
  }

  const hits: Extract<DeliveryExecutionSegment, { readonly kind: "cached-segment" }>[] = [];
  let expectedCodec: string | undefined;
  let expectedColorimetry: PictureOutputColorimetry | undefined;

  if (allowEncodedReuse && format === "mp4" && alpha !== "straight" && segmentStore !== undefined && cache !== undefined && cache.segments.length > 0) {
    const candidates = cache.segments
      .filter(seg =>
        seg.startFrame >= range.startFrame
        && seg.endFrameExclusive <= range.endFrameExclusive
        && seg.endFrameExclusive > seg.startFrame,
      )
      .sort((a, b) => a.startFrame - b.startFrame);

    const targetFps = program.frameRate.numerator / program.frameRate.denominator;
    const targetBitrate = computeH264TargetBitrate(quality, program.canvas.width, program.canvas.height, targetFps);
    const targetColorSpace: "srgb" | "linear-srgb" = (program.document.workingSpace?.colorSpace ?? program.document.compositor.workingSpace?.colorSpace) === "linear-srgb" ? "linear-srgb" : "srgb";
    let cursor = range.startFrame;
    for (const candidate of candidates) {
      signal?.throwIfAborted();
      if (candidate.startFrame < cursor) continue;
      let artifact = await segmentStore.lookup(cache.scope, candidate.signature);
      if (artifact === undefined) continue;
      const expectedFrames = candidate.endFrameExclusive - candidate.startFrame;
      const matchesSpec = artifact.width === program.canvas.width
        && artifact.height === program.canvas.height
        && artifact.frameCount === expectedFrames
        && artifact.frameRate.numerator === program.frameRate.numerator
        && artifact.frameRate.denominator === program.frameRate.denominator
        && artifact.quality === quality
        && (artifact.bitrate === undefined || artifact.bitrate === targetBitrate)
        && (artifact.colorSpace ?? "srgb") === targetColorSpace
        && artifact.encoder === "webcodecs";
      if (!matchesSpec) continue;
      if (hits.length === 0) {
        expectedCodec = artifact.codec;
        expectedColorimetry = artifact.colorimetry;
      } else if (
        artifact.codec !== expectedCodec
        || colorimetryKey(artifact.colorimetry) !== colorimetryKey(expectedColorimetry)
      ) {
        continue;
      }
      if (artifact.location?.kind === "client-opfs" && input.materializeClientOpfs !== false) {
        const materialized = await segmentStore.materializeToHostDisk?.(cache.scope, candidate.signature, signal);
        if (materialized === undefined) continue;
        artifact = materialized;
      }
      hits.push({
        kind: "cached-segment",
        startFrame: candidate.startFrame,
        endFrameExclusive: candidate.endFrameExclusive,
        signature: candidate.signature,
        artifact,
      });
      cursor = candidate.endFrameExclusive;
    }
  }

  const segments: DeliveryExecutionSegment[] = [];
  let cachedFrames = 0;
  let gpuFrames = 0;

  const pushGpuGap = (startFrame: number, endFrameExclusive: number): void => {
    if (endFrameExclusive <= startFrame) return;
    segments.push({
      kind: "gpu-render",
      startFrame,
      endFrameExclusive,
    });
    gpuFrames += endFrameExclusive - startFrame;
  };

  let cursor = range.startFrame;
  for (const hit of hits) {
    if (hit.startFrame > cursor) pushGpuGap(cursor, hit.startFrame);
    segments.push(hit);
    cachedFrames += hit.endFrameExclusive - hit.startFrame;
    cursor = hit.endFrameExclusive;
  }
  if (cursor < range.endFrameExclusive) pushGpuGap(cursor, range.endFrameExclusive);

  return {
    range,
    segments,
    cachedFrames,
    passthroughFrames: 0,
    gpuFrames,
    ...(expectedCodec === undefined ? {} : { expectedCodec }),
    ...(expectedColorimetry === undefined ? {} : { expectedColorimetry }),
  };
}
