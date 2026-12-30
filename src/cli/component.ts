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
  readonly role?: string;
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
  readonly component: string;
  readonly offering: string;
  readonly key: string;
  readonly role: "component" | "process" | "transition";
  readonly timeline?: "card" | "text" | "stamp";
  readonly title: string;
  readonly description?: string;
  readonly synthetic?: boolean;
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
  readonly uses?: readonly { readonly kind: string; readonly timeline?: string; readonly medium?: string; readonly scopes?: readonly string[] }[];
};

type ComponentRecord = {
  readonly component: string;
  readonly path: string;
  readonly directory: string;
  readonly sourceKind: string;
  readonly clientBundlePath?: string;
};

type ComponentDiagnostic = {
  readonly component: string;
  readonly offering?: string;
  readonly path: string;
  readonly message: string;
};

type ComponentsResponse = {
  readonly id: string;
  readonly root: string;
  readonly components: readonly ComponentRecord[];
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
  const detail = offering.timeline !== undefined
    ? `${offering.role}/${offering.timeline}`
    : offering.medium !== undefined
      ? `${offering.role}/${offering.medium}`
      : offering.role;
  return `${offering.key.padEnd(32)} ${detail.padEnd(20)} ${offering.title}`;
}

export async function componentCommand(
  host: LocalHostClient,
  action: string,
  subject: string | undefined,
  options: ComponentOptions,
  signal: AbortSignal,
): Promise<CliResult> {
  if (action === "inspect" && !subject) {
    throw new CliUsageError("component inspect requires a component path or component#offering key (e.g. typography/text, elements/shape#circle, color/grade).");
  }
  if (options.role !== undefined && options.role !== "component" && options.role !== "process" && options.role !== "transition") {
    throw new CliUsageError("component list --role must be component, process, or transition.");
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
  if (action === "list" && options.role) params.set("role", options.role);
  if (action === "inspect") {
    params.set("refresh", "1");
    params.set("component", subject!);
  }
  const query = params.size > 0 ? `?${params.toString()}` : "";
  const response = await host.request<ComponentsResponse>(`/api/projects/${encodedId}/components${query}`, { signal });

  if (action === "list") {
    const lines = response.offerings.length === 0
      ? "No matching components."
      : response.offerings.map(formatOfferingSummary).join("\n");
    const diagNote = response.diagnostics.length > 0
      ? `\n\n${response.diagnostics.length} component diagnostic(s) — run \`hypit component inspect --mode check\` for details.`
      : "";
    return {
      value: {
        project: response.id,
        root: response.root,
        offerings: response.offerings,
        components: response.components,
        diagnostics: response.diagnostics,
      },
      text: lines + diagNote,
    };
  }

  if (action === "check") {
    const filterName = subject?.split("#")[0];
    const components = filterName
      ? response.components.filter(item => item.component === filterName)
      : response.components;
    const diagnostics = filterName
      ? response.diagnostics.filter(item => item.component === filterName)
      : response.diagnostics;
    const failed = diagnostics.length > 0;
    const lines: string[] = [];
    if (components.length === 0 && diagnostics.length === 0) {
      lines.push(filterName ? `No component named ${filterName}.` : "No components in components/.");
    } else {
      for (const item of components) {
        const hasErr = diagnostics.some(d => d.component === item.component);
        lines.push(`${hasErr ? "FAIL" : "OK  "} ${item.component.padEnd(24)} (${item.sourceKind})  ${item.path}`);
      }
      for (const diag of diagnostics) {
        lines.push(`ERROR ${diag.component}${diag.offering ? `#${diag.offering}` : ""} (${diag.path}): ${diag.message}`);
      }
    }
    return {
      value: { project: response.id, root: response.root, ok: !failed, components, diagnostics },
      text: lines.join("\n"),
      failed,
    };
  }

  // inspect
  if (response.offerings.length === 0) {
    throw new CliUsageError(`Component ${subject} was not found in this project.`);
  }
  if (response.offerings.length > 1) {
    const choices = response.offerings.map(item => ({ offering: item.offering, key: item.key, title: item.title, uses: item.uses }));
    return {
      value: { project: response.id, choices },
      text: [
        "Choose an offering using component inspect <component>#<offering>.",
        ...choices.map(item => `${item.key}  ${item.title}`),
      ].join("\n"),
    };
  }
  const primary = response.offerings[0]!;
  const offerings = response.offerings.map(item => ({
    component: item.component,
    offering: item.offering,
    key: item.key,
    role: item.role,
    ...(item.timeline === undefined ? {} : { timeline: item.timeline }),
    title: item.title,
    parameters: item.parameters,
  }));
  const assetSlots = primary.assetSlots ?? [];
  const animatablePaths = primary.animatablePaths ?? [];
  const schema = primary.parameterSchema;
  const roleDetail = primary.timeline !== undefined ? `${primary.role} · timeline=${primary.timeline}` : primary.role;
  const lines = [
    `${primary.key}  (${roleDetail})`,
    `Title: ${primary.title}`,
    ...(primary.description === undefined ? [] : [`Description: ${primary.description}`]),
    ...(primary.uses ?? []).map(use => `Use ${use.kind}  ${use.timeline ?? use.medium ?? ""} ${use.scopes?.join(", ") ?? ""}`.trim()),
    ...(primary.inspectorError === undefined ? [] : ["Inspector unavailable. " + primary.inspectorError]),
    ...(primary.medium === undefined ? [] : [`Medium: ${primary.medium}`]),
    ...(primary.scopes === undefined ? [] : [`Scopes: ${primary.scopes.join(", ")}`]),
    ...(primary.timing === undefined ? [] : [`Edge timing: ${primary.timing.edge}`]),
    ...(primary.picturePorts === undefined || primary.picturePorts.length === 0 ? [] : [`Picture ports: ${primary.picturePorts.join(", ")}`]),
    ...(primary.busInputs === undefined || primary.busInputs.length === 0 ? [] : [`Bus inputs: ${primary.busInputs.join(", ")}`]),
    `Offerings (${offerings.length}): ${offerings.map(p => p.offering).join(", ")}`,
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
      ? { ...summary, parameterSchema: { component: parameterSchema.component, groups: parameterSchema.groups, status: parameterSchema.status } }
      : { ...summary, parameterSchema };
    return { value: { project: response.id, offering }, text: lines.join("\n") };
  }
  return {
    value: {
      project: response.id,
      offering: primary,
      offerings,
      assetSlots,
      animatablePaths,
    },
    text: lines.join("\n"),
  };
}
