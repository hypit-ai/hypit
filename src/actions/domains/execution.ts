import type { JsonValue } from "@hypit/execution";
import type { ExecutionAuthorizationAttempt, ExecutionAuthorizationStatus } from "@hypit/execution/node";
import { HypitError } from "@hypit/project";
import {
  authCommand,
  executionCommand,
  executionDefaultsCommand,
  executionEnvironmentsCommand,
} from "../../cli/execution.js";
import { openBrowser } from "../../cli/terminal.js";
import { s } from "../schema.js";
import {
  defineAction,
  DESTRUCTIVE_LOCAL,
  DESTRUCTIVE_LOCAL_IDEMPOTENT,
  DESTRUCTIVE_OPEN,
  DESTRUCTIVE_OPEN_IDEMPOTENT,
  READ_OPEN,
  WRITE_LOCAL_IDEMPOTENT,
  WRITE_OPEN_IDEMPOTENT,
  type ActionDefinition,
} from "../types.js";

const PROTOCOLS = [
  "image-generation.v1",
  "video-generation.v1",
  "speech-generation.v1",
  "music-generation.v1",
  "sound-effect.v1",
  "video-matting.v1",
  "transcription.v1",
] as const;

const resourceEntrySchema = s.object({
  path: s.id("Local filesystem path to input media file."),
  mediaType: s.id("MIME type such as image/png, video/mp4, or audio/wav."),
  durationSeconds: s.number({ exclusiveMinimum: 0, description: "Duration in seconds (required for accurate duration-billed audio/video quotes)." }),
}, { required: ["path", "mediaType"] });

export const executionActions: readonly ActionDefinition[] = [
  defineAction({
    id: "auth.status",
    mcpName: "auth_status",
    title: "Check Account Auth & Balance",
    description:
      "Read-only check of Hypit / HypiHub account authentication status, profile, and credit balance. Does not modify state or open a browser.",
    domain: "execution",
    tier: "core",
    annotations: READ_OPEN,
    cli: { group: "auth", action: "status" },
    inputSchema: s.object({
      environment: s.string({ minLength: 1, description: "Optional Execution environment ID." }),
    }),
    async execute(ctx, input) {
      const { host, accountHost } = await ctx.connectExecution();
      const environment = typeof input.environment === "string" ? input.environment : undefined;
      return await authCommand(host, "status", {
        ...(environment === undefined ? {} : { environment }),
        ...(accountHost === undefined || environment !== undefined ? {} : { accountHost }),
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "auth.start_login",
    mcpName: "auth_start_login",
    title: "Start Browser OAuth Sign-In",
    description:
      "Start a non-blocking OAuth sign-in attempt for Hypit Execution and return authorizationUrl (launches the local system browser unless noOpen is true). Clears a stale reconnect state if needed.",
    domain: "execution",
    tier: "core",
    annotations: WRITE_OPEN_IDEMPOTENT,
    cli: { group: "auth", action: "start-login" },
    inputSchema: s.object({
      environment: s.string({ minLength: 1, description: "Optional Execution environment ID." }),
      noOpen: s.boolean("Do not auto-open the system browser; return authorizationUrl only."),
    }),
    async execute(ctx, input) {
      const { host } = await ctx.connectExecution();
      const environment = typeof input.environment === "string" ? input.environment : undefined;
      const path = `${host.path(await host.selectEnvironment(environment, ctx.signal))}/auth`;
      const current = await host.request<ExecutionAuthorizationStatus>(path, { signal: ctx.signal });
      if (current.status === "connected" || current.status === "needs-refresh") {
        return { value: current, text: current.status };
      }
      if (current.status === "reconnect") {
        await host.request(path, { method: "DELETE", signal: ctx.signal });
      }
      const attempt = await host.request<ExecutionAuthorizationAttempt>(path + "/attempt", {
        method: "POST",
        body: { manual: false },
        signal: ctx.signal,
      });
      if (input.noOpen !== true) openBrowser(attempt.authorizationUrl);
      return {
        value: { status: "pending", attemptId: attempt.id, authorizationUrl: attempt.authorizationUrl },
        text: `Open this URL to authorize Hypit:\n${attempt.authorizationUrl}`,
      };
    },
  }),

  defineAction({
    id: "auth.logout",
    mcpName: "auth_logout",
    title: "Sign Out of Hypit Execution Account",
    description: "Disconnect and remove stored OAuth credentials for the selected Execution environment.",
    domain: "execution",
    tier: "destructive",
    annotations: DESTRUCTIVE_LOCAL_IDEMPOTENT,
    cli: { group: "auth", action: "logout" },
    inputSchema: s.object({
      environment: s.string({ minLength: 1, description: "Optional Execution environment ID." }),
    }),
    async execute(ctx, input) {
      const { host } = await ctx.connectExecution();
      return await authCommand(host, "logout", {
        ...(typeof input.environment === "string" ? { environment: input.environment } : {}),
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "execution.catalog",
    mcpName: "execution_catalog",
    title: "Inspect Execution Environments, Model Capabilities, Defaults, or Doctor",
    description:
      "Inspect live Execution environments (view=environments), available AIGC/matting/transcription models and exact field/restriction schemas (view=capabilities), saved and official per-protocol default models (view=defaults), or credential/catalog health diagnostics (view=doctor).",
    domain: "execution",
    tier: "core",
    annotations: READ_OPEN,
    cli: { group: "execution", action: "catalog", positional: "model" },
    inputSchema: s.object({
      view: s.enum(["capabilities", "environments", "defaults", "doctor"], "Catalog view (default capabilities)."),
      model: s.string({ minLength: 1, description: "Optional logical model ID (<vendor>/<model>) for detailed fields/restrictions or doctor." }),
      protocol: s.enum(PROTOCOLS, "Optional protocol filter."),
      environment: s.string({ minLength: 1, description: "Optional Execution environment ID (not used for view=defaults)." }),
    }),
    async execute(ctx, input) {
      const view = (input.view as "capabilities" | "environments" | "defaults" | "doctor" | undefined) ?? "capabilities";
      const protocol = typeof input.protocol === "string" ? input.protocol : undefined;
      const model = typeof input.model === "string" && input.model.length > 0 ? input.model : undefined;
      const environment = typeof input.environment === "string" ? input.environment : undefined;

      if (view === "defaults") {
        const host = await ctx.connectHost();
        return await executionDefaultsCommand(host, { protocol, set: undefined, clear: undefined }, ctx.signal);
      }
      const { host } = await ctx.connectExecution();
      if (view === "environments") {
        return await executionEnvironmentsCommand(host, ctx.signal);
      }
      return await executionCommand(host, view, model, {
        ...(environment === undefined ? {} : { environment }),
        ...(protocol === undefined ? {} : { protocol }),
        progress: false,
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "execution.set_default",
    mcpName: "execution_set_default",
    title: "Set Agent Default Model for Protocol",
    description:
      "Save the user's persistent default model preference for one of the 7 Execution protocols in ApplicationHost settings. Use execution_clear_default to clear a saved preference.",
    domain: "execution",
    tier: "core",
    annotations: WRITE_LOCAL_IDEMPOTENT,
    cli: { group: "execution", action: "set-default", positional: "protocol" },
    inputSchema: s.object({
      protocol: s.enum(PROTOCOLS, "Target Execution protocol."),
      model: s.id("Logical model ID (<vendor>/<model>)."),
    }, { required: ["protocol", "model"] }),
    async execute(ctx, input) {
      const protocol = String(input.protocol);
      const model = typeof input.model === "string" ? input.model.trim() : "";
      if (model.length === 0) {
        throw new HypitError(
          "invalid-request",
          "missing-model",
          "execution.set_default requires a non-empty model (<vendor>/<model>). Use execution.clear_default to clear a saved preference.",
        );
      }
      const host = await ctx.connectHost();
      return await executionDefaultsCommand(host, {
        protocol,
        set: `${protocol}=${model}`,
        clear: undefined,
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "execution.clear_default",
    mcpName: "execution_clear_default",
    title: "Clear Agent Default Model Preference",
    description:
      "Clear a saved default model preference for one of the 7 Execution protocols in ApplicationHost settings (reverts to the official default). Confirm with the user before calling.",
    domain: "execution",
    tier: "destructive",
    annotations: DESTRUCTIVE_LOCAL_IDEMPOTENT,
    cli: { group: "execution", action: "clear-default", positional: "protocol" },
    inputSchema: s.object({
      protocol: s.enum(PROTOCOLS, "Target Execution protocol whose saved default preference should be cleared."),
    }, { required: ["protocol"] }),
    async execute(ctx, input) {
      const protocol = String(input.protocol);
      const host = await ctx.connectHost();
      return await executionDefaultsCommand(host, {
        protocol,
        set: undefined,
        clear: protocol,
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "execution.quote",
    mcpName: "execution_quote",
    title: "Quote Direct Execution Request",
    description:
      "Compute an explicit pricing quote and anti-drift binding lock for any of the 7 Execution protocols (image, video, speech, music, sound-effect, video-matting, transcription) without spending credits.",
    domain: "execution",
    tier: "core",
    annotations: READ_OPEN,
    cli: { group: "execution", action: "quote", positional: "capability", jsonInputField: "input" },
    inputSchema: s.object({
      capability: s.id("Logical model ID (<vendor>/<model>)."),
      input: s.jsonObject("Protocol request payload matching execution_catalog fields for this model."),
      resources: s.record(resourceEntrySchema, { description: "Optional named media file inputs referenced from input." }),
      endpoint: s.string({ minLength: 1, description: "Optional explicit provider endpoint ID." }),
      environment: s.string({ minLength: 1, description: "Optional Execution environment ID." }),
    }, { required: ["capability", "input"] }),
    async execute(ctx, input) {
      const { host } = await ctx.connectExecution();
      return await executionCommand(host, "quote", String(input.capability), {
        inputValue: input.input as JsonValue,
        ...(input.resources !== undefined ? { resourcesValue: input.resources as Readonly<Record<string, unknown>> } : {}),
        ...(typeof input.endpoint === "string" ? { endpoint: input.endpoint } : {}),
        ...(typeof input.environment === "string" ? { environment: input.environment } : {}),
        progress: false,
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "execution.submit",
    mcpName: "execution_submit",
    title: "Submit Paid Execution Invocation",
    description:
      "Submit a non-blocking AIGC generation, video matting, or audio transcription job (may incur host/provider charges). Always pass ifBinding from execution_quote to guard against pricing/catalog drift.",
    domain: "execution",
    tier: "paid",
    annotations: DESTRUCTIVE_OPEN,
    cli: { group: "execution", action: "submit", positional: "capability", jsonInputField: "input" },
    inputSchema: s.object({
      capability: s.id("Logical model ID (<vendor>/<model>)."),
      input: s.jsonObject("Protocol request payload."),
      resources: s.record(resourceEntrySchema, { description: "Optional named media file inputs referenced from input." }),
      ifBinding: s.id("Anti-drift binding token returned by execution_quote."),
      invocationId: s.string({ minLength: 1, description: "Optional caller-supplied idempotency UUID." }),
      endpoint: s.string({ minLength: 1, description: "Optional explicit provider endpoint ID." }),
      environment: s.string({ minLength: 1, description: "Optional Execution environment ID." }),
    }, { required: ["capability", "input", "ifBinding"] }),
    async execute(ctx, input) {
      if (typeof input.ifBinding !== "string" || input.ifBinding.trim().length === 0) {
        throw new HypitError("invalid-request", "missing-binding", "execution.submit requires ifBinding from execution.quote.");
      }
      const { host } = await ctx.connectExecution();
      return await executionCommand(host, "submit", String(input.capability), {
        inputValue: input.input as JsonValue,
        ...(input.resources !== undefined ? { resourcesValue: input.resources as Readonly<Record<string, unknown>> } : {}),
        expectedBinding: input.ifBinding,
        ...(typeof input.invocationId === "string" ? { invocation: input.invocationId } : {}),
        ...(typeof input.endpoint === "string" ? { endpoint: input.endpoint } : {}),
        ...(typeof input.environment === "string" ? { environment: input.environment } : {}),
        progress: false,
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "execution.observe",
    mcpName: "execution_observe",
    title: "Inspect, Wait, or Read Publication of Execution Invocation",
    description:
      "Inspect current phase/status (mode=inspect), wait until completion/failure (mode=wait), or read the closed Publication manifest (mode=publication) of an Execution invocation.",
    domain: "execution",
    tier: "core",
    annotations: READ_OPEN,
    cli: { group: "execution", action: "observe", positional: "invocation" },
    inputSchema: s.object({
      invocation: s.id("Invocation ID."),
      mode: s.enum(["inspect", "wait", "publication"], "Observation mode (default inspect)."),
      environment: s.string({ minLength: 1, description: "Optional Execution environment ID." }),
    }, { required: ["invocation"] }),
    async execute(ctx, input) {
      const { host } = await ctx.connectExecution();
      const mode = (input.mode as "inspect" | "wait" | "publication" | undefined) ?? "inspect";
      return await executionCommand(host, mode, String(input.invocation), {
        ...(typeof input.environment === "string" ? { environment: input.environment } : {}),
        progress: ctx.progress,
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "execution.collect",
    mcpName: "execution_collect",
    title: "Collect Execution Publication to Local File or Directory",
    description:
      "Extract non-asset or out-of-project Execution outputs (such as transcription.v1 JSON) to a local file/directory (outside the Project Boundary; never overwrites existing files). Releases the ephemeral Delivery Spool by default unless keep=true; confirm destination and release behavior with the user first.",
    domain: "execution",
    tier: "destructive",
    annotations: DESTRUCTIVE_LOCAL,
    cli: { group: "execution", action: "collect", positional: "invocation" },
    inputSchema: s.object({
      invocation: s.id("Invocation ID."),
      to: s.id("Destination file path (single output) or directory path (multi-output)."),
      wait: s.boolean("Wait for completion before collecting."),
      output: s.string({ minLength: 1, description: "Optional output port name filter." }),
      resource: s.string({ minLength: 1, description: "Optional resource name filter." }),
      keep: s.boolean("Keep Delivery Spool intact after collecting (default false = release immediately)."),
      environment: s.string({ minLength: 1, description: "Optional Execution environment ID." }),
    }, { required: ["invocation", "to"] }),
    async execute(ctx, input) {
      const { host } = await ctx.connectExecution();
      return await executionCommand(host, "collect", String(input.invocation), {
        to: String(input.to),
        ...(input.wait === true ? { wait: true } : {}),
        ...(typeof input.output === "string" ? { output: input.output } : {}),
        ...(typeof input.resource === "string" ? { resource: input.resource } : {}),
        ...(input.keep === true ? { keep: true } : {}),
        ...(typeof input.environment === "string" ? { environment: input.environment } : {}),
        progress: ctx.progress,
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "execution.cancel",
    mcpName: "execution_cancel",
    title: "Cancel Execution Invocation",
    description: "Cancel a running or queued Execution invocation.",
    domain: "execution",
    tier: "destructive",
    annotations: DESTRUCTIVE_OPEN_IDEMPOTENT,
    cli: { group: "execution", action: "cancel", positional: "invocation" },
    inputSchema: s.object({
      invocation: s.id("Invocation ID to cancel."),
      environment: s.string({ minLength: 1, description: "Optional Execution environment ID." }),
    }, { required: ["invocation"] }),
    async execute(ctx, input) {
      const { host } = await ctx.connectExecution();
      return await executionCommand(host, "cancel", String(input.invocation), {
        ...(typeof input.environment === "string" ? { environment: input.environment } : {}),
        progress: false,
      }, ctx.signal);
    },
  }),
];
