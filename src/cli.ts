#!/usr/bin/env node
import { realpath, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  workspaceRoute,
  type AgentHandoffEntry,
  type ApplicationProjection,
  type SurfaceContextObservation,
} from "@hypit/application";
import { ExecutionHostError, NodeExecutionHostClient } from "@hypit/execution/node";
import { defaultProjectWorkspaceMode, exitStatus, hypitError, type ProjectWorkspaceMode } from "@hypit/project";
import { findLocalServiceEndpoint, localServiceEndpointPath, readLocalServiceEndpoint } from "./local-endpoint.js";
import { assetCommand } from "./cli/asset.js";
import { canvasCommand } from "./cli/canvas.js";
import { LocalHostError, connectLocalHost, stopLocalHost, type LocalHostClient } from "./cli/client.js";
import { commentsCommand } from "./cli/comments.js";
import { componentCommand } from "./cli/component.js";
import { authCommand, executionCommand } from "./cli/execution.js";
import { CliUsageError, type CliResult } from "./cli/io.js";
import { libraryCommand } from "./cli/library.js";
import { nleCommand, projectRoot } from "./cli/nle.js";
import { formatNleApplySchema } from "./cli/nle-schema.js";
import { openBrowser } from "./cli/terminal.js";

const usage = `Usage: hypit <command> [options]

  open [project] [--mode canvas|timeline|comments] [--no-open]
  context [--project <directory>] [--surface <id>]
  inbox [list|claim|dismiss] [<handoff-id>] [--project <directory>] [--all]
  host start|status|stop [--port <port>] [--force]
  project list
  project create <name> [--dir <parent>] [--root <directory>]
  project init [directory] [--name <name>]
  project inspect [directory]
  library list [--kind all|components|assets] [--refresh]
  library install <package[@version]> [--version <ver>] [--asset|--card] [--global] [--project <directory>]
  asset list [--project <directory>] [--kind <kind>]
  asset inspect <asset-path> [--project <directory>]
  asset reinterpret <asset-path> [--preset <name>] [--primaries <p>] [--transfer <t>] [--matrix <m>] [--range <r>] [--alpha <a>] [--rotation <deg>] [--sar <num:den>] [--audio-stream <idx>] [--project <directory>]
  asset import <source-file> [--to <assets-path>] [--name <label>] [--link] [--project <directory>]
  component list [--project <directory>] [--role <role>] [--scope all|local|official]
  component inspect <package#symbol> [--project <directory>]
  component check [<slug>] [--project <directory>]
  comments list [--status open|resolved|all] [--document <file.svml>] [--composition <id>] [--project <directory>]
  comments add --at <seconds> [--text <message>] [--path <x1,y1;x2,y2;...>] [--box <x,y,w,h>] [--arrow <x1,y1,x2,y2>] [--note <x,y,text>] [--color <#rrggbb>] [--document <file.svml>] [--composition <id>] [--project <directory>]
  comments resolve|reopen|remove <comment-id> [--text <message>] [--project <directory>]
  auth status|login|logout [--environment <id>]
  execution start|status
  execution start accepts --data-root <directory>
  execution capabilities|doctor [capability]
  execution quote|submit|run <capability> --input <file|-> [--resources <file>]
  execution submit|run accept --invocation-id <uuid>; run also accepts --to <path> [--adopt] [--output <name>] [--resource <name>] [--name <label>] [--project <directory>]
  execution inspect|wait|cancel|publication <invocation>
  execution resource <invocation> --output <name> --resource <name> --to <file>
  nle open|validate [file.svml] [--project <directory>] [--composition <id>]
  nle inspect [file.svml] [--composition <id>] [--item <id>|--track <id>|--mix|--at <sec|f:frame>|--catalog]
  nle apply [file.svml] --input <ops.json|-> [--composition <id>] [--if-revision <rev>] [--dry-run] [--no-save]
  nle apply --schema [filter]
  nle undo|redo [file.svml] [--steps <n>] [--no-save]
  nle frame [file.svml] --at <seconds|f:frame,...> --to <file.png|dir> [--width <px>] [--height <px>] [--background <#rrggbb>] [--alpha opaque|straight]
  nle export [file.svml] --to <project-relative-path> [--composition <id>] [--in <sec|f:frame>] [--out <sec|f:frame>] [--at <sec|f:frame>] [--format mp4|mp4-hevc|mov-prores422hq|mov-prores4444|webm-vp9|gif|webp|png|jpg|wav-16|wav-24|mp3|aac|flac] [--alpha opaque|straight] [--quality draft|standard|high] [--loop <n>] [--stems] [--buses <id1,id2>] [--sample-rate <hz>] [--channels 1|2] [--bitrate <kbps>] [--profile <file>] [--renderer chromium]
  canvas create <file.canvas.json> --name <name>
  canvas open|inspect|catalog [file.canvas.json] [--project <directory>]
  canvas node|history [file.canvas.json] <node>
  canvas apply [file.canvas.json] --input <file|->
  canvas quote|invoke [file.canvas.json] <node> [--environment <id>] [--endpoint <id>]
  canvas invoke also requires --if-revision <revision> and accepts --invocation-id <uuid>
  canvas adopt [file.canvas.json] <node> --input <file|->

Use --json for structured output and --endpoint-file for an explicitly selected local Host.
Use --help or --version without starting the Host.
`;

const common = {
  help: { type: "boolean", short: "h" },
  json: { type: "boolean" },
} as const;

function argumentsFor(raw: string[], group: string, action: string) {
  const options = {
    ...common,
    "endpoint-file": { type: "string" } as const,
    ...(group === "open" ? { "no-open": { type: "boolean" }, mode: { type: "string" } } as const : {}),
    ...(group === "context" ? { project: { type: "string" }, surface: { type: "string" } } as const : {}),
    ...(group === "inbox" ? { project: { type: "string" }, all: { type: "boolean" }, "claimed-by": { type: "string" } } as const : {}),
    ...(group === "project" && action === "create" ? { dir: { type: "string" }, root: { type: "string" } } as const : {}),
    ...(group === "project" && action === "init" ? { name: { type: "string" } } as const : {}),
    ...(group === "library" && action === "list" ? { kind: { type: "string" }, refresh: { type: "boolean" } } as const : {}),
    ...(group === "library" && action === "install" ? {
      version: { type: "string" }, asset: { type: "boolean" }, card: { type: "boolean" }, global: { type: "boolean" }, project: { type: "string" },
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
    ...(group === "execution" || group === "auth" || group === "canvas" && ["quote", "invoke"].includes(action) ? { environment: { type: "string" } } as const : {}),
    ...(group === "auth" && action === "login" ? { manual: { type: "boolean" }, "no-open": { type: "boolean" } } as const : {}),
    ...(group === "nle" || group === "canvas" || group === "asset" || group === "component" || group === "comments" || (group === "execution" && action === "run") ? { project: { type: "string" } } as const : {}),
    ...(group === "comments" && action === "list" ? { status: { type: "string" }, document: { type: "string" }, composition: { type: "string" } } as const : {}),
    ...(group === "comments" && action === "add" ? { at: { type: "string" }, text: { type: "string" }, path: { type: "string" }, box: { type: "string" }, arrow: { type: "string" }, note: { type: "string" }, color: { type: "string" }, document: { type: "string" }, composition: { type: "string" } } as const : {}),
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
    ...(group === "component" && action === "list" ? { role: { type: "string" }, scope: { type: "string" } } as const : {}),
    ...(group === "execution" && ["quote", "submit", "run"].includes(action) ? {
      endpoint: { type: "string" }, input: { type: "string" }, resources: { type: "string" },
    } as const : {}),
    ...(group === "execution" && ["submit", "run"].includes(action) ? { "invocation-id": { type: "string" } } as const : {}),
    ...(group === "execution" && action === "run" ? {
      output: { type: "string" }, resource: { type: "string" }, to: { type: "string" }, adopt: { type: "boolean" }, name: { type: "string" },
    } as const : {}),
    ...(group === "execution" && action === "resource" ? { output: { type: "string" }, resource: { type: "string" }, to: { type: "string" } } as const : {}),
    ...((group === "nle" || group === "canvas") && action === "open" ? { "no-open": { type: "boolean" } } as const : {}),
    ...(group === "canvas" && action === "create" ? { name: { type: "string" } } as const : {}),
    ...(group === "canvas" && ["apply", "adopt"].includes(action) ? { input: { type: "string" } } as const : {}),
    ...(group === "canvas" && ["quote", "invoke"].includes(action) ? { endpoint: { type: "string" } } as const : {}),
    ...(group === "canvas" && action === "invoke" ? { "if-revision": { type: "string" } } as const : {}),
    ...(group === "canvas" && action === "invoke" ? { "invocation-id": { type: "string" } } as const : {}),
    ...(group === "nle" && ["inspect", "validate", "apply", "frame", "export"].includes(action) ? { composition: { type: "string" } } as const : {}),
    ...(group === "nle" && action === "inspect" ? {
      item: { type: "string" }, track: { type: "string" }, mix: { type: "boolean" },
      at: { type: "string" }, catalog: { type: "boolean" },
    } as const : {}),
    ...(group === "nle" && action === "apply" ? {
      input: { type: "string" }, "if-revision": { type: "string" },
      "dry-run": { type: "boolean" }, "no-save": { type: "boolean" }, schema: { type: "boolean" },
    } as const : {}),
    ...(group === "nle" && ["undo", "redo"].includes(action) ? {
      steps: { type: "string" }, "no-save": { type: "boolean" },
    } as const : {}),
    ...(group === "nle" && action === "frame" ? {
      at: { type: "string" }, to: { type: "string" }, width: { type: "string" }, height: { type: "string" },
      background: { type: "string" }, alpha: { type: "string" },
    } as const : {}),
    ...(group === "nle" && action === "export" ? {
      to: { type: "string" }, profile: { type: "string" }, renderer: { type: "string" },
      in: { type: "string" }, out: { type: "string" }, at: { type: "string" },
      format: { type: "string" }, alpha: { type: "string" },
      quality: { type: "string" }, loop: { type: "string" }, stems: { type: "boolean" }, buses: { type: "string" },
      "sample-rate": { type: "string" }, channels: { type: "string" }, bitrate: { type: "string" },
      width: { type: "string" }, height: { type: "string" }, background: { type: "string" },
    } as const : {}),
  };
  return parseArgs({ args: raw, options, allowPositionals: true, strict: true });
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

  const isTopLevelOpen = group === "open";
  const isTopLevelContext = group === "context";
  const isDefaultInboxList = group === "inbox" && (maybeAction === undefined || maybeAction.startsWith("-"));
  const action = isTopLevelOpen ? "open"
    : isTopLevelContext ? "context"
    : isDefaultInboxList ? "list"
    : maybeAction;
  const rest = isTopLevelOpen || isTopLevelContext || isDefaultInboxList ? args.slice(1) : tail;

  const actions: Readonly<Record<string, readonly string[]>> = {
    open: ["open"],
    context: ["context"],
    inbox: ["list", "claim", "dismiss"],
    host: ["start", "status", "stop"],
    project: ["list", "create", "init", "inspect"],
    library: ["list", "install"],
    asset: ["list", "inspect", "reinterpret", "import"],
    component: ["list", "inspect", "check"],
    comments: ["list", "add", "resolve", "reopen", "remove"],
    auth: ["status", "login", "logout"],
    execution: ["start", "status", "capabilities", "doctor", "quote", "submit", "run", "inspect", "wait", "cancel", "publication", "resource"],
    nle: ["open", "inspect", "validate", "apply", "undo", "redo", "frame", "export"],
    canvas: ["create", "open", "inspect", "catalog", "node", "apply", "history", "quote", "invoke", "adopt"],
  };
  if (action === undefined || !Object.hasOwn(actions, group) || !actions[group]!.includes(action)) {
    throw new CliUsageError("Unknown Hypit command. Run hypit --help.");
  }
  const { values, positionals } = argumentsFor(rest, group, action);
  const text = (name: keyof typeof values) => {
    const value = values[name];
    return typeof value === "string" ? value : undefined;
  };
  const [subject, canvasNode] = positionals;
  const takesSubject = group === "open"
    || (group === "inbox" && (action === "claim" || action === "dismiss"))
    || group === "canvas"
    || group === "nle"
    || (group === "asset" && action !== "list")
    || (group === "component" && action !== "list")
    || (group === "comments" && !["list", "add"].includes(action))
    || (group === "project" && action !== "list")
    || (group === "library" && action === "install")
    || group === "execution" && !["start", "status", "capabilities"].includes(action);
  const takesNode = group === "canvas" && ["node", "history", "quote", "invoke", "adopt"].includes(action);
  if (positionals.length > (takesNode ? 2 : takesSubject ? 1 : 0)) throw new CliUsageError("Unexpected positional argument.");
  if (group === "canvas" && action === "create" && subject === undefined) throw new CliUsageError("canvas create requires a document path.");
  if (group === "inbox" && (action === "claim" || action === "dismiss") && subject === undefined) {
    throw new CliUsageError(`inbox ${action} requires a handoff id.`);
  }
  if (group === "project" && action === "create" && subject === undefined) throw new CliUsageError("project create requires a project name.");
  const endpointFile = text("endpoint-file");
  const endpoint = endpointFile === undefined ? {} : { path: resolve(endpointFile) };
  const environment = text("environment");
  const environmentOption = environment === undefined ? {} : { environment };

  function output(result: CliResult) {
    process.stdout.write((!values.json && result.text !== undefined ? result.text : JSON.stringify(result.value, null, 2)) + "\n");
    if (result.failed) process.exitCode = 1;
  }

  if (group === "nle" && action === "apply" && values.schema === true) {
    output(formatNleApplySchema(subject));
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

  if (group === "host" || group === "execution" && ["start", "status"].includes(action)) {
    const service = group === "host" ? "application" : "execution";
    const name = service === "application" ? "Hypit Host" : "Execution Host";
    if (action === "status") {
      const current = await findLocalServiceEndpoint(service, endpoint);
      output(current === undefined ? { value: { status: "stopped" }, text: name + " is stopped." }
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
            },
            text: [
              current.socket ?? current.origin,
              `http ${current.origin}`,
              `release ${current.release} · process ${current.process}`,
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
      let host: NodeExecutionHostClient;
      let localHost: LocalHostClient | undefined;
      if (targetStandaloneExecution) {
        const { connectLocalExecution } = await import("./local-execution.js");
        host = await connectLocalExecution(
          explicitExecutionEndpoint === undefined ? endpoint : { path: resolve(explicitExecutionEndpoint) },
          signal,
        );
      } else {
        localHost = await connectLocalHost(endpoint, signal);
        host = new NodeExecutionHostClient({
          origin: localHost.endpoint.origin,
          token: localHost.endpoint.token,
          ...(localHost.endpoint.socket === undefined ? {} : { socket: localHost.endpoint.socket }),
        });
      }
      if (group === "auth") {
        output(await authCommand(host, action, { ...environmentOption, manual: values.manual === true, noOpen: values["no-open"] === true }, signal));
      } else {
        const picked = (["endpoint", "input", "resources", "output", "resource", "to", "project", "name"] as const).flatMap(name => {
          const value = text(name);
          return value === undefined ? [] : [[name, value] as const];
        });
        const invocation = text("invocation-id");
        output(await executionCommand(host, action, subject, {
          ...Object.fromEntries(picked), ...environmentOption, progress: !values.json && process.stderr.isTTY === true,
          adopt: values.adopt === true,
          ...(localHost === undefined ? {} : { localHost }),
          ...(invocation === undefined ? {} : { invocation }),
        }, signal));
      }
      return;
    }

    const host = await connectLocalHost(endpoint, signal);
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
        throw new CliUsageError("hypit open --mode must be canvas, timeline or comments.");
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
      const name = text("name");
      const input = text("input");
      const expectedRevision = text("if-revision");
      const invocation = text("invocation-id");
      const endpoint = text("endpoint");
      const singleNodeShorthand = takesNode && subject !== undefined && canvasNode === undefined && !subject.toLowerCase().endsWith(".json");
      const canvasDoc = singleNodeShorthand ? undefined : subject;
      const nodeId = singleNodeShorthand ? subject : canvasNode;
      output(await canvasCommand(host, action, canvasDoc, {
        ...project, ...environmentOption, noOpen: values["no-open"] === true,
        ...(nodeId === undefined ? {} : { node: nodeId }),
        ...(name === undefined ? {} : { name }),
        ...(input === undefined ? {} : { input }),
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
        ...(invocation === undefined ? {} : { invocation }),
        ...(endpoint === undefined ? {} : { endpoint }),
      }, signal));
    } else if (group === "nle") {
      const to = text("to");
      const profile = text("profile");
      const renderer = text("renderer");
      const composition = text("composition");
      const at = text("at");
      const item = text("item");
      const track = text("track");
      const input = text("input");
      const ifRevision = text("if-revision");
      const steps = text("steps");
      const inTime = text("in");
      const outTime = text("out");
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
      output(await nleCommand(host, action, subject, {
        ...project, progress: !values.json && process.stderr.isTTY === true,
        ...(to === undefined ? {} : { to }),
        ...(profile === undefined ? {} : { profile }),
        ...(renderer === undefined ? {} : { renderer }),
        ...(composition === undefined ? {} : { composition }),
        ...(at === undefined ? {} : { at }),
        ...(item === undefined ? {} : { item }),
        ...(track === undefined ? {} : { track }),
        ...(values.mix === true ? { mix: true } : {}),
        ...(values.catalog === true ? { catalog: true } : {}),
        ...(input === undefined ? {} : { input }),
        ...(ifRevision === undefined ? {} : { ifRevision }),
        ...(values["dry-run"] === true ? { dryRun: true } : {}),
        ...(values["no-save"] === true ? { noSave: true } : {}),
        ...(steps === undefined ? {} : { steps }),
        ...(inTime === undefined ? {} : { inTime }),
        ...(outTime === undefined ? {} : { outTime }),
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
        noOpen: values["no-open"] === true,
      }, signal));
    } else if (group === "asset") {
      const kind = text("kind");
      const to = text("to");
      const name = text("name");
      const folder = text("folder");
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
        ...(kind === undefined ? {} : { kind }),
        ...(to === undefined ? {} : { to }),
        ...(name === undefined ? {} : { name }),
        ...(folder === undefined ? {} : { folder }),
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
      }, signal));
    } else if (group === "component") {
      const role = text("role");
      const scope = text("scope");
      output(await componentCommand(host, action, subject, {
        ...project,
        ...(role === undefined ? {} : { role }),
        ...(scope === undefined ? {} : { scope }),
      }, signal));
    } else if (group === "comments") {
      const status = text("status");
      const document = text("document");
      const composition = text("composition");
      const at = text("at");
      const message = text("text");
      const pathMark = text("path");
      const box = text("box");
      const arrow = text("arrow");
      const note = text("note");
      const color = text("color");
      output(await commentsCommand(host, action, subject, {
        ...project,
        ...(status === undefined ? {} : { status }),
        ...(document === undefined ? {} : { document }),
        ...(composition === undefined ? {} : { composition }),
        ...(at === undefined ? {} : { at }),
        ...(message === undefined ? {} : { text: message }),
        ...(pathMark === undefined ? {} : { path: pathMark }),
        ...(box === undefined ? {} : { box }),
        ...(arrow === undefined ? {} : { arrow }),
        ...(note === undefined ? {} : { note }),
        ...(color === undefined ? {} : { color }),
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
        global: values.global === true,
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
        const explicitRoot = text("root");
        const created = await host.request<{ readonly id: string; readonly name: string; readonly root: string }>(
          "/api/application/projects/create",
          {
            method: "POST",
            body: {
              name: subject!,
              ...(dir === undefined ? {} : { parentDir: resolve(dir) }),
              ...(explicitRoot === undefined ? {} : { root: resolve(explicitRoot) }),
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
      const root = subject === undefined ? await projectRoot(process.cwd()) : resolve(subject);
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
  } else {
    const owner = error instanceof LocalHostError ? error.owner ?? "host"
      : error instanceof ExecutionHostError ? error.owner ?? "execution" : "cli";
    const envelope = hypitError(error, owner);
    if (args.includes("--json")) process.stdout.write(JSON.stringify(envelope) + "\n");
    else process.stderr.write(`hypit: ${envelope.owner}/${envelope.code}: ${envelope.message}\n`);
    process.exitCode = exitStatus(envelope.category);
  }
}
