import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { format as formatUtil } from "node:util";
import { InvocationIdentityConflict, InvocationRejected } from "@hypit/execution";
import { ExecutionHostError } from "@hypit/execution/node";
import { hypitError } from "@hypit/project";
import {
  actionsForTiers,
  createActionContext,
  executeAction,
  parseActionTiers,
  type ActionDefinition,
  type ActionResult,
  type ActionTier,
} from "../actions/index.js";
import { createLocalHostConnector, LocalHostError } from "../cli/client.js";
import type { LocalServiceEndpointOptions } from "../local-endpoint.js";
import { hypitRelease } from "../release.js";

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

type JsonRpcRequestId = string | number;
type JsonRpcErrorId = JsonRpcRequestId | null;

type JsonRpcRequest = {
  readonly jsonrpc: "2.0";
  readonly id?: JsonRpcRequestId;
  readonly method: string;
  readonly params?: unknown;
};

function isValidRequestId(value: unknown): value is JsonRpcRequestId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function inFlightKey(id: JsonRpcRequestId): string {
  return `${typeof id}:${String(id)}`;
}

type McpResourceSpec = {
  readonly uri: string;
  readonly name: string;
  readonly description: string;
  readonly mimeType: string;
  readonly candidatePaths: readonly string[];
};

const moduleDir = resolve(fileURLToPath(new URL(".", import.meta.url)));
const packageRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));

const MCP_RESOURCES: readonly McpResourceSpec[] = [
  {
    uri: "hypit://spec/svml",
    name: "SVML Timeline Specification",
    description: "Complete Hypit SVML data model, temporal semantics, 3D spaces, cameras, rigs, masks, animations, and audio routing.",
    mimeType: "text/markdown",
    candidatePaths: [
      resolve(moduleDir, "packages/nle/SVML.md"),
      resolve(moduleDir, "SVML.md"),
      resolve(packageRoot, "packages/nle/SVML.md"),
      resolve(packageRoot, "node_modules/@hypit/nle/SVML.md"),
      resolve(packageRoot, "SVML.md"),
    ],
  },
  {
    uri: "hypit://spec/sdk",
    name: "Hypit Component & Render SDK Contract",
    description: "Authoring contract for zero-node_modules project components, shader operators, transitions, and browser scene bundles.",
    mimeType: "text/markdown",
    candidatePaths: [
      resolve(moduleDir, "skills/hypit/references/contracts/components-and-render.md"),
      resolve(packageRoot, "skills/hypit/references/contracts/components-and-render.md"),
      resolve(packageRoot, "skills/hypit/SKILL.md"),
    ],
  },
];

async function readResourceText(resource: McpResourceSpec): Promise<string> {
  const embedded = (globalThis as { __HYPIT_MCP_EMBEDDED_RESOURCES__?: Readonly<Record<string, string>> })
    .__HYPIT_MCP_EMBEDDED_RESOURCES__;
  const inline = embedded?.[resource.uri];
  if (typeof inline === "string" && inline.length > 0) return inline;
  for (const candidate of resource.candidatePaths) {
    try {
      return await readFile(candidate, "utf8");
    } catch {
      // Try next fallback location.
    }
  }
  throw new Error(`Resource ${resource.uri} is unavailable in this distribution.`);
}

export type HypitMcpServerOptions = {
  readonly profile?: string;
  readonly tiers?: string;
  readonly endpoint?: LocalServiceEndpointOptions;
  readonly executionEndpointFile?: string;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
};

export type McpToolDescriptor = {
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations: {
    readonly title: string;
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: boolean;
  };
};

export function toMcpToolDescriptor(action: ActionDefinition, includeTopLevelTitle = false): McpToolDescriptor {
  return {
    name: action.mcpName,
    ...(includeTopLevelTitle ? { title: action.title } : {}),
    description: action.description,
    inputSchema: action.inputSchema,
    annotations: {
      title: action.title,
      readOnlyHint: action.annotations.readOnlyHint,
      destructiveHint: action.annotations.destructiveHint,
      idempotentHint: action.annotations.idempotentHint,
      openWorldHint: action.annotations.openWorldHint,
    },
  };
}

function formatErrorEnvelope(error: unknown): Readonly<Record<string, unknown>> {
  if (error instanceof InvocationIdentityConflict) {
    return hypitError(Object.assign(error, { category: "conflict", code: "invocation-conflict" }), "execution");
  }
  if (error instanceof InvocationRejected) {
    return hypitError(Object.assign(error, { category: "rejected", code: "invocation-rejected" }), "execution");
  }
  const explicitOwner = error !== null && typeof error === "object" && "owner" in error && typeof error.owner === "string"
    ? error.owner
    : undefined;
  const owner = error instanceof LocalHostError ? error.owner ?? "host"
    : error instanceof ExecutionHostError ? error.owner ?? "execution"
    : explicitOwner ?? "mcp";
  return hypitError(error, owner);
}

function formatToolResult(result: ActionResult): {
  readonly content: readonly (
    | { readonly type: "text"; readonly text: string }
    | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  )[];
  readonly isError?: boolean;
} {
  const payloadText = typeof result.value === "string"
    ? result.value
    : result.value === undefined
      ? (result.text ?? "")
      : (JSON.stringify(result.value, null, 2) ?? (result.text ?? ""));
  const content: (
    | { readonly type: "text"; readonly text: string }
    | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  )[] = [{ type: "text", text: payloadText }];

  if (result.images !== undefined) {
    for (const img of result.images) {
      content.push({ type: "image", data: img.data, mimeType: img.mimeType });
    }
  }
  return {
    content,
    ...(result.failed === true ? { isError: true } : {}),
  };
}

export async function runHypitMcpServer(options: HypitMcpServerOptions = {}): Promise<void> {
  const tiers: readonly ActionTier[] = parseActionTiers({
    ...(options.profile === undefined ? {} : { profile: options.profile }),
    ...(options.tiers === undefined ? {} : { tiers: options.tiers }),
  });
  const activeActions = actionsForTiers(tiers);
  const toolsByName = new Map<string, ActionDefinition>(activeActions.map(a => [a.mcpName, a]));
  const historyKey = `mcp:${randomUUID()}`;
  const hostConnector = createLocalHostConnector(options.endpoint);
  let negotiatedProtocolVersion: string = DEFAULT_PROTOCOL_VERSION;

  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const inFlight = new Map<string, AbortController>();

  const send = (message: Readonly<Record<string, unknown>>): void => {
    const streamState = output as { readonly destroyed?: boolean; readonly writableEnded?: boolean };
    if (!output.writable || streamState.destroyed === true || streamState.writableEnded === true) return;
    output.write(JSON.stringify(message) + "\n");
  };

  const sendResult = (id: JsonRpcRequestId, result: unknown): void => {
    send({ jsonrpc: "2.0", id, result });
  };

  const sendError = (id: JsonRpcErrorId, code: number, message: string, data?: unknown): void => {
    send({
      jsonrpc: "2.0",
      id,
      error: { code, message, ...(data === undefined ? {} : { data }) },
    });
  };

  const handleRequest = async (req: JsonRpcRequest): Promise<void> => {
    const isNotification = req.id === undefined;

    if (req.method === "notifications/initialized") {
      return;
    }

    if (req.method === "notifications/cancelled") {
      const params = req.params as { readonly requestId?: unknown } | undefined;
      if (isValidRequestId(params?.requestId)) {
        const controller = inFlight.get(inFlightKey(params.requestId));
        controller?.abort(new Error("Request cancelled by MCP client."));
      }
      return;
    }

    if (isNotification) {
      return;
    }

    const id = req.id!;
    try {
      switch (req.method) {
        case "initialize": {
          const params = req.params as { readonly protocolVersion?: unknown } | undefined;
          const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : undefined;
          const protocolVersion = requested !== undefined && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
            ? requested
            : DEFAULT_PROTOCOL_VERSION;
          negotiatedProtocolVersion = protocolVersion;
          sendResult(id, {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: {
              name: "hypit-mcp",
              version: hypitRelease,
            },
            instructions:
              "Hypit local video production MCP server connected directly to ApplicationHost. "
              + "Read-only tools never auto-start ApplicationHost or register projects; if Host is stopped, run `hypit host start` first, and register existing projects via studio_open (noOpen: true) or project_setup. "
              + "Inspect projects, assets, components, timelines (SVML), and Canvas boards before editing. "
              + "Use nle_validate and nle_preview_frames for quality verification before nle_export."
              + (tiers.includes("paid")
                ? " For AIGC generation, quote first (canvas_quote / execution_quote) and pass ifQuote / ifBinding before invoking paid tools."
                : ""),
          });
          return;
        }

        case "ping": {
          sendResult(id, {});
          return;
        }

        case "tools/list": {
          const includeTopLevelTitle = negotiatedProtocolVersion >= "2025-06-18";
          sendResult(id, { tools: activeActions.map(a => toMcpToolDescriptor(a, includeTopLevelTitle)) });
          return;
        }

        case "tools/call": {
          const params = req.params as { readonly name?: unknown; readonly arguments?: unknown } | undefined;
          if (typeof params?.name !== "string" || params.name.length === 0) {
            sendError(id, -32602, "tools/call requires a non-empty string tool name.");
            return;
          }
          const action = toolsByName.get(params.name);
          if (action === undefined) {
            sendError(id, -32602, `Tool "${params.name}" is not available in the active MCP profile (tiers: ${tiers.join(",")}).`);
            return;
          }
          const key = inFlightKey(id);
          if (inFlight.has(key)) {
            sendError(id, -32600, `Duplicate in-flight request id: ${JSON.stringify(id)}.`);
            return;
          }
          const controller = new AbortController();
          inFlight.set(key, controller);
          try {
            const ctx = createActionContext({
              signal: controller.signal,
              mode: "mcp",
              readOnly: action.annotations.readOnlyHint,
              historyKey,
              progress: false,
              hostConnector,
              ...(options.endpoint === undefined ? {} : { endpoint: options.endpoint }),
              ...(options.executionEndpointFile === undefined ? {} : { executionEndpointFile: options.executionEndpointFile }),
            });
            const result = await executeAction(action, ctx, params.arguments ?? {});
            if (!controller.signal.aborted) {
              sendResult(id, formatToolResult(result));
            }
          } catch (error) {
            if (!controller.signal.aborted) {
              const envelope = formatErrorEnvelope(error);
              sendResult(id, {
                isError: true,
                content: [{ type: "text", text: JSON.stringify({ error: envelope }, null, 2) }],
              });
            }
          } finally {
            if (inFlight.get(key) === controller) {
              inFlight.delete(key);
            }
          }
          return;
        }

        case "resources/list": {
          sendResult(id, {
            resources: MCP_RESOURCES.map(r => ({
              uri: r.uri,
              name: r.name,
              description: r.description,
              mimeType: r.mimeType,
            })),
          });
          return;
        }

        case "resources/read": {
          const params = req.params as { readonly uri?: unknown } | undefined;
          if (typeof params?.uri !== "string" || params.uri.length === 0) {
            sendError(id, -32602, "resources/read requires a resource uri.");
            return;
          }
          const resource = MCP_RESOURCES.find(r => r.uri === params.uri);
          if (resource === undefined) {
            sendError(id, -32002, `Resource not found: ${params.uri}`);
            return;
          }
          const text = await readResourceText(resource);
          sendResult(id, {
            contents: [{ uri: resource.uri, mimeType: resource.mimeType, text }],
          });
          return;
        }

        default: {
          sendError(id, -32601, `Method not found: ${req.method}`);
          return;
        }
      }
    } catch (error) {
      sendError(id, -32603, error instanceof Error ? error.message : String(error));
    }
  };

  const redirectConsole = options.output === undefined;
  const origConsole = redirectConsole
    ? {
        log: console.log,
        info: console.info,
        debug: console.debug,
        dir: console.dir,
        table: console.table,
      }
    : undefined;
  if (redirectConsole) {
    const writeStderr = (...args: unknown[]) => {
      process.stderr.write(formatUtil(...args) + "\n");
    };
    console.log = writeStderr;
    console.info = writeStderr;
    console.debug = writeStderr;
    console.dir = (item?: unknown) => {
      process.stderr.write(formatUtil(item) + "\n");
    };
    console.table = (tabularData?: unknown) => {
      process.stderr.write(formatUtil(tabularData) + "\n");
    };
  }

  await new Promise<void>((resolveDone) => {
    const rl = createInterface({ input, crlfDelay: Infinity });
    const pending = new Set<Promise<void>>();
    let closed = false;
    let cleanedUp = false;

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      output.off("error", onOutputError);
      if (origConsole !== undefined) {
        console.log = origConsole.log;
        console.info = origConsole.info;
        console.debug = origConsole.debug;
        console.dir = origConsole.dir;
        console.table = origConsole.table;
      }
    };

    const maybeFinish = () => {
      if (closed && pending.size === 0) {
        cleanup();
        resolveDone();
      }
    };

    const onSignal = () => {
      for (const controller of inFlight.values()) {
        controller.abort(new Error("MCP server shutting down."));
      }
      rl.close();
    };

    const onOutputError = (error: NodeJS.ErrnoException) => {
      if (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED") {
        onSignal();
        return;
      }
      process.stderr.write(`hypit-mcp stdout error: ${error.message}\n`);
      onSignal();
    };

    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    output.on("error", onOutputError);

    rl.on("line", (rawLine) => {
      const line = rawLine.trim();
      if (line.length === 0) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        sendError(null, -32700, "Parse error: invalid JSON.");
        return;
      }
      if (
        parsed === null
        || typeof parsed !== "object"
        || Array.isArray(parsed)
        || (parsed as { jsonrpc?: unknown }).jsonrpc !== "2.0"
        || typeof (parsed as { method?: unknown }).method !== "string"
      ) {
        const rawId = parsed !== null && typeof parsed === "object" && "id" in parsed
          ? (parsed as { id?: unknown }).id
          : undefined;
        const reqId: JsonRpcErrorId = isValidRequestId(rawId) ? rawId : null;
        sendError(reqId, -32600, "Invalid JSON-RPC 2.0 request.");
        return;
      }
      if ("id" in parsed && (parsed as { id?: unknown }).id !== undefined && !isValidRequestId((parsed as { id?: unknown }).id)) {
        sendError(null, -32600, "Invalid JSON-RPC 2.0 request: id must be a string or finite number.");
        return;
      }
      const task = handleRequest(parsed as JsonRpcRequest).finally(() => {
        pending.delete(task);
        maybeFinish();
      });
      pending.add(task);
    });

    rl.on("close", () => {
      closed = true;
      maybeFinish();
    });
  });
}
