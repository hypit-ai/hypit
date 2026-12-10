import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { resolveGlobalLibraryText, type GlobalLibraryProjection } from "@hypit/application";
import type { LocalHostClient } from "./client.js";
import { CliUsageError, type CliResult } from "./io.js";
import { projectRoot } from "./nle.js";

export type LibraryOptions = {
  readonly kind?: string;
  readonly refresh?: boolean;
  readonly version?: string;
  readonly asset?: boolean;
  readonly card?: boolean;
  readonly global?: boolean;
  readonly project?: string;
};

type EnsureComponentResponse = {
  readonly package: string;
  readonly version: string;
  readonly directory: string;
  readonly bundled: boolean;
  readonly downloaded: boolean;
  readonly adoptedPath?: string;
  readonly reused?: boolean;
};

type EnsureAssetResponse = {
  readonly id: string;
  readonly filename: string;
  readonly cachePath: string;
  readonly mediaType: string;
  readonly downloaded: boolean;
  readonly adoptedPath?: string;
  readonly reused?: boolean;
};

type PrepareCardResponse =
  | {
    readonly kind: "asset";
    readonly cardId: string;
    readonly assetId: string;
    readonly filename: string;
    readonly mediaType: string;
    readonly downloaded: boolean;
    readonly adoptedPath?: string;
    readonly reused?: boolean;
  }
  | {
    readonly kind: "component" | "process" | "adjust" | "transition";
    readonly cardId: string;
    readonly package: string;
    readonly offering: string;
    readonly version: string;
    readonly bundled: boolean;
    readonly downloaded: boolean;
    readonly adoptedPath?: string;
    readonly reused?: boolean;
    readonly resolvedAssets: Readonly<Record<string, string>>;
    readonly adoptedAssets: readonly EnsureAssetResponse[];
  };

function splitPackageSpec(raw: string): {
  readonly pkg: string;
  readonly version?: string;
  readonly offering?: string;
} {
  let rest = raw.trim();
  let offering: string | undefined;
  const hashIndex = rest.indexOf("#");
  if (hashIndex > 0) {
    offering = rest.slice(hashIndex + 1).trim() || undefined;
    rest = rest.slice(0, hashIndex);
  }
  const atIndex = rest.lastIndexOf("@");
  if (atIndex > 0) {
    const version = rest.slice(atIndex + 1).trim() || undefined;
    return {
      pkg: rest.slice(0, atIndex),
      ...(version === undefined ? {} : { version }),
      ...(offering === undefined ? {} : { offering }),
    };
  }
  return {
    pkg: rest,
    ...(offering === undefined ? {} : { offering }),
  };
}

async function resolveOptionalProjectId(
  host: LocalHostClient,
  options: LibraryOptions,
  signal: AbortSignal,
): Promise<{ readonly id: string; readonly root: string } | undefined> {
  if (options.global === true && options.project !== undefined) {
    throw new CliUsageError("Cannot combine --global with --project.");
  }
  if (options.global === true) return undefined;
  if (options.project !== undefined) {
    const root = await projectRoot(await realpath(resolve(options.project)));
    const registered = await host.registerProject(root, signal);
    return { id: registered.id, root };
  }
  try {
    const root = await projectRoot(process.cwd());
    const registered = await host.registerProject(root, signal);
    return { id: registered.id, root };
  } catch {
    return undefined;
  }
}

export async function libraryCommand(
  host: LocalHostClient,
  action: string,
  subject: string | undefined,
  options: LibraryOptions,
  signal: AbortSignal,
): Promise<CliResult> {
  if (action === "list") {
    const kind = options.kind ?? "all";
    if (!["all", "components", "assets"].includes(kind)) {
      throw new CliUsageError("library list --kind must be all, components, or assets.");
    }
    const query = options.refresh === true ? "?refresh=1" : "";
    const catalog = await host.request<GlobalLibraryProjection>(`/api/library/catalog${query}`, { signal });

    const lines: string[] = [
      `Global Library (${catalog.source}${catalog.updatedAt ? ` · updated ${catalog.updatedAt}` : ""})`,
    ];

    if (kind === "all" || kind === "components") {
      lines.push("");
      lines.push(`Cards (${catalog.cards.length} across ${Object.keys(catalog.packages).length} packages):`);
      if (catalog.cards.length === 0) {
        lines.push("  (none)");
      } else {
        for (const card of catalog.cards) {
          const state = card.resident ? "resident" : "remote";
          const sub = card.subcategories?.length ? `/${card.subcategories.join(",")}` : "";
          const cat = `${card.category}${sub}`;
          if (card.kind === "asset") {
            const spec = `asset:${card.asset}`;
            const title = resolveGlobalLibraryText(card.title) || card.asset;
            lines.push(`  ${card.id.padEnd(26)} ${state.padEnd(9)} ${cat.padEnd(22)} ${spec.padEnd(40)} ${title}`);
          } else {
            const spec = `${card.package}@${card.version}#${card.offering}`;
            const title = resolveGlobalLibraryText(card.title) || card.offering;
            const presetTag = card.overrides !== undefined ? " [preset]" : "";
            lines.push(`  ${card.id.padEnd(26)} ${state.padEnd(9)} ${cat.padEnd(22)} ${spec.padEnd(40)} ${title}${presetTag}`);
          }
        }
      }
    }

    if (kind === "all" || kind === "assets") {
      const assetEntries = Object.entries(catalog.assets);
      lines.push("");
      lines.push(`Assets (${assetEntries.length}):`);
      if (assetEntries.length === 0) {
        lines.push("  (none)");
      } else {
        for (const [assetId, item] of assetEntries) {
          const state = item.resident ? "resident" : "remote";
          lines.push(`  ${assetId.padEnd(30)} ${state.padEnd(9)} ${item.kind.padEnd(10)} ${item.name.padEnd(24)} ${item.mediaType ?? ""}`);
        }
      }
    }

    const value = kind === "all"
      ? catalog
      : {
          source: catalog.source,
          ...(catalog.updatedAt === undefined ? {} : { updatedAt: catalog.updatedAt }),
          ...(kind === "components" ? { packages: catalog.packages, subcategories: catalog.subcategories, cards: catalog.cards } : {}),
          ...(kind === "assets" ? { assets: catalog.assets } : {}),
        };
    return { value, text: lines.join("\n") };
  }

  if (action === "install") {
    if (!subject) {
      throw new CliUsageError("library install requires a <package[@version]>, --asset <asset-id>, or --card <card-id>.");
    }
    if (options.asset === true && options.card === true) {
      throw new CliUsageError("Cannot combine --asset with --card.");
    }
    const targetProject = await resolveOptionalProjectId(host, options, signal);
    if (options.card === true) {
      const result = await host.request<PrepareCardResponse>("/api/library/prepare-card", {
        method: "POST",
        body: {
          cardId: subject.trim(),
          ...(targetProject === undefined ? {} : { projectId: targetProject.id }),
        },
        signal,
      });
      if (result.kind === "asset") {
        const status = result.downloaded ? "Downloaded" : "Cached";
        const lines = [
          `${status} card ${result.cardId} (asset ${result.assetId} · ${result.filename})`,
          ...(result.adoptedPath === undefined ? [] : [`Project: ${result.adoptedPath}${result.reused === true ? " (reused)" : ""}`]),
        ];
        return { value: result, text: lines.join("\n") };
      }
      const status = result.bundled ? "Bundled" : result.downloaded ? "Installed" : "Cached";
      const assetLines = Object.entries(result.resolvedAssets).map(([slot, path]) => `  slot ${slot} -> ${path}`);
      const lines = [
        `${status} card ${result.cardId} (${result.package}@${result.version}#${result.offering})`,
        ...(result.adoptedPath === undefined ? [] : [`Project: ${result.adoptedPath}${result.reused === true ? " (reused)" : ""}`]),
        ...(assetLines.length > 0 ? ["Adopted assets:", ...assetLines] : []),
      ];
      return { value: result, text: lines.join("\n") };
    }
    if (options.asset === true) {
      const result = await host.request<EnsureAssetResponse>("/api/library/ensure", {
        method: "POST",
        body: {
          assetId: subject.trim(),
          ...(targetProject === undefined ? {} : { projectId: targetProject.id }),
        },
        signal,
      });
      const status = result.downloaded ? "Downloaded" : "Cached";
      const lines = [
        `${status} asset ${result.id} (${result.filename})`,
        `Cache: ${result.cachePath}`,
        ...(result.adoptedPath === undefined ? [] : [`Project: ${result.adoptedPath}${result.reused === true ? " (reused)" : ""}`]),
      ];
      return { value: result, text: lines.join("\n") };
    }

    const parsed = splitPackageSpec(subject);
    const version = options.version ?? parsed.version;
    const result = await host.request<EnsureComponentResponse>("/api/library/ensure", {
      method: "POST",
      body: {
        package: parsed.pkg,
        ...(version === undefined ? {} : { version }),
        ...(parsed.offering === undefined ? {} : { offering: parsed.offering }),
        ...(targetProject === undefined ? {} : { projectId: targetProject.id }),
      },
      signal,
    });
    const status = result.bundled ? "Bundled" : result.downloaded ? "Installed" : "Cached";
    const lines = [
      `${status} ${result.package}@${result.version}`,
      result.directory,
      ...(result.adoptedPath === undefined ? [] : [`Project: ${result.adoptedPath}${result.reused === true ? " (reused)" : ""}`]),
    ];
    return { value: result, text: lines.join("\n") };
  }

  throw new CliUsageError(`Unknown library action ${action}.`);
}
