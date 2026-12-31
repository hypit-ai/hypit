import { componentCommand } from "../../cli/component.js";
import { withProjectLease } from "../nle-helpers.js";
import { s } from "../schema.js";
import {
  defineAction,
  DESTRUCTIVE_LOCAL,
  DESTRUCTIVE_LOCAL_IDEMPOTENT,
  READ_LOCAL,
  type ActionDefinition,
} from "../types.js";

export const componentActions: readonly ActionDefinition[] = [
  defineAction({
    id: "component.inspect",
    mcpName: "component_inspect",
    title: "List, Inspect, and Check Project Components",
    description:
      "Inspect project components under <project>/components/, their offerings, and esbuild compilation diagnostics. Pass target (component or component#offering) for full parameter/asset/picturePort/animation schemas, or omit to list all offerings.",
    domain: "component",
    tier: "core",
    annotations: READ_LOCAL,
    cli: { group: "component", action: "inspect", positional: "target" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      target: s.string({ minLength: 1, description: "Optional component name or component#offering key to inspect (e.g. typography/text, elements/shape#circle, color/grade)." }),
      mode: s.enum(["list", "inspect", "check"], "View mode: list offerings, inspect one target, or compile-check components. Inferred automatically when omitted."),
      role: s.enum(["component", "process", "transition"], "Filter offerings by role."),
      compact: s.boolean("Return compact offering metadata without full default parameter values or Inspector JSON."),
      listFiles: s.boolean("Also list source files inside <project>/components/."),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const projectOpt = typeof input.project === "string" ? input.project : undefined;
      const target = typeof input.target === "string" && input.target.length > 0 ? input.target : undefined;
      const mode = (input.mode as "list" | "inspect" | "check" | undefined) ?? (target === undefined ? "list" : "inspect");

      return await withProjectLease(host, projectOpt, ctx.signal, async (project) => {
        if (mode === "check" || mode === "inspect") {
          const res = await componentCommand(host, mode, target, {
            ...(projectOpt === undefined ? {} : { project: projectOpt }),
            projectId: project.id,
            ...(input.compact === true ? { compact: true } : {}),
            ...(typeof input.role === "string" ? { role: input.role } : {}),
          }, ctx.signal);
          if (input.listFiles === true) {
            const componentName = target?.split("#")[0];
            const params = new URLSearchParams();
            if (componentName) params.set("component", componentName);
            const listed = await host.request<{ readonly files: readonly { readonly path: string; readonly size: number }[] }>(
              `/api/projects/${encodeURIComponent(project.id)}/components/files${params.size > 0 ? `?${params.toString()}` : ""}`,
              { signal: ctx.signal },
            );
            return {
              ...res,
              value: { ...(res.value as Record<string, unknown>), files: listed.files },
            };
          }
          return res;
        }

        const params = new URLSearchParams({ refresh: "1" });
        if (typeof input.role === "string") params.set("role", input.role);
        const response = await host.request<{
          readonly id: string;
          readonly root: string;
          readonly components: readonly unknown[];
          readonly diagnostics: readonly { readonly component: string; readonly offering?: string; readonly path: string; readonly message: string }[];
          readonly offerings: readonly {
            readonly key: string;
            readonly component: string;
            readonly offering: string;
            readonly role: string;
            readonly timeline?: string;
            readonly medium?: string;
            readonly title: string;
          }[];
        }>(`/api/projects/${encodeURIComponent(project.id)}/components?${params.toString()}`, { signal: ctx.signal });

        let files: readonly { readonly path: string; readonly size: number }[] | undefined;
        if (input.listFiles === true) {
          const listed = await host.request<{ readonly files: readonly { readonly path: string; readonly size: number }[] }>(
            `/api/projects/${encodeURIComponent(project.id)}/components/files`,
            { signal: ctx.signal },
          );
          files = listed.files;
        }

        const lines = response.offerings.length === 0
          ? ["No matching components."]
          : response.offerings.map(o => {
              const detail = o.timeline ?? o.medium ?? "";
              return `${o.key.padEnd(32)} ${(detail ? `${o.role}/${detail}` : o.role).padEnd(20)} ${o.title}`;
            });
        if (response.diagnostics.length > 0) {
          lines.push("", `Diagnostics (${response.diagnostics.length}):`,
            ...response.diagnostics.map(d => `  ERROR ${d.component}${d.offering ? `#${d.offering}` : ""} (${d.path}): ${d.message}`));
        }
        return {
          value: {
            project: response.id,
            root: response.root,
            offerings: response.offerings,
            components: response.components,
            diagnostics: response.diagnostics,
            ...(files === undefined ? {} : { files }),
          },
          text: lines.join("\n"),
        };
      });
    },
  }),

  defineAction({
    id: "component.read",
    mcpName: "component_read",
    title: "Read Project Component Source",
    description:
      "Read a UTF-8 source or offering JSON file strictly inside <project>/components/ (e.g. components/badge/index.ts or components/badge/offerings/default.json).",
    domain: "component",
    tier: "core",
    annotations: READ_LOCAL,
    cli: { group: "component", action: "read", positional: "path" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      path: s.id("Project-relative file path inside components/ (e.g. components/badge.ts or components/badge/index.ts)."),
    }, { required: ["path"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const projectOpt = typeof input.project === "string" ? input.project : undefined;
      return await withProjectLease(host, projectOpt, ctx.signal, async (project) => {
        const params = new URLSearchParams({ path: String(input.path) });
        const file = await host.request<{ readonly id: string; readonly path: string; readonly size: number; readonly content: string }>(
          `/api/projects/${encodeURIComponent(project.id)}/components/file?${params.toString()}`,
          { signal: ctx.signal },
        );
        return { value: file, text: file.content };
      });
    },
  }),

  defineAction({
    id: "component.write",
    mcpName: "component_write",
    title: "Write Project Component Source",
    description:
      "Write or update a zero-node_modules component, shader operator, offering JSON, or browser scene.ts file strictly inside <project>/components/, immediately compiling via esbuild and returning live diagnostics and offerings.",
    domain: "component",
    tier: "code",
    annotations: DESTRUCTIVE_LOCAL_IDEMPOTENT,
    cli: { group: "component", action: "write", positional: "path", textFileField: "content" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      path: s.id("Project-relative file path inside components/ (e.g. components/callout-badge.ts or components/globe/scene.ts)."),
      content: s.string({ description: "Full UTF-8 source file content." }),
    }, { required: ["path", "content"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      return await withProjectLease(
        host,
        typeof input.project === "string" ? input.project : undefined,
        ctx.signal,
        async (project) => {
          const written = await host.request<{
            readonly id: string;
            readonly path: string;
            readonly size: number;
            readonly components: readonly unknown[];
            readonly diagnostics: readonly { readonly component: string; readonly offering?: string; readonly path: string; readonly message: string }[];
            readonly offerings: readonly unknown[];
          }>(`/api/projects/${encodeURIComponent(project.id)}/components/file`, {
            method: "POST",
            body: { path: String(input.path), content: String(input.content) },
            signal: ctx.signal,
          });
          const ok = written.diagnostics.length === 0;
          const lines = [
            `${ok ? "OK" : "ERROR"} Wrote ${written.path} (${written.size} bytes) · ${written.offerings.length} offering(s)`,
            ...written.diagnostics.map(d => `  ERROR ${d.component}${d.offering ? `#${d.offering}` : ""} (${d.path}): ${d.message}`),
          ];
          return { value: written, text: lines.join("\n"), failed: !ok };
        },
      );
    },
  }),

  defineAction({
    id: "component.remove",
    mcpName: "component_remove",
    title: "Remove Project Component Path",
    description:
      "Remove a component file or directory strictly inside <project>/components/ and refresh ProjectComponentService.",
    domain: "component",
    tier: "code",
    annotations: DESTRUCTIVE_LOCAL,
    cli: { group: "component", action: "remove", positional: "path" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      path: s.id("Project-relative component file or folder path to remove (e.g. components/badge.ts or components/globe)."),
    }, { required: ["path"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const projectOpt = typeof input.project === "string" ? input.project : undefined;
      return await withProjectLease(host, projectOpt, ctx.signal, async (project) => {
        const params = new URLSearchParams({ path: String(input.path) });
        const removed = await host.request<{ readonly id: string; readonly removed: string; readonly diagnostics: readonly unknown[] }>(
          `/api/projects/${encodeURIComponent(project.id)}/components/file?${params.toString()}`,
          { method: "DELETE", signal: ctx.signal },
        );
        return { value: removed, text: `Removed ${removed.removed}` };
      });
    },
  }),
];
