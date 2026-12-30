import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  packAccessLevels,
  packCategories,
  resolvePackText,
  type AdoptPackItemsResult,
  type BuildPackResult,
  type CommunityMe,
  type CommunityMyPackState,
  type CommunityPackVersion,
  type CommunitySubmission,
  type CommunityTag,
  type InstallPackResult,
  type NewProjectFromPackResult,
  type PackAdoptItem,
  type PackContentsFacts,
  type PackContentsProjection,
  type PackDraft,
  type PackProblem,
  type PacksProjection,
  type PackSubmissionResult,
  type PackValidation,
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
  DESTRUCTIVE_OPEN_IDEMPOTENT,
  READ_LOCAL,
  READ_OPEN,
  WRITE_OPEN,
  WRITE_OPEN_IDEMPOTENT,
  type ActionContext,
  type ActionDefinition,
  type ActionResult,
} from "../types.js";

type Input = Readonly<Record<string, unknown>>;

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function texts(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) ? value.flatMap(entry => text(entry) ?? []) : undefined;
}

function invalid(message: string): HypitError {
  return new HypitError("invalid-request", "invalid-pack-request", message);
}

/** `lin.talking-captions@2` names a version. */
function packVersion(input: Input): { readonly packId: string; readonly version?: number } {
  const [packId, written, ...rest] = String(input.packId).trim().split("@");
  const version = typeof input.version === "number" ? input.version : undefined;
  if (written === undefined) return { packId: packId!, ...(version === undefined ? {} : { version }) };
  const named = Number(written);
  if (rest.length > 0 || !Number.isSafeInteger(named) || named < 1) throw invalid(`"${input.packId}" must be a Pack ID, optionally with a version such as lin.talking-captions@2.`);
  if (version !== undefined && version !== named) throw invalid("The Pack ID and the version option name different versions.");
  return { packId: packId!, version: named };
}

function missingPackIds(error: unknown): readonly string[] | undefined {
  if (!(error instanceof LocalHostError) || error.code !== "pack-not-installed") return undefined;
  const raw = (error.subject as { readonly missingPackIds?: unknown } | null | undefined)?.missingPackIds;
  const ids = typeof raw === "string" ? raw.split(",").map(part => part.trim()) : Array.isArray(raw) ? raw.map(String) : [];
  const found = ids.filter(id => id.length > 0);
  return found.length > 0 ? found : undefined;
}

/** Runs a request and, when it needs Packs that are not installed and `install` allows it, installs them first. */
async function withInstalledPacks<Result>(
  host: LocalHostClient,
  install: boolean,
  signal: AbortSignal,
  run: () => Promise<Result>,
): Promise<Result> {
  try {
    return await run();
  } catch (error) {
    const missing = install ? missingPackIds(error) : undefined;
    if (missing === undefined) throw error;
    for (const packId of missing) await host.request<InstallPackResult>("/api/packs/install", { method: "POST", body: { packId }, signal });
    return await run();
  }
}

/** Asks the community through the Host, which adds the login of the account. */
async function askCommunity<Result>(
  host: LocalHostClient,
  path: string,
  options: { readonly method?: string; readonly body?: unknown; readonly signal: AbortSignal },
): Promise<Result> {
  try {
    return await host.request<Result>(`/api/community/${path}`, options);
  } catch (error) {
    if (!(error instanceof LocalHostError) || error.code !== "missing_token") throw error;
    throw new HypitError("unauthorized", error.code, "Sign in to Hypit first. Run `hypit auth login`.");
  }
}

function skillPathIn(directory: string | undefined): string | undefined {
  const path = directory === undefined ? undefined : join(directory, "SKILL.md");
  return path !== undefined && existsSync(path) ? path : undefined;
}

function packFlags(pack: ProjectedPack): readonly string[] {
  return [
    pack.state === "ready" ? "installed" : "available",
    ...(pack.bundled ? ["bundled"] : []),
    ...(pack.incompatible ? ["needs a newer Hypit"] : []),
    ...(pack.removed ? ["taken down"] : pack.versionRemoved ? ["version taken down"] : []),
    // A Pack without a version was installed before the community counted them.
    ...(pack.state === "ready" && !pack.removed && pack.latestVersion !== undefined && pack.latestVersion > (pack.version ?? 0) ? ["update available"] : []),
  ];
}

function packContentWords(pack: ProjectedPack): string {
  const { slots } = pack;
  return [
    ...(slots.hasTimeline ? ["timeline"] : []),
    ...(slots.hasComponents ? ["components"] : []),
    ...(slots.hasAssets ? ["assets"] : []),
    ...(slots.hasSkill ? ["skill"] : []),
  ].join("/");
}

function problemLines(problems: readonly PackProblem[]): readonly string[] {
  return problems.map(({ file, path, message }) => `  ${[file, path].filter(part => part !== "").join(" ") || "Pack"}: ${message}`);
}

const countOf = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

function contentsLines(contents: PackContentsProjection): readonly string[] {
  return [
    `timeline: ${contents.hasTimeline ? "yes" : "no"}`,
    `canvas: ${contents.hasCanvas ? "yes" : "no"}`,
    `components: ${contents.components.length}`,
    ...contents.components.flatMap(component => [
      `  ${component.package}${component.used || !contents.hasTimeline ? "" : "  (not used in the timeline)"}`,
      ...component.offerings.map(({ offering, title }) => `    ${offering}  ${resolvePackText(title)}`),
    ]),
    `assets for cards: ${contents.assets.length}`,
    ...contents.assets.map(asset => `  ${asset.path}  ${asset.kind}  ${formatBytes(asset.bytes)}${asset.used || !contents.hasTimeline ? "" : "  (not used)"}`),
  ];
}

const accessSchema = s.enum(packAccessLevels, "Who may install the Pack, as wished by the author: free (everyone), pro (Pro and Ultra), ultra, or invite (only with a redeem code or an invitation). Only accounts with permission may choose anything but free, and only until the Pack was approved for the first time.");
const submissionDirectorySchema = s.string({ minLength: 1, description: "Submission directory made by pack_build or pack_checkout." });

const unfinishedStatuses: ReadonlySet<string> = new Set(["uploading", "checking"]);
const openStatuses: ReadonlySet<string> = new Set(["uploading", "checking", "in_review"]);

const submissionStatusTexts: Readonly<Record<string, string>> = {
  uploading: "The upload is not complete.",
  checking: "The server is checking it.",
  invalid: "The check found problems. Fix them and submit again.",
  failed: "The check could not be carried out. Submit again.",
  withdrawn: "It was withdrawn.",
  in_review: "It passed the check and waits for the review of an administrator.",
  returned: "An administrator returned it. Change the Pack and submit again.",
  approved: "It is published.",
  removed: "An administrator took this version down.",
};

function submissionLines(submission: CommunitySubmission): readonly string[] {
  return [
    `submission ${submission.id}: ${submission.status}${submission.version === null ? "" : `, version ${submission.version}`}, ${submission.createdAt}`,
    `  ${submissionStatusTexts[submission.status] ?? ""}`,
    ...(submission.reason === null || submission.reason === "" ? [] : [`  reason: ${submission.reason}`]),
    ...problemLines(submission.problems),
  ];
}

async function mySubmissions(host: LocalHostClient, signal: AbortSignal, packId?: string): Promise<readonly CommunitySubmission[]> {
  const path = packId === undefined ? "me/submissions" : `me/submissions?${new URLSearchParams({ packId })}`;
  const { submissions } = await askCommunity<{ readonly submissions: readonly CommunitySubmission[] }>(host, path, { signal });
  return [...submissions].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

const pollMs = 3_000;
const maxWaitMs = 45 * 60_000;
const maxFailedPolls = 20;

/** Waits for the result of the check, which takes from seconds to some minutes. */
async function waitForCheck(ctx: ActionContext, host: LocalHostClient, submitted: CommunitySubmission): Promise<CommunitySubmission> {
  const deadline = Date.now() + maxWaitMs;
  let submission = submitted;
  let failures = 0;
  while (unfinishedStatuses.has(submission.status) && Date.now() < deadline) {
    await delay(pollMs, undefined, { signal: ctx.signal });
    try {
      submission = await askCommunity<CommunitySubmission>(host, `submissions/${encodeURIComponent(submission.id)}`, { signal: ctx.signal });
      failures = 0;
    } catch (error) {
      ctx.signal.throwIfAborted();
      // The check goes on without this connection, so a few failed requests do not matter.
      failures += 1;
      if (failures >= maxFailedPolls) throw error;
    }
  }
  return submission;
}

async function changePublication(ctx: ActionContext, input: Input, action: "publish" | "unpublish"): Promise<ActionResult> {
  const host = await ctx.connectHost();
  const packId = String(input.packId).trim();
  const state = await askCommunity<CommunityMyPackState>(host, `packs/${encodeURIComponent(packId)}/${action}`, { method: "POST", signal: ctx.signal });
  return {
    value: { packId, ...state },
    text: action === "publish" ? `${packId} is published again.` : `${packId} is taken down. Installed copies stay usable.`,
  };
}

export const packActions: readonly ActionDefinition[] = [
  defineAction({
    id: "pack.list",
    mcpName: "pack_list",
    title: "List Installed Packs and Packs of the Community",
    description:
      "List the installed Packs, including the bundled ones, followed by Packs of the Hypit community. When an account is signed in, the hidden Packs it may install are included. Filters apply to the community; query and state also apply to installed Packs.",
    domain: "pack",
    tier: "core",
    annotations: READ_OPEN,
    cli: { group: "pack", action: "list", positional: "query" },
    inputSchema: s.object({
      query: s.string({ description: "Search text for titles. Installed Packs are also found by ID and description." }),
      state: s.enum(["all", "ready", "available"], "ready lists installed Packs only and works offline. available leaves them out (default all)."),
      author: s.string({ minLength: 1, description: "Username of the author." }),
      category: s.enum(packCategories, "Category of the community."),
      tag: s.string({ minLength: 1, description: "Tag ID from pack_tags." }),
      access: s.enum(packAccessLevels, "Who may install the Pack."),
      sort: s.enum(["popular", "installs", "newest"], "popular counts installations of the last 7 days (default), installs all of them."),
      limit: s.integer({ minimum: 1, maximum: 60, description: "Packs of the community per page (default 24)." }),
      cursor: s.string({ minLength: 1, description: "nextCursor of the page before." }),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const state = text(input.state) ?? "all";
      const needle = text(input.query)?.toLowerCase() ?? "";
      const parameters = new URLSearchParams(state === "ready" ? {} : { community: "1" });
      if (state !== "ready") {
        for (const [name, value] of Object.entries({
          q: input.query, author: input.author, category: input.category, tag: input.tag, access: input.access, sort: input.sort, limit: input.limit, cursor: input.cursor,
        })) if (value !== undefined && value !== "") parameters.set(name, String(value));
      }
      const { packs: all, community } = await host.request<PacksProjection>(`/api/packs?${parameters}`, { signal: ctx.signal });
      const packs = all.filter(pack => {
        if (state !== "all" && pack.state !== state) return false;
        if (needle === "" || pack.state === "available") return true;
        return [pack.id, pack.title, pack.description]
          .flatMap(value => (typeof value === "string" ? [value] : value ? Object.values(value) : []))
          .some(value => value.toLowerCase().includes(needle));
      });
      const lines = packs.map(pack => [
        pack.id.padEnd(32),
        packFlags(pack).join(", ").padEnd(18),
        (pack.access ?? "").padEnd(6),
        packContentWords(pack).padEnd(26),
        resolvePackText(pack.title) || pack.id,
      ].join("  ").trimEnd());
      return {
        value: { packs, ...(community === undefined ? {} : { community }) },
        text: [
          ...(lines.length === 0 ? ["No Packs found."] : lines),
          ...(community?.error === undefined ? [] : [`The community could not be read: ${community.error}`]),
          ...(community?.nextCursor == null ? [] : [`More Packs: repeat with --cursor ${community.nextCursor}`]),
        ].join("\n"),
      };
    },
  }),

  defineAction({
    id: "pack.inspect",
    mcpName: "pack_inspect",
    title: "Inspect Pack",
    description:
      "Show one installed or community Pack: what it is, who made it, its versions, and for an installed one its directory, SKILL.md path, components and assets.",
    domain: "pack",
    tier: "core",
    annotations: READ_OPEN,
    cli: { group: "pack", action: "inspect", positional: "packId" },
    inputSchema: s.object({
      packId: s.id("Pack ID (e.g. hypit.text, lin.talking-captions)."),
    }, { required: ["packId"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const packId = String(input.packId).trim();
      const pack = await host.request<ProjectedPack>(`/api/packs/${encodeURIComponent(packId)}`, { signal: ctx.signal });
      const skillPath = skillPathIn(pack.directory);
      const lines = [
        `${pack.id} (${packFlags(pack).join(", ")}): ${resolvePackText(pack.title)}`,
        ...(pack.description ? [resolvePackText(pack.description)] : []),
        ...(pack.author ? [`author: ${pack.author.name}${pack.author.handle ? ` (${pack.author.handle})` : ""}`] : []),
        ...(pack.access ? [`access: ${pack.access}`] : []),
        ...(pack.category ? [`category: ${pack.category}`] : []),
        ...(pack.tags && pack.tags.length > 0 ? [`tags: ${pack.tags.join(", ")}`] : []),
        ...(pack.version === undefined ? [] : [`installed version: ${pack.version}`]),
        ...(pack.latestVersion === undefined ? [] : [`current version: ${pack.latestVersion}`]),
        ...(pack.minEngineVersion ? [`needs Hypit: ${pack.minEngineVersion}`] : []),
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
    id: "pack.tags",
    mcpName: "pack_tags",
    title: "Find Community Tags",
    description:
      "Find the tags that a Pack can have in community.json. The query matches the name of a tag in any language or its ID. Only existing tags are accepted.",
    domain: "pack",
    tier: "core",
    annotations: READ_OPEN,
    cli: { group: "pack", action: "tags", positional: "query" },
    inputSchema: s.object({
      query: s.string({ description: "Search text in any language." }),
      category: s.enum(packCategories, "Only tags that Packs of this category use."),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const parameters = new URLSearchParams();
      if (text(input.query) !== undefined) parameters.set("q", text(input.query)!);
      if (text(input.category) !== undefined) parameters.set("category", text(input.category)!);
      const { tags } = await askCommunity<{ readonly tags: readonly CommunityTag[] }>(host, `tags?${parameters}`, { signal: ctx.signal });
      return {
        value: { tags },
        text: tags.length === 0
          ? "No tags found."
          : tags.map(tag => `${tag.id.padEnd(24)}  ${Object.entries(tag.names).map(([locale, name]) => `${locale}: ${name}`).join(", ")}  (${countOf(tag.count, "Pack")})`).join("\n"),
      };
    },
  }),

  defineAction({
    id: "pack.install",
    mcpName: "pack_install",
    title: "Install or Update Pack",
    description:
      "Download a Pack from the community into <HYPIT_DATA_ROOT>/packs/<packId>/ without changing any project, and return its directory and SKILL.md path. An installed Pack stays as it is unless a version is named or force is set, which installs the current version. Read SKILL.md before following it, and tell the user which commands it wants to run.",
    domain: "pack",
    tier: "core",
    annotations: WRITE_OPEN_IDEMPOTENT,
    cli: { group: "pack", action: "install", positional: "packId" },
    inputSchema: s.object({
      packId: s.id("Pack ID from pack_list, optionally with a version such as lin.talking-captions@1."),
      version: s.integer({ minimum: 1, description: "Version to install (default: the current one)." }),
      force: s.boolean("Download again and replace the installed Pack, for example to update it."),
    }, { required: ["packId"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const result = await host.request<InstallPackResult>("/api/packs/install", {
        method: "POST",
        body: { ...packVersion(input), ...(input.force === true ? { force: true } : {}) },
        signal: ctx.signal,
      });
      const skillPath = skillPathIn(result.directory);
      const lines = [
        `${result.downloaded ? "Installed" : "Already installed:"} ${result.packId}${result.version === undefined ? "" : ` version ${result.version}`}${result.bytes ? ` (${formatBytes(result.bytes)})` : ""}`,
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
    id: "pack.redeem",
    mcpName: "pack_redeem",
    title: "Redeem Pack Code",
    description:
      "Use a redeem code (HYPIT-XXXX-XXXX-XXXX-XXXX) that gives the signed-in account the right to install one Pack, and return the ID of that Pack. Install it afterwards with pack_install.",
    domain: "pack",
    tier: "core",
    annotations: WRITE_OPEN_IDEMPOTENT,
    cli: { group: "pack", action: "redeem", positional: "code" },
    inputSchema: s.object({
      code: s.string({ minLength: 1, description: "Code that the user got for a Pack." }),
    }, { required: ["code"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const { packId } = await askCommunity<{ readonly packId: string }>(host, "redeem", {
        method: "POST", body: { code: String(input.code).trim() }, signal: ctx.signal,
      });
      return { value: { packId }, text: `You may now install ${packId}. Run hypit pack install ${packId}` };
    },
  }),

  defineAction({
    id: "pack.remove",
    mcpName: "pack_remove",
    title: "Remove Installed Pack",
    description:
      "Remove an installed Pack from <HYPIT_DATA_ROOT>/packs/<packId>/. Projects that already use its files keep them.",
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
      return { value: result, text: result.removed ? `Removed Pack ${packId}.` : `Pack ${packId} is not installed.` };
    },
  }),

  defineAction({
    id: "pack.adopt",
    mcpName: "pack_adopt",
    title: "Adopt Pack Components and Assets into Project",
    description:
      "Copy components of an installed Pack (into <project>/components/packs/<packId>/<slug>, with the assets and components they need, limited to one Offering when it is named) and assets (into <project>/assets/packs/<packId>/<relPath>). When the project has a different copy of a component, nothing changes and the call fails with pack-component-exists until existing says whether to keep or replace it; replacing changes the clips that use it, so ask the user. Nothing changes either when the timeline would no longer open, and the call fails with pack-component-incompatible. Fails with pack-not-installed if a Pack is missing unless install=true.",
    domain: "pack",
    tier: "core",
    annotations: WRITE_OPEN_IDEMPOTENT,
    cli: { group: "pack", action: "adopt", positional: "packId" },
    inputSchema: s.object({
      packId: s.id("Source Pack ID when using component or asset shorthand (e.g. hypit.text, hypit.motion)."),
      project: s.string({ minLength: 1, description: "Target project directory path (defaults to nearest ancestor project)." }),
      component: s.string({ minLength: 1, description: "Component slug to adopt from packId (e.g. text-fine, challenge-kit)." }),
      offering: s.string({ minLength: 1, description: "Optional Offering ID within component to scope companion asset and dependency adoption." }),
      asset: s.string({ minLength: 1, description: "Pack-relative asset path under assets/ to adopt from packId (e.g. sfx/whoosh.wav)." }),
      items: s.array(
        s.anyOf([
          s.object({
            kind: s.literal("component"),
            packId: s.id("Source Pack ID."),
            slug: s.id("Component slug."),
            offering: s.string({ minLength: 1, description: "Optional Offering ID within the component." }),
          }, { required: ["kind", "packId", "slug"] }),
          s.object({
            kind: s.literal("asset"),
            packId: s.id("Source Pack ID."),
            path: s.string({ minLength: 1, description: "Pack-relative asset path under assets/." }),
          }, { required: ["kind", "packId", "path"] }),
        ]),
        { minItems: 1, description: "Batch of components and/or assets to adopt together." },
      ),
      existing: s.enum(["keep", "replace"], "What to do with a component that the project has in another version: keep the project's copy, or replace it together with its assets."),
      install: s.boolean("Install missing Packs first."),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const packId = text(input.packId);
      const component = text(input.component);
      const offering = text(input.offering);
      const asset = text(input.asset);
      const items: PackAdoptItem[] = (Array.isArray(input.items) ? input.items as readonly Input[] : []).flatMap((entry): readonly PackAdoptItem[] => {
        const source = text(entry.packId);
        const slug = text(entry.slug);
        const path = text(entry.path);
        const scoped = text(entry.offering);
        if (source === undefined) return [];
        if (entry.kind === "component" && slug !== undefined) return [{ kind: "component", packId: source, slug, ...(scoped === undefined ? {} : { offering: scoped }) }];
        return entry.kind === "asset" && path !== undefined ? [{ kind: "asset", packId: source, path }] : [];
      });
      if ((component !== undefined || asset !== undefined) && packId === undefined) {
        throw new HypitError("invalid-request", "invalid-adopt-target", "pack.adopt with component or asset requires packId.");
      }
      if (component !== undefined) items.push({ kind: "component", packId: packId!, slug: component, ...(offering === undefined ? {} : { offering }) });
      if (asset !== undefined) items.push({ kind: "asset", packId: packId!, path: asset });
      if (items.length === 0) {
        throw new HypitError("invalid-request", "invalid-adopt-target", "pack.adopt requires items or at least one of component or asset (with packId).");
      }

      return await withProjectLease(host, text(input.project), ctx.signal, async (project) => {
        const body = { projectId: project.id, items, ...(input.existing === undefined ? {} : { existing: input.existing }) };
        const adopted = await withInstalledPacks(host, input.install === true, ctx.signal, () =>
          host.request<AdoptPackItemsResult>("/api/packs/adopt", { method: "POST", body, signal: ctx.signal }))
          .catch((error: unknown) => {
            if (!(error instanceof LocalHostError) || error.code !== "pack-component-exists") throw error;
            throw new HypitError("conflict", error.code, `${error.message} Repeat with existing set to keep or replace.`);
          });
        return {
          value: adopted,
          text: [
            ...adopted.components.map(comp => `Adopted component ${comp.package} -> ${comp.adoptedPath}${comp.reused ? " (kept the existing copy)" : ""}`),
            ...adopted.assets.map(item => `Adopted asset ${item.packId}/${item.relPath} -> ${item.adoptedPath}`
              + `${item.companionOf ? ` (companion of ${item.companionOf})` : ""}`
              + `${item.reused ? " (kept the existing copy)" : ""}`),
          ].join("\n"),
        };
      });
    },
  }),

  defineAction({
    id: "pack.new-project",
    mcpName: "pack_new_project",
    title: "Create New Project From Pack",
    description:
      "Create a self-contained Hypit project from an installed Pack (its timeline.svml, canvas.json, assets/ and components/, and the bundled components it uses) and register it in ApplicationHost. Fails with pack-not-installed if the Pack is missing unless install=true.",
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
      install: s.boolean("Install the Pack first if it is missing."),
    }, { required: ["packId"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const packId = String(input.packId).trim();
      const name = text(input.name);
      const dir = text(input.dir);
      const root = text(input.root);
      const body = {
        ...(name === undefined ? {} : { name }),
        ...(dir === undefined ? {} : { parentDir: resolve(dir) }),
        ...(root === undefined ? {} : { root: resolve(root) }),
        ...(input.overwrite === true ? { overwrite: true } : {}),
      };
      const result = await withInstalledPacks(host, input.install === true, ctx.signal, () =>
        host.request<NewProjectFromPackResult & { readonly project: { readonly id: string } }>(
          `/api/packs/${encodeURIComponent(packId)}/new-project`, { method: "POST", body, signal: ctx.signal }));
      const lines = [
        `Created project ${result.project.id} (${result.name}) from ${result.packId}`,
        `root: ${result.projectRoot}`,
        ...(result.copiedComponents.length > 0 ? [`components: ${result.copiedComponents.join(", ")}`] : []),
        ...(result.skillPath ? [`skill: ${result.skillPath}`] : []),
      ];
      return { value: result, text: lines.join("\n") };
    },
  }),

  defineAction({
    id: "pack.contents",
    mcpName: "pack_contents",
    title: "Show What a Project Can Put Into a Pack",
    description:
      "List the components of a project with their Offerings and the images, videos and sounds that a card can show, and whether the timeline uses them. Use it to choose what pack_build includes and which cards display.json gets.",
    domain: "pack",
    tier: "core",
    annotations: READ_LOCAL,
    cli: { group: "pack", action: "contents", positional: "project" },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      return await withProjectLease(host, text(input.project), ctx.signal, async (project) => {
        const contents = await host.request<PackContentsProjection>(`/api/projects/${encodeURIComponent(project.id)}/pack-contents`, { signal: ctx.signal });
        return { value: contents, text: contentsLines(contents).join("\n") };
      });
    },
  }),

  defineAction({
    id: "pack.build",
    mcpName: "pack_build",
    title: "Build Submission Directory of a Pack",
    description:
      "Copy a project into the directory of a Pack: its timeline and canvas with every component and asset they use, renamed so that the Pack depends on no other Pack. For an existing directory of the same Pack only timeline.svml, canvas.json, assets.json, components/, assets/, scripts/ and minEngineVersion are generated again; the three JSON files, media/, SKILL.md, agents/ and references/ stay. Afterwards fill in pack.json, display.json and community.json, add the files to media/ and run pack_validate. Needs a username, see pack_profile.",
    domain: "pack",
    tier: "core",
    annotations: WRITE_OPEN_IDEMPOTENT,
    cli: { group: "pack", action: "build", positional: ["project", "directory"] },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      directory: s.string({ minLength: 1, description: "Directory of the Pack (default: <id>-pack beside the project, with a number added when something else is there)." }),
      id: s.id("Short ID, the second half of the Pack ID, such as talking-captions. The first half is the username."),
      only: s.array(s.string({ minLength: 1 }), { minItems: 1, description: "Pack only these components (local/caption, @hypit.whiteboard/whiteboard) and assets (assets/voice.wav), without timeline, canvas and scripts." }),
      include: s.array(s.string({ minLength: 1 }), { minItems: 1, description: "Components and assets to add to those that are in use." }),
    }, { required: ["id"] }),
    async execute(ctx, input) {
      const only = texts(input.only);
      const include = texts(input.include);
      const directory = text(input.directory);
      const host = await ctx.connectHost();
      return await withProjectLease(host, text(input.project), ctx.signal, async (project) => {
        const built = await host.request<BuildPackResult>("/api/packs/build", {
          method: "POST",
          body: {
            projectId: project.id,
            id: String(input.id).trim(),
            ...(directory === undefined ? {} : { directory: resolve(directory) }),
            ...(only === undefined ? {} : { only }),
            ...(include === undefined ? {} : { include }),
          },
          signal: ctx.signal,
        });
        return {
          value: built,
          text: [
            `${built.created ? "Created" : "Updated"} ${built.packId}`,
            `directory: ${built.directory}`,
            ...contentsLines(built.contents),
            ...(built.restricted.length === 0 ? [] : [
              `Not everyone may install this content where it comes from. Once the Pack is published, everyone who installs it has it: ${built.restricted.map(item => `${item.name} (${item.packId})`).join(", ")}`,
            ]),
            ...built.warnings,
            `Next: fill in pack.json, display.json and community.json, then run hypit pack validate ${JSON.stringify(built.directory)}`,
          ].join("\n"),
        };
      });
    },
  }),

  defineAction({
    id: "pack.validate",
    mcpName: "pack_validate",
    title: "Check Submission Directory of a Pack",
    description:
      "Check a submission directory with the rules of the server and list every problem with its file and field. Also shows what the server will read from the files, such as the length of the timeline and the category of each card. Repeat it until no problems are left.",
    domain: "pack",
    tier: "core",
    annotations: READ_OPEN,
    cli: { group: "pack", action: "validate", positional: "directory" },
    inputSchema: s.object({
      directory: submissionDirectorySchema,
      access: accessSchema,
    }, { required: ["directory"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const { problems, contents, warnings } = await host.request<PackValidation>("/api/packs/validate", {
        method: "POST",
        body: { directory: resolve(String(input.directory)), ...(input.access === undefined ? {} : { access: input.access }) },
        signal: ctx.signal,
      });
      const facts = contents as (PackContentsFacts & { readonly notices?: readonly unknown[] }) | null;
      const project = facts?.project;
      // Hundreds of numbers that say nothing in a text.
      const cards = Object.fromEntries(Object.entries(facts?.cards ?? {}).map(([id, { waveform: _waveform, ...card }]) => [id, card]));
      return {
        value: { problems, contents: facts === null ? null : { ...facts, cards }, warnings },
        text: [
          problems.length === 0 ? "No problems found." : `${countOf(problems.length, "problem")} found:`,
          ...problemLines(problems),
          ...warnings,
          ...(facts === null ? [] : [
            ...(project == null || project.width === null ? [] : [`timeline: ${project.width}x${project.height}, ${project.durationSeconds} s, ${countOf(project.trackCount ?? 0, "track")}`]),
            ...(project?.canvasNodeCount == null ? [] : [`canvas: ${countOf(project.canvasNodeCount, "node")}`]),
            `cards: ${Object.keys(facts.cards).length}`,
            ...(facts.notices === undefined || facts.notices.length === 0 ? [] : [`lines that an administrator will look at closely: ${facts.notices.length}`]),
          ]),
        ].join("\n"),
        ...(problems.length === 0 ? {} : { cliExitCode: 1 }),
      };
    },
  }),

  defineAction({
    id: "pack.submit",
    mcpName: "pack_submit",
    title: "Submit Pack to the Community",
    description:
      "Check a submission directory, upload it and hand it in for review by an administrator, who publishes it. Submit only when the user has explicitly asked for it. Waits for the check on the server, which can take some minutes, and lists every problem; with wait=false it returns after the upload, and pack_status shows the result later.",
    domain: "pack",
    tier: "core",
    annotations: WRITE_OPEN,
    cli: { group: "pack", action: "submit", positional: "directory" },
    inputSchema: s.object({
      directory: submissionDirectorySchema,
      access: accessSchema,
      wait: s.boolean("Wait for the result of the check on the server (default true)."),
    }, { required: ["directory"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const result = await host.request<PackSubmissionResult>("/api/packs/submit", {
        method: "POST",
        body: { directory: resolve(String(input.directory)), ...(input.access === undefined ? {} : { access: input.access }) },
        signal: ctx.signal,
      });
      if (result.submission === null) {
        return {
          value: result,
          text: [`Nothing was uploaded, because the check on this computer found ${countOf(result.problems.length, "problem")}:`, ...problemLines(result.problems)].join("\n"),
          failed: true,
        };
      }
      const submission = input.wait === false ? result.submission : await waitForCheck(ctx, host, result.submission);
      return {
        value: { submission, problems: submission.problems },
        text: [
          `${submission.packId}: ${submission.status}`,
          submissionStatusTexts[submission.status] ?? "",
          ...problemLines(submission.problems),
          ...(unfinishedStatuses.has(submission.status) ? [`See the result with hypit pack status ${submission.packId}`] : []),
        ].filter(line => line !== "").join("\n"),
        ...(["invalid", "failed", "withdrawn"].includes(submission.status) ? { failed: true } : {}),
      };
    },
  }),

  defineAction({
    id: "pack.status",
    mcpName: "pack_status",
    title: "Show Submissions of a Pack",
    description:
      "Show the submissions of the signed-in account, newest first: status, problems found by the check, and why an administrator returned one. For one Pack also whether it is published and which versions it has.",
    domain: "pack",
    tier: "core",
    annotations: READ_OPEN,
    cli: { group: "pack", action: "status", positional: "packId" },
    inputSchema: s.object({
      packId: s.id("Pack ID. Without it, the last submission of every Pack is shown."),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const packId = text(input.packId);
      const submissions = await mySubmissions(host, ctx.signal, packId);
      if (packId === undefined) {
        const latest = [...new Map([...submissions].reverse().map(entry => [entry.packId, entry])).values()];
        return {
          value: { submissions: latest },
          text: latest.length === 0 ? "You have not submitted a Pack." : latest.flatMap(entry => [entry.packId, ...submissionLines(entry).map(line => `  ${line}`)]).join("\n"),
        };
      }
      const found = await askCommunity<CommunityMyPackState & { readonly versions: readonly CommunityPackVersion[] }>(
        host, `me/packs/${encodeURIComponent(packId)}`, { signal: ctx.signal },
      ).catch((error: unknown) => {
        // A Pack that was never approved is found only among the submissions.
        if (error instanceof LocalHostError && error.status === 404) return undefined;
        throw error;
      });
      // The answer also covers Packs of others that this account may install.
      const pack = found?.owned === true ? found : undefined;
      if (pack === undefined && submissions.length === 0) throw new HypitError("not-found", "pack-not-found", `You have not submitted a Pack ${packId}.`);
      const state = pack === undefined ? undefined : {
        status: pack.status, visibility: pack.visibility, liveVersion: pack.liveVersion, reason: pack.reason,
        versions: pack.versions.map(({ version, approvedAt, live }) => ({ version, approvedAt, live })),
      };
      return {
        value: { packId, ...(state === undefined ? {} : { pack: state }), submissions },
        text: [
          packId,
          ...(state === undefined ? ["not published yet"] : [
            `${state.status === "active" ? "published" : state.status === "unpublished" ? "taken down by you" : "taken down by an administrator"}${state.liveVersion === null ? "" : `, current version ${state.liveVersion}`}`,
            ...(state.reason ? [`reason: ${state.reason}`] : []),
          ]),
          ...submissions.slice(0, 5).flatMap(submissionLines),
        ].join("\n"),
      };
    },
  }),

  defineAction({
    id: "pack.withdraw",
    mcpName: "pack_withdraw",
    title: "Withdraw Submission",
    description:
      "Take back the submission of a Pack that is being checked or waits for review, so that a changed one can be submitted. Published versions stay available.",
    domain: "pack",
    tier: "core",
    annotations: WRITE_OPEN_IDEMPOTENT,
    cli: { group: "pack", action: "withdraw", positional: "packId" },
    inputSchema: s.object({
      packId: s.id("Pack ID."),
    }, { required: ["packId"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const packId = String(input.packId).trim();
      const open = (await mySubmissions(host, ctx.signal, packId)).find(entry => openStatuses.has(entry.status));
      if (open === undefined) return { value: { packId, submission: null }, text: `No submission of ${packId} is being checked or reviewed.` };
      const submission = await askCommunity<CommunitySubmission>(host, `submissions/${encodeURIComponent(open.id)}/withdraw`, { method: "POST", signal: ctx.signal });
      return { value: { packId, submission }, text: `Withdrew the submission of ${packId}.` };
    },
  }),

  defineAction({
    id: "pack.unpublish",
    mcpName: "pack_unpublish",
    title: "Take Down Own Pack",
    description:
      "Take a published Pack of the signed-in account down, so that nobody else can find or install it. Copies that are installed and projects that use it stay as they are. pack_publish brings it back without another review.",
    domain: "pack",
    tier: "destructive",
    annotations: DESTRUCTIVE_OPEN_IDEMPOTENT,
    cli: { group: "pack", action: "unpublish", positional: "packId" },
    inputSchema: s.object({ packId: s.id("Pack ID.") }, { required: ["packId"] }),
    execute: (ctx, input) => changePublication(ctx, input, "unpublish"),
  }),

  defineAction({
    id: "pack.publish",
    mcpName: "pack_publish",
    title: "Publish Own Pack Again",
    description:
      "Make a Pack available again that the signed-in account took down with pack_unpublish. A new Pack is published by the review after pack_submit. Use it only when the user has asked for it.",
    domain: "pack",
    tier: "core",
    annotations: WRITE_OPEN_IDEMPOTENT,
    cli: { group: "pack", action: "publish", positional: "packId" },
    inputSchema: s.object({ packId: s.id("Pack ID.") }, { required: ["packId"] }),
    execute: (ctx, input) => changePublication(ctx, input, "publish"),
  }),

  defineAction({
    id: "pack.checkout",
    mcpName: "pack_checkout",
    title: "Download Own Pack as Submission Directory",
    description:
      "Download the current version of a published Pack of the signed-in account, with its videos, as a submission directory that can be changed and submitted again. Use it when the original directory is not on this computer.",
    domain: "pack",
    tier: "core",
    annotations: WRITE_OPEN,
    cli: { group: "pack", action: "checkout", positional: ["packId", "directory"] },
    inputSchema: s.object({
      packId: s.id("Pack ID."),
      directory: s.string({ minLength: 1, description: "New or empty directory (default: <id>-pack in the folder for projects, with a number added when it exists)." }),
    }, { required: ["packId"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const directory = text(input.directory);
      const draft = await host.request<PackDraft>("/api/packs/checkout", {
        method: "POST",
        body: { packId: String(input.packId).trim(), ...(directory === undefined ? {} : { directory: resolve(directory) }) },
        signal: ctx.signal,
      });
      return { value: draft, text: [`Downloaded ${draft.packId}`, `directory: ${draft.directory}`, ...contentsLines(draft.contents)].join("\n") };
    },
  }),

  defineAction({
    id: "pack.profile",
    mcpName: "pack_profile",
    title: "Show or Set Community Username",
    description:
      "Show the community profile of the signed-in account, or choose its username with handle. The username is the first half of every Pack ID of the account and cannot be changed after the first submission, so let the user choose it.",
    domain: "pack",
    tier: "core",
    annotations: WRITE_OPEN_IDEMPOTENT,
    cli: { group: "pack", action: "profile" },
    inputSchema: s.object({
      handle: s.string({ minLength: 2, description: "Username of 2 to 32 lower case letters, digits and hyphens." }),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const handle = text(input.handle);
      const me = await askCommunity<CommunityMe>(host, "me", {
        signal: ctx.signal, ...(handle === undefined ? {} : { method: "PUT", body: { handle } }),
      });
      return {
        value: me,
        text: [
          me.handle === null ? `${me.name} has no username yet. Choose one with hypit pack profile --handle <username>` : `${me.name} (${me.handle})`,
          ...(me.bio ? [me.bio] : []),
          ...(me.canPublishRestricted ? ["may publish Packs that not everyone can install"] : []),
          ...(me.blocked ? ["may not submit Packs at the moment"] : []),
        ].join("\n"),
      };
    },
  }),
];
