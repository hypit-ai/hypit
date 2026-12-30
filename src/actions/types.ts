import type { LocalHostClient } from "../cli/client.js";
import type { LocalServiceEndpointOptions } from "../local-endpoint.js";
import type { JsonSchema } from "./schema.js";

export type ActionTier = "core" | "paid" | "destructive" | "code";

export const ALL_ACTION_TIERS: readonly ActionTier[] = ["core", "paid", "destructive", "code"];

export type ActionAnnotations = {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
};

export type ActionImage = {
  readonly path: string;
  readonly mimeType: string;
  readonly data: string;
};

export type ActionResult = {
  readonly value: unknown;
  readonly text?: string;
  /** Action execution failed (sets CLI exit code 1 and MCP CallToolResult.isError). */
  readonly failed?: boolean;
  /** Non-zero CLI exit code for diagnostic queries that succeeded as a tool call (does not set MCP isError). */
  readonly cliExitCode?: number;
  readonly images?: readonly ActionImage[];
};

export type ActionContext = {
  readonly signal: AbortSignal;
  readonly progress: boolean;
  readonly endpoint: LocalServiceEndpointOptions;
  /** True when invoked over MCP (disables interactive stdin prompts and file overwrites where applicable). */
  readonly mode: "cli" | "mcp";
  /** True when the action must remain strictly side-effect free (never auto-start Host or register projects). */
  readonly readOnly: boolean;
  /** Undo/redo history key ("cli" by default for CLI, "mcp:<instanceId>" per MCP server). */
  readonly historyKey: string;
  connectHost(): Promise<LocalHostClient>;
};

export type ActionCliSpec = {
  readonly group: string;
  readonly action: string;
  /** Input fields populated by the positional CLI arguments, in their order. */
  readonly positional?: string | readonly string[];
  /** Optional input field populated by `--input <file|->` JSON. */
  readonly jsonInputField?: string;
  /** Optional string input field populated by `--file <path|->` UTF-8 text. */
  readonly textFileField?: string;
  /** True when `--input <file|->` populates the entire action input object. */
  readonly jsonInputRoot?: boolean;
};

export type ActionDefinition<Input extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>> = {
  /** Canonical dot-separated action identifier (e.g. `nle.inspect`). */
  readonly id: string;
  /** MCP tool name (`[a-z0-9_]+`, e.g. `nle_inspect`). */
  readonly mcpName: string;
  /** Human-readable tool title shown by MCP clients and CLI help. */
  readonly title: string;
  /** Clear, concise description of what the action does and its constraints. */
  readonly description: string;
  /** Domain grouping for help menus and documentation. */
  readonly domain: "host" | "project" | "pack" | "asset" | "component" | "nle" | "canvas" | "execution" | "comments";
  /** Exposure tier (`core` | `paid` | `destructive` | `code`). */
  readonly tier: ActionTier;
  /** Explicit MCP ToolAnnotations (all 4 booleans required). */
  readonly annotations: ActionAnnotations;
  /** CLI command mapping driven automatically from the same definition. */
  readonly cli: ActionCliSpec;
  /** Closed, static JSON Schema validated identically for both CLI and MCP. */
  readonly inputSchema: JsonSchema;
  /** Execute the validated input against ApplicationHost. */
  execute(ctx: ActionContext, input: Input): Promise<ActionResult>;
};

/** Input fields that positional CLI arguments fill, in their order. */
export function cliPositionals(cli: ActionCliSpec): readonly string[] {
  return typeof cli.positional === "string" ? [cli.positional] : cli.positional ?? [];
}

export function defineAction<Input extends Readonly<Record<string, unknown>>>(
  spec: ActionDefinition<Input>,
): ActionDefinition<Input> {
  return spec;
}

export const READ_LOCAL: ActionAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const READ_OPEN: ActionAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

export const WRITE_LOCAL: ActionAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

export const WRITE_LOCAL_IDEMPOTENT: ActionAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const WRITE_OPEN: ActionAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

export const WRITE_OPEN_IDEMPOTENT: ActionAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

export const DESTRUCTIVE_LOCAL: ActionAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

export const DESTRUCTIVE_LOCAL_IDEMPOTENT: ActionAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

export const DESTRUCTIVE_OPEN: ActionAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

export const DESTRUCTIVE_OPEN_IDEMPOTENT: ActionAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
};
