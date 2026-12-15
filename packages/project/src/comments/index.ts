import { assertProjectIdentity, assertProjectRelativePath } from "../index.js";
import { assertExactTemporalValue, type ExactTemporalValue } from "@hypit/temporal/algebra";

export type FeedbackSubject = { readonly document: string; readonly composition: string };
export type FeedbackMarkColor = string;
export type FeedbackPointTuple = readonly [number, number];

export type FeedbackPathMark = {
  readonly kind: "path";
  readonly points: readonly FeedbackPointTuple[];
  readonly color?: FeedbackMarkColor;
};
export type FeedbackBoxMark = {
  readonly kind: "box";
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly color?: FeedbackMarkColor;
};
export type FeedbackArrowMark = {
  readonly kind: "arrow";
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly color?: FeedbackMarkColor;
};
export type FeedbackTextMark = {
  readonly kind: "text";
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly size?: number;
  readonly color?: FeedbackMarkColor;
};
export type FeedbackMark = FeedbackPathMark | FeedbackBoxMark | FeedbackArrowMark | FeedbackTextMark;

export type FeedbackComment = FeedbackSubject & {
  readonly id: string;
  readonly at: ExactTemporalValue;
  readonly marks?: readonly FeedbackMark[];
  readonly text: string;
  readonly resolved: boolean;
};

export type FeedbackEdit =
  | { readonly kind: "add"; readonly at: ExactTemporalValue; readonly text: string; readonly marks?: readonly FeedbackMark[] }
  | { readonly kind: "update"; readonly before: FeedbackComment; readonly text: string; readonly resolved: boolean; readonly marks?: readonly FeedbackMark[] }
  | { readonly kind: "remove"; readonly before: FeedbackComment };

export class FeedbackInputError extends Error {
  override readonly name = "FeedbackInputError";
  readonly category = "invalid-request" as const;
  readonly code = "feedback-invalid";
}

export type FeedbackDocument = { readonly format: "hypit.feedback"; readonly comments: readonly FeedbackComment[] };

const MAX_PATH_POINTS = 512;
const MIN_TEXT_SIZE = 0.01;
const MAX_TEXT_SIZE = 0.25;

function record(
  value: unknown,
  required: readonly string[],
  label: string,
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new FeedbackInputError(`${label} has invalid fields.`);
  }
  const allowed = new Set([...required, ...optional]);
  if (!required.every(key => Object.hasOwn(value, key)) || !Object.keys(value).every(key => allowed.has(key))) {
    throw new FeedbackInputError(`${label} has invalid fields.`);
  }
  return value as Record<string, unknown>;
}

function unitCoordinate(input: unknown, label: string): number {
  if (typeof input !== "number" || !Number.isFinite(input) || input < 0 || input > 1) {
    throw new FeedbackInputError(`${label} must be a normalized coordinate between 0 and 1.`);
  }
  return input;
}

function optionalColor(input: unknown, label: string): FeedbackMarkColor | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== "string" || !/^#[0-9a-f]{6}$/i.test(input)) {
    throw new FeedbackInputError(`${label} must be a 6-digit hex color (#rrggbb).`);
  }
  return input.toLowerCase();
}

function readPathPoints(input: unknown): readonly FeedbackPointTuple[] {
  if (!Array.isArray(input) || input.length < 2 || input.length > MAX_PATH_POINTS) {
    throw new FeedbackInputError(`Feedback path mark requires between 2 and ${MAX_PATH_POINTS} points.`);
  }
  const points: FeedbackPointTuple[] = input.map((entry, index) => {
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw new FeedbackInputError(`Feedback path point ${index} must be a [x, y] coordinate pair.`);
    }
    return [
      unitCoordinate(entry[0], `Feedback path point ${index} x`),
      unitCoordinate(entry[1], `Feedback path point ${index} y`),
    ] as const;
  });
  const [firstX, firstY] = points[0]!;
  if (!points.some(([px, py]) => Math.hypot(px - firstX, py - firstY) > 0)) {
    throw new FeedbackInputError("Feedback path mark requires at least two distinct points.");
  }
  return points;
}

function readMark(input: unknown): FeedbackMark {
  const kind = (input as Partial<FeedbackMark> | null | undefined)?.kind;
  if (kind === "path") {
    const value = record(input, ["kind", "points"], "Feedback path mark", ["color"]);
    const color = optionalColor(value.color, "Feedback path color");
    return {
      kind,
      points: readPathPoints(value.points),
      ...(color === undefined ? {} : { color }),
    };
  }
  if (kind === "box") {
    const value = record(input, ["kind", "x", "y", "width", "height"], "Feedback box mark", ["color"]);
    const x = unitCoordinate(value.x, "Feedback box x");
    const y = unitCoordinate(value.y, "Feedback box y");
    const width = unitCoordinate(value.width, "Feedback box width");
    const height = unitCoordinate(value.height, "Feedback box height");
    if (width <= 0 || height <= 0 || x + width > 1 + 1e-6 || y + height > 1 + 1e-6) {
      throw new FeedbackInputError("Feedback box mark must stay within normalized frame bounds.");
    }
    const color = optionalColor(value.color, "Feedback box color");
    return {
      kind,
      x,
      y,
      width: Math.min(width, 1 - x),
      height: Math.min(height, 1 - y),
      ...(color === undefined ? {} : { color }),
    };
  }
  if (kind === "arrow") {
    const value = record(input, ["kind", "x1", "y1", "x2", "y2"], "Feedback arrow mark", ["color"]);
    const x1 = unitCoordinate(value.x1, "Feedback arrow x1");
    const y1 = unitCoordinate(value.y1, "Feedback arrow y1");
    const x2 = unitCoordinate(value.x2, "Feedback arrow x2");
    const y2 = unitCoordinate(value.y2, "Feedback arrow y2");
    if (Math.hypot(x2 - x1, y2 - y1) <= 0) {
      throw new FeedbackInputError("Feedback arrow mark requires distinct start and end points.");
    }
    const color = optionalColor(value.color, "Feedback arrow color");
    return {
      kind,
      x1,
      y1,
      x2,
      y2,
      ...(color === undefined ? {} : { color }),
    };
  }
  if (kind === "text") {
    const value = record(input, ["kind", "x", "y", "text"], "Feedback text mark", ["size", "color"]);
    const x = unitCoordinate(value.x, "Feedback text x");
    const y = unitCoordinate(value.y, "Feedback text y");
    if (typeof value.text !== "string" || value.text.trim().length === 0) {
      throw new FeedbackInputError("Feedback text mark content cannot be empty.");
    }
    let size: number | undefined;
    if (value.size !== undefined) {
      if (typeof value.size !== "number" || !Number.isFinite(value.size) || value.size < MIN_TEXT_SIZE || value.size > MAX_TEXT_SIZE) {
        throw new FeedbackInputError(`Feedback text mark size must be between ${MIN_TEXT_SIZE} and ${MAX_TEXT_SIZE}.`);
      }
      size = value.size;
    }
    const color = optionalColor(value.color, "Feedback text color");
    return {
      kind,
      x,
      y,
      text: value.text.trim(),
      ...(size === undefined ? {} : { size }),
      ...(color === undefined ? {} : { color }),
    };
  }
  throw new FeedbackInputError("Unknown Feedback mark kind.");
}

function readMarks(input: unknown, allowEmpty: boolean): readonly FeedbackMark[] {
  if (!Array.isArray(input)) throw new FeedbackInputError("Feedback marks must be an array.");
  if (!allowEmpty && input.length === 0) throw new FeedbackInputError("Feedback marks cannot be empty.");
  return input.map(readMark);
}

function time(input: unknown): ExactTemporalValue {
  const value = record(input, ["ticks", "timeBase"], "Feedback time");
  const base = record(value.timeBase, ["numerator", "denominator"], "Feedback time base");
  if (typeof value.ticks !== "string" || typeof base.numerator !== "number" || typeof base.denominator !== "number") {
    throw new FeedbackInputError("Feedback time requires exact seconds.");
  }
  const at = { ticks: value.ticks, timeBase: { numerator: base.numerator, denominator: base.denominator } };
  assertExactTemporalValue(at);
  if (BigInt(at.ticks) < 0n) throw new FeedbackInputError("Feedback time must be non-negative.");
  return at;
}

function commentText(input: unknown): string {
  if (typeof input !== "string") throw new FeedbackInputError("Feedback comment text must be a string.");
  return input.trim();
}

function assertCommentHasContent(text: string, marks: readonly FeedbackMark[] | undefined): void {
  if (text.length === 0 && (marks === undefined || marks.length === 0)) {
    throw new FeedbackInputError("Feedback comment requires text or at least one mark.");
  }
}

function resolved(input: unknown): boolean {
  if (typeof input !== "boolean") throw new FeedbackInputError("Feedback status is invalid.");
  return input;
}

function readComment(input: unknown): FeedbackComment {
  const value = record(input, ["document", "composition", "id", "at", "text", "resolved"], "Feedback comment", ["marks"]);
  if (typeof value.document !== "string") throw new FeedbackInputError("Feedback requires a document path.");
  assertProjectRelativePath(value.document, "Feedback document path");
  assertProjectIdentity(value.id, "Feedback comment id");
  assertProjectIdentity(value.composition, "Feedback Composition id");
  const marks = value.marks === undefined ? undefined : readMarks(value.marks, false);
  const text = commentText(value.text);
  assertCommentHasContent(text, marks);
  return {
    document: value.document,
    composition: value.composition,
    id: value.id,
    at: time(value.at),
    ...(marks === undefined ? {} : { marks }),
    text,
    resolved: resolved(value.resolved),
  };
}

export function readFeedbackDocument(input: unknown): FeedbackDocument {
  const value = record(input, ["format", "comments"], "Feedback document");
  if (value.format !== "hypit.feedback" || !Array.isArray(value.comments)) throw new FeedbackInputError("Invalid Feedback document.");
  const comments = value.comments.map(readComment);
  if (new Set(comments.map(comment => comment.id)).size !== comments.length) throw new FeedbackInputError("Duplicate Feedback comment id.");
  return { format: "hypit.feedback", comments };
}

export function readFeedbackEdit(input: unknown): FeedbackEdit {
  const kind = (input as Partial<FeedbackEdit> | null | undefined)?.kind;
  if (kind === "add") {
    const value = record(input, ["kind", "at", "text"], "Feedback add", ["marks"]);
    const rawMarks = value.marks === undefined ? undefined : readMarks(value.marks, true);
    const marks = rawMarks !== undefined && rawMarks.length > 0 ? rawMarks : undefined;
    const text = commentText(value.text);
    assertCommentHasContent(text, marks);
    return {
      kind,
      at: time(value.at),
      text,
      ...(marks === undefined ? {} : { marks }),
    };
  }
  if (kind === "update") {
    const value = record(input, ["kind", "before", "text", "resolved"], "Feedback update", ["marks"]);
    const before = readComment(value.before);
    const marks = value.marks === undefined ? undefined : readMarks(value.marks, true);
    const effectiveMarks = marks === undefined ? before.marks : (marks.length > 0 ? marks : undefined);
    const text = commentText(value.text);
    assertCommentHasContent(text, effectiveMarks);
    return {
      kind,
      before,
      text,
      resolved: resolved(value.resolved),
      ...(marks === undefined ? {} : { marks }),
    };
  }
  const value = record(input, ["kind", "before"], "Feedback remove");
  if (kind !== "remove") throw new FeedbackInputError("Unknown Feedback edit.");
  return { kind, before: readComment(value.before) };
}
