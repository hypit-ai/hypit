import type { ExactTemporalValue, Rational } from "@hypit/temporal/algebra";
import { runMediaProcessLines } from "./process.js";

export type LocalVideoFrameIndex = {
  readonly codec?: string;
  readonly width: number;
  readonly height: number;
  readonly timestamps: readonly bigint[];
  readonly keyframes: readonly number[];
  readonly timeBase: { readonly numerator: bigint; readonly denominator: bigint };
};

export async function indexLocalVideoFrames(input: {
  readonly address: string;
  readonly stream: number;
  readonly ffprobePath?: string;
  readonly signal?: AbortSignal;
}): Promise<LocalVideoFrameIndex> {
  const timestamps: bigint[] = [];
  const keyframes: number[] = [];
  let codec: string | undefined;
  let width = 0;
  let height = 0;
  let timeBase: LocalVideoFrameIndex["timeBase"] | undefined;
  await runMediaProcessLines({
    executable: input.ffprobePath ?? "ffprobe",
    argv: ["-v", "error", "-select_streams", String(input.stream),
      "-show_entries", "stream=index,codec_name,width,height,time_base:frame=key_frame,best_effort_timestamp",
      "-of", "compact=print_section=1:nokey=0", input.address],
    timeoutMs: 120_000,
    maxLineBytes: 8192,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    onLine(line) {
      const frame = /^frame\|key_frame=([01])\|best_effort_timestamp=(-?\d+)(?:\||side_data\||$)/u.exec(line);
      if (frame !== null) {
        const tick = BigInt(frame[2]!);
        const previous = timestamps.at(-1);
        if (previous !== undefined && tick < previous) throw new Error("Selected Media frames have unordered presentation timestamps.");
        if (timestamps.length >= 3_000_000) throw new Error("Selected Media frame index exceeds the local bound.");
        if (frame[1] === "1") keyframes.push(timestamps.length);
        timestamps.push(tick);
        return;
      }
      if (line.startsWith("frame|")) throw new Error("Selected Media frame has no presentation timestamp.");
      if (!line.startsWith("stream|")) return;
      const fields = new Map(line.split("|").slice(1).map(field => {
        const offset = field.indexOf("=");
        return [field.slice(0, offset), field.slice(offset + 1)] as const;
      }));
      if (Number(fields.get("index")) !== input.stream) return;
      codec = fields.get("codec_name");
      width = Number(fields.get("width"));
      height = Number(fields.get("height"));
      const base = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(fields.get("time_base") ?? "");
      if (base !== null) timeBase = { numerator: BigInt(base[1]!), denominator: BigInt(base[2]!) };
    },
  });
  if (!Number.isSafeInteger(width) || width < 1 || !Number.isSafeInteger(height) || height < 1
    || timeBase === undefined || timestamps.length === 0) {
    throw new Error(`Selected Media stream ${input.stream} has no usable frame index.`);
  }
  return { ...(codec === undefined ? {} : { codec }), width, height, timestamps, keyframes, timeBase };
}

/** Select by exact container timestamp. Source-local callers add the accepted stream presentation start. */
export function localVideoFrameOrdinal(
  index: LocalVideoFrameIndex,
  position: ExactTemporalValue | Rational,
  side: "before" | "after",
  reconstruction: "sided" | "nearest" | "frame-blend" | "optical-flow" = "sided",
  origin?: ExactTemporalValue,
): number {
  const targetNumerator = "ticks" in position
    ? BigInt(position.ticks) * BigInt(position.timeBase.numerator)
    : position.numerator;
  const targetDenominator = "ticks" in position
    ? BigInt(position.timeBase.denominator)
    : position.denominator;
  const originNumerator = origin === undefined ? 0n : BigInt(origin.ticks) * BigInt(origin.timeBase.numerator);
  const originDenominator = origin === undefined ? 1n : BigInt(origin.timeBase.denominator);
  const numerator = targetNumerator * originDenominator + originNumerator * targetDenominator;
  const denominator = targetDenominator * originDenominator;
  const comparison = (i: number) => index.timestamps[i]! * index.timeBase.numerator * denominator
    - numerator * index.timeBase.denominator;
  let low = 0;
  let high = index.timestamps.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const order = comparison(middle);
    if (order < 0n || (order === 0n && side === "after" && reconstruction === "sided")) low = middle + 1;
    else high = middle;
  }
  const lower = Math.max(0, low - 1);
  if (reconstruction === "nearest" || reconstruction === "frame-blend" || reconstruction === "optical-flow") {
    const upper = Math.min(index.timestamps.length - 1, low);
    const distance = (i: number) => {
      const order = comparison(i);
      return order < 0n ? -order : order;
    };
    return distance(lower) <= distance(upper) ? lower : upper;
  }
  return lower;
}

/** Select by absolute PTS after a keyframe seek and independently check the decoded timestamps. */
export function planLocalVideoFrameSeek(index: LocalVideoFrameIndex, ordinals: readonly number[]): {
  readonly inputArgs: readonly string[];
  readonly selection: string;
  observe(line: string): void;
  verified(): boolean;
} | undefined {
  const first = ordinals[0];
  if (first === undefined || ordinals.some((ordinal, i) => !Number.isSafeInteger(ordinal)
    || ordinal < 0 || ordinal >= index.timestamps.length || (i > 0 && ordinal <= ordinals[i - 1]!))) return undefined;
  let low = 0;
  let high = index.keyframes.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (index.keyframes[middle]! <= first) low = middle + 1;
    else high = middle;
  }
  // Begin one GOP earlier so an open GOP has its preceding reference pictures.
  const anchor = index.keyframes[low - 2];
  if (anchor === undefined || anchor < 48) return undefined;
  const target = ordinals.map(ordinal => index.timestamps[ordinal]!);
  if (ordinals.some((ordinal, i) => {
    const pts = target[i]!;
    return pts < -BigInt(Number.MAX_SAFE_INTEGER) || pts > BigInt(Number.MAX_SAFE_INTEGER)
      || index.timestamps[ordinal - 1] === pts || index.timestamps[ordinal + 1] === pts;
  })) return undefined;

  const micros = index.timestamps[anchor]! * index.timeBase.numerator * 1_000_000n / index.timeBase.denominator;
  if (micros <= 0n) return undefined;
  const seek = `${micros / 1_000_000n}.${String(micros % 1_000_000n).padStart(6, "0")}`;
  const selection = target.every((pts, i) => i === 0 || index.timestamps[ordinals[i - 1]! + 1] === pts)
    ? `between(pts\\,${target[0]}\\,${target.at(-1)})`
    : target.map(pts => `eq(pts\\,${pts})`).join("+");
  let base: LocalVideoFrameIndex["timeBase"] | undefined;
  let matched = 0;
  let mismatch = false;
  return {
    // Keep native timestamps after the demuxer seek. The selector performs the exact cut.
    inputArgs: ["-copyts", "-seek_timestamp", "1", "-ss", seek, "-noaccurate_seek",
      "-xerror", "-err_detect", "explode"],
    selection,
    observe(line) {
      if (!line.includes("Parsed_showinfo")) return;
      const configuration = /config in time_base: (\d+)\/(\d+)/u.exec(line);
      if (configuration !== null) {
        base = { numerator: BigInt(configuration[1]!), denominator: BigInt(configuration[2]!) };
        return;
      }
      const frame = /\bn:\s*\d+\s+pts:\s*(-?\d+)/u.exec(line);
      if (frame === null) return;
      const expected = target[matched++];
      if (expected === undefined || base === undefined
        || BigInt(frame[1]!) * base.numerator * index.timeBase.denominator
          !== expected * index.timeBase.numerator * base.denominator) mismatch = true;
    },
    verified: () => !mismatch && matched === target.length,
  };
}

export type LocalH264PassthroughProbe = {
  readonly index: LocalVideoFrameIndex & {
    readonly codec: "h264";
    readonly avgFrameRate?: { readonly numerator: bigint; readonly denominator: bigint };
  };
  readonly profileKey: string;
  readonly timeBaseKey: string;
  readonly hasBFrames: boolean;
  readonly nbStreams: number;
  readonly lastDuration?: bigint;
};

function isUnknownFfprobeColorTag(value: string): boolean {
  return value.length === 0 || value === "unknown" || value === "reserved" || value === "unspecified";
}

/**
 * Container-level H.264 stream + packet index probe (zero pixel decoding), owned by `@hypit/render-local/media`.
 * Reads stream profile/level/pix_fmt/extradata_hash/colorimetry and packet PTS/keyframe flags in one ffprobe pass.
 */
export async function probeLocalH264PassthroughStream(input: {
  readonly address: string;
  readonly streamIndex: number;
  readonly ffprobePath?: string;
  readonly signal?: AbortSignal;
}): Promise<LocalH264PassthroughProbe | undefined> {
  try {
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
    let fieldOrder = "";
    let nbStreams = 0;
    let hasBFrames = false;
    const packets: { readonly pts: bigint; readonly dts: bigint | undefined; readonly duration: bigint | undefined; readonly key: boolean; openGop: boolean }[] = [];
    let needsSort = false;
    let invalidPacket = false;
    let lastKeyIndex = -1;
    let lastKeyPts: bigint | undefined;
    let maxPtsSeen: bigint | undefined;

    await runMediaProcessLines({
      executable: input.ffprobePath ?? "ffprobe",
      argv: [
        "-v", "error",
        "-select_streams", String(input.streamIndex),
        "-show_data_hash", "sha256",
        "-show_entries", "format=nb_streams:stream=index,codec_name,profile,level,pix_fmt,width,height,field_order,time_base,avg_frame_rate,start_pts,start_time,extradata_hash,color_primaries,color_transfer,color_space,color_range:packet=pts,dts,duration,flags",
        "-of", "compact=print_section=1:nokey=0",
        input.address,
      ],
      timeoutMs: 30_000,
      maxLineBytes: 16_384,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      onLine(line) {
        if (invalidPacket || line.length === 0) return;
        if (line.startsWith("packet|")) {
          let ptsStr: string | undefined;
          let dtsStr: string | undefined;
          let durStr: string | undefined;
          let flagsStr = "";
          for (const field of line.split("|").slice(1)) {
            const eq = field.indexOf("=");
            if (eq <= 0) continue;
            const k = field.slice(0, eq);
            const v = field.slice(eq + 1);
            if (k === "pts") ptsStr = v;
            else if (k === "dts") dtsStr = v;
            else if (k === "duration") durStr = v;
            else if (k === "flags") flagsStr = v;
          }
          if (ptsStr === undefined || !/^-?\d+$/u.test(ptsStr)) {
            invalidPacket = true;
            return;
          }
          const pts = BigInt(ptsStr);
          const dts = dtsStr !== undefined && /^-?\d+$/u.test(dtsStr) ? BigInt(dtsStr) : undefined;
          if (dts !== undefined && dts !== pts) {
            hasBFrames = true;
          }
          const duration = durStr !== undefined && /^[1-9]\d*$/u.test(durStr) ? BigInt(durStr) : undefined;
          const isKey = flagsStr.includes("K");
          const prev = packets.at(-1);
          if (prev !== undefined && pts < prev.pts) {
            needsSort = true;
            hasBFrames = true;
          }
          let openGop = false;
          if (isKey) {
            if (maxPtsSeen !== undefined && pts <= maxPtsSeen) {
              // Prior GOP emitted a picture presenting at or after this keyframe -> non-closed GOP boundary.
              openGop = true;
            }
            lastKeyIndex = packets.length;
            lastKeyPts = pts;
          } else if (lastKeyPts !== undefined && pts < lastKeyPts && lastKeyIndex >= 0) {
            // Open-GOP leading RASL B-frame whose presentation precedes its anchor keyframe:
            // stream-copying from this keyframe would drop preceding reference pictures.
            packets[lastKeyIndex]!.openGop = true;
          }
          if (maxPtsSeen === undefined || pts > maxPtsSeen) maxPtsSeen = pts;
          packets.push({ pts, dts, duration, key: isKey, openGop });
          return;
        }
        if (line.startsWith("format|")) {
          for (const field of line.split("|").slice(1)) {
            const eq = field.indexOf("=");
            if (eq > 0 && field.slice(0, eq) === "nb_streams") {
              const parsed = Number(field.slice(eq + 1));
              if (Number.isSafeInteger(parsed) && parsed > 0) nbStreams = parsed;
            }
          }
          return;
        }
        if (line.startsWith("stream|")) {
          const fields = new Map<string, string>();
          for (const field of line.split("|").slice(1)) {
            const eq = field.indexOf("=");
            if (eq > 0) fields.set(field.slice(0, eq), field.slice(eq + 1));
          }
          if (Number(fields.get("index")) !== input.streamIndex) return;
          codec = fields.get("codec_name");
          profile = fields.get("profile") ?? "";
          level = fields.get("level") ?? "";
          pixFmt = fields.get("pix_fmt") ?? "";
          width = Number(fields.get("width") ?? 0);
          height = Number(fields.get("height") ?? 0);
          fieldOrder = (fields.get("field_order") ?? "").toLowerCase();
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
      },
    });

    if (
      invalidPacket
      || codec !== "h264"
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
    if (fieldOrder.length > 0 && fieldOrder !== "unknown" && fieldOrder !== "progressive") {
      return undefined;
    }
    // Reject bitstreams whose actual container colorimetry contradicts SDR BT.709 limited delivery.
    if (!isUnknownFfprobeColorTag(colorPrimaries) && colorPrimaries !== "bt709") return undefined;
    if (!isUnknownFfprobeColorTag(colorTransfer) && colorTransfer !== "bt709" && colorTransfer !== "iec61966-2-1") return undefined;
    if (!isUnknownFfprobeColorTag(colorSpace) && colorSpace !== "bt709") return undefined;
    if (!isUnknownFfprobeColorTag(colorRange) && colorRange !== "tv") return undefined;

    // Reject seek ambiguity where a following keyframe's DTS precedes or collides with this keyframe's PTS + 1ms nudge.
    const nudgeMarginTicks = (timeBase.denominator + (timeBase.numerator * 1000n) - 1n) / (timeBase.numerator * 1000n);
    let prevKeyIdxInDecode = -1;
    for (let i = 0; i < packets.length; i += 1) {
      const pkt = packets[i]!;
      if (!pkt.key) continue;
      if (prevKeyIdxInDecode >= 0) {
        const prevKey = packets[prevKeyIdxInDecode]!;
        if (pkt.dts !== undefined && pkt.dts <= prevKey.pts + nudgeMarginTicks) {
          prevKey.openGop = true;
        }
      }
      prevKeyIdxInDecode = i;
    }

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
    const lastDuration = packets.at(-1)?.duration;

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
      hasBFrames,
      nbStreams,
      ...(lastDuration === undefined ? {} : { lastDuration }),
    };
  } catch (error) {
    if (input.signal?.aborted) throw error;
    return undefined;
  }
}
