import type { NleParameterSchema } from "@hypit/nle/surface";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { LocalHostClient } from "./client.js";
import { CliUsageError, type CliResult } from "./io.js";
import { resolveNodeProjectBoundary as projectRoot } from "@hypit/project/node";

type ComponentOptions = {
  readonly compact?: boolean;
  readonly project?: string;
  readonly projectId?: string;
  readonly kind?: string;
  readonly scope?: string;
};

type ComponentAssetSlot = {
  readonly slot: string;
  readonly kinds?: readonly string[];
  readonly label?: string;
};

type ComponentAnimatablePath = {
  readonly path: string;
  readonly type: string;
  readonly min?: number;
  readonly max?: number;
  readonly requiresAsset?: { readonly slot: string; readonly kind: string };
};

type ComponentOffering = {
  readonly package: string;
  readonly id: string;
  readonly symbol: string;
  readonly key: string;
  readonly kind: string;
  readonly timeline?: "card" | "text" | "stamp";
  readonly scope: "local" | "official";
  readonly title: string;
  readonly medium?: "picture" | "audio";
  readonly scopes?: readonly ("item" | "adjust" | "track" | "bus")[];
  readonly temporal?: boolean;
  readonly edgeTimed?: boolean;
  readonly timing?: { readonly edge: "start" | "end"; readonly duration: unknown; readonly controlDuration: unknown };
  readonly picturePorts?: readonly string[];
  readonly busInputs?: readonly string[];
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly duration?: unknown;
  readonly assetSlots?: readonly ComponentAssetSlot[];
  readonly animatablePaths?: readonly ComponentAnimatablePath[];
  readonly parameterSchema?: NleParameterSchema;
  readonly inspector?: unknown;
  readonly inspectorError?: string;
  readonly usesError?: string;
  readonly uses?: readonly { readonly kind: string; readonly timeline?: string; readonly medium?: string; readonly scopes?: readonly string[] }[];
};

type ComponentLocalRecord = {
  readonly id: string;
  readonly package: string;
  readonly path: string;
  readonly directory: string;
  readonly sourceKind: string;
  readonly clientBundlePath?: string;
};

type ComponentDiagnostic = {
  readonly id: string;
  readonly package: string;
  readonly path: string;
  readonly message: string;
};

type ComponentsResponse = {
  readonly id: string;
  readonly root: string;
  readonly local: readonly ComponentLocalRecord[];
  readonly diagnostics: readonly ComponentDiagnostic[];
  readonly offerings: readonly ComponentOffering[];
};

async function openLeaseIfNeeded(
  host: LocalHostClient,
  options: ComponentOptions,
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

function formatOfferingSummary(offering: ComponentOffering): string {
  const presetSuffix = offering.id !== offering.symbol ? `  [symbol ${offering.symbol}]` : "";
  const detail = offering.timeline !== undefined
    ? `${offering.kind}/${offering.timeline}`
    : offering.medium !== undefined
      ? `${offering.kind}/${offering.medium}`
      : offering.kind;
  return `${offering.key.padEnd(36)} ${offering.scope.padEnd(8)} ${detail.padEnd(20)} ${offering.title}${presetSuffix}`;
}

export async function componentCommand(
  host: LocalHostClient,
  action: string,
  subject: string | undefined,
  options: ComponentOptions,
  signal: AbortSignal,
): Promise<CliResult> {
  if (action === "inspect" && !subject) {
    throw new CliUsageError("component inspect requires package#offering, package#symbol, a package name or a local component slug.");
  }
  if (options.kind !== undefined && options.kind !== "component" && options.kind !== "process" && options.kind !== "transition") {
    throw new CliUsageError("component list --kind must be component, process, or transition.");
  }
  if (options.scope !== undefined && options.scope !== "all" && options.scope !== "local" && options.scope !== "official") {
    throw new CliUsageError("component list --scope must be all, local, or official.");
  }

  const leased = await openLeaseIfNeeded(host, options, signal);
  try {
    return await executeComponentCommand(host, action, subject, options, leased.projectId, signal);
  } finally {
    await leased.release?.();
  }
}

async function executeComponentCommand(
  host: LocalHostClient,
  action: string,
  subject: string | undefined,
  options: ComponentOptions,
  projectId: string,
  signal: AbortSignal,
): Promise<CliResult> {
  const encodedId = encodeURIComponent(projectId);

  const params = new URLSearchParams();
  if (action === "check") params.set("refresh", "1");
  if (action === "list") {
    if (options.kind) params.set("kind", options.kind);
    if (options.scope) params.set("scope", options.scope);
  }
  if (action === "inspect") {
    params.set("refresh", "1");
    params.set("symbol", subject!);
  }
  const query = params.size > 0 ? `?${params.toString()}` : "";
  const response = await host.request<ComponentsResponse>(`/api/projects/${encodedId}/components${query}`, { signal });

  if (action === "list") {
    const lines = response.offerings.length === 0
      ? "No matching components."
      : response.offerings.map(formatOfferingSummary).join("\n");
    const diagNote = response.diagnostics.length > 0
      ? `\n\n${response.diagnostics.length} local component diagnostic(s) — run \`hypit component check\` for details.`
      : "";
    return {
      value: {
        project: response.id,
        root: response.root,
        offerings: response.offerings,
        local: response.local,
        diagnostics: response.diagnostics,
      },
      text: lines + diagNote,
    };
  }

  if (action === "check") {
    const slugFilter = subject?.replace(/^local\//u, "");
    const local = slugFilter
      ? response.local.filter(item => item.id === slugFilter || item.package === subject)
      : response.local;
    const diagnostics = slugFilter
      ? response.diagnostics.filter(item => item.id === slugFilter || item.package === subject)
      : response.diagnostics;
    const failed = diagnostics.length > 0;
    const lines: string[] = [];
    if (local.length === 0 && diagnostics.length === 0) {
      lines.push(slugFilter ? `No local component named ${slugFilter}.` : "No local components in components/.");
    } else {
      for (const item of local) {
        const hasErr = diagnostics.some(d => d.id === item.id);
        lines.push(`${hasErr ? "FAIL" : "OK  "} ${item.package}  (${item.sourceKind})  ${item.path}`);
      }
      for (const diag of diagnostics) {
        lines.push(`ERROR ${diag.package} (${diag.path}): ${diag.message}`);
      }
    }
    return {
      value: { project: response.id, root: response.root, ok: !failed, local, diagnostics },
      text: lines.join("\n"),
      failed,
    };
  }

  // inspect
  if (response.offerings.length === 0) {
    throw new CliUsageError(`Component ${subject} was not found in this project.`);
  }
  if (response.offerings.length > 1) {
    const choices = response.offerings.map(item => ({ id: item.id, key: item.key, title: item.title, uses: item.uses, usesError: item.usesError }));
    return { value: { project: response.id, choices }, text: [
      "Choose an offering using component inspect <package>#<id>.", ...choices.map(item => `${item.key}  ${item.title}`),
    ].join("\n") };
  }
  const primary = response.offerings[0]!;
  const catalogOfferings = response.offerings.map(item => ({
    id: item.id,
    symbol: item.symbol,
    key: item.key,
    kind: item.kind,
    ...(item.timeline === undefined ? {} : { timeline: item.timeline }),
    title: item.title,
    parameters: item.parameters,
  }));
  const assetSlots = primary.assetSlots ?? [];
  const animatablePaths = primary.animatablePaths ?? [];
  const schema = primary.parameterSchema;
  const kindDetail = primary.timeline !== undefined ? `${primary.kind} · timeline=${primary.timeline}` : primary.kind;
  const lines = [
    `${primary.key}  (${primary.scope} · ${kindDetail})`,
    `Title: ${primary.title}`,
    ...(primary.uses ?? []).map(use => `Use ${use.kind}  ${use.timeline ?? use.medium ?? ""} ${use.scopes?.join(", ") ?? ""}`.trim()),
    ...(primary.usesError === undefined ? [] : ["Placement unavailable. " + primary.usesError]),
    ...(primary.inspectorError === undefined ? [] : ["Inspector unavailable. " + primary.inspectorError]),
    ...(primary.medium === undefined ? [] : [`Medium: ${primary.medium}`]),
    ...(primary.scopes === undefined ? [] : [`Scopes: ${primary.scopes.join(", ")}`]),
    ...(primary.timing === undefined ? [] : [`Edge timing: ${primary.timing.edge}`]),
    ...(primary.picturePorts === undefined || primary.picturePorts.length === 0 ? [] : [`Picture ports: ${primary.picturePorts.join(", ")}`]),
    ...(primary.busInputs === undefined || primary.busInputs.length === 0 ? [] : [`Bus inputs: ${primary.busInputs.join(", ")}`]),
    `Catalog offerings (${catalogOfferings.length}): ${catalogOfferings.map(p => p.id).join(", ")}`,
    ...(assetSlots.length === 0 ? [] : [
      `Asset slots (${assetSlots.length}):`,
      ...assetSlots.map(slot => `  ${slot.slot}${slot.kinds?.length ? ` (${slot.kinds.join("|")})` : ""}${slot.label ? `  — ${slot.label}` : ""}`),
    ]),
    ...(animatablePaths.length === 0 ? [] : [
      `Animatable paths (${animatablePaths.length}):`,
      ...animatablePaths.map(entry => `  ${entry.path}  (${entry.type})`
        + (entry.min === undefined ? "" : ` [${entry.min}, ${entry.max}]`)
        + (entry.requiresAsset === undefined ? "" : ` requires ${entry.requiresAsset.kind} in ${entry.requiresAsset.slot}`)),
    ]),
    ...(schema?.status === "unavailable" ? ["Parameter description unavailable. " + schema.diagnostic] : []),
    ...(schema?.groups ?? []).map(group => "Shared group " + group.id),
    ...(!options.compact && schema?.status === "described" ? ["Parameter fields\n" + JSON.stringify(schema.fields, null, 2)] : []),
    ...(options.compact ? [] : [`Default parameters:\n${JSON.stringify(primary.parameters, null, 2)}`]),
    ...(options.compact || primary.inspector === undefined ? [] : [`Inspector schema:\n${JSON.stringify(primary.inspector, null, 2)}`]),
  ];
  if (options.compact) {
    const { inspector: _inspector, parameters: _parameters, parameterSchema, ...summary } = primary;
    const offering = parameterSchema?.status === "described"
      ? { ...summary, parameterSchema: { symbol: parameterSchema.symbol, groups: parameterSchema.groups, status: parameterSchema.status } }
      : { ...summary, parameterSchema };
    return { value: { project: response.id, offering }, text: lines.join("\n") };
  }
  return {
    value: {
      project: response.id,
      offering: primary,
      catalogOfferings,
      assetSlots,
      animatablePaths,
    },
    text: lines.join("\n"),
  };
}
