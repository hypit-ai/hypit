import { createReadStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  AgentModelPreferences,
  ApplicationAccountPendingLogin,
  ApplicationAccountProjection,
  ApplicationExecutionDefaults,
} from "@hypit/application";
import {
  InvocationRejected,
  selectPublicationResources,
  type CapabilityConstraints,
  type ExecutionCapabilityProjection,
  type ExecutionClient,
  type ExecutionQuote,
  type FieldRestriction,
  type InvocationObservation,
  type JsonValue,
} from "@hypit/execution";
import { isCapabilityProtocolId, type FieldCondition, type ModelField } from "@hypit/execution/model";
import { mediaFileExtension, normalizeMediaType } from "@hypit/media";
import type { LocalHostClient } from "./client.js";
import { CliUsageError, readJsonInput, writeNewFile, type CliResult } from "./io.js";
import { openBrowser, readProof } from "./terminal.js";

export function formatAccountText(account: ApplicationAccountProjection): string {
  const lines: string[] = [account.status];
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
  if (account.mode === "managed") {
    lines.push("Mode: managed");
  }
  return lines.join("\n");
}

export async function authCommand(
  host: LocalHostClient, action: "status" | "login" | "logout",
  options: { readonly manual?: boolean; readonly noOpen?: boolean },
  signal: AbortSignal,
): Promise<CliResult> {
  if (action === "status") {
    const account = await host.request<ApplicationAccountProjection>("/api/application/account", { signal });
    return { value: account, text: formatAccountText(account) };
  }
  if (action === "logout") {
    const { account } = await host.request<{ readonly account: ApplicationAccountProjection }>(
      "/api/application/account/logout",
      { method: "POST", body: {}, signal },
    );
    return { value: account, text: formatAccountText(account) };
  }

  const current = await host.request<ApplicationAccountProjection>("/api/application/account", { signal });
  if (current.status === "signed-in" || current.status === "needs-refresh") {
    return { value: current, text: formatAccountText(current) };
  }

  const started = await host.request<{
    readonly attempt: ApplicationAccountPendingLogin;
    readonly account: ApplicationAccountProjection;
  }>("/api/application/account/login", {
    method: "POST",
    body: { ...(options.manual === true ? { manual: true } : {}) },
    signal,
  });
  const attempt = started.attempt;
  let latest = started.account;
  const input = new AbortController();
  try {
    process.stderr.write(`Open this URL to authorize Hypit:\n${attempt.authorizationUrl}\n`);
    if (!options.noOpen) openBrowser(attempt.authorizationUrl);
    let proof = readProof(AbortSignal.any([signal, input.signal])).then(
      value => ({ value }), error => ({ error }));
    while (latest.pendingLogin?.id === attempt.id) {
      const update = await Promise.race([proof, delay(400, undefined, { signal })]);
      if (update !== undefined && "error" in update) throw update.error;
      if (update !== undefined) {
        if (update.value) {
          const completed = await host.request<{ readonly account: ApplicationAccountProjection }>(
            "/api/application/account/login/complete",
            { method: "POST", body: { id: attempt.id, code: update.value }, signal },
          );
          latest = completed.account;
          break;
        }
        if (options.manual) throw new CliUsageError("Manual authorization requires code#state on stdin.");
        proof = new Promise(() => {});
      }
      latest = await host.request<ApplicationAccountProjection>("/api/application/account", { signal });
    }
    if (latest.status !== "signed-in" && latest.status !== "needs-refresh") {
      throw new Error(latest.lastError ?? "Hypit authorization failed.");
    }
    return { value: latest, text: formatAccountText(latest) };
  } finally {
    input.abort();
    if (latest.pendingLogin?.id === attempt.id) {
      await host.request("/api/application/account/login/cancel", {
        method: "POST",
        body: { id: attempt.id },
        signal: AbortSignal.timeout(2_000),
      }).catch(() => undefined);
    }
  }
}

async function parseResourceEntries(value: unknown, base: string) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new CliUsageError("Resource input must be a JSON object.");
  const allowedKeys = ["path", "mediaType", "durationSeconds", "width", "height", "frameRate"];
  return await Promise.all(Object.entries(value).map(async ([name, raw]) => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)
      || Object.keys(raw).some(key => !allowedKeys.includes(key))
      || typeof raw.path !== "string" || typeof raw.mediaType !== "string" || !raw.mediaType.includes("/")
      || (raw.durationSeconds !== undefined && (typeof raw.durationSeconds !== "number"
        || !Number.isFinite(raw.durationSeconds) || raw.durationSeconds <= 0))
      || (raw.width !== undefined && (typeof raw.width !== "number" || !Number.isSafeInteger(raw.width) || raw.width < 1))
      || (raw.height !== undefined && (typeof raw.height !== "number" || !Number.isSafeInteger(raw.height) || raw.height < 1))
      || (raw.frameRate !== undefined && (typeof raw.frameRate !== "number"
        || !Number.isFinite(raw.frameRate) || raw.frameRate <= 0))) {
      throw new CliUsageError(`Resource ${name} requires a file path and media type, with optional positive durationSeconds, width, height, and frameRate.`);
    }
    const file = resolve(base, raw.path);
    const info = await stat(file);
    if (!info.isFile()) throw new CliUsageError(`Resource ${name} must be a regular file.`);
    return {
      name, file, mediaType: raw.mediaType, size: info.size,
      ...(raw.durationSeconds === undefined ? {} : { durationSeconds: raw.durationSeconds as number }),
      ...(raw.width === undefined ? {} : { width: raw.width as number }),
      ...(raw.height === undefined ? {} : { height: raw.height as number }),
      ...(raw.frameRate === undefined ? {} : { frameRate: raw.frameRate as number }),
    };
  }));
}

async function resourceMap(path: string) {
  const value = await readJsonInput(path);
  const base = path === "-" ? process.cwd() : dirname(resolve(path));
  return await parseResourceEntries(value, base);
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
    : offer?.kind === "rates"
      ? [
          ...offer.rates.slice(0, 1).map(rate => `${money(rate)} per ${rate.per}`),
          ...(offer.depends.length > 0 ? [`Depends on: ${offer.depends.join(", ")}`] : []),
        ]
      : [];
  if (result.kind === "unavailable" && result.reference) {
    price.unshift(`Public reference (${result.reference.freshness}) · ${result.reference.updatedAt}`);
  }
  const details = result.kind === "unavailable"
    ? [result.reason, ...(result.action === "sign-in" ? ["Run `hypit auth login` to sign in."] : [])]
    : [...result.notes, `Binding: ${result.binding}`];
  return [
    result.capability,
    ...price,
    ...details,
  ].join("\n");
}

function formatCondition(condition: FieldCondition): string {
  const head = condition.equals !== undefined
    ? `${condition.field}=${JSON.stringify(condition.equals)}`
    : condition.in !== undefined
      ? `${condition.field} in [${condition.in.map(v => JSON.stringify(v)).join(", ")}]`
      : condition.field;
  return condition.and && condition.and.length > 0
    ? [head, ...condition.and.map(formatCondition)].join(" && ")
    : head;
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
  const { descriptor, support } = entry;
  const supportText = support.status === "available"
    ? "available"
    : `${support.status}: ${support.reason}`;
  const lines = [
    `${descriptor.id}  (${descriptor.title} · ${descriptor.protocol} · ${descriptor.status})`,
    `Support: ${supportText}`,
  ];
  if (support.status === "available") {
    for (const restriction of support.restrictions) lines.push(formatRestriction(restriction));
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
      const support = entry.support.status;
      const modeField = entry.descriptor.authoring.find(field => field.name === "mode" && field.kind === "choice");
      const modes = modeField?.choices?.length ? `[${modeField.choices.join("|")}]` : "-";
      lines.push(`  ${entry.descriptor.id.padEnd(36)} ${entry.descriptor.status.padEnd(10)} ${support.padEnd(12)} ${modes.padEnd(32)} ${entry.descriptor.title}`);
    }
  }
  lines.push("", "Use `hypit execution catalog <vendor/model>` for fields and live restrictions.");
  return lines.join("\n");
}

function isTerminalPhase(phase: string): boolean {
  return phase === "complete" || phase === "failed" || phase === "cancelled";
}

async function waitForTerminalObservation(
  client: ExecutionClient,
  invocation: string,
  showProgress: boolean,
  signal: AbortSignal,
): Promise<InvocationObservation> {
  let observation: InvocationObservation | undefined;
  let previous: string | undefined;
  for await (const current of client.observe(invocation, { signal })) {
    observation = current;
    if (isTerminalPhase(current.phase)) break;
    const progress = current.progress ?? current.phase;
    if (showProgress && progress !== previous) process.stderr.write(`${progress}\n`);
    previous = progress;
  }
  if (observation === undefined || !isTerminalPhase(observation.phase)) {
    throw new Error(`Execution observation stream for ${invocation} closed before reaching a terminal phase.`);
  }
  return observation;
}

function collectExtension(mediaType: string, sourcePath: string): string {
  const known = mediaFileExtension(mediaType);
  if (known !== undefined) return known;
  if (mediaType === "text/plain") return "txt";
  const raw = extname(sourcePath).slice(1).toLowerCase();
  if (/^[a-z0-9]{1,12}$/u.test(raw)) return raw;
  return "bin";
}

function safeCollectStem(name: string, extension: string): string {
  const withoutExt = name.toLowerCase().endsWith(`.${extension}`) ? name.slice(0, -(extension.length + 1)) : name;
  const cleaned = withoutExt.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^[._-]+|[._-]+$/gu, "");
  const base = cleaned.length > 0 ? cleaned : "output";
  return (/^[A-Za-z0-9]/u.test(base) ? base : `output-${base}`).slice(0, 96);
}

export async function executionCommand(
  host: LocalHostClient, action: string, subject: string | undefined,
  options: {
    readonly protocol?: string;
    readonly expectedBinding?: string;
    readonly input?: string;
    readonly inputValue?: JsonValue;
    readonly resources?: string;
    readonly resourcesValue?: Readonly<Record<string, unknown>>;
    readonly invocation?: string;
    readonly output?: string;
    readonly resource?: string;
    readonly to?: string;
    readonly wait?: boolean;
    readonly keep?: boolean;
    readonly progress: boolean;
  },
  signal: AbortSignal,
): Promise<CliResult> {
  const runtime = host.executionRuntime();
  const lease = runtime.connect();
  try {
    const { client } = lease;
    if (action === "doctor") {
      const findings = await runtime.doctor!(subject, signal);
      return { value: { findings },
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
      if (subject === undefined || (options.input === undefined && options.inputValue === undefined)) {
        throw new CliUsageError(`execution ${action} requires a Capability and input.`);
      }
      if (options.input === "-" && options.resources === "-") throw new CliUsageError("Choose a file for either --input or --resources.");
      const resolvedInput = options.inputValue !== undefined
        ? options.inputValue
        : await readJsonInput(options.input!) as JsonValue;
      const request = {
        capability: subject,
        input: resolvedInput,
        ...(action === "submit" && options.expectedBinding !== undefined ? { expectedBinding: options.expectedBinding } : {}),
      };
      const files = options.resourcesValue !== undefined
        ? await parseResourceEntries(options.resourcesValue, process.cwd())
        : options.resources === undefined
          ? []
          : await resourceMap(options.resources);
      if (action === "quote") {
        const inputs = Object.fromEntries(files.map(({ name, mediaType, size, durationSeconds, width, height, frameRate }) => [
          name,
          {
            mediaType,
            size,
            ...(durationSeconds === undefined ? {} : { durationSeconds }),
            ...(width === undefined ? {} : { width }),
            ...(height === undefined ? {} : { height }),
            ...(frameRate === undefined ? {} : { frameRate }),
          },
        ]));
        const result = await client.quote(request, { inputs, signal });
        return { value: result, text: formatExecutionQuoteText(result), failed: result.kind === "unavailable" };
      }
      const inputs = Object.fromEntries(files.map(({ name, mediaType, size, file }) => [name,
        { mediaType, size, bytes: (async function* () { yield* createReadStream(file, { signal }); })() }]));
      const started = await client.start(request, { inputs, signal,
        ...(options.invocation === undefined ? {} : { invocation: options.invocation }) });
      return { value: { invocation: started }, text: started };
    }

    if (subject === undefined) throw new CliUsageError(`execution ${action} requires an Invocation id.`);
    const invocation = subject;
    if (action === "cancel") return { value: await client.cancel(invocation) };
    if (action === "publication") {
      const publication = await client.publication(invocation);
      if (publication === undefined) {
        throw Object.assign(new Error("Requested Publication is unavailable."), {
          category: "not-found", code: "publication-unavailable", owner: "execution",
        });
      }
      return { value: publication };
    }
    if (action === "collect") {
      const rawTo = options.to?.trim();
      if (!rawTo) {
        throw new CliUsageError("execution collect requires --to <file|dir>.");
      }
      let observation = await client.get(invocation);
      if (observation === undefined) {
        throw Object.assign(new Error(`Unknown Invocation ${invocation}.`), {
          category: "not-found", code: "invocation-unavailable", owner: "execution",
        });
      }
      if (!isTerminalPhase(observation.phase)) {
        if (options.wait === true) {
          observation = await waitForTerminalObservation(client, invocation, options.progress, signal);
        } else {
          throw Object.assign(
            new Error(`Invocation ${invocation} is still in ${observation.phase} phase. Pass --wait to wait for completion.`),
            { category: "conflict", code: "invocation-not-ready", owner: "execution" },
          );
        }
      }
      if (observation.phase === "failed") {
        throw Object.assign(
          new InvocationRejected(observation.failure?.message ?? `Invocation ${invocation} failed.`),
          { category: "rejected", code: observation.failure?.code ?? "invocation-failed", owner: "execution" },
        );
      }
      if (observation.phase === "cancelled") {
        throw Object.assign(new Error(`Invocation ${invocation} was cancelled.`), {
          category: "conflict", code: "invocation-cancelled", owner: "execution",
        });
      }
      if (observation.handoff === "released") {
        throw Object.assign(new Error(`Publication for Invocation ${invocation} has already been released.`), {
          category: "not-found", code: "publication-released", owner: "execution",
        });
      }
      if (observation.handoff === "expired") {
        throw Object.assign(new Error(`Publication for Invocation ${invocation} has expired from the Delivery Spool.`), {
          category: "not-found", code: "publication-expired", owner: "execution",
        });
      }
      const publication = await client.publication(invocation);
      if (publication === undefined) {
        throw Object.assign(new Error(`Publication for Invocation ${invocation} is unavailable.`), {
          category: "not-found", code: "publication-unavailable", owner: "execution",
        });
      }

      const filterOutput = options.output?.trim() || undefined;
      const filterResource = options.resource?.trim() || undefined;
      const selected = selectPublicationResources(publication, {
        ...(filterOutput === undefined ? {} : { output: filterOutput }),
        ...(filterResource === undefined ? {} : { resource: filterResource }),
      }).map(item => ({
        output: item.output,
        resource: item.resource,
        mediaType: normalizeMediaType(item.mediaType),
        sourcePath: item.path,
      }));
      const resolvedTo = resolve(rawTo);
      const explicitDir = rawTo.endsWith("/") || rawTo.endsWith("\\");
      const targetInfo = await stat(resolvedTo).catch(() => undefined);
      const directoryMode = targetInfo?.isDirectory() === true || explicitDir || selected.length > 1;
      if (directoryMode && targetInfo !== undefined && !targetInfo.isDirectory()) {
        throw new CliUsageError(
          `Cannot collect ${selected.length === 1 ? "into" : `${selected.length} resources into`} existing file ${resolvedTo}; pass a directory path to --to.`,
        );
      }
      if (directoryMode) {
        await mkdir(resolvedTo, { recursive: true });
      } else {
        await mkdir(dirname(resolvedTo), { recursive: true });
      }

      const usedNames = new Set<string>();
      const planned = selected.map((item) => {
        if (!directoryMode) {
          return { ...item, destination: resolvedTo };
        }
        const extension = collectExtension(item.mediaType, item.sourcePath);
        const baseStem = safeCollectStem(item.resource, extension);
        let fileName = `${baseStem}.${extension}`;
        for (let suffix = 2; usedNames.has(fileName.toLowerCase()); suffix += 1) {
          fileName = `${baseStem}-${suffix}.${extension}`;
        }
        usedNames.add(fileName.toLowerCase());
        return { ...item, destination: join(resolvedTo, fileName) };
      });

      const files: Array<{
        readonly output: string;
        readonly resource: string;
        readonly mediaType: string;
        readonly size: number;
        readonly path: string;
      }> = [];
      for (const item of planned) {
        signal.throwIfAborted();
        const source = await client.openResource(invocation, item.output, item.resource);
        try {
          await writeNewFile(item.destination, source.bytes, signal);
        } catch (error) {
          if (error !== null && typeof error === "object" && "code" in error && error.code === "EEXIST") {
            throw Object.assign(new Error(`Destination file already exists: ${item.destination}`), {
              category: "conflict", code: "destination-exists", owner: "cli",
            });
          }
          throw error;
        } finally {
          source.close?.();
        }
        const written = await stat(item.destination);
        files.push({
          output: item.output,
          resource: item.resource,
          mediaType: item.mediaType,
          size: written.size,
          path: item.destination,
        });
      }

      const released = options.keep === true ? false : await client.release(invocation).catch(() => false);
      return {
        value: {
          invocation,
          capability: publication.capability,
          publishedAt: publication.publishedAt,
          released,
          files,
        },
        text: files.map(file => file.path).join("\n"),
      };
    }
    if (action === "inspect") {
      const observation = await client.get(invocation);
      if (observation === undefined) {
        throw Object.assign(new Error(`Unknown Invocation ${invocation}.`), {
          category: "not-found", code: "invocation-unavailable", owner: "execution",
        });
      }
      return { value: observation };
    }
    const observation = await waitForTerminalObservation(client, invocation, options.progress, signal);
    return { value: observation, failed: observation.phase !== "complete" };
  } finally {
    await lease.close();
    await runtime.close();
  }
}
