import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { LocalHostClient } from "./client.js";
import { CliUsageError, type CliResult } from "./io.js";
import { projectRoot } from "./nle.js";

type ComponentOptions = {
  readonly project?: string;
  readonly role?: string;
  readonly scope?: string;
  readonly as?: string;
};

type ComponentOffering = {
  readonly package: string;
  readonly id: string;
  readonly symbol: string;
  readonly key: string;
  readonly kind: string;
  readonly role: string;
  readonly scope: "local" | "official";
  readonly title: string;
  readonly medium?: "picture" | "audio";
  readonly scopes?: readonly ("item" | "bus")[];
  readonly temporal?: boolean;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly duration?: unknown;
  readonly inspector?: unknown;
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

async function resolveProjectId(host: LocalHostClient, projectOption: string | undefined, signal: AbortSignal): Promise<string> {
  const root = projectOption === undefined
    ? await projectRoot(process.cwd())
    : await projectRoot(await realpath(resolve(projectOption)));
  const registered = await host.registerProject(root, signal);
  return registered.id;
}

function formatOfferingSummary(offering: ComponentOffering): string {
  const presetSuffix = offering.id !== offering.symbol ? `  [preset:${offering.id}]` : "";
  const mediumSuffix = offering.medium === "audio" && offering.role !== "audio" ? "/audio" : "";
  return `${offering.key.padEnd(36)} ${offering.scope.padEnd(8)} ${(offering.role + mediumSuffix).padEnd(20)} ${offering.title}${presetSuffix}`;
}

export async function componentCommand(
  host: LocalHostClient,
  action: string,
  subject: string | undefined,
  options: ComponentOptions,
  signal: AbortSignal,
): Promise<CliResult> {
  if (action === "inspect" && !subject) {
    throw new CliUsageError("component inspect requires a <package#symbol> or local component slug.");
  }
  if (action === "eject" && !subject) {
    throw new CliUsageError("component eject requires a <package> or <package#symbol>.");
  }
  if (options.scope !== undefined && options.scope !== "all" && options.scope !== "local" && options.scope !== "official") {
    throw new CliUsageError("component list --scope must be all, local, or official.");
  }

  const projectId = await resolveProjectId(host, options.project, signal);
  const encodedId = encodeURIComponent(projectId);

  if (action === "eject") {
    const packageName = subject!.includes("#") ? subject!.slice(0, subject!.indexOf("#")) : subject!;
    const result = await host.request<{
      readonly id: string;
      readonly package: string;
      readonly directory: string;
    }>(`/api/projects/${encodedId}/components/eject`, {
      method: "POST",
      body: {
        package: packageName,
        ...(options.as === undefined ? {} : { slug: options.as }),
      },
      signal,
    });
    return {
      value: result,
      text: `Ejected ${packageName} -> ${result.package}\n${result.directory}`,
    };
  }

  const params = new URLSearchParams();
  if (action === "check") params.set("refresh", "1");
  if (action === "list") {
    if (options.role) params.set("role", options.role);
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
  const primary = response.offerings[0]!;
  const presets = response.offerings.map(item => ({ id: item.id, title: item.title, parameters: item.parameters }));
  const lines = [
    `${primary.key}  (${primary.scope} · ${primary.kind} · role=${primary.role})`,
    `Title: ${primary.title}`,
    ...(primary.medium === undefined ? [] : [`Medium: ${primary.medium}`]),
    ...(primary.scopes === undefined ? [] : [`Scopes: ${primary.scopes.join(", ")}`]),
    `Presets (${presets.length}): ${presets.map(p => p.id).join(", ")}`,
    `Default parameters:\n${JSON.stringify(primary.parameters, null, 2)}`,
    ...(primary.inspector === undefined ? [] : [`Inspector schema:\n${JSON.stringify(primary.inspector, null, 2)}`]),
  ];
  return {
    value: {
      project: response.id,
      offering: primary,
      presets,
    },
    text: lines.join("\n"),
  };
}
