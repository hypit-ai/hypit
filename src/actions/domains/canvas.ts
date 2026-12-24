import {
  canvasStudioProduct,
  type CanvasStudioApplyResponse,
} from "@hypit/canvas/session/protocol";
import { HypitError, projectCanvasFile } from "@hypit/project";
import { canvasCommand } from "../../cli/canvas.js";
import { resolveExistingProject, resolveProjectRoot } from "../nle-helpers.js";
import { s } from "../schema.js";
import {
  defineAction,
  DESTRUCTIVE_LOCAL,
  DESTRUCTIVE_OPEN,
  DESTRUCTIVE_OPEN_IDEMPOTENT,
  READ_LOCAL,
  READ_OPEN,
  WRITE_LOCAL,
  type ActionDefinition,
} from "../types.js";

const placementSchema = s.object({
  x: s.number(),
  y: s.number(),
  width: s.number({ exclusiveMinimum: 0 }),
  height: s.number({ exclusiveMinimum: 0 }),
}, { required: ["x", "y"] });

const mediaRefSchema = s.object({ path: s.id() }, { required: ["path"] });

const resourceValueSchema = s.anyOf([
  s.object({ media: mediaRefSchema }, { required: ["media"] }),
  s.object({
    from: s.object({ node: s.id(), output: s.id() }, { required: ["node", "output"] }),
  }, { required: ["from"] }),
]);

const nodeSpecSchema = s.anyOf([
  s.object({
    kind: s.literal("media"),
    media: mediaRefSchema,
    name: s.string({ minLength: 1 }),
  }, { required: ["kind", "media"] }),
  s.object({
    kind: s.literal("recipe"),
    media: s.enum(["image", "video", "audio"]),
    model: s.id("Logical model ID (<vendor>/<model>)."),
    mode: s.string({ minLength: 1 }),
    name: s.string({ minLength: 1 }),
  }, { required: ["kind", "media", "model"] }),
]);

const invocationAddressSchema = s.object({
  environment: s.id(),
  invocation: s.id(),
}, { required: ["environment", "invocation"] });

const canvasOperationSchema = s.anyOf([
  s.object({
    kind: s.literal("node.create"),
    node: nodeSpecSchema,
    placement: placementSchema,
    connect: s.anyOf([
      s.object({ source: s.id(), sourceHandle: s.id(), targetHandle: s.id() }, { required: ["source", "sourceHandle", "targetHandle"] }),
      s.object({ target: s.id(), targetHandle: s.id(), sourceHandle: s.id() }, { required: ["target", "targetHandle", "sourceHandle"] }),
    ]),
  }, { required: ["kind", "node", "placement"] }),
  s.object({
    kind: s.literal("node.create-batch"),
    items: s.array(s.object({ node: nodeSpecSchema, placement: placementSchema }, { required: ["node", "placement"] }), { minItems: 1 }),
  }, { required: ["kind", "items"] }),
  s.object({
    kind: s.literal("node.duplicate"),
    nodes: s.array(s.id(), { minItems: 1 }),
    offset: s.object({ x: s.number(), y: s.number() }, { required: ["x", "y"] }),
  }, { required: ["kind", "nodes", "offset"] }),
  s.object({
    kind: s.literal("node.rename"),
    node: s.id(),
    name: s.string(),
  }, { required: ["kind", "node"] }),
  s.object({
    kind: s.literal("node.set-model"),
    node: s.id(),
    model: s.id(),
  }, { required: ["kind", "node", "model"] }),
  s.object({
    kind: s.literal("node.set-media"),
    node: s.id(),
    media: mediaRefSchema,
  }, { required: ["kind", "node", "media"] }),
  s.object({
    kind: s.literal("node.move-batch"),
    moves: s.array(s.object({ node: s.id(), x: s.number(), y: s.number() }, { required: ["node", "x", "y"] }), { minItems: 1 }),
  }, { required: ["kind", "moves"] }),
  s.object({
    kind: s.literal("node.resize"),
    node: s.id(),
    width: s.number({ exclusiveMinimum: 0 }),
    height: s.number({ exclusiveMinimum: 0 }),
  }, { required: ["kind", "node"] }),
  s.object({
    kind: s.literal("wire.connect"),
    source: s.id(),
    sourceHandle: s.id(),
    target: s.id(),
    targetHandle: s.id(),
  }, { required: ["kind", "source", "sourceHandle", "target", "targetHandle"] }),
  s.object({
    kind: s.literal("input.set-value"),
    node: s.id(),
    input: s.id(),
    value: s.jsonValue("Literal JSON value (required; use canvas_remove to clear a value)."),
  }, { required: ["kind", "node", "input", "value"] }),
  s.object({
    kind: s.literal("input.set-resource"),
    node: s.id(),
    input: s.id(),
    mutation: s.anyOf([
      s.object({ action: s.literal("set"), value: resourceValueSchema, index: s.integer({ minimum: 0 }) }, { required: ["action", "value"] }),
      s.object({ action: s.literal("append"), items: s.array(resourceValueSchema, { minItems: 1 }) }, { required: ["action", "items"] }),
      s.object({ action: s.literal("reorder"), from: s.integer({ minimum: 0 }), to: s.integer({ minimum: 0 }) }, { required: ["action", "from", "to"] }),
    ]),
  }, { required: ["kind", "node", "input", "mutation"] }),
  s.object({
    kind: s.literal("result.select"),
    node: s.id(),
    media: mediaRefSchema,
  }, { required: ["kind", "node", "media"] }),
  s.object({
    kind: s.literal("result.follow"),
    node: s.id(),
    address: invocationAddressSchema,
  }, { required: ["kind", "node", "address"] }),
  s.object({
    kind: s.literal("result.detach"),
    node: s.id(),
    address: invocationAddressSchema,
  }, { required: ["kind", "node", "address"] }),
], "Additive/modifying CanvasStudioOperation (use canvas_remove for removals, disconnections, and clears).");

const canvasRemoveOperationSchema = s.anyOf([
  s.object({
    kind: s.literal("node.remove"),
    nodes: s.array(s.id(), { minItems: 1 }),
    replacements: s.array(s.object({
      from: s.object({ node: s.id(), output: s.id() }, { required: ["node", "output"] }),
      to: s.object({ node: s.id(), output: s.id() }, { required: ["node", "output"] }),
    }, { required: ["from", "to"] })),
    onlyReplace: s.boolean(),
  }, { required: ["kind", "nodes"] }),
  s.object({
    kind: s.literal("wire.disconnect"),
    wire: s.object({
      source: s.object({ node: s.id(), output: s.id() }, { required: ["node", "output"] }),
      target: s.id(),
      input: s.id(),
      index: s.integer({ minimum: 0 }),
    }, { required: ["source", "target", "input", "index"] }),
  }, { required: ["kind", "wire"] }),
  s.object({
    kind: s.literal("input.set-value"),
    node: s.id(),
    input: s.id(),
  }, { required: ["kind", "node", "input"] }),
  s.object({
    kind: s.literal("input.set-resource"),
    node: s.id(),
    input: s.id(),
    mutation: s.anyOf([
      s.object({ action: s.literal("remove"), index: s.integer({ minimum: 0 }) }, { required: ["action", "index"] }),
      s.object({ action: s.literal("clear") }, { required: ["action"] }),
      s.object({ action: s.literal("replace-all"), items: s.array(resourceValueSchema) }, { required: ["action", "items"] }),
    ]),
  }, { required: ["kind", "node", "input", "mutation"] }),
  s.object({
    kind: s.literal("result.remove"),
    node: s.id(),
    media: mediaRefSchema,
  }, { required: ["kind", "node", "media"] }),
  s.object({
    kind: s.literal("result.clear"),
    node: s.id(),
  }, { required: ["kind", "node"] }),
], "Destructive CanvasStudioOperation (node.remove, wire.disconnect, input.set-resource remove/clear, result.remove, result.clear).");

export const canvasActions: readonly ActionDefinition[] = [
  defineAction({
    id: "canvas.inspect",
    mcpName: "canvas_inspect",
    title: "Inspect Canvas Board, Catalog, Node, or History",
    description:
      "Read canonical canvas.json board state (view=board), available models and project media (view=catalog), a single node's evaluated fields and issues (view=node), or its pending invocations and materialized outputs (view=history).",
    domain: "canvas",
    tier: "core",
    annotations: READ_LOCAL,
    cli: { group: "canvas", action: "inspect", positional: "node" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      view: s.enum(["board", "catalog", "node", "history"], "Inspection view (default board; defaults to node when node is provided)."),
      node: s.string({ minLength: 1, description: "Node ID (required for view=node or view=history)." }),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const project = typeof input.project === "string" ? input.project : undefined;
      const projectId = ctx.readOnly
        ? (await resolveExistingProject(host, project, ctx.signal)).id
        : undefined;
      const node = typeof input.node === "string" && input.node.length > 0 ? input.node : undefined;
      const view = (input.view as "board" | "catalog" | "node" | "history" | undefined) ?? (node === undefined ? "board" : "node");
      const action = view === "board" ? "inspect" : view;
      return await canvasCommand(host, action, {
        ...(project === undefined ? {} : { project }),
        ...(projectId === undefined ? {} : { projectId }),
        historyKey: ctx.historyKey,
        ...(node === undefined ? {} : { node }),
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "canvas.edit",
    mcpName: "canvas_edit",
    title: "Edit Canvas Recipe Graph",
    description:
      "Apply additive/modifying CanvasStudioOperation edits atomically to canvas.json (nodes, layout, wiring, literal/resource inputs, and result selections) with zero cloud billing. Use canvas_remove for removals, disconnections, and clears.",
    domain: "canvas",
    tier: "core",
    annotations: WRITE_LOCAL,
    cli: { group: "canvas", action: "edit", jsonInputField: "operations" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      ifRevision: s.string({ minLength: 1, description: "Optional optimistic concurrency revision token from canvas_inspect." }),
      operations: s.array(canvasOperationSchema, { minItems: 1, description: "Ordered Canvas operations to apply atomically." }),
    }, { required: ["operations"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const root = await resolveProjectRoot(typeof input.project === "string" ? input.project : undefined);
      const project = await host.openProject(root, ctx.signal);
      let session: { readonly handle: string } | undefined;
      try {
        session = await host.request<{ readonly handle: string }>("/api/application/sessions", {
          method: "POST",
          body: {
            project: project.handle,
            product: canvasStudioProduct,
            input: { document: projectCanvasFile, historyKey: ctx.historyKey },
            browser: false,
          },
          signal: ctx.signal,
        });
        const response = await host.request<CanvasStudioApplyResponse>(
          `/sessions/${encodeURIComponent(session.handle)}/api/apply`,
          {
            method: "POST",
            body: {
              ...(typeof input.ifRevision === "string" ? { expectedRevision: input.ifRevision } : {}),
              operations: input.operations,
            },
            signal: ctx.signal,
          },
        );
        const stepLines = response.steps.map(step => {
          const idSuffix = step.ids && step.ids.length > 0 ? `  ids=${step.ids.join(",")}` : "";
          return `  #${step.index} ${step.kind} (${step.commands} cmd)${idSuffix}`;
        });
        return {
          value: response,
          text: [
            `APPLIED ${projectCanvasFile}  rev ${response.baseRevision} -> ${response.revision} · ${response.commandCount} cmd(s)`,
            ...stepLines,
          ].join("\n"),
        };
      } finally {
        try {
          if (session !== undefined) {
            await host.request(`/api/application/sessions/${encodeURIComponent(session.handle)}`, { method: "DELETE" });
          }
        } finally {
          await host.closeProject(project.handle);
        }
      }
    },
  }),

  defineAction({
    id: "canvas.remove",
    mcpName: "canvas_remove",
    title: "Remove Canvas Nodes, Wires, Resources, or Results",
    description:
      "Apply destructive Canvas operations atomically to canvas.json (node.remove, wire.disconnect, input.set-resource remove/clear, result.remove, result.clear). Confirm with the user before calling.",
    domain: "canvas",
    tier: "destructive",
    annotations: DESTRUCTIVE_LOCAL,
    cli: { group: "canvas", action: "remove", jsonInputField: "operations" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      ifRevision: s.string({ minLength: 1, description: "Optional optimistic concurrency revision token from canvas_inspect." }),
      operations: s.array(canvasRemoveOperationSchema, { minItems: 1, description: "Ordered destructive Canvas operations to apply atomically." }),
    }, { required: ["operations"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const root = await resolveProjectRoot(typeof input.project === "string" ? input.project : undefined);
      const project = await host.openProject(root, ctx.signal);
      let session: { readonly handle: string } | undefined;
      try {
        session = await host.request<{ readonly handle: string }>("/api/application/sessions", {
          method: "POST",
          body: {
            project: project.handle,
            product: canvasStudioProduct,
            input: { document: projectCanvasFile, historyKey: ctx.historyKey },
            browser: false,
          },
          signal: ctx.signal,
        });
        const response = await host.request<CanvasStudioApplyResponse>(
          `/sessions/${encodeURIComponent(session.handle)}/api/apply`,
          {
            method: "POST",
            body: {
              ...(typeof input.ifRevision === "string" ? { expectedRevision: input.ifRevision } : {}),
              operations: input.operations,
            },
            signal: ctx.signal,
          },
        );
        const stepLines = response.steps.map(step => {
          const idSuffix = step.ids && step.ids.length > 0 ? `  ids=${step.ids.join(",")}` : "";
          return `  #${step.index} ${step.kind} (${step.commands} cmd)${idSuffix}`;
        });
        return {
          value: response,
          text: [
            `APPLIED ${projectCanvasFile}  rev ${response.baseRevision} -> ${response.revision} · ${response.commandCount} cmd(s)`,
            ...stepLines,
          ].join("\n"),
        };
      } finally {
        try {
          if (session !== undefined) {
            await host.request(`/api/application/sessions/${encodeURIComponent(session.handle)}`, { method: "DELETE" });
          }
        } finally {
          await host.closeProject(project.handle);
        }
      }
    },
  }),

  defineAction({
    id: "canvas.history",
    mcpName: "canvas_history",
    title: "Undo or Redo Canvas Edits",
    description: "Step backward (undo) or forward (redo) across this caller's isolated Canvas edit history in canvas.json.",
    domain: "canvas",
    tier: "core",
    annotations: WRITE_LOCAL,
    cli: { group: "canvas", action: "history", positional: "action" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      action: s.enum(["undo", "redo"], "History direction."),
      steps: s.integer({ minimum: 1, description: "Number of history steps (default 1)." }),
    }, { required: ["action"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      return await canvasCommand(host, String(input.action), {
        ...(typeof input.project === "string" ? { project: input.project } : {}),
        historyKey: ctx.historyKey,
        ...(typeof input.steps === "number" ? { steps: String(input.steps) } : {}),
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "canvas.quote",
    mcpName: "canvas_quote",
    title: "Quote Canvas Recipe Node",
    description:
      "Compute a live pricing quote, missing-input diagnostics, revision, and quoteId for a single Canvas recipe node without submitting or spending credits.",
    domain: "canvas",
    tier: "core",
    annotations: READ_OPEN,
    cli: { group: "canvas", action: "quote", positional: "node" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      node: s.id("Recipe node ID in canvas.json."),
      environment: s.string({ minLength: 1, description: "Optional Execution environment ID." }),
      endpoint: s.string({ minLength: 1, description: "Optional explicit provider endpoint ID." }),
    }, { required: ["node"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const project = typeof input.project === "string" ? input.project : undefined;
      const projectId = ctx.readOnly
        ? (await resolveExistingProject(host, project, ctx.signal)).id
        : undefined;
      return await canvasCommand(host, "quote", {
        ...(project === undefined ? {} : { project }),
        ...(projectId === undefined ? {} : { projectId }),
        historyKey: ctx.historyKey,
        node: String(input.node),
        ...(typeof input.environment === "string" ? { environment: input.environment } : {}),
        ...(typeof input.endpoint === "string" ? { endpoint: input.endpoint } : {}),
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "canvas.invoke",
    mcpName: "canvas_invoke",
    title: "Invoke Paid Canvas Recipe Node",
    description:
      "Submit a single Canvas recipe node for AIGC generation (may incur provider/host charges). Requires both anti-drift ifRevision and ifQuote from canvas_quote. Completed outputs materialize automatically into assets/canvas/.",
    domain: "canvas",
    tier: "paid",
    annotations: DESTRUCTIVE_OPEN,
    cli: { group: "canvas", action: "invoke", positional: "node" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      node: s.id("Recipe node ID in canvas.json."),
      ifRevision: s.id("Canvas revision token returned by canvas_quote."),
      ifQuote: s.id("Executable quoteId returned by canvas_quote (required to prevent unquoted charges)."),
      invocationId: s.string({ minLength: 1, description: "Optional caller-supplied idempotency UUID." }),
      environment: s.string({ minLength: 1, description: "Optional Execution environment ID." }),
      endpoint: s.string({ minLength: 1, description: "Optional explicit provider endpoint ID." }),
    }, { required: ["node", "ifRevision", "ifQuote"] }),
    async execute(ctx, input) {
      if (typeof input.ifRevision !== "string" || input.ifRevision.trim().length === 0) {
        throw new HypitError("invalid-request", "missing-revision", "canvas.invoke requires ifRevision from canvas.quote.");
      }
      if (typeof input.ifQuote !== "string" || input.ifQuote.trim().length === 0) {
        throw new HypitError("invalid-request", "missing-quote", "canvas.invoke requires ifQuote from canvas.quote.");
      }
      const host = await ctx.connectHost();
      return await canvasCommand(host, "invoke", {
        ...(typeof input.project === "string" ? { project: input.project } : {}),
        historyKey: ctx.historyKey,
        node: String(input.node),
        expectedRevision: input.ifRevision,
        expectedQuote: input.ifQuote,
        ...(typeof input.invocationId === "string" ? { invocation: input.invocationId } : {}),
        ...(typeof input.environment === "string" ? { environment: input.environment } : {}),
        ...(typeof input.endpoint === "string" ? { endpoint: input.endpoint } : {}),
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "canvas.wait",
    mcpName: "canvas_wait",
    title: "Wait for Canvas Node Materialization",
    description:
      "Wait for and observe a pending Canvas node invocation until ApplicationHost finishes background materialization into assets/canvas/<invocationId>/.",
    domain: "canvas",
    tier: "core",
    annotations: READ_OPEN,
    cli: { group: "canvas", action: "wait", positional: "node" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      node: s.id("Recipe node ID in canvas.json."),
      invocationId: s.string({ minLength: 1, description: 'Optional specific pending run ("<env>/<id>" or "<id>" with environment).' }),
      environment: s.string({ minLength: 1, description: "Optional Execution environment ID." }),
    }, { required: ["node"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const project = typeof input.project === "string" ? input.project : undefined;
      const projectId = ctx.readOnly
        ? (await resolveExistingProject(host, project, ctx.signal)).id
        : undefined;
      return await canvasCommand(host, "wait", {
        ...(project === undefined ? {} : { project }),
        ...(projectId === undefined ? {} : { projectId }),
        historyKey: ctx.historyKey,
        node: String(input.node),
        ...(typeof input.invocationId === "string" ? { invocation: input.invocationId } : {}),
        ...(typeof input.environment === "string" ? { environment: input.environment } : {}),
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "canvas.cancel",
    mcpName: "canvas_cancel",
    title: "Cancel Pending Canvas Node Invocation",
    description: "Cancel a pending AIGC invocation attached to a Canvas recipe node.",
    domain: "canvas",
    tier: "destructive",
    annotations: DESTRUCTIVE_OPEN_IDEMPOTENT,
    cli: { group: "canvas", action: "cancel", positional: "node" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      node: s.id("Recipe node ID in canvas.json."),
      invocationId: s.string({ minLength: 1, description: 'Optional specific pending run ("<env>/<id>" or "<id>" with environment).' }),
      environment: s.string({ minLength: 1, description: "Optional Execution environment ID." }),
    }, { required: ["node"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      return await canvasCommand(host, "cancel", {
        ...(typeof input.project === "string" ? { project: input.project } : {}),
        historyKey: ctx.historyKey,
        node: String(input.node),
        ...(typeof input.invocationId === "string" ? { invocation: input.invocationId } : {}),
        ...(typeof input.environment === "string" ? { environment: input.environment } : {}),
      }, ctx.signal);
    },
  }),
];
