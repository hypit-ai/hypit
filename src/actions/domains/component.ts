import { componentCommand } from "../../cli/component.js";
import { libraryCommand } from "../../cli/library.js";
import { resolveExistingProject, resolveRegisteredProject } from "../nle-helpers.js";
import { s } from "../schema.js";
import {
  defineAction,
  DESTRUCTIVE_LOCAL,
  DESTRUCTIVE_LOCAL_IDEMPOTENT,
  READ_LOCAL,
  READ_OPEN,
  WRITE_OPEN_IDEMPOTENT,
  type ActionDefinition,
} from "../types.js";

export const componentActions: readonly ActionDefinition[] = [
  defineAction({
    id: "library.list",
    mcpName: "library_list",
    title: "Browse Official Global Library",
    description:
      "List official Global Library component packages, curated preset cards, and stock assets from cdn.hypit.ai/library/v1.",
    domain: "component",
    tier: "core",
    annotations: READ_OPEN,
    cli: { group: "library", action: "list" },
    inputSchema: s.object({
      kind: s.enum(["all", "components", "assets"], "Catalog slice to return (default all)."),
      refresh: s.boolean("Force refresh of Global Library catalog from CDN."),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      return await libraryCommand(host, "list", undefined, {
        ...(typeof input.kind === "string" ? { kind: input.kind } : {}),
        refresh: input.refresh === true,
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "library.install",
    mcpName: "library_install",
    title: "Adopt Official Library Card, Package, or Asset",
    description:
      "Idempotently adopt an official package into <project>/components/library/, stock asset into <project>/assets/library/, or curated preset card (package + companion assets together).",
    domain: "component",
    tier: "core",
    annotations: WRITE_OPEN_IDEMPOTENT,
    cli: { group: "library", action: "install", positional: "target" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      target: s.id("Package name (e.g. @hypit/text-fine), card ID (with mode=card), or asset ID (with mode=asset)."),
      mode: s.enum(["package", "card", "asset"], "Adoption mode (default package)."),
      version: s.string({ minLength: 1, description: "Optional explicit package version when mode=package." }),
    }, { required: ["target"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const mode = (input.mode as "package" | "card" | "asset" | undefined) ?? "package";
      return await libraryCommand(host, "install", String(input.target), {
        ...(typeof input.project === "string" ? { project: input.project } : {}),
        ...(typeof input.version === "string" ? { version: input.version } : {}),
        card: mode === "card",
        asset: mode === "asset",
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "component.inspect",
    mcpName: "component_inspect",
    title: "List, Inspect, and Check Project Components",
    description:
      "Inspect project components, adopted official packages, picture reconstruction operators, and esbuild compilation diagnostics. Pass target (package#offering, package#symbol, or slug) for full parameter/asset/picturePort/animation schemas, or omit to list and check all offerings.",
    domain: "component",
    tier: "core",
    annotations: READ_LOCAL,
    cli: { group: "component", action: "inspect", positional: "target" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      target: s.string({ minLength: 1, description: "Optional package#offering, package#symbol, package name, or local slug to inspect." }),
      mode: s.enum(["list", "inspect", "check"], "View mode: list offerings, inspect one target, or compile-check local components. Inferred automatically when omitted."),
      kind: s.enum(["component", "process", "transition"], "Filter offerings by kind."),
      scope: s.enum(["all", "local", "official"], "Filter offerings by scope."),
      compact: s.boolean("Return compact offering metadata without full default parameter values or Inspector JSON."),
      listFiles: s.boolean("Also list source files inside <project>/components/."),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const projectOpt = typeof input.project === "string" ? input.project : undefined;
      const target = typeof input.target === "string" && input.target.length > 0 ? input.target : undefined;
      const mode = (input.mode as "list" | "inspect" | "check" | undefined) ?? (target === undefined ? "list" : "inspect");
      const resolveProject = () => ctx.readOnly
        ? resolveExistingProject(host, projectOpt, ctx.signal)
        : resolveRegisteredProject(host, projectOpt, ctx.signal);

      if (mode === "check" || mode === "inspect") {
        const project = ctx.readOnly ? await resolveProject() : undefined;
        const res = await componentCommand(host, mode, target, {
          ...(projectOpt === undefined ? {} : { project: projectOpt }),
          ...(project === undefined ? {} : { projectId: project.id }),
          ...(input.compact === true ? { compact: true } : {}),
          ...(typeof input.kind === "string" ? { kind: input.kind } : {}),
          ...(typeof input.scope === "string" ? { scope: input.scope } : {}),
        }, ctx.signal);
        if (input.listFiles === true) {
          const resolved = project ?? await resolveProject();
          const slug = target?.replace(/^local\//u, "").split("#")[0];
          const params = new URLSearchParams();
          if (slug) params.set("slug", slug);
          const listed = await host.request<{ readonly files: readonly { readonly path: string; readonly size: number }[] }>(
            `/api/projects/${encodeURIComponent(resolved.id)}/components/files${params.size > 0 ? `?${params.toString()}` : ""}`,
            { signal: ctx.signal },
          );
          return {
            ...res,
            value: { ...(res.value as Record<string, unknown>), files: listed.files },
          };
        }
        return res;
      }

      const project = await resolveProject();
      const params = new URLSearchParams({ refresh: "1" });
      if (typeof input.kind === "string") params.set("kind", input.kind);
      if (typeof input.scope === "string") params.set("scope", input.scope);
      const response = await host.request<{
        readonly id: string;
        readonly root: string;
        readonly local: readonly unknown[];
        readonly diagnostics: readonly { readonly package: string; readonly path: string; readonly message: string }[];
        readonly offerings: readonly {
          readonly key: string;
          readonly scope: string;
          readonly kind: string;
          readonly timeline?: string;
          readonly medium?: string;
          readonly title: string;
          readonly id: string;
          readonly symbol: string;
        }[];
        readonly reconstructions?: readonly { readonly key: string; readonly scope: string }[];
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
            const preset = o.id !== o.symbol ? `  [symbol ${o.symbol}]` : "";
            const detail = o.timeline ?? o.medium ?? "";
            return `${o.key.padEnd(36)} ${o.scope.padEnd(8)} ${(detail ? `${o.kind}/${detail}` : o.kind).padEnd(20)} ${o.title}${preset}`;
          });
      if (response.reconstructions && response.reconstructions.length > 0) {
        lines.push("", `Reconstructions (${response.reconstructions.length}): `
          + response.reconstructions.map(r => r.key).join(", "));
      }
      if (response.diagnostics.length > 0) {
        lines.push("", `Diagnostics (${response.diagnostics.length}):`,
          ...response.diagnostics.map(d => `  ERROR ${d.package} (${d.path}): ${d.message}`));
      }
      return {
        value: {
          project: response.id,
          root: response.root,
          offerings: response.offerings,
          reconstructions: response.reconstructions ?? [],
          local: response.local,
          diagnostics: response.diagnostics,
          ...(files === undefined ? {} : { files }),
        },
        text: lines.join("\n"),
      };
    },
  }),

  defineAction({
    id: "component.read",
    mcpName: "component_read",
    title: "Read Project Component Source",
    description:
      "Read a UTF-8 source file strictly inside <project>/components/ (e.g. components/badge.ts or components/globe/scene.ts).",
    domain: "component",
    tier: "core",
    annotations: READ_LOCAL,
    cli: { group: "component", action: "read", positional: "path" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      path: s.id("File path inside components/ (e.g. components/badge.ts or badge.ts)."),
    }, { required: ["path"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const projectOpt = typeof input.project === "string" ? input.project : undefined;
      const project = ctx.readOnly
        ? await resolveExistingProject(host, projectOpt, ctx.signal)
        : await resolveRegisteredProject(host, projectOpt, ctx.signal);
      const params = new URLSearchParams({ path: String(input.path) });
      const file = await host.request<{ readonly id: string; readonly path: string; readonly size: number; readonly content: string }>(
        `/api/projects/${encodeURIComponent(project.id)}/components/file?${params.toString()}`,
        { signal: ctx.signal },
      );
      return { value: file, text: file.content };
    },
  }),

  defineAction({
    id: "component.write",
    mcpName: "component_write",
    title: "Write Project Component Source",
    description:
      "Write or update a zero-node_modules component, shader operator, or browser scene.ts file strictly inside <project>/components/, immediately compiling via esbuild and returning live diagnostics and offerings.",
    domain: "component",
    tier: "code",
    annotations: DESTRUCTIVE_LOCAL_IDEMPOTENT,
    cli: { group: "component", action: "write", positional: "path", textFileField: "content" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      path: s.id("File path inside components/ (e.g. components/callout-badge.ts or components/globe/scene.ts)."),
      content: s.string({ description: "Full UTF-8 source file content." }),
    }, { required: ["path", "content"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const project = await resolveRegisteredProject(host, typeof input.project === "string" ? input.project : undefined, ctx.signal);
      const written = await host.request<{
        readonly id: string;
        readonly path: string;
        readonly size: number;
        readonly local: readonly unknown[];
        readonly diagnostics: readonly { readonly package: string; readonly path: string; readonly message: string }[];
        readonly offerings: readonly unknown[];
        readonly reconstructions: readonly unknown[];
      }>(`/api/projects/${encodeURIComponent(project.id)}/components/file`, {
        method: "POST",
        body: { path: String(input.path), content: String(input.content) },
        signal: ctx.signal,
      });
      const ok = written.diagnostics.length === 0;
      const lines = [
        `${ok ? "OK" : "ERROR"} Wrote ${written.path} (${written.size} bytes) · ${written.offerings.length} offering(s)`,
        ...written.diagnostics.map(d => `  ERROR ${d.package} (${d.path}): ${d.message}`),
      ];
      return { value: written, text: lines.join("\n"), failed: !ok };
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
      path: s.id("Component file or folder path inside components/ to remove."),
    }, { required: ["path"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const projectOpt = typeof input.project === "string" ? input.project : undefined;
      const project = ctx.readOnly
        ? await resolveExistingProject(host, projectOpt, ctx.signal)
        : await resolveRegisteredProject(host, projectOpt, ctx.signal);
      const params = new URLSearchParams({ path: String(input.path) });
      const removed = await host.request<{ readonly id: string; readonly removed: string; readonly diagnostics: readonly unknown[] }>(
        `/api/projects/${encodeURIComponent(project.id)}/components/file?${params.toString()}`,
        { method: "DELETE", signal: ctx.signal },
      );
      return { value: removed, text: `Removed ${removed.removed}` };
    },
  }),
];
