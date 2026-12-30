import { createReadStream, existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  packAccessLevels,
  packCategories,
  type BuildPackResult,
  type CommunityMe,
  type CommunityMyPackState,
  type CommunityPackVersion,
  type CommunitySubmission,
  type CommunityTag,
  type DownloadPackResult,
  type PackContentsFacts,
  type PackContentsProjection,
  type PackDraft,
  type PackProblem,
  type PacksProjection,
  type PackSubmissionResult,
  type PackValidation,
  type ProjectedPack,
} from "@hypit/application";
import { HypitError, resolveLocalizedText, type LocalizedText } from "@hypit/project";
import { LocalHostError, type LocalHostClient } from "../../cli/client.js";
import { withProjectLease } from "../nle-helpers.js";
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

function packContentWords(pack: ProjectedPack): string {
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

function contentsLines(contents: PackContentsProjection): readonly string[] {
  return [
    `timeline: ${contents.hasTimeline ? "yes" : "no"}`,
    `canvas: ${contents.hasCanvas ? "yes" : "no"}`,
    `components: ${contents.components.length}`,
    ...contents.components.flatMap(component => [
      `  ${component.component}${component.used || !contents.hasTimeline ? "" : "  (not used in the timeline)"}`,
      ...component.offerings.map(({ offering, title, poster }) => `    ${offering}  ${shownText(title)}${poster === undefined ? "  (no picture)" : ""}`),
    ]),
    `assets: ${contents.assets.length}`,
    ...contents.assets.map(asset => `  ${asset.path}  ${asset.kind}  ${formatBytes(asset.bytes)}${asset.used || !contents.hasTimeline ? "" : "  (not used)"}`),
  ];
}

const accessSchema = s.enum(packAccessLevels, "Who may download the Pack, as wished by the author: free (everyone), pro (Pro and Ultra), ultra, or invite (only with a redeem code or an invitation). Only accounts with permission may choose anything but free, and only until the Pack was approved for the first time.");
const packDirectorySchema = s.string({ minLength: 1, description: "Pack directory made by pack_build or pack_checkout." });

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
    text: action === "publish" ? `${packId} is published again.` : `${packId} is taken down. Projects that use it stay as they are.`,
  };
}

/** Stages optional CLI-provided listing media/fields into the Host's external listing store before validating/submitting. */
async function stageCliListing(
  host: LocalHostClient,
  directory: string,
  input: Input,
  signal: AbortSignal,
): Promise<void> {
  const coverPath = text(input.cover);
  const previewPath = text(input.preview);
  const videoPaths = texts(input.videos) ?? (text(input.video) === undefined ? undefined : [text(input.video)!]);
  const category = text(input.category);
  const tags = texts(input.tags);
  if (coverPath === undefined && previewPath === undefined && videoPaths === undefined && category === undefined && tags === undefined) {
    return;
  }

  const uploadListingFile = async (localFile: string, name: string): Promise<string> => {
    const query = new URLSearchParams({ directory, name });
    const response = await host.send(`/api/packs/draft/media?${query}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: createReadStream(resolve(localFile)),
      signal,
    });
    const body = await response.json().catch(() => undefined) as { readonly path?: string; readonly message?: string; readonly error?: string } | undefined;
    if (typeof body?.path !== "string") {
      throw new HypitError("invalid-request", "invalid-pack-media", body?.message ?? body?.error ?? `Failed to stage ${localFile}.`);
    }
    return body.path;
  };

  const draft = await host.request<PackDraft>(`/api/packs/draft?${new URLSearchParams({ directory })}`, { signal });
  const currentListing = draft.listing as Readonly<Record<string, unknown>>;
  const currentCover = (currentListing.cover !== null && typeof currentListing.cover === "object" && !Array.isArray(currentListing.cover))
    ? currentListing.cover as Readonly<Record<string, unknown>>
    : {};
  const nextCover: Record<string, unknown> = { ...currentCover };
  if (coverPath !== undefined) nextCover.poster = await uploadListingFile(coverPath, `cover-${basename(coverPath)}`);
  if (previewPath !== undefined) nextCover.preview = await uploadListingFile(previewPath, `cover-preview-${basename(previewPath)}`);

  const nextListing: Record<string, unknown> = {
    ...currentListing,
    ...(category === undefined ? {} : { category }),
    ...(tags === undefined ? {} : { tags }),
    cover: nextCover,
  };
  if (videoPaths !== undefined) {
    const stagedVideos = [];
    for (const [index, videoFile] of videoPaths.entries()) {
      const src = await uploadListingFile(videoFile, `video-${index + 1}-${basename(videoFile)}`);
      stagedVideos.push({ id: `video-${index + 1}`, src });
    }
    nextListing.videos = stagedVideos;
  }

  await host.request<PackDraft>("/api/packs/draft", {
    method: "PUT",
    body: { directory, listing: nextListing },
    signal,
  });
}

export const packActions: readonly ActionDefinition[] = [
  defineAction({
    id: "pack.search",
    mcpName: "pack_search",
    title: "Search Packs of the Community",
    description:
      "Search the Packs of the Hypit community (templates, components, assets and skills). When an account is signed in, the hidden Packs it may download are included.",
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
      const found = await host.request<PacksProjection>(`/api/packs?${parameters}`, { signal: ctx.signal });
      const lines = found.packs.map(pack => [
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
      "Download the current published version of a Pack into an empty directory. The result is shaped like a project (pack.json, optional components/, assets/, timeline.svml, canvas.json, SKILL.md, scripts/): copy what you need into a project with ordinary file operations, or turn the directory itself into a project with project_setup mode=init. Read SKILL.md before following it, and tell the user which commands it wants to run.",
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
      const skillPath = join(downloaded.directory, "SKILL.md");
      const hasSkill = existsSync(skillPath);
      return {
        value: { ...downloaded, ...(hasSkill ? { skillPath } : {}) },
        text: [
          `Downloaded ${downloaded.packId} (${formatBytes(downloaded.bytes)})`,
          `directory: ${downloaded.directory}`,
          ...(hasSkill ? [`skill: ${skillPath}`] : []),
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
    id: "pack.contents",
    mcpName: "pack_contents",
    title: "Show What a Project Can Put Into a Pack",
    description:
      "List the components that a project adds to those of Hypit, with their Offerings, and the showable images, videos and sounds in assets/, and whether the timeline uses them. Use it to choose what pack_build includes.",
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
    title: "Build Pure Pack Directory from a Project",
    description:
      "Copy a project into a pure Pack directory: its timeline and canvas with every asset they use and every component that does not come with Hypit or was changed. Paths stay the same. For an existing directory of the same Pack only timeline.svml, canvas.json, assets.json, components/, assets/ and scripts/ are generated again; pack.json, SKILL.md, agents/, references/, Offering covers and custom folders stay. With a timeline it also exports the finished video, using prerendered segments again, and takes the cover and the hover preview from it. Afterwards write the summary in pack.json; the title and the prompt are filled in and can be changed. Needs a username, see pack_profile.",
    domain: "pack",
    tier: "core",
    annotations: WRITE_OPEN_IDEMPOTENT,
    cli: { group: "pack", action: "build", positional: ["project", "directory"] },
    inputSchema: s.object({
      project: s.string({ minLength: 1, description: "Project directory path (defaults to nearest ancestor project)." }),
      directory: s.string({ minLength: 1, description: "Directory of the Pack (default: <id>-pack beside the project, with a number added when something else is there)." }),
      id: s.id("Short ID, the second half of the Pack ID, such as talking-captions. The first half is the username."),
      only: s.array(s.string({ minLength: 1 }), { minItems: 1, description: "Pack only these components (caption, titles/neon) and assets (assets/voice.wav), without timeline, canvas and scripts." }),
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
        const { hasTimeline } = built.contents;
        const { listing } = hasTimeline
          ? await host.request<PackDraft>("/api/packs/showcase", {
              method: "POST", body: { projectId: project.id, directory: built.directory }, signal: ctx.signal,
            })
          : built;
        return {
          value: { ...built, listing },
          text: [
            `${built.created ? "Created" : "Updated"} ${built.packId}`,
            `directory: ${built.directory}`,
            ...contentsLines(built.contents),
            ...built.warnings,
            ...(hasTimeline ? ["Exported the finished video and took the cover from it."] : []),
            `Next: write the summary in pack.json, then run hypit pack validate ${JSON.stringify(built.directory)} --category <category>${hasTimeline ? "" : " --cover <image>"}`,
          ].join("\n"),
        };
      });
    },
  }),

  defineAction({
    id: "pack.validate",
    mcpName: "pack_validate",
    title: "Check Pack Directory and Listing",
    description:
      "Check a Pack directory and its staged storefront listing with the rules of the server and list every problem with its file and field. Also shows what the server will extract from the files (project facts, component Offerings and showable assets). Repeat it until no problems are left.",
    domain: "pack",
    tier: "core",
    annotations: READ_OPEN,
    cli: { group: "pack", action: "validate", positional: "directory" },
    inputSchema: s.object({
      directory: packDirectorySchema,
      access: accessSchema,
      cover: s.string({ minLength: 1, description: "Storefront cover image (.jpg, .png, .webp, <= 1 MB) in place of the one from the finished video. Needed when the Pack has no timeline." }),
      preview: s.string({ minLength: 1, description: "Optional storefront hover preview video (.mp4, .webm, <= 5 MB)." }),
      video: s.string({ minLength: 1, description: "Finished showcase video (.mp4, .webm) in place of the exported one." }),
      videos: s.array(s.string({ minLength: 1 }), { minItems: 1, maxItems: 3, description: "Optional list of up to 3 showcase videos (.mp4, .webm)." }),
      category: s.enum(packCategories, "Category of the Pack in the community. Every Pack needs one."),
      tags: s.array(s.string({ minLength: 1 }), { maxItems: 5, description: "Tag IDs from pack_tags." }),
    }, { required: ["directory"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const directory = resolve(String(input.directory));
      await stageCliListing(host, directory, input, ctx.signal);
      const { problems, contents, warnings } = await host.request<PackValidation>("/api/packs/validate", {
        method: "POST",
        body: { directory, ...(input.access === undefined ? {} : { access: input.access }) },
        signal: ctx.signal,
      });
      const facts = contents as (PackContentsFacts & { readonly notices?: readonly unknown[] }) | null;
      const project = facts?.project;
      const assets = (facts?.assets ?? []).map(({ waveform: _waveform, ...asset }) => asset);
      return {
        value: { problems, contents: facts === null ? null : { ...facts, assets }, warnings },
        text: [
          problems.length === 0 ? "No problems found." : `${countOf(problems.length, "problem")} found:`,
          ...problemLines(problems),
          ...warnings,
          ...(facts === null ? [] : [
            ...(project == null || project.width === null ? [] : [`timeline: ${project.width}x${project.height}, ${project.durationSeconds} s, ${countOf(project.trackCount ?? 0, "track")}`]),
            ...(project?.canvasNodeCount == null ? [] : [`canvas: ${countOf(project.canvasNodeCount, "node")}`]),
            `offerings: ${facts.offerings?.length ?? 0}`,
            `assets: ${assets.length}`,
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
      "Check a Pack directory and its storefront listing, upload the pure Pack archive and listing media, and hand it in for review by an administrator. Submit only when the user has explicitly asked for it. Waits for the check on the server, which can take some minutes, and lists every problem; with wait=false it returns after the upload, and pack_status shows the result later.",
    domain: "pack",
    tier: "core",
    annotations: WRITE_OPEN,
    cli: { group: "pack", action: "submit", positional: "directory" },
    inputSchema: s.object({
      directory: packDirectorySchema,
      access: accessSchema,
      cover: s.string({ minLength: 1, description: "Storefront cover image (.jpg, .png, .webp, <= 1 MB) in place of the one from the finished video. Needed when the Pack has no timeline." }),
      preview: s.string({ minLength: 1, description: "Optional storefront hover preview video (.mp4, .webm, <= 5 MB)." }),
      video: s.string({ minLength: 1, description: "Finished showcase video (.mp4, .webm) in place of the exported one." }),
      videos: s.array(s.string({ minLength: 1 }), { minItems: 1, maxItems: 3, description: "Optional list of up to 3 showcase videos (.mp4, .webm)." }),
      category: s.enum(packCategories, "Category of the Pack in the community. Every Pack needs one."),
      tags: s.array(s.string({ minLength: 1 }), { maxItems: 5, description: "Tag IDs from pack_tags." }),
      wait: s.boolean("Wait for the result of the check on the server (default true)."),
    }, { required: ["directory"] }),
    async execute(ctx, input) {
      const host = await ctx.connectHost();
      const directory = resolve(String(input.directory));
      await stageCliListing(host, directory, input, ctx.signal);
      const result = await host.request<PackSubmissionResult>("/api/packs/submit", {
        method: "POST",
        body: { directory, ...(input.access === undefined ? {} : { access: input.access }) },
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
      // The answer also covers Packs of others that this account may download.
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
    title: "Download Own Pack for Editing",
    description:
      "Download the current version of a published Pack of the signed-in account as a pure Pack directory, and restore its storefront cover, demo videos, category and tags into the local submission staging store so it can be edited and submitted again.",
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
