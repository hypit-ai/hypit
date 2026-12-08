import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { LocalHostClient } from "./client.js";
import { CliUsageError, type CliResult } from "./io.js";
import { projectRoot } from "./nle.js";

type AssetOptions = {
  readonly project?: string;
  readonly kind?: string;
  readonly to?: string;
  readonly name?: string;
  readonly folder?: string;
  readonly link?: boolean;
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
  };
  readonly audio?: boolean;
  readonly size?: number;
  readonly diagnostic?: string;
};

function formatDuration(value: ExactTemporal | undefined): string {
  if (!value) return "";
  const seconds = (Number(value.ticks) * value.timeBase.numerator) / value.timeBase.denominator;
  if (!Number.isFinite(seconds)) return "";
  return `${seconds.toFixed(2)}s`;
}

function formatAssetRow(entry: AssetCatalogEntry): string {
  if (entry.state === "invalid") {
    return `INVALID ${entry.reference.path}  ${entry.diagnostic ?? ""}`.trimEnd();
  }
  const kind = (entry.kind ?? "asset").padEnd(8);
  const dims = entry.picture ? `${entry.picture.codedWidth}x${entry.picture.codedHeight}` : "";
  const dur = formatDuration(entry.duration);
  const audio = entry.audio ? "audio" : "";
  const meta = [dims, dur, audio].filter(Boolean).join(" · ");
  const missingTag = entry.state === "missing" ? "[MISSING] " : "";
  return `${missingTag}${kind} ${entry.reference.path}${meta ? `  (${meta})` : ""}`;
}

async function resolveProjectId(host: LocalHostClient, projectOption: string | undefined, signal: AbortSignal): Promise<string> {
  const root = projectOption === undefined
    ? await projectRoot(process.cwd())
    : await projectRoot(await realpath(resolve(projectOption)));
  const registered = await host.registerProject(root, signal);
  return registered.id;
}

export async function assetCommand(
  host: LocalHostClient,
  action: string,
  subject: string | undefined,
  options: AssetOptions,
  signal: AbortSignal,
): Promise<CliResult> {
  if ((action === "inspect" || action === "import") && !subject) {
    throw new CliUsageError(`asset ${action} requires a path argument.`);
  }

  const projectId = await resolveProjectId(host, options.project, signal);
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
      readonly document?: Readonly<Record<string, unknown>>;
      readonly file?: { readonly path: string; readonly address: string; readonly size: number; readonly mediaType: string };
    }>(`/api/projects/${encodedId}/assets/inspect?${params.toString()}`, { signal });
    const lines = [
      formatAssetRow(response.entry),
      ...(response.entry.displayName ? [`Name: ${response.entry.displayName}`] : []),
      ...(response.entry.mediaType ? [`Media type: ${response.entry.mediaType}`] : []),
      ...(response.file ? [`File: ${response.file.path} (${response.file.size} bytes)`] : []),
    ];
    return { value: response, text: lines.join("\n") };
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
      ...(options.name === undefined ? {} : { displayName: options.name }),
      ...(options.folder === undefined ? {} : { folder: options.folder }),
      ...(options.link === true ? { link: true } : {}),
    },
    signal,
  });
  return {
    value: response,
    text: response.entry ? `Imported ${formatAssetRow(response.entry)}` : `Imported ${response.reference.path}`,
  };
}
