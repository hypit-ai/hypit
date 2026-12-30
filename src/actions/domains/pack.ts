import { resolve } from "node:path";
import { resolveLocalizedText } from "@hypit/project";
import {
  type DownloadPackResult,
  type PacksProjection,
} from "@hypit/application";
import { s } from "../schema.js";
import {
  defineAction,
  READ_OPEN,
  WRITE_OPEN_IDEMPOTENT,
  type ActionDefinition,
} from "../types.js";

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

export const packActions: readonly ActionDefinition[] = [
  defineAction({
    id: "pack.search",
    mcpName: "pack_search",
    title: "Search Remote Packs Catalog",
    description:
      "Search the remote cdn.hypit.ai/packs/v1 catalog of shareable Packs (components, assets, timelines, and skills).",
    domain: "pack",
    tier: "core",
    annotations: READ_OPEN,
    cli: { group: "pack", action: "search", positional: "query" },
    inputSchema: s.object({
      query: s.string({ description: "Optional search keyword matching Pack ID, title, or description." }),
      refresh: s.boolean("Force refresh of the remote packs/v1 catalog from CDN."),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const params = new URLSearchParams();
      if (input.refresh === true) params.set("refresh", "1");
      if (typeof input.query === "string" && input.query.trim().length > 0) {
        params.set("q", input.query.trim());
      }
      const suffix = params.size > 0 ? `?${params.toString()}` : "";
      const projection = await host.request<PacksProjection>(`/api/packs${suffix}`, { signal: ctx.signal });

      const lines = [
        `Packs${projection.updatedAt ? ` (updated ${projection.updatedAt})` : ""}: ${projection.packs.length}`,
      ];
      if (projection.packs.length === 0) {
        lines.push("  (none)");
      } else {
        for (const pack of projection.packs) {
          const flags = [
            pack.entitlement,
            ...(pack.incompatible ? ["incompatible"] : []),
          ].join(",");
          const sizeStr = formatBytes(pack.bytes);
          const title = resolveLocalizedText(pack.title, undefined, "en") || pack.id;
          const summary = [
            ...(pack.slots.hasSkill ? ["skill"] : []),
            ...(pack.slots.componentCount > 0 ? [`${pack.slots.componentCount}comp`] : []),
            ...(pack.slots.assetCount > 0 ? [`${pack.slots.assetCount}asset`] : []),
            ...(pack.slots.hasTimeline ? ["timeline"] : []),
            ...(pack.slots.hasScripts ? ["scripts"] : []),
          ].join("/");
          lines.push(
            `  ${pack.id.padEnd(28)} ${flags.padEnd(14)} ${(sizeStr || "-").padEnd(9)} ${summary.padEnd(24)} ${title}`,
          );
        }
      }

      return {
        value: {
          ...(projection.updatedAt === undefined ? {} : { updatedAt: projection.updatedAt }),
          packs: projection.packs,
        },
        text: lines.join("\n"),
      };
    },
  }),

  defineAction({
    id: "pack.download",
    mcpName: "pack_download",
    title: "Download Pack into a Directory",
    description:
      "Download, verify and extract a Pack archive as-is into an empty directory. The result is an ordinary directory shaped like a project (pack.json, optional components/, assets/, timeline.svml, canvas.json, SKILL.md, scripts/); copy what you need into a project with ordinary file operations, or initialize the directory itself as a project.",
    domain: "pack",
    tier: "core",
    annotations: WRITE_OPEN_IDEMPOTENT,
    cli: { group: "pack", action: "download", positional: "packId" },
    inputSchema: s.object({
      packId: s.id("Remote Pack ID from pack_search (e.g. hypit.mrbeast-style)."),
      dir: s.string({ minLength: 1, description: "Destination directory; must not exist yet or must be empty (defaults to ./<packId>)." }),
      claimCode: s.string({ minLength: 1, description: "Optional claim/invite code for gated Packs." }),
    }, { required: ["packId"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const packId = String(input.packId).trim();
      const claimCode = typeof input.claimCode === "string" && input.claimCode.trim().length > 0
        ? input.claimCode.trim()
        : undefined;
      const root = resolve(typeof input.dir === "string" && input.dir.trim().length > 0 ? input.dir.trim() : packId);
      const downloaded = await host.request<DownloadPackResult>(
        `/api/packs/${encodeURIComponent(packId)}/download`,
        {
          method: "POST",
          body: { root, ...(claimCode === undefined ? {} : { claimCode }) },
          signal: ctx.signal,
        },
      );
      return {
        value: downloaded,
        text: `Downloaded Pack ${downloaded.packId} (${formatBytes(downloaded.bytes)}) to ${downloaded.directory}`,
      };
    },
  }),
];
