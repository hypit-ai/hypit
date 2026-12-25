import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { evenDimension as alignEvenDimension, inferAudiovisualMediaType } from "@hypit/media";
import { nleOperationDefinitions, type DefinedKind } from "@hypit/nle/session/operations";
import type {
  NleStudioActionRequest,
  NleStudioDeliveryActionObservation,
  NleStudioInspectRequest,
  NleStudioUndoResponse,
} from "@hypit/nle/session/protocol";
import { DEFAULT_PICTURE_OUTPUT_BACKGROUND } from "@hypit/picture-program";
import {
  PICTURE_AUDIO_FORMATS,
  PICTURE_VIDEO_FORMATS,
  videoDeliveryFormatSpec,
  type PictureAudioFormat,
  type PictureDeliveryProfile,
  type PictureVideoFormat,
} from "@hypit/picture-program/video";
import { HypitError } from "@hypit/project";
import { LocalHostError } from "../../cli/client.js";
import {
  applyNleOperations,
  normalizeTimeValue,
  resolveProjectRelativePath,
  withNleSession,
  type EditRate,
  type ExactTemporalValue,
} from "../nle-helpers.js";
import { s, type JsonSchema } from "../schema.js";
import {
  defineAction,
  DESTRUCTIVE_LOCAL,
  READ_LOCAL,
  WRITE_LOCAL,
  WRITE_LOCAL_IDEMPOTENT,
  type ActionAnnotations,
  type ActionDefinition,
  type ActionImage,
  type ActionTier,
} from "../types.js";

type RawSchema = Readonly<Record<string, unknown>>;

const MAX_INLINE_IMAGE_BYTES = 1_572_864;
const MAX_INLINE_IMAGES = 4;

const TIME_DESCRIPTIONS: Readonly<Record<string, string>> = {
  NonnegativeTime: 'Non-negative time: seconds (1.5), rational ("1/2"), frame ("f:45"), or exact { ticks, timeBase }.',
  PositiveDuration: 'Positive duration: seconds (2.0), rational ("3/2"), frame ("f:60"), or exact { ticks, timeBase }.',
  SignedTime: 'Signed time offset: seconds (-0.5), rational ("-1/2"), frame ("f:-12"), or exact { ticks, timeBase }.',
  PositiveRate: 'Positive rational rate: number (24) or string ("24000/1001") or { numerator, denominator }.',
  NonzeroRate: 'Non-zero playback speed: number (1.5, -1) or string ("3/2", "-1/1") or { numerator, denominator }.',
  SignedRate: 'Signed rational rate: number (0, 1, -1) or string ("1/2") or { numerator, denominator }.',
};

function compactScalarDef(name: string, exact: RawSchema, rate: boolean): JsonSchema {
  const positive = name === "PositiveDuration" || name === "PositiveRate";
  const nonnegative = name === "NonnegativeTime";
  return {
    description: TIME_DESCRIPTIONS[name] ?? (rate ? "Rational rate." : "Exact time."),
    anyOf: [
      {
        type: "number",
        ...(positive ? { exclusiveMinimum: 0 } : nonnegative ? { minimum: 0 } : {}),
      },
      { type: "string", minLength: 1 },
      exact,
    ],
  };
}

/**
 * Project a subset of `@hypit/nle` semantic operations directly into a clean, closed
 * standard JSON Schema (Draft 2020-12 / MCP compatible) with shared per-tool `$defs`.
 */
function projectNleBatchSchema(
  kinds: readonly DefinedKind[],
  operationsDescription: string,
): JsonSchema {
  const defs: Record<string, JsonSchema> = {};

  function projectNode(raw: RawSchema): JsonSchema {
    const time = raw["x-nle-time"] as string | undefined;
    const rate = raw["x-nle-rate"] as string | undefined;
    const isPath = raw["x-nle-path"] === true;
    const named = raw["x-nle-name"] as string | undefined;

    const defName = time === "positive" ? "PositiveDuration"
      : time === "nonnegative" ? "NonnegativeTime"
      : time === "signed" ? "SignedTime"
      : rate === "positive" ? "PositiveRate"
      : rate === "nonzero" ? "NonzeroRate"
      : rate === "signed" ? "SignedRate"
      : typeof named === "string" ? named : undefined;

    if (defName !== undefined && defs[defName] !== undefined) {
      return { $ref: `#/$defs/${defName}` };
    }

    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (
        key.startsWith("x-nle-")
        || key === "~kind"
        || key === "additionalItems"
        || key === "dependentRequired"
        || key === "dependentSchemas"
        || key === "not"
        || key === "allOf"
        || key === "propertyNames"
      ) {
        continue;
      }
      if (key === "properties" && value !== null && typeof value === "object") {
        out.properties = Object.fromEntries(
          Object.entries(value as Record<string, RawSchema>).map(([prop, propSchema]) => [prop, projectNode(propSchema)]),
        );
        continue;
      }
      if (key === "patternProperties" && value !== null && typeof value === "object") {
        const first = Object.values(value as Record<string, RawSchema>)[0];
        if (first !== undefined) {
          out.additionalProperties = projectNode(first);
        }
        continue;
      }
      if (key === "prefixItems" && Array.isArray(value) && value.length > 0) {
        out.items = projectNode(value[0] as RawSchema);
        out.minItems = value.length;
        out.maxItems = value.length;
        continue;
      }
      if (key === "items" && value !== null && typeof value === "object") {
        if (Array.isArray(value) && value.length > 0) {
          out.items = projectNode(value[0] as RawSchema);
          out.minItems = value.length;
          out.maxItems = value.length;
        } else if (!Array.isArray(value)) {
          out.items = projectNode(value as RawSchema);
        }
        continue;
      }
      if (key === "anyOf" && Array.isArray(value)) {
        const branches = (value as RawSchema[]).map(projectNode);
        if (branches.length > 1 && branches.every(b => typeof b.const === "string" && Object.keys(b).length === 1)) {
          out.type = "string";
          out.enum = branches.map(b => b.const as string);
        } else {
          out.anyOf = branches;
        }
        continue;
      }
      out[key] = value;
    }
    if (Array.isArray(out.enum) && out.type === undefined && out.enum.every(v => typeof v === "string")) {
      out.type = "string";
    }

    if (defName === undefined) return out;
    if (time !== undefined || rate !== undefined) {
      defs[defName] = compactScalarDef(defName, out, rate !== undefined);
    } else if (isPath) {
      defs[defName] = {
        anyOf: [
          out,
          { type: "string", minLength: 1, description: 'SVML path string, e.g. "0.1,0.1;0.9,0.1;0.9,0.9;Z".' },
        ],
      };
    } else {
      defs[defName] = out;
    }
    return { $ref: `#/$defs/${defName}` };
  }

  const variants: JsonSchema[] = [];
  for (const kind of kinds) {
    const def = nleOperationDefinitions[kind];
    const projected = projectNode({ ...def.input } as RawSchema);
    if (projected.properties === undefined && Array.isArray(projected.anyOf)) {
      for (const branch of projected.anyOf as readonly JsonSchema[]) {
        variants.push({ description: def.summary, ...branch });
      }
    } else {
      variants.push({ description: def.summary, ...projected });
    }
  }

  const itemSchema: JsonSchema = variants.length === 1 ? variants[0]! : { anyOf: variants };
  return {
    type: "object",
    properties: {
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      composition: s.string({ minLength: 1, description: "Optional target composition ID (defaults to root composition)." }),
      ifRevision: s.string({ minLength: 1, description: "Optional optimistic concurrency revision token from nle_inspect." }),
      dryRun: s.boolean("Validate and plan operations without mutating timeline.svml."),
      operations: s.array(itemSchema, { minItems: 1, description: operationsDescription }),
    },
    required: ["operations"],
    additionalProperties: false,
    ...(Object.keys(defs).length > 0 ? { $defs: defs } : {}),
  };
}

function makeNleBatchAction(spec: {
  readonly id: string;
  readonly mcpName: string;
  readonly title: string;
  readonly description: string;
  readonly cliAction: string;
  readonly kinds: readonly DefinedKind[];
  readonly operationsDescription: string;
  readonly tier?: ActionTier;
  readonly annotations?: ActionAnnotations;
}): ActionDefinition {
  const allowedKinds = new Set<string>(spec.kinds);
  return defineAction({
    id: spec.id,
    mcpName: spec.mcpName,
    title: spec.title,
    description: spec.description,
    domain: "nle",
    tier: spec.tier ?? "core",
    annotations: spec.annotations ?? WRITE_LOCAL,
    cli: { group: "nle", action: spec.cliAction, jsonInputField: "operations" },
    inputSchema: projectNleBatchSchema(spec.kinds, spec.operationsDescription),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const operations = input.operations as readonly Record<string, unknown>[];
      return await applyNleOperations(
        host,
        {
          ...(typeof input.project === "string" ? { project: input.project } : {}),
          historyKey: ctx.historyKey,
          ...(typeof input.composition === "string" ? { composition: input.composition } : {}),
          ...(typeof input.ifRevision === "string" ? { ifRevision: input.ifRevision } : {}),
          ...(input.dryRun === true ? { dryRun: true } : {}),
          allowedKinds,
          operations,
        },
        ctx.signal,
      );
    },
  });
}

function formatInspectText(data: Readonly<Record<string, unknown>>): string {
  if (data.mode === "svml" && typeof data.svml === "string") {
    return data.svml;
  }
  const doc = String(data.document ?? "");
  const rev = String(data.revision ?? "");
  const comp = data.composition as {
    readonly id: string; readonly name: string; readonly colorSpace?: string;
    readonly canvas: { readonly width: number; readonly height: number };
    readonly editRate: EditRate; readonly durationSeconds: number; readonly totalFrames: number;
  };
  const fps = Number((comp.editRate.numerator / comp.editRate.denominator).toFixed(3));
  const cs = comp.colorSpace && comp.colorSpace !== "srgb" ? ` [${comp.colorSpace}]` : "";
  const head = `${doc}  rev ${rev}  [${comp.id}] ${comp.canvas.width}x${comp.canvas.height}${cs} @ ${fps}fps · ${comp.durationSeconds.toFixed(2)}s (${comp.totalFrames}f)`;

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
      readonly enabled: boolean; readonly disabledByAncestor?: boolean;
      readonly space?: string; readonly audioBus?: string; readonly gain?: number;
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
    const parameterRecords = (data.parameterRecords as readonly { readonly id: string; readonly name: string; readonly group: string; readonly component: { readonly package: string; readonly symbol: string } }[] | undefined) ?? [];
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
    return [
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
    ].join("\n");
  }

  return `${head}\n${JSON.stringify(data, null, 2)}`;
}

// ---------------------------------------------------------------------------
// Delivery & preview sampling helpers
// ---------------------------------------------------------------------------

function parseTimeTokenToFrame(raw: string | number, editRate: EditRate, label: string): number {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) {
      throw new HypitError("invalid-request", "invalid-time", `Invalid time for ${label}: ${raw}.`);
    }
    return Math.max(0, Math.round((raw * editRate.numerator) / editRate.denominator));
  }
  const token = raw.trim();
  if (/^f:/iu.test(token)) {
    const value = Number(token.slice(2));
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new HypitError("invalid-request", "invalid-time", `Invalid frame spec for ${label}: ${token}.`);
    }
    return value;
  }
  const rational = /^(\d+)\s*\/\s*(\d+)$/u.exec(token);
  if (rational !== null) {
    const num = Number(rational[1]);
    const den = Number(rational[2]);
    if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || den <= 0) {
      throw new HypitError("invalid-request", "invalid-time", `Invalid rational time for ${label}: ${token}.`);
    }
    return Math.max(0, Math.round((num / den) * (editRate.numerator / editRate.denominator)));
  }
  const seconds = Number(token);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new HypitError("invalid-request", "invalid-time", `Invalid time for ${label}: ${token}.`);
  }
  return Math.max(0, Math.round((seconds * editRate.numerator) / editRate.denominator));
}

function parseGridSpec(raw: string): { readonly columns: number; readonly rows: number } {
  const match = /^(\d+)\s*x\s*(\d+)$/iu.exec(raw.trim());
  if (match === null) {
    throw new HypitError("invalid-request", "invalid-grid", `Invalid grid "${raw}". Use <cols>x<rows> like 4x3.`);
  }
  const columns = Number(match[1]);
  const rows = Number(match[2]);
  if (!Number.isSafeInteger(columns) || columns < 1 || columns > 32 || !Number.isSafeInteger(rows) || rows < 1 || rows > 32) {
    throw new HypitError("invalid-request", "invalid-grid", "grid columns and rows must be integers between 1 and 32.");
  }
  return { columns, rows };
}

function evenDimension(value: number, minimum = 2): number {
  return alignEvenDimension(value, { minimum });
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
      throw new HypitError("invalid-request", "invalid-cell", "cell dimensions must be integers >= 16.");
    }
    return { width, height };
  }
  const single = /^(\d+)$/u.exec(token);
  if (single !== null) {
    const width = Number(single[1]);
    if (!Number.isSafeInteger(width) || width < 16) {
      throw new HypitError("invalid-request", "invalid-cell", "cell width must be an integer >= 16.");
    }
    return { width, height: evenDimension((width * baseCanvas.height) / baseCanvas.width, 16) };
  }
  throw new HypitError("invalid-request", "invalid-cell", `Invalid cell "${raw}". Use <width> (480) or <width>x<height> (480x270).`);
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

function parseEverySpec(raw: string | number): { readonly kind: "frames"; readonly frames: number } | { readonly kind: "seconds"; readonly seconds: number } {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) {
      throw new HypitError("invalid-request", "invalid-every", `Invalid every interval "${raw}".`);
    }
    return { kind: "seconds", seconds: raw };
  }
  const token = raw.trim();
  if (/^f:/iu.test(token)) {
    const frames = Number(token.slice(2));
    if (!Number.isSafeInteger(frames) || frames < 1) {
      throw new HypitError("invalid-request", "invalid-every", `Invalid every frame stride "${raw}".`);
    }
    return { kind: "frames", frames };
  }
  const rational = /^(\d+)\s*\/\s*(\d+)$/u.exec(token);
  if (rational !== null) {
    const num = Number(rational[1]);
    const den = Number(rational[2]);
    if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || num <= 0 || den <= 0) {
      throw new HypitError("invalid-request", "invalid-every", `Invalid every rational "${raw}".`);
    }
    return { kind: "seconds", seconds: num / den };
  }
  const seconds = Number(token);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new HypitError("invalid-request", "invalid-every", `Invalid every interval "${raw}".`);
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
    throw new HypitError("invalid-request", "empty-range", "Selected range contains no frames.");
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
        throw new HypitError("invalid-request", "too-many-frames", "Sampling produces more than 2048 frames.");
      }
    }
  } else {
    const startSec = (startFrame * editRate.denominator) / editRate.numerator;
    for (let k = 0; ; k += 1) {
      const f = Math.round(((startSec + k * mode.step.seconds) * editRate.numerator) / editRate.denominator);
      if (f >= endFrameExclusive) break;
      if (f >= startFrame) frames.push(f);
      if (k > 100_000 || frames.length > 2048) {
        throw new HypitError("invalid-request", "too-many-frames", "Sampling produces more than 2048 frames.");
      }
    }
  }
  const unique = [...new Set(frames)].sort((a, b) => a - b);
  if (unique.length === 0) throw new HypitError("invalid-request", "empty-sample", "Selected sampling options produced no frames.");
  if (unique.length > 2048) {
    throw new HypitError("invalid-request", "too-many-frames", "Still-image sampling supports at most 2048 frames per call.");
  }
  return unique;
}

function inferExportFormat(
  destination: string,
  stems: boolean,
  fallback: PictureVideoFormat | PictureAudioFormat = "mp4",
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
  return fallback;
}

function formatDeliveryCompleteText(
  primaryDestination: string,
  revision: string,
  deliveryResult: Extract<NleStudioDeliveryActionObservation, { readonly state: "complete" }>["result"],
): string {
  const { execution, stems, outputs } = deliveryResult;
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
  return `Exported ${primaryDestination} from revision ${revision}.`
    + `\n${execution.renderer} · ${execution.encoder}${execution.codec ? ` (${execution.codec})` : ""}`
    + ("fallbackReason" in execution && execution.fallbackReason ? ` (${execution.fallbackReason})` : "")
    + stemLines
    + outputLines;
}

const ALL_EXPORT_FORMATS = [...PICTURE_VIDEO_FORMATS, ...PICTURE_AUDIO_FORMATS] as const;

export const nleActions: readonly ActionDefinition[] = [
  // 1. Inspect (overview | item | track | mix | at | svml)
  defineAction({
    id: "nle.inspect",
    mcpName: "nle_inspect",
    title: "Inspect Timeline, Item, Track, Mix, Playhead, or SVML",
    description:
      "Read canonical timeline.svml state without mutating it: composition overview (mode=overview), item details (mode=item), track/stack/space details (mode=track), audio mix graph (mode=mix), active items & screen bounds at a timestamp (mode=at), or raw serialized SVML XML (mode=svml).",
    domain: "nle",
    tier: "core",
    annotations: READ_LOCAL,
    cli: { group: "nle", action: "inspect" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      mode: s.enum(["overview", "item", "track", "mix", "at", "svml"], "Inspection view mode (inferred from item/track/at if omitted, else overview)."),
      composition: s.string({ minLength: 1, description: "Optional composition ID (defaults to root composition)." }),
      item: s.string({ minLength: 1, description: "Item ID (required when mode=item)." }),
      compact: s.boolean("Omit verbose nested curves/parameters when mode=item."),
      track: s.string({ minLength: 1, description: "Track, stack, space, signal, or rig ID (required when mode=track)." }),
      at: s.time("Timestamp to evaluate active layers and screen bounds (required when mode=at)."),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const composition = typeof input.composition === "string" ? input.composition : undefined;
      const inferredMode = input.mode as "overview" | "item" | "track" | "mix" | "at" | "svml" | undefined
        ?? (typeof input.item === "string" ? "item"
          : typeof input.track === "string" ? "track"
          : input.at !== undefined ? "at"
          : "overview");
      return await withNleSession(host, {
        ...(typeof input.project === "string" ? { project: input.project } : {}),
        readOnly: ctx.readOnly,
      }, ctx.signal, async ({ routes, observeDocument }) => {
        let body: NleStudioInspectRequest;
        let atDocRevision: string | undefined;
        const compOpt = composition === undefined ? {} : { composition };
        if (inferredMode === "item") {
          if (typeof input.item !== "string" || input.item.length === 0) {
            throw new HypitError("invalid-request", "missing-item", "nle.inspect mode=item requires item.");
          }
          body = { mode: "item", item: input.item, ...compOpt, ...(input.compact === true ? { compact: true } : {}) };
        } else if (inferredMode === "track") {
          if (typeof input.track !== "string" || input.track.length === 0) {
            throw new HypitError("invalid-request", "missing-track", "nle.inspect mode=track requires track.");
          }
          body = { mode: "track", track: input.track, ...compOpt };
        } else if (inferredMode === "mix") {
          body = { mode: "mix", ...compOpt };
        } else if (inferredMode === "svml") {
          body = { mode: "svml", ...compOpt };
        } else if (inferredMode === "at") {
          if (input.at === undefined) {
            throw new HypitError("invalid-request", "missing-at", "nle.inspect mode=at requires at.");
          }
          const doc = await observeDocument(composition);
          atDocRevision = doc.revision;
          body = { mode: "at", at: normalizeTimeValue(input.at, doc.editRate, "at", false), ...compOpt };
        } else {
          body = { mode: "overview", ...compOpt };
        }
        const inspected = await host.request<Readonly<Record<string, unknown>>>(routes + "inspect", {
          method: "POST",
          body,
          signal: ctx.signal,
        });
        if (atDocRevision !== undefined && inspected.revision !== atDocRevision) {
          throw new LocalHostError("The NLE document changed during inspection.", 409, "revision-conflict", undefined, "conflict", "nle");
        }
        return { value: inspected, text: formatInspectText(inspected) };
      });
    },
  }),

  // 2. Validate
  defineAction({
    id: "nle.validate",
    mcpName: "nle_validate",
    title: "Validate Timeline Compilation & Contracts",
    description:
      "Compile-check timeline.svml end-to-end: SVML syntax, component & operator definitions, parameter records, item animation tracks, Picture compilation, and Audio mix graph compilation.",
    domain: "nle",
    tier: "core",
    annotations: READ_LOCAL,
    cli: { group: "nle", action: "validate" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      composition: s.string({ minLength: 1, description: "Optional composition ID to validate (defaults to root composition)." }),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const composition = typeof input.composition === "string" ? input.composition : undefined;
      return await withNleSession(host, {
        ...(typeof input.project === "string" ? { project: input.project } : {}),
        readOnly: ctx.readOnly,
      }, ctx.signal, async ({ routes }) => {
        const result = await host.request<{
          readonly ok: boolean;
          readonly document: string;
          readonly revision: string;
          readonly composition: string;
          readonly canvas: { readonly width: number; readonly height: number };
          readonly editRate: EditRate;
          readonly tracks: number;
          readonly items: number;
          readonly transitions: number;
          readonly crossfades: number;
          readonly durationSeconds: number;
          readonly totalFrames: number;
          readonly diagnostics: readonly { readonly owner: string; readonly message: string; readonly path?: string }[];
          readonly warnings?: readonly {
            readonly owner: string;
            readonly code: string;
            readonly message: string;
            readonly compositionId?: string;
            readonly itemId?: string;
          }[];
        }>(routes + "validate", {
          method: "POST",
          body: composition === undefined ? {} : { composition },
          signal: ctx.signal,
        });
        const fps = Number((result.editRate.numerator / result.editRate.denominator).toFixed(3));
        const summary = `${result.ok ? "VALID" : "INVALID"} ${result.document} (${result.composition})`
          + ` · ${result.canvas.width}x${result.canvas.height} @ ${fps}fps`
          + ` · ${result.tracks} tracks · ${result.items} items · ${result.transitions} transitions · ${result.crossfades} crossfades`
          + ` · ${result.durationSeconds.toFixed(2)}s (${result.totalFrames} frames)`;
        const diagLines = result.diagnostics.map(d => `ERROR [${d.owner}]${d.path ? ` (${d.path})` : ""}: ${d.message}`);
        const warnLines = (result.warnings ?? []).map(w => `WARNING [${w.owner}:${w.code}]: ${w.message}`);
        return {
          value: result,
          text: [summary, ...diagLines, ...warnLines].join("\n"),
          failed: !result.ok,
        };
      });
    },
  }),

  // 3. History (undo | redo — isolated per caller historyKey)
  defineAction({
    id: "nle.history",
    mcpName: "nle_history",
    title: "Undo or Redo Timeline Edits",
    description:
      "Step backward (undo) or forward (redo) through this caller's isolated NLE edit history on timeline.svml.",
    domain: "nle",
    tier: "core",
    annotations: WRITE_LOCAL,
    cli: { group: "nle", action: "history", positional: "action" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      action: s.enum(["undo", "redo"], "History direction."),
      steps: s.integer({ minimum: 1, description: "Number of undo/redo steps (default 1)." }),
      ifRevision: s.string({ minLength: 1, description: "Optional optimistic concurrency revision token for undo/redo." }),
    }, { required: ["action"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const action = input.action as "undo" | "redo";
      return await withNleSession(
        host,
        { ...(typeof input.project === "string" ? { project: input.project } : {}), historyKey: ctx.historyKey },
        ctx.signal,
        async ({ routes }) => {
          const steps = typeof input.steps === "number" ? input.steps : 1;
          const response = await host.request<NleStudioUndoResponse>(routes + action, {
            method: "POST",
            body: {
              steps,
              ...(typeof input.ifRevision === "string" ? { expectedRevision: input.ifRevision } : {}),
            },
            signal: ctx.signal,
          });
          return {
            value: response,
            text: response.stepsApplied === 0
              ? `Nothing to ${action} on ${response.document} (rev ${response.revision}).`
              : `${action.toUpperCase()} ${response.stepsApplied} step(s) on ${response.document}: rev ${response.baseRevision} -> ${response.revision} (undo=${response.undo}, redo=${response.redo}).`,
          };
        },
      );
    },
  }),

  // 4. Compositions & Project Settings
  makeNleBatchAction({
    id: "nle.compositions",
    mcpName: "nle_compositions",
    title: "Edit NLE Project Settings & Compositions",
    description:
      "Atomically update project metadata/editRate/rootComposition or create, select, resize, change colorSpace, reorder, duplicate, compound, make-unique, or explode compositions. Use nle_remove to delete compositions.",
    cliAction: "compositions",
    kinds: [
      "project.update",
      "composition.select",
      "composition.create",
      "composition.update",
      "composition.move",
      "composition.compound",
      "composition.duplicate",
      "composition.make-unique",
      "composition.explode",
    ],
    operationsDescription: "Ordered project/composition operations to apply atomically.",
  }),

  // 5. Tracks, Stacks, 3D Spaces, Cameras & Rigs
  makeNleBatchAction({
    id: "nle.structure",
    mcpName: "nle_structure",
    title: "Edit Tracks, Stacks, 3D Spaces, Cameras & Rigs",
    description:
      "Atomically manage timeline structure: create/update picture/audio/signal/rig tracks, track z-order, isolated or non-isolated picture stacks, 3D projection spaces, camera shots, and Null transform rig segments. Use nle_remove to delete tracks or containers.",
    cliAction: "structure",
    kinds: [
      "track.create",
      "track.update",
      "timeline.track-reorder",
      "picture-container.create",
      "picture-container.update",
      "camera-shot.create",
      "camera-shot.update",
      "rig-item.create",
      "rig-item.update",
    ],
    operationsDescription: "Ordered track, container, camera-shot, and rig-item operations to apply atomically.",
  }),

  // 6. Placement & Materialization
  makeNleBatchAction({
    id: "nle.place",
    mcpName: "nle_place",
    title: "Place Media, Components, Adjustments, or Nested Compositions",
    description:
      "Atomically place media clips, freeze frames, installed/local components (with optional sourceSize/sourceDuration/sourceTime), adjustment layers, or nested compositions onto timeline tracks.",
    cliAction: "place",
    kinds: [
      "media.materialize",
      "media.drop",
      "media.place-on-new-tracks",
      "media.freeze",
      "component.materialize",
      "adjust.materialize",
      "composition.materialize",
    ],
    operationsDescription: "Ordered materialization/placement operations to apply atomically.",
  }),

  // 7. Editorial Timeline Cuts & Retiming
  makeNleBatchAction({
    id: "nle.edit_timeline",
    mcpName: "nle_edit_timeline",
    title: "Trim, Split, Move, Retime, or Copy Timeline Clips",
    description:
      "Atomically perform editorial cuts and retiming: trim, ripple-trim, slip, roll, slide, retime, rate-stretch, speed-curve, split, drop/move, close-gap, and attributes.paste. Use nle_replace to replace clip media and nle_remove to delete clips.",
    cliAction: "edit-timeline",
    kinds: [
      "timeline.trim",
      "timeline.ripple-trim",
      "timeline.slip",
      "timeline.roll",
      "timeline.slide",
      "timeline.retime",
      "timeline.rate-stretch",
      "timeline.speed-curve",
      "timeline.split",
      "timeline.drop",
      "timeline.close-gap",
      "attributes.paste",
    ],
    operationsDescription: "Ordered editorial timeline operations to apply atomically.",
  }),

  // 8. Item Patching (Stage-1 Frame, Stage-3 Transform, Source Timing, Params, Inputs, Mask)
  makeNleBatchAction({
    id: "nle.patch_items",
    mcpName: "nle_patch_items",
    title: "Patch Item Frame, Transform, Timing, Params, Inputs, or Mask",
    description:
      "Atomically patch one or more timeline items: Stage-1 frame/crop, Stage-3 2D/3D transform & parenting, motionBlur, opacity, blendMode, sourceTime/sourceWindow/sourceDuration/posterize/reconstruction, gain/pan/audioStream, parameters/parameterRefs, asset/pictureInputs bindings, and path/picture masks.",
    cliAction: "patch-items",
    kinds: ["item.patch"],
    operationsDescription: "One or more item.patch operations to merge atomically.",
  }),

  // 9. Processes, Transitions & Crossfades
  makeNleBatchAction({
    id: "nle.effects",
    mcpName: "nle_effects",
    title: "Edit Picture/Audio Processes, Transitions & Crossfades",
    description:
      "Atomically add, update, reorder, or retime picture/audio processes (on items, isolated stacks, audio tracks, or audio buses), picture cut transitions, and audio crossfades. Use nle_replace to replace an existing transition and nle_remove to delete effects, transitions, or crossfades.",
    cliAction: "effects",
    kinds: [
      "process.materialize",
      "process.update",
      "process.move",
      "process.timing",
      "transition.materialize",
      "transition.update",
      "crossfade.add",
      "crossfade.update",
    ],
    operationsDescription: "Ordered process, transition, and crossfade operations to apply atomically.",
  }),

  // 10. Animation & Shared <val> Channels
  makeNleBatchAction({
    id: "nle.animate",
    mcpName: "nle_animate",
    title: "Edit Keyframe Animations, Shared <val> Channels & 3D Projections",
    description:
      "Atomically create/update Composition-level <val> channels and attach keyframed, <val>-referenced, or 3D->2D projected animations on items, components, processes, masks, stacks, spaces, transitions, tracks, buses, or sends. Use nle_remove to delete <val> channels or animations.",
    cliAction: "animate",
    kinds: [
      "val.create",
      "val.update",
      "animate.set",
    ],
    operationsDescription: "Ordered <val> and animate.set operations to apply atomically.",
  }),

  // 11. Audio Mixing Buses, Shared Parameter Records & Groups
  makeNleBatchAction({
    id: "nle.mix_and_shared",
    mcpName: "nle_mix_and_shared",
    title: "Edit Audio Buses, Shared Parameter Records & Linked Groups",
    description:
      "Atomically create/update audio mixing buses (routing, sends, gain/pan), shared component/operator parameter records, and linked item edit groups. Use nle_remove to delete audio buses or parameter records.",
    cliAction: "mix-and-shared",
    kinds: [
      "audio-bus.create",
      "audio-bus.update",
      "parameter-record.create",
      "parameter-record.update",
      "group.link",
      "group.unlink",
    ],
    operationsDescription: "Ordered audio-bus, parameter-record, and group operations to apply atomically.",
  }),

  // 11b. Destructive NLE Replacements (overwrites existing media or transition bindings)
  makeNleBatchAction({
    id: "nle.replace",
    mcpName: "nle_replace",
    title: "Replace Timeline Clip Media or Cut Transition",
    description:
      "Atomically replace an existing timeline clip's source media (media.replace) or replace an existing cut transition (transition.replace) in timeline.svml. Overwrites existing media/transition bindings; confirm with the user before calling.",
    cliAction: "replace",
    tier: "destructive",
    annotations: DESTRUCTIVE_LOCAL,
    kinds: [
      "media.replace",
      "transition.replace",
    ],
    operationsDescription: "Ordered media.replace and transition.replace operations to apply atomically.",
  }),

  // 11c. Destructive NLE Removals (separated so MCP clients always confirm before deleting)
  makeNleBatchAction({
    id: "nle.remove",
    mcpName: "nle_remove",
    title: "Remove Timeline Entities (Compositions, Tracks, Clips, Effects, Mixing)",
    description:
      "Atomically remove entities from timeline.svml (compositions, tracks, picture containers, timeline items, processes, transitions, crossfades, <val> channels, animations, audio buses, or shared parameter records). Confirm with the user before calling.",
    cliAction: "remove",
    tier: "destructive",
    annotations: DESTRUCTIVE_LOCAL,
    kinds: [
      "composition.remove",
      "track.remove",
      "picture-container.remove",
      "timeline.remove",
      "timeline.ripple-remove",
      "process.remove",
      "transition.remove",
      "crossfade.remove",
      "val.remove",
      "animate.remove",
      "audio-bus.remove",
      "parameter-record.remove",
    ],
    operationsDescription: "Ordered removal operations to apply atomically.",
  }),

  // 12. Visual QC Stills & Contact Sheets (.hypit/review/ only)
  defineAction({
    id: "nle.preview_frames",
    mcpName: "nle_preview_frames",
    title: "Render Preview Stills or Contact Sheet for Visual QC",
    description:
      "Render still PNG/JPG frames or a labeled contact sheet strictly inside <project>/.hypit/review/ for visual quality review. In MCP mode, attaches rendered images directly (up to 4 images, <= 1.5 MiB each) when includeImage is not false.",
    domain: "nle",
    tier: "core",
    annotations: WRITE_LOCAL_IDEMPOTENT,
    cli: { group: "nle", action: "preview-frames" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      composition: s.string({ minLength: 1, description: "Optional composition ID (defaults to root composition)." }),
      to: s.string({ minLength: 1, description: "Optional output path strictly inside .hypit/review/ (defaults to .hypit/review/sheet.jpg or .hypit/review/frame.png)." }),
      at: s.anyOf([
        s.array(s.time(), { minItems: 1 }),
        s.time(),
      ], 'Specific frame timestamp(s) to render: single time (1.5, "f:45"), comma-separated string ("0,1.5,f:90"), or array of times.'),
      inTime: s.time("Start of range when using count, every, or grid."),
      outTime: s.time("End of range when using count, every, or grid."),
      count: s.integer({ minimum: 1, maximum: 2048, description: "Sample N evenly spaced frames across the range." }),
      every: s.anyOf([s.number({ exclusiveMinimum: 0 }), s.string({ minLength: 1 })], 'Sample interval in seconds (0.5) or frames ("f:15").'),
      grid: s.string({ pattern: "^\\d+x\\d+$", description: 'Contact sheet grid "<cols>x<rows>" (e.g. "3x2"). Defaults to "3x2" when no sampling options are passed.' }),
      cell: s.string({ minLength: 1, description: 'Contact sheet cell size "<width>" (e.g. "480") or "<width>x<height>".' }),
      noLabel: s.boolean("Omit timestamp/frame labels on contact sheet cells."),
      format: s.enum(["png", "jpg"], "Still format (default jpg for contact sheets, png for single stills)."),
      alpha: s.enum(["opaque", "straight"], "Alpha mode (straight requires png)."),
      quality: s.enum(["draft", "standard", "high"], "Render quality (default draft for fast visual QC)."),
      width: s.integer({ minimum: 2, description: "Output width for non-grid stills." }),
      height: s.integer({ minimum: 2, description: "Output height for non-grid stills." }),
      background: s.string({ minLength: 1, description: 'Background color hex (e.g. "#000000").' }),
      includeImage: s.boolean("Return rendered image bytes inline for multimodal inspection (default true in MCP, false in CLI)."),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const composition = typeof input.composition === "string" ? input.composition : undefined;
      return await withNleSession(host, typeof input.project === "string" ? { project: input.project } : {}, ctx.signal, async ({ root, routes, observeDocument }) => {
        const document = await observeDocument(composition);
        const editRate = document.editRate;
        const totalFrames = document.totalFrames;
        if (totalFrames <= 0) {
          throw new HypitError("invalid-request", "empty-composition", "Composition has no frames to preview.");
        }

        const hasExplicitSampling = input.at !== undefined || input.count !== undefined || input.every !== undefined || input.grid !== undefined;
        const effectiveGridRaw = typeof input.grid === "string"
          ? input.grid
          : (!hasExplicitSampling && totalFrames >= 2 ? "3x2" : undefined);
        const grid = effectiveGridRaw === undefined ? undefined : parseGridSpec(effectiveGridRaw);

        if (input.at !== undefined && (input.inTime !== undefined || input.outTime !== undefined || input.count !== undefined || input.every !== undefined)) {
          throw new HypitError("invalid-request", "conflicting-options", "Cannot combine at with inTime, outTime, count, or every.");
        }
        if (input.count !== undefined && input.every !== undefined) {
          throw new HypitError("invalid-request", "conflicting-options", "Cannot combine count with every.");
        }
        if ((input.cell !== undefined || input.noLabel === true) && grid === undefined) {
          throw new HypitError("invalid-request", "invalid-options", "cell and noLabel require grid.");
        }
        if (grid !== undefined && (input.width !== undefined || input.height !== undefined)) {
          throw new HypitError("invalid-request", "invalid-options", "Use cell instead of width/height with grid.");
        }

        const alpha = input.alpha as "opaque" | "straight" | undefined;
        const format = (input.format as "png" | "jpg" | undefined)
          ?? (alpha === "straight" ? "png" : grid !== undefined ? "jpg" : "png");
        if (alpha === "straight" && format !== "png") {
          throw new HypitError("invalid-request", "invalid-alpha", 'alpha="straight" requires format="png".');
        }

        const defaultPath = grid !== undefined
          ? `.hypit/review/sheet.${format}`
          : `.hypit/review/frame.${format}`;
        const destination = resolveProjectRelativePath(root, typeof input.to === "string" ? input.to : defaultPath);
        if (!destination.startsWith(".hypit/review/")) {
          throw new HypitError(
            "invalid-request",
            "invalid-review-path",
            'nle.preview_frames only writes inside ".hypit/review/". Use nle.export for final deliverables.',
          );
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
          const cellExtent = typeof input.cell === "string"
            ? parseCellSpec(input.cell, baseCanvas)
            : defaultContactSheetCell(baseCanvas);
          width = cellExtent.width;
          height = cellExtent.height;
          sheetSpec = {
            columns: grid.columns,
            rows: grid.rows,
            cellWidth: cellExtent.width,
            cellHeight: cellExtent.height,
            ...(input.noLabel === true ? { labels: false } : {}),
          };
        } else {
          const w = typeof input.width === "number" ? input.width : undefined;
          const h = typeof input.height === "number" ? input.height : undefined;
          width = w ?? (h === undefined ? baseCanvas.width : evenDimension((h * baseCanvas.width) / baseCanvas.height, 2));
          height = h ?? (w === undefined ? baseCanvas.height : evenDimension((w * baseCanvas.height) / baseCanvas.width, 2));
        }

        let frames: number[];
        if (input.at !== undefined) {
          const rawTokens: readonly (string | number)[] = Array.isArray(input.at)
            ? (input.at as readonly (string | number)[])
            : typeof input.at === "number"
              ? [input.at]
              : String(input.at).split(",").map(v => v.trim()).filter(Boolean);
          if (rawTokens.length === 0) {
            throw new HypitError("invalid-request", "empty-at", "at must contain at least one timestamp.");
          }
          frames = [...new Set(rawTokens.map(t => parseTimeTokenToFrame(t, editRate, "at")))].sort((a, b) => a - b);
          const oob = frames.find(f => f >= totalFrames);
          if (oob !== undefined) {
            throw new HypitError("invalid-request", "frame-out-of-range", `Requested frame ${oob} exceeds composition range 0..${totalFrames - 1}.`);
          }
        } else {
          const startFrame = input.inTime === undefined ? 0 : parseTimeTokenToFrame(input.inTime as string | number, editRate, "inTime");
          const endFrame = input.outTime === undefined ? totalFrames : parseTimeTokenToFrame(input.outTime as string | number, editRate, "outTime");
          if (startFrame >= totalFrames) {
            throw new HypitError("invalid-request", "invalid-range", `inTime (frame ${startFrame}) must be < totalFrames (${totalFrames}).`);
          }
          if (endFrame > totalFrames) {
            throw new HypitError("invalid-request", "invalid-range", `outTime (frame ${endFrame}) exceeds totalFrames (${totalFrames}).`);
          }
          if (endFrame <= startFrame) {
            throw new HypitError("invalid-request", "invalid-range", "outTime must be greater than inTime.");
          }
          if (typeof input.count === "number") {
            frames = sampleRangeFrames(startFrame, endFrame, editRate, { kind: "count", count: input.count });
          } else if (input.every !== undefined) {
            frames = sampleRangeFrames(startFrame, endFrame, editRate, { kind: "every", step: parseEverySpec(input.every as string | number) });
          } else if (grid !== undefined) {
            const targetCount = Math.min(totalFrames, grid.columns * grid.rows);
            frames = sampleRangeFrames(startFrame, endFrame, editRate, { kind: "count", count: Math.max(1, targetCount) });
          } else {
            frames = sampleRangeFrames(startFrame, endFrame, editRate, { kind: "count", count: 1 });
          }
        }

        const profile: PictureDeliveryProfile = {
          picture: {
            width,
            height,
            frameRate: editRate,
            background: typeof input.background === "string" ? input.background : DEFAULT_PICTURE_OUTPUT_BACKGROUND,
            quality: (input.quality as "draft" | "standard" | "high" | undefined) ?? "draft",
            format,
            ...(alpha === undefined ? {} : { alpha }),
            frames,
            ...(sheetSpec === undefined ? {} : { sheet: sheetSpec }),
          },
        };

        const request: NleStudioActionRequest = {
          kind: "delivery",
          destination,
          profile,
          expectedRevision: document.revision,
          composition: document.composition,
          overwrite: true,
        };
        let delivery = await host.request<NleStudioDeliveryActionObservation>(routes + "actions", {
          method: "POST",
          body: request,
          signal: ctx.signal,
        });
        const actionPath = routes + `actions/${encodeURIComponent(delivery.handle)}`;
        try {
          while (delivery.state === "queued" || delivery.state === "running") {
            await delay(200, undefined, { signal: ctx.signal });
            delivery = await host.request<NleStudioDeliveryActionObservation>(actionPath, { signal: ctx.signal });
          }
        } catch (error) {
          if (ctx.signal.aborted) {
            await host.request(actionPath, { method: "DELETE" }).catch(() => undefined);
          }
          throw error;
        }
        if (delivery.state === "failed") throw new HypitError("internal", "preview-failed", delivery.diagnostic);
        if (delivery.state !== "complete") throw new HypitError("rejected", "preview-cancelled", "Preview frame render was cancelled.");

        const { execution, mediaType, outputs } = delivery.result;
        const primaryDestination = outputs?.length === 1 ? outputs[0]!.path : destination;

        const includeImage = input.includeImage ?? (ctx.mode === "mcp");
        const images: ActionImage[] = [];
        if (includeImage) {
          const paths = outputs && outputs.length > 0 ? outputs.map(o => o.path) : [primaryDestination];
          for (const rel of paths.slice(0, MAX_INLINE_IMAGES)) {
            const abs = resolve(root, rel);
            const info = await stat(abs).catch(() => undefined);
            if (info !== undefined && info.isFile() && info.size <= MAX_INLINE_IMAGE_BYTES) {
              const bytes = await readFile(abs);
              const mimeType = inferAudiovisualMediaType(rel) ?? "image/jpeg";
              images.push({ path: rel, mimeType, data: bytes.toString("base64") });
            }
          }
        }

        return {
          value: {
            destination: primaryDestination,
            revision: document.revision,
            execution,
            mediaType,
            ...(outputs === undefined ? {} : { outputs }),
            ...(images.length > 0 ? { attachedImages: images.map(img => img.path) } : {}),
          },
          text: formatDeliveryCompleteText(primaryDestination, document.revision, delivery.result),
          ...(images.length > 0 ? { images } : {}),
        };
      });
    },
  }),

  // 13. Full Delivery Export (video, animated, audio, stems, sync or async tracked in ApplicationHost.jobs)
  defineAction({
    id: "nle.export",
    mcpName: "nle_export",
    title: "Export Video, Animated Loop, Audio Mix, or Bus Stems",
    description:
      "Render and deliver timeline.svml to a new project-relative path (never overwrites existing files). Supports MP4/HEVC/ProRes/WebM/GIF/WebP/PNG/JPG, pure audio (WAV/MP3/AAC/FLAC), and per-bus stems. Set wait=false to submit asynchronously and track/cancel via jobs_list and jobs_cancel.",
    domain: "nle",
    tier: "core",
    annotations: WRITE_LOCAL,
    cli: { group: "nle", action: "export", positional: "to" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      to: s.id("Project-relative destination file or directory path (e.g. exports/final.mp4 or exports/stems)."),
      composition: s.string({ minLength: 1, description: "Optional composition ID (defaults to root composition)." }),
      format: s.enum(ALL_EXPORT_FORMATS, "Output format (inferred from destination extension when omitted)."),
      inTime: s.time("Optional range start time (seconds, rational, or f:<frame>)."),
      outTime: s.time("Optional range end time (seconds, rational, or f:<frame>)."),
      alpha: s.enum(["opaque", "straight"], "Alpha channel handling."),
      quality: s.enum(["draft", "standard", "high"], "Video encoding quality preset (default standard)."),
      loop: s.integer({ minimum: 0, description: "Loop count for animated gif/webp (0 = infinite)." }),
      width: s.integer({ minimum: 2, description: "Output picture width in pixels (aspect-ratio scaled if height omitted)." }),
      height: s.integer({ minimum: 2, description: "Output picture height in pixels (aspect-ratio scaled if width omitted)." }),
      background: s.string({ minLength: 1, description: 'Canvas background hex color (e.g. "#000000").' }),
      stems: s.boolean("Export separate per-bus audio stem files into destination directory."),
      buses: s.array(s.id(), { minItems: 1, description: "Specific audio bus IDs to export when stems=true." }),
      sampleRate: s.integer({ minimum: 8000, maximum: 192000, description: "Audio sample rate in Hz (default 48000)." }),
      channels: s.integer({ minimum: 1, maximum: 2, description: "Audio channel count: 1 (mono) or 2 (stereo, default)." }),
      bitrate: s.integer({ minimum: 32, maximum: 512, description: "Lossy audio bitrate in kbps (mp3/aac)." }),
      wait: s.boolean("Wait for render completion (default true). Set false to return immediately with an ApplicationHost jobId."),
    }, { required: ["to"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const composition = typeof input.composition === "string" ? input.composition : undefined;
      return await withNleSession(host, typeof input.project === "string" ? { project: input.project } : {}, ctx.signal, async ({ root, routes, observeDocument }) => {
        const document = await observeDocument(composition);
        const editRate = document.editRate;
        const destination = resolveProjectRelativePath(root, String(input.to));

        let range: { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue } | undefined;
        if (input.inTime !== undefined || input.outTime !== undefined) {
          const start = input.inTime === undefined
            ? { ticks: "0", timeBase: { numerator: 1, denominator: 1 } }
            : normalizeTimeValue(input.inTime, editRate, "inTime", false);
          const end = input.outTime === undefined
            ? { ticks: String(document.totalFrames), timeBase: { numerator: editRate.denominator, denominator: editRate.numerator } }
            : normalizeTimeValue(input.outTime, editRate, "outTime", false);
          range = { start, end };
        }

        const stems = input.stems === true;
        const requestedFormat = (input.format as PictureVideoFormat | PictureAudioFormat | undefined)
          ?? inferExportFormat(destination, stems, "mp4");
        const sampleRate = typeof input.sampleRate === "number" ? input.sampleRate : 48_000;
        const channels = (typeof input.channels === "number" ? input.channels : 2) as 1 | 2;
        const bitrateKbps = typeof input.bitrate === "number" ? input.bitrate : undefined;

        let profile: PictureDeliveryProfile;
        if (stems || (PICTURE_AUDIO_FORMATS as readonly string[]).includes(requestedFormat)) {
          if (!(PICTURE_AUDIO_FORMATS as readonly string[]).includes(requestedFormat)) {
            throw new HypitError(
              "invalid-request",
              "invalid-format",
              `stems=true requires an audio format (${PICTURE_AUDIO_FORMATS.join(", ")}).`,
            );
          }
          const audioFormat = requestedFormat as PictureAudioFormat;
          const buses = Array.isArray(input.buses) ? (input.buses as string[]) : undefined;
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
          const videoFormat = requestedFormat as PictureVideoFormat;
          const spec = videoDeliveryFormatSpec(videoFormat);
          const alpha = (input.alpha as "opaque" | "straight" | undefined) ?? (spec.supportsAlpha ? undefined : "opaque");
          const quality = (input.quality as "draft" | "standard" | "high" | undefined) ?? "standard";
          const loop = typeof input.loop === "number" ? input.loop : undefined;
          const baseCanvas = document.canvas;
          const w = typeof input.width === "number" ? input.width : undefined;
          const h = typeof input.height === "number" ? input.height : undefined;
          const width = w ?? (h === undefined ? baseCanvas.width : evenDimension((h * baseCanvas.width) / baseCanvas.height, 2));
          const height = h ?? (w === undefined ? baseCanvas.height : evenDimension((w * baseCanvas.height) / baseCanvas.width, 2));
          profile = {
            picture: {
              width,
              height,
              frameRate: editRate,
              background: typeof input.background === "string" ? input.background : DEFAULT_PICTURE_OUTPUT_BACKGROUND,
              quality,
              ...(alpha === undefined ? {} : { alpha }),
              ...(videoFormat === "mp4" ? {} : { format: videoFormat }),
              ...(loop === undefined ? {} : { loop }),
            },
            ...(spec.supportsAudio ? { audio: { channels, sampleRate } } : {}),
          };
        }

        const request: NleStudioActionRequest = {
          kind: "delivery",
          destination,
          profile,
          expectedRevision: document.revision,
          composition: document.composition,
          ...(range === undefined ? {} : { range }),
        };

        let delivery = await host.request<NleStudioDeliveryActionObservation>(routes + "actions", {
          method: "POST",
          body: request,
          signal: ctx.signal,
        });

        if (input.wait === false) {
          const jobId = `export:${delivery.handle}`;
          return {
            value: {
              jobId,
              handle: delivery.handle,
              state: delivery.state,
              destination,
              revision: document.revision,
            },
            text: `Started background export ${jobId} -> ${destination} (state=${delivery.state}, rev=${document.revision}). Track with jobs_list or cancel with jobs_cancel.`,
          };
        }

        let previous: string | undefined;
        const actionPath = routes + `actions/${encodeURIComponent(delivery.handle)}`;
        try {
          while (delivery.state === "queued" || delivery.state === "running") {
            const progress = delivery.state === "running" ? delivery.progress : undefined;
            const line = progress?.phase === "visual"
              ? `Rendering picture ${progress.completedFrames}/${progress.totalFrames} frames`
              : progress?.phase === "audio"
                ? progress.totalStems !== undefined
                  ? `Rendering audio stems ${progress.completedStems ?? 0}/${progress.totalStems}`
                  : "Processing audio"
                : progress?.phase === "mux" ? "Muxing delivery" : "Preparing export";
            if (ctx.progress && line !== previous) process.stderr.write(`${line}\n`);
            previous = line;
            await delay(300, undefined, { signal: ctx.signal });
            delivery = await host.request<NleStudioDeliveryActionObservation>(actionPath, { signal: ctx.signal });
          }
        } catch (error) {
          if (ctx.signal.aborted) {
            await host.request(actionPath, { method: "DELETE" }).catch(() => undefined);
          }
          throw error;
        }
        if (delivery.state === "failed") throw new HypitError("internal", "export-failed", delivery.diagnostic);
        if (delivery.state !== "complete") throw new HypitError("rejected", "export-cancelled", "NLE export was cancelled.");

        const { execution, mediaType, stems: stemOutputs, outputs } = delivery.result;
        const primaryDestination = outputs?.length === 1 ? outputs[0]!.path : destination;
        return {
          value: {
            destination: primaryDestination,
            revision: document.revision,
            execution,
            mediaType,
            ...(stemOutputs === undefined ? {} : { stems: stemOutputs }),
            ...(outputs === undefined ? {} : { outputs }),
          },
          text: formatDeliveryCompleteText(primaryDestination, document.revision, delivery.result),
        };
      });
    },
  }),
];
