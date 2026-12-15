import { realpath } from "node:fs/promises";
import { parseNlePathString } from "@hypit/nle";
import { resolveNodeProjectBoundary } from "@hypit/project/node";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { projectTimelineFile } from "@hypit/project";
import { DEFAULT_PICTURE_OUTPUT_BACKGROUND } from "@hypit/picture-program";
import {
  PICTURE_AUDIO_FORMATS,
  PICTURE_VIDEO_FORMATS,
  videoDeliveryFormatSpec,
  type PictureAudioFormat,
  type PictureDeliveryProfile,
  type PictureVideoFormat,
} from "@hypit/picture-program/video";
import type {
  NleStudioActionRequest,
  NleStudioApplyResponse,
  NleStudioBatchStep,
  NleStudioDeliveryActionObservation,
  NleStudioInspectRequest,
  NleDocumentObservation,
  NleStudioOperationReceipt,
  NleStudioUndoResponse,
} from "@hypit/nle/session/protocol";
type TemporalRange = NonNullable<Extract<NleStudioActionRequest, { kind: "delivery" }>["range"]>;
type ExactTemporalValue = TemporalRange["start"];
type EditRate = { readonly numerator: number; readonly denominator: number };
import { LocalHostError, type LocalHostClient } from "./client.js";
import { CliUsageError, readJsonInput, type CliResult } from "./io.js";

import { definedKind, operationInput } from "@hypit/nle/session/operations";
import type { Schema } from "./nle-schema.js";

export const projectRoot = resolveNodeProjectBoundary;

function projectPath(root: string, path: string) {
  const child = relative(root, resolve(root, path));
  if (child === "" || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) {
    throw new CliUsageError("Choose a file inside the selected Project Boundary.");
  }
  return child.split(sep).join("/");
}

function parseTimeTokenToFrame(raw: string, editRate: EditRate, flag: string): number {
  const token = raw.trim();
  if (/^f:/iu.test(token)) {
    const value = Number(token.slice(2));
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new CliUsageError(`Invalid frame specification for ${flag}: ${token}. Use a non-negative integer like f:24.`);
    }
    return value;
  }
  const rational = /^(\d+)\s*\/\s*(\d+)$/u.exec(token);
  if (rational !== null) {
    const num = Number(rational[1]);
    const den = Number(rational[2]);
    if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || den <= 0) {
      throw new CliUsageError(`Invalid rational time specification for ${flag}: ${token}.`);
    }
    return Math.max(0, Math.round((num / den) * (editRate.numerator / editRate.denominator)));
  }
  const seconds = Number(token);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new CliUsageError(`Invalid time specification for ${flag}: ${token}. Use non-negative seconds like 1.5 or frame index like f:36.`);
  }
  return Math.max(0, Math.round((seconds * editRate.numerator) / editRate.denominator));
}

function parseAtSpec(raw: string, editRate: EditRate): number[] {
  const tokens = raw.split(",").map(item => item.trim()).filter(Boolean);
  if (tokens.length === 0) throw new CliUsageError("nle export --at requires at least one time (seconds) or frame (f:<index>).");
  const frames = tokens.map(token => parseTimeTokenToFrame(token, editRate, "--at"));
  return [...new Set(frames)].sort((a, b) => a - b);
}

function parseTimePoint(
  raw: string,
  editRate: EditRate,
  flag: string,
): ExactTemporalValue {
  const token = raw.trim();
  if (/^f:/iu.test(token)) {
    const frame = Number(token.slice(2));
    if (!Number.isSafeInteger(frame) || frame < 0) {
      throw new CliUsageError(`Invalid frame specification for ${flag}: ${token}. Use a non-negative integer like f:24.`);
    }
    return { ticks: String(frame), timeBase: { numerator: editRate.denominator, denominator: editRate.numerator } };
  }
  const rational = /^(\d+)\s*\/\s*(\d+)$/u.exec(token);
  if (rational !== null) {
    const num = Number(rational[1]);
    const den = Number(rational[2]);
    if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || den <= 0) {
      throw new CliUsageError(`Invalid rational time specification for ${flag}: ${token}.`);
    }
    return { ticks: String(num), timeBase: { numerator: 1, denominator: den } };
  }
  const seconds = Number(token);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new CliUsageError(`Invalid time specification for ${flag}: ${token}. Use non-negative seconds like 1.5 or frame index like f:36.`);
  }
  const micros = Math.round(seconds * 1_000_000);
  return { ticks: String(micros), timeBase: { numerator: 1, denominator: 1_000_000 } };
}

function parseGridSpec(raw: string): { readonly columns: number; readonly rows: number } {
  const match = /^(\d+)\s*x\s*(\d+)$/iu.exec(raw.trim());
  if (match === null) {
    throw new CliUsageError(`Invalid nle export --grid "${raw}". Use <cols>x<rows> like 4x3.`);
  }
  const columns = Number(match[1]);
  const rows = Number(match[2]);
  if (!Number.isSafeInteger(columns) || columns < 1 || columns > 32 || !Number.isSafeInteger(rows) || rows < 1 || rows > 32) {
    throw new CliUsageError("nle export --grid columns and rows must be integers between 1 and 32.");
  }
  return { columns, rows };
}

function evenDimension(value: number, minimum = 2): number {
  return Math.max(minimum, Math.round(value / 2) * 2);
}

function parseCellSpec(
  raw: string,
  baseCanvas: { readonly width: number; readonly height: number },
): { readonly width: number; readonly height: number } {
  const token = raw.trim();
  const pair = /^(\d+)\s*x\s*(\d+)$/iu.exec(token);
  if (pair !== null) {
    const width = Number(pair[1]);
    const height = Number(pair[2]);
    if (!Number.isSafeInteger(width) || width < 16 || !Number.isSafeInteger(height) || height < 16) {
      throw new CliUsageError("nle export --cell dimensions must be integers >= 16.");
    }
    return { width, height };
  }
  const single = /^(\d+)$/u.exec(token);
  if (single !== null) {
    const width = Number(single[1]);
    if (!Number.isSafeInteger(width) || width < 16) {
      throw new CliUsageError("nle export --cell width must be an integer >= 16.");
    }
    return { width, height: evenDimension((width * baseCanvas.height) / baseCanvas.width, 16) };
  }
  throw new CliUsageError(`Invalid nle export --cell "${raw}". Use <width> like 480 or <width>x<height> like 480x270.`);
}

function defaultContactSheetCell(
  baseCanvas: { readonly width: number; readonly height: number },
): { readonly width: number; readonly height: number } {
  const maxSide = Math.min(480, Math.max(baseCanvas.width, baseCanvas.height));
  if (baseCanvas.width >= baseCanvas.height) {
    const width = evenDimension(maxSide, 16);
    const height = evenDimension((width * baseCanvas.height) / baseCanvas.width, 16);
    return { width, height };
  }
  const height = evenDimension(maxSide, 16);
  const width = evenDimension((height * baseCanvas.width) / baseCanvas.height, 16);
  return { width, height };
}

function parseEverySpec(raw: string): { readonly kind: "frames"; readonly frames: number } | { readonly kind: "seconds"; readonly seconds: number } {
  const token = raw.trim();
  if (/^f:/iu.test(token)) {
    const frames = Number(token.slice(2));
    if (!Number.isSafeInteger(frames) || frames < 1) {
      throw new CliUsageError(`Invalid nle export --every "${raw}". Use positive seconds like 0.5 or frame stride like f:15.`);
    }
    return { kind: "frames", frames };
  }
  const rational = /^(\d+)\s*\/\s*(\d+)$/u.exec(token);
  if (rational !== null) {
    const num = Number(rational[1]);
    const den = Number(rational[2]);
    if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || num <= 0 || den <= 0) {
      throw new CliUsageError(`Invalid nle export --every "${raw}".`);
    }
    return { kind: "seconds", seconds: num / den };
  }
  const seconds = Number(token);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new CliUsageError(`Invalid nle export --every "${raw}". Use positive seconds like 0.5 or frame stride like f:15.`);
  }
  return { kind: "seconds", seconds };
}

function sampleRangeFrames(
  startFrame: number,
  endFrameExclusive: number,
  editRate: EditRate,
  mode:
    | { readonly kind: "count"; readonly count: number }
    | { readonly kind: "every"; readonly step: ReturnType<typeof parseEverySpec> },
): number[] {
  const span = endFrameExclusive - startFrame;
  if (span <= 0) {
    throw new CliUsageError("Selected export range contains no frames.");
  }
  const frames: number[] = [];
  if (mode.kind === "count") {
    if (mode.count === 1) {
      frames.push(startFrame + Math.floor((span - 1) / 2));
    } else {
      for (let i = 0; i < mode.count; i += 1) {
        frames.push(startFrame + Math.round((i * (span - 1)) / (mode.count - 1)));
      }
    }
  } else if (mode.step.kind === "frames") {
    for (let f = startFrame; f < endFrameExclusive; f += mode.step.frames) {
      frames.push(f);
      if (frames.length > 2048) {
        throw new CliUsageError("nle export --every produces more than 2048 frames; increase the interval or narrow --in/--out.");
      }
    }
  } else {
    const startSec = (startFrame * editRate.denominator) / editRate.numerator;
    for (let k = 0; ; k += 1) {
      const f = Math.round(((startSec + k * mode.step.seconds) * editRate.numerator) / editRate.denominator);
      if (f >= endFrameExclusive) break;
      if (f >= startFrame) frames.push(f);
      if (k > 100_000 || frames.length > 2048) {
        throw new CliUsageError("nle export --every produces more than 2048 frames; increase the interval or narrow --in/--out.");
      }
    }
  }
  const unique = [...new Set(frames)].sort((a, b) => a - b);
  if (unique.length === 0) throw new CliUsageError("Selected sampling options produced no frames.");
  if (unique.length > 2048) {
    throw new CliUsageError("Still-image export supports at most 2048 frames per invocation.");
  }
  return unique;
}

const videoFormats: readonly PictureVideoFormat[] = PICTURE_VIDEO_FORMATS;
const audioFormats: readonly PictureAudioFormat[] = PICTURE_AUDIO_FORMATS;

function inferExportFormat(
  destination: string,
  stems: boolean,
  stillFormat: "jpg" | "png" | undefined,
): PictureVideoFormat | PictureAudioFormat {
  if (stems) return "wav-24";
  const lower = destination.toLowerCase();
  if (lower.endsWith(".mov")) return "mov-prores4444";
  if (lower.endsWith(".webm")) return "webm-vp9";
  if (lower.endsWith(".gif")) return "gif";
  if (lower.endsWith(".webp")) return "webp";
  if (lower.endsWith(".png")) return "png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "jpg";
  if (lower.endsWith(".wav")) return "wav-16";
  if (lower.endsWith(".flac")) return "flac";
  if (lower.endsWith(".mp3")) return "mp3";
  if (lower.endsWith(".m4a") || lower.endsWith(".aac")) return "aac";
  return stillFormat ?? "mp4";
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0 ? 1 : x;
}

function isExactTemporalObject(value: unknown): value is ExactTemporalValue {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && typeof (value as { ticks?: unknown }).ticks === "string"
    && typeof (value as { timeBase?: { numerator?: unknown; denominator?: unknown } }).timeBase?.numerator === "number"
    && typeof (value as { timeBase?: { numerator?: unknown; denominator?: unknown } }).timeBase?.denominator === "number";
}

function normalizeTimeValue(
  raw: unknown,
  editRate: EditRate,
  label: string,
  allowNegative = false,
): ExactTemporalValue {
  if (isExactTemporalObject(raw)) return raw;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || (!allowNegative && raw < 0)) {
      throw new CliUsageError(`Invalid time value for ${label}: ${raw}.`);
    }
    const micros = Math.round(raw * 1_000_000);
    return { ticks: String(micros), timeBase: { numerator: 1, denominator: 1_000_000 } };
  }
  if (typeof raw === "string") {
    const token = raw.trim();
    if (/^f:/iu.test(token)) {
      const frame = Number(token.slice(2));
      if (!Number.isSafeInteger(frame) || (!allowNegative && frame < 0)) {
        throw new CliUsageError(`Invalid frame specification for ${label}: ${token}.`);
      }
      return { ticks: String(frame), timeBase: { numerator: editRate.denominator, denominator: editRate.numerator } };
    }
    const rationalMatch = /^(-?\d+)\/([1-9]\d*)$/u.exec(token);
    if (rationalMatch !== null) {
      const num = Number(rationalMatch[1]);
      const den = Number(rationalMatch[2]);
      if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || (!allowNegative && num < 0)) {
        throw new CliUsageError(`Invalid rational time specification for ${label}: ${token}.`);
      }
      return { ticks: String(num), timeBase: { numerator: 1, denominator: den } };
    }
    const seconds = Number(token);
    if (!Number.isFinite(seconds) || (!allowNegative && seconds < 0)) {
      throw new CliUsageError(`Invalid time specification for ${label}: ${token}. Use seconds like 1.5, rational like 1/2, or frame like f:36.`);
    }
    const micros = Math.round(seconds * 1_000_000);
    return { ticks: String(micros), timeBase: { numerator: 1, denominator: 1_000_000 } };
  }
  throw new CliUsageError(`Invalid time value for ${label}. Expected seconds, "f:<frame>", "num/den", or { ticks, timeBase }.`);
}

function normalizeRateValue(raw: unknown, label: string, mode: "positive" | "nonzero" | "signed"): EditRate {
  const allowed = (value: number) => mode === "positive" ? value > 0 : mode === "signed" || value !== 0;
  if (typeof raw === "string") {
    const token = raw.trim();
    const frac = /^(-?\d+)\/([1-9]\d*)$/u.exec(token);
    if (frac !== null) {
      const num = Number(frac[1]);
      const den = Number(frac[2]);
      if (Number.isSafeInteger(num) && Number.isSafeInteger(den) && allowed(num)) {
        return { numerator: num, denominator: den };
      }
    }
    const numeric = Number(token);
    if (Number.isFinite(numeric) && allowed(numeric)) {
      return normalizeRateValue(numeric, label, mode);
    }
  }
  if (typeof raw === "number" && Number.isFinite(raw) && allowed(raw)) {
    if (Number.isSafeInteger(raw)) return { numerator: raw, denominator: 1 };
    const scale = 10_000;
    const sign = raw < 0 ? -1 : 1;
    const scaled = Math.max(1, Math.round(Math.abs(raw) * scale));
    const d = gcd(scaled, scale);
    return { numerator: sign * (scaled / d), denominator: scale / d };
  }
  throw new CliUsageError(`Invalid rate for ${label}. Expected ${mode === "signed" ? "finite" : mode} number (e.g. 24), "num/den" (e.g. 24000/1001), or { numerator, denominator }.`);
}

function normalizeApplyStep(raw: unknown, editRate: EditRate, index: number): NleStudioBatchStep {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CliUsageError(`nle apply step ${index} must be an object.`);
  }
  const step = raw as Record<string, unknown>;
  const kind = step.kind;
  if (!definedKind(kind)) return step as NleStudioBatchStep;

  function visit(schema: Schema, value: unknown, pointer: string, pathTrack = false, property?: string): unknown {
    if (value == null) return value;
    const time = schema["x-nle-time"];
    const rate = schema["x-nle-rate"] as "positive" | "nonzero" | "signed" | undefined;
    const label = `step[${index}]${pointer}`;
    try {
      if (time || rate) {
        // Preserve exact objects, including unrecognized fields, for the owner's structural validation.
        if (typeof value === "object") return value;
        if (typeof value === "string" && !/^(?:[fF]:-?\d+|-?\d+\/[1-9]\d*|-?\d+(?:\.\d+)?)$/u.test(value.trim())) {
          throw new CliUsageError(`Invalid ${time ? "time" : "rate"} for ${label}.`);
        }
        return rate ? normalizeRateValue(value, label, rate)
          : normalizeTimeValue(value, editRate, label, time === "signed");
      }
      if (schema["x-nle-path"] && typeof value === "string") return parseNlePathString(value, label);
    } catch (cause) {
      const error = cause instanceof CliUsageError ? cause : new CliUsageError(cause instanceof Error ? cause.message : String(cause));
      throw Object.assign(error, { subject: { kind, step: String(index), pointer } });
    }

    if (Array.isArray(schema.anyOf) && !schema.properties) {
      // A string is also a valid animation value. Decode it as a path only on a path track.
      if (typeof value === "string" && !pathTrack) return value;
      return schema.anyOf.reduce((current, branch) => visit(branch, current, pointer, pathTrack, property), value);
    }
    if (Array.isArray(value)) {
      if (!schema.items || Array.isArray(schema.items)) return value;
      return value.map((entry, i) => visit(schema.items as Schema, entry, pointer + "/" + i, pathTrack));
    }
    if (typeof value !== "object") return value;
    const fields = schema.properties as Record<string, Schema> | undefined;
    const pattern = schema.patternProperties ? Object.values(schema.patternProperties)[0] as Schema | undefined : undefined;
    if (!fields && !pattern) return value;
    const record = value as Record<string, unknown>;
    const result = { ...record };
    for (const [key, entry] of Object.entries(record)) {
      const field = fields && Object.hasOwn(fields, key) ? fields[key] : pattern;
      if (!field) continue;
      const childPointer = pointer + "/" + key.replaceAll("~", "~0").replaceAll("/", "~1");
      let isPath = pathTrack;
      if (field["x-nle-keyframes"]) {
        const targetKind = (record.target as { kind?: unknown } | null)?.kind;
        const maskProperty = property ?? ((targetKind === "mask" || targetKind === "stack-mask" || targetKind === "space-mask")
          ? record.property : undefined);
        isPath = record.type === "path" || (record.type === undefined && typeof maskProperty === "string" && /^paths\.[^.]+\.path$/u.test(maskProperty));
      }
      result[key] = visit(field, entry, childPointer, isPath, key);
    }
    return result;
  }
  return visit({ ...operationInput(kind, step) }, step, "") as NleStudioBatchStep;
}

function formatInspectText(data: Readonly<Record<string, unknown>>): string {
  const doc = String(data.document ?? "");
  const rev = String(data.revision ?? "");
  const dirty = data.dirty === true ? " (unsaved)" : "";
  const comp = data.composition as {
    readonly id: string; readonly name: string; readonly colorSpace?: string;
    readonly canvas: { readonly width: number; readonly height: number };
    readonly editRate: EditRate; readonly durationSeconds: number; readonly totalFrames: number;
  };
  const fps = Number((comp.editRate.numerator / comp.editRate.denominator).toFixed(3));
  const cs = comp.colorSpace && comp.colorSpace !== "srgb" ? ` [${comp.colorSpace}]` : "";
  const head = `${doc}  rev ${rev}${dirty}  [${comp.id}] ${comp.canvas.width}x${comp.canvas.height}${cs} @ ${fps}fps · ${comp.durationSeconds.toFixed(2)}s (${comp.totalFrames}f)`;

  if (data.mode === "overview") {
    type OverviewItem = {
      readonly id: string; readonly kind: string; readonly source?: string; readonly name?: string;
      readonly startSeconds: number; readonly durationSeconds: number; readonly asset?: string;
      readonly component?: { readonly package: string; readonly symbol: string };
      readonly pictureProcesses?: readonly { readonly id: string; readonly operator: { readonly package: string; readonly symbol: string }; readonly enabled: boolean }[];
      readonly composition?: string; readonly group?: string;
    };
    const tracks = data.tracks as readonly {
      readonly id: string; readonly kind: string; readonly name?: string;
      readonly enabled: boolean; readonly disabledByAncestor?: boolean; readonly inSpace?: boolean;
      readonly space?: string; readonly parentStacks?: readonly string[];
      readonly audioBus?: string; readonly gain?: number;
      readonly sends?: readonly { readonly to: string; readonly gain?: number }[];
      readonly items: readonly OverviewItem[];
    }[];
    const signals = (data.signals as readonly { readonly id: string; readonly name?: string; readonly enabled: boolean; readonly items: readonly OverviewItem[] }[] | undefined) ?? [];
    const rigs = (data.rigs as readonly { readonly id: string; readonly name?: string; readonly enabled: boolean; readonly items: readonly OverviewItem[] }[] | undefined) ?? [];
    const spaces = (data.spaces as readonly { readonly id: string; readonly name?: string; readonly enabled: boolean; readonly camera?: { readonly id: string; readonly name?: string; readonly enabled: boolean; readonly items: readonly OverviewItem[] } }[] | undefined) ?? [];
    const values = (data.values as readonly { readonly id: string; readonly name?: string; readonly type: string; readonly loop?: string; readonly keyframeCount: number }[] | undefined) ?? [];
    const buses = data.audioBuses as readonly { readonly id: string; readonly name: string; readonly output?: string; readonly gain?: number }[];
    const transitions = data.transitions as readonly { readonly id: string; readonly outgoing: string; readonly incoming: string; readonly durationSeconds: number }[];
    const crossfades = (data.crossfades as readonly { readonly id: string; readonly outgoing: string; readonly incoming: string; readonly curve: string; readonly durationSeconds: number }[] | undefined) ?? [];
    const lines = [head];
    const formatItemLine = (item: OverviewItem) => {
      const adjustOps = item.kind === "adjust" && item.pictureProcesses?.length
        ? item.pictureProcesses.map(p => `${p.operator.package}#${p.operator.symbol}`).join("+")
        : undefined;
      const src = item.asset ?? item.composition
        ?? (item.component ? `${item.component.package}#${item.component.symbol}` : undefined)
        ?? adjustOps
        ?? item.source ?? item.kind;
      const grp = item.group ? ` grp=${item.group}` : "";
      return `    item [${item.id}] ${item.startSeconds.toFixed(2)}s+${item.durationSeconds.toFixed(2)}s  ${src}${item.name ? ` "${item.name}"` : ""}${grp}`;
    };
    for (const track of tracks) {
      const audioMeta = track.kind === "audio"
        ? ` bus=${track.audioBus ?? "master"} gain=${track.gain ?? 1}${track.sends?.length ? ` sends=[${track.sends.map(s => `${s.to}:${s.gain ?? 1}`).join(",")}]` : ""}`
        : "";
      const flags = `${track.enabled ? "" : " MUTED"}${track.disabledByAncestor ? " ANCESTOR-MUTED" : ""}${track.space ? ` space=${track.space}` : ""}`;
      lines.push(`  track [${track.id}] (${track.kind}${track.name ? ` "${track.name}"` : ""}${flags})${audioMeta}`);
      for (const item of track.items) lines.push(formatItemLine(item));
    }
    for (const space of spaces) {
      if (space.camera) {
        lines.push(`  camera [${space.camera.id}] (space=${space.id}${space.camera.name ? ` "${space.camera.name}"` : ""}${space.camera.enabled ? "" : " MUTED"})`);
        for (const item of space.camera.items) lines.push(formatItemLine(item));
      }
    }
    for (const signal of signals) {
      lines.push(`  signal [${signal.id}] (${signal.name ? `"${signal.name}"` : "offscreen"}${signal.enabled ? "" : " MUTED"})`);
      for (const item of signal.items) lines.push(formatItemLine(item));
    }
    for (const rig of rigs) {
      lines.push(`  rig [${rig.id}] (${rig.name ? `"${rig.name}"` : "rig"}${rig.enabled ? "" : " MUTED"})`);
      for (const item of rig.items) lines.push(formatItemLine(item));
    }
    if (values.length > 0) {
      lines.push(`  values (${values.length}): ` + values.map(v => `${v.id}(${v.type}${v.loop ? ` ${v.loop}` : ""} ${v.keyframeCount}kf)`).join(", "));
    }
    if (transitions.length > 0) {
      lines.push(`  transitions (${transitions.length}): ` + transitions.map(t => `${t.id}(${t.outgoing}->${t.incoming} ${t.durationSeconds.toFixed(2)}s)`).join(", "));
    }
    if (crossfades.length > 0) {
      lines.push(`  crossfades (${crossfades.length}): ` + crossfades.map(c => `${c.id}(${c.outgoing}->${c.incoming} ${c.curve} ${c.durationSeconds.toFixed(2)}s)`).join(", "));
    }
    const parameterRecords = (data.parameterRecords as readonly { readonly id: string; readonly name: string; readonly group: string; readonly component: { readonly package: string; readonly symbol: string } }[] | undefined) ?? [];
    if (buses.length > 0) {
      lines.push(`  audioBuses (${buses.length}): ` + buses.map(b => `${b.id}->${b.output ?? "master"}(gain=${b.gain ?? 1})`).join(", "));
    }
    if (parameterRecords.length > 0) {
      lines.push(`  parameterRecords (${parameterRecords.length}): ` + parameterRecords.map(r => `${r.id}("${r.name}" ${r.component.package}#${r.component.symbol}:${r.group})`).join(", "));
    }
    return lines.join("\n");
  }

  if (data.mode === "at") {
    const pic = data.picture as readonly {
      readonly trackId: string; readonly itemId: string; readonly source?: string; readonly name?: string;
      readonly localSeconds: number; readonly visible?: boolean; readonly backfaceCulled?: boolean;
      readonly screenBounds?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
      readonly outOfBounds?: boolean;
    }[];
    const layout = data.layout as {
      readonly visibleCount: number;
      readonly outOfBounds: readonly { readonly itemId: string; readonly name?: string; readonly clippedRatio: number }[];
      readonly overlaps: readonly { readonly a: string; readonly b: string; readonly aName?: string; readonly bName?: string; readonly iou: number; readonly minCoverage: number }[];
    } | undefined;
    const adj = data.adjust as readonly { readonly trackId: string; readonly itemId: string; readonly name?: string; readonly processes: readonly { readonly id: string; readonly operator: { readonly package: string; readonly symbol: string }; readonly enabled: boolean }[] }[];
    const aud = data.audio as readonly { readonly trackId: string; readonly audioBus: string; readonly itemId: string; readonly name?: string; readonly localSeconds: number }[];
    const sigs = (data.signals as readonly { readonly signalId: string; readonly itemId: string; readonly source?: string; readonly name?: string; readonly localSeconds: number }[] | undefined) ?? [];
    const cams = (data.cameras as readonly { readonly spaceId: string; readonly cameraId: string; readonly itemId: string; readonly name?: string; readonly localSeconds: number }[] | undefined) ?? [];
    const rigs = (data.rigs as readonly { readonly rigId: string; readonly itemId: string; readonly name?: string; readonly localSeconds: number }[] | undefined) ?? [];
    const fmtBounds = (p: typeof pic[number]): string => {
      if (p.backfaceCulled) return " [backface-culled]";
      if (p.visible === false) return " [hidden]";
      if (p.screenBounds === undefined) return "";
      const b = p.screenBounds;
      return ` box=[${b.x},${b.y} ${b.width}x${b.height}]${p.outOfBounds ? " OOB" : ""}`;
    };
    const lines = [
      `${head}  @ ${Number(data.atSeconds).toFixed(3)}s (f:${data.atFrame})`,
      `  picture (${pic.length}):` + (pic.length === 0 ? " none" : ""),
      ...pic.map(p => `    [${p.trackId}] ${p.itemId} (${p.source ?? "present"}${p.name ? ` "${p.name}"` : ""}) local=${p.localSeconds.toFixed(2)}s${fmtBounds(p)}`),
      ...(layout !== undefined && (layout.outOfBounds.length > 0 || layout.overlaps.length > 0) ? [
        `  layout: visible=${layout.visibleCount} outOfBounds=${layout.outOfBounds.length} overlaps=${layout.overlaps.length}`,
        ...layout.outOfBounds.map(o => `    OOB ${o.itemId}${o.name ? ` "${o.name}"` : ""} clipped=${Math.round(o.clippedRatio * 100)}%`),
        ...layout.overlaps.slice(0, 8).map(o => `    OVERLAP ${o.a}${o.aName ? ` "${o.aName}"` : ""} <-> ${o.b}${o.bName ? ` "${o.bName}"` : ""} iou=${o.iou.toFixed(2)} cov=${Math.round(o.minCoverage * 100)}%`),
      ] : []),
      ...(adj.length > 0 ? [`  adjust (${adj.length}):`, ...adj.map(a => `    [${a.trackId}] ${a.itemId}${a.name ? ` "${a.name}"` : ""} ${a.processes.map(p => `${p.operator.package}#${p.operator.symbol}${p.enabled ? "" : "(off)"}`).join(" + ")}`)] : []),
      ...(sigs.length > 0 ? [`  signals (${sigs.length}):`, ...sigs.map(s => `    [${s.signalId}] ${s.itemId} (${s.source ?? "present"}${s.name ? ` "${s.name}"` : ""}) local=${s.localSeconds.toFixed(2)}s`)] : []),
      ...(cams.length > 0 ? [`  cameras (${cams.length}):`, ...cams.map(c => `    [${c.spaceId}/${c.cameraId}] ${c.itemId}${c.name ? ` "${c.name}"` : ""} local=${c.localSeconds.toFixed(2)}s`)] : []),
      ...(rigs.length > 0 ? [`  rigs (${rigs.length}):`, ...rigs.map(r => `    [${r.rigId}] ${r.itemId}${r.name ? ` "${r.name}"` : ""} local=${r.localSeconds.toFixed(2)}s`)] : []),
      `  audio (${aud.length}):` + (aud.length === 0 ? " none" : ""),
      ...aud.map(a => `    [${a.trackId} -> ${a.audioBus}] ${a.itemId}${a.name ? ` "${a.name}"` : ""} local=${a.localSeconds.toFixed(2)}s`),
    ];
    return lines.join("\n");
  }

  return `${head}\n${JSON.stringify(data, null, 2)}`;
}

export async function nleCommand(host: LocalHostClient, action: string, options: {
  readonly project?: string;
  readonly to?: string;
  readonly profile?: string;
  readonly composition?: string;
  readonly at?: string;
  readonly item?: string;
  readonly track?: string;
  readonly mix?: boolean;
  readonly compact?: boolean;
  readonly input?: string;
  readonly ifRevision?: string;
  readonly dryRun?: boolean;
  readonly noSave?: boolean;
  readonly force?: boolean;
  readonly steps?: string;
  readonly inTime?: string;
  readonly outTime?: string;
  readonly count?: string;
  readonly every?: string;
  readonly grid?: string;
  readonly cell?: string;
  readonly noLabel?: boolean;
  readonly overwrite?: boolean;
  readonly format?: string;
  readonly alpha?: string;
  readonly quality?: string;
  readonly loop?: string;
  readonly stems?: boolean;
  readonly buses?: string;
  readonly sampleRate?: string;
  readonly channels?: string;
  readonly bitrate?: string;
  readonly width?: string;
  readonly height?: string;
  readonly background?: string;
  readonly progress: boolean;
}, signal: AbortSignal): Promise<CliResult> {
  if (options.compact && (action !== "inspect" || options.item === undefined)) {
    throw new CliUsageError("--compact requires nle inspect --item or nle apply --schema.");
  }
  const root = options.project === undefined
    ? await projectRoot(process.cwd())
    : await projectRoot(await realpath(resolve(options.project)));
  const relativeDocument = projectTimelineFile;

  const project = await host.openProject(root, signal);
  const { nleStudioProduct } = await import("@hypit/nle/session");
  let session: { readonly handle: string; readonly project: string; readonly url: string } | undefined;
  try {
    const input = { document: relativeDocument };
    session = await host.request("/api/application/sessions", {
      method: "POST", body: { project: project.handle, product: nleStudioProduct, input, browser: false }, signal,
    });
    const routes = new URL("api/", session!.url).pathname;

    if (action === "reload") {
      let receipt: NleStudioOperationReceipt;
      try {
        receipt = await host.request<NleStudioOperationReceipt>(routes + "reload", {
          method: "POST",
          body: { force: options.force === true },
          signal,
        });
      } catch (error) {
        if (!options.force && error instanceof LocalHostError && error.code === "document-conflict") {
          throw new LocalHostError(
            `${error.message} Pass --force to discard unsaved edits.`,
            error.status,
            error.code,
            error.subject,
            error.category,
            error.owner,
            error.retryAfterMs,
          );
        }
        throw error;
      }
      return {
        value: {
          document: relativeDocument,
          operation: receipt.operation,
          revision: receipt.status.projectRevision,
          dirty: receipt.status.projectDirty,
          invalidated: receipt.invalidated,
        },
        text: `Reloaded ${relativeDocument} (revision ${receipt.status.projectRevision}).`,
      };
    }

    if (action === "validate") {
      const result = await host.request<{
        readonly ok: boolean;
        readonly document: string;
        readonly revision: string;
        readonly dirty: boolean;
        readonly composition: string;
        readonly canvas: { readonly width: number; readonly height: number };
        readonly editRate: { readonly numerator: number; readonly denominator: number };
        readonly tracks: number;
        readonly items: number;
        readonly transitions: number;
        readonly crossfades: number;
        readonly durationSeconds: number;
        readonly totalFrames: number;
        readonly diagnostics: readonly { readonly owner: string; readonly message: string; readonly path?: string }[];
      }>(routes + "validate", {
        method: "POST",
        body: options.composition === undefined ? {} : { composition: options.composition },
        signal,
      });
      const fps = Number((result.editRate.numerator / result.editRate.denominator).toFixed(3));
      const summary = `${result.ok ? "VALID" : "INVALID"} ${result.document} (${result.composition})`
        + ` · ${result.canvas.width}x${result.canvas.height} @ ${fps}fps`
        + ` · ${result.tracks} tracks · ${result.items} items · ${result.transitions} transitions · ${result.crossfades} crossfades`
        + ` · ${result.durationSeconds.toFixed(2)}s (${result.totalFrames} frames)`;
      const diagLines = result.diagnostics.map(d => `ERROR [${d.owner}]${d.path ? ` (${d.path})` : ""}: ${d.message}`);
      return {
        value: result,
        text: [summary, ...diagLines].join("\n"),
        failed: !result.ok,
      };
    }

    const observeDocument = () => host.request<NleDocumentObservation>(routes + "inspect", {
      method: "POST", signal, body: { mode: "document", ...(options.composition === undefined ? {} : { composition: options.composition }) },
    });

    if (action === "inspect") {
      const modeCount = [options.item !== undefined, options.track !== undefined, options.mix === true,
        options.at !== undefined].filter(Boolean).length;
      if (modeCount > 1) {
        throw new CliUsageError("nle inspect accepts at most one view flag among --item, --track, --mix, and --at.");
      }
      let inspectBody: NleStudioInspectRequest;
      let atDocument: NleDocumentObservation | undefined;
      const compOpt = options.composition === undefined ? {} : { composition: options.composition };
      if (options.item !== undefined) {
        inspectBody = { mode: "item", item: options.item, ...compOpt, ...(options.compact ? { compact: true } : {}) };
      } else if (options.track !== undefined) {
        inspectBody = { mode: "track", track: options.track, ...compOpt };
      } else if (options.mix === true) {
        inspectBody = { mode: "mix", ...compOpt };
      } else if (options.at !== undefined) {
        atDocument = await observeDocument();
        inspectBody = { mode: "at", at: normalizeTimeValue(options.at, atDocument.editRate, "--at", false), ...compOpt };
      } else {
        inspectBody = { mode: "overview", ...compOpt };
      }
      const inspected = await host.request<Readonly<Record<string, unknown>>>(routes + "inspect", {
        method: "POST", body: inspectBody, signal,
      });
      if (atDocument !== undefined && atDocument.revision !== inspected.revision) {
        throw new LocalHostError("The NLE document changed during inspection.", 409, "revision-conflict", undefined, "conflict", "nle");
      }
      return { value: inspected, text: formatInspectText(inspected) };
    }

    if (action === "apply") {
      if (options.input === undefined) {
        throw new CliUsageError("nle apply requires --input <ops.json|-> (or run hypit nle apply --schema).");
      }
      const rawInput = await readJsonInput(options.input);
      let rawOps: readonly unknown[];
      let envelopeComp: string | undefined;
      if (Array.isArray(rawInput)) {
        rawOps = rawInput;
      } else if (rawInput !== null && typeof rawInput === "object") {
        const obj = rawInput as Record<string, unknown>;
        if (Array.isArray(obj.operations)) {
          const unexpected = Object.keys(obj).find(key => key !== "operations" && key !== "composition");
          if (unexpected !== undefined) {
            throw Object.assign(new CliUsageError(`Unexpected batch field "${unexpected}". Use --if-revision for the document condition.`),
              { subject: { pointer: "/" + unexpected.replaceAll("~", "~0").replaceAll("/", "~1") } });
          }
          if (obj.composition !== undefined && (typeof obj.composition !== "string" || !obj.composition)) {
            throw new CliUsageError("Batch composition requires a non-empty id.");
          }
          rawOps = obj.operations;
          if (typeof obj.composition === "string" && obj.composition.length > 0) envelopeComp = obj.composition;
        } else if (typeof obj.kind === "string") {
          rawOps = [obj];
        } else {
          throw new CliUsageError("nle apply --input must be an operation object, an operations array, or { operations: [...] }.");
        }
      } else {
        throw new CliUsageError("nle apply --input must be valid JSON.");
      }
      // Frame literals follow the project's edit rate at the start of each batch step.
      const document = await observeDocument();
      let editRate = document.editRate;
      const operations: NleStudioBatchStep[] = [];
      for (const [index, raw] of rawOps.entries()) {
        let step: NleStudioBatchStep;
        try { step = normalizeApplyStep(raw, editRate, index); }
        catch (cause) {
          if (!(cause instanceof CliUsageError)) throw cause;
          const prefix = Array.isArray(rawInput) ? "/" + index : rawInput === raw ? "" : "/operations/" + index;
          const subject = (cause as { subject?: Record<string, string> }).subject;
          throw Object.assign(cause, { subject: { ...subject, step: String(index), pointer: prefix + (subject?.pointer ?? "") } });
        }
        operations.push(step);
        if (step.kind === "project.update") {
          editRate = step.editRate ?? editRate;
        } else if (step.kind === "project.transact" && Array.isArray(step.commands)) {
          for (const command of step.commands) {
            if (command?.kind === "project.update") editRate = command.editRate ?? editRate;
          }
        }
      }
      const composition = options.composition ?? envelopeComp;
      const response = await host.request<NleStudioApplyResponse>(routes + "apply", {
        method: "POST",
        body: {
          ...(composition === undefined ? {} : { composition }),
          expectedProjectRevision: document.sessionRevision,
          expectedRevision: options.ifRevision ?? document.revision,
          ...(options.dryRun === true ? { dryRun: true } : {}),
          ...(options.noSave === true ? { save: false } : {}),
          operations,
        },
        signal,
      }).catch((error: unknown) => {
        if (!(error instanceof LocalHostError) || error.subject === null || typeof error.subject !== "object") throw error;
        const { pointer } = error.subject as { pointer?: string };
        if (!pointer?.startsWith("/operations/")) throw error;
        const original = Array.isArray(rawInput) ? pointer.slice("/operations".length)
          : rawOps[0] === rawInput ? pointer.slice("/operations/0".length) : pointer;
        throw new LocalHostError(error.message, error.status, error.code, { ...error.subject, pointer: original },
          error.category, error.owner, error.retryAfterMs);
      });
      const stepLines = response.steps.map(step => {
        const details = step.result === undefined ? "" : "  " + Object.entries(step.result).map(([k, v]) => `${k}=${v}`).join(" ");
        return `  #${step.index} ${step.kind} (${step.commands} cmd)${details}`;
      });
      const prefix = response.dryRun ? "DRY-RUN" : response.saved ? "APPLIED & SAVED" : "APPLIED (unsaved)";
      return {
        value: response,
        text: [
          `${prefix} ${response.document} [${response.composition}]  rev ${response.baseRevision} -> ${response.revision}`
            + ` · ${response.commandCount} cmd(s) · ${response.summary.tracks} tracks · ${response.summary.items} items · ${response.summary.durationSeconds.toFixed(2)}s`,
          ...stepLines,
          ...(response.dryRun ? [`  Item animation tracks checked ${response.checks.itemAnimationTracks.checked}, undeclared ${response.checks.itemAnimationTracks.undeclared}. Delivery has not been checked.`] : []),
        ].join("\n"),
      };
    }

    if (action === "undo" || action === "redo") {
      const steps = options.steps === undefined ? 1 : Number(options.steps);
      if (!Number.isSafeInteger(steps) || steps < 1) {
        throw new CliUsageError(`nle ${action} --steps must be a positive integer.`);
      }
      const response = await host.request<NleStudioUndoResponse>(routes + action, {
        method: "POST",
        body: { steps, ...(options.ifRevision === undefined ? {} : { expectedRevision: options.ifRevision }), ...(options.noSave === true ? { save: false } : {}) },
        signal,
      });
      return {
        value: response,
        text: response.stepsApplied === 0
          ? `Nothing to ${action} on ${response.document} (rev ${response.revision}).`
          : `${action.toUpperCase()} ${response.stepsApplied} step(s) on ${response.document}: rev ${response.baseRevision} -> ${response.revision}${response.saved ? " (saved)" : " (unsaved)"}.`,
      };
    }

    if (options.to === undefined) throw new CliUsageError("nle export requires --to.");
    const document = await observeDocument();
    const editRate = document.editRate;
    if (options.at !== undefined && (options.inTime !== undefined || options.outTime !== undefined || options.count !== undefined || options.every !== undefined)) {
      throw new CliUsageError("nle export cannot combine --at with --in, --out, --count, or --every.");
    }
    if (options.count !== undefined && options.every !== undefined) {
      throw new CliUsageError("nle export cannot combine --count with --every.");
    }
    if ((options.cell !== undefined || options.noLabel === true) && options.grid === undefined) {
      throw new CliUsageError("nle export --cell and --no-label require --grid <cols>x<rows>.");
    }
    if (options.grid !== undefined && (options.width !== undefined || options.height !== undefined)) {
      throw new CliUsageError("nle export --grid uses --cell <width|WxH> instead of --width or --height.");
    }
    if (options.profile !== undefined
      && (options.at !== undefined || options.count !== undefined || options.every !== undefined || options.grid !== undefined || options.cell !== undefined || options.noLabel === true)) {
      throw new CliUsageError("nle export cannot combine --profile with --at, --count, --every, --grid, --cell, or --no-label.");
    }

    const hasStillSampling = options.at !== undefined
      || options.count !== undefined
      || options.every !== undefined
      || options.grid !== undefined;
    const grid = options.grid === undefined ? undefined : parseGridSpec(options.grid);
    const destination = projectPath(root, options.to);
    let range: TemporalRange | undefined;
    let profile: PictureDeliveryProfile;
    if (options.profile !== undefined) {
      profile = await readJsonInput(options.profile) as PictureDeliveryProfile;
      if (options.inTime !== undefined || options.outTime !== undefined) {
        const start = options.inTime === undefined
          ? { ticks: "0", timeBase: { numerator: 1, denominator: 1 } }
          : parseTimePoint(options.inTime, editRate, "--in");
        const end = options.outTime === undefined
          ? { ticks: String(document.totalFrames), timeBase: { numerator: editRate.denominator, denominator: editRate.numerator } }
          : parseTimePoint(options.outTime, editRate, "--out");
        range = { start, end };
      }
    } else {
      const stems = options.stems === true;
      const stillFormat = grid !== undefined && options.alpha !== "straight" ? "jpg" : "png";
      const requestedFormat = options.format ?? inferExportFormat(destination, stems, hasStillSampling ? stillFormat : undefined);
      const sampleRate = options.sampleRate === undefined ? 48_000 : Number(options.sampleRate);
      if (!Number.isSafeInteger(sampleRate) || sampleRate < 1) {
        throw new CliUsageError("nle export --sample-rate must be a positive integer.");
      }
      const channelsNum = options.channels === undefined ? 2 : Number(options.channels);
      if (channelsNum !== 1 && channelsNum !== 2) {
        throw new CliUsageError("nle export --channels must be 1 or 2.");
      }
      const channels = channelsNum as 1 | 2;
      const bitrateKbps = options.bitrate === undefined ? undefined : Number(options.bitrate);
      if (bitrateKbps !== undefined && (!Number.isSafeInteger(bitrateKbps) || bitrateKbps < 32 || bitrateKbps > 512)) {
        throw new CliUsageError("nle export --bitrate must be an integer between 32 and 512 (kbps).");
      }
      if (stems || audioFormats.includes(requestedFormat as PictureAudioFormat)) {
        if (hasStillSampling) {
          throw new CliUsageError('nle export --at, --count, --every, and --grid require a still-image format ("png" or "jpg").');
        }
        if (!audioFormats.includes(requestedFormat as PictureAudioFormat)) {
          throw new CliUsageError(`nle export --stems requires an audio format (${audioFormats.join("|")}).`);
        }
        if (options.inTime !== undefined || options.outTime !== undefined) {
          const start = options.inTime === undefined
            ? { ticks: "0", timeBase: { numerator: 1, denominator: 1 } }
            : parseTimePoint(options.inTime, editRate, "--in");
          const end = options.outTime === undefined
            ? { ticks: String(document.totalFrames), timeBase: { numerator: editRate.denominator, denominator: editRate.numerator } }
            : parseTimePoint(options.outTime, editRate, "--out");
          range = { start, end };
        }
        const audioFormat = requestedFormat as PictureAudioFormat;
        const buses = options.buses === undefined
          ? undefined
          : options.buses.split(",").map(item => item.trim()).filter(Boolean);
        profile = stems
          ? {
              stems: true,
              audio: { sampleRate, channels, format: audioFormat, ...(bitrateKbps === undefined ? {} : { bitrateKbps }) },
              ...(buses === undefined || buses.length === 0 ? {} : { buses }),
            }
          : {
              audio: { sampleRate, channels, format: audioFormat, ...(bitrateKbps === undefined ? {} : { bitrateKbps }) },
            };
      } else {
        if (!videoFormats.includes(requestedFormat as PictureVideoFormat)) {
          throw new CliUsageError(`Unknown nle export --format "${requestedFormat}". Use ${[...videoFormats, ...audioFormats].join("|")}.`);
        }
        const videoFormat = requestedFormat as PictureVideoFormat;
        const spec = videoDeliveryFormatSpec(videoFormat);
        if (hasStillSampling && spec.kind !== "still-image") {
          throw new CliUsageError('nle export --at, --count, --every, and --grid require a still-image format ("png" or "jpg"); use --in and --out for video ranges.');
        }
        const alpha = options.alpha ?? (spec.supportsAlpha ? undefined : "opaque");
        if (alpha !== undefined && alpha !== "opaque" && alpha !== "straight") {
          throw new CliUsageError("nle export --alpha must be opaque or straight.");
        }
        const quality = (options.quality ?? "standard") as "draft" | "standard" | "high";
        if (!["draft", "standard", "high"].includes(quality)) {
          throw new CliUsageError("nle export --quality must be draft, standard, or high.");
        }
        const loop = options.loop === undefined ? undefined : Number(options.loop);
        if (loop !== undefined && (!Number.isSafeInteger(loop) || loop < 0)) {
          throw new CliUsageError("nle export --loop must be a non-negative integer (0 = infinite).");
        }
        const baseCanvas = document.canvas;
        let width: number;
        let height: number;
        let sheetSpec: {
          readonly columns: number;
          readonly rows: number;
          readonly cellWidth: number;
          readonly cellHeight: number;
          readonly labels?: boolean;
        } | undefined;
        if (grid !== undefined) {
          const cellExtent = options.cell !== undefined
            ? parseCellSpec(options.cell, baseCanvas)
            : defaultContactSheetCell(baseCanvas);
          width = cellExtent.width;
          height = cellExtent.height;
          sheetSpec = {
            columns: grid.columns,
            rows: grid.rows,
            cellWidth: cellExtent.width,
            cellHeight: cellExtent.height,
            ...(options.noLabel === true ? { labels: false } : {}),
          };
        } else {
          const w = options.width === undefined ? undefined : Number(options.width);
          const h = options.height === undefined ? undefined : Number(options.height);
          if (w !== undefined && (!Number.isSafeInteger(w) || w < 2)) throw new CliUsageError("nle export --width must be an integer >= 2.");
          if (h !== undefined && (!Number.isSafeInteger(h) || h < 2)) throw new CliUsageError("nle export --height must be an integer >= 2.");
          width = w ?? (h === undefined ? baseCanvas.width : evenDimension((h * baseCanvas.width) / baseCanvas.height, 2));
          height = h ?? (w === undefined ? baseCanvas.height : evenDimension((w * baseCanvas.height) / baseCanvas.width, 2));
        }

        let frames: readonly number[] | undefined;
        if (hasStillSampling) {
          const totalFrames = document.totalFrames;
          if (totalFrames <= 0) {
            throw new CliUsageError("Composition has no frames to sample.");
          }
          if (options.at !== undefined) {
            const parsed = parseAtSpec(options.at, editRate);
            const outOfRange = parsed.find(frame => frame >= totalFrames);
            if (outOfRange !== undefined) {
              const durationSec = (totalFrames * editRate.denominator) / editRate.numerator;
              throw new CliUsageError(
                `Requested frame ${outOfRange} is outside the composition range (0..${totalFrames - 1}, ${durationSec.toFixed(2)}s).`,
              );
            }
            frames = parsed;
          } else {
            const startFrame = options.inTime === undefined ? 0 : parseTimeTokenToFrame(options.inTime, editRate, "--in");
            const endFrame = options.outTime === undefined ? totalFrames : parseTimeTokenToFrame(options.outTime, editRate, "--out");
            if (startFrame >= totalFrames) {
              throw new CliUsageError(`nle export --in (frame ${startFrame}) must be less than composition length (${totalFrames} frames).`);
            }
            if (endFrame > totalFrames) {
              throw new CliUsageError(`nle export --out (frame ${endFrame}) exceeds composition length (${totalFrames} frames).`);
            }
            if (endFrame <= startFrame) {
              throw new CliUsageError("nle export --out must be greater than --in.");
            }
            if (options.count !== undefined) {
              const count = Number(options.count);
              if (!Number.isSafeInteger(count) || count < 1 || count > 2048) {
                throw new CliUsageError("nle export --count must be an integer between 1 and 2048.");
              }
              frames = sampleRangeFrames(startFrame, endFrame, editRate, { kind: "count", count });
            } else if (options.every !== undefined) {
              frames = sampleRangeFrames(startFrame, endFrame, editRate, { kind: "every", step: parseEverySpec(options.every) });
            } else if (grid !== undefined) {
              frames = sampleRangeFrames(startFrame, endFrame, editRate, { kind: "count", count: grid.columns * grid.rows });
            }
          }
        } else if (options.inTime !== undefined || options.outTime !== undefined) {
          const start = options.inTime === undefined
            ? { ticks: "0", timeBase: { numerator: 1, denominator: 1 } }
            : parseTimePoint(options.inTime, editRate, "--in");
          const end = options.outTime === undefined
            ? { ticks: String(document.totalFrames), timeBase: { numerator: editRate.denominator, denominator: editRate.numerator } }
            : parseTimePoint(options.outTime, editRate, "--out");
          range = { start, end };
        }

        const background = options.background ?? DEFAULT_PICTURE_OUTPUT_BACKGROUND;
        profile = {
          picture: {
            width,
            height,
            frameRate: editRate,
            background,
            quality,
            ...(alpha === undefined ? {} : { alpha }),
            ...(videoFormat === "mp4" ? {} : { format: videoFormat }),
            ...(loop === undefined ? {} : { loop }),
            ...(frames === undefined ? {} : { frames }),
            ...(sheetSpec === undefined ? {} : { sheet: sheetSpec }),
          },
          ...(spec.supportsAudio ? { audio: { channels, sampleRate } } : {}),
        };
      }
    }
    const request: NleStudioActionRequest = {
      kind: "delivery",
      destination,
      profile,
      expectedProjectRevision: document.sessionRevision,
      composition: document.composition,
      ...(range === undefined ? {} : { range }),
      ...(options.overwrite === true ? { overwrite: true } : {}),
    };
    let delivery = await host.request<NleStudioDeliveryActionObservation>(routes + "actions", { method: "POST", body: request, signal });
    let previous: string | undefined;
    const actionPath = routes + `actions/${encodeURIComponent(delivery.handle)}`;
    while (delivery.state === "queued" || delivery.state === "running") {
      const progress = delivery.state === "running" ? delivery.progress : undefined;
      const line = progress?.phase === "visual"
        ? `Rendering picture ${progress.completedFrames}/${progress.totalFrames} frames`
        : progress?.phase === "audio"
          ? progress.totalStems !== undefined
            ? `Rendering audio stems ${progress.completedStems ?? 0}/${progress.totalStems}`
            : "Processing audio"
          : progress?.phase === "mux" ? "Muxing delivery" : "Preparing export";
      if (options.progress && line !== previous) process.stderr.write(`${line}\n`);
      previous = line;
      await delay(300, undefined, { signal });
      delivery = await host.request<NleStudioDeliveryActionObservation>(actionPath, { signal });
    }
    if (delivery.state === "failed") throw new Error(delivery.diagnostic);
    if (delivery.state !== "complete") throw new Error("NLE export was cancelled.");
    const { execution, mediaType, stems, outputs } = delivery.result;
    const stemLines = stems === undefined
      ? ""
      : "\n" + stems.map(stem => `  stem [${stem.bus}] (${stem.name}) -> ${stem.path} (${stem.size} bytes)`).join("\n");
    const outputLines = outputs === undefined
      ? ""
      : "\n" + outputs.map(entry => {
          if (entry.page !== undefined) {
            const firstSec = entry.frames?.[0]?.seconds;
            const lastSec = entry.frames?.at(-1)?.seconds;
            const rangeNote = firstSec !== undefined && lastSec !== undefined
              ? ` · ${firstSec.toFixed(2)}s..${lastSec.toFixed(2)}s`
              : "";
            const frameNote = entry.frames === undefined ? "" : ` · ${entry.frames.length} frames`;
            return `  sheet ${entry.page}/${entry.pages ?? outputs.length} -> ${entry.path} (${entry.width}x${entry.height}${frameNote}${rangeNote} · ${entry.size} bytes)`;
          }
          const frameNote = entry.frame === undefined
            ? ""
            : `frame ${entry.frame}${entry.seconds === undefined ? "" : ` (${entry.seconds.toFixed(2)}s)`} -> `;
          return `  ${frameNote}${entry.path} (${entry.width}x${entry.height} · ${entry.size} bytes)`;
        }).join("\n");
    const primaryDestination = outputs?.length === 1 ? outputs[0]!.path : destination;
    return {
      value: {
        destination: primaryDestination,
        revision: document.revision,
        unsaved: document.dirty,
        execution,
        mediaType,
        ...(stems === undefined ? {} : { stems }),
        ...(outputs === undefined ? {} : { outputs }),
      },
      text: `Exported ${primaryDestination} from revision ${document.revision}${document.dirty ? " (unsaved)" : ""}.`
        + `\n${execution.renderer} · ${execution.encoder}${execution.codec ? ` (${execution.codec})` : ""}`
        + ("fallbackReason" in execution && execution.fallbackReason ? ` (${execution.fallbackReason})` : "")
        + stemLines
        + outputLines,
    };
  } finally {
    try {
      if (session !== undefined) await host.request(`/api/application/sessions/${encodeURIComponent(session.handle)}`, { method: "DELETE" });
    } finally {
      await host.closeProject(project.handle);
    }
  }
}
