import { resolve } from "node:path";
import { NodeExecutionHostClient } from "@hypit/execution/node";
import { HypitError } from "@hypit/project";
import { createLocalHostConnector, type LocalHostClient, type LocalHostConnector } from "../cli/client.js";
import { readLocalServiceEndpoint, type LocalServiceEndpointOptions } from "../local-endpoint.js";
import { assetActions } from "./domains/asset.js";
import { canvasActions } from "./domains/canvas.js";
import { commentActions } from "./domains/comments.js";
import { componentActions } from "./domains/component.js";
import { executionActions } from "./domains/execution.js";
import { hostActions } from "./domains/host.js";
import { nleActions } from "./domains/nle.js";
import { packActions } from "./domains/pack.js";
import { projectActions } from "./domains/project.js";
import { assertActionInput } from "./schema.js";
import {
  ALL_ACTION_TIERS,
  type ActionContext,
  type ActionDefinition,
  type ActionResult,
  type ActionTier,
} from "./types.js";

export type {
  ActionAnnotations,
  ActionCliSpec,
  ActionContext,
  ActionDefinition,
  ActionImage,
  ActionResult,
  ActionTier,
} from "./types.js";
export { ALL_ACTION_TIERS } from "./types.js";
export { assertActionInput, s, type JsonSchema } from "./schema.js";

/** Complete unified Action Catalog shared by both `hypit` CLI and `@hypit/mcp`. */
export const ALL_ACTIONS: readonly ActionDefinition[] = [
  ...hostActions,
  ...projectActions,
  ...packActions,
  ...assetActions,
  ...componentActions,
  ...nleActions,
  ...canvasActions,
  ...executionActions,
  ...commentActions,
];

export const MCP_PROFILES: Readonly<Record<"full" | "core", readonly ActionTier[]>> = {
  full: ALL_ACTION_TIERS,
  core: ["core"],
};

const VALID_TIER_SET = new Set<string>(ALL_ACTION_TIERS);

export function parseActionTiers(options: {
  readonly profile?: string;
  readonly tiers?: string;
}): readonly ActionTier[] {
  if (options.tiers !== undefined && options.tiers.trim().length > 0) {
    const parsed: ActionTier[] = [];
    for (const token of options.tiers.split(",").map(s => s.trim().toLowerCase()).filter(Boolean)) {
      if (!VALID_TIER_SET.has(token)) {
        throw new HypitError(
          "invalid-request",
          "invalid-tier",
          `Unknown action tier "${token}". Allowed tiers: ${ALL_ACTION_TIERS.join(", ")}.`,
        );
      }
      if (!parsed.includes(token as ActionTier)) parsed.push(token as ActionTier);
    }
    if (parsed.length === 0) {
      throw new HypitError("invalid-request", "empty-tiers", "At least one tier must be selected.");
    }
    return parsed;
  }
  const profile = (options.profile ?? "full").trim().toLowerCase();
  if (profile === "full") return MCP_PROFILES.full;
  if (profile === "core") return MCP_PROFILES.core;
  throw new HypitError(
    "invalid-request",
    "invalid-profile",
    `Unknown profile "${options.profile}". Expected "full" or "core".`,
  );
}

export function actionsForTiers(tiers: readonly ActionTier[]): readonly ActionDefinition[] {
  const allowed = new Set<ActionTier>(tiers);
  return ALL_ACTIONS.filter(action => allowed.has(action.tier));
}

const byId = new Map<string, ActionDefinition>(ALL_ACTIONS.map(a => [a.id, a]));
const byMcpName = new Map<string, ActionDefinition>(ALL_ACTIONS.map(a => [a.mcpName, a]));
const byCliKey = new Map<string, ActionDefinition>(ALL_ACTIONS.map(a => [`${a.cli.group}:${a.cli.action}`, a]));

export function findActionById(id: string): ActionDefinition | undefined {
  return byId.get(id);
}

export function findActionByMcpName(name: string): ActionDefinition | undefined {
  return byMcpName.get(name);
}

export function findActionByCli(group: string, action: string): ActionDefinition | undefined {
  return byCliKey.get(`${group}:${action}`);
}

export function createActionContext(options: {
  readonly signal: AbortSignal;
  readonly mode: "cli" | "mcp";
  readonly readOnly?: boolean;
  readonly historyKey: string;
  readonly progress?: boolean;
  readonly endpoint?: LocalServiceEndpointOptions;
  readonly executionEndpointFile?: string;
  readonly hostConnector?: LocalHostConnector;
}): ActionContext {
  const endpoint: LocalServiceEndpointOptions = options.endpoint ?? {};
  const executionEndpointFile = options.executionEndpointFile;
  const hostConnector = options.hostConnector ?? createLocalHostConnector(endpoint);
  const readOnly = options.readOnly === true;

  const connectHost = async (): Promise<LocalHostClient> => {
    return await hostConnector.connect(options.signal, readOnly ? { autoStart: false } : undefined);
  };

  const connectExecution = async (): Promise<{
    readonly host: NodeExecutionHostClient;
    readonly accountHost?: LocalHostClient;
  }> => {
    const targetStandaloneExecution = executionEndpointFile !== undefined
      || (endpoint.path !== undefined && await readLocalServiceEndpoint("execution", endpoint) !== undefined);
    if (targetStandaloneExecution) {
      const { connectLocalExecution } = await import("../local-execution-client.js");
      const execEndpoint = executionEndpointFile === undefined ? endpoint : { path: resolve(executionEndpointFile) };
      return {
        host: await connectLocalExecution(
          readOnly ? { ...execEndpoint, autoStart: false } : execEndpoint,
          options.signal,
        ),
      };
    }
    const accountHost = await connectHost();
    const host = new NodeExecutionHostClient({
      origin: accountHost.endpoint.origin,
      token: accountHost.endpoint.token,
      ...(accountHost.endpoint.socket === undefined ? {} : { socket: accountHost.endpoint.socket }),
    });
    return { host, accountHost };
  };

  return {
    signal: options.signal,
    mode: options.mode,
    readOnly,
    historyKey: options.historyKey,
    progress: options.progress === true,
    endpoint,
    ...(executionEndpointFile === undefined ? {} : { executionEndpointFile }),
    connectHost,
    connectExecution,
  };
}

export async function executeAction(
  action: ActionDefinition,
  ctx: ActionContext,
  rawInput: unknown,
): Promise<ActionResult> {
  const validated = assertActionInput(action.id, action.inputSchema, rawInput);
  return await action.execute(ctx, validated);
}
