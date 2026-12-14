import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExecutionAuthorizationAttempt, ExecutionAuthorizationStatus, NodeExecutionHostClient } from "@hypit/execution/node";
import type { AgentModelPreferences, ApplicationAccountProjection, ApplicationExecutionDefaults } from "@hypit/application";
import type {
  CapabilityConstraints,
  ExecutionCapabilityProjection,
  ExecutionQuote,
  FieldRestriction,
  InvocationObservation,
  JsonValue,
} from "@hypit/execution";
import { isCapabilityProtocolId, type FieldCondition, type ModelField } from "@hypit/execution/model";
import type { LocalHostClient } from "./client.js";
import { CliUsageError, readJsonInput, writeNewFile, type CliResult } from "./io.js";
import { openBrowser, readProof } from "./terminal.js";

export async function authCommand(
  host: NodeExecutionHostClient, action: string,
  options: { readonly environment?: string; readonly manual?: boolean; readonly noOpen?: boolean; readonly accountHost?: LocalHostClient },
  signal: AbortSignal,
): Promise<CliResult> {
  const path = `${host.path(await host.selectEnvironment(options.environment, signal))}/auth`;
  if (action !== "login") {
    const status = await host.request<ExecutionAuthorizationStatus>(path, { method: action === "logout" ? "DELETE" : "GET", signal });
    if (action === "status" && options.accountHost !== undefined) {
      const account = await options.accountHost.request<ApplicationAccountProjection>("/api/application/account", { signal }).catch(() => undefined);
      if (account !== undefined) {
        const lines: string[] = [status.status];
        if (account.profile) {
          lines.push(`Account: ${account.profile.name}${account.profile.email ? ` <${account.profile.email}>` : ""}`);
        }
        if (account.balance) {
          const parts = [
            ...(account.balance.credits === undefined ? [] : [`${account.balance.credits} credits`]),
            ...(account.balance.usd === undefined ? [] : [`$${account.balance.usd.toFixed(2)}`]),
          ];
          if (parts.length > 0) lines.push(`Balance: ${parts.join(" · ")}`);
        }
        return { value: { ...status, account }, text: lines.join("\n") };
      }
    }
    return { value: status, text: status.status };
  }

  const current = await host.request<ExecutionAuthorizationStatus>(path, { signal });
  if (current.status === "connected" || current.status === "needs-refresh") {
    return { value: current, text: current.status };
  }
  if (current.status === "reconnect") await host.request(path, { method: "DELETE", signal });
  let attempt = await host.request<ExecutionAuthorizationAttempt>(path + "/attempt",
    { method: "POST", body: { manual: options.manual === true }, signal });
  const attemptPath = path + `/attempt/${encodeURIComponent(attempt.id)}`;
  const input = new AbortController();
  try {
    process.stderr.write(`Open this URL to authorize Hypit:\n${attempt.authorizationUrl}\n`);
    if (!options.noOpen) openBrowser(attempt.authorizationUrl);
    let proof = readProof(AbortSignal.any([signal, input.signal])).then(
      value => ({ value }), error => ({ error }));
    while (attempt.state === "pending") {
      const update = await Promise.race([proof, delay(400, undefined, { signal })]);
      if (update !== undefined && "error" in update) throw update.error;
      if (update !== undefined) {
        if (update.value) {
          attempt = await host.request<ExecutionAuthorizationAttempt>(attemptPath,
            { method: "POST", body: { proof: update.value }, signal });
          continue;
        }
        if (options.manual) throw new CliUsageError("Manual authorization requires code#state on stdin.");
        proof = new Promise(() => {});
      }
      attempt = await host.request<ExecutionAuthorizationAttempt>(attemptPath, { signal });
    }
    if (attempt.state === "failed") throw new Error(attempt.error);
    return { value: attempt.connection, text: attempt.connection.status };
  } finally {
    input.abort();
    if (attempt.state === "pending") await host.request(attemptPath, { method: "DELETE", signal: AbortSignal.timeout(2_000) }).catch(() => undefined);
  }
}

async function resourceMap(path: string) {
  const value = await readJsonInput(path);
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new CliUsageError("Resource input must be a JSON object.");
  const base = path === "-" ? process.cwd() : dirname(resolve(path));
  return await Promise.all(Object.entries(value).map(async ([name, raw]) => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)
      || Object.keys(raw).some(key => !["path", "mediaType", "durationSeconds"].includes(key))
      || typeof raw.path !== "string" || typeof raw.mediaType !== "string" || !raw.mediaType.includes("/")
      || (raw.durationSeconds !== undefined && (typeof raw.durationSeconds !== "number"
        || !Number.isFinite(raw.durationSeconds) || raw.durationSeconds <= 0))) {
      throw new CliUsageError(`Resource ${name} requires a file path and media type, with an optional positive duration.`);
    }
    const file = resolve(base, raw.path);
    const info = await stat(file);
    if (!info.isFile()) throw new CliUsageError(`Resource ${name} must be a regular file.`);
    return { name, file, mediaType: raw.mediaType, size: info.size,
      ...(raw.durationSeconds === undefined ? {} : { durationSeconds: raw.durationSeconds as number }) };
  }));
}

export async function executionDefaultsCommand(
  host: LocalHostClient,
  options: { protocol: string | undefined; set: string | undefined; clear: string | undefined },
  signal: AbortSignal,
): Promise<CliResult> {
  if (options.set !== undefined && options.clear !== undefined) throw new CliUsageError("Use either --set or --clear.");
  const assignment = options.set?.split("=");
  const model = assignment?.[1]?.trim();
  if (assignment && (assignment.length !== 2 || !model)) {
    throw new CliUsageError("--set requires <protocol>=<vendor/model>.");
  }
  const key = (assignment?.[0] ?? options.clear)?.trim();
  const filter = options.protocol?.trim();
  if (filter !== undefined && key !== undefined && key !== filter) {
    throw new CliUsageError("--protocol must match the protocol being changed.");
  }
  const protocol = filter ?? key;
  if (protocol !== undefined && !isCapabilityProtocolId(protocol)) {
    throw new CliUsageError(`Unknown execution protocol "${protocol}".`);
  }
  if (key !== undefined && protocol !== undefined) {
    await host.request<{ readonly defaultModels?: AgentModelPreferences }>("/api/application/settings", {
      method: "PATCH", body: { defaultModels: { [protocol]: model ?? null } }, signal,
    });
  }
  const query = protocol === undefined ? "" : "?" + new URLSearchParams({ protocol });
  const response = await host.request<ApplicationExecutionDefaults>(
    "/api/application/execution/defaults" + query, { signal });
  const entries = Object.entries(response.effectiveDefaults).sort(([a], [b]) => a.localeCompare(b));
  const lines = entries.map(([id, resolved]) => {
    if (!resolved || resolved.model === undefined) {
      const suffix = resolved?.invalidPreference && resolved.saved
        ? ` (saved preference "${resolved.saved}" is unavailable)`
        : "";
      return `${id.padEnd(22)} (unset)${suffix}`;
    }
    const detail = resolved.source === "preference"
      ? "(preference)"
      : resolved.invalidPreference && resolved.saved
        ? `(official; saved preference "${resolved.saved}" is unavailable)`
        : "(official)";
    return `${id.padEnd(22)} ${resolved.model}  ${detail}`;
  });
  return {
    value: response,
    text: lines.join("\n") || (protocol ? `${protocol}  (unset)` : "No default models available."),
  };
}

export function formatExecutionQuoteText(result: ExecutionQuote): string {
  // The account-billed currency comes first; further currencies are reference conversions.
  const money = (item: { readonly amount: number; readonly currency: string }) => `${item.amount} ${item.currency}`;
  const offer = result.kind === "unavailable" ? result.reference : result;
  const price = offer?.kind === "estimate" ? [money(offer.cost[0]!)]
    : offer?.kind === "rates" ? offer.rates.slice(0, 1).map(rate => `${money(rate)} per ${rate.per}`) : [];
  if (result.kind === "unavailable" && result.reference) {
    price.unshift(`Public reference · ${result.reference.provider} (${result.reference.freshness}) · ${result.reference.updatedAt}`);
  }
  const billing = result.kind === "external" || (result.billing === "provider" && result.kind !== "unavailable")
    ? ["Billed by the provider."]
    : [];
  const details = result.kind === "unavailable"
    ? [result.reason, ...(result.action === "sign-in" ? ["Run `hypit auth login` to sign in."] : [])]
    : [...result.notes, `Binding: ${result.binding}`];
  return [
    `${result.capability} via ${result.endpoint} (${result.billing === "host" ? "host account" : "provider billing"})`,
    ...billing,
    ...price,
    ...details,
  ].join("\n");
}

function formatCondition(condition: FieldCondition): string {
  if (condition.equals !== undefined) return `${condition.field}=${JSON.stringify(condition.equals)}`;
  if (condition.in !== undefined) return `${condition.field} in [${condition.in.map(v => JSON.stringify(v)).join(", ")}]`;
  return condition.field;
}

function formatNumberChoices(values: readonly number[], labels?: Readonly<Record<string, string>>): string {
  if (values.length <= 8) {
    return values.map(v => labels?.[String(v)] ? `${v}(${labels[String(v)]})` : String(v)).join("|");
  }
  const special = values.filter(v => labels?.[String(v)] !== undefined).map(v => `${v}(${labels![String(v)]})`);
  const regular = values.filter(v => labels?.[String(v)] === undefined);
  const parts = [...special];
  if (regular.length > 0) parts.push(`${regular[0]}..${regular.at(-1)} (${regular.length} values)`);
  return parts.join(", ");
}

function formatModelField(field: ModelField): string {
  const parts: string[] = [];
  if (field.kind === "resource" || field.kind === "resources") {
    const media = field.media ?? "file";
    const role = field.role ? `/${field.role}` : "";
    const cap = field.maxItems === undefined ? "" : ` max=${field.maxItems}`;
    parts.push(`${field.kind}<${media}${role}>${cap}`);
  } else {
    parts.push(field.kind);
  }
  if (field.required) parts.push("required");
  if (field.choices?.length) parts.push(`[${field.choices.join("|")}]`);
  if (field.numberChoices?.length) parts.push(`[${formatNumberChoices(field.numberChoices, field.choiceLabels)}]`);
  if (field.range) parts.push(`[${field.range[0]}..${field.range[1]}${field.step === undefined ? "" : ` step ${field.step}`}]`);
  if (field.unit) parts.push(`(${field.unit})`);
  if (field.default !== undefined) parts.push(`default=${JSON.stringify(field.default)}`);
  if (field.when) parts.push(`when ${formatCondition(field.when)}`);
  if (field.disabledWhen) parts.push(`disabledWhen ${formatCondition(field.disabledWhen)}`);
  return `  ${field.name.padEnd(18)} ${parts.join("  ")}`;
}

function formatRestriction(restriction: FieldRestriction): string {
  const detail = restriction.unavailable ? "unavailable"
    : [
        ...(restriction.choices ? [`choices=[${restriction.choices.join("|")}]`] : []),
        ...(restriction.numberChoices ? [`numberChoices=[${formatNumberChoices(restriction.numberChoices)}]`] : []),
        ...(restriction.range ? [`range=[${restriction.range[0]}..${restriction.range[1]}]`] : []),
        ...(restriction.maxItems !== undefined ? [`maxItems=${restriction.maxItems}`] : []),
      ].join(", ");
  const scope = restriction.when ? ` when ${formatCondition(restriction.when)}` : "";
  return `    restriction ${restriction.field}${scope}: ${detail || "narrowed"}`;
}

function formatConstraints(constraints: CapabilityConstraints | undefined): readonly string[] {
  if (!constraints) return [];
  const lines: string[] = [];
  for (const rule of constraints.requireAnyOf ?? []) {
    lines.push(`  requireAnyOf [${rule.fields.join(", ")}]${rule.when ? ` when ${formatCondition(rule.when)}` : ""}${rule.message ? ` — ${rule.message}` : ""}`);
  }
  for (const rule of constraints.requiresOther ?? []) {
    lines.push(`  requiresOther ${rule.field} -> anyOf [${rule.anyOf.join(", ")}]${rule.message ? ` — ${rule.message}` : ""}`);
  }
  for (const rule of constraints.maxSum ?? []) {
    lines.push(`  maxSum [${rule.fields.join(" + ")}] <= ${rule.limit}${rule.message ? ` — ${rule.message}` : ""}`);
  }
  for (const rule of constraints.requiredUnlessPresent ?? []) {
    lines.push(`  requiredUnlessPresent ${rule.field} unless ${rule.unlessPresent}${rule.message ? ` — ${rule.message}` : ""}`);
  }
  return lines;
}

function formatCapabilityDetail(entry: ExecutionCapabilityProjection): string {
  const { descriptor } = entry;
  const lines = [
    `${descriptor.id}  (${descriptor.title} · ${descriptor.protocol} · ${descriptor.status})`,
    "Endpoints:",
  ];
  if (entry.endpoints.length === 0) {
    lines.push("  (none bound)");
  } else {
    for (const ep of entry.endpoints) {
      const def = ep.id === entry.defaultEndpoint ? " [default]" : "";
      const support = ep.support.status === "available"
        ? "available"
        : `${ep.support.status}: ${ep.support.reason}`;
      lines.push(`  ${ep.id}${def}  (${ep.title} · billing=${ep.billing} · ${support})`);
      if (ep.support.status === "available") {
        for (const restriction of ep.support.restrictions) lines.push(formatRestriction(restriction));
      }
    }
  }
  lines.push("Fields:");
  for (const field of descriptor.authoring) lines.push(formatModelField(field));
  const constraints = formatConstraints(descriptor.constraints);
  if (constraints.length > 0) {
    lines.push("Constraints:", ...constraints);
  }
  return lines.join("\n");
}

function formatCapabilitiesTable(entries: readonly ExecutionCapabilityProjection[]): string {
  if (entries.length === 0) return "No matching capabilities.";
  const byProtocol = new Map<string, ExecutionCapabilityProjection[]>();
  for (const entry of entries) {
    const list = byProtocol.get(entry.descriptor.protocol) ?? [];
    list.push(entry);
    byProtocol.set(entry.descriptor.protocol, list);
  }
  const lines: string[] = [];
  for (const protocol of [...byProtocol.keys()].sort((a, b) => a.localeCompare(b))) {
    lines.push(`${protocol}:`);
    for (const entry of byProtocol.get(protocol)!) {
      const ep = entry.endpoints.find(item => item.id === entry.defaultEndpoint) ?? entry.endpoints[0];
      const support = ep === undefined ? "unbound" : ep.support.status;
      const modeField = entry.descriptor.authoring.find(field => field.name === "mode" && field.kind === "choice");
      const modes = modeField?.choices?.length ? `[${modeField.choices.join("|")}]` : "-";
      lines.push(`  ${entry.descriptor.id.padEnd(36)} ${entry.descriptor.status.padEnd(10)} ${support.padEnd(12)} ${modes.padEnd(32)} ${entry.descriptor.title}`);
    }
  }
  lines.push("", "Use `hypit execution capabilities <vendor/model>` for fields and endpoint restrictions.");
  return lines.join("\n");
}

export async function executionEnvironmentsCommand(
  host: NodeExecutionHostClient,
  signal: AbortSignal,
): Promise<CliResult> {
  const environments = await host.environments(signal);
  const text = environments.length === 0
    ? "No Execution Environments available."
    : environments.map(env => `${env.id.padEnd(16)} ${env.kind.padEnd(10)} ${env.title}`).join("\n");
  return { value: environments, text };
}

export async function executionCommand(
  host: NodeExecutionHostClient, action: string, subject: string | undefined,
  options: {
    readonly environment?: string;
    readonly endpoint?: string;
    readonly protocol?: string;
    readonly expectedBinding?: string;
    readonly input?: string;
    readonly resources?: string;
    readonly invocation?: string;
    readonly output?: string;
    readonly resource?: string;
    readonly to?: string;
    readonly progress: boolean;
  },
  signal: AbortSignal,
): Promise<CliResult> {
  const environment = await host.environment(await host.selectEnvironment(options.environment, signal), signal);
  const lease = environment.connect();
  try {
    const { client } = lease;
    if (action === "doctor") {
      const findings = await environment.doctor!(subject, signal);
      return { value: { environment: environment.projection, findings },
        text: findings.map(({ severity, code, message }) => `${severity} ${code}  ${message}`).join("\n"),
        failed: findings.some(finding => finding.severity === "error") };
    }
    if (action === "capabilities") {
      const protocol = options.protocol?.trim();
      if (protocol !== undefined && !isCapabilityProtocolId(protocol)) {
        throw new CliUsageError(`Unknown execution protocol "${protocol}".`);
      }
      const all = await client.capabilities({ signal });
      if (subject !== undefined) {
        const found = all.find(entry => entry.descriptor.id === subject);
        if (found === undefined) {
          throw Object.assign(new Error(`Unknown capability "${subject}".`), {
            category: "not-found", code: "capability-not-found", owner: "execution",
          });
        }
        if (protocol !== undefined && found.descriptor.protocol !== protocol) {
          throw new CliUsageError(`Capability "${subject}" uses protocol "${found.descriptor.protocol}", not "${protocol}".`);
        }
        return { value: found, text: formatCapabilityDetail(found) };
      }
      const filtered = protocol === undefined ? all : all.filter(entry => entry.descriptor.protocol === protocol);
      return { value: filtered, text: formatCapabilitiesTable(filtered) };
    }
    if (action === "quote" || action === "submit") {
      if (subject === undefined || options.input === undefined) throw new CliUsageError(`execution ${action} requires a Capability and --input.`);
      if (options.input === "-" && options.resources === "-") throw new CliUsageError("Choose a file for either --input or --resources.");
      const request = {
        capability: subject,
        input: await readJsonInput(options.input) as JsonValue,
        ...(options.endpoint === undefined ? {} : { endpoint: options.endpoint }),
        ...(action === "submit" && options.expectedBinding !== undefined ? { expectedBinding: options.expectedBinding } : {}),
      };
      const files = options.resources === undefined ? [] : await resourceMap(options.resources);
      if (action === "quote") {
        const inputs = Object.fromEntries(files.map(({ name, mediaType, size, durationSeconds }) =>
          [name, { mediaType, size, ...(durationSeconds === undefined ? {} : { durationSeconds }) }]));
        const result = await client.quote(request, { inputs, signal });
        return { value: result, text: formatExecutionQuoteText(result), failed: result.kind === "unavailable" };
      }
      const inputs = Object.fromEntries(files.map(({ name, mediaType, size, file }) => [name,
        { mediaType, size, bytes: (async function* () { yield* createReadStream(file, { signal }); })() }]));
      const started = await client.start(request, { inputs, signal,
        ...(options.invocation === undefined ? {} : { invocation: options.invocation }) });
      return { value: started };
    }

    if (subject === undefined) throw new CliUsageError(`execution ${action} requires an Invocation id.`);
    const address = { environment: client.environment, invocation: subject };
    if (action === "cancel") return { value: await client.cancel(address) };
    if (action === "publication") {
      const publication = await client.publication(address);
      if (publication === undefined) throw new Error("Requested Publication is unavailable.");
      return { value: publication };
    }
    if (action === "resource") {
      if (options.output === undefined || options.resource === undefined || options.to === undefined) {
        throw new CliUsageError("execution resource requires --output, --resource and --to.");
      }
      const destination = resolve(options.to);
      const source = await client.openResource(address, options.output, options.resource);
      await writeNewFile(destination, source.bytes, signal);
      return { value: { path: destination }, text: destination };
    }
    if (action === "inspect") {
      const observation = await client.get(address);
      if (observation === undefined) throw new Error(`Unknown Invocation ${address.invocation}.`);
      return { value: observation };
    }
    let observation: InvocationObservation | undefined;
    let previous: string | undefined;
    for await (const current of client.observe(address, { signal })) {
      observation = current;
      if (["complete", "failed", "cancelled"].includes(current.phase)) break;
      const progress = current.progress ?? current.phase;
      if (options.progress && progress !== previous) process.stderr.write(`${progress}\n`);
      previous = progress;
    }
    if (observation === undefined || !["complete", "failed", "cancelled"].includes(observation.phase)) {
      throw new Error(`Execution observation stream for ${address.invocation} closed before reaching a terminal phase.`);
    }
    return { value: observation, failed: observation.phase !== "complete" };
  } finally {
    await lease.close();
    await environment.close();
  }
}
