#!/usr/bin/env node
import { realpath, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  workspaceRoute,
  type AgentHandoffEntry,
  type ApplicationHardwareProfile,
  type ApplicationJobEntry,
  type ApplicationProjection,
  type SurfaceContextObservation,
} from "@hypit/application";
import { InvocationIdentityConflict, InvocationRejected } from "@hypit/execution";
import { ExecutionHostError, NodeExecutionHostClient } from "@hypit/execution/node";
import { defaultProjectWorkspaceMode, exitStatus, hypitError, type ProjectWorkspaceMode } from "@hypit/project";
import { findLocalServiceEndpoint, localServiceEndpointPath, readLocalServiceEndpoint } from "./local-endpoint.js";
import { nodeHypitCacheRoot, nodeHypitDataRoot, nodeHypitDefaultProjectsDir } from "./node-data-root.js";
import { assetCommand } from "./cli/asset.js";
import { canvasCommand } from "./cli/canvas.js";
import { formatCanvasApplySchema } from "./cli/canvas-schema.js";
import { LocalHostError, connectLocalHost, stopLocalHost } from "./cli/client.js";
import { commentsCommand } from "./cli/comments.js";
import { componentCommand } from "./cli/component.js";
import { doctorCommand } from "./cli/doctor.js";
import { authCommand, executionCommand, executionDefaultsCommand, executionEnvironmentsCommand } from "./cli/execution.js";
import { CliUsageError, type CliResult } from "./cli/io.js";
import { libraryCommand } from "./cli/library.js";
import { nleCommand, projectRoot } from "./cli/nle.js";
import { formatNleApplySchema } from "./cli/nle-schema.js";
import { openBrowser } from "./cli/terminal.js";

const usage = `Usage: hypit <command> [options]

  doctor [--check-updates]
  open [project] [--mode canvas|comments|timeline] [--no-open]
  context [--project <directory>] [--surface <id>]
  inbox [list|claim|dismiss] [<handoff-id>] [--project <directory>] [--all]
  host start|status|stop|hardware [--port <port>] [--force]
  jobs [list|cancel <job-id>]
  project list
  project create <name> [--dir <parent>]
  project init [directory] [--name <name>]
  project inspect [directory-or-id]
  project rename <name> [--project <directory>]
  project unregister [directory-or-id]
  project trash [directory-or-id]
  template list [query] [--category <id>] [--refresh]
  template inspect <id>
  template install <id>
  library list [--kind all|components|assets] [--refresh]
  library install <package[@version]> [--version <ver>] [--asset|--card] [--project <directory>]
  asset list [--project <directory>] [--kind <kind>]
  asset inspect <asset-path> [--project <directory>]
  asset reinterpret <asset-path> [--preset <name>] [--primaries <p>] [--transfer <t>] [--matrix <m>] [--range <r>] [--alpha <a>] [--rotation <deg>] [--sar <num:den>] [--audio-stream <idx>] [--project <directory>]
  asset import <source-file> [--to <assets-path>] [--name <label>] [--folder <id>] [--link] [--project <directory>]
  asset adopt <invocation> [--wait] [--output <name>] [--resource <name>] [--to <assets-path>] [--name <label>] [--folder <id>] [--folder-name <name>] [--keep] [--environment <id>] [--project <directory>]
  asset remove <asset-path> [--project <directory>]
  component list [--project <directory>] [--kind component|process|transition] [--scope all|local|official]
  component inspect <package#offering> [--project <directory>] [--compact]
  component check [<slug>] [--project <directory>]
  comments list [--status open|resolved|all] [--composition <id>] [--project <directory>]
  comments add --at <seconds> [--text <message>] [--marks <json|file|->] [--composition <id>] [--project <directory>]
  comments resolve|reopen|remove <comment-id> [--text <message>] [--project <directory>]
  auth status|login|logout [--environment <id>]
  execution start|status
  execution start accepts --data-root <directory>
  execution environments
  execution capabilities [<vendor/model>] [--protocol <id>] [--environment <id>]
  execution doctor [capability] [--environment <id>]
  execution defaults [--protocol <id>] [--set <protocol>=<vendor/model>|--clear <protocol>]
  execution quote|submit <capability> --input <file|-> [--resources <file>] [--endpoint <id>] [--environment <id>]
  execution submit accepts --if-binding <binding> and --invocation-id <uuid>
  execution inspect|wait|cancel|publication <invocation> [--environment <id>]
  execution collect <invocation> [--wait] [--output <name>] [--resource <name>] --to <file|dir> [--keep] [--environment <id>]
  nle validate [--project <directory>] [--composition <id>]
  nle reload [--project <directory>] [--force]
  nle inspect [--project <directory>] [--composition <id>] [--item <id> [--compact]|--track <id>|--mix|--at <sec|f:frame>]
  nle apply --input <ops.json|-> [--project <directory>] [--composition <id>] [--if-revision <rev>] [--dry-run] [--no-save]
  nle apply --schema [kind|type|filter] [--compact]
  nle undo|redo [--project <directory>] [--steps <n>] [--if-revision <rev>] [--no-save]
  nle export --to <project-relative-path> [--project <directory>] [--composition <id>] [--in <sec|f:frame>] [--out <sec|f:frame>] [--at <t1,t2,...>] [--count <n>|--every <sec|f:n>] [--grid <cols>x<rows>] [--cell <width|WxH>] [--no-label] [--overwrite] [--format mp4|mp4-hevc|mov-prores422hq|mov-prores4444|webm-vp9|gif|webp|png|jpg|wav-16|wav-24|mp3|aac|flac] [--alpha opaque|straight] [--quality draft|standard|high] [--loop <n>] [--stems] [--buses <id1,id2>] [--sample-rate <hz>] [--channels 1|2] [--bitrate <kbps>] [--width <px>] [--height <px>] [--background <#rrggbb>] [--profile <file>]
  canvas inspect|catalog [--project <directory>]
  canvas node|history <node> [--project <directory>]
  canvas apply --input <file|-> [--if-revision <rev>] [--project <directory>]
  canvas apply --schema [filter]
  canvas undo|redo [--steps <n>] [--project <directory>]
  canvas quote|invoke <node> [--environment <id>] [--endpoint <id>] [--project <directory>]
  canvas invoke also requires --if-revision <revision> and accepts --if-quote <quoteId> and --invocation-id <uuid>
  canvas wait|cancel <node> [--invocation-id <env/id>] [--environment <id>] [--project <directory>]

Use --json for structured output and --endpoint-file for an explicitly selected local Host.
Use --help, --version, or doctor without starting the Host.
`;

const common = {
  help: { type: "boolean", short: "h" },
  json: { type: "boolean" },
} as const;

function argumentsFor(raw: string[], group: string, action: string) {
  const options = {
    ...common,
    "endpoint-file": { type: "string" } as const,
    ...(group === "doctor" ? { "check-updates": { type: "boolean" } } as const : {}),
    ...(group === "open" ? { "no-open": { type: "boolean" }, mode: { type: "string" } } as const : {}),
    ...(group === "context" ? { project: { type: "string" }, surface: { type: "string" } } as const : {}),
    ...(group === "inbox" ? { project: { type: "string" }, all: { type: "boolean" }, "claimed-by": { type: "string" } } as const : {}),
    ...(group === "project" && action === "create" ? { dir: { type: "string" } } as const : {}),
    ...(group === "project" && action === "init" ? { name: { type: "string" } } as const : {}),
    ...(group === "project" && action === "rename" ? { project: { type: "string" } } as const : {}),
    ...(group === "template" && action === "list" ? { category: { type: "string" }, refresh: { type: "boolean" } } as const : {}),
    ...(group === "library" && action === "list" ? { kind: { type: "string" }, refresh: { type: "boolean" } } as const : {}),
    ...(group === "library" && action === "install" ? {
      version: { type: "string" }, asset: { type: "boolean" }, card: { type: "boolean" }, project: { type: "string" },
    } as const : {}),
    ...(action === "start" ? { port: { type: "string" } } as const : {}),
    ...(group === "host" && action === "stop" ? { force: { type: "boolean" } } as const : {}),
    ...(group === "host" && action === "start" ? {
      "execution-endpoint-file": { type: "string" },
      "hypihub-credential-slot": { type: "string" },
      "hypihub-client-id": { type: "string" },
      "hypihub-scopes": { type: "string" },
    } as const : {}),
    ...((group === "auth" || (group === "execution" && !["start", "status"].includes(action)))
      ? { "execution-endpoint-file": { type: "string" } } as const : {}),
    ...(group === "execution" && action === "start" ? {
      "data-root": { type: "string" },
      "hypihub-credential-slot": { type: "string" },
      "hypihub-client-id": { type: "string" },
      "hypihub-scopes": { type: "string" },
    } as const : {}),
    ...((group === "execution" && !["start", "status", "environments", "defaults"].includes(action))
      || group === "auth"
      || (group === "asset" && action === "adopt")
      || (group === "canvas" && ["quote", "invoke", "wait", "cancel"].includes(action))
      ? { environment: { type: "string" } } as const : {}),
    ...(group === "auth" && action === "login" ? { manual: { type: "boolean" }, "no-open": { type: "boolean" } } as const : {}),
    ...(group === "nle" || group === "canvas" || group === "asset" || group === "component" || group === "comments" ? { project: { type: "string" } } as const : {}),
    ...(group === "comments" && action === "list" ? { status: { type: "string" }, composition: { type: "string" } } as const : {}),
    ...(group === "comments" && action === "add" ? { at: { type: "string" }, text: { type: "string" }, marks: { type: "string" }, composition: { type: "string" } } as const : {}),
    ...(group === "comments" && (action === "resolve" || action === "reopen") ? { text: { type: "string" } } as const : {}),
    ...(group === "asset" && action === "list" ? { kind: { type: "string" } } as const : {}),
    ...(group === "asset" && action === "reinterpret" ? {
      preset: { type: "string" },
      primaries: { type: "string" },
      transfer: { type: "string" },
      matrix: { type: "string" },
      range: { type: "string" },
      alpha: { type: "string" },
      rotation: { type: "string" },
      sar: { type: "string" },
      "audio-stream": { type: "string" },
    } as const : {}),
    ...(group === "asset" && action === "import" ? {
      to: { type: "string" }, name: { type: "string" }, folder: { type: "string" }, link: { type: "boolean" },
    } as const : {}),
    ...(group === "asset" && action === "adopt" ? {
      wait: { type: "boolean" },
      keep: { type: "boolean" },
      output: { type: "string" },
      resource: { type: "string" },
      to: { type: "string" },
      name: { type: "string" },
      folder: { type: "string" },
      "folder-name": { type: "string" },
    } as const : {}),
    ...((group === "component" && action === "inspect") || (group === "nle" && ["inspect", "apply"].includes(action))
      ? { compact: { type: "boolean" } } as const : {}),
    ...(group === "component" && action === "list" ? { kind: { type: "string" }, scope: { type: "string" } } as const : {}),
    ...(group === "execution" && action === "capabilities" ? { protocol: { type: "string" } } as const : {}),
    ...(group === "execution" && ["quote", "submit"].includes(action) ? {
      endpoint: { type: "string" }, input: { type: "string" }, resources: { type: "string" },
    } as const : {}),
    ...(group === "execution" && action === "submit" ? { "invocation-id": { type: "string" }, "if-binding": { type: "string" } } as const : {}),
    ...(group === "execution" && action === "defaults" ? {
      protocol: { type: "string" }, set: { type: "string" }, clear: { type: "string" },
    } as const : {}),
    ...(group === "execution" && action === "collect" ? {
      wait: { type: "boolean" },
      keep: { type: "boolean" },
      output: { type: "string" },
      resource: { type: "string" },
      to: { type: "string" },
    } as const : {}),
    ...(group === "canvas" && action === "apply" ? { input: { type: "string" }, "if-revision": { type: "string" }, schema: { type: "boolean" } } as const : {}),
    ...(group === "canvas" && ["undo", "redo"].includes(action) ? { steps: { type: "string" } } as const : {}),
    ...(group === "canvas" && ["quote", "invoke"].includes(action) ? { endpoint: { type: "string" } } as const : {}),
    ...(group === "canvas" && action === "invoke" ? { "if-revision": { type: "string" }, "if-quote": { type: "string" } } as const : {}),
    ...(group === "canvas" && ["invoke", "wait", "cancel"].includes(action) ? { "invocation-id": { type: "string" } } as const : {}),
    ...(group === "nle" && action === "reload" ? { force: { type: "boolean" } } as const : {}),
    ...(group === "nle" && ["inspect", "validate", "apply", "export"].includes(action) ? { composition: { type: "string" } } as const : {}),
    ...(group === "nle" && action === "inspect" ? {
      item: { type: "string" }, track: { type: "string" }, mix: { type: "boolean" },
      at: { type: "string" },
    } as const : {}),
    ...(group === "nle" && action === "apply" ? {
      input: { type: "string" }, "if-revision": { type: "string" },
      "dry-run": { type: "boolean" }, "no-save": { type: "boolean" }, schema: { type: "boolean" },
    } as const : {}),
    ...(group === "nle" && ["undo", "redo"].includes(action) ? {
      steps: { type: "string" }, "if-revision": { type: "string" }, "no-save": { type: "boolean" },
    } as const : {}),
    ...(group === "nle" && action === "export" ? {
      to: { type: "string" }, profile: { type: "string" },
      in: { type: "string" }, out: { type: "string" }, at: { type: "string" },
      count: { type: "string" }, every: { type: "string" },
      grid: { type: "string" }, cell: { type: "string" },
      "no-label": { type: "boolean" }, overwrite: { type: "boolean" },
      format: { type: "string" }, alpha: { type: "string" },
      quality: { type: "string" }, loop: { type: "string" }, stems: { type: "boolean" }, buses: { type: "string" },
      "sample-rate": { type: "string" }, channels: { type: "string" }, bitrate: { type: "string" },
      width: { type: "string" }, height: { type: "string" }, background: { type: "string" },
    } as const : {}),
  };
  try {
    return parseArgs({ args: raw, options, allowPositionals: true, strict: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && typeof error.code === "string" && error.code.startsWith("ERR_PARSE_ARGS_")) {
      throw new CliUsageError(error.message);
    }
    throw error;
  }
}

async function command(args: string[]): Promise<void> {
  if (args.length === 1 && ["--version", "-v"].includes(args[0]!)) {
    const { hypitRelease } = await import("./release.js");
    process.stdout.write(hypitRelease + "\n");
    return;
  }
  const [group, maybeAction, ...tail] = args;
  if (group === undefined || group === "help" || args.includes("--help") || args.includes("-h")) {
    process.stdout.write(usage);
    return;
  }

  const isTopLevelDoctor = group === "doctor";
  const isTopLevelOpen = group === "open";
  const isTopLevelContext = group === "context";
  const isDefaultInboxList = group === "inbox" && (maybeAction === undefined || maybeAction.startsWith("-"));
  const isDefaultJobsList = group === "jobs" && (maybeAction === undefined || maybeAction.startsWith("-"));
  const action = isTopLevelDoctor ? "doctor"
    : isTopLevelOpen ? "open"
    : isTopLevelContext ? "context"
    : isDefaultInboxList || isDefaultJobsList ? "list"
    : maybeAction;
  const rest = isTopLevelDoctor || isTopLevelOpen || isTopLevelContext || isDefaultInboxList || isDefaultJobsList ? args.slice(1) : tail;

  const actions: Readonly<Record<string, readonly string[]>> = {
    doctor: ["doctor"],
    open: ["open"],
    context: ["context"],
    inbox: ["list", "claim", "dismiss"],
    host: ["start", "status", "stop", "hardware"],
    jobs: ["list", "cancel"],
    project: ["list", "create", "init", "inspect", "rename", "unregister", "trash"],
    template: ["list", "inspect", "install"],
    library: ["list", "install"],
    asset: ["list", "inspect", "reinterpret", "import", "adopt", "remove"],
    component: ["list", "inspect", "check"],
    comments: ["list", "add", "resolve", "reopen", "remove"],
    auth: ["status", "login", "logout"],
    execution: ["start", "status", "environments", "capabilities", "defaults", "doctor", "quote", "submit", "inspect", "wait", "cancel", "publication", "collect"],
    nle: ["inspect", "validate", "reload", "apply", "undo", "redo", "export"],
    canvas: ["inspect", "catalog", "node", "apply", "undo", "redo", "history", "quote", "invoke", "wait", "cancel"],
  };
  if (action === undefined || !Object.hasOwn(actions, group) || !actions[group]!.includes(action)) {
    throw new CliUsageError("Unknown Hypit command. Run hypit --help.");
  }
  const { values, positionals } = argumentsFor(rest, group, action);
  const text = (name: keyof typeof values) => {
    const value = values[name];
    return typeof value === "string" ? value : undefined;
  };
  const [subject] = positionals;
  const takesSubject = group === "open"
    || (group === "inbox" && (action === "claim" || action === "dismiss"))
    || (group === "jobs" && action === "cancel")
    || (group === "canvas" && (["node", "history", "quote", "invoke", "wait", "cancel"].includes(action) || (action === "apply" && values.schema === true)))
    || (group === "nle" && action === "apply" && values.schema === true)
    || (group === "asset" && action !== "list")
    || (group === "component" && action !== "list")
    || (group === "comments" && !["list", "add"].includes(action))
    || (group === "project" && action !== "list")
    || group === "template"
    || (group === "library" && action === "install")
    || (group === "execution" && !["start", "status", "environments", "defaults"].includes(action));
  if (positionals.length > (takesSubject ? 1 : 0)) throw new CliUsageError("Unexpected positional argument.");
  if (group === "inbox" && (action === "claim" || action === "dismiss") && subject === undefined) {
    throw new CliUsageError(`inbox ${action} requires a handoff id.`);
  }
  if (group === "jobs" && action === "cancel" && subject === undefined) {
    throw new CliUsageError("jobs cancel requires a job id.");
  }
  if (group === "project" && action === "create" && subject === undefined) throw new CliUsageError("project create requires a project name.");
  if (group === "project" && action === "rename" && (subject === undefined || subject.trim().length === 0)) {
    throw new CliUsageError("project rename requires a project name.");
  }
  const endpointFile = text("endpoint-file");
  const endpoint = endpointFile === undefined ? {} : { path: resolve(endpointFile) };
  const environment = text("environment");
  const environmentOption = environment === undefined ? {} : { environment };

  function output(result: CliResult) {
    process.stdout.write((!values.json && result.text !== undefined ? result.text : JSON.stringify(result.value, null, 2)) + "\n");
    if (result.failed) process.exitCode = 1;
  }

  if (group === "template") {
    const { templateCommand } = await import("./cli/template.js");
    output(await templateCommand(action, subject, text("category"), values.refresh === true));
    return;
  }

  if (group === "doctor") {
    output(await doctorCommand(endpoint, { checkUpdates: values["check-updates"] === true }));
    return;
  }

  if (group === "nle" && action === "apply" && values.schema === true) {
    output(formatNleApplySchema(subject, values.compact === true));
    return;
  }
  if (group === "canvas" && action === "apply" && values.schema === true) {
    output(formatCanvasApplySchema(subject));
    return;
  }

  if (group === "host" && action === "stop") {
    const interruption = new AbortController();
    const interrupt = () => interruption.abort(new Error("Interrupted."));
    process.once("SIGINT", interrupt);
    try {
      const stopped = await stopLocalHost({ ...endpoint, force: values.force === true }, interruption.signal);
      output(stopped === undefined
        ? { value: { status: "stopped" }, text: "Hypit Host is already stopped." }
        : {
            value: { status: "stopped", instance: stopped.instance, release: stopped.release, process: stopped.process },
            text: `Stopped Hypit Host (release ${stopped.release} · process ${stopped.process}).`,
          });
    } finally {
      process.off("SIGINT", interrupt);
    }
    return;
  }

  if ((group === "host" && ["start", "status"].includes(action)) || group === "execution" && ["start", "status"].includes(action)) {
    const service = group === "host" ? "application" : "execution";
    const name = service === "application" ? "Hypit Host" : "Execution Host";
    if (action === "status") {
      const current = await findLocalServiceEndpoint(service, endpoint);
      const endpointFilePath = localServiceEndpointPath(service, endpoint);
      const hostPaths = service === "application" ? {
        dataRoot: nodeHypitDataRoot(),
        cacheRoot: nodeHypitCacheRoot(),
        defaultProjectsDir: nodeHypitDefaultProjectsDir(),
        endpointFile: endpointFilePath,
      } : {
        dataRoot: nodeHypitDataRoot(),
        endpointFile: endpointFilePath,
      };
      output(current === undefined
        ? {
            value: { status: "stopped", ...hostPaths },
            text: [
              name + " is stopped.",
              `dataRoot ${hostPaths.dataRoot}`,
              ...("cacheRoot" in hostPaths ? [`cacheRoot ${hostPaths.cacheRoot}`, `defaultProjectsDir ${hostPaths.defaultProjectsDir}`] : []),
              `endpointFile ${hostPaths.endpointFile}`,
            ].join("\n"),
          }
        : {
            value: {
              status: "running",
              origin: current.origin,
              ...(current.socket === undefined ? {} : { socket: current.socket }),
              instance: current.instance,
              release: current.release,
              ...(current.protocolVersion === undefined ? {} : { protocolVersion: current.protocolVersion }),
              process: current.process,
              ...(current.home === undefined ? {} : { home: current.home }),
              ...hostPaths,
            },
            text: [
              current.socket ?? current.origin,
              `http ${current.origin}`,
              `release ${current.release} · process ${current.process}`,
              `dataRoot ${hostPaths.dataRoot}`,
              ...("cacheRoot" in hostPaths ? [`cacheRoot ${hostPaths.cacheRoot}`, `defaultProjectsDir ${hostPaths.defaultProjectsDir}`] : []),
              `endpointFile ${hostPaths.endpointFile}`,
            ].join("\n"),
          });
      return;
    }
    const rawPort = text("port");
    const port = rawPort === undefined ? undefined : Number(rawPort);
    if (port !== undefined && (!Number.isSafeInteger(port) || port < 0 || port > 65535)) {
      throw new CliUsageError("--port must be an integer from 0 to 65535.");
    }
    const dataRoot = text("data-root");
    const credentialSlot = text("hypihub-credential-slot");
    const clientId = text("hypihub-client-id");
    const scopes = text("hypihub-scopes")?.trim().split(/\s+/u).filter(Boolean);
    const oauth = {
      ...(credentialSlot === undefined ? {} : { id: credentialSlot }),
      ...(clientId === undefined ? {} : { clientId }),
      ...(scopes === undefined ? {} : { scopes }),
    };
    const executionEndpointFile = text("execution-endpoint-file");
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
      ? await (await import("./local-execution.js")).startLocalExecution({ ...endpoint, port: port ?? 0,
          ...(dataRoot === undefined ? {} : { dataRoot: resolve(dataRoot) }),
          ...(Object.keys(oauth).length ? { oauth } : {}) })
      : await (await import("./local-application.js")).startLocalApplication({ ...endpoint,
          ...(port === undefined ? {} : { port }),
          ...(executionEndpointFile === undefined ? {} : { executionEndpointFile: resolve(executionEndpointFile) }),
          ...(Object.keys(oauth).length ? { oauth } : {}),
          onShutdown });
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
      if (service === "application" && endpoint.path !== undefined) {
        // An explicitly selected Host lives exactly as long as its endpoint record.
        const instance = started.endpoint.instance;
        watch = setInterval(() => {
          void readLocalServiceEndpoint(service, endpoint).then((current) => {
            if (current?.instance === instance) return;
            shutdown();
          });
        }, 1_000);
        watch.unref();
      }
    }
    const path = localServiceEndpointPath(service, endpoint);
    output({
      value: {
        origin: started.endpoint.origin,
        ...(started.endpoint.socket === undefined ? {} : { socket: started.endpoint.socket }),
        path,
        ...(started.endpoint.home === undefined ? {} : { home: started.endpoint.home }),
      },
      text: [
        `${name} ${started.endpoint.socket ?? started.endpoint.origin}`,
        `http ${started.endpoint.origin}`,
        path,
        ...(started.endpoint.home === undefined ? [] : [started.endpoint.home]),
      ].join("\n"),
    });
    return;
  }

  const interruption = new AbortController();
  const interrupt = () => interruption.abort(new Error("Interrupted."));
  process.once("SIGINT", interrupt);
  const { signal } = interruption;
  try {
    if (group === "auth" || group === "execution") {
      const explicitExecutionEndpoint = text("execution-endpoint-file");
      const targetStandaloneExecution = explicitExecutionEndpoint !== undefined
        || (endpoint.path !== undefined && await readLocalServiceEndpoint("execution", endpoint) !== undefined);
      if (group === "execution" && action === "defaults") {
        if (targetStandaloneExecution || environment !== undefined) {
          throw new CliUsageError("Agent model preferences belong to the ApplicationHost. Use the application endpoint without --environment.");
        }
        output(await executionDefaultsCommand(await connectLocalHost(endpoint, signal), {
          protocol: text("protocol"), set: text("set"), clear: text("clear"),
        }, signal));
        return;
      }
      let host: NodeExecutionHostClient;
      let accountHost: Awaited<ReturnType<typeof connectLocalHost>> | undefined;
      if (targetStandaloneExecution) {
        const { connectLocalExecution } = await import("./local-execution.js");
        host = await connectLocalExecution(
          explicitExecutionEndpoint === undefined ? endpoint : { path: resolve(explicitExecutionEndpoint) },
          signal,
        );
      } else {
        accountHost = await connectLocalHost(endpoint, signal);
        host = new NodeExecutionHostClient({
          origin: accountHost.endpoint.origin,
          token: accountHost.endpoint.token,
          ...(accountHost.endpoint.socket === undefined ? {} : { socket: accountHost.endpoint.socket }),
        });
      }
      if (group === "auth") {
        output(await authCommand(host, action, {
          ...environmentOption,
          manual: values.manual === true,
          noOpen: values["no-open"] === true,
          ...(accountHost !== undefined && environment === undefined ? { accountHost } : {}),
        }, signal));
      } else if (action === "environments") {
        output(await executionEnvironmentsCommand(host, signal));
      } else {
        const picked = (["endpoint", "protocol", "input", "resources", "output", "resource", "to"] as const).flatMap(name => {
          const value = text(name);
          return value === undefined ? [] : [[name, value] as const];
        });
        const invocation = text("invocation-id");
        const expectedBinding = text("if-binding");
        output(await executionCommand(host, action, subject, {
          ...Object.fromEntries(picked), ...environmentOption, progress: !values.json && process.stderr.isTTY === true,
          ...(values.wait === true ? { wait: true } : {}),
          ...(values.keep === true ? { keep: true } : {}),
          ...(invocation === undefined ? {} : { invocation }),
          ...(expectedBinding === undefined ? {} : { expectedBinding }),
        }, signal));
      }
      return;
    }

    const host = await connectLocalHost(endpoint, signal);
    if (group === "host" && action === "hardware") {
      const hardware = await host.request<ApplicationHardwareProfile>("/api/application/hardware", { signal });
      const lines = [
        `Platform: ${hardware.platform}`,
        `Video encoder: ${hardware.videoEncoder}${hardware.hardwareEncoder ? " (hardware)" : " (software)"}`,
        ...(hardware.gpuRenderer === undefined ? [] : [
          `GPU renderer: ${hardware.gpuRenderer}${hardware.hardwareGpu === undefined ? "" : hardware.hardwareGpu ? " (hardware)" : " (software)"}`,
        ]),
      ];
      output({ value: hardware, text: lines.join("\n") });
      return;
    }
    if (group === "jobs") {
      if (action === "list") {
        const { jobs } = await host.request<{ readonly jobs: readonly ApplicationJobEntry[] }>("/api/application/jobs", { signal });
        const textOut = jobs.length === 0
          ? "No active jobs."
          : jobs.map(job => {
              const pct = job.progress === undefined ? "" : ` (${Math.round(job.progress * 100)}%)`;
              const proj = job.projectId ? ` [${job.projectId}]` : "";
              const cancelTag = job.cancellable ? "" : " [non-cancellable]";
              return `${job.id}  ${job.kind.padEnd(10)} ${job.status}${pct}${proj}${cancelTag}  ${job.title}`;
            }).join("\n");
        output({ value: jobs, text: textOut });
        return;
      }
      const cancelled = await host.request<{ readonly id: string; readonly cancelled: boolean }>(
        `/api/application/jobs/${encodeURIComponent(subject!)}/cancel`,
        { method: "POST", body: {}, signal },
      );
      output({ value: cancelled, text: `Cancelled job ${cancelled.id}` });
      return;
    }
    if (group === "context") {
      const params = new URLSearchParams();
      const projectPath = text("project");
      if (projectPath !== undefined) {
        const root = await projectRoot(resolve(projectPath));
        const app = await host.request<ApplicationProjection>("/api/application", { signal });
        const matched = app.projects.find((item) => item.root === root);
        params.set("projectId", matched?.id ?? projectPath);
      }
      const surface = text("surface");
      if (surface !== undefined) params.set("surfaceId", surface);
      const query = params.size > 0 ? `?${params.toString()}` : "";
      const { contexts } = await host.request<{ readonly contexts: readonly SurfaceContextObservation[] }>(`/api/application/context${query}`, { signal });
      const textOut = contexts.length === 0
        ? "No active Surfaces."
        : contexts.map((ctx) =>
          `${ctx.focused ? "*" : " "} ${ctx.surfaceId}  ${ctx.projectId} · ${ctx.product}${ctx.document ? ` (${ctx.document})` : ""}`).join("\n");
      output({ value: contexts, text: textOut });
      return;
    }
    if (group === "inbox") {
      if (action === "list") {
        const params = new URLSearchParams();
        if (values.all === true) params.set("status", "all");
        const projectPath = text("project");
        if (projectPath !== undefined) {
          const root = await projectRoot(resolve(projectPath));
          const app = await host.request<ApplicationProjection>("/api/application", { signal });
          const matched = app.projects.find((item) => item.root === root);
          params.set("projectId", matched?.id ?? projectPath);
        }
        const query = params.size > 0 ? `?${params.toString()}` : "";
        const { handoffs } = await host.request<{ readonly handoffs: readonly AgentHandoffEntry[] }>(`/api/application/handoffs${query}`, { signal });
        const textOut = handoffs.length === 0
          ? "No pending handoffs."
          : handoffs.map((item) =>
            `${item.id}  [${item.status}] ${item.kind}  ${item.route}${item.prompt ? `\n  ${item.prompt}` : ""}`).join("\n");
        output({ value: handoffs, text: textOut });
        return;
      }
      if (action === "claim") {
        const claimedBy = text("claimed-by");
        const claimed = await host.request<AgentHandoffEntry>(`/api/application/handoffs/${encodeURIComponent(subject!)}/claim`, {
          method: "POST",
          body: claimedBy === undefined ? {} : { claimedBy },
          signal,
        });
        output({ value: claimed, text: `${claimed.id}  [claimed] ${claimed.kind}  ${claimed.route}` });
        return;
      }
      const dismissed = await host.request<AgentHandoffEntry>(`/api/application/handoffs/${encodeURIComponent(subject!)}`, {
        method: "DELETE",
        signal,
      });
      output({ value: dismissed, text: `${dismissed.id}  [dismissed]` });
      return;
    }
    if (group === "open") {
      let route = "/new-tab";
      const requestedMode = text("mode");
      if (requestedMode !== undefined && requestedMode !== "canvas" && requestedMode !== "timeline" && requestedMode !== "comments") {
        throw new CliUsageError("hypit open --mode must be canvas, comments or timeline.");
      }
      if (subject !== undefined) {
        const resolvedTarget = await realpath(resolve(subject));
        const info = await stat(resolvedTarget);
        let root: string;
        let inferredMode: ProjectWorkspaceMode | undefined;
        if (info.isDirectory()) {
          root = resolvedTarget;
        } else if (info.isFile()) {
          const lower = resolvedTarget.toLowerCase();
          inferredMode = lower.endsWith(".svml") ? "timeline" : lower.endsWith(".json") ? "canvas" : undefined;
          root = await projectRoot(dirname(resolvedTarget));
        } else {
          throw new CliUsageError(`Unsupported target ${subject}.`);
        }
        const registered = await host.registerProject(root, signal);
        route = workspaceRoute(registered.id, (requestedMode as ProjectWorkspaceMode | undefined) ?? inferredMode ?? defaultProjectWorkspaceMode);
      }
      const semanticUrl = new URL(route, host.endpoint.origin).href;
      if (values["no-open"] !== true) openBrowser(semanticUrl);
      output({ value: { route, url: semanticUrl }, text: semanticUrl });
      return;
    }

    const projectPath = text("project");
    const project = projectPath === undefined ? {} : { project: resolve(projectPath) };
    if (group === "canvas") {
      const input = text("input");
      const expectedRevision = text("if-revision");
      const expectedQuote = text("if-quote");
      const invocation = text("invocation-id");
      const endpoint = text("endpoint");
      const steps = text("steps");
      output(await canvasCommand(host, action, {
        ...project, ...environmentOption,
        ...(subject === undefined ? {} : { node: subject }),
        ...(input === undefined ? {} : { input }),
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
        ...(expectedQuote === undefined ? {} : { expectedQuote }),
        ...(invocation === undefined ? {} : { invocation }),
        ...(endpoint === undefined ? {} : { endpoint }),
        ...(steps === undefined ? {} : { steps }),
      }, signal));
    } else if (group === "nle") {
      const to = text("to");
      const profile = text("profile");
      const composition = text("composition");
      const at = text("at");
      const item = text("item");
      const track = text("track");
      const input = text("input");
      const ifRevision = text("if-revision");
      const steps = text("steps");
      const inTime = text("in");
      const outTime = text("out");
      const count = text("count");
      const every = text("every");
      const grid = text("grid");
      const cell = text("cell");
      const format = text("format");
      const alpha = text("alpha");
      const quality = text("quality");
      const loop = text("loop");
      const buses = text("buses");
      const sampleRate = text("sample-rate");
      const channels = text("channels");
      const bitrate = text("bitrate");
      const width = text("width");
      const height = text("height");
      const background = text("background");
      output(await nleCommand(host, action, {
        ...project, progress: !values.json && process.stderr.isTTY === true,
        ...(values.compact === true ? { compact: true } : {}),
        ...(to === undefined ? {} : { to }),
        ...(profile === undefined ? {} : { profile }),
        ...(composition === undefined ? {} : { composition }),
        ...(at === undefined ? {} : { at }),
        ...(item === undefined ? {} : { item }),
        ...(track === undefined ? {} : { track }),
        ...(values.mix === true ? { mix: true } : {}),
        ...(input === undefined ? {} : { input }),
        ...(ifRevision === undefined ? {} : { ifRevision }),
        ...(values["dry-run"] === true ? { dryRun: true } : {}),
        ...(values["no-save"] === true ? { noSave: true } : {}),
        ...(values.force === true ? { force: true } : {}),
        ...(steps === undefined ? {} : { steps }),
        ...(inTime === undefined ? {} : { inTime }),
        ...(outTime === undefined ? {} : { outTime }),
        ...(count === undefined ? {} : { count }),
        ...(every === undefined ? {} : { every }),
        ...(grid === undefined ? {} : { grid }),
        ...(cell === undefined ? {} : { cell }),
        ...(values["no-label"] === true ? { noLabel: true } : {}),
        ...(values.overwrite === true ? { overwrite: true } : {}),
        ...(format === undefined ? {} : { format }),
        ...(alpha === undefined ? {} : { alpha }),
        ...(quality === undefined ? {} : { quality }),
        ...(loop === undefined ? {} : { loop }),
        ...(values.stems === true ? { stems: true } : {}),
        ...(buses === undefined ? {} : { buses }),
        ...(sampleRate === undefined ? {} : { sampleRate }),
        ...(channels === undefined ? {} : { channels }),
        ...(bitrate === undefined ? {} : { bitrate }),
        ...(width === undefined ? {} : { width }),
        ...(height === undefined ? {} : { height }),
        ...(background === undefined ? {} : { background }),
      }, signal));
    } else if (group === "asset") {
      const kind = text("kind");
      const to = text("to");
      const name = text("name");
      const folder = text("folder");
      const folderName = text("folder-name");
      const outputName = text("output");
      const resourceName = text("resource");
      const preset = text("preset");
      const primaries = text("primaries");
      const transfer = text("transfer");
      const matrix = text("matrix");
      const range = text("range");
      const alpha = text("alpha");
      const rotation = text("rotation");
      const sar = text("sar");
      const audioStream = text("audio-stream");
      output(await assetCommand(host, action, subject, {
        ...project,
        ...environmentOption,
        ...(kind === undefined ? {} : { kind }),
        ...(to === undefined ? {} : { to }),
        ...(name === undefined ? {} : { name }),
        ...(folder === undefined ? {} : { folder }),
        ...(folderName === undefined ? {} : { folderName }),
        ...(outputName === undefined ? {} : { output: outputName }),
        ...(resourceName === undefined ? {} : { resource: resourceName }),
        ...(preset === undefined ? {} : { preset }),
        ...(primaries === undefined ? {} : { primaries }),
        ...(transfer === undefined ? {} : { transfer }),
        ...(matrix === undefined ? {} : { matrix }),
        ...(range === undefined ? {} : { range }),
        ...(alpha === undefined ? {} : { alpha }),
        ...(rotation === undefined ? {} : { rotation }),
        ...(sar === undefined ? {} : { sar }),
        ...(audioStream === undefined ? {} : { audioStream }),
        link: values.link === true,
        wait: values.wait === true,
        keep: values.keep === true,
      }, signal));
    } else if (group === "component") {
      const kind = text("kind");
      const scope = text("scope");
      output(await componentCommand(host, action, subject, {
        ...project,
        ...(values.compact === true ? { compact: true } : {}),
        ...(kind === undefined ? {} : { kind }),
        ...(scope === undefined ? {} : { scope }),
      }, signal));
    } else if (group === "comments") {
      const status = text("status");
      const composition = text("composition");
      const at = text("at");
      const message = text("text");
      const marks = text("marks");
      output(await commentsCommand(host, action, subject, {
        ...project,
        ...(status === undefined ? {} : { status }),
        ...(composition === undefined ? {} : { composition }),
        ...(at === undefined ? {} : { at }),
        ...(message === undefined ? {} : { text: message }),
        ...(marks === undefined ? {} : { marks }),
      }, signal));
    } else if (group === "library") {
      const kind = text("kind");
      const version = text("version");
      output(await libraryCommand(host, action, subject, {
        ...project,
        ...(kind === undefined ? {} : { kind }),
        ...(version === undefined ? {} : { version }),
        refresh: values.refresh === true,
        asset: values.asset === true,
        card: values.card === true,
      }, signal));
    } else if (group === "project") {
      if (action === "list") {
        const app = await host.request<ApplicationProjection>("/api/application", { signal });
        const lines = app.projects.length === 0
          ? "No registered projects."
          : app.projects.map((item) =>
            `${item.id}  ${item.name}${item.open ? ` [open · ${item.sessions.length} sessions]` : ""}\n  ${item.root}`).join("\n");
        output({ value: app.projects, text: lines });
        return;
      }
      if (action === "create") {
        const dir = text("dir");
        const created = await host.request<{ readonly id: string; readonly name: string; readonly root: string }>(
          "/api/application/projects/create",
          {
            method: "POST",
            body: {
              name: subject!,
              ...(dir === undefined ? {} : { parentDir: resolve(dir) }),
            },
            signal,
          },
        );
        output({ value: created, text: `${created.id}  ${created.name}\n${created.root}` });
        return;
      }
      if (action === "init") {
        const target = subject === undefined ? process.cwd() : resolve(subject);
        const name = text("name");
        const initialized = await host.request<{ readonly id: string; readonly name: string; readonly root: string }>(
          "/api/application/projects/initialize",
          {
            method: "POST",
            body: { root: target, ...(name === undefined ? {} : { name }) },
            signal,
          },
        );
        output({ value: initialized, text: `${initialized.id}  ${initialized.name}\n${initialized.root}` });
        return;
      }
      if (action === "rename") {
        const targetRoot = projectPath === undefined
          ? await projectRoot(process.cwd())
          : await projectRoot(await realpath(resolve(projectPath)));
        const registered = await host.registerProject(targetRoot, signal);
        const updated = await host.request<{ readonly id: string; readonly name: string; readonly manifest: unknown }>(
          `/api/projects/${encodeURIComponent(registered.id)}/manifest`,
          { method: "PATCH", body: { name: subject!.trim() }, signal },
        );
        output({ value: updated, text: `${updated.id}  ${updated.name}` });
        return;
      }
      if (action === "unregister" || action === "trash") {
        const app = await host.request<ApplicationProjection>("/api/application", { signal });
        let matched = subject === undefined ? undefined : app.projects.find(item => item.id === subject);
        if (matched === undefined) {
          const targetRoot = subject === undefined
            ? await projectRoot(process.cwd())
            : await projectRoot(await realpath(resolve(subject)));
          matched = app.projects.find(item => item.root === targetRoot);
        }
        if (matched === undefined) {
          throw new CliUsageError(`Registered project ${subject ?? process.cwd()} was not found.`);
        }
        if (action === "trash") {
          await host.request<void>(`/api/application/projects/${encodeURIComponent(matched.id)}/trash`, { method: "POST", body: {}, signal });
          output({ value: { id: matched.id, root: matched.root, trashed: true }, text: `Moved ${matched.id} (${matched.root}) to Trash.` });
          return;
        }
        await host.request<void>(`/api/application/projects/${encodeURIComponent(matched.id)}`, { method: "DELETE", signal });
        output({ value: { id: matched.id, root: matched.root, unregistered: true }, text: `Unregistered ${matched.id} (${matched.root})` });
        return;
      }
      let root: string;
      if (subject === undefined) {
        root = await projectRoot(process.cwd());
      } else {
        const candidatePath = resolve(subject);
        const pathExists = await stat(candidatePath).then(() => true, () => false);
        if (pathExists) {
          root = await projectRoot(await realpath(candidatePath));
        } else {
          const app = await host.request<ApplicationProjection>("/api/application", { signal });
          const matched = app.projects.find(item => item.id === subject);
          if (matched === undefined) {
            throw new CliUsageError(`Project ${subject} was not found.`);
          }
          root = matched.root;
        }
      }
      const leased = await host.openProject(root, signal);
      try { output({ value: await host.request(`/api/application/project-leases/${encodeURIComponent(leased.handle)}`, { signal }) }); }
      finally { await host.closeProject(leased.handle); }
    }
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    process.off("SIGINT", interrupt);
  }
}

const args = process.argv.slice(2);
try { await command(args); }
catch (error) {
  if (error instanceof Error && error.message === "Interrupted.") {
    if (args.includes("--json")) process.stdout.write(JSON.stringify({ error: "Interrupted." }) + "\n");
    else process.stderr.write("hypit: Interrupted.\n");
    process.exitCode = 130;
  } else if (error instanceof InvocationIdentityConflict) {
    const envelope = hypitError(Object.assign(error, { category: "conflict", code: "invocation-conflict" }), "execution");
    if (args.includes("--json")) process.stdout.write(JSON.stringify(envelope) + "\n");
    else process.stderr.write(`hypit: ${envelope.owner}/${envelope.code}: ${envelope.message}\n`);
    process.exitCode = exitStatus(envelope.category);
  } else if (error instanceof InvocationRejected) {
    const envelope = hypitError(Object.assign(error, { category: "rejected", code: "invocation-rejected" }), "execution");
    if (args.includes("--json")) process.stdout.write(JSON.stringify(envelope) + "\n");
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
    if (args.includes("--json")) process.stdout.write(JSON.stringify(envelope) + "\n");
    else process.stderr.write(`hypit: ${envelope.owner}/${envelope.code}: ${envelope.message}\n`);
    process.exitCode = exitStatus(envelope.category);
  }
}
