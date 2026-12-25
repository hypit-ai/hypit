import { HypitError } from "@hypit/project";
import { assetCommand } from "../../cli/asset.js";
import { resolveExistingProject, resolveRegisteredProject } from "../nle-helpers.js";
import { s } from "../schema.js";
import {
  defineAction,
  DESTRUCTIVE_LOCAL,
  READ_LOCAL,
  WRITE_LOCAL,
  WRITE_LOCAL_IDEMPOTENT,
  type ActionDefinition,
} from "../types.js";

const ASSET_KINDS = ["video", "image", "audio", "lut", "font", "lottie", "model-3d", "data"] as const;

const assetFolderEditSchema = s.anyOf([
  s.object({
    kind: s.literal("folder.create"),
    expectedGeneration: s.integer({ minimum: 0, description: "Optional current asset catalog generation for optimistic concurrency." }),
    parent: s.nullable(s.id("Parent folder path relative to assets/, or null for assets/ root.")),
    name: s.id("New folder name."),
  }, { required: ["kind", "parent", "name"] }),
  s.object({
    kind: s.literal("folder.rename"),
    expectedGeneration: s.integer({ minimum: 0, description: "Optional current asset catalog generation for optimistic concurrency." }),
    folder: s.id("Folder path relative to assets/ (e.g. shots/scene-1)."),
    name: s.id("Updated folder name."),
  }, { required: ["kind", "folder", "name"] }),
  s.object({
    kind: s.literal("folder.move"),
    expectedGeneration: s.integer({ minimum: 0, description: "Optional current asset catalog generation for optimistic concurrency." }),
    folder: s.id("Folder path relative to assets/."),
    parent: s.nullable(s.id("Destination parent folder path relative to assets/, or null for assets/ root.")),
  }, { required: ["kind", "folder", "parent"] }),
  s.object({
    kind: s.literal("asset.move"),
    expectedGeneration: s.integer({ minimum: 0, description: "Optional current asset catalog generation for optimistic concurrency." }),
    asset: s.object({ path: s.id("Project-relative asset path (e.g. assets/take-1.mp4).") }, { required: ["path"] }),
    folder: s.nullable(s.id("Destination folder path relative to assets/, or null for assets/ root.")),
  }, { required: ["kind", "asset", "folder"] }),
], "Real directory organization edit under <project>/assets/ (automatically rewrites timeline.svml, canvas.json, and assets.json references).");

export const assetActions: readonly ActionDefinition[] = [
  defineAction({
    id: "asset.inspect",
    mcpName: "asset_inspect",
    title: "List or Inspect Project Assets",
    description:
      "List accepted bare project asset files and folders in assets/ (filtered by optional kind), or inspect a single asset path for exact resolution, averageFrameRate, colorimetry, alpha, audioStreams, and size.",
    domain: "asset",
    tier: "core",
    annotations: READ_LOCAL,
    cli: { group: "asset", action: "inspect", positional: "path" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      path: s.string({ minLength: 1, description: "Project-relative asset path (e.g. assets/take-1.mp4) to inspect in detail. Omit to list all assets." }),
      kind: s.enum(ASSET_KINDS, "Optional asset kind filter when listing assets."),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const project = typeof input.project === "string" ? input.project : undefined;
      const projectId = ctx.readOnly
        ? (await resolveExistingProject(host, project, ctx.signal)).id
        : undefined;
      if (typeof input.path === "string" && input.path.length > 0) {
        return await assetCommand(host, "inspect", input.path, {
          ...(project === undefined ? {} : { project }),
          ...(projectId === undefined ? {} : { projectId }),
        }, ctx.signal);
      }
      return await assetCommand(host, "list", undefined, {
        ...(project === undefined ? {} : { project }),
        ...(projectId === undefined ? {} : { projectId }),
        ...(typeof input.kind === "string" ? { kind: input.kind } : {}),
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "asset.import",
    mcpName: "asset_import",
    title: "Import Local Asset into Project",
    description:
      "Copy a local video, image, audio, .cube LUT, font, Lottie, 3D model, or data file into <project>/assets/ as a bare file and probe its audiovisual metadata into the probe cache.",
    domain: "asset",
    tier: "core",
    annotations: WRITE_LOCAL,
    cli: { group: "asset", action: "import", positional: "sourceFile" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      sourceFile: s.id("Local filesystem path to import."),
      to: s.string({ minLength: 1, description: "Optional explicit destination file path under assets/ (e.g. assets/shots/hero.mp4)." }),
      folder: s.string({ minLength: 1, description: "Optional destination subfolder path relative to assets/ (e.g. shots/scene-1)." }),
    }, { required: ["sourceFile"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      return await assetCommand(host, "import", String(input.sourceFile), {
        ...(typeof input.project === "string" ? { project: input.project } : {}),
        ...(typeof input.to === "string" ? { to: input.to } : {}),
        ...(typeof input.folder === "string" ? { folder: input.folder } : {}),
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "asset.adopt",
    mcpName: "asset_adopt",
    title: "Adopt Execution Output as Project Asset",
    description:
      "Stream completed AIGC/matting Execution invocation outputs directly as bare files into <project>/assets/ (zero scratch files, never overwrites). Full adoption irreversibly releases the ephemeral Delivery Spool once safely copied unless keep=true; confirm destination and release behavior with the user first.",
    domain: "asset",
    tier: "destructive",
    annotations: DESTRUCTIVE_LOCAL,
    cli: { group: "asset", action: "adopt", positional: "invocation" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      invocation: s.id("Execution invocation ID to adopt."),
      wait: s.boolean("Wait for the invocation to complete before adopting."),
      output: s.string({ minLength: 1, description: "Optional output port name filter." }),
      resource: s.string({ minLength: 1, description: "Optional specific resource name filter." }),
      to: s.string({ minLength: 1, description: "Optional destination path/prefix under assets/." }),
      folder: s.string({ minLength: 1, description: "Optional destination subfolder path relative to assets/." }),
      keep: s.boolean("Keep Execution Delivery Spool intact after adopting (defaults to false for full adoption, true when filtering by output/resource)."),
      environment: s.string({ minLength: 1, description: "Optional Execution environment ID." }),
    }, { required: ["invocation"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const filtered = input.output !== undefined || input.resource !== undefined;
      const keep = typeof input.keep === "boolean" ? input.keep : filtered;
      return await assetCommand(host, "adopt", String(input.invocation), {
        ...(typeof input.project === "string" ? { project: input.project } : {}),
        ...(input.wait === true ? { wait: true } : {}),
        ...(typeof input.output === "string" ? { output: input.output } : {}),
        ...(typeof input.resource === "string" ? { resource: input.resource } : {}),
        ...(typeof input.to === "string" ? { to: input.to } : {}),
        ...(typeof input.folder === "string" ? { folder: input.folder } : {}),
        ...(keep ? { keep: true } : {}),
        ...(typeof input.environment === "string" ? { environment: input.environment } : {}),
      }, ctx.signal);
    },
  }),

  defineAction({
    id: "asset.update",
    mcpName: "asset_update",
    title: "Reinterpret, Rename, or Organize Project Asset",
    description:
      "Update project assets: reinterpret colorimetry/alpha/rotation/SAR/audioStream in <project>/assets.json (invalidating proxies & render caches), rename a file on disk (preserving extension and rewriting timeline.svml/canvas.json/assets.json), or create/rename/move folders and assets under <project>/assets/.",
    domain: "asset",
    tier: "core",
    annotations: WRITE_LOCAL_IDEMPOTENT,
    cli: { group: "asset", action: "update", positional: "path" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      path: s.string({ minLength: 1, description: "Project-relative asset path (required for reinterpret or rename)." }),
      name: s.string({ minLength: 1, description: "New filename or stem for the asset (original extension is preserved if omitted)." }),
      preset: s.string({ minLength: 1, description: "Color interpretation preset name." }),
      primaries: s.string({ minLength: 1, description: "Color primaries override (e.g. bt709, bt2020, display-p3)." }),
      transfer: s.string({ minLength: 1, description: "Transfer characteristics override (e.g. bt709, srgb, pq, hlg)." }),
      matrix: s.string({ minLength: 1, description: "Color matrix override (e.g. bt709, bt2020-ncl)." }),
      range: s.enum(["limited", "full"], "Signal range override."),
      alpha: s.enum(["opaque", "straight", "premultiplied"], "Alpha channel interpretation override."),
      rotation: s.integer({ minimum: 0, maximum: 270, description: "Display rotation degrees (0, 90, 180, or 270)." }),
      sar: s.string({ pattern: "^[1-9]\\d*[:/][1-9]\\d*$", description: 'Sample aspect ratio as "num:den" or "num/den" (e.g. "4:3").' }),
      audioStream: s.integer({ minimum: 0, description: "Default container audio stream index." }),
      folderEdit: assetFolderEditSchema,
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const projectOpt = typeof input.project === "string" ? input.project : undefined;
      const assetPath = typeof input.path === "string" && input.path.length > 0 ? input.path : undefined;
      const hasReinterpret = [
        input.preset, input.primaries, input.transfer, input.matrix, input.range,
        input.alpha, input.rotation, input.sar, input.audioStream,
      ].some(v => v !== undefined);
      const hasRename = typeof input.name === "string" && input.name.length > 0;
      const hasFolderEdit = input.folderEdit !== undefined;
      if (!hasReinterpret && !hasRename && !hasFolderEdit) {
        throw new HypitError(
          "invalid-request",
          "empty-update",
          "asset.update requires at least one of reinterpret fields, name, or folderEdit.",
        );
      }
      if ((hasReinterpret || hasRename) && assetPath === undefined) {
        throw new HypitError("invalid-request", "missing-path", "path is required when reinterpreting or renaming an asset.");
      }

      const result: Record<string, unknown> = {};
      const lines: string[] = [];

      if (hasReinterpret && assetPath !== undefined) {
        const res = await assetCommand(host, "reinterpret", assetPath, {
          ...(projectOpt === undefined ? {} : { project: projectOpt }),
          ...(typeof input.preset === "string" ? { preset: input.preset } : {}),
          ...(typeof input.primaries === "string" ? { primaries: input.primaries } : {}),
          ...(typeof input.transfer === "string" ? { transfer: input.transfer } : {}),
          ...(typeof input.matrix === "string" ? { matrix: input.matrix } : {}),
          ...(typeof input.range === "string" ? { range: input.range } : {}),
          ...(typeof input.alpha === "string" ? { alpha: input.alpha } : {}),
          ...(typeof input.rotation === "number" ? { rotation: String(input.rotation) } : {}),
          ...(typeof input.sar === "string" ? { sar: input.sar } : {}),
          ...(typeof input.audioStream === "number" ? { audioStream: String(input.audioStream) } : {}),
        }, ctx.signal);
        result.reinterpret = res.value;
        if (res.text) lines.push(res.text);
      }

      if (hasRename && assetPath !== undefined) {
        const project = await resolveRegisteredProject(host, projectOpt, ctx.signal);
        const renamed = await host.request<{ readonly entry?: { readonly reference: { readonly path: string } } }>(
          `/api/projects/${encodeURIComponent(project.id)}/assets/rename`,
          {
            method: "POST",
            body: { path: assetPath, name: String(input.name).trim() },
            signal: ctx.signal,
          },
        );
        result.rename = renamed;
        const nextPath = renamed.entry?.reference.path ?? String(input.name).trim();
        lines.push(`Renamed ${assetPath} -> ${nextPath}`);
      }

      if (hasFolderEdit) {
        const project = await resolveRegisteredProject(host, projectOpt, ctx.signal);
        const edit = input.folderEdit as Record<string, unknown>;
        let expectedGeneration = typeof edit.expectedGeneration === "number" ? edit.expectedGeneration : undefined;
        if (expectedGeneration === undefined) {
          const catalog = await host.request<{ readonly generation: number }>(
            `/api/projects/${encodeURIComponent(project.id)}/assets?refresh=1`,
            { signal: ctx.signal },
          );
          expectedGeneration = catalog.generation;
        }
        const edited = await host.request(`/api/projects/${encodeURIComponent(project.id)}/assets/asset`, {
          method: "POST",
          body: { ...edit, expectedGeneration },
          signal: ctx.signal,
        });
        result.folderEdit = edited;
        lines.push("Updated project asset folder organization.");
      }

      return { value: result, text: lines.join("\n") };
    },
  }),

  defineAction({
    id: "asset.remove_folder",
    mcpName: "asset_remove_folder",
    title: "Remove Asset Folder",
    description:
      "Permanently delete a directory under <project>/assets/ and all unreferenced files inside it. Refuses deletion if any file inside is strongly referenced by timeline.svml or canvas.json. Confirm with the user before calling.",
    domain: "asset",
    tier: "destructive",
    annotations: DESTRUCTIVE_LOCAL,
    cli: { group: "asset", action: "remove-folder", positional: "folder" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      folder: s.id("Folder path relative to assets/ to delete (e.g. shots/old)."),
      expectedGeneration: s.integer({ minimum: 0, description: "Optional current asset catalog generation for optimistic concurrency." }),
    }, { required: ["folder"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const project = await resolveRegisteredProject(host, typeof input.project === "string" ? input.project : undefined, ctx.signal);
      let expectedGeneration = typeof input.expectedGeneration === "number" ? input.expectedGeneration : undefined;
      if (expectedGeneration === undefined) {
        const catalog = await host.request<{ readonly generation: number }>(
          `/api/projects/${encodeURIComponent(project.id)}/assets?refresh=1`,
          { signal: ctx.signal },
        );
        expectedGeneration = catalog.generation;
      }
      const updated = await host.request(`/api/projects/${encodeURIComponent(project.id)}/assets/asset`, {
        method: "POST",
        body: {
          kind: "folder.remove",
          expectedGeneration,
          folder: String(input.folder),
        },
        signal: ctx.signal,
      });
      return { value: updated, text: `Removed folder assets/${String(input.folder)}.` };
    },
  }),

  defineAction({
    id: "asset.remove",
    mcpName: "asset_remove",
    title: "Remove Project Asset",
    description:
      "Delete an unreferenced asset from <project>/assets/. Refuses removal if strongly referenced by timeline.svml or canvas.json.",
    domain: "asset",
    tier: "destructive",
    annotations: DESTRUCTIVE_LOCAL,
    cli: { group: "asset", action: "remove", positional: "path" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      path: s.id("Project-relative asset path under assets/ to remove."),
    }, { required: ["path"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      return await assetCommand(host, "remove", String(input.path), {
        ...(typeof input.project === "string" ? { project: input.project } : {}),
      }, ctx.signal);
    },
  }),
];
