import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  type CanvasAdoptionReceipt, type CanvasInvokeReceipt, type CanvasObservation, type CanvasQuoteReceipt,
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

export async function canvasCommand(
  host: LocalHostClient, action: string, document: string | undefined, options: Options, signal: AbortSignal,
): Promise<CliResult> {
  if (action === "create" && options.name === undefined) throw new CliUsageError("canvas create requires --name.");
  if (action === "create" && document === undefined) throw new CliUsageError("canvas create requires a document path.");
  if (["history", "node", "quote", "invoke", "adopt"].includes(action) && options.node === undefined) {
    throw new CliUsageError("canvas " + action + " requires a node ID.");
  }
  if (["apply", "adopt"].includes(action) && options.input === undefined) throw new CliUsageError("canvas " + action + " requires --input.");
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
  try {
    const prefix = `/api/application/project-leases/${encodeURIComponent(project.handle)}/canvas/`;
    const post = <T>(operation: string, value: unknown) => host.request<T>(prefix + operation,
      { method: "POST", body: { document: path, value }, signal });
    const node = options.node;
    switch (action) {
      case "create":
      case "inspect": {
        const board = action === "create" ? await post<CanvasObservation>("create", { name: options.name })
          : await post<CanvasObservation>("observe", { kind: "board" });
        if (board.kind !== "board") throw new Error("Canvas Host returned an unexpected observation.");
        const { revision, document } = board;
        return { value: { path, revision, document }, text: `${document.name} · ${document.nodes.length} cards\n${path}\nRevision ${revision}` };
      }
      case "catalog": return { value: await post("observe", { kind: "catalog" }) };
      case "node":
      case "history": return { value: await post("observe", { kind: action, node }) };
      case "apply": {
        const value = await post<{ readonly revision: string }>("command", await readJsonInput(options.input!));
        return { value, text: "Saved " + value.revision };
      }
      case "quote":
      case "invoke": {
        const request = { node, ...(options.environment === undefined ? {} : { environment: options.environment }),
          ...(options.endpoint === undefined ? {} : { endpoint: options.endpoint }) };
        if (action === "quote") return { value: await post<CanvasQuoteReceipt>("quote", request) };
        const value = await post<CanvasInvokeReceipt>("invoke", { ...request,
          ...(options.expectedRevision === undefined ? {} : { expectedRevision: options.expectedRevision }),
          ...(options.invocation === undefined ? {} : { invocation: options.invocation }) });
        return { value, text: `${value.address.environment}/${value.address.invocation} · ${value.admission}${"issue" in value ? "\n" + value.issue : ""}`,
          failed: value.admission !== "accepted" };
      }
      case "adopt": {
        const body = await readJsonInput(options.input!);
        if (body === null || typeof body !== "object" || Array.isArray(body)) throw new CliUsageError("Adoption input must contain selection and target.");
        const value = await post<CanvasAdoptionReceipt>("adopt", { ...body, node });
        return { value, text: value.reference.path };
      }
      default: throw new CliUsageError("Unknown Canvas command.");
    }
  } finally {
    await host.closeProject(project.handle);
  }
}
