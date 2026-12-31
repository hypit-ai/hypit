import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  communityErrorCategory,
  maxPackTags,
  maxPackVideos,
  packAccessLevels,
  packCategories,
  type CommunityMe,
  type CommunityMyPackState,
  type CommunityPackItem,
  type CommunityPackVersion,
  type CommunitySubmission,
  type CommunityTag,
  type DownloadPackResult,
  type PackProblem,
  type PackSubmissionResult,
  type PackValidation,
} from "@hypit/application";
import { HypitError, resolveLocalizedText, type LocalizedText } from "@hypit/project";
import { LocalHostError, type LocalHostClient } from "../../cli/client.js";
import { s } from "../schema.js";
import {
  defineAction,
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

const shownText = (value: LocalizedText) => resolveLocalizedText(value, undefined, "en");

function texts(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) ? value.flatMap(entry => text(entry) ?? []) : undefined;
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

function packContentWords(pack: CommunityPackItem): string {
  return [
    ...(pack.hasTimeline ? ["timeline"] : []),
    ...(pack.hasComponents ? ["components"] : []),
    ...(pack.hasSkill ? ["skill"] : []),
  ].join("/");
}

function problemLines(problems: readonly PackProblem[]): readonly string[] {
  return problems.map(({ file, path, message }) => `  ${[file, path].filter(part => part !== "").join(" ") || "Pack"}: ${message}`);
}

const countOf = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

const accessSchema = s.enum(packAccessLevels, "Who may download the Pack, as wished by the author: free (everyone), pro (Pro and Ultra), ultra, or invite (only with a redeem code or an invitation). Only accounts with permission may choose anything but free, and only until the Pack was approved for the first time.");
const localPath = s.string({ minLength: 1, description: "Path to a Pack directory or ZIP with pack.json at its root." });
const expectedSha256 = s.string({
  pattern: "^[0-9a-f]{64}$",
  description: "Only submit the directory or ZIP checked by pack_validate. Use its sha256. Does not cover separate listing media.",
});
const videoPath = s.string({ minLength: 1, description: "MP4 or WebM path." });
const mediaFields = {
  cover: s.string({ minLength: 1, description: "Optional JPG, PNG or WebP poster up to 1 MB." }),
  preview: s.string({ minLength: 1, description: "Optional MP4 or WebM hover preview up to 5 MB." }),
  video: videoPath,
  videos: s.array(videoPath, { minItems: 1, maxItems: maxPackVideos, description: "Replace the complete video list." }),
  tags: s.array(s.string({ minLength: 1 }), { maxItems: maxPackTags, description: "Community tag IDs." }),
};
const wait = s.boolean("Wait for the server check (default true).");

function packInput(input: Input) {
  if (input.video && input.videos) throw new HypitError("invalid-request", "invalid-pack-input", "Choose either --video or --videos.");
  if (input.clearTags && input.tags) throw new HypitError("invalid-request", "invalid-pack-input", "Choose either --tags or --clear-tags.");
  const videos = text(input.video) ? [String(input.video)] : texts(input.videos);
  const source = text(input.source) ?? text(input.zip);
  return {
    // Require the Host to accept static inspection before it opens an archive.
    ...(source && { requireStaticCheck: true, source: resolve(source) }),
    cover: text(input.cover) && resolve(String(input.cover)),
    preview: text(input.preview) && resolve(String(input.preview)),
    videos: videos?.map(path => resolve(path)),
    tags: input.clearTags ? [] : input.tags,
    access: input.access,
  };
}

const unfinishedStatuses: ReadonlySet<string> = new Set(["uploading", "checking"]);
const openStatuses: ReadonlySet<string> = new Set([...unfinishedStatuses, "in_review"]);
const failedStatuses: ReadonlySet<string> = new Set(["invalid", "failed", "withdrawn", "returned", "removed"]);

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

function warningLines(warnings: readonly string[] = []): string[] {
  return warnings.map(warning => `  Warning: ${warning}`);
}

function submissionDetails(submission: CommunitySubmission): readonly string[] {
  return [
    submissionStatusTexts[submission.status] ?? "",
    ...(submission.reason ? [`reason: ${submission.reason}`] : []),
  ].filter(Boolean);
}

function submissionLines(submission: CommunitySubmission): readonly string[] {
  return [
    `submission ${submission.id}: ${submission.status}${submission.version === null ? "" : `, version ${submission.version}`}, ${submission.createdAt}`,
    ...submissionDetails(submission).map(line => `  ${line}`),
    ...problemLines(submission.problems),
    ...warningLines(submission.warnings),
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
      // Retry transport failures and transient HTTP errors, never a rejected request.
      if (error instanceof HypitError || (error instanceof LocalHostError && communityErrorCategory(error.status) !== "unavailable")) throw error;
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
    text: action === "publish" ? `${packId} is published again.` : `${packId} is taken down. Projects that use it stay as they are.`,
  };
}

async function sendPack(ctx: ActionContext, input: Input, action: "submit" | "update"): Promise<ActionResult> {
  const host = await ctx.connectHost();
  const result = await host.request<PackSubmissionResult>(`/api/packs/${action}`, {
    method: "POST",
    body: {
      ...packInput(input), packId: input.packId, baseVersion: input.baseVersion, expectedSha256: input.expectedSha256,
      remove: input.remove, appendVideos: texts(input.appendVideos)?.map(path => resolve(path)),
    },
    signal: ctx.signal,
  });
  if (result.submission === null) {
    return {
      value: result,
      text: [`Nothing was uploaded, because the check on this computer found ${countOf(result.problems.length, "problem")}:`, ...problemLines(result.problems), ...warningLines(result.warnings)].join("\n"),
      failed: true,
    };
  }
  const submission = input.wait === false ? result.submission : await waitForCheck(ctx, host, result.submission);
  const warnings = [...new Set([...(result.warnings ?? []), ...(submission.warnings ?? [])])];
  return {
    value: { submission, problems: submission.problems, warnings },
    text: [
      `${submission.packId}: ${submission.status} (${submission.access})`,
      ...submissionDetails(submission),
      ...problemLines(submission.problems),
      ...warningLines(warnings),
      ...(unfinishedStatuses.has(submission.status) ? [`See the result with hypit pack status ${submission.packId}`] : []),
    ].join("\n"),
    ...(failedStatuses.has(submission.status) ? { failed: true } : {}),
  };
}

export const packActions: readonly ActionDefinition[] = [
  defineAction({
    id: "pack.search",
    mcpName: "pack_search",
    title: "Search Packs of the Community",
    description:
      "Search the Packs of the Hypit community (templates, components, assets and skills).",
    domain: "pack",
    tier: "core",
    annotations: READ_OPEN,
    cli: { group: "pack", action: "search", positional: "query" },
    inputSchema: s.object({
      query: s.string({ description: "Search text for titles." }),
      author: s.string({ minLength: 1, description: "Username of the author." }),
      category: s.enum(packCategories, "Category of the community."),
      tag: s.string({ minLength: 1, description: "Tag ID from pack_tags." }),
      access: s.enum(packAccessLevels, "Who may download the Pack."),
      sort: s.enum(["popular", "installs", "newest"], "popular counts downloads of the last 7 days (default), installs all of them."),
      limit: s.integer({ minimum: 1, maximum: 60, description: "Packs per page (default 24)." }),
      cursor: s.string({ minLength: 1, description: "nextCursor of the page before." }),
    }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const parameters = new URLSearchParams();
      for (const [name, value] of Object.entries({
        q: input.query, author: input.author, category: input.category, tag: input.tag, access: input.access, sort: input.sort, limit: input.limit, cursor: input.cursor,
      })) if (value !== undefined && value !== "") parameters.set(name, String(value));
      const page = await askCommunity<{ items: CommunityPackItem[]; nextCursor: string | null; total: number }>(
        host, `packs?${parameters}`, { signal: ctx.signal },
      );
      const found = {
        packs: page.items.map(({ stats: _stats, summary, author, ...pack }) => ({
          ...pack, description: summary, author: { name: author.name, handle: author.handle },
        })),
        nextCursor: page.nextCursor,
        total: page.total,
      };
      const lines = page.items.map(pack => [
        pack.id.padEnd(32), pack.access.padEnd(6), `v${pack.version}`.padEnd(4), packContentWords(pack).padEnd(26), shownText(pack.title) || pack.id,
      ].join("  ").trimEnd());
      return {
        value: found,
        text: [
          ...(lines.length === 0 ? ["No Packs found."] : lines),
          ...(found.nextCursor === null ? [] : [`More Packs: repeat with --cursor ${found.nextCursor}`]),
        ].join("\n"),
      };
    },
  }),

  defineAction({
    id: "pack.download",
    mcpName: "pack_download",
    title: "Download Pack into a Directory",
    description:
      "Download the published Pack into an empty directory. To start working from it, initialize the returned directory in place with project_setup mode=init. Studio's Use Pack already creates the project. For another independent copy, choose a fresh directory. Inspect code and SKILL.md before use and tell the user which commands it wants to run.",
    domain: "pack",
    tier: "core",
    annotations: WRITE_OPEN_IDEMPOTENT,
    cli: { group: "pack", action: "download", positional: "packId" },
    inputSchema: s.object({
      packId: s.id("Pack ID from pack_search, such as lin.talking-captions."),
      dir: s.string({ minLength: 1, description: "Destination directory; must not exist yet or must be empty (defaults to ./<packId>)." }),
    }, { required: ["packId"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const packId = String(input.packId).trim();
      const downloaded = await host.request<DownloadPackResult>(`/api/packs/${encodeURIComponent(packId)}/download`, {
        method: "POST",
        body: { root: resolve(text(input.dir) ?? packId) },
        signal: ctx.signal,
      });
      return {
        value: downloaded,
        text: [
          `Downloaded ${downloaded.packId} (${formatBytes(downloaded.bytes)})`,
          `directory: ${downloaded.directory}`,
          ...(downloaded.skillPath ? [`skill: ${downloaded.skillPath}`] : []),
        ].join("\n"),
      };
    },
  }),

  defineAction({
    id: "pack.tags",
    mcpName: "pack_tags",
    title: "Find Community Tags",
    description:
      "Find the tags supported by the community storefront. The query matches the name of a tag in any language or its ID. Only existing tags are accepted.",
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
    id: "pack.redeem",
    mcpName: "pack_redeem",
    title: "Redeem Pack Code",
    description:
      "Use a redeem code (HYPIT-XXXX-XXXX-XXXX-XXXX) that gives the signed-in account the right to download one Pack, and return the ID of that Pack. Download it afterwards with pack_download.",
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
      return { value: { packId }, text: `You may now download ${packId}. Run hypit pack download ${packId}` };
    },
  }),

  defineAction({
    id: "pack.validate",
    mcpName: "pack_validate",
    title: "Validate Pack Directory or ZIP",
    description: "Check a Pack and optional media locally. Directory input omits unchanged bundled content. ZIP input stays intact. Lists archive paths and public preview candidates for the requested access (default free). Does not execute Pack code or upload files. The community checks component loading after submission.",
    domain: "pack",
    tier: "core",
    annotations: READ_LOCAL,
    cli: { group: "pack", action: "validate", positional: "source" },
    inputSchema: s.object({ source: localPath, ...mediaFields, access: accessSchema }, { required: ["source"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const { problems, contents: facts, warnings, paths, access, publicPreview, assetCount, packId, sha256 } = await host.request<PackValidation>("/api/packs/validate", {
        method: "POST", body: packInput(input), signal: ctx.signal,
      });
      const project = facts?.project;
      return {
        value: { packId, sha256, paths, access, publicPreview, assetCount, problems, contents: facts, warnings },
        text: [
          problems.length === 0 ? "No blocking problems found in static checks." : `${countOf(problems.length, "problem")} found:`,
          ...problemLines(problems),
          ...warningLines(warnings),
          ...(sha256 ? [`Archive SHA-256: ${sha256}`] : []),
          ...(facts === null ? [] : [
            ...(project == null || project.width === null ? [] : [`timeline: ${project.width}x${project.height}, ${project.durationSeconds} s, ${countOf(project.trackCount ?? 0, "track")}`]),
            ...(project?.canvasNodeCount == null ? [] : [`canvas: ${countOf(project.canvasNodeCount, "node")}`]),
            `${packId ?? "Pack"}: ${facts.files} files, ${formatBytes(facts.bytes)}, ${facts.components} components`,
            ...(facts.hasComponents ? ["Component code was not run. The community checks loading after submission."] : []),
            `assets: ${assetCount} (${facts.assets.length} previewable)`,
            ...(facts.hasAgentFiles || facts.hasSkill ? ["Includes Agent instructions. Review them before use."] : []),
            `Public preview candidates (${access} access):`,
            ...publicPreview.archive.map(path => `  Pack: ${path}`),
            ...publicPreview.listing.map(path => `  Listing: ${path}`),
            ...(!publicPreview.archive.length && !publicPreview.listing.length ? ["  None found."] : []),
            ...(facts.notices.length === 0 ? [] : [`code and text notices: ${facts.notices.length}`]),
          ]),
        ].join("\n"),
        ...(problems.length === 0 ? {} : { cliExitCode: 1, failed: true }),
      };
    },
  }),

  defineAction({
    id: "pack.submit",
    mcpName: "pack_submit",
    title: "Submit a New Pack",
    description: "Validate and submit a directory or ZIP with optional listing media. Can publish immediately. Requires explicit authorization.",
    domain: "pack",
    tier: "core",
    annotations: WRITE_OPEN,
    cli: { group: "pack", action: "submit", positional: "source" },
    inputSchema: s.object({ source: localPath, expectedSha256, ...mediaFields, access: accessSchema, wait }, { required: ["source"] }),
    execute: (ctx, input) => sendPack(ctx, input, "submit"),
  }),

  defineAction({
    id: "pack.update",
    mcpName: "pack_update",
    title: "Update an Owned Pack",
    description: "Only replace specified files or fields. Use the current published version unless baseVersion is supplied. Requires explicit authorization.",
    domain: "pack",
    tier: "core",
    annotations: WRITE_OPEN,
    cli: { group: "pack", action: "update", positional: "packId" },
    inputSchema: s.object({
      packId: s.id("Published Pack ID."),
      zip: localPath,
      expectedSha256,
      ...mediaFields,
      appendVideos: s.array(videoPath, { minItems: 1, maxItems: maxPackVideos, description: "Append videos without replacing existing ones." }),
      remove: s.array(s.string({ minLength: 1 }), { minItems: 1, description: "Remove cover, preview, videos or video:<id>." }),
      clearTags: s.boolean("Remove all community tags."),
      baseVersion: s.integer({ minimum: 1, description: "Refuse if the published version has changed." }),
      wait,
    }, { required: ["packId"] }),
    execute: (ctx, input) => sendPack(ctx, input, "update"),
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
        const seen = new Set<string>();
        const latest = submissions.filter(entry => {
          if (seen.has(entry.packId)) return false;
          seen.add(entry.packId);
          return true;
        });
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
      // The answer also covers Packs of others that this account may download.
      const pack = found?.owned === true ? found : undefined;
      if (pack === undefined && submissions.length === 0) throw new HypitError("not-found", "pack-not-found", `You have not submitted a Pack ${packId}.`);
      const state = pack === undefined ? undefined : {
        status: pack.status, liveVersion: pack.liveVersion, reason: pack.reason,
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
      "Take a published Pack of the signed-in account down, so that nobody else can find or download it. Projects that use it stay as they are. pack_publish brings it back without another review.",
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
      "Make a Pack available again that the signed-in account took down with pack_unpublish. Use pack_submit for a new Pack. Use it only when the user has asked for it.",
    domain: "pack",
    tier: "core",
    annotations: WRITE_OPEN_IDEMPOTENT,
    cli: { group: "pack", action: "publish", positional: "packId" },
    inputSchema: s.object({ packId: s.id("Pack ID.") }, { required: ["packId"] }),
    execute: (ctx, input) => changePublication(ctx, input, "publish"),
  }),

  defineAction({
    id: "pack.profile",
    mcpName: "pack_profile",
    title: "Show or Set Community Username",
    description:
      "Show the community profile of the signed-in account, or choose its username with handle. The username is the first half of every Pack ID of the account and can be changed once every 30 days.",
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
          ...(me.canPublishRestricted ? ["may publish Packs that not everyone can download"] : []),
          ...(me.blocked ? ["may not submit Packs at the moment"] : []),
        ].join("\n"),
      };
    },
  }),
];
