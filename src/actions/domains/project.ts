import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { ApplicationProjection } from "@hypit/application";
import { HypitError } from "@hypit/project";
import { templateCommand } from "../../cli/template.js";
import { resolveExistingProject, resolveProjectRoot, resolveRegisteredProject } from "../nle-helpers.js";
import { s } from "../schema.js";
import {
  defineAction,
  DESTRUCTIVE_LOCAL,
  DESTRUCTIVE_LOCAL_IDEMPOTENT,
  READ_LOCAL,
  READ_OPEN,
  WRITE_LOCAL,
  WRITE_OPEN_IDEMPOTENT,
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
      if (ctx.readOnly) {
        const existing = await resolveExistingProject(host, target, ctx.signal);
        const value = await host.request(`/api/application/projects/${encodeURIComponent(existing.id)}`, { signal: ctx.signal });
        return { value };
      }
      let root: string;
      if (target === undefined) {
        root = await resolveProjectRoot(undefined);
      } else {
        const candidatePath = resolve(target);
        const pathExists = await stat(candidatePath).then(() => true, () => false);
        if (pathExists) {
          root = await resolveProjectRoot(await realpath(candidatePath));
        } else {
          const app = await host.request<ApplicationProjection>("/api/application", { signal: ctx.signal });
          const matched = app.projects.find(item => item.id === target);
          if (matched === undefined) {
            throw new HypitError("not-found", "project-not-found", `Project ${target} was not found.`);
          }
          root = matched.root;
        }
      }
      const leased = await host.openProject(root, ctx.signal);
      try {
        const value = await host.request(`/api/application/project-leases/${encodeURIComponent(leased.handle)}`, { signal: ctx.signal });
        return { value };
      } finally {
        await host.closeProject(leased.handle);
      }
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
      const project = await resolveRegisteredProject(host, typeof input.project === "string" ? input.project : undefined, ctx.signal);
      const updated = await host.request<{ readonly id: string; readonly name: string; readonly manifest: unknown }>(
        `/api/projects/${encodeURIComponent(project.id)}/manifest`,
        { method: "PATCH", body: { name }, signal: ctx.signal },
      );
      return { value: updated, text: `${updated.id}  ${updated.name}` };
    },
  }),

  defineAction({
    id: "project.unregister",
    mcpName: "project_unregister",
    title: "Unregister External Project",
    description:
      "Remove a project from the local ApplicationHost registry without deleting any files on disk. Confirm with the user before unregistering.",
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
    title: "Move Managed Project to OS Trash",
    description:
      "Move a managed Hypit project directory (under defaultProjectsDir) to the OS Trash and clear its caches. Irreversible action: require explicit user confirmation first.",
    domain: "project",
    tier: "destructive",
    annotations: DESTRUCTIVE_LOCAL,
    cli: { group: "project", action: "trash", positional: "target" },
    inputSchema: s.object({
      target: s.string({ minLength: 1, description: "Managed project ID or directory path (defaults to nearest ancestor project)." }),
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

  defineAction({
    id: "template.browse",
    mcpName: "template_browse",
    title: "Browse or Inspect Official Templates",
    description:
      "List/search official Hypit templates from cdn.hypit.ai/templates/v1, or inspect a single template ID for preview assets and entries.",
    domain: "project",
    tier: "core",
    annotations: READ_OPEN,
    cli: { group: "template", action: "browse", positional: "query" },
    inputSchema: s.object({
      id: s.string({ minLength: 1, description: "Exact template ID to inspect. When omitted, lists matching templates." }),
      query: s.string({ description: "Optional search keyword when listing templates." }),
      category: s.string({ description: "Optional category filter when listing templates." }),
      refresh: s.boolean("Force refresh of the template catalog from CDN."),
    }),
    async execute(ctx, input) {
      if (typeof input.id === "string" && input.id.length > 0) {
        return await templateCommand("inspect", input.id, undefined, input.refresh === true, ctx.signal);
      }
      return await templateCommand(
        "list",
        typeof input.query === "string" ? input.query : undefined,
        typeof input.category === "string" ? input.category : undefined,
        input.refresh === true,
        ctx.signal,
      );
    },
  }),

  defineAction({
    id: "template.install",
    mcpName: "template_install",
    title: "Install Official Template",
    description:
      "Download, SHA-256 verify, and extract an official Hypit template blueprint (and hydrate its CAS media blobs into the shared local cache unless includeMedia=false), returning its SKILL.md, project/entry paths, and required library packages.",
    domain: "project",
    tier: "core",
    annotations: WRITE_OPEN_IDEMPOTENT,
    cli: { group: "template", action: "install", positional: "id" },
    inputSchema: s.object({
      id: s.id("Template ID from template_browse."),
      includeMedia: s.boolean("Hydrate external CAS media blobs referenced by the template (default true; set false to fetch only SKILL.md, SVML, components, and scripts)."),
    }, { required: ["id"] }),
    async execute(ctx, input) {
      return await templateCommand("install", String(input.id), undefined, {
        includeMedia: input.includeMedia !== false,
        signal: ctx.signal,
      });
    },
  }),
];
