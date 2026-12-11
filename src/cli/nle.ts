import { mkdir, realpath, writeFile } from "node:fs/promises";
import { resolveNodeProjectBoundary } from "@hypit/project/node";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_PICTURE_OUTPUT_BACKGROUND } from "@hypit/picture-program";
import {
  HTML_AUDIO_FORMATS,
  HTML_VIDEO_FORMATS,
  videoDeliveryFormatSpec,
  type HtmlAudioFormat,
  type HtmlDeliveryProfile,
  type HtmlVideoFormat,
} from "@hypit/picture-program/video";
import type {
  NleStudioActionRequest,
  NleStudioApplyResponse,
  NleStudioBatchStep,
  NleStudioDeliveryActionObservation,
  NleStudioInspectRequest,
  NleStudioObservation,
  NleStudioUndoResponse,
} from "@hypit/nle/session/protocol";
type TemporalRange = NonNullable<Extract<NleStudioActionRequest, { kind: "delivery" }>["range"]>;
type ExactTemporalValue = TemporalRange["start"];
type EditRate = { readonly numerator: number; readonly denominator: number };
import type { LocalHostClient } from "./client.js";
import { CliUsageError, readJsonInput, type CliResult } from "./io.js";
import { openBrowser } from "./terminal.js";

export const projectRoot = resolveNodeProjectBoundary;

function projectPath(root: string, path: string) {
  const child = relative(root, resolve(root, path));
  if (child === "" || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) {
    throw new CliUsageError("Choose a file inside the selected Project Boundary.");
  }
  return child.split(sep).join("/");
}

function parseAtSpec(
  raw: string,
  editRate: { readonly numerator: number; readonly denominator: number },
): number[] {
  const tokens = raw.split(",").map(item => item.trim()).filter(Boolean);
  if (tokens.length === 0) throw new CliUsageError("nle frame --at requires at least one time (seconds) or frame (f:<index>).");
  const frames: number[] = [];
  for (const token of tokens) {
    if (/^f:/iu.test(token)) {
      const value = Number(token.slice(2));
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new CliUsageError(`Invalid frame specification ${token}. Use a non-negative integer like f:24.`);
      }
      frames.push(value);
      continue;
    }
    const seconds = Number(token);
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new CliUsageError(`Invalid time specification ${token}. Use non-negative seconds like 1.5 or frame index like f:36.`);
    }
    frames.push(Math.max(0, Math.round((seconds * editRate.numerator) / editRate.denominator)));
  }
  return [...new Set(frames)].sort((a, b) => a - b);
}

function parseTimePoint(
  raw: string,
  editRate: { readonly numerator: number; readonly denominator: number },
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
  const seconds = Number(token);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new CliUsageError(`Invalid time specification for ${flag}: ${token}. Use non-negative seconds like 1.5 or frame index like f:36.`);
  }
  const micros = Math.round(seconds * 1_000_000);
  return { ticks: String(micros), timeBase: { numerator: 1, denominator: 1_000_000 } };
}

const videoFormats: readonly HtmlVideoFormat[] = HTML_VIDEO_FORMATS;
const audioFormats: readonly HtmlAudioFormat[] = HTML_AUDIO_FORMATS;

function inferExportFormat(destination: string, stems: boolean): HtmlVideoFormat | HtmlAudioFormat {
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
  return "mp4";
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
    const seconds = Number(token);
    if (!Number.isFinite(seconds) || (!allowNegative && seconds < 0)) {
      throw new CliUsageError(`Invalid time specification for ${label}: ${token}. Use seconds like 1.5 or frame like f:36.`);
    }
    const micros = Math.round(seconds * 1_000_000);
    return { ticks: String(micros), timeBase: { numerator: 1, denominator: 1_000_000 } };
  }
  throw new CliUsageError(`Invalid time value for ${label}. Expected seconds, "f:<frame>", or { ticks, timeBase }.`);
}

function normalizeRateValue(raw: unknown, label: string): { readonly numerator: number; readonly denominator: number } {
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as { numerator?: unknown; denominator?: unknown };
    if (typeof obj.numerator === "number" && typeof obj.denominator === "number") {
      return { numerator: obj.numerator, denominator: obj.denominator };
    }
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw !== 0) {
    const scale = 10_000;
    const sign = raw < 0 ? -1 : 1;
    const scaled = Math.max(1, Math.round(Math.abs(raw) * scale));
    const d = gcd(scaled, scale);
    return { numerator: sign * (scaled / d), denominator: scale / d };
  }
  throw new CliUsageError(`Invalid speed rate for ${label}. Expected nonzero number (e.g. 1.5) or { numerator, denominator }.`);
}

function normalizeApplyStep(raw: unknown, editRate: EditRate, index: number): NleStudioBatchStep {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CliUsageError(`nle apply step ${index} must be an object.`);
  }
  const step: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  const kind = String(step.kind ?? "");
  if (kind === "project.transact") return step as NleStudioBatchStep;
  if ("at" in step && step.at !== undefined) {
    step.at = normalizeTimeValue(step.at, editRate, `step[${index}].at`, false);
  }
  if ("delta" in step && step.delta !== undefined) {
    step.delta = normalizeTimeValue(step.delta, editRate, `step[${index}].delta`, true);
  }
  if ("duration" in step && step.duration !== undefined) {
    step.duration = normalizeTimeValue(step.duration, editRate, `step[${index}].duration`, false);
  }
  if ("rate" in step && step.rate !== undefined) {
    step.rate = normalizeRateValue(step.rate, `step[${index}].rate`);
  }
  if ("activeRange" in step && step.activeRange !== undefined && typeof step.activeRange === "object" && step.activeRange !== null) {
    const ar = step.activeRange as Record<string, unknown>;
    step.activeRange = {
      start: normalizeTimeValue(ar.start, editRate, `step[${index}].activeRange.start`, false),
      end: normalizeTimeValue(ar.end, editRate, `step[${index}].activeRange.end`, false),
    };
  }
  if ("controlTime" in step && step.controlTime !== undefined && typeof step.controlTime === "object" && step.controlTime !== null) {
    const ct = { ...(step.controlTime as Record<string, unknown>) };
    if (ct.duration !== undefined) ct.duration = normalizeTimeValue(ct.duration, editRate, `step[${index}].controlTime.duration`, false);
    if (ct.controlDuration !== undefined) ct.controlDuration = normalizeTimeValue(ct.controlDuration, editRate, `step[${index}].controlTime.controlDuration`, false);
    step.controlTime = ct;
  }
  if ("audioCrossfade" in step && step.audioCrossfade !== undefined && typeof step.audioCrossfade === "object" && step.audioCrossfade !== null) {
    const cf = { ...(step.audioCrossfade as Record<string, unknown>) };
    if (cf.duration !== undefined) cf.duration = normalizeTimeValue(cf.duration, editRate, `step[${index}].audioCrossfade.duration`, false);
    step.audioCrossfade = cf;
  }
  if (kind === "timeline.speed-curve" && Array.isArray(step.points)) {
    step.points = step.points.map((point, pIdx) => {
      if (point === null || typeof point !== "object" || Array.isArray(point)) {
        throw new CliUsageError(`step[${index}].points[${pIdx}] must be an object.`);
      }
      const p = point as Record<string, unknown>;
      return {
        source: normalizeTimeValue(p.source, editRate, `step[${index}].points[${pIdx}].source`, false),
        rate: normalizeRateValue(p.rate, `step[${index}].points[${pIdx}].rate`),
      };
    });
  }
  return step as NleStudioBatchStep;
}

function formatInspectText(data: Readonly<Record<string, unknown>>): string {
  const doc = String(data.document ?? "");
  const rev = String(data.revision ?? "");
  const dirty = data.dirty === true ? " (unsaved)" : "";
  const comp = data.composition as {
    readonly id: string; readonly name: string;
    readonly canvas: { readonly width: number; readonly height: number };
    readonly editRate: EditRate; readonly durationSeconds: number; readonly totalFrames: number;
  };
  const fps = Number((comp.editRate.numerator / comp.editRate.denominator).toFixed(3));
  const head = `${doc}  rev ${rev}${dirty}  [${comp.id}] ${comp.canvas.width}x${comp.canvas.height} @ ${fps}fps · ${comp.durationSeconds.toFixed(2)}s (${comp.totalFrames}f)`;

  if (data.mode === "overview") {
    const tracks = data.tracks as readonly {
      readonly id: string; readonly kind: string; readonly role?: string; readonly name?: string;
      readonly enabled: boolean; readonly audioBus?: string; readonly gain?: number;
      readonly sends?: readonly { readonly to: string; readonly gain?: number }[];
      readonly items: readonly {
        readonly id: string; readonly kind: string; readonly source?: string; readonly name?: string;
        readonly startSeconds: number; readonly durationSeconds: number; readonly asset?: string;
        readonly component?: { readonly package: string; readonly symbol: string };
        readonly operator?: { readonly package: string; readonly symbol: string };
        readonly composition?: string; readonly group?: string;
      }[];
    }[];
    const buses = data.audioBuses as readonly { readonly id: string; readonly name: string; readonly output?: string; readonly gain?: number }[];
    const transitions = data.transitions as readonly { readonly id: string; readonly outgoing: string; readonly incoming: string; readonly durationSeconds: number }[];
    const crossfades = (data.crossfades as readonly { readonly id: string; readonly outgoing: string; readonly incoming: string; readonly curve: string; readonly durationSeconds: number }[] | undefined) ?? [];
    const lines = [head];
    for (const track of tracks) {
      const audioMeta = track.kind === "audio"
        ? ` bus=${track.audioBus ?? "master"} gain=${track.gain ?? 1}${track.sends?.length ? ` sends=[${track.sends.map(s => `${s.to}:${s.gain ?? 1}`).join(",")}]` : ""}`
        : "";
      const roleLabel = track.role !== undefined ? `${track.kind}/${track.role}` : track.kind;
      lines.push(`  track [${track.id}] (${roleLabel}${track.name ? ` "${track.name}"` : ""}${track.enabled ? "" : " MUTED"})${audioMeta}`);
      for (const item of track.items) {
        const src = item.asset ?? item.composition
          ?? (item.component ? `${item.component.package}#${item.component.symbol}` : undefined)
          ?? (item.operator ? `${item.operator.package}#${item.operator.symbol}` : undefined)
          ?? item.source ?? item.kind;
        const grp = item.group ? ` grp=${item.group}` : "";
        lines.push(`    item [${item.id}] ${item.startSeconds.toFixed(2)}s+${item.durationSeconds.toFixed(2)}s  ${src}${item.name ? ` "${item.name}"` : ""}${grp}`);
      }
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
    const pic = data.picture as readonly { readonly trackId: string; readonly itemId: string; readonly source?: string; readonly name?: string; readonly localSeconds: number }[];
    const adj = data.adjust as readonly { readonly trackId: string; readonly itemId: string; readonly operator: { readonly package: string; readonly symbol: string } }[];
    const aud = data.audio as readonly { readonly trackId: string; readonly audioBus: string; readonly itemId: string; readonly name?: string; readonly localSeconds: number }[];
    const lines = [
      `${head}  @ ${Number(data.atSeconds).toFixed(3)}s (f:${data.atFrame})`,
      `  picture (${pic.length}):` + (pic.length === 0 ? " none" : ""),
      ...pic.map(p => `    [${p.trackId}] ${p.itemId} (${p.source ?? "present"}${p.name ? ` "${p.name}"` : ""}) local=${p.localSeconds.toFixed(2)}s`),
      ...(adj.length > 0 ? [`  adjust (${adj.length}):`, ...adj.map(a => `    [${a.trackId}] ${a.itemId} ${a.operator.package}#${a.operator.symbol}`)] : []),
      `  audio (${aud.length}):` + (aud.length === 0 ? " none" : ""),
      ...aud.map(a => `    [${a.trackId} -> ${a.audioBus}] ${a.itemId}${a.name ? ` "${a.name}"` : ""} local=${a.localSeconds.toFixed(2)}s`),
    ];
    return lines.join("\n");
  }

  if (data.mode === "catalog") {
    const offerings = data.offerings as readonly { readonly kind: string; readonly package: string; readonly offering: string; readonly title: string; readonly medium?: string; readonly scopes?: readonly string[] }[];
    return [
      `${head}  catalog (${offerings.length} offerings)`,
      ...offerings.map(o => `  [${o.kind}${o.medium ? `/${o.medium}` : ""}] ${o.package}#${o.offering}  "${o.title}"${o.scopes ? ` scopes=[${o.scopes.join(",")}]` : ""}`),
    ].join("\n");
  }

  return `${head}\n${JSON.stringify(data, null, 2)}`;
}

export async function nleCommand(host: LocalHostClient, action: string, document: string | undefined, options: {
  readonly project?: string;
  readonly to?: string;
  readonly profile?: string;
  readonly renderer?: string;
  readonly composition?: string;
  readonly at?: string;
  readonly item?: string;
  readonly track?: string;
  readonly mix?: boolean;
  readonly catalog?: boolean;
  readonly input?: string;
  readonly ifRevision?: string;
  readonly dryRun?: boolean;
  readonly noSave?: boolean;
  readonly steps?: string;
  readonly inTime?: string;
  readonly outTime?: string;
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
  readonly noOpen?: boolean;
  readonly progress: boolean;
}, signal: AbortSignal): Promise<CliResult> {
  const renderer = options.renderer;
  if (renderer !== undefined && renderer !== "chromium") {
    throw new CliUsageError("nle export --renderer must be chromium.");
  }
  const explicitRoot = options.project === undefined ? undefined : await projectRoot(await realpath(resolve(options.project)));
  let root: string;
  let documentPath: string;
  if (document === undefined) {
    root = explicitRoot ?? await projectRoot(process.cwd());
    const defaultPath = resolve(root, "timeline.svml");
    documentPath = await realpath(defaultPath).catch(() => defaultPath);
  } else {
    const candidate = resolve(explicitRoot ?? process.cwd(), document);
    documentPath = await realpath(candidate).catch(error => {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT" && candidate.endsWith(`${sep}timeline.svml`)) {
        return candidate;
      }
      throw error;
    });
    root = explicitRoot ?? await projectRoot(dirname(documentPath));
  }
  const relativeDocument = projectPath(root, documentPath);

  if (action === "open") {
    const registered = await host.registerProject(root, signal);
    const route = `/projects/${encodeURIComponent(registered.id)}/timeline`;
    const semanticUrl = new URL(route, host.endpoint.origin).href;
    if (!options.noOpen) openBrowser(semanticUrl);
    return {
      value: { project: registered.id, document: relativeDocument, route, url: semanticUrl },
      text: semanticUrl,
    };
  }

  const project = await host.openProject(root, signal);
  const { nleStudioProduct } = await import("@hypit/nle/session");
  let session: { readonly handle: string; readonly project: string; readonly url: string } | undefined;
  try {
    const input = { document: relativeDocument };
    session = await host.request("/api/application/sessions", {
      method: "POST", body: { project: project.handle, product: nleStudioProduct, input, browser: false }, signal,
    });
    const routes = new URL("api/", session!.url).pathname;

    if (action === "validate") {
      const result = await host.request<{
        readonly ok: boolean;
        readonly document: string;
        readonly revision: number;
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

    const observation = await host.request<NleStudioObservation>(routes + "observe", {
      method: "POST", body: { kind: "open" }, signal,
    });
    if (observation.kind !== "open") throw new Error("NLE Host returned an unexpected observation.");
    const { value } = observation;

    if (action === "inspect") {
      const modeCount = [options.item !== undefined, options.track !== undefined, options.mix === true,
        options.at !== undefined, options.catalog === true].filter(Boolean).length;
      if (modeCount > 1) {
        throw new CliUsageError("nle inspect accepts at most one view flag among --item, --track, --mix, --at, and --catalog.");
      }
      let inspectBody: NleStudioInspectRequest;
      const compOpt = options.composition === undefined ? {} : { composition: options.composition };
      if (options.item !== undefined) {
        inspectBody = { mode: "item", item: options.item, ...compOpt };
      } else if (options.track !== undefined) {
        inspectBody = { mode: "track", track: options.track, ...compOpt };
      } else if (options.mix === true) {
        inspectBody = { mode: "mix", ...compOpt };
      } else if (options.catalog === true) {
        inspectBody = { mode: "catalog", ...compOpt };
      } else if (options.at !== undefined) {
        inspectBody = { mode: "at", at: normalizeTimeValue(options.at, value.timeline.scene.editRate, "--at", false), ...compOpt };
      } else {
        inspectBody = { mode: "overview", ...compOpt };
      }
      const inspected = await host.request<Readonly<Record<string, unknown>>>(routes + "inspect", {
        method: "POST", body: inspectBody, signal,
      });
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
      const editRate = value.timeline.scene.editRate;
      const operations = rawOps.map((step, index) => normalizeApplyStep(step, editRate, index));
      const expectedRev = options.ifRevision === undefined ? undefined : Number(options.ifRevision);
      if (expectedRev !== undefined && (!Number.isSafeInteger(expectedRev) || expectedRev < 0)) {
        throw new CliUsageError("nle apply --if-revision must be a non-negative integer.");
      }
      const composition = options.composition ?? envelopeComp;
      const response = await host.request<NleStudioApplyResponse>(routes + "apply", {
        method: "POST",
        body: {
          ...(composition === undefined ? {} : { composition }),
          ...(expectedRev === undefined ? {} : { expectedProjectRevision: expectedRev }),
          ...(options.dryRun === true ? { dryRun: true } : {}),
          ...(options.noSave === true ? { save: false } : {}),
          operations,
        },
        signal,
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
        body: { steps, ...(options.noSave === true ? { save: false } : {}) },
        signal,
      });
      return {
        value: response,
        text: response.stepsApplied === 0
          ? `Nothing to ${action} on ${response.document} (rev ${response.revision}).`
          : `${action.toUpperCase()} ${response.stepsApplied} step(s) on ${response.document}: rev ${response.baseRevision} -> ${response.revision}${response.saved ? " (saved)" : " (unsaved)"}.`,
      };
    }

    if (action === "frame") {
      if (options.at === undefined) throw new CliUsageError("nle frame requires --at <seconds|f:frame,...>.");
      if (options.to === undefined) throw new CliUsageError("nle frame requires --to <output.png|directory>.");
      const frames = parseAtSpec(options.at, value.timeline.scene.editRate);
      const width = options.width === undefined ? undefined : Number(options.width);
      const height = options.height === undefined ? undefined : Number(options.height);
      if (width !== undefined && (!Number.isSafeInteger(width) || width < 2)) throw new CliUsageError("nle frame --width must be an integer >= 2.");
      if (height !== undefined && (!Number.isSafeInteger(height) || height < 2)) throw new CliUsageError("nle frame --height must be an integer >= 2.");
      const alpha = options.alpha;
      if (alpha !== undefined && alpha !== "opaque" && alpha !== "straight") {
        throw new CliUsageError("nle frame --alpha must be opaque or straight.");
      }
      const rendered = await host.request<{
        readonly document: string;
        readonly revision: number;
        readonly composition: string;
        readonly width: number;
        readonly height: number;
        readonly editRate: { readonly numerator: number; readonly denominator: number };
        readonly frames: readonly {
          readonly frame: number;
          readonly seconds: number;
          readonly bytes: number;
          readonly pngBase64: string;
        }[];
      }>(routes + "frames", {
        method: "POST",
        body: {
          frames,
          ...(options.composition === undefined ? {} : { composition: options.composition }),
          ...(width === undefined ? {} : { width }),
          ...(height === undefined ? {} : { height }),
          ...(options.background === undefined ? {} : { background: options.background }),
          ...(alpha === undefined ? {} : { alpha }),
        },
        signal,
      });
      const destination = resolve(options.to);
      const singlePngFile = rendered.frames.length === 1 && destination.toLowerCase().endsWith(".png");
      await mkdir(singlePngFile ? dirname(destination) : destination, { recursive: true });
      const written: Array<{ readonly frame: number; readonly seconds: number; readonly path: string; readonly width: number; readonly height: number; readonly bytes: number }> = [];
      for (const item of rendered.frames) {
        const outPath = singlePngFile
          ? destination
          : join(destination, `frame-${String(item.frame).padStart(6, "0")}.png`);
        await writeFile(outPath, Buffer.from(item.pngBase64, "base64"));
        written.push({
          frame: item.frame,
          seconds: Number(item.seconds.toFixed(4)),
          path: outPath,
          width: rendered.width,
          height: rendered.height,
          bytes: item.bytes,
        });
      }
      return {
        value: {
          document: rendered.document,
          composition: rendered.composition,
          revision: rendered.revision,
          width: rendered.width,
          height: rendered.height,
          frames: written,
        },
        text: written.map(item =>
          `frame ${item.frame} (${item.seconds.toFixed(2)}s) -> ${item.path}  (${item.width}x${item.height} · ${item.bytes} bytes)`).join("\n"),
      };
    }

    if (options.to === undefined) throw new CliUsageError("nle export requires --to.");
    const editRate = value.timeline.scene.editRate;
    const selectedComposition = options.composition === undefined
      ? undefined
      : value.timeline.compositions.find(entry => entry.id === options.composition);
    if (options.composition !== undefined && selectedComposition === undefined) {
      throw new CliUsageError(`Unknown Composition "${options.composition}".`);
    }
    let range: TemporalRange | undefined;
    if (options.at !== undefined && (options.inTime !== undefined || options.outTime !== undefined)) {
      throw new CliUsageError("nle export cannot combine --at with --in or --out.");
    }
    if (options.at !== undefined || options.inTime !== undefined || options.outTime !== undefined) {
      const start = options.at !== undefined
        ? parseTimePoint(options.at, editRate, "--at")
        : options.inTime === undefined
          ? { ticks: "0", timeBase: { numerator: 1, denominator: 1 } }
          : parseTimePoint(options.inTime, editRate, "--in");
      let endFrames = value.timeline.scene.programmeEndFrame;
      if (options.outTime === undefined && options.composition !== undefined && options.composition !== value.timeline.scene.composition) {
        const validated = await host.request<{ readonly totalFrames: number }>(routes + "validate", {
          method: "POST", body: { composition: options.composition }, signal,
        });
        endFrames = validated.totalFrames;
      }
      const end = options.outTime === undefined
        ? { ticks: String(endFrames), timeBase: { numerator: editRate.denominator, denominator: editRate.numerator } }
        : parseTimePoint(options.outTime, editRate, "--out");
      range = { start, end };
    }
    const destination = projectPath(root, options.to);
    let profile: HtmlDeliveryProfile;
    if (options.profile !== undefined) {
      profile = await readJsonInput(options.profile) as HtmlDeliveryProfile;
    } else {
      const stems = options.stems === true;
      const requestedFormat = options.format ?? inferExportFormat(destination, stems);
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
      if (stems || audioFormats.includes(requestedFormat as HtmlAudioFormat)) {
        if (!audioFormats.includes(requestedFormat as HtmlAudioFormat)) {
          throw new CliUsageError(`nle export --stems requires an audio format (${audioFormats.join("|")}).`);
        }
        const audioFormat = requestedFormat as HtmlAudioFormat;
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
        if (!videoFormats.includes(requestedFormat as HtmlVideoFormat)) {
          throw new CliUsageError(`Unknown nle export --format "${requestedFormat}". Use ${[...videoFormats, ...audioFormats].join("|")}.`);
        }
        const videoFormat = requestedFormat as HtmlVideoFormat;
        const spec = videoDeliveryFormatSpec(videoFormat);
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
        const baseCanvas = selectedComposition?.canvas ?? value.canvas.canvas;
        const width = options.width === undefined ? baseCanvas.width : Number(options.width);
        const height = options.height === undefined ? baseCanvas.height : Number(options.height);
        if (!Number.isSafeInteger(width) || width < 2) throw new CliUsageError("nle export --width must be an integer >= 2.");
        if (!Number.isSafeInteger(height) || height < 2) throw new CliUsageError("nle export --height must be an integer >= 2.");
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
          },
          ...(spec.supportsAudio ? { audio: { channels, sampleRate } } : {}),
        };
      }
    }
    const request: NleStudioActionRequest = {
      kind: "delivery",
      destination,
      profile,
      expectedProjectRevision: value.status.projectRevision,
      ...(options.composition === undefined ? {} : { composition: options.composition }),
      ...(range === undefined ? {} : { range }),
      ...(renderer === undefined ? {} : { renderer }),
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
    const { execution, mediaType, stems } = delivery.result;
    const stemLines = stems === undefined
      ? ""
      : "\n" + stems.map(stem => `  stem [${stem.bus}] (${stem.name}) -> ${stem.path} (${stem.size} bytes)`).join("\n");
    return {
      value: { destination, revision: value.status.projectRevision, unsaved: value.status.projectDirty,
        execution, mediaType, ...(stems === undefined ? {} : { stems }) },
      text: `Exported ${destination} from revision ${value.status.projectRevision}${value.status.projectDirty ? " (unsaved)" : ""}.`
        + `\n${execution.renderer} · ${execution.encoder}${execution.codec ? ` (${execution.codec})` : ""}`
        + ("fallbackReason" in execution && execution.fallbackReason ? ` (${execution.fallbackReason})` : "")
        + stemLines,
    };
  } finally {
    try {
      if (session !== undefined) await host.request(`/api/application/sessions/${encodeURIComponent(session.handle)}`, { method: "DELETE" });
    } finally {
      await host.closeProject(project.handle);
    }
  }
}
