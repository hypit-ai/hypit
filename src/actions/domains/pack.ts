import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  resolvePackText,
  type AdoptPackItemsResult,
  type InstallPackResult,
  type LinkPackResult,
  type NewProjectFromPackResult,
  type PackAdoptItem,
  type PacksProjection,
  type ProjectedPack,
  type RemovePackResult,
} from "@hypit/application";
import { HypitError } from "@hypit/project";
import { LocalHostError, type LocalHostClient } from "../../cli/client.js";
import { withProjectLease } from "../nle-helpers.js";
import { s } from "../schema.js";
import {
  defineAction,
  DESTRUCTIVE_LOCAL_IDEMPOTENT,
  READ_OPEN,
  WRITE_LOCAL_IDEMPOTENT,
  WRITE_OPEN_IDEMPOTENT,
  type ActionDefinition,
} from "../types.js";

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function extractMissingPackIds(error: unknown): readonly string[] | undefined {
  if (!(error instanceof LocalHostError) || error.code !== "pack-not-installed") return undefined;
  const subject = error.subject;
  if (subject === null || typeof subject !== "object" || Array.isArray(subject)) return undefined;
  const raw = (subject as { readonly missingPackIds?: unknown }).missingPackIds;
  if (Array.isArray(raw)) {
    const ids = raw.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
    return ids.length > 0 ? ids : undefined;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const ids = raw.split(",").map(part => part.trim()).filter(Boolean);
    return ids.length > 0 ? ids : undefined;
  }
  return undefined;
}

async function installMissingPacks(
  host: LocalHostClient,
  packIds: readonly string[],
  claimCode: string | undefined,
  signal: AbortSignal,
): Promise<readonly InstallPackResult[]> {
  const results: InstallPackResult[] = [];
  for (const packId of packIds) {
    const installed = await host.request<InstallPackResult>("/api/packs/install", {
      method: "POST",
      body: {
        packId,
        ...(claimCode === undefined ? {} : { claimCode }),
      },
      signal,
    });
    results.push(installed);
  }
  return results;
}

export const packActions: readonly ActionDefinition[] = [
  defineAction({
    id: "pack.list",
    mcpName: "pack_list",
    title: "List Local and Remote Packs",
    description:
      "List installed local Packs (<HYPIT_DATA_ROOT>/packs/, including pre-seeded `hypit.core`, personal `my.*`, and linked Packs) merged with the remote cdn.hypit.ai/packs/v1 catalog.",
    domain: "pack",
    tier: "core",
    annotations: READ_OPEN,
    cli: { group: "pack", action: "list", positional: "query" },
    inputSchema: s.object({
      query: s.string({ description: "Optional search keyword matching Pack ID, title, or description." }),
      state: s.enum(["all", "ready", "available"], "Filter Packs by installation state (default all)."),
      refresh: s.boolean("Force refresh of the remote packs/v1 catalog from CDN."),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const queryParam = input.refresh === true ? "?refresh=1" : "";
      const projection = await host.request<PacksProjection>(`/api/packs${queryParam}`, { signal: ctx.signal });
      const stateFilter = (input.state as "all" | "ready" | "available" | undefined) ?? "all";
      const needle = typeof input.query === "string" ? input.query.trim().toLowerCase() : "";

      const packs = projection.packs.filter(pack => {
        if (stateFilter !== "all" && pack.state !== stateFilter) return false;
        if (!needle) return true;
        const fields = [pack.id, pack.title, pack.description];
        return fields
          .flatMap(value => (typeof value === "string" ? [value] : value ? Object.values(value) : []))
          .some(text => text.toLowerCase().includes(needle));
      });

      const lines = [
        `Packs (${projection.source}${projection.updatedAt ? ` · updated ${projection.updatedAt}` : ""}): ${packs.length}`,
      ];
      if (packs.length === 0) {
        lines.push("  (none)");
      } else {
        for (const pack of packs) {
          const flags = [
            pack.state,
            ...(pack.linked ? ["linked"] : []),
            ...(pack.pinned ? ["pinned"] : []),
            ...(pack.updateAvailable ? [`update->${pack.remoteVersion}`] : []),
          ].join(",");
          const sizeStr = formatBytes(pack.bytes);
          const title = resolvePackText(pack.title) || pack.id;
          const summary = [
            ...(pack.slots.hasSkill ? ["skill"] : []),
            ...(pack.slots.componentCount > 0 ? [`${pack.slots.componentCount}comp`] : []),
            ...(pack.slots.assetCount > 0 ? [`${pack.slots.assetCount}asset`] : []),
            ...(pack.slots.hasTimeline ? ["timeline"] : []),
            ...(pack.slots.hasScripts ? ["scripts"] : []),
          ].join("/");
          lines.push(
            `  ${pack.id.padEnd(28)} ${pack.version.padEnd(9)} ${flags.padEnd(18)} ${(sizeStr || "-").padEnd(9)} ${summary.padEnd(24)} ${title}`,
          );
        }
      }

      return {
        value: {
          source: projection.source,
          ...(projection.revision === undefined ? {} : { revision: projection.revision }),
          ...(projection.updatedAt === undefined ? {} : { updatedAt: projection.updatedAt }),
          packs,
        },
        text: lines.join("\n"),
      };
    },
  }),

  defineAction({
    id: "pack.inspect",
    mcpName: "pack_inspect",
    title: "Inspect Pack",
    description:
      "Inspect a single Pack's identity metadata, local directory, SKILL.md path, components, and assets.",
    domain: "pack",
    tier: "core",
    annotations: READ_OPEN,
    cli: { group: "pack", action: "inspect", positional: "packId" },
    inputSchema: s.object({
      packId: s.id("Pack ID (e.g. hypit.core, hypit.mrbeast-style, my.vault)."),
      refresh: s.boolean("Force refresh of the remote packs/v1 catalog."),
    }, { required: ["packId"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const packId = String(input.packId).trim();
      const q = input.refresh === true ? "?refresh=1" : "";
      const pack = await host.request<ProjectedPack>(`/api/packs/${encodeURIComponent(packId)}${q}`, { signal: ctx.signal });
      const skillPath = pack.directory !== undefined && existsSync(join(pack.directory, "SKILL.md"))
        ? join(pack.directory, "SKILL.md")
        : undefined;
      const lines = [
        `${pack.id}@${pack.version} (${pack.state}${pack.linked ? ", linked" : ""}) — ${resolvePackText(pack.title)}`,
        ...(pack.description ? [resolvePackText(pack.description)] : []),
        ...(pack.directory ? [`directory: ${pack.directory}`] : []),
        ...(skillPath ? [`skill: ${skillPath}`] : []),
        ...(pack.components && pack.components.length > 0
          ? [`components (${pack.components.length}): ${pack.components.map(c => c.package).join(", ")}`]
          : []),
        ...(pack.assets && pack.assets.length > 0
          ? [`assets (${pack.assets.length}): ${pack.assets.slice(0, 12).map(a => a.relPath).join(", ")}${pack.assets.length > 12 ? ", ..." : ""}`]
          : []),
      ];
      return {
        value: { ...pack, ...(skillPath === undefined ? {} : { skillPath }) },
        text: lines.join("\n"),
      };
    },
  }),

  defineAction({
    id: "pack.install",
    mcpName: "pack_install",
    title: "Install or Update Pack Globally",
    description:
      "Download, verify, and atomically extract a Pack archive into <HYPIT_DATA_ROOT>/packs/<packId>/ (streaming progress via ApplicationHost jobs) without modifying any project. Returns its directory and SKILL.md path.",
    domain: "pack",
    tier: "core",
    annotations: WRITE_OPEN_IDEMPOTENT,
    cli: { group: "pack", action: "install", positional: "packId" },
    inputSchema: s.object({
      packId: s.id("Pack ID from pack_list."),
      update: s.boolean("Download and atomically replace if a newer version is published."),
      force: s.boolean("Force re-download even if the current version is already installed."),
      claimCode: s.string({ minLength: 1, description: "Optional claim/invite code for gated Packs." }),
    }, { required: ["packId"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const packId = String(input.packId).trim();
      const result = await host.request<InstallPackResult>("/api/packs/install", {
        method: "POST",
        body: {
          packId,
          ...(input.update === true ? { update: true } : {}),
          ...(input.force === true ? { force: true } : {}),
          ...(typeof input.claimCode === "string" && input.claimCode.trim().length > 0 ? { claimCode: input.claimCode.trim() } : {}),
        },
        signal: ctx.signal,
      });
      const skillPath = existsSync(join(result.directory, "SKILL.md")) ? join(result.directory, "SKILL.md") : undefined;
      const status = result.downloaded ? (result.updated ? "Updated" : "Installed") : "Ready";
      const lines = [
        `${status} ${result.packId}@${result.version}${result.bytes ? ` (${formatBytes(result.bytes)})` : ""}`,
        `directory: ${result.directory}`,
        ...(skillPath ? [`skill: ${skillPath}`] : []),
      ];
      return {
        value: { ...result, ...(skillPath === undefined ? {} : { skillPath }) },
        text: lines.join("\n"),
      };
    },
  }),

  defineAction({
    id: "pack.remove",
    mcpName: "pack_remove",
    title: "Remove Installed Pack",
    description:
      "Uninstall a Pack from <HYPIT_DATA_ROOT>/packs/<packId>/ (or unlink a linked Pack without deleting its source directory). Projects that already adopted files remain unaffected.",
    domain: "pack",
    tier: "destructive",
    annotations: DESTRUCTIVE_LOCAL_IDEMPOTENT,
    cli: { group: "pack", action: "remove", positional: "packId" },
    inputSchema: s.object({
      packId: s.id("Pack ID to remove."),
    }, { required: ["packId"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const packId = String(input.packId).trim();
      const result = await host.request<RemovePackResult>(`/api/packs/${encodeURIComponent(packId)}`, {
        method: "DELETE",
        signal: ctx.signal,
      });
      const text = !result.removed
        ? `Pack ${packId} is not installed.`
        : result.unlinked
          ? `Unlinked Pack ${packId}.`
          : `Removed Pack ${packId}.`;
      return { value: result, text };
    },
  }),

  defineAction({
    id: "pack.link",
    mcpName: "pack_link",
    title: "Link Local Pack Directory",
    description:
      "Mount a local Pack source directory (containing pack.json) into <HYPIT_DATA_ROOT>/packs/<packId> via symlink/junction for live authoring.",
    domain: "pack",
    tier: "code",
    annotations: WRITE_LOCAL_IDEMPOTENT,
    cli: { group: "pack", action: "link", positional: "path" },
    inputSchema: s.object({
      path: s.string({ minLength: 1, description: "Local Pack directory path containing pack.json." }),
    }, { required: ["path"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const absPath = resolve(String(input.path));
      const result = await host.request<LinkPackResult>("/api/packs/link", {
        method: "POST",
        body: { path: absPath },
        signal: ctx.signal,
      });
      return {
        value: result,
        text: `Linked ${result.packId}@${result.version}\n  ${result.directory} -> ${result.target}`,
      };
    },
  }),

  defineAction({
    id: "pack.unlink",
    mcpName: "pack_unlink",
    title: "Unlink Mounted Pack",
    description:
      "Remove a linked Pack symlink/junction from <HYPIT_DATA_ROOT>/packs/<packId> without touching the source directory.",
    domain: "pack",
    tier: "code",
    annotations: DESTRUCTIVE_LOCAL_IDEMPOTENT,
    cli: { group: "pack", action: "unlink", positional: "packId" },
    inputSchema: s.object({
      packId: s.id("Linked Pack ID to unlink."),
    }, { required: ["packId"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const packId = String(input.packId).trim();
      const result = await host.request<RemovePackResult>(`/api/packs/${encodeURIComponent(packId)}/link`, {
        method: "DELETE",
        signal: ctx.signal,
      });
      return {
        value: result,
        text: result.unlinked ? `Unlinked ${packId}.` : `Pack ${packId} is not linked.`,
      };
    },
  }),

  defineAction({
    id: "pack.adopt",
    mcpName: "pack_adopt",
    title: "Adopt Pack Components and Assets into Project",
    description:
      "Idempotently copy one or more installed Pack components (into <project>/components/packs/<packId>/<slug>, automatically closing declared defaultAsset companions) and/or Pack assets (into <project>/assets/packs/<packId>/<relPath>) with a single environment/asset refresh. Fails with pack-not-installed if any Pack is missing unless install=true.",
    domain: "pack",
    tier: "core",
    annotations: WRITE_OPEN_IDEMPOTENT,
    cli: { group: "pack", action: "adopt", positional: "packId" },
    inputSchema: s.object({
      packId: s.id("Source Pack ID when using component or asset shorthand (e.g. hypit.core, my.vault)."),
      project: s.string({ minLength: 1, description: "Target project directory path (defaults to nearest ancestor project)." }),
      component: s.string({ minLength: 1, description: "Component slug to adopt from packId (e.g. text-fine, challenge-kit)." }),
      asset: s.string({ minLength: 1, description: "Pack-relative asset path under assets/ to adopt from packId (e.g. sfx/whoosh.wav)." }),
      items: s.array(
        s.anyOf([
          s.object({
            kind: s.literal("component"),
            packId: s.id("Source Pack ID."),
            slug: s.id("Component slug."),
          }, { required: ["kind", "packId", "slug"] }),
          s.object({
            kind: s.literal("asset"),
            packId: s.id("Source Pack ID."),
            path: s.string({ minLength: 1, description: "Pack-relative asset path under assets/." }),
          }, { required: ["kind", "packId", "path"] }),
        ]),
        { minItems: 1, description: "Batch of components and/or assets to adopt together." },
      ),
      overwrite: s.boolean("Overwrite existing adopted files/directories in the project (default false, reuses existing copies)."),
      install: s.boolean("Explicitly install missing Pack(s) first via pack.install before adopting."),
      claimCode: s.string({ minLength: 1, description: "Optional claim code when install=true." }),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const packId = typeof input.packId === "string" && input.packId.trim().length > 0 ? input.packId.trim() : undefined;
      const component = typeof input.component === "string" && input.component.trim().length > 0 ? input.component.trim() : undefined;
      const asset = typeof input.asset === "string" && input.asset.trim().length > 0 ? input.asset.trim() : undefined;

      const items: PackAdoptItem[] = [];
      if (Array.isArray(input.items)) {
        for (const entry of input.items) {
          if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
            const rec = entry as Record<string, unknown>;
            if (rec.kind === "component" && typeof rec.packId === "string" && typeof rec.slug === "string") {
              items.push({ kind: "component", packId: rec.packId.trim(), slug: rec.slug.trim() });
            } else if (rec.kind === "asset" && typeof rec.packId === "string" && typeof rec.path === "string") {
              items.push({ kind: "asset", packId: rec.packId.trim(), path: rec.path.trim() });
            }
          }
        }
      }
      if (component !== undefined) {
        if (packId === undefined) {
          throw new HypitError("invalid-request", "invalid-adopt-target", "pack.adopt with component requires packId.");
        }
        items.push({ kind: "component", packId, slug: component });
      }
      if (asset !== undefined) {
        if (packId === undefined) {
          throw new HypitError("invalid-request", "invalid-adopt-target", "pack.adopt with asset requires packId.");
        }
        items.push({ kind: "asset", packId, path: asset });
      }
      if (items.length === 0) {
        throw new HypitError(
          "invalid-request",
          "invalid-adopt-target",
          "pack.adopt requires items or at least one of component or asset (with packId).",
        );
      }

      return await withProjectLease(
        host,
        typeof input.project === "string" ? input.project : undefined,
        ctx.signal,
        async (project) => {
          const body = {
            projectId: project.id,
            items,
            ...(input.overwrite === true ? { overwrite: true } : {}),
          };
          const claimCode = typeof input.claimCode === "string" && input.claimCode.trim().length > 0
            ? input.claimCode.trim()
            : undefined;

          let adopted: AdoptPackItemsResult;
          try {
            adopted = await host.request<AdoptPackItemsResult>("/api/packs/adopt", {
              method: "POST",
              body,
              signal: ctx.signal,
            });
          } catch (error) {
            const missing = input.install === true ? extractMissingPackIds(error) : undefined;
            if (missing === undefined) throw error;
            await installMissingPacks(host, missing, claimCode, ctx.signal);
            adopted = await host.request<AdoptPackItemsResult>("/api/packs/adopt", {
              method: "POST",
              body,
              signal: ctx.signal,
            });
          }

          const lines = [
            ...adopted.components.map(comp =>
              `Adopted component ${comp.package} -> ${comp.adoptedPath}${comp.reused ? " (reused)" : ""}`,
            ),
            ...adopted.assets.map(item =>
              `Adopted asset ${item.packId}/${item.relPath} -> ${item.adoptedPath}`
              + `${item.companionOf ? ` (default companion of ${item.companionOf})` : ""}`
              + `${item.reused ? " (reused)" : ""}`,
            ),
          ];
          return {
            value: adopted,
            text: lines.join("\n"),
          };
        },
      );
    },
  }),

  defineAction({
    id: "pack.new-project",
    mcpName: "pack_new_project",
    title: "Create New Project From Pack",
    description:
      "Create a self-contained Hypit project from an installed Pack (copying timeline.svml, canvas.json, assets/, components/, and referenced external Pack components) and register it in ApplicationHost. Fails with pack-not-installed if target or referenced Packs are missing unless install=true.",
    domain: "pack",
    tier: "core",
    annotations: WRITE_OPEN_IDEMPOTENT,
    cli: { group: "pack", action: "new-project", positional: "packId" },
    inputSchema: s.object({
      packId: s.id("Pack ID to create a new project from."),
      name: s.string({ minLength: 1, description: "Optional display name for the new project." }),
      dir: s.string({ minLength: 1, description: "Optional parent directory for the new project." }),
      root: s.string({ minLength: 1, description: "Optional explicit destination project directory path." }),
      overwrite: s.boolean("Allow overwriting an existing project directory at root."),
      install: s.boolean("Explicitly install missing Pack(s) first via pack.install before creating the project."),
      claimCode: s.string({ minLength: 1, description: "Optional claim code when install=true." }),
    }, { required: ["packId"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const packId = String(input.packId).trim();
      const path = `/api/packs/${encodeURIComponent(packId)}/new-project`;
      const body = {
        ...(typeof input.name === "string" && input.name.trim().length > 0 ? { name: input.name.trim() } : {}),
        ...(typeof input.dir === "string" && input.dir.trim().length > 0 ? { parentDir: resolve(input.dir.trim()) } : {}),
        ...(typeof input.root === "string" && input.root.trim().length > 0 ? { root: resolve(input.root.trim()) } : {}),
        ...(input.overwrite === true ? { overwrite: true } : {}),
      };
      const claimCode = typeof input.claimCode === "string" && input.claimCode.trim().length > 0
        ? input.claimCode.trim()
        : undefined;

      let result: NewProjectFromPackResult & { readonly project: { readonly id: string } };
      for (let attempt = 0; ; attempt += 1) {
        try {
          result = await host.request<NewProjectFromPackResult & { readonly project: { readonly id: string } }>(path, {
            method: "POST",
            body,
            signal: ctx.signal,
          });
          break;
        } catch (error) {
          const missing = input.install === true && attempt < 2 ? extractMissingPackIds(error) : undefined;
          if (missing === undefined) throw error;
          await installMissingPacks(host, missing, claimCode, ctx.signal);
        }
      }

      const lines = [
        `Created project ${result.project.id} (${result.name}) from ${result.packId}@${result.version}`,
        `root: ${result.projectRoot}`,
        ...(result.copiedComponents.length > 0 ? [`components: ${result.copiedComponents.join(", ")}`] : []),
        ...(result.skillPath ? [`skill: ${result.skillPath}`] : []),
      ];
      return { value: result, text: lines.join("\n") };
    },
  }),
];
