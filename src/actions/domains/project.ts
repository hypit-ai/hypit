import { resolve } from "node:path";
import type { ApplicationProjection } from "@hypit/application";
import { HypitError } from "@hypit/project";
import { resolveProjectRoot, withProjectLease } from "../nle-helpers.js";
import { s } from "../schema.js";
import {
  defineAction,
  DESTRUCTIVE_LOCAL,
  DESTRUCTIVE_LOCAL_IDEMPOTENT,
  READ_LOCAL,
  WRITE_LOCAL,
  type ActionDefinition,
} from "../types.js";

export const projectActions: readonly ActionDefinition[] = [
  defineAction({
    id: "project.list",
    mcpName: "project_list",
    title: "List Hypit Projects",
    description: "List all registered local Hypit projects, their roots, and open session counts.",
    domain: "project",
    tier: "core",
    annotations: READ_LOCAL,
    cli: { group: "project", action: "list" },
    inputSchema: s.object({}),
    async execute(ctx) {
      const host = await ctx.connectHost();
      const app = await host.request<ApplicationProjection>("/api/application", { signal: ctx.signal });
      const lines = app.projects.length === 0
        ? "No registered projects."
        : app.projects.map(item =>
            `${item.id}  ${item.name}${item.open ? ` [open · ${item.sessions.length} sessions]` : ""}\n  ${item.root}`).join("\n");
      return { value: { projects: app.projects }, text: lines };
    },
  }),

  defineAction({
    id: "project.inspect",
    mcpName: "project_inspect",
    title: "Inspect Hypit Project",
    description: "Inspect a Hypit Project Boundary by directory path or registered project ID.",
    domain: "project",
    tier: "core",
    annotations: READ_LOCAL,
    cli: { group: "project", action: "inspect", positional: "target" },
    inputSchema: s.object({
      target: s.string({ minLength: 1, description: "Project directory path or registered project ID. Defaults to nearest ancestor project of cwd." }),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const target = typeof input.target === "string" && input.target.length > 0 ? input.target : undefined;
      return await withProjectLease(host, target, ctx.signal, async ({ handle }) => {
        const value = await host.request(`/api/application/project-leases/${encodeURIComponent(handle)}`, { signal: ctx.signal });
        return { value };
      });
    },
  }),

  defineAction({
    id: "project.setup",
    mcpName: "project_setup",
    title: "Create, Initialize, or Rename Project",
    description:
      "Create a new Project Boundary in a parent directory (mode=create), initialize hypit.project.json inside an existing directory (mode=init), or rename an existing project (mode=rename).",
    domain: "project",
    tier: "core",
    annotations: WRITE_LOCAL,
    cli: { group: "project", action: "setup", positional: "mode" },
    inputSchema: s.object({
      mode: s.enum(["create", "init", "rename"], "Project setup operation: create, init, or rename."),
      name: s.string({ minLength: 1, description: "Project display name (required for create and rename; optional for init)." }),
      dir: s.string({ minLength: 1, description: "Optional parent directory for mode=create (defaults to HYPIT_PROJECTS_DIR)." }),
      directory: s.string({ minLength: 1, description: "Existing directory to initialize for mode=init (defaults to cwd)." }),
      project: s.string({ minLength: 1, description: "Target project directory for mode=rename (defaults to nearest ancestor project)." }),
    }, { required: ["mode"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      if (input.mode === "create") {
        const name = typeof input.name === "string" ? input.name.trim() : "";
        if (name.length === 0) {
          throw new HypitError("invalid-request", "missing-name", "project.setup mode=create requires name.");
        }
        const dir = typeof input.dir === "string" ? input.dir : undefined;
        const created = await host.request<{ readonly id: string; readonly name: string; readonly root: string }>(
          "/api/application/projects/create",
          {
            method: "POST",
            body: { name, ...(dir === undefined ? {} : { parentDir: resolve(dir) }) },
            signal: ctx.signal,
          },
        );
        return { value: created, text: `${created.id}  ${created.name}\n${created.root}` };
      }
      if (input.mode === "init") {
        const target = typeof input.directory === "string" ? resolve(input.directory) : process.cwd();
        const name = typeof input.name === "string" ? input.name : undefined;
        const initialized = await host.request<{ readonly id: string; readonly name: string; readonly root: string }>(
          "/api/application/projects/initialize",
          {
            method: "POST",
            body: { root: target, ...(name === undefined ? {} : { name }) },
            signal: ctx.signal,
          },
        );
        return { value: initialized, text: `${initialized.id}  ${initialized.name}\n${initialized.root}` };
      }
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (name.length === 0) {
        throw new HypitError("invalid-request", "missing-name", "project.setup mode=rename requires a non-empty name.");
      }
      return await withProjectLease(
        host,
        typeof input.project === "string" ? input.project : undefined,
        ctx.signal,
        async (project) => {
          const updated = await host.request<{ readonly id: string; readonly name: string; readonly manifest: unknown }>(
            `/api/projects/${encodeURIComponent(project.id)}/manifest`,
            { method: "PATCH", body: { name }, signal: ctx.signal },
          );
          return { value: updated, text: `${updated.id}  ${updated.name}` };
        },
      );
    },
  }),

  defineAction({
    id: "project.unregister",
    mcpName: "project_unregister",
    title: "Remove Project from Hypit List",
    description:
      "Remove a project bookmark from the local ApplicationHost list without deleting any files on disk. Confirm with the user before removing.",
    domain: "project",
    tier: "destructive",
    annotations: DESTRUCTIVE_LOCAL_IDEMPOTENT,
    cli: { group: "project", action: "unregister", positional: "target" },
    inputSchema: s.object({
      target: s.string({ minLength: 1, description: "Project ID or directory path (defaults to nearest ancestor project)." }),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const target = typeof input.target === "string" && input.target.length > 0 ? input.target : undefined;
      const app = await host.request<ApplicationProjection>("/api/application", { signal: ctx.signal });
      let matched = target === undefined ? undefined : app.projects.find(item => item.id === target);
      if (matched === undefined) {
        const root = await resolveProjectRoot(target);
        matched = app.projects.find(item => item.root === root);
      }
      if (matched === undefined) {
        throw new HypitError("not-found", "project-not-found", `Registered project ${target ?? process.cwd()} was not found.`);
      }
      await host.request<void>(`/api/application/projects/${encodeURIComponent(matched.id)}`, {
        method: "DELETE",
        signal: ctx.signal,
      });
      return {
        value: { id: matched.id, root: matched.root, unregistered: true },
        text: `Unregistered ${matched.id} (${matched.root})`,
      };
    },
  }),

  defineAction({
    id: "project.trash",
    mcpName: "project_trash",
    title: "Move Project to OS Trash",
    description:
      "Move a local Hypit project directory to the OS Trash and clear its caches. Irreversible action: require explicit user confirmation first.",
    domain: "project",
    tier: "destructive",
    annotations: DESTRUCTIVE_LOCAL,
    cli: { group: "project", action: "trash", positional: "target" },
    inputSchema: s.object({
      target: s.string({ minLength: 1, description: "Project ID or directory path (defaults to nearest ancestor project)." }),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const target = typeof input.target === "string" && input.target.length > 0 ? input.target : undefined;
      const app = await host.request<ApplicationProjection>("/api/application", { signal: ctx.signal });
      let matched = target === undefined ? undefined : app.projects.find(item => item.id === target);
      if (matched === undefined) {
        const root = await resolveProjectRoot(target);
        matched = app.projects.find(item => item.root === root);
      }
      if (matched === undefined) {
        throw new HypitError("not-found", "project-not-found", `Registered project ${target ?? process.cwd()} was not found.`);
      }
      await host.request<void>(`/api/application/projects/${encodeURIComponent(matched.id)}/trash`, {
        method: "POST",
        body: {},
        signal: ctx.signal,
      });
      return {
        value: { id: matched.id, root: matched.root, trashed: true },
        text: `Moved ${matched.id} (${matched.root}) to Trash.`,
      };
    },
  }),
];
