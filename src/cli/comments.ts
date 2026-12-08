import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { FeedbackComment } from "@hypit/project/comments";
import type { LocalHostClient } from "./client.js";
import { CliUsageError, type CliResult } from "./io.js";
import { projectRoot } from "./nle.js";

type CommentsOptions = {
  readonly project?: string;
  readonly status?: string;
  readonly document?: string;
  readonly composition?: string;
  readonly at?: string;
  readonly text?: string;
};

function formatSeconds(at: FeedbackComment["at"]): string {
  const sec = (Number(at.ticks) * at.timeBase.numerator) / at.timeBase.denominator;
  return `${sec.toFixed(2)}s`;
}

function formatComment(comment: FeedbackComment): string {
  const status = comment.resolved ? "resolved" : "open    ";
  return `${comment.id}  [${status}] ${formatSeconds(comment.at).padStart(7)}  (${comment.document}#${comment.composition})  ${comment.text}`;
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

async function resolveProjectId(host: LocalHostClient, projectOption: string | undefined, signal: AbortSignal): Promise<string> {
  const root = projectOption === undefined
    ? await projectRoot(process.cwd())
    : await projectRoot(await realpath(resolve(projectOption)));
  const registered = await host.registerProject(root, signal);
  return registered.id;
}

export async function commentsCommand(
  host: LocalHostClient,
  action: string,
  subject: string | undefined,
  options: CommentsOptions,
  signal: AbortSignal,
): Promise<CliResult> {
  const projectId = await resolveProjectId(host, options.project, signal);
  const encodedId = encodeURIComponent(projectId);

  if (action === "list") {
    const status = options.status ?? "open";
    if (status !== "open" && status !== "resolved" && status !== "all") {
      throw new CliUsageError("comments list --status must be open, resolved, or all.");
    }
    const params = new URLSearchParams({ status });
    if (options.document) params.set("document", options.document);
    if (options.composition) params.set("composition", options.composition);
    const response = await host.request<{
      readonly id: string;
      readonly root: string;
      readonly comments: readonly FeedbackComment[];
    }>(`/api/projects/${encodedId}/comments?${params.toString()}`, { signal });
    const text = response.comments.length === 0
      ? `No ${status === "all" ? "" : `${status} `}comments.`
      : response.comments.map(formatComment).join("\n");
    return { value: response, text };
  }

  if (action === "add") {
    if (options.at === undefined || options.text === undefined) {
      throw new CliUsageError("comments add requires --at <seconds> and --text <message>.");
    }
    const document = options.document ?? "timeline.svml";
    const composition = options.composition ?? "main";
    const response = await host.request<{
      readonly id: string;
      readonly comments: readonly FeedbackComment[];
    }>(`/api/projects/${encodedId}/comments`, {
      method: "POST",
      body: {
        document,
        composition,
        edit: { kind: "add", at: secondsToExact(options.at), text: options.text },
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
