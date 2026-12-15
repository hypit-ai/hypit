import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { InvocationAddress } from "@hypit/execution";
import { projectCanvasFile } from "@hypit/project";
import {
  canvasStudioProduct,
  type CanvasAdoptionReceipt,
  type CanvasHistoryReceipt,
  type CanvasInvokeReceipt,
  type CanvasObservation,
  type CanvasQuoteReceipt,
  type CanvasStudioApplyResponse,
  type CanvasWaitReceipt,
} from "@hypit/canvas/session/protocol";
import type { LocalHostClient } from "./client.js";
import { formatExecutionQuoteText } from "./execution.js";
import { CliUsageError, readJsonInput, type CliResult } from "./io.js";
import { projectRoot } from "./nle.js";

type Options = {
  readonly project?: string;
  readonly node?: string;
  readonly name?: string;
  readonly environment?: string;
  readonly input?: string;
  readonly expectedRevision?: string;
  readonly expectedQuote?: string;
  readonly invocation?: string;
  readonly endpoint?: string;
  readonly steps?: string;
  readonly to?: string;
  readonly folder?: string;
};

type LaunchedSession = {
  readonly handle: string;
};

function parseAddressOption(raw: string, fallbackEnvironment?: string): InvocationAddress {
  const trimmed = raw.trim();
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    return { environment: trimmed.slice(0, slash), invocation: trimmed.slice(slash + 1) };
  }
  if (fallbackEnvironment !== undefined && fallbackEnvironment.trim().length > 0) {
    return { environment: fallbackEnvironment.trim(), invocation: trimmed };
  }
  throw new CliUsageError("Specify --invocation-id as <environment>/<invocation> (or pass --environment <id>).");
}

function normalizeAdoptMediaTargetPath(raw: string): string {
  const cleaned = raw.replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
  const prefixed = cleaned.startsWith("assets/") ? cleaned : `assets/${cleaned}`;
  if (prefixed.endsWith(".media.json")) return prefixed;
  const stem = prefixed.slice(prefixed.lastIndexOf("/") + 1).replace(/\.[^.]+$/u, "");
  return `${prefixed}/${stem}.media.json`;
}

function formatCanvasQuoteText(receipt: CanvasQuoteReceipt): string {
  const lines: string[] = [];
  if (receipt.quote !== undefined) {
    lines.push(formatExecutionQuoteText(receipt.quote));
  }
  lines.push(`Revision: ${receipt.revision}`);
  if (receipt.quoteId !== undefined) {
    lines.push(`Quote ID: ${receipt.quoteId}`);
  }
  for (const need of receipt.needs) {
    if (need.code === "quote-unavailable" && receipt.quote?.kind === "unavailable") continue;
    lines.push(`Need [${need.code}]${need.input ? ` (${need.input})` : ""}: ${need.message}`);
  }
  return lines.join("\n");
}

export async function canvasCommand(
  host: LocalHostClient, action: string, options: Options, signal: AbortSignal,
): Promise<CliResult> {
  if (["history", "node", "quote", "invoke", "wait", "cancel", "adopt"].includes(action) && options.node === undefined) {
    throw new CliUsageError("canvas " + action + " requires a node ID.");
  }
  if (action === "apply" && options.input === undefined) throw new CliUsageError("canvas apply requires --input (or --schema).");
  if (action === "invoke" && options.expectedRevision === undefined) throw new CliUsageError("canvas invoke requires --if-revision.");

  const root = options.project === undefined
    ? await projectRoot(process.cwd())
    : await projectRoot(await realpath(resolve(options.project)));
  const path = projectCanvasFile;
  const project = await host.openProject(root, signal);
  let session: LaunchedSession | undefined;
  try {
    session = await host.request<LaunchedSession>("/api/application/sessions", {
      method: "POST",
      body: {
        project: project.handle,
        product: canvasStudioProduct,
        input: { document: path, historyKey: "cli" },
        browser: false,
      },
      signal,
    });
    const sessionApi = `/sessions/${encodeURIComponent(session.handle)}/api/`;
    const post = <T>(endpoint: string, body: unknown) =>
      host.request<T>(sessionApi + endpoint, { method: "POST", body, signal });
    const node = options.node;
    switch (action) {
      case "inspect": {
        const board = await post<CanvasObservation>("observe", { kind: "board" });
        if (board.kind !== "board") throw new Error("Canvas Host returned an unexpected observation.");
        const { revision, document: doc } = board;
        return { value: { path, revision, document: doc }, text: `${doc.name} · ${doc.nodes.length} cards\n${path}\nRevision ${revision}` };
      }
      case "catalog": return { value: await post("observe", { kind: "catalog" }) };
      case "node":
      case "history": return { value: await post("observe", { kind: action, node }) };
      case "apply": {
        const raw = await readJsonInput(options.input!);
        let body: unknown = raw;
        if (options.expectedRevision !== undefined) {
          if (Array.isArray(raw)) {
            body = { expectedRevision: options.expectedRevision, operations: raw };
          } else if (raw !== null && typeof raw === "object") {
            body = { ...(raw as Record<string, unknown>), expectedRevision: options.expectedRevision };
          }
        }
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
        if (action === "quote") {
          const receipt = await post<CanvasQuoteReceipt>("quote", request);
          return { value: receipt, text: formatCanvasQuoteText(receipt), failed: receipt.quoteId === undefined };
        }
        const value = await post<CanvasInvokeReceipt>("invocations", {
          ...request,
          ...(options.expectedRevision === undefined ? {} : { expectedRevision: options.expectedRevision }),
          ...(options.expectedQuote === undefined ? {} : { expectedQuote: options.expectedQuote }),
          ...(options.invocation === undefined ? {} : { invocation: options.invocation }),
        });
        return {
          value,
          text: `${value.address.environment}/${value.address.invocation} · ${value.admission}${"issue" in value ? "\n" + value.issue : ""}`,
          failed: value.admission !== "accepted",
        };
      }
      case "wait": {
        const address = options.invocation === undefined ? undefined : parseAddressOption(options.invocation, options.environment);
        const value = await post<CanvasWaitReceipt>("invocations/wait", {
          node,
          ...(address === undefined ? {} : { address }),
        });
        const waitedRun = value.waited === undefined
          ? undefined
          : value.runs.find(run => run.address.environment === value.waited!.environment && run.address.invocation === value.waited!.invocation);
        if (value.current?.kind === "resource") {
          const sel = value.current;
          return {
            value,
            text: `${node} · ready (${sel.address.environment}/${sel.address.invocation} -> ${sel.output}/${sel.resource})\nRevision ${value.revision}`,
          };
        }
        const phase = waitedRun?.phase ?? (value.current?.kind === "invocation" ? "running" : "idle");
        const issue = waitedRun?.issue ? `\n${waitedRun.issue}` : "";
        return {
          value,
          text: `${node} · ${phase}${issue}`,
          failed: phase !== "idle",
        };
      }
      case "cancel": {
        let address = options.invocation === undefined ? undefined : parseAddressOption(options.invocation, options.environment);
        if (address === undefined) {
          const board = await post<CanvasObservation>("observe", { kind: "board" });
          if (board.kind !== "board") throw new Error("Canvas Host returned an unexpected observation.");
          const current = board.document.results[node!]?.current;
          if (current?.kind !== "invocation") {
            throw new CliUsageError(`Node ${node} has no active in-flight invocation to cancel (pass --invocation-id <env>/<id> to cancel a specific attached run).`);
          }
          address = current.address;
        }
        const value = await post<unknown>("invocations/cancel", { node, address });
        return { value, text: `Cancelled ${address.environment}/${address.invocation}` };
      }
      case "adopt": {
        if (options.input !== undefined) {
          const body = await readJsonInput(options.input);
          if (body === null || typeof body !== "object" || Array.isArray(body)) {
            throw new CliUsageError("Adoption input must contain selection and target.");
          }
          const value = await post<CanvasAdoptionReceipt>("adoptions", { ...body, node });
          return { value, text: value.reference.path };
        }
        const board = await post<CanvasObservation>("observe", { kind: "board" });
        if (board.kind !== "board") throw new Error("Canvas Host returned an unexpected observation.");
        const current = board.document.results[node!]?.current;
        if (current?.kind !== "resource") {
          throw new CliUsageError(
            current?.kind === "invocation"
              ? `Node ${node} is still running (${current.address.environment}/${current.address.invocation}); run \`hypit canvas wait ${node}\` first.`
              : `Node ${node} has no selected output to adopt (run \`hypit canvas invoke\` + \`wait\` or pass --input).`,
          );
        }
        const value = await post<CanvasAdoptionReceipt>("adoptions", {
          node,
          selection: { address: current.address, output: current.output, resource: current.resource },
          target: {
            kind: "media",
            ...(options.to === undefined ? {} : { path: normalizeAdoptMediaTargetPath(options.to) }),
            ...(options.name === undefined ? {} : { displayName: options.name }),
            ...(options.folder === undefined ? {} : { folder: options.folder }),
          },
        });
        return { value, text: value.reference.path };
      }
      default: throw new CliUsageError("Unknown Canvas command.");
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
