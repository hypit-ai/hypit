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
import { canvasCommand } from "./cli/canvas.js";
import { LocalHostError, connectLocalHost, stopLocalHost } from "./cli/client.js";
import { authCommand, executionCommand } from "./cli/execution.js";
import { CliUsageError, type CliResult } from "./cli/io.js";
import { nleCommand, projectRoot } from "./cli/nle.js";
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
  auth status|login|logout [--environment <id>]
  execution start|status
  execution start accepts --data-root <directory>
  execution capabilities|doctor [capability]
  execution quote|submit <capability> --input <file|-> [--resources <file>]
  execution submit accepts --invocation-id <uuid>
  execution inspect|wait|cancel|publication <invocation>
  execution resource <invocation> --output <name> --resource <name> --to <file>
  transcript align <transcript.json|-> --words <words.json|-> --end <seconds> [--start <seconds>] --to <file>
  nle open|inspect <file.svml> [--project <directory>]
  nle export <file.svml> --to <project-relative.mp4> [--profile <file>] [--renderer chromium|electron]
  canvas create <file.canvas.json> --name <name>
  canvas open|inspect|catalog <file.canvas.json> [--project <directory>]
  canvas node|history <file.canvas.json> <node>
  canvas apply <file.canvas.json> --input <file|->
  canvas quote|invoke <file.canvas.json> <node> [--environment <id>] [--endpoint <id>]
  canvas invoke also requires --if-revision <revision> and accepts --invocation-id <uuid>
  canvas adopt <file.canvas.json> <node> --input <file|->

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
    ...(group !== "transcript" ? { "endpoint-file": { type: "string" } } as const : {}),
    ...(group === "open" ? { "no-open": { type: "boolean" }, mode: { type: "string" } } as const : {}),
    ...(group === "context" ? { project: { type: "string" }, surface: { type: "string" } } as const : {}),
    ...(group === "inbox" ? { project: { type: "string" }, all: { type: "boolean" }, "claimed-by": { type: "string" } } as const : {}),
    ...(group === "project" && action === "create" ? { dir: { type: "string" }, root: { type: "string" } } as const : {}),
    ...(group === "project" && action === "init" ? { name: { type: "string" } } as const : {}),
    ...(group === "transcript" ? {
      words: { type: "string" }, start: { type: "string" }, end: { type: "string" }, to: { type: "string" },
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
    ...(group === "nle" || group === "canvas" ? { project: { type: "string" } } as const : {}),
    ...(group === "execution" && ["quote", "submit"].includes(action) ? {
      endpoint: { type: "string" }, input: { type: "string" }, resources: { type: "string" },
    } as const : {}),
    ...(group === "execution" && action === "submit" ? { "invocation-id": { type: "string" } } as const : {}),
    ...(group === "execution" && action === "resource" ? { output: { type: "string" }, resource: { type: "string" }, to: { type: "string" } } as const : {}),
    ...((group === "nle" || group === "canvas") && action === "open" ? { "no-open": { type: "boolean" } } as const : {}),
    ...(group === "canvas" && action === "create" ? { name: { type: "string" } } as const : {}),
    ...(group === "canvas" && ["apply", "adopt"].includes(action) ? { input: { type: "string" } } as const : {}),
    ...(group === "canvas" && ["quote", "invoke"].includes(action) ? { endpoint: { type: "string" } } as const : {}),
    ...(group === "canvas" && action === "invoke" ? { "if-revision": { type: "string" } } as const : {}),
    ...(group === "canvas" && action === "invoke" ? { "invocation-id": { type: "string" } } as const : {}),
    ...(group === "nle" && action === "export" ? { to: { type: "string" }, profile: { type: "string" }, renderer: { type: "string" } } as const : {}),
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
    auth: ["status", "login", "logout"],
    execution: ["start", "status", "capabilities", "doctor", "quote", "submit", "inspect", "wait", "cancel", "publication", "resource"],
    transcript: ["align"],
    nle: ["open", "inspect", "export"],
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
    || (group === "project" && action !== "list")
    || group === "transcript"
    || group === "execution" && !["start", "status", "capabilities"].includes(action);
  const takesNode = group === "canvas" && ["node", "history", "quote", "invoke", "adopt"].includes(action);
  if (positionals.length > (takesNode ? 2 : takesSubject ? 1 : 0)) throw new CliUsageError("Unexpected positional argument.");
  if ((group === "nle" || group === "canvas") && subject === undefined) throw new CliUsageError(group + " requires a document path.");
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
    if (group === "transcript") {
      const { transcriptAlignCommand } = await import("./cli/transcript.js");
      output(await transcriptAlignCommand(subject, text("words"), text("start"), text("end"), text("to"), signal));
      return;
    }
    if (group === "auth" || group === "execution") {
      const explicitExecutionEndpoint = text("execution-endpoint-file");
      const targetStandaloneExecution = explicitExecutionEndpoint !== undefined
        || (endpoint.path !== undefined && await readLocalServiceEndpoint("execution", endpoint) !== undefined);
      let host: NodeExecutionHostClient;
      if (targetStandaloneExecution) {
        const { connectLocalExecution } = await import("./local-execution.js");
        host = await connectLocalExecution(
          explicitExecutionEndpoint === undefined ? endpoint : { path: resolve(explicitExecutionEndpoint) },
          signal,
        );
      } else {
        const localHost = await connectLocalHost(endpoint, signal);
        host = new NodeExecutionHostClient({
          origin: localHost.endpoint.origin,
          token: localHost.endpoint.token,
          ...(localHost.endpoint.socket === undefined ? {} : { socket: localHost.endpoint.socket }),
        });
      }
      if (group === "auth") {
        output(await authCommand(host, action, { ...environmentOption, manual: values.manual === true, noOpen: values["no-open"] === true }, signal));
      } else {
        const picked = (["endpoint", "input", "resources", "output", "resource", "to"] as const).flatMap(name => {
          const value = text(name);
          return value === undefined ? [] : [[name, value] as const];
        });
        const invocation = text("invocation-id");
        output(await executionCommand(host, action, subject, {
          ...Object.fromEntries(picked), ...environmentOption, progress: !values.json && process.stderr.isTTY === true,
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
      const bootstrap = await host.bootstrapUrl(route, signal);
      if (values["no-open"] === true) {
        output({ value: { route, url: semanticUrl, bootstrapUrl: bootstrap.url }, text: bootstrap.url });
        return;
      }
      openBrowser(bootstrap.url);
      const otherBrowser = await host.bootstrapUrl(route, signal);
      output({
        value: { route, url: semanticUrl, bootstrapUrl: otherBrowser.url },
        text: `${semanticUrl}\nOther browser: ${otherBrowser.url}`,
      });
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
      output(await canvasCommand(host, action, subject!, {
        ...project, ...environmentOption, noOpen: values["no-open"] === true,
        ...(canvasNode === undefined ? {} : { node: canvasNode }),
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
      output(await nleCommand(host, action, subject!, {
        ...project, progress: !values.json && process.stderr.isTTY === true,
        ...(to === undefined ? {} : { to }),
        ...(profile === undefined ? {} : { profile }),
        ...(renderer === undefined ? {} : { renderer }),
        noOpen: values["no-open"] === true,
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
