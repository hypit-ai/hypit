import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { LocalHostClient } from "./client.js";
import { CliUsageError, type CliResult } from "./io.js";
import { resolveNodeProjectBoundary as projectRoot } from "@hypit/project/node";

type AssetOptions = {
  readonly project?: string;
  readonly projectId?: string;
  readonly kind?: string;
  readonly to?: string;
  readonly folder?: string;
  readonly wait?: boolean;
  readonly keep?: boolean;
  readonly output?: string;
  readonly resource?: string;
  readonly environment?: string;
  readonly preset?: string;
  readonly primaries?: string;
  readonly transfer?: string;
  readonly matrix?: string;
  readonly range?: string;
  readonly alpha?: string;
  readonly rotation?: string;
  readonly sar?: string;
  readonly audioStream?: string;
};

type ExactTemporal = {
  readonly ticks: string;
  readonly timeBase: { readonly numerator: number; readonly denominator: number };
};

type AssetCatalogEntry = {
  readonly state: "available" | "missing" | "invalid";
  readonly reference: { readonly path: string };
  readonly kind?: string;
  readonly mediaType?: string;
  readonly displayName?: string;
  readonly duration?: ExactTemporal;
  readonly picture?: {
    readonly kind: string;
    readonly codedWidth: number;
    readonly codedHeight: number;
    readonly rotationDegrees: number;
    readonly averageFrameRate?: { readonly numerator: number; readonly denominator: number };
    readonly picture?: {
      readonly colorPrimaries: string;
      readonly colorTransfer: string;
      readonly colorMatrix: string;
      readonly colorRange: string;
      readonly bitDepth: number;
      readonly alphaMode: string;
    };
  };
  readonly audio?: boolean;
  readonly audioStreams?: readonly {
    readonly streamIndex: number;
    readonly channels?: number;
    readonly sampleRate?: number;
    readonly language?: string;
    readonly title?: string;
    readonly selected?: boolean;
  }[];
  readonly size?: number;
  readonly diagnostic?: string;
};

function formatDuration(value: ExactTemporal | undefined): string {
  if (!value) return "";
  const seconds = (Number(value.ticks) * value.timeBase.numerator) / value.timeBase.denominator;
  if (!Number.isFinite(seconds)) return "";
  return `${seconds.toFixed(2)}s`;
}

function formatFrameRate(rate: { readonly numerator: number; readonly denominator: number } | undefined): string {
  if (!rate || rate.numerator <= 0 || rate.denominator <= 0) return "";
  const fps = rate.numerator / rate.denominator;
  if (!Number.isFinite(fps) || fps <= 0) return "";
  const formatted = rate.numerator % rate.denominator === 0
    ? String(rate.numerator / rate.denominator)
    : String(Number(fps.toFixed(3)));
  return `${formatted}fps`;
}

function formatAssetRow(entry: AssetCatalogEntry): string {
  if (entry.state === "invalid") {
    return `INVALID ${entry.reference.path}  ${entry.diagnostic ?? ""}`.trimEnd();
  }
  const kind = (entry.kind ?? "asset").padEnd(8);
  const dims = entry.picture ? `${entry.picture.codedWidth}x${entry.picture.codedHeight}` : "";
  const fps = formatFrameRate(entry.picture?.averageFrameRate);
  const dur = formatDuration(entry.duration);
  const audioCount = entry.audioStreams?.length ?? 0;
  const audio = entry.audio ? (audioCount > 1 ? `audio(${audioCount})` : "audio") : "";
  const meta = [dims, fps, dur, audio].filter(Boolean).join(" · ");
  const missingTag = entry.state === "missing" ? "[MISSING] " : "";
  return `${missingTag}${kind} ${entry.reference.path}${meta ? `  (${meta})` : ""}`;
}

function formatInspectLines(response: {
  readonly entry: AssetCatalogEntry;
  readonly file?: { readonly path: string; readonly size: number };
}): string {
  const lines = [
    formatAssetRow(response.entry),
    ...(response.entry.displayName ? [`Name: ${response.entry.displayName}`] : []),
    ...(response.entry.mediaType ? [`Media type: ${response.entry.mediaType}`] : []),
    ...(response.file ? [`File: ${response.file.path} (${response.file.size} bytes)`] : []),
  ];
  const pic = response.entry.picture;
  if (pic?.picture !== undefined) {
    const p = pic.picture;
    const rate = pic.averageFrameRate;
    const fpsPart = rate === undefined ? "" : `, fps=${formatFrameRate(rate)} (${rate.numerator}/${rate.denominator})`;
    lines.push(
      `Picture: ${p.bitDepth}-bit ${p.colorPrimaries}/${p.colorTransfer} (${p.colorMatrix}, ${p.colorRange}), alpha=${p.alphaMode}, rot=${pic.rotationDegrees}°${fpsPart}`,
    );
  }
  if (response.entry.audioStreams && response.entry.audioStreams.length > 0) {
    const formatted = response.entry.audioStreams.map(stream => {
      const parts = [
        `#${stream.streamIndex}${stream.selected ? "*" : ""}`,
        ...(stream.channels === undefined ? [] : [`${stream.channels}ch`]),
        ...(stream.sampleRate === undefined ? [] : [`${stream.sampleRate}Hz`]),
        ...(stream.language === undefined ? [] : [stream.language]),
        ...(stream.title === undefined ? [] : [`"${stream.title}"`]),
      ];
      return parts.join(" ");
    });
    lines.push(`Audio streams: ${formatted.join(", ")}`);
  }
  return lines.join("\n");
}

function parseReinterpretPatch(options: AssetOptions): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (options.preset !== undefined) patch.colorPreset = options.preset;
  if (options.primaries !== undefined) patch.colorPrimaries = options.primaries;
  if (options.transfer !== undefined) patch.colorTransfer = options.transfer;
  if (options.matrix !== undefined) patch.colorMatrix = options.matrix;
  if (options.range !== undefined) patch.colorRange = options.range;
  if (options.alpha !== undefined) patch.alphaMode = options.alpha;
  if (options.rotation !== undefined) {
    const rot = Number(options.rotation);
    if (rot !== 0 && rot !== 90 && rot !== 180 && rot !== 270) {
      throw new CliUsageError("--rotation must be 0, 90, 180, or 270.");
    }
    patch.rotationDegrees = rot;
  }
  if (options.sar !== undefined) {
    const match = /^([1-9]\d*)[:/]([1-9]\d*)$/u.exec(options.sar.trim());
    if (match === null) {
      throw new CliUsageError("--sar must have the form <num>:<den> or <num>/<den> (e.g. 4:3).");
    }
    patch.sampleAspectRatio = { numerator: Number(match[1]), denominator: Number(match[2]) };
  }
  if (options.audioStream !== undefined) {
    if (!/^(?:0|[1-9]\d*)$/u.test(options.audioStream.trim())) {
      throw new CliUsageError("--audio-stream must be a non-negative integer stream index.");
    }
    patch.audioStreamIndex = Number(options.audioStream.trim());
  }
  if (Object.keys(patch).length === 0) {
    throw new CliUsageError(
      "asset reinterpret requires at least one flag (--preset, --primaries, --transfer, --matrix, --range, --alpha, --rotation, --sar, or --audio-stream).",
    );
  }
  return patch;
}

async function openLeaseIfNeeded(
  host: LocalHostClient,
  options: AssetOptions,
  signal: AbortSignal,
): Promise<{ readonly projectId: string; readonly release?: () => Promise<void> }> {
  if (options.projectId !== undefined) return { projectId: options.projectId };
  const root = options.project === undefined
    ? await projectRoot(process.cwd())
    : await projectRoot(await realpath(resolve(options.project)));
  const lease = await host.openProject(root, signal);
  return {
    projectId: lease.project,
    release: () => host.closeProject(lease.handle).catch(() => undefined),
  };
}

export async function assetCommand(
  host: LocalHostClient,
  action: string,
  subject: string | undefined,
  options: AssetOptions,
  signal: AbortSignal,
): Promise<CliResult> {
  if (["inspect", "import", "reinterpret", "remove"].includes(action) && !subject) {
    throw new CliUsageError(`asset ${action} requires a path argument.`);
  }
  if (action === "adopt" && !subject) {
    throw new CliUsageError("asset adopt requires an Invocation id.");
  }

  const leased = await openLeaseIfNeeded(host, options, signal);
  try {
    return await executeAssetCommand(host, action, subject, options, leased.projectId, signal);
  } finally {
    await leased.release?.();
  }
}

async function executeAssetCommand(
  host: LocalHostClient,
  action: string,
  subject: string | undefined,
  options: AssetOptions,
  projectId: string,
  signal: AbortSignal,
): Promise<CliResult> {
  const encodedId = encodeURIComponent(projectId);

  if (action === "list") {
    const params = new URLSearchParams({ refresh: "1" });
    if (options.kind) params.set("kind", options.kind);
    const response = await host.request<{
      readonly id: string;
      readonly root: string;
      readonly generation: number;
      readonly entries: readonly AssetCatalogEntry[];
    }>(`/api/projects/${encodedId}/assets?${params.toString()}`, { signal });
    const text = response.entries.length === 0
      ? "No matching project assets."
      : response.entries.map(formatAssetRow).join("\n");
    return { value: response, text };
  }

  if (action === "inspect") {
    const params = new URLSearchParams({ path: subject! });
    const response = await host.request<{
      readonly id: string;
      readonly root: string;
      readonly entry: AssetCatalogEntry;
      readonly interpretation?: Readonly<Record<string, unknown>>;
      readonly file?: { readonly path: string; readonly address: string; readonly size: number; readonly mediaType: string };
    }>(`/api/projects/${encodedId}/assets/inspect?${params.toString()}`, { signal });
    return { value: response, text: formatInspectLines(response) };
  }

  if (action === "reinterpret") {
    const patch = parseReinterpretPatch(options);
    const response = await host.request<{
      readonly id: string;
      readonly root: string;
      readonly entry: AssetCatalogEntry;
      readonly interpretation?: Readonly<Record<string, unknown>>;
      readonly file?: { readonly path: string; readonly address: string; readonly size: number; readonly mediaType: string };
    }>(`/api/projects/${encodedId}/assets/reinterpret`, {
      method: "POST",
      body: { path: subject!, patch },
      signal,
    });
    return { value: response, text: formatInspectLines(response) };
  }

  if (action === "remove") {
    const response = await host.request<{
      readonly id: string;
      readonly root: string;
      readonly removed: string;
      readonly generation: number;
    }>(`/api/projects/${encodedId}/assets/remove`, {
      method: "POST",
      body: { path: subject! },
      signal,
    });
    return { value: response, text: `Removed ${response.removed}` };
  }

  if (action === "adopt") {
    const response = await host.request<{
      readonly id: string;
      readonly root: string;
      readonly address: { readonly environment: string; readonly invocation: string };
      readonly capability: string;
      readonly publishedAt: string;
      readonly released: boolean;
      readonly adopted: readonly {
        readonly output: string;
        readonly resource: string;
        readonly mediaType: string;
        readonly kind: string;
        readonly reference: { readonly path: string };
        readonly reused: boolean;
        readonly entry?: AssetCatalogEntry;
      }[];
    }>(`/api/projects/${encodedId}/assets/adopt-execution`, {
      method: "POST",
      body: {
        invocation: subject!.trim(),
        ...(options.environment === undefined ? {} : { environment: options.environment }),
        ...(options.wait === true ? { wait: true } : {}),
        ...(options.output === undefined ? {} : { output: options.output }),
        ...(options.resource === undefined ? {} : { resource: options.resource }),
        ...(options.to === undefined ? {} : { target: options.to }),
        ...(options.folder === undefined ? {} : { folder: options.folder }),
        release: options.keep !== true,
      },
      signal,
    });
    const text = response.adopted
      .map(item => (item.entry ? `Adopted ${formatAssetRow(item.entry)}` : `Adopted ${item.reference.path}`))
      .join("\n");
    return { value: response, text };
  }

  // import
  const sourcePath = await realpath(resolve(subject!));
  const response = await host.request<{
    readonly id: string;
    readonly root: string;
    readonly reference: { readonly path: string };
    readonly kind?: string;
    readonly entry?: AssetCatalogEntry;
  }>(`/api/projects/${encodedId}/assets/import`, {
    method: "POST",
    body: {
      sourcePath,
      ...(options.to === undefined ? {} : { target: options.to }),
      ...(options.folder === undefined ? {} : { folder: options.folder }),
    },
    signal,
  });
  return {
    value: response,
    text: response.entry ? `Imported ${formatAssetRow(response.entry)}` : `Imported ${response.reference.path}`,
  };
}
