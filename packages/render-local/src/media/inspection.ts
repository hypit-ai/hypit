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

export async function inspectMediaFileFromContainerIndex(
  path: string,
  options: InspectionOptions & { readonly constantPicture?: boolean } = {},
): Promise<MediaInspection> {
  const selected = resolvedOptions(options);
  const [metadata, formats] = await Promise.all([
    jsonProbe(selected.executable, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", path], selected),
    pixelFormats(selected.executable, selected),
  ]);
  return parseMediaContainerIndex({ ...metadata, pixel_formats: formats }, {
    ...(options.constantPicture === undefined ? {} : { constantPicture: options.constantPicture }),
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
      "-show_entries", "frame=media_type,stream_index,pts,best_effort_timestamp,duration,pkt_duration,nb_samples",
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
