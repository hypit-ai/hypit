#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs, type ParseArgsOptionDescriptor } from "node:util";
import { InvocationIdentityConflict, InvocationRejected } from "@hypit/execution";
import { ExecutionHostError } from "@hypit/execution/node";
import { exitStatus, hypitError } from "@hypit/project";
import {
  ALL_ACTIONS,
  createActionContext,
  executeAction,
  findActionByCli,
  type ActionDefinition,
  type ActionResult,
  type JsonSchema,
} from "./actions/index.js";
import { LocalHostError, stopLocalHost } from "./cli/client.js";
import { authCommand } from "./cli/execution.js";
import { CliUsageError, readJsonInput } from "./cli/io.js";
import { localServiceEndpointPath, readLocalServiceEndpoint } from "./local-endpoint.js";
import { runMcpCli } from "./mcp/run.js";

function camelToKebab(name: string): string {
  return name.replace(/[A-Z]/gu, match => "-" + match.toLowerCase());
}

async function readTextInput(path: string): Promise<string> {
  try {
    if (path !== "-") return await readFile(path, "utf8");
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of process.stdin) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += buf.length;
      if (length > 1024 * 1024) throw new CliUsageError("Input exceeds one megabyte.");
      chunks.push(buf);
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch (error) {
    if (error instanceof CliUsageError) throw error;
    throw new CliUsageError(`Could not read text input from ${path === "-" ? "stdin" : path}.`, { cause: error });
  }
}

function schemaTypeKind(prop: JsonSchema): "boolean" | "integer" | "number" | "time" | "array" | "object" | "string" {
  if (prop.type === "boolean") return "boolean";
  if (prop.type === "integer") return "integer";
  if (prop.type === "number") return "number";
  if (prop.type === "array") return "array";
  if (prop.type === "object") return "object";
  if (Array.isArray(prop.anyOf)) {
    const branches = prop.anyOf as readonly JsonSchema[];
    const hasNull = branches.some(b => b.type === "null");
    const nonNull = branches.filter(b => b.type !== "null");
    if (hasNull && nonNull.length === 1) return schemaTypeKind(nonNull[0]!);
    if (branches.some(b => b.type === "number") && branches.some(b => b.type === "string")) return "time";
    if (branches.some(b => b.type === "array")) return "array";
    if (nonNull.length > 0 && nonNull.every(b => b.type === "object")) return "object";
  }
  return "string";
}

function formatRootUsage(): string {
  const byGroup = new Map<string, ActionDefinition[]>();
  for (const action of ALL_ACTIONS) {
    const list = byGroup.get(action.cli.group) ?? [];
    list.push(action);
    byGroup.set(action.cli.group, list);
  }
  const lines: string[] = [
    "Usage: hypit <group> <action> [args] [options]",
    "",
    "Daemon, Auth & MCP Transport:",
    "  host start [--port <port>] [--endpoint-file <path>] [--execution-endpoint-file <path>]",
    "  host stop [--force] [--endpoint-file <path>]",
    "  execution start [--port <port>] [--data-root <dir>] [--concurrency <n>] [--endpoint-file <path>]",
    "  auth login [--environment <id>] [--manual] [--no-open]",
    "  mcp [--profile full|core] [--tiers core,paid,destructive,code] [--endpoint-file <path>]",
    "",
    "Unified Actions (identical semantics in CLI and MCP):",
  ];
  for (const [group, actions] of byGroup) {
    lines.push(`  ${group}:`);
    for (const action of actions) {
      const pos = action.cli.positional === undefined ? "" : ` <${action.cli.positional}>`;
      const inputFlag = action.cli.jsonInputField !== undefined ? " --input <json|->" : "";
      const fileFlag = action.cli.textFileField !== undefined ? " --file <path|->" : "";
      const tierTag = action.tier === "core" ? "" : ` [${action.tier}]`;
      lines.push(`    ${group} ${action.cli.action}${pos}${inputFlag}${fileFlag}${tierTag}`);
    }
  }
  lines.push(
    "",
    "Global options: --json, --schema (on any action), --endpoint-file <path>, --execution-endpoint-file <path>, -h/--help, -v/--version.",
    "Run `hypit <group> --help` or `hypit <group> <action> --help` for full flags and descriptions.",
  );
  return lines.join("\n") + "\n";
}

function formatGroupUsage(group: string): string {
  const actions = ALL_ACTIONS.filter(a => a.cli.group === group);
  const lines = [`Usage: hypit ${group} <action> [options]`, ""];
  if (group === "host") {
    lines.push("  start  Start local ApplicationHost daemon", "  stop   Stop local ApplicationHost daemon");
  } else if (group === "execution") {
    lines.push("  start  Start standalone local ExecutionHost daemon");
  } else if (group === "auth") {
    lines.push("  login  Interactive OAuth browser or manual login");
  }
  for (const action of actions) {
    const pos = action.cli.positional === undefined ? "" : ` <${action.cli.positional}>`;
    lines.push(`  ${action.cli.action}${pos}`);
    lines.push(`    ${action.description}`);
  }
  lines.push("", `Run \`hypit ${group} <action> --help\` or \`--schema\` for exact input schema.`);
  return lines.join("\n") + "\n";
}

function formatActionUsage(action: ActionDefinition): string {
  const props = (action.inputSchema.properties as Readonly<Record<string, JsonSchema>> | undefined) ?? {};
  const required = new Set((action.inputSchema.required as readonly string[] | undefined) ?? []);
  const pos = action.cli.positional === undefined ? "" : ` [${action.cli.positional}]`;
  const lines: string[] = [
    `Usage: hypit ${action.cli.group} ${action.cli.action}${pos} [options]`,
    `MCP tool: ${action.mcpName}  (tier: ${action.tier})`,
    "",
    action.description,
    "",
    "Options:",
  ];
  for (const [key, schema] of Object.entries(props)) {
    const flag = `--${camelToKebab(key)}`;
    const kind = schemaTypeKind(schema);
    const reqMark = required.has(key) ? " (required)" : "";
    const enumNote = Array.isArray(schema.enum) ? ` [${schema.enum.join("|")}]` : "";
    const desc = typeof schema.description === "string" ? `  ${schema.description}` : "";
    const valueHint = kind === "boolean" ? ` / --no-${camelToKebab(key)}` : ` <${kind}>`;
    lines.push(`  ${flag}${valueHint}${enumNote}${reqMark}${desc}`);
  }
  if (action.cli.jsonInputField !== undefined) {
    lines.push(`  --input <file|->  Read JSON for "${action.cli.jsonInputField}" (file path or stdin "-")`);
  } else {
    lines.push("  --input <file|->  Read full JSON input object (file path or stdin \"-\")");
  }
  if (action.cli.textFileField !== undefined) {
    lines.push(`  --file <path|->   Read UTF-8 text file into "${action.cli.textFileField}"`);
  }
  lines.push(
    "  --schema          Print exact closed JSON Schema for this action",
    "  --json            Emit machine-readable JSON output",
    "  --endpoint-file   Explicit local ApplicationHost endpoint file",
    "  -h, --help        Show this help",
  );
  return lines.join("\n") + "\n";
}

function parseScalarValue(raw: string, schema: JsonSchema, flagName: string): unknown {
  const kind = schemaTypeKind(schema);
  if (raw === "null" && Array.isArray(schema.anyOf) && (schema.anyOf as readonly JsonSchema[]).some(b => b.type === "null")) {
    return null;
  }
  if (kind === "integer") {
    const n = Number(raw);
    if (!Number.isSafeInteger(n)) throw new CliUsageError(`${flagName} must be an integer (got "${raw}").`);
    return n;
  }
  if (kind === "number") {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new CliUsageError(`${flagName} must be a finite number (got "${raw}").`);
    return n;
  }
  if (kind === "time") {
    const trimmed = raw.trim();
    if (/^-?\d+(?:\.\d+)?$/u.test(trimmed)) return Number(trimmed);
    return trimmed;
  }
  return raw;
}

async function parseJsonOrFile(raw: string, flagName: string): Promise<unknown> {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed);
    } catch (error) {
      throw new CliUsageError(`${flagName} contains invalid JSON.`, { cause: error });
    }
  }
  return await readJsonInput(raw);
}

function buildActionParseOptions(action: ActionDefinition): Record<string, ParseArgsOptionDescriptor> {
  const options: Record<string, ParseArgsOptionDescriptor> = {
    help: { type: "boolean", short: "h" },
    json: { type: "boolean" },
    schema: { type: "boolean" },
    input: { type: "string" },
    "endpoint-file": { type: "string" },
    "execution-endpoint-file": { type: "string" },
  };
  if (action.cli.textFileField !== undefined) {
    options.file = { type: "string" };
  }
  const props = (action.inputSchema.properties as Readonly<Record<string, JsonSchema>> | undefined) ?? {};
  for (const [key, schema] of Object.entries(props)) {
    const flag = camelToKebab(key);
    const kind = schemaTypeKind(schema);
    if (kind === "boolean") {
      options[flag] = { type: "boolean" };
      options[`no-${flag}`] = { type: "boolean" };
    } else if (!Object.hasOwn(options, flag)) {
      options[flag] = { type: "string" };
    }
  }
  return options;
}

function hasTopLevelJsonFlag(argv: readonly string[]): boolean {
  for (const token of argv) {
    if (token === "--") return false;
    if (token === "--json") return true;
  }
  return false;
}

async function runDaemonStartOrStop(
  group: "host" | "execution",
  action: "start" | "stop",
  rest: readonly string[],
  emit: (result: ActionResult, json: boolean) => void,
): Promise<boolean> {
  const options: Record<string, ParseArgsOptionDescriptor> = {
    help: { type: "boolean", short: "h" },
    json: { type: "boolean" },
    "endpoint-file": { type: "string" },
    ...(action === "stop" ? { force: { type: "boolean" } } : {
      port: { type: "string" },
      "hypihub-credential-slot": { type: "string" },
      "hypihub-client-id": { type: "string" },
      "hypihub-scopes": { type: "string" },
      ...(group === "host"
        ? { "execution-endpoint-file": { type: "string" } }
        : { "data-root": { type: "string" }, concurrency: { type: "string" } }),
    }),
  };
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({ args: [...rest], options, allowPositionals: false, strict: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && typeof error.code === "string" && error.code.startsWith("ERR_PARSE_ARGS_")) {
      throw new CliUsageError(error.message);
    }
    throw error;
  }
  const values = parsed.values as Record<string, string | boolean | undefined>;
  const json = values.json === true;
  if (values.help === true) {
    process.stdout.write(formatGroupUsage(group));
    return json;
  }
  const str = (k: string) => (typeof values[k] === "string" ? (values[k] as string) : undefined);
  const endpointFile = str("endpoint-file");
  const endpoint = endpointFile === undefined ? {} : { path: resolve(endpointFile) };

  if (action === "stop") {
    const interruption = new AbortController();
    const interrupt = () => interruption.abort(new Error("Interrupted."));
    process.once("SIGINT", interrupt);
    try {
      const stopped = await stopLocalHost({ ...endpoint, force: values.force === true }, interruption.signal);
      emit(
        stopped === undefined
          ? { value: { status: "stopped" }, text: "Hypit Host is already stopped." }
          : {
              value: { status: "stopped", instance: stopped.instance, release: stopped.release, process: stopped.process },
              text: `Stopped Hypit Host (release ${stopped.release} · process ${stopped.process}).`,
            },
        json,
      );
    } finally {
      process.off("SIGINT", interrupt);
    }
    return json;
  }

  const service = group === "host" ? "application" : "execution";
  const label = service === "application" ? "Hypit Host" : "Execution Host";
  const rawPort = str("port");
  const port = rawPort === undefined ? undefined : Number(rawPort);
  if (port !== undefined && (!Number.isSafeInteger(port) || port < 0 || port > 65535)) {
    throw new CliUsageError("--port must be an integer from 0 to 65535.");
  }
  const dataRoot = str("data-root");
  const rawConcurrency = str("concurrency");
  const accountConcurrency = rawConcurrency === undefined ? undefined : Number(rawConcurrency);
  if (accountConcurrency !== undefined && (!Number.isSafeInteger(accountConcurrency) || accountConcurrency < 1)) {
    throw new CliUsageError("--concurrency must be a positive integer.");
  }
  const credentialSlot = str("hypihub-credential-slot");
  const clientId = str("hypihub-client-id");
  const scopes = str("hypihub-scopes")?.trim().split(/\s+/u).filter(Boolean);
  const oauth = {
    ...(credentialSlot === undefined ? {} : { id: credentialSlot }),
    ...(clientId === undefined ? {} : { clientId }),
    ...(scopes === undefined ? {} : { scopes }),
  };
  const executionEndpointFile = str("execution-endpoint-file");

  let watch: ReturnType<typeof setInterval> | undefined;
  let detachSignals: (() => void) | undefined;
  const onShutdown = () => {
    if (watch !== undefined) {
      clearInterval(watch);
      watch = undefined;
    }
    detachSignals?.();
  };

  const started = service === "execution"
    ? await (await import("./local-execution.js")).startLocalExecution({
        ...endpoint,
        port: port ?? 0,
        ...(dataRoot === undefined ? {} : { dataRoot: resolve(dataRoot) }),
        ...(accountConcurrency === undefined ? {} : { accountConcurrency }),
        ...(Object.keys(oauth).length > 0 ? { oauth } : {}),
      })
    : await (await import("./local-application.js")).startLocalApplication({
        ...endpoint,
        ...(port === undefined ? {} : { port }),
        ...(executionEndpointFile === undefined ? {} : { executionEndpointFile: resolve(executionEndpointFile) }),
        ...(Object.keys(oauth).length > 0 ? { oauth } : {}),
        onShutdown,
      });

  const close = started.close;
  if (close !== undefined) {
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      onShutdown();
      void close().catch(error => {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    detachSignals = () => {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
    };
    const managedHost = process.env.HYPIT_HOST_MANAGED === "1"
      || process.env.HYPIT_DEPLOYMENT?.trim().toLowerCase() === "remote";
    if (service === "application" && endpoint.path !== undefined && !managedHost) {
      const instance = started.endpoint.instance;
      watch = setInterval(() => {
        void readLocalServiceEndpoint(service, endpoint).then(current => {
          if (current?.instance === instance) return;
          shutdown();
        });
      }, 1_000);
      watch.unref();
    }
  }

  const endpointPath = localServiceEndpointPath(service, endpoint);
  emit({
    value: {
      origin: started.endpoint.origin,
      ...(started.endpoint.socket === undefined ? {} : { socket: started.endpoint.socket }),
      path: endpointPath,
      ...(started.endpoint.home === undefined ? {} : { home: started.endpoint.home }),
    },
    text: [
      `${label} ${started.endpoint.socket ?? started.endpoint.origin}`,
      `http ${started.endpoint.origin}`,
      endpointPath,
      ...(started.endpoint.home === undefined ? [] : [started.endpoint.home]),
    ].join("\n"),
  }, json);
  return json;
}

async function runAuthLogin(
  rest: readonly string[],
  emit: (result: ActionResult, json: boolean) => void,
): Promise<boolean> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...rest],
      options: {
        help: { type: "boolean", short: "h" },
        json: { type: "boolean" },
        environment: { type: "string" },
        manual: { type: "boolean" },
        "no-open": { type: "boolean" },
        "endpoint-file": { type: "string" },
        "execution-endpoint-file": { type: "string" },
      },
      allowPositionals: false,
      strict: true,
    });
  } catch (error) {
    if (error instanceof Error && "code" in error && typeof error.code === "string" && error.code.startsWith("ERR_PARSE_ARGS_")) {
      throw new CliUsageError(error.message);
    }
    throw error;
  }
  const values = parsed.values as Record<string, string | boolean | undefined>;
  const json = values.json === true;
  if (values.help === true) {
    process.stdout.write(formatGroupUsage("auth"));
    return json;
  }
  const str = (k: string) => (typeof values[k] === "string" ? (values[k] as string) : undefined);
  const endpointFile = str("endpoint-file");
  const executionEndpointFile = str("execution-endpoint-file");
  const environment = str("environment");

  const interruption = new AbortController();
  const interrupt = () => interruption.abort(new Error("Interrupted."));
  process.once("SIGINT", interrupt);
  try {
    const ctx = createActionContext({
      signal: interruption.signal,
      mode: "cli",
      historyKey: "cli",
      progress: !json && process.stderr.isTTY === true,
      ...(endpointFile === undefined ? {} : { endpoint: { path: resolve(endpointFile) } }),
      ...(executionEndpointFile === undefined ? {} : { executionEndpointFile: resolve(executionEndpointFile) }),
    });
    const { host, accountHost } = await ctx.connectExecution();
    const res = await authCommand(host, "login", {
      ...(environment === undefined ? {} : { environment }),
      manual: values.manual === true,
      noOpen: values["no-open"] === true,
      ...(accountHost !== undefined && environment === undefined ? { accountHost } : {}),
    }, interruption.signal);
    emit(res, json);
  } finally {
    process.off("SIGINT", interrupt);
  }
  return json;
}

async function main(argv: readonly string[]): Promise<void> {
  const emit = (result: ActionResult, json: boolean) => {
    process.stdout.write((!json && result.text !== undefined ? result.text : JSON.stringify(result.value, null, 2)) + "\n");
    if (result.cliExitCode !== undefined) process.exitCode = result.cliExitCode;
    else if (result.failed) process.exitCode = 1;
  };

  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-v")) {
    const { hypitRelease } = await import("./release.js");
    process.stdout.write(hypitRelease + "\n");
    return;
  }

  const [group, maybeAction, ...tail] = argv;
  if (group === undefined || group === "help" || group === "--help" || group === "-h") {
    process.stdout.write(formatRootUsage());
    return;
  }

  if (group === "mcp") {
    await runMcpCli(argv.slice(1));
    return;
  }

  // Group-level help (`hypit <group> --help` or `hypit <group>`)
  const knownGroups = new Set<string>([...ALL_ACTIONS.map(a => a.cli.group), "host", "execution", "auth"]);
  if (!knownGroups.has(group)) {
    throw new CliUsageError(`Unknown Hypit command group "${group}". Run hypit --help.`);
  }
  if (maybeAction === undefined || maybeAction === "--help" || maybeAction === "-h" || maybeAction === "help") {
    process.stdout.write(formatGroupUsage(group));
    return;
  }

  // Local daemon / interactive commands
  if (group === "host" && (maybeAction === "start" || maybeAction === "stop")) {
    await runDaemonStartOrStop("host", maybeAction, tail, emit);
    return;
  }
  if (group === "execution" && maybeAction === "start") {
    await runDaemonStartOrStop("execution", "start", tail, emit);
    return;
  }
  if (group === "auth" && maybeAction === "login") {
    await runAuthLogin(tail, emit);
    return;
  }

  // Unified Action Catalog projection
  const action = findActionByCli(group, maybeAction);
  if (action === undefined) {
    throw new CliUsageError(`Unknown command "hypit ${group} ${maybeAction}". Run hypit ${group} --help.`);
  }

  const parseOptions = buildActionParseOptions(action);
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: tail,
      options: parseOptions,
      allowPositionals: action.cli.positional !== undefined,
      strict: true,
    });
  } catch (error) {
    if (error instanceof Error && "code" in error && typeof error.code === "string" && error.code.startsWith("ERR_PARSE_ARGS_")) {
      throw new CliUsageError(error.message);
    }
    throw error;
  }

  const values = parsed.values as Record<string, string | boolean | undefined>;
  const positionals = parsed.positionals;
  const json = values.json === true;

  if (values.help === true) {
    process.stdout.write(formatActionUsage(action));
    return;
  }
  if (values.schema === true) {
    emit({ value: action.inputSchema }, true);
    return;
  }
  if (positionals.length > (action.cli.positional !== undefined ? 1 : 0)) {
    throw new CliUsageError("Unexpected positional argument.");
  }

  const props = (action.inputSchema.properties as Readonly<Record<string, JsonSchema>> | undefined) ?? {};
  const payload: Record<string, unknown> = {};

  // 1. Optional `--input <file|->` JSON
  if (typeof values.input === "string") {
    const rawJson = await parseJsonOrFile(values.input, "--input");
    const targetField = action.cli.jsonInputField;
    if (targetField === "operations") {
      if (Array.isArray(rawJson)) {
        payload.operations = rawJson;
      } else if (rawJson !== null && typeof rawJson === "object") {
        const obj = rawJson as Record<string, unknown>;
        if (Array.isArray(obj.operations)) {
          Object.assign(payload, obj);
        } else if (typeof obj.kind === "string") {
          payload.operations = [obj];
        } else {
          throw new CliUsageError('--input must be an operation object, an operations array, or { operations: [...] }.');
        }
      } else {
        throw new CliUsageError("--input must be a JSON object or array.");
      }
    } else if (targetField !== undefined) {
      payload[targetField] = rawJson;
    } else if (rawJson !== null && typeof rawJson === "object" && !Array.isArray(rawJson)) {
      Object.assign(payload, rawJson as Record<string, unknown>);
    } else {
      throw new CliUsageError("--input must be a JSON object.");
    }
  }

  // 2. Optional `--file <path|->` UTF-8 text (e.g. `component write`)
  if (action.cli.textFileField !== undefined && typeof values.file === "string") {
    payload[action.cli.textFileField] = await readTextInput(values.file);
  }

  // 3. Optional positional argument
  if (action.cli.positional !== undefined && positionals[0] !== undefined) {
    const field = action.cli.positional;
    const schema = props[field];
    payload[field] = schema === undefined ? positionals[0] : parseScalarValue(positionals[0], schema, field);
  }

  // 4. Schema-driven flags (explicit flags override `--input` defaults)
  for (const [key, schema] of Object.entries(props)) {
    const flag = camelToKebab(key);
    const kind = schemaTypeKind(schema);
    if (kind === "boolean") {
      const posFlag = values[flag] === true;
      const negFlag = values[`no-${flag}`] === true;
      if (posFlag && negFlag) throw new CliUsageError(`Cannot combine --${flag} and --no-${flag}.`);
      if (posFlag) payload[key] = true;
      else if (negFlag) payload[key] = false;
      continue;
    }
    if (flag === "input" && action.cli.jsonInputField === "input") continue;
    const raw = values[flag];
    if (typeof raw !== "string") continue;
    if (kind === "object") {
      payload[key] = await parseJsonOrFile(raw, `--${flag}`);
    } else if (kind === "array") {
      const trimmed = raw.trim();
      if (trimmed.startsWith("[")) {
        payload[key] = await parseJsonOrFile(trimmed, `--${flag}`);
      } else {
        const itemSchema = schema.items as JsonSchema | undefined;
        const itemKind = itemSchema === undefined ? "string" : schemaTypeKind(itemSchema);
        if (itemKind === "object") {
          payload[key] = await parseJsonOrFile(raw, `--${flag}`);
        } else {
          payload[key] = trimmed.split(",").map(t => t.trim()).filter(Boolean)
            .map(token => itemSchema === undefined ? token : parseScalarValue(token, itemSchema, `--${flag}`));
        }
      }
    } else {
      payload[key] = parseScalarValue(raw, schema, `--${flag}`);
    }
  }

  const endpointFile = typeof values["endpoint-file"] === "string" ? values["endpoint-file"] : undefined;
  const executionEndpointFile = typeof values["execution-endpoint-file"] === "string" ? values["execution-endpoint-file"] : undefined;

  const interruption = new AbortController();
  const interrupt = () => interruption.abort(new Error("Interrupted."));
  process.once("SIGINT", interrupt);
  try {
    const ctx = createActionContext({
      signal: interruption.signal,
      mode: "cli",
      historyKey: "cli",
      progress: !json && process.stderr.isTTY === true,
      ...(endpointFile === undefined ? {} : { endpoint: { path: resolve(endpointFile) } }),
      ...(executionEndpointFile === undefined ? {} : { executionEndpointFile: resolve(executionEndpointFile) }),
    });
    const result = await executeAction(action, ctx, payload);
    emit(result, json);
  } catch (error) {
    interruption.signal.throwIfAborted();
    throw error;
  } finally {
    process.off("SIGINT", interrupt);
  }
}

const argv = process.argv.slice(2);
const emitJsonError = hasTopLevelJsonFlag(argv);

main(argv).catch(error => {
  if (error instanceof Error && error.message === "Interrupted.") {
    if (emitJsonError) process.stdout.write(JSON.stringify({ error: "Interrupted." }) + "\n");
    else process.stderr.write("hypit: Interrupted.\n");
    process.exitCode = 130;
  } else if (error instanceof InvocationIdentityConflict) {
    const envelope = hypitError(Object.assign(error, { category: "conflict", code: "invocation-conflict" }), "execution");
    if (emitJsonError) process.stdout.write(JSON.stringify(envelope) + "\n");
    else process.stderr.write(`hypit: ${envelope.owner}/${envelope.code}: ${envelope.message}\n`);
    process.exitCode = exitStatus(envelope.category);
  } else if (error instanceof InvocationRejected) {
    const envelope = hypitError(Object.assign(error, { category: "rejected", code: "invocation-rejected" }), "execution");
    if (emitJsonError) process.stdout.write(JSON.stringify(envelope) + "\n");
    else process.stderr.write(`hypit: ${envelope.owner}/${envelope.code}: ${envelope.message}\n`);
    process.exitCode = exitStatus(envelope.category);
  } else {
    const explicitOwner = error !== null && typeof error === "object" && "owner" in error && typeof error.owner === "string"
      ? error.owner
      : undefined;
    const owner = error instanceof LocalHostError ? error.owner ?? "host"
      : error instanceof ExecutionHostError ? error.owner ?? "execution"
      : explicitOwner ?? "cli";
    const envelope = hypitError(error, owner);
    if (emitJsonError) process.stdout.write(JSON.stringify(envelope) + "\n");
    else process.stderr.write(`hypit: ${envelope.owner}/${envelope.code}: ${envelope.message}\n`);
    process.exitCode = exitStatus(envelope.category);
  }
});
