import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { NleDocumentObservation } from "@hypit/nle/session/protocol";
import { projectTimelineFile } from "@hypit/project";
import type { FeedbackComment, FeedbackMark } from "@hypit/project/comments";
import type { LocalHostClient } from "./client.js";
import { CliUsageError, readJsonInput, type CliResult } from "./io.js";
import { resolveNodeProjectBoundary as projectRoot } from "@hypit/project/node";

type CommentsOptions = {
  readonly project?: string;
  readonly projectId?: string;
  readonly status?: string;
  readonly composition?: string;
  readonly at?: string;
  readonly text?: string;
  readonly marks?: string;
};

function formatSeconds(at: FeedbackComment["at"]): string {
  const sec = (Number(at.ticks) * at.timeBase.numerator) / at.timeBase.denominator;
  return `${sec.toFixed(2)}s`;
}

function formatMark(mark: FeedbackMark): string {
  const f = (value: number) => value.toFixed(2);
  const color = mark.color === undefined ? "" : `@${mark.color}`;
  if (mark.kind === "path") {
    const start = mark.points[0]!;
    const end = mark.points.at(-1)!;
    return `path(${mark.points.length}pts ${f(start[0])},${f(start[1])}..${f(end[0])},${f(end[1])})${color}`;
  }
  if (mark.kind === "box") return `box(${f(mark.x)},${f(mark.y)} ${f(mark.width)}x${f(mark.height)})${color}`;
  if (mark.kind === "arrow") return `arrow(${f(mark.x1)},${f(mark.y1)}->${f(mark.x2)},${f(mark.y2)})${color}`;
  return `text(${f(mark.x)},${f(mark.y)} ${JSON.stringify(mark.text)})${color}`;
}

function formatComment(comment: FeedbackComment): string {
  const status = comment.resolved ? "resolved" : "open    ";
  const marks = comment.marks?.length ? `  [${comment.marks.map(formatMark).join(" ")}]` : "";
  const body = comment.text.length > 0 ? `  ${comment.text}` : "";
  return `${comment.id}  [${status}] ${formatSeconds(comment.at).padStart(7)}  (${comment.document}#${comment.composition})${marks}${body}`;
}

async function readMarksOption(raw: string | undefined): Promise<readonly FeedbackMark[] | undefined> {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  let parsed: unknown;
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      throw new CliUsageError("Invalid JSON passed to --marks.");
    }
  } else {
    parsed = await readJsonInput(trimmed);
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  if (list.length === 0) return undefined;
  return list as readonly FeedbackMark[];
}

function secondsToExact(raw: string): FeedbackComment["at"] {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new CliUsageError(`Invalid --at seconds value ${raw}. Expected a non-negative number.`);
  }
  return {
    ticks: String(Math.round(value * 1000)),
    timeBase: { numerator: 1, denominator: 1000 },
  };
}

async function openLeaseIfNeeded(
  host: LocalHostClient,
  options: CommentsOptions,
  signal: AbortSignal,
): Promise<{ readonly id: string; readonly root: string; readonly release?: () => Promise<void> }> {
  if (options.projectId !== undefined) {
    return { id: options.projectId, root: options.project ?? "" };
  }
  const root = options.project === undefined
    ? await projectRoot(process.cwd())
    : await projectRoot(await realpath(resolve(options.project)));
  const lease = await host.openProject(root, signal);
  return {
    id: lease.project,
    root,
    release: () => host.closeProject(lease.handle).catch(() => undefined),
  };
}

const nleStudioProduct = "hypit.nle-studio";

async function resolveDefaultComposition(
  host: LocalHostClient,
  root: string,
  signal: AbortSignal,
): Promise<string> {
  const project = await host.openProject(root, signal);
  let session: { readonly handle: string; readonly url: string } | undefined;
  try {
    session = await host.request("/api/application/sessions", {
      method: "POST",
      body: { project: project.handle, product: nleStudioProduct, input: { document: projectTimelineFile, headless: true }, browser: false },
      signal,
    });
    const routes = new URL("api/", session!.url).pathname;
    const doc = await host.request<NleDocumentObservation>(routes + "inspect", {
      method: "POST",
      body: { mode: "document" },
      signal,
    });
    return doc.composition;
  } finally {
    try {
      if (session !== undefined) {
        await host.request(`/api/application/sessions/${encodeURIComponent(session.handle)}`, { method: "DELETE" });
      }
    } finally {
      await host.closeProject(project.handle);
    }
  }
}

export async function commentsCommand(
  host: LocalHostClient,
  action: string,
  subject: string | undefined,
  options: CommentsOptions,
  signal: AbortSignal,
): Promise<CliResult> {
  const project = await openLeaseIfNeeded(host, options, signal);
  try {
    return await executeCommentsCommand(host, action, subject, options, project, signal);
  } finally {
    await project.release?.();
  }
}

async function executeCommentsCommand(
  host: LocalHostClient,
  action: string,
  subject: string | undefined,
  options: CommentsOptions,
  project: { readonly id: string; readonly root: string },
  signal: AbortSignal,
): Promise<CliResult> {
  const encodedId = encodeURIComponent(project.id);

  if (action === "list") {
    const status = options.status ?? "open";
    if (status !== "open" && status !== "resolved" && status !== "all") {
      throw new CliUsageError("comments list --status must be open, resolved, or all.");
    }
    const params = new URLSearchParams({ status });
    if (options.composition) params.set("composition", options.composition);
    const response = await host.request<{
      readonly id: string;
      readonly root?: string;
      readonly comments: readonly FeedbackComment[];
    }>(`/api/projects/${encodedId}/comments?${params.toString()}`, { signal });
    const text = response.comments.length === 0
      ? `No ${status === "all" ? "" : `${status} `}comments.`
      : response.comments.map(formatComment).join("\n");
    return { value: response, text };
  }

  if (action === "add") {
    if (options.at === undefined) {
      throw new CliUsageError("comments add requires --at <seconds> and either --text <message> or --marks <json|file|->.");
    }
    const document = projectTimelineFile;
    const composition = options.composition ?? await resolveDefaultComposition(host, project.root, signal);
    const marks = await readMarksOption(options.marks);
    const message = (options.text ?? "").trim();
    if (message.length === 0 && (marks === undefined || marks.length === 0)) {
      throw new CliUsageError("comments add requires --text <message> or --marks <json|file|->.");
    }
    const response = await host.request<{
      readonly id: string;
      readonly comments: readonly FeedbackComment[];
    }>(`/api/projects/${encodedId}/comments`, {
      method: "POST",
      body: {
        document,
        composition,
        edit: {
          kind: "add",
          at: secondsToExact(options.at),
          text: message,
          ...(marks === undefined ? {} : { marks }),
        },
      },
      signal,
    });
    const added = response.comments.at(-1);
    return {
      value: { project: response.id, comment: added, comments: response.comments },
      text: added ? `Added ${formatComment(added)}` : "Added comment.",
    };
  }

  // resolve | reopen | remove
  if (!subject) {
    throw new CliUsageError(`comments ${action} requires a comment ID.`);
  }
  const all = await host.request<{ readonly comments: readonly FeedbackComment[] }>(
    `/api/projects/${encodedId}/comments?status=all`,
    { signal },
  );
  const target = all.comments.find(item => item.id === subject);
  if (target === undefined) {
    throw new CliUsageError(`Comment ${subject} was not found.`);
  }

  const edit = action === "remove"
    ? { kind: "remove", before: target }
    : {
        kind: "update",
        before: target,
        text: options.text ?? target.text,
        resolved: action === "resolve",
      };

  const response = await host.request<{
    readonly id: string;
    readonly comments: readonly FeedbackComment[];
  }>(`/api/projects/${encodedId}/comments`, {
    method: "POST",
    body: {
      document: target.document,
      composition: target.composition,
      edit,
    },
    signal,
  });
  const updated = response.comments.find(item => item.id === target.id);
  const label = action === "remove" ? `Removed ${target.id}` : updated ? `Updated ${formatComment(updated)}` : `Updated ${target.id}`;
  return {
    value: { project: response.id, ...(updated === undefined ? { removed: target.id } : { comment: updated }), comments: response.comments },
    text: label,
  };
}
