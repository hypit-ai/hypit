import { realpath, stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import {
  workspaceRoute,
  type AgentHandoffEntry,
  type ApplicationHardwareProfile,
  type ApplicationJobEntry,
  type ApplicationProjection,
  type SurfaceContextObservation,
} from "@hypit/application";
import {
  defaultProjectWorkspaceMode,
  HypitError,
  projectCanvasFile,
  projectCommentsFile,
  type ProjectWorkspaceMode,
} from "@hypit/project";
import { doctorCommand } from "../../cli/doctor.js";
import { openBrowser } from "../../cli/terminal.js";
import { findLocalServiceEndpoint, localServiceEndpointPath } from "../../local-endpoint.js";
import { nodeHypitCacheRoot, nodeHypitDataRoot, nodeHypitDefaultProjectsDir } from "../../node-data-root.js";
import { resolveProjectRoot } from "../nle-helpers.js";
import { s } from "../schema.js";
import {
  defineAction,
  DESTRUCTIVE_LOCAL_IDEMPOTENT,
  READ_LOCAL,
  READ_OPEN,
  WRITE_LOCAL_IDEMPOTENT,
  type ActionDefinition,
} from "../types.js";

export const hostActions: readonly ActionDefinition[] = [
  defineAction({
    id: "host.status",
    mcpName: "host_status",
    title: "Check Local Host & Environment Status",
    description:
      "Inspect local Hypit environment prerequisites (Node, FFmpeg, FFprobe, Chromium, storage, Desktop), whether ApplicationHost is currently running, resolved OS roots, and GPU/video encoder hardware capabilities when Host is already running. Never starts daemons or accesses the network.",
    domain: "host",
    tier: "core",
    annotations: READ_LOCAL,
    cli: { group: "host", action: "status" },
    inputSchema: s.object({
      includeHardware: s.boolean("Query local GPU renderer and hardware video encoder profile when ApplicationHost is already running. Default true."),
    }),
    async execute(ctx, input) {
      const doctor = await doctorCommand(ctx.endpoint, { checkUpdates: false, signal: ctx.signal });
      const endpoint = await findLocalServiceEndpoint("application", ctx.endpoint);
      const endpointFile = localServiceEndpointPath("application", ctx.endpoint);
      const hostPaths = {
        dataRoot: nodeHypitDataRoot(),
        cacheRoot: nodeHypitCacheRoot(),
        defaultProjectsDir: nodeHypitDefaultProjectsDir(),
        endpointFile,
      };
      let hardware: ApplicationHardwareProfile | undefined;
      if (input.includeHardware !== false && endpoint !== undefined) {
        try {
          const host = await ctx.connectHost();
          hardware = await host.request<ApplicationHardwareProfile>("/api/application/hardware", { signal: ctx.signal });
        } catch {
          // Keep offline status usable even if Host hardware query fails.
        }
      }
      const hostStatus = endpoint === undefined
        ? { status: "stopped" as const, ...hostPaths }
        : {
            status: "running" as const,
            origin: endpoint.origin,
            ...(endpoint.socket === undefined ? {} : { socket: endpoint.socket }),
            instance: endpoint.instance,
            release: endpoint.release,
            ...(endpoint.protocolVersion === undefined ? {} : { protocolVersion: endpoint.protocolVersion }),
            process: endpoint.process,
            ...(endpoint.home === undefined ? {} : { home: endpoint.home }),
            ...hostPaths,
          };
      const hwLines = hardware === undefined
        ? []
        : [
            "",
            `Hardware: ${hardware.platform} · encoder=${hardware.videoEncoder}${hardware.hardwareEncoder ? " (hw)" : " (sw)"}`
              + (hardware.gpuRenderer === undefined ? "" : ` · gpu=${hardware.gpuRenderer}`),
          ];
      return {
        value: {
          doctor: doctor.value,
          host: hostStatus,
          ...(hardware === undefined ? {} : { hardware }),
        },
        text: [doctor.text ?? "", ...hwLines].filter(Boolean).join("\n"),
        ...(doctor.failed === true ? { cliExitCode: 1 } : {}),
      };
    },
  }),

  defineAction({
    id: "host.check_updates",
    mcpName: "host_check_updates",
    title: "Check for Hypit CLI Updates",
    description:
      "Query the configured npm registry for a newer @hypit/hypit release alongside local environment status.",
    domain: "host",
    tier: "core",
    annotations: READ_OPEN,
    cli: { group: "host", action: "check-updates" },
    inputSchema: s.object({}),
    async execute(ctx) {
      const doctor = await doctorCommand(ctx.endpoint, { checkUpdates: true, signal: ctx.signal });
      return {
        value: doctor.value,
        text: doctor.text ?? "",
        ...(doctor.failed === true ? { cliExitCode: 1 } : {}),
      };
    },
  }),

  defineAction({
    id: "jobs.list",
    mcpName: "jobs_list",
    title: "List Background Jobs",
    description:
      "List active local background jobs tracked by ApplicationHost (exports, media proxies, library downloads, and AIGC invocations) with live progress and cancellability.",
    domain: "host",
    tier: "core",
    annotations: READ_LOCAL,
    cli: { group: "jobs", action: "list" },
    inputSchema: s.object({}),
    async execute(ctx) {
      const host = await ctx.connectHost();
      const { jobs } = await host.request<{ readonly jobs: readonly ApplicationJobEntry[] }>(
        "/api/application/jobs",
        { signal: ctx.signal },
      );
      const text = jobs.length === 0
        ? "No active jobs."
        : jobs.map(job => {
            const pct = job.progress === undefined ? "" : ` (${Math.round(job.progress * 100)}%)`;
            const proj = job.projectId ? ` [${job.projectId}]` : "";
            const cancelTag = job.cancellable ? "" : " [non-cancellable]";
            return `${job.id}  ${job.kind.padEnd(10)} ${job.status}${pct}${proj}${cancelTag}  ${job.title}`;
          }).join("\n");
      return { value: { jobs }, text };
    },
  }),

  defineAction({
    id: "jobs.cancel",
    mcpName: "jobs_cancel",
    title: "Cancel Background Job",
    description:
      "Cancel a running ApplicationHost background job by ID (export, media proxy, library download, or tracked invocation).",
    domain: "host",
    tier: "destructive",
    annotations: DESTRUCTIVE_LOCAL_IDEMPOTENT,
    cli: { group: "jobs", action: "cancel", positional: "jobId" },
    inputSchema: s.object({
      jobId: s.id("Job ID returned by jobs_list or async nle_export."),
    }, { required: ["jobId"] }),
    async execute(ctx, input) {
      const jobId = String(input.jobId);
      const host = await ctx.connectHost();
      const cancelled = await host.request<{ readonly id: string; readonly cancelled: boolean }>(
        `/api/application/jobs/${encodeURIComponent(jobId)}/cancel`,
        { method: "POST", body: {}, signal: ctx.signal },
      );
      return {
        value: cancelled,
        text: cancelled.cancelled ? `Cancelled job ${cancelled.id}` : `Job ${cancelled.id} was not cancellable or already finished.`,
      };
    },
  }),

  defineAction({
    id: "studio.open",
    mcpName: "studio_open",
    title: "Open Project in Hypit Studio",
    description:
      "Open a project in Hypit Studio at comments (default), canvas, or timeline view for interactive playback and review (launches the local system browser unless noOpen is true), or return its semantic URL when noOpen is true.",
    domain: "host",
    tier: "core",
    annotations: WRITE_LOCAL_IDEMPOTENT,
    cli: { group: "studio", action: "open", positional: "project" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Optional project directory or document path. Defaults to nearest ancestor project of cwd, or opens Studio home when outside any project." }),
      mode: s.enum(["comments", "canvas", "timeline"], "Workspace mode to open (defaults to comments, or inferred when passing a specific document file)."),
      noOpen: s.boolean("When true, return the Studio URL without launching a browser window."),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      let route = "/new-tab";
      const requestedMode = input.mode as ProjectWorkspaceMode | undefined;
      if (typeof input.project === "string" && input.project.length > 0) {
        const resolvedTarget = await realpath(resolve(input.project));
        const info = await stat(resolvedTarget);
        let root: string;
        let inferredMode: ProjectWorkspaceMode | undefined;
        if (info.isDirectory()) {
          root = resolvedTarget;
        } else if (info.isFile()) {
          const fileName = basename(resolvedTarget).toLowerCase();
          inferredMode = fileName.endsWith(".svml")
            ? "timeline"
            : fileName === projectCanvasFile
              ? "canvas"
              : fileName === projectCommentsFile
                ? "comments"
                : undefined;
          root = await resolveProjectRoot(dirname(resolvedTarget));
        } else {
          throw new HypitError("invalid-request", "unsupported-target", `Unsupported target ${input.project}.`);
        }
        const registered = await host.registerProject(root, ctx.signal);
        route = workspaceRoute(registered.id, requestedMode ?? inferredMode ?? defaultProjectWorkspaceMode);
      } else {
        const cwdRoot = await resolveProjectRoot(undefined).catch(() => undefined);
        if (cwdRoot !== undefined) {
          const registered = await host.registerProject(cwdRoot, ctx.signal);
          route = workspaceRoute(registered.id, requestedMode ?? defaultProjectWorkspaceMode);
        } else if (requestedMode !== undefined) {
          throw new HypitError(
            "not-found",
            "project-not-found",
            "No Hypit project found in the current directory. Pass a project path or omit --mode to open Studio home.",
          );
        }
      }
      const url = new URL(route, host.endpoint.origin).href;
      if (input.noOpen !== true) openBrowser(url);
      return { value: { route, url }, text: url };
    },
  }),

  defineAction({
    id: "studio.context",
    mcpName: "studio_context",
    title: "Read Live Studio Context & Handoffs",
    description:
      "Inspect what the user is currently viewing in open Hypit Studio tabs (active surface, playhead, selected items/nodes) together with queued Studio inbox handoffs.",
    domain: "host",
    tier: "core",
    annotations: READ_LOCAL,
    cli: { group: "studio", action: "context" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Optional project directory or registered project ID filter." }),
      surface: s.string({ minLength: 1, description: "Optional Studio surface ID filter." }),
      includeAllHandoffs: s.boolean("Include claimed/dismissed handoffs in addition to pending ones."),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const contextParams = new URLSearchParams();
      const handoffParams = new URLSearchParams();
      if (input.includeAllHandoffs === true) handoffParams.set("status", "all");
      if (typeof input.project === "string" && input.project.length > 0) {
        const root = await resolveProjectRoot(input.project).catch(() => undefined);
        const app = await host.request<ApplicationProjection>("/api/application", { signal: ctx.signal });
        const matched = root === undefined
          ? app.projects.find(item => item.id === input.project)
          : app.projects.find(item => item.root === root);
        const projectId = matched?.id ?? input.project;
        contextParams.set("projectId", projectId);
        handoffParams.set("projectId", projectId);
      }
      if (typeof input.surface === "string" && input.surface.length > 0) {
        contextParams.set("surfaceId", input.surface);
      }
      const contextQuery = contextParams.size > 0 ? `?${contextParams.toString()}` : "";
      const handoffQuery = handoffParams.size > 0 ? `?${handoffParams.toString()}` : "";
      const [ctxResp, handoffResp] = await Promise.all([
        host.request<{ readonly contexts: readonly SurfaceContextObservation[] }>(`/api/application/context${contextQuery}`, { signal: ctx.signal }),
        host.request<{ readonly handoffs: readonly AgentHandoffEntry[] }>(`/api/application/handoffs${handoffQuery}`, { signal: ctx.signal }),
      ]);
      const lines: string[] = [];
      if (ctxResp.contexts.length === 0) {
        lines.push("No active Studio surfaces.");
      } else {
        for (const c of ctxResp.contexts) {
          lines.push(`${c.focused ? "*" : " "} ${c.surfaceId}  ${c.projectId} · ${c.product}${c.document ? ` (${c.document})` : ""}`);
        }
      }
      if (handoffResp.handoffs.length > 0) {
        lines.push("", `Handoffs (${handoffResp.handoffs.length}):`);
        for (const item of handoffResp.handoffs) {
          lines.push(`  ${item.id}  [${item.status}] ${item.kind}  ${item.route}${item.prompt ? ` — ${item.prompt}` : ""}`);
        }
      }
      return {
        value: { contexts: ctxResp.contexts, handoffs: handoffResp.handoffs },
        text: lines.join("\n"),
      };
    },
  }),

  defineAction({
    id: "studio.handoff",
    mcpName: "studio_handoff",
    title: "Claim or Dismiss Studio Handoff",
    description:
      "Claim or dismiss a queued handoff entry created from Hypit Studio.",
    domain: "host",
    tier: "core",
    annotations: WRITE_LOCAL_IDEMPOTENT,
    cli: { group: "studio", action: "handoff", positional: "handoffId" },
    inputSchema: s.object({
      handoffId: s.id("Handoff ID returned by studio_context."),
      action: s.enum(["claim", "dismiss"], "Whether to claim or dismiss the handoff."),
      claimedBy: s.string({ minLength: 1, description: "Optional caller label recorded when claiming." }),
    }, { required: ["handoffId", "action"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const handoffId = String(input.handoffId);
      if (input.action === "claim") {
        const claimed = await host.request<AgentHandoffEntry>(
          `/api/application/handoffs/${encodeURIComponent(handoffId)}/claim`,
          {
            method: "POST",
            body: typeof input.claimedBy === "string" ? { claimedBy: input.claimedBy } : {},
            signal: ctx.signal,
          },
        );
        return { value: claimed, text: `${claimed.id}  [claimed] ${claimed.kind}  ${claimed.route}` };
      }
      const dismissed = await host.request<AgentHandoffEntry>(
        `/api/application/handoffs/${encodeURIComponent(handoffId)}`,
        { method: "DELETE", signal: ctx.signal },
      );
      return { value: dismissed, text: `${dismissed.id}  [dismissed]` };
    },
  }),
];
