import { realpath, lstat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ApplicationProjection } from "@hypit/application";
import { definedKind, operationInput } from "@hypit/nle/session/operations";
import type {
  NleDocumentObservation,
  NleStudioApplyResponse,
  NleStudioBatchStep,
} from "@hypit/nle/session/protocol";
import { HypitError, projectTimelineFile } from "@hypit/project";
import { resolveNodeProjectBoundary } from "@hypit/project/node";
import type { LocalHostClient } from "../cli/client.js";

type OpSchema = Readonly<Record<string, unknown>>;

export type ExactTemporalValue = {
  readonly ticks: string;
  readonly timeBase: { readonly numerator: number; readonly denominator: number };
};

export type EditRate = { readonly numerator: number; readonly denominator: number };

export async function resolveProjectRoot(projectOption?: string): Promise<string> {
  return projectOption === undefined
    ? await resolveNodeProjectBoundary(process.cwd())
    : await resolveNodeProjectBoundary(await realpath(resolve(projectOption)));
}

/** Resolve the same argument for inspection, editing and removal. An explicit path disambiguates a bookmark. */
export async function projectTarget(
  host: LocalHostClient, target: string | undefined, signal: AbortSignal, requireRoot = false,
): Promise<{ root: string; id?: string }> {
  const candidate = resolve(target || ".");
  const exists = await lstat(candidate).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  const app = requireRoot || (target && !isAbsolute(target) && !target.includes("/") && !target.includes("\\"))
    ? await host.request<ApplicationProjection>("/api/application", { signal }) : undefined;
  const bookmark = app?.projects.find(item => item.id === target);
  if (exists && bookmark && await realpath(candidate) !== bookmark.root) {
    throw new HypitError("conflict", "project-ambiguous", `Choose an explicit path: ${candidate} or ${bookmark.root}.`);
  }
  if (bookmark) return { root: bookmark.root, id: bookmark.id };
  if (!exists) throw new HypitError("not-found", "project-not-found", `Project ${candidate} was not found.`);
  const root = await resolveProjectRoot(candidate);
  if (!requireRoot) return { root };
  if (await realpath(candidate) !== root) {
    throw new HypitError("invalid-request", "project-root-required", `Specify the project root explicitly: ${root}.`);
  }
  const matched = app?.projects.find(item => item.root === root);
  if (!matched) throw new HypitError("not-found", "project-not-found", `No registered project at ${root}.`);
  return { root, id: matched.id };
}

/**
 * Side-effect-free project lease helper: opens any valid on-disk Project Boundary
 * (or bookmarked project ID) via an ephemeral lease without writing `projects.json`,
 * and releases the lease on exit.
 */
export async function withProjectLease<Result>(
  host: LocalHostClient,
  projectOption: string | undefined,
  signal: AbortSignal,
  run: (project: { readonly id: string; readonly handle: string; readonly root: string }) => Promise<Result>,
): Promise<Result> {
  const { root, id } = await projectTarget(host, projectOption, signal);
  const leased = id === undefined ? await host.openProject(root, signal) : await host.openProjectById(id, signal);
  try {
    return await run({ id: leased.project, handle: leased.handle, root });
  } finally {
    await host.closeProject(leased.handle).catch(() => undefined);
  }
}

export function resolveProjectRelativePath(root: string, rawPath: string): string {
  const child = relative(root, resolve(root, rawPath));
  if (child === "" || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) {
    throw new HypitError("invalid-request", "invalid-project-path", "Choose a file path inside the selected Project Boundary.");
  }
  return child.split(sep).join("/");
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

export function normalizeTimeValue(
  raw: unknown,
  editRate: EditRate,
  label: string,
  allowNegative = false,
): ExactTemporalValue {
  if (isExactTemporalObject(raw)) return raw;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || (!allowNegative && raw < 0)) {
      throw new HypitError("invalid-request", "invalid-time", `Invalid time value for ${label}: ${raw}.`);
    }
    const micros = Math.round(raw * 1_000_000);
    return { ticks: String(micros), timeBase: { numerator: 1, denominator: 1_000_000 } };
  }
  if (typeof raw === "string") {
    const token = raw.trim();
    if (/^f:/iu.test(token)) {
      const frame = Number(token.slice(2));
      if (!Number.isSafeInteger(frame) || (!allowNegative && frame < 0)) {
        throw new HypitError("invalid-request", "invalid-time", `Invalid frame specification for ${label}: ${token}.`);
      }
      return { ticks: String(frame), timeBase: { numerator: editRate.denominator, denominator: editRate.numerator } };
    }
    const rationalMatch = /^(-?\d+)\/([1-9]\d*)$/u.exec(token);
    if (rationalMatch !== null) {
      const num = Number(rationalMatch[1]);
      const den = Number(rationalMatch[2]);
      if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || (!allowNegative && num < 0)) {
        throw new HypitError("invalid-request", "invalid-time", `Invalid rational time specification for ${label}: ${token}.`);
      }
      return { ticks: String(num), timeBase: { numerator: 1, denominator: den } };
    }
    const seconds = Number(token);
    if (!Number.isFinite(seconds) || (!allowNegative && seconds < 0)) {
      throw new HypitError("invalid-request", "invalid-time", `Invalid time specification for ${label}: ${token}. Use seconds (1.5), rational ("1/2"), or frame ("f:36").`);
    }
    const micros = Math.round(seconds * 1_000_000);
    return { ticks: String(micros), timeBase: { numerator: 1, denominator: 1_000_000 } };
  }
  throw new HypitError("invalid-request", "invalid-time", `Invalid time value for ${label}. Expected seconds, "f:<frame>", or "num/den".`);
}

export function normalizeRateValue(raw: unknown, label: string, mode: "positive" | "nonzero" | "signed"): EditRate {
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
  throw new HypitError("invalid-request", "invalid-rate", `Invalid rate for ${label}. Expected ${mode} number (24) or "num/den" ("24000/1001").`);
}

const nleStudioProduct = "hypit.nle-studio";

type NlePathPoint = {
  readonly p: readonly [number, number];
  readonly in?: readonly [number, number];
  readonly out?: readonly [number, number];
};

function parseFinitePair(raw: string, label: string): readonly [number, number] {
  const parts = raw.split(",");
  if (parts.length !== 2) throw new Error(`${label} must be formatted as x,y.`);
  const x = Number(parts[0]!.trim());
  const y = Number(parts[1]!.trim());
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`${label} must contain finite numbers.`);
  return [x === 0 ? 0 : x, y === 0 ? 0 : y];
}

/** Parse canonical SVML path syntax (`x,y[(ix,iy|ox,oy)];...;Z`) without pulling in the full NLE engine barrel. */
function parseNlePathString(raw: string, label = "path"): { readonly closed: boolean; readonly points: readonly NlePathPoint[] } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw new Error(`${label} must be a non-empty path string.`);
  const tokens = trimmed.split(";").map(part => part.trim()).filter(part => part.length > 0);
  if (tokens.length === 0) throw new Error(`${label} must contain vertices.`);
  let closed = false;
  if (tokens[tokens.length - 1] === "Z" || tokens[tokens.length - 1] === "z") {
    closed = true;
    tokens.pop();
  }
  if (tokens.length < 2) throw new Error(`${label} must contain at least 2 vertices.`);
  const points: NlePathPoint[] = tokens.map((token, index) => {
    const openIdx = token.indexOf("(");
    if (openIdx < 0) return { p: parseFinitePair(token, `${label}[${index}]`) };
    if (!token.endsWith(")")) throw new Error(`${label}[${index}] handle group is not closed with ')'.`);
    const p = parseFinitePair(token.slice(0, openIdx), `${label}[${index}].p`);
    const handlesRaw = token.slice(openIdx + 1, -1).split("|");
    if (handlesRaw.length !== 2) throw new Error(`${label}[${index}] handles must be formatted as (ix,iy|ox,oy).`);
    const inH = parseFinitePair(handlesRaw[0]!, `${label}[${index}].in`);
    const outH = parseFinitePair(handlesRaw[1]!, `${label}[${index}].out`);
    return {
      p,
      ...(inH[0] === 0 && inH[1] === 0 ? {} : { in: inH }),
      ...(outH[0] === 0 && outH[1] === 0 ? {} : { out: outH }),
    };
  });
  return { closed, points };
}

export function normalizeNleBatchStep(raw: unknown, editRate: EditRate, index: number): NleStudioBatchStep {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HypitError("invalid-request", "invalid-step", `NLE operation step ${index} must be an object.`);
  }
  const step = raw as Record<string, unknown>;
  const kind = step.kind;
  if (!definedKind(kind)) return step as NleStudioBatchStep;

  function visit(schema: OpSchema, value: unknown, pointer: string, pathTrack = false, property?: string): unknown {
    if (value == null) return value;
    const time = schema["x-nle-time"];
    const rate = schema["x-nle-rate"] as "positive" | "nonzero" | "signed" | undefined;
    const label = `step[${index}]${pointer}`;
    if (time || rate) {
      if (typeof value === "object") return value;
      if (typeof value === "string" && !/^(?:[fF]:-?\d+|-?\d+\/[1-9]\d*|-?\d+(?:\.\d+)?)$/u.test(value.trim())) {
        throw new HypitError("invalid-request", "invalid-time", `Invalid ${time ? "time" : "rate"} for ${label}.`);
      }
      return rate
        ? normalizeRateValue(value, label, rate)
        : normalizeTimeValue(value, editRate, label, time === "signed");
    }
    if (schema["x-nle-path"] && typeof value === "string") return parseNlePathString(value, label);

    if (Array.isArray(schema.anyOf) && !schema.properties) {
      if (typeof value === "string" && !pathTrack) return value;
      return schema.anyOf.reduce((current, branch) => visit(branch as OpSchema, current, pointer, pathTrack, property), value);
    }
    if (Array.isArray(value)) {
      if (!schema.items || Array.isArray(schema.items)) return value;
      return value.map((entry, i) => visit(schema.items as OpSchema, entry, pointer + "/" + i, pathTrack));
    }
    if (typeof value !== "object") return value;
    const fields = schema.properties as Record<string, OpSchema> | undefined;
    const pattern = schema.patternProperties ? Object.values(schema.patternProperties)[0] as OpSchema | undefined : undefined;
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

export async function withNleSession<Result>(
  host: LocalHostClient,
  options: { readonly project?: string; readonly historyKey?: string; readonly readOnly?: boolean },
  signal: AbortSignal,
  run: (ctx: {
    readonly root: string;
    readonly routes: string;
    readonly observeDocument: (composition?: string) => Promise<NleDocumentObservation>;
  }) => Promise<Result>,
): Promise<Result> {
  return await withProjectLease(host, options.project, signal, async ({ handle, root }) => {
    let session: { readonly handle: string; readonly project: string; readonly url: string } | undefined;
    try {
      session = await host.request("/api/application/sessions", {
        method: "POST",
        body: {
          project: handle,
          product: nleStudioProduct,
          input: {
            document: projectTimelineFile,
            headless: true,
            ...(options.historyKey === undefined ? {} : { historyKey: options.historyKey }),
          },
          browser: false,
        },
        signal,
      });
      const routes = new URL("api/", session!.url).pathname;
      const observeDocument = (composition?: string) => host.request<NleDocumentObservation>(routes + "inspect", {
        method: "POST",
        signal,
        body: { mode: "document", ...(composition === undefined ? {} : { composition }) },
      });
      return await run({ root, routes, observeDocument });
    } finally {
      if (session !== undefined) {
        await host.request(`/api/application/sessions/${encodeURIComponent(session.handle)}`, { method: "DELETE" });
      }
    }
  });
}

export async function applyNleOperations(
  host: LocalHostClient,
  options: {
    readonly project?: string;
    readonly historyKey: string;
    readonly composition?: string;
    readonly ifRevision?: string;
    readonly dryRun?: boolean;
    readonly allowedKinds: ReadonlySet<string>;
    readonly operations: readonly Record<string, unknown>[];
  },
  signal: AbortSignal,
): Promise<{ readonly value: NleStudioApplyResponse; readonly text: string }> {
  if (options.operations.length === 0) {
    throw new HypitError("invalid-request", "empty-operations", "Provide at least one operation.");
  }
  for (const [idx, step] of options.operations.entries()) {
    const kind = step.kind;
    if (typeof kind !== "string" || !options.allowedKinds.has(kind)) {
      throw new HypitError(
        "invalid-request",
        "operation-not-allowed",
        `Step ${idx}: operation kind "${String(kind)}" is not allowed for this tool.`,
      );
    }
  }
  return await withNleSession(
    host,
    { ...(options.project === undefined ? {} : { project: options.project }), historyKey: options.historyKey },
    signal,
    async ({ routes, observeDocument }) => {
      const document = await observeDocument(options.composition);
      let editRate = document.editRate;
      const normalized: NleStudioBatchStep[] = [];
      for (const [index, raw] of options.operations.entries()) {
        const step = normalizeNleBatchStep(raw, editRate, index);
        normalized.push(step);
        if (step.kind === "project.update" && step.editRate !== undefined) {
          editRate = step.editRate;
        }
      }
      const response = await host.request<NleStudioApplyResponse>(routes + "apply", {
        method: "POST",
        body: {
          ...(options.composition === undefined ? {} : { composition: options.composition }),
          expectedRevision: options.ifRevision ?? document.revision,
          ...(options.dryRun === true ? { dryRun: true } : {}),
          operations: normalized,
        },
        signal,
      });
      const stepLines = response.steps.map(step => {
        const details = step.result === undefined ? "" : "  " + Object.entries(step.result).map(([k, v]) => `${k}=${v}`).join(" ");
        return `  #${step.index} ${step.kind} (${step.commands} cmd)${details}`;
      });
      const prefix = response.dryRun ? "DRY-RUN" : "APPLIED";
      const text = [
        `${prefix} ${response.document} [${response.composition}]  rev ${response.baseRevision} -> ${response.revision}`
          + ` · ${response.commandCount} cmd(s) · ${response.summary.tracks} tracks · ${response.summary.items} items · ${response.summary.durationSeconds.toFixed(2)}s`,
        ...stepLines,
      ].join("\n");
      return { value: response, text };
    },
  );
}
