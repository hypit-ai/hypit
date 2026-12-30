import { randomUUID } from "node:crypto";
import { copyFile, open, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
  type PictureSegmentSpan,
  type PictureVideoDeliveryCacheHint,
  type PictureVideoFormat,
} from "@hypit/picture-program/video";
import {
  rational,
  rationalToNumber,
} from "@hypit/temporal/algebra";
import {
  localVideoFrameOrdinal,
  probeLocalH264PassthroughStream,
  runBoundedMediaProcess,
  type LocalH264PassthroughProbe,
} from "./media/index.js";
import { buildFfmpegAudioMuxArgs } from "./media/audio-mux-args.js";

/** A lossless copy of project Media that needs no rendering. */
export type DeliveryPassthroughSegment = {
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
  readonly singleVideoStreamOnly?: boolean;
};

/** One rendered stretch of the movie. Without an artifact it still has to be rendered. */
export type DeliveryRenderedSegment = {
  readonly span: PictureSegmentSpan;
  readonly artifact?: PictureRenderSegmentArtifact;
};

export type DeliveryExecutionPlan =
  | { readonly kind: "passthrough"; readonly segments: readonly DeliveryPassthroughSegment[] }
  | { readonly kind: "rendered"; readonly segments: readonly DeliveryRenderedSegment[] };

export type PlanDeliveryExecutionInput = {
  readonly program: PictureProgram;
  readonly range: PictureFrameSpan;
  readonly quality: PictureRasterRequest["quality"];
  readonly smartRender?: boolean;
  readonly segmentStore: PictureRenderSegmentStore;
  readonly cache: PictureVideoDeliveryCacheHint;
  /** Remote browser whose storage can be read besides Host disk. */
  readonly browserId?: string;
  readonly ffprobePath?: string;
  readonly signal?: AbortSignal;
};

export function colorimetryKey(value: PictureOutputColorimetry | undefined): string {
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
  if (compositor.workingSpace?.colorSpace === "linear-srgb") {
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

async function tryPlanFullPassthrough(input: {
  readonly program: PictureProgram;
  readonly range: PictureFrameSpan;
  readonly ffprobePath: string;
  readonly signal?: AbortSignal;
}): Promise<readonly DeliveryPassthroughSegment[] | undefined> {
  const { program, range, ffprobePath, signal } = input;
  if (program.document.compositor.workingSpace?.colorSpace === "linear-srgb") return undefined;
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
      await probeLocalH264PassthroughStream({
        address: target.address,
        streamIndex: target.streamIndex,
        ffprobePath,
        ...(signal === undefined ? {} : { signal }),
      }),
    ] as const),
  );
  const probedBySource = new Map<string, LocalH264PassthroughProbe>();
  let commonProfileKey: string | undefined;
  for (const [k, probed] of probedEntries) {
    if (probed === undefined) return undefined;
    if (commonProfileKey === undefined) commonProfileKey = probed.profileKey;
    else if (probed.profileKey !== commonProfileKey) return undefined;
    probedBySource.set(k, probed);
  }

  const progNum = BigInt(program.frameRate.numerator);
  const progDen = BigInt(program.frameRate.denominator);
  const segments: DeliveryPassthroughSegment[] = [];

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
    const expectedScaled = tbDen * progDen;
    if (frameCount > 1) {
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
    if (
      ordEndExclusive === index.timestamps.length
      && probed.lastDuration !== undefined
      && probed.lastDuration * tbNum * progNum !== expectedScaled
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
      singleVideoStreamOnly: probed.nbStreams === 1,
    });
  }

  return segments;
}

/**
 * Losslessly extract an IDR-aligned H.264 segment into an MP4 via `-c:v copy` (zero re-encoding).
 */
export async function extractPassthroughMp4Segment(input: {
  readonly segment: DeliveryPassthroughSegment;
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
  const mp4AudioMux = buildFfmpegAudioMuxArgs(videoDeliveryFormatSpec("mp4"), audioPath);
  if (mp4AudioMux.inputArgs.length > 0) {
    args.push(...mp4AudioMux.inputArgs, "-map", `0:${segment.streamIndex}`, ...mp4AudioMux.outputArgs, "-c:v", "copy");
  } else {
    args.push("-map", `0:${segment.streamIndex}`, "-an", "-c:v", "copy");
  }
  if (!segment.coversFullSource) {
    args.push("-frames:v", String(segment.frameCount));
  }
  if (!segment.startAtOrigin) {
    // Re-zero both PTS and DTS relative to the first emitted keyframe's PTS (`STARTPTS`) so closed-GOP
    // B-frame slices preserve exact `start_pts=0 / start_time=0` (and negative initial DTS -> `elst`)
    // without the +reorder-delay A-V drift introduced by `-avoid_negative_ts make_zero`.
    args.push("-bsf:v", "setts=dts=DTS-STARTPTS:pts=PTS-STARTPTS");
  }
  args.push("-video_track_timescale", String(computeCanonicalVideoTiming(frameRate).timescale));
  if (faststart) {
    args.push("-movflags", "+faststart");
  }
  args.push(destination);
  await runBoundedMediaProcess({
    executable: ffmpegPath,
    argv: args,
    timeoutMs: 120_000,
    maxStdoutBytes: 1024 * 1024,
    ...(signal === undefined ? {} : { signal }),
  });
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
  const canonicalTimescale = spec.usesCanonicalVideoTimescale && input.frameRate !== undefined
    ? computeCanonicalVideoTiming(input.frameRate).timescale
    : undefined;
  const audioMux = buildFfmpegAudioMuxArgs(spec, input.audioPath);
  const audioArgs = audioMux.inputArgs.length > 0
    ? [...audioMux.inputArgs, "-map", "0:v:0", ...audioMux.outputArgs, "-c:v", "copy"]
    : ["-map", "0:v:0", "-an", "-c:v", "copy"];
  const timescaleArgs = canonicalTimescale !== undefined
    ? ["-video_track_timescale", String(canonicalTimescale)]
    : [];
  const containerArgs = spec.faststart ? ["-movflags", "+faststart"] : [];
  if (input.segmentPaths.length === 1) {
    const singlePath = input.segmentPaths[0]!;
    if (input.audioPath === undefined) {
      const needsRemux = spec.usesCanonicalVideoTimescale && canonicalTimescale !== undefined
        && (await readMp4FileVideoTimescale(singlePath)) !== canonicalTimescale;
      if (!needsRemux) {
        await copyFile(singlePath, input.destination);
        return;
      }
    }
    await runBoundedMediaProcess({
      executable: input.ffmpegPath,
      argv: [
        "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
        "-i", singlePath,
        ...audioArgs,
        ...timescaleArgs,
        ...containerArgs,
        input.destination,
      ],
      timeoutMs: 180_000,
      maxStdoutBytes: 1024 * 1024,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    return;
  }

  let effectiveSegmentPaths: readonly string[] = input.segmentPaths;
  const normalizedTempPaths: string[] = [];
  let targetTimescale = canonicalTimescale;
  if (spec.usesCanonicalVideoTimescale) {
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
        const normPath = join(baseDir, `.concat-ts-${batchId}-${idx}${spec.extension}`);
        normalizedTempPaths.push(normPath);
        await runBoundedMediaProcess({
          executable: input.ffmpegPath,
          argv: [
            "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
            "-i", srcPath,
            "-an", "-c:v", "copy",
            "-video_track_timescale", String(targetTimescale),
            normPath,
          ],
          timeoutMs: 120_000,
          maxStdoutBytes: 1024 * 1024,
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
    const finalTimescaleArgs = spec.usesCanonicalVideoTimescale && targetTimescale !== undefined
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
    await runBoundedMediaProcess({
      executable: input.ffmpegPath,
      argv: args,
      timeoutMs: 180_000,
      maxStdoutBytes: 1024 * 1024,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  } finally {
    await rm(listPath, { force: true }).catch(() => undefined);
    await Promise.all(normalizedTempPaths.map((p) => rm(p, { force: true }).catch(() => undefined)));
  }
}

/** Whether a stored segment was encoded for exactly this output. */
function matchesOutput(artifact: PictureRenderSegmentArtifact, span: PictureSegmentSpan, input: PlanDeliveryExecutionInput): boolean {
  const { program, quality } = input;
  const { canvas, frameRate } = program;
  const colorSpace = program.document.compositor.workingSpace?.colorSpace === "linear-srgb" ? "linear-srgb" : "srgb";
  return artifact.width === canvas.width
    && artifact.height === canvas.height
    && artifact.frameCount === span.endFrameExclusive - span.startFrame
    && artifact.frameRate.numerator === frameRate.numerator
    && artifact.frameRate.denominator === frameRate.denominator
    && artifact.quality === quality
    && (artifact.bitrate === undefined
      || artifact.bitrate === computeH264TargetBitrate(quality, canvas.width, canvas.height, frameRate.numerator / frameRate.denominator))
    && (artifact.colorSpace ?? "srgb") === colorSpace;
}

/** Look up one stretch of the movie, encoded for this output and readable by whoever joins it. */
export async function findDeliverySegment(input: PlanDeliveryExecutionInput, span: PictureSegmentSpan): Promise<PictureRenderSegmentArtifact | undefined> {
  const reader = input.browserId === undefined ? {} : { browserId: input.browserId };
  const artifact = await input.segmentStore.lookup(input.cache.scope, span.signature, reader);
  return artifact !== undefined && matchesOutput(artifact, span, input) ? artifact : undefined;
}

/** Decide what an H.264 delivery is made of: untouched project Media, or segments of which some are already stored. */
export async function planDeliveryExecution(input: PlanDeliveryExecutionInput): Promise<DeliveryExecutionPlan> {
  const { program, range, quality, cache, signal } = input;
  if (range.endFrameExclusive <= range.startFrame) return { kind: "rendered", segments: [] };

  if ((input.smartRender ?? (quality !== "draft")) && program.videoSources.length > 0) {
    const passthrough = await tryPlanFullPassthrough({
      program,
      range,
      ffprobePath: input.ffprobePath ?? "ffprobe",
      ...(signal === undefined ? {} : { signal }),
    }).catch((error) => {
      if (signal?.aborted) throw error;
      return undefined;
    });
    if (passthrough !== undefined && passthrough.length > 0) return { kind: "passthrough", segments: passthrough };
  }

  const segments: DeliveryRenderedSegment[] = [];
  for (const span of cache.segments) {
    signal?.throwIfAborted();
    const artifact = await findDeliverySegment(input, span);
    segments.push(artifact === undefined ? { span } : { span, artifact });
  }
  return { kind: "rendered", segments };
}
