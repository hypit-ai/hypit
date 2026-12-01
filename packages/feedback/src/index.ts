import { assertProjectIdentity, assertProjectRelativePath } from "@hypit/project";
import { assertExactTemporalValue, type ExactTemporalValue } from "@hypit/temporal/algebra";

export type FeedbackSubject = { readonly document: string; readonly composition: string };
export type FeedbackComment = FeedbackSubject & {
  readonly id: string;
  readonly at: ExactTemporalValue;
  readonly text: string;
  readonly resolved: boolean;
};

export type FeedbackEdit =
  | { readonly kind: "add"; readonly at: ExactTemporalValue; readonly text: string }
  | { readonly kind: "update"; readonly before: FeedbackComment; readonly text: string; readonly resolved: boolean }
  | { readonly kind: "remove"; readonly before: FeedbackComment };

export type FeedbackDocument = { readonly format: "hypit.feedback"; readonly comments: readonly FeedbackComment[] };

function record(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)
    || Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new Error(`${label} has invalid fields.`);
  }
  return value as Record<string, unknown>;
}

function time(input: unknown): ExactTemporalValue {
  const value = record(input, ["ticks", "timeBase"], "Feedback time");
  const base = record(value.timeBase, ["numerator", "denominator"], "Feedback time base");
  if (typeof value.ticks !== "string" || typeof base.numerator !== "number" || typeof base.denominator !== "number") {
    throw new Error("Feedback time requires exact seconds.");
  }
  const at = { ticks: value.ticks, timeBase: { numerator: base.numerator, denominator: base.denominator } };
  assertExactTemporalValue(at);
  if (BigInt(at.ticks) < 0n) throw new Error("Feedback time must be non-negative.");
  return at;
}

function text(input: unknown): string {
  if (typeof input !== "string" || input.trim().length === 0) throw new Error("Feedback comment text is empty.");
  return input.trim();
}

function resolved(input: unknown): boolean {
  if (typeof input !== "boolean") throw new Error("Feedback status is invalid.");
  return input;
}

function readComment(input: unknown): FeedbackComment {
  const value = record(input, ["document", "composition", "id", "at", "text", "resolved"], "Feedback comment");
  if (typeof value.document !== "string") throw new Error("Feedback requires a document path.");
  assertProjectRelativePath(value.document, "Feedback document path");
  assertProjectIdentity(value.id, "Feedback comment id");
  assertProjectIdentity(value.composition, "Feedback Composition id");
  return { document: value.document, composition: value.composition, id: value.id,
    at: time(value.at), text: text(value.text), resolved: resolved(value.resolved) };
}

export function readFeedbackDocument(input: unknown): FeedbackDocument {
  const value = record(input, ["format", "comments"], "Feedback document");
  if (value.format !== "hypit.feedback" || !Array.isArray(value.comments)) throw new Error("Invalid Feedback document.");
  const comments = value.comments.map(readComment);
  if (new Set(comments.map(comment => comment.id)).size !== comments.length) throw new Error("Duplicate Feedback comment id.");
  return { format: "hypit.feedback", comments };
}

export function readFeedbackEdit(input: unknown): FeedbackEdit {
  const kind = (input as Partial<FeedbackEdit> | null | undefined)?.kind;
  if (kind === "add") {
    const value = record(input, ["kind", "at", "text"], "Feedback add");
    return { kind, at: time(value.at), text: text(value.text) };
  }
  if (kind === "update") {
    const value = record(input, ["kind", "before", "text", "resolved"], "Feedback update");
    return { kind, before: readComment(value.before), text: text(value.text), resolved: resolved(value.resolved) };
  }
  const value = record(input, ["kind", "before"], "Feedback remove");
  if (kind !== "remove") throw new Error("Unknown Feedback edit.");
  return { kind, before: readComment(value.before) };
}
