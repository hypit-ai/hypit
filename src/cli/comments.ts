import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { FeedbackComment, FeedbackMark, FeedbackPointTuple } from "@hypit/project/comments";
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
  readonly path?: string;
  readonly box?: string;
  readonly arrow?: string;
  readonly note?: string;
  readonly color?: string;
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

function parseTuple(raw: string, count: number, flag: string): number[] {
  const values = raw.split(",").map(part => Number(part.trim()));
  if (values.length !== count || values.some(value => !Number.isFinite(value))) {
    throw new CliUsageError(`Invalid ${flag} value "${raw}". Expected ${count} comma-separated normalized numbers (0..1).`);
  }
  return values;
}

function parsePathPoints(raw: string): readonly FeedbackPointTuple[] {
  const segments = raw.split(";").map(part => part.trim()).filter(part => part.length > 0);
  if (segments.length < 2) {
    throw new CliUsageError(`Invalid --path value "${raw}". Expected semicolon-separated x,y pairs (e.g. "0.1,0.2;0.3,0.4").`);
  }
  return segments.map(segment => {
    const [x, y] = parseTuple(segment, 2, "--path");
    return [x!, y!] as const;
  });
}

function parseNoteMark(raw: string): { readonly x: number; readonly y: number; readonly text: string } {
  const firstComma = raw.indexOf(",");
  const secondComma = firstComma < 0 ? -1 : raw.indexOf(",", firstComma + 1);
  if (firstComma < 0 || secondComma < 0) {
    throw new CliUsageError(`Invalid --note value "${raw}". Expected "x,y,text" (e.g. "0.4,0.3,Brighten here").`);
  }
  const x = Number(raw.slice(0, firstComma).trim());
  const y = Number(raw.slice(firstComma + 1, secondComma).trim());
  const text = raw.slice(secondComma + 1).trim();
  if (!Number.isFinite(x) || !Number.isFinite(y) || text.length === 0) {
    throw new CliUsageError(`Invalid --note value "${raw}". Expected normalized x,y and non-empty text.`);
  }
  return { x, y, text };
}

function parseOptionColor(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^#[0-9a-f]{6}$/i.test(trimmed)) {
    throw new CliUsageError(`Invalid --color value "${raw}". Expected a 6-digit hex color like #e83f5f.`);
  }
  return trimmed.toLowerCase();
}

function parseOptionMarks(options: CommentsOptions): readonly FeedbackMark[] | undefined {
  const color = parseOptionColor(options.color);
  const colorField = color === undefined ? {} : { color };
  const marks: FeedbackMark[] = [];
  if (options.path !== undefined) {
    marks.push({ kind: "path", points: parsePathPoints(options.path), ...colorField });
  }
  if (options.box !== undefined) {
    const [x, y, width, height] = parseTuple(options.box, 4, "--box");
    marks.push({ kind: "box", x: x!, y: y!, width: width!, height: height!, ...colorField });
  }
  if (options.arrow !== undefined) {
    const [x1, y1, x2, y2] = parseTuple(options.arrow, 4, "--arrow");
    marks.push({ kind: "arrow", x1: x1!, y1: y1!, x2: x2!, y2: y2!, ...colorField });
  }
  if (options.note !== undefined) {
    const note = parseNoteMark(options.note);
    marks.push({ kind: "text", x: note.x, y: note.y, text: note.text, ...colorField });
  }
  return marks.length > 0 ? marks : undefined;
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
    if (options.at === undefined) {
      throw new CliUsageError("comments add requires --at <seconds> and either --text <message> or a frame mark.");
    }
    const document = options.document ?? "timeline.svml";
    const composition = options.composition ?? "main";
    const marks = parseOptionMarks(options);
    const message = (options.text ?? "").trim();
    if (message.length === 0 && (marks === undefined || marks.length === 0)) {
      throw new CliUsageError("comments add requires --text <message> or at least one mark (--path, --box, --arrow, --note).");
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
