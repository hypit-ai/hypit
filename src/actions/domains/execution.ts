import type { ApplicationAccountPendingLogin, ApplicationAccountProjection } from "@hypit/application";
import type { JsonValue } from "@hypit/execution";
import { capabilityProtocolIds } from "@hypit/execution/model";
import { HypitError } from "@hypit/project";
import {
  authCommand,
  executionCommand,
  executionDefaultsCommand,
  formatAccountText,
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

const resourceEntrySchema = s.object({
  path: s.id("Local filesystem path to input media file."),
  mediaType: s.id("MIME type such as image/png, video/mp4, or audio/wav."),
  durationSeconds: s.number({ exclusiveMinimum: 0, description: "Duration in seconds (required for accurate duration-billed audio/video quotes)." }),
  width: s.integer({ minimum: 1, description: "Pixel width of input video or image (enables resolution-tiered estimates)." }),
  height: s.integer({ minimum: 1, description: "Pixel height of input video or image (enables resolution-tiered estimates)." }),
  frameRate: s.number({ exclusiveMinimum: 0, description: "Source video frame rate in fps (optional, used with fpsMultiplier quotes)." }),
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
    inputSchema: s.object({}),
    async execute(ctx) {
      const host = await ctx.connectHost();
      return await authCommand(host, "status", {}, ctx.signal);
    },
  }),

  defineAction({
    id: "auth.start_login",
    mcpName: "auth_start_login",
    title: "Start Browser OAuth Sign-In",
    description:
      "Start a non-blocking OAuth sign-in attempt for the Hypit account and return authorizationUrl (launches the local system browser unless noOpen is true). Clears a stale reconnect state if needed.",
    domain: "execution",
    tier: "core",
    annotations: WRITE_OPEN_IDEMPOTENT,
    cli: { group: "auth", action: "start-login" },
    inputSchema: s.object({
      noOpen: s.boolean("Do not auto-open the system browser; return authorizationUrl only."),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const current = await host.request<ApplicationAccountProjection>("/api/application/account", { signal: ctx.signal });
      if (current.status === "signed-in" || current.status === "needs-refresh") {
        return { value: current, text: formatAccountText(current) };
      }
      const { attempt, account } = await host.request<{
        readonly attempt: ApplicationAccountPendingLogin;
        readonly account: ApplicationAccountProjection;
      }>("/api/application/account/login", {
        method: "POST",
        body: { manual: false },
        signal: ctx.signal,
      });
      if (input.noOpen !== true) openBrowser(attempt.authorizationUrl);
      return {
        value: account,
        text: `Open this URL to authorize Hypit:\n${attempt.authorizationUrl}`,
      };
    },
  }),

  defineAction({
    id: "auth.logout",
    mcpName: "auth_logout",
    title: "Sign Out of Hypit Account",
    description: "Disconnect and remove stored OAuth credentials for the Hypit account.",
    domain: "execution",
    tier: "destructive",
    annotations: DESTRUCTIVE_LOCAL_IDEMPOTENT,
    cli: { group: "auth", action: "logout" },
    inputSchema: s.object({}),
    async execute(ctx) {
      const host = await ctx.connectHost();
      return await authCommand(host, "logout", {}, ctx.signal);
    },
  }),

  defineAction({
    id: "execution.catalog",
    mcpName: "execution_catalog",
    title: "Inspect Hypit Model Capabilities, Defaults, or Doctor",
    description:
      "Inspect official Hypit AIGC and hosted media-tool models with exact field/restriction schemas (view=capabilities), saved and official per-protocol default models (view=defaults), or credential/catalog health diagnostics (view=doctor).",
    domain: "execution",
    tier: "core",
    annotations: READ_OPEN,
    cli: { group: "execution", action: "catalog", positional: "model" },
    inputSchema: s.object({
      view: s.enum(["capabilities", "defaults", "doctor"], "Catalog view (default capabilities)."),
      model: s.string({ minLength: 1, description: "Optional logical model ID (<vendor>/<model>) for detailed fields/restrictions or doctor." }),
      protocol: s.enum(capabilityProtocolIds, "Optional protocol filter."),
    }),
    async execute(ctx, input) {
      const view = (input.view as "capabilities" | "defaults" | "doctor" | undefined) ?? "capabilities";
      const protocol = typeof input.protocol === "string" ? input.protocol : undefined;
      const model = typeof input.model === "string" && input.model.length > 0 ? input.model : undefined;

      if (view === "defaults") {
        const host = await ctx.connectHost();
        return await executionDefaultsCommand(host, { protocol, set: undefined, clear: undefined }, ctx.signal);
      }
      const host = await ctx.connectHost();
      return await executionCommand(host, view, model, {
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
      "Save the user's persistent default model preference for an Execution protocol in ApplicationHost settings. Use execution_clear_default to clear a saved preference.",
    domain: "execution",
    tier: "core",
    annotations: WRITE_LOCAL_IDEMPOTENT,
    cli: { group: "execution", action: "set-default", positional: "protocol" },
    inputSchema: s.object({
      protocol: s.enum(capabilityProtocolIds, "Target Execution protocol."),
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
      "Clear a saved default model preference for an Execution protocol in ApplicationHost settings (reverts to the official default). Confirm with the user before calling.",
    domain: "execution",
    tier: "destructive",
    annotations: DESTRUCTIVE_LOCAL_IDEMPOTENT,
    cli: { group: "execution", action: "clear-default", positional: "protocol" },
    inputSchema: s.object({
      protocol: s.enum(capabilityProtocolIds, "Target Execution protocol whose saved default preference should be cleared."),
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
      "Compute an explicit Hypit credit pricing quote and anti-drift binding lock for any Execution protocol (image, video, speech, music, sound-effect, video-matting, video-enhance, audio-separate, video-depth, transcription) without spending credits.",
    domain: "execution",
    tier: "core",
    annotations: READ_OPEN,
    cli: { group: "execution", action: "quote", positional: "capability", jsonInputField: "input" },
    inputSchema: s.object({
      capability: s.id("Logical model ID (<vendor>/<model>)."),
      input: s.jsonObject("Protocol request payload matching execution_catalog fields for this model."),
      resources: s.record(resourceEntrySchema, { description: "Optional named media file inputs referenced from input." }),
    }, { required: ["capability", "input"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      return await executionCommand(host, "quote", String(input.capability), {
        inputValue: input.input as JsonValue,
        ...(input.resources !== undefined ? { resourcesValue: input.resources as Readonly<Record<string, unknown>> } : {}),
        progress: false,
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "execution.submit",
    mcpName: "execution_submit",
    title: "Submit Paid Execution Invocation",
    description:
      "Submit a non-blocking Hypit cloud AIGC generation or hosted media-tool job (incurs Hypit account charges). Always pass ifBinding from execution_quote to guard against pricing/catalog drift.",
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
    }, { required: ["capability", "input", "ifBinding"] }),
    async execute(ctx, input) {
      if (typeof input.ifBinding !== "string" || input.ifBinding.trim().length === 0) {
        throw new HypitError("invalid-request", "missing-binding", "execution.submit requires ifBinding from execution.quote.");
      }
      const host = await ctx.connectHost();
      return await executionCommand(host, "submit", String(input.capability), {
        inputValue: input.input as JsonValue,
        ...(input.resources !== undefined ? { resourcesValue: input.resources as Readonly<Record<string, unknown>> } : {}),
        expectedBinding: input.ifBinding,
        ...(typeof input.invocationId === "string" ? { invocation: input.invocationId } : {}),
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
    }, { required: ["invocation"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const mode = (input.mode as "inspect" | "wait" | "publication" | undefined) ?? "inspect";
      return await executionCommand(host, mode, String(input.invocation), {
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
    }, { required: ["invocation", "to"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      return await executionCommand(host, "collect", String(input.invocation), {
        to: String(input.to),
        ...(input.wait === true ? { wait: true } : {}),
        ...(typeof input.output === "string" ? { output: input.output } : {}),
        ...(typeof input.resource === "string" ? { resource: input.resource } : {}),
        ...(input.keep === true ? { keep: true } : {}),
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
    }, { required: ["invocation"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      return await executionCommand(host, "cancel", String(input.invocation), {
        progress: false,
      }, ctx.signal);
    },
  }),
];
