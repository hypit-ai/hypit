import { HypitError } from "@hypit/project";
import { commentsCommand } from "../../cli/comments.js";
import { resolveExistingProject } from "../nle-helpers.js";
import { s } from "../schema.js";
import {
  defineAction,
  DESTRUCTIVE_LOCAL,
  READ_LOCAL,
  WRITE_LOCAL,
  type ActionDefinition,
} from "../types.js";

const pointPair = s.array(s.number({ minimum: 0, maximum: 1 }), { minItems: 2, maxItems: 2 });

const feedbackMarkSchema = s.anyOf([
  s.object({
    kind: s.literal("box"),
    x: s.number({ minimum: 0, maximum: 1 }),
    y: s.number({ minimum: 0, maximum: 1 }),
    width: s.number({ exclusiveMinimum: 0, maximum: 1 }),
    height: s.number({ exclusiveMinimum: 0, maximum: 1 }),
    color: s.string({ minLength: 1 }),
  }, { required: ["kind", "x", "y", "width", "height"] }),
  s.object({
    kind: s.literal("arrow"),
    x1: s.number({ minimum: 0, maximum: 1 }),
    y1: s.number({ minimum: 0, maximum: 1 }),
    x2: s.number({ minimum: 0, maximum: 1 }),
    y2: s.number({ minimum: 0, maximum: 1 }),
    color: s.string({ minLength: 1 }),
  }, { required: ["kind", "x1", "y1", "x2", "y2"] }),
  s.object({
    kind: s.literal("path"),
    points: s.array(pointPair, { minItems: 2 }),
    color: s.string({ minLength: 1 }),
  }, { required: ["kind", "points"] }),
  s.object({
    kind: s.literal("text"),
    x: s.number({ minimum: 0, maximum: 1 }),
    y: s.number({ minimum: 0, maximum: 1 }),
    text: s.id(),
    color: s.string({ minLength: 1 }),
  }, { required: ["kind", "x", "y", "text"] }),
], "Normalized [0, 1] canvas feedback mark.");

export const commentActions: readonly ActionDefinition[] = [
  defineAction({
    id: "comments.list",
    mcpName: "comments_list",
    title: "List Review Comments",
    description:
      "Read timestamped review comments and normalized canvas marks from comments.json (filtered by open/resolved/all status and optional composition).",
    domain: "comments",
    tier: "core",
    annotations: READ_LOCAL,
    cli: { group: "comments", action: "list" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      status: s.enum(["open", "resolved", "all"], "Comment status filter (default open)."),
      composition: s.string({ minLength: 1, description: "Optional composition ID filter." }),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const project = typeof input.project === "string" ? input.project : undefined;
      const projectId = ctx.readOnly
        ? (await resolveExistingProject(host, project, ctx.signal)).id
        : undefined;
      return await commentsCommand(host, "list", undefined, {
        ...(project === undefined ? {} : { project }),
        ...(projectId === undefined ? {} : { projectId }),
        ...(typeof input.status === "string" ? { status: input.status } : {}),
        ...(typeof input.composition === "string" ? { composition: input.composition } : {}),
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "comments.write",
    mcpName: "comments_write",
    title: "Add, Resolve, or Reopen Review Comment",
    description:
      "Add a new timestamped review comment (with optional normalized canvas marks: box, arrow, path, text) or mark an existing comment resolved or reopened.",
    domain: "comments",
    tier: "core",
    annotations: WRITE_LOCAL,
    cli: { group: "comments", action: "write", positional: "action" },
    inputSchema: s.object({
      action: s.enum(["add", "resolve", "reopen"], "Comment write action."),
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      at: s.number({ minimum: 0, description: "Timestamp in seconds (required when action=add)." }),
      commentId: s.string({ minLength: 1, description: "Existing comment ID (required when action=resolve or action=reopen)." }),
      text: s.string({ description: "Comment message text." }),
      marks: s.array(feedbackMarkSchema, { description: "Optional normalized [0, 1] canvas marks (for action=add)." }),
      composition: s.string({ minLength: 1, description: "Optional composition ID for action=add (defaults to root composition)." }),
    }, { required: ["action"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const project = typeof input.project === "string" ? input.project : undefined;
      if (input.action === "add") {
        if (typeof input.at !== "number") {
          throw new HypitError("invalid-request", "missing-at", "comments.write action=add requires at (seconds).");
        }
        return await commentsCommand(host, "add", undefined, {
          ...(project === undefined ? {} : { project }),
          at: String(input.at),
          ...(typeof input.text === "string" ? { text: input.text } : {}),
          ...(Array.isArray(input.marks) && input.marks.length > 0 ? { marks: JSON.stringify(input.marks) } : {}),
          ...(typeof input.composition === "string" ? { composition: input.composition } : {}),
        }, ctx.signal);
      }
      if (typeof input.commentId !== "string" || input.commentId.length === 0) {
        throw new HypitError("invalid-request", "missing-comment-id", `comments.write action=${String(input.action)} requires commentId.`);
      }
      return await commentsCommand(host, String(input.action), input.commentId, {
        ...(project === undefined ? {} : { project }),
        ...(typeof input.text === "string" ? { text: input.text } : {}),
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "comments.remove",
    mcpName: "comments_remove",
    title: "Remove Review Comment",
    description: "Permanently remove a review comment from comments.json by ID.",
    domain: "comments",
    tier: "destructive",
    annotations: DESTRUCTIVE_LOCAL,
    cli: { group: "comments", action: "remove", positional: "commentId" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      commentId: s.id("Comment ID to remove."),
    }, { required: ["commentId"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      return await commentsCommand(host, "remove", String(input.commentId), {
        ...(typeof input.project === "string" ? { project: input.project } : {}),
      }, ctx.signal);
    },
  }),
];
