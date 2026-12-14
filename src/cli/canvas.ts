import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type {
  CanvasAdoptionReceipt,
  CanvasHistoryReceipt,
  CanvasInvokeReceipt,
  CanvasObservation,
  CanvasQuoteReceipt,
  CanvasStudioApplyResponse,
} from "@hypit/canvas/session/protocol";
import type { LocalHostClient } from "./client.js";
import { CliUsageError, readJsonInput, type CliResult } from "./io.js";
import { projectRoot } from "./nle.js";
import { openBrowser } from "./terminal.js";

type Options = {
  readonly project?: string;
  readonly node?: string;
  readonly name?: string;
  readonly environment?: string;
  readonly input?: string;
  readonly expectedRevision?: string;
  readonly invocation?: string;
  readonly endpoint?: string;
  readonly steps?: string;
  readonly noOpen: boolean;
};

async function existingParent(path: string): Promise<string> {
  try { await realpath(path); return path; }
  catch (error) {
    const parent = dirname(path);
    if (parent === path || !(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    return await existingParent(parent);
  }
}

function buildApplyBody(rawInput: unknown, expectedRevision?: string): unknown {
  if (Array.isArray(rawInput)) {
    return expectedRevision === undefined
      ? { operations: rawInput }
      : { expectedRevision, operations: rawInput };
  }
  if (rawInput !== null && typeof rawInput === "object") {
    const obj = rawInput as Record<string, unknown>;
    if (Array.isArray(obj.operations)) {
      return expectedRevision === undefined ? obj : { ...obj, expectedRevision };
    }
    if (typeof obj.kind === "string") {
      return expectedRevision === undefined ? obj : { ...obj, expectedRevision };
    }
  }
  throw new CliUsageError("canvas apply --input must be an operation object, an operations array, or { expectedRevision?, operations: [...] }.");
}

export async function canvasCommand(
  host: LocalHostClient, action: string, document: string | undefined, options: Options, signal: AbortSignal,
): Promise<CliResult> {
  if (action === "create" && options.name === undefined) throw new CliUsageError("canvas create requires --name.");
  if (action === "create" && document === undefined) throw new CliUsageError("canvas create requires a document path.");
  if (["history", "node", "quote", "invoke", "adopt"].includes(action) && options.node === undefined) {
    throw new CliUsageError("canvas " + action + " requires a node ID.");
  }
  if (["apply", "adopt"].includes(action) && options.input === undefined) {
    throw new CliUsageError(action === "apply"
      ? "canvas apply requires --input <ops.json|-> (or run hypit canvas apply --schema)."
      : "canvas adopt requires --input.");
  }
  if (action === "invoke" && options.expectedRevision === undefined) throw new CliUsageError("canvas invoke requires --if-revision.");

  const explicitRoot = options.project === undefined ? undefined : await projectRoot(await realpath(resolve(options.project)));
  const resolvedDoc = document === undefined
    ? resolve(explicitRoot ?? await projectRoot(process.cwd()), "canvas.json")
    : resolve(explicitRoot ?? process.cwd(), document);
  const parent = await existingParent(dirname(resolvedDoc));
  const absolute = action === "create" ? resolve(await realpath(parent), relative(parent, resolvedDoc)) : await realpath(resolvedDoc);
  const root = explicitRoot ?? await projectRoot(action === "create" ? parent : dirname(absolute));
  const local = relative(root, absolute);
  if (local === "" || local === ".." || local.startsWith(".." + sep) || isAbsolute(local)) {
    throw new CliUsageError("Choose a Canvas inside the selected Project Boundary.");
  }
  const path = local.split(sep).join("/");
  if (action === "open") {
    const registered = await host.registerProject(root, signal);
    const route = `/projects/${encodeURIComponent(registered.id)}/canvas`;
    const semanticUrl = new URL(route, host.endpoint.origin).href;
    if (!options.noOpen) openBrowser(semanticUrl);
    return {
      value: { project: registered.id, document: path, route, url: semanticUrl },
      text: semanticUrl,
    };
  }

  const project = await host.openProject(root, signal);
  const { canvasStudioProduct } = await import("@hypit/canvas/session");
  let session: { readonly handle: string; readonly project: string; readonly url: string } | undefined;
  try {
    const input = {
      document: path,
      historyKey: "cli",
      ...(action === "create" ? { createName: options.name } : {}),
    };
    session = await host.request("/api/application/sessions", {
      method: "POST",
      body: { project: project.handle, product: canvasStudioProduct, input, browser: false },
      signal,
    });
    const routes = new URL("api/", session!.url).pathname;
    const post = <T>(route: string, body: unknown) =>
      host.request<T>(routes + route, { method: "POST", body, signal });
    const node = options.node;

    switch (action) {
      case "create":
      case "inspect": {
        const board = await post<CanvasObservation>("observe", { kind: "board" });
        if (board.kind !== "board") throw new Error("Canvas Host returned an unexpected observation.");
        const { revision, document: doc } = board;
        return { value: { path, revision, document: doc }, text: `${doc.name} · ${doc.nodes.length} cards\n${path}\nRevision ${revision}` };
      }
      case "catalog":
        return { value: await post("observe", { kind: "catalog" }) };
      case "node":
      case "history":
        return { value: await post("observe", { kind: action, node }) };
      case "apply": {
        const rawInput = await readJsonInput(options.input!);
        const body = buildApplyBody(rawInput, options.expectedRevision);
        const response = await post<CanvasStudioApplyResponse>("apply", body);
        const stepLines = response.steps.map(step => {
          const idSuffix = step.ids && step.ids.length > 0 ? `  ids=${step.ids.join(",")}` : "";
          return `  #${step.index} ${step.kind} (${step.commands} cmd)${idSuffix}`;
        });
        return {
          value: response,
          text: [
            `APPLIED ${path}  rev ${response.baseRevision} -> ${response.revision} · ${response.commandCount} cmd(s)`,
            ...stepLines,
          ].join("\n"),
        };
      }
      case "undo":
      case "redo": {
        const requestedSteps = options.steps === undefined ? 1 : Number(options.steps);
        if (!Number.isSafeInteger(requestedSteps) || requestedSteps < 1) {
          throw new CliUsageError(`canvas ${action} --steps must be a positive integer.`);
        }
        const initial = await post<CanvasObservation>("observe", { kind: "board" });
        if (initial.kind !== "board") throw new Error("Canvas Host returned an unexpected observation.");
        const baseRevision = initial.revision;
        let last: CanvasHistoryReceipt | undefined;
        let stepsApplied = 0;
        const touchedNodes = new Set<string>();
        for (let i = 0; i < requestedSteps; i++) {
          const stepResult = await post<CanvasHistoryReceipt>("history/" + action, {});
          last = stepResult;
          if (stepResult.nodes.length === 0) break;
          stepsApplied += 1;
          for (const touched of stepResult.nodes) touchedNodes.add(touched);
        }
        const revision = last?.revision ?? baseRevision;
        const result = {
          document: path,
          stepsApplied,
          baseRevision,
          revision,
          nodes: [...touchedNodes],
          undo: last?.undo ?? 0,
          redo: last?.redo ?? 0,
        };
        return {
          value: result,
          text: stepsApplied === 0
            ? `Nothing to ${action} on ${path} (rev ${revision}).`
            : `${action.toUpperCase()} ${stepsApplied} step(s) on ${path}: rev ${baseRevision} -> ${revision}.`,
        };
      }
      case "quote":
      case "invoke": {
        const request = {
          node,
          ...(options.environment === undefined ? {} : { environment: options.environment }),
          ...(options.endpoint === undefined ? {} : { endpoint: options.endpoint }),
        };
        if (action === "quote") return { value: await post<CanvasQuoteReceipt>("quote", request) };
        const value = await post<CanvasInvokeReceipt>("invocations", {
          ...request,
          ...(options.expectedRevision === undefined ? {} : { expectedRevision: options.expectedRevision }),
          ...(options.invocation === undefined ? {} : { invocation: options.invocation }),
        });
        return {
          value,
          text: `${value.address.environment}/${value.address.invocation} · ${value.admission}${"issue" in value ? "\n" + value.issue : ""}`,
          failed: value.admission !== "accepted",
        };
      }
      case "adopt": {
        const body = await readJsonInput(options.input!);
        if (body === null || typeof body !== "object" || Array.isArray(body)) {
          throw new CliUsageError("Adoption input must contain selection and target.");
        }
        const value = await post<CanvasAdoptionReceipt>("adoptions", { ...body, node });
        return { value, text: value.reference.path };
      }
      default:
        throw new CliUsageError("Unknown Canvas command.");
    }
  } finally {
    try {
      if (session !== undefined) {
        await host.request(`/api/application/sessions/${encodeURIComponent(session.handle)}`, { method: "DELETE" });
      }
    } finally {
      await host.closeProject(project.handle);
    }
  }
}
