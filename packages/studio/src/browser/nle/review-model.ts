import type { FeedbackComment, FeedbackMark, FeedbackPointTuple } from "@hypit/project/comments";
import { compareExactTemporalValues, type ExactTemporalValue } from "@hypit/temporal/algebra";

export type ReviewFilter = "all" | "open" | "done";
export type ReviewAnnotationTool = "select" | "path" | "box" | "arrow" | "text";

export const DEFAULT_REVIEW_MARK_COLOR = "#e83f5f";
export const DEFAULT_REVIEW_TEXT_SIZE = 0.032;
export const MIN_REVIEW_TEXT_SIZE = 0.014;
export const MAX_REVIEW_TEXT_SIZE = 0.16;

export const REVIEW_COLOR_PRESETS = [
  "#e83f5f",
  "#f59e0b",
  "#22c55e",
  "#38bdf8",
  "#a855f7",
  "#ffffff",
] as const;

export type IndexedReviewComment = {
  readonly comment: FeedbackComment;
  readonly number: number;
  readonly frame: number;
};

export type ReviewInteractionState =
  | {
      readonly kind: "review";
      readonly selectedId: string | undefined;
      readonly hoveredId: string | undefined;
    }
  | {
      readonly kind: "compose";
      readonly anchor: ExactTemporalValue;
      readonly anchorFrame: number;
      readonly tool: ReviewAnnotationTool;
      readonly marks: readonly FeedbackMark[];
      readonly selectedMark: number | undefined;
      readonly hoveredMark: number | undefined;
      readonly text: string;
    }
  | {
      readonly kind: "edit";
      readonly target: FeedbackComment;
      readonly targetFrame: number;
      readonly tool: ReviewAnnotationTool;
      readonly marks: readonly FeedbackMark[];
      readonly selectedMark: number | undefined;
      readonly hoveredMark: number | undefined;
      readonly text: string;
    };

export const initialReviewState: ReviewInteractionState = {
  kind: "review",
  selectedId: undefined,
  hoveredId: undefined,
};

export function resolveMarkColor(mark: FeedbackMark): string {
  return mark.color ?? DEFAULT_REVIEW_MARK_COLOR;
}

/** WCAG relative luminance check so text callouts always pick readable light/dark ink. */
export function isLightHex(hex: string): boolean {
  const clean = hex.replace(/^#/, "");
  if (!/^[0-9a-f]{6}$/i.test(clean)) return false;
  const channel = (offset: number) => {
    const s = Number.parseInt(clean.slice(offset, offset + 2), 16) / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
  return luminance > 0.34;
}

export function withOptionalMarkColor<T extends FeedbackMark>(mark: T, color: string): T {
  const normalized = color.trim().toLowerCase();
  if (normalized === DEFAULT_REVIEW_MARK_COLOR) {
    const { color: _omitted, ...rest } = mark;
    return rest as T;
  }
  return { ...mark, color: normalized };
}

/** Consistent review timecode (`mm:ss:ff`, switching to `hh:mm:ss:ff` at >= 1 hour). */
export function reviewTimecode(frame: number, fps: number, totalFrames?: number): string {
  const rate = Math.max(1, Math.round(fps));
  const value = Math.max(0, Math.round(frame));
  const seconds = Math.floor(value / rate);
  const hours = Math.floor(seconds / 3600);
  const showHours = hours > 0 || (totalFrames !== undefined && Math.floor(Math.max(0, Math.round(totalFrames)) / rate) >= 3600);
  const parts = showHours
    ? [hours, Math.floor(seconds / 60) % 60, seconds % 60, value % rate]
    : [Math.floor(seconds / 60), seconds % 60, value % rate];
  return parts.map(part => String(part).padStart(2, "0")).join(":");
}

/** Sort comments chronologically with stable tie-breaking and assign monotonic `#1..#N` numbers. */
export function indexReviewComments(
  comments: readonly FeedbackComment[],
  frameOf: (at: ExactTemporalValue) => number,
): readonly IndexedReviewComment[] {
  return comments
    .map((comment, originalIndex) => ({ comment, originalIndex }))
    .sort((left, right) => {
      const order = compareExactTemporalValues(left.comment.at, right.comment.at);
      return order !== 0 ? order : left.originalIndex - right.originalIndex;
    })
    .map(({ comment }, index) => ({
      comment,
      number: index + 1,
      frame: frameOf(comment.at),
    }));
}

export type MarkSummary = {
  readonly path: number;
  readonly box: number;
  readonly arrow: number;
  readonly text: number;
  readonly total: number;
};

export function summarizeMarks(marks: readonly FeedbackMark[] | undefined): MarkSummary {
  if (marks === undefined || marks.length === 0) return { path: 0, box: 0, arrow: 0, text: 0, total: 0 };
  let path = 0;
  let box = 0;
  let arrow = 0;
  let text = 0;
  for (const mark of marks) {
    if (mark.kind === "path") path += 1;
    else if (mark.kind === "box") box += 1;
    else if (mark.kind === "arrow") arrow += 1;
    else text += 1;
  }
  return { path, box, arrow, text, total: marks.length };
}

/** Resolve primary preview label for a comment, falling back to canvas text marks when body is blank. */
export function commentPreviewText(
  comment: FeedbackComment,
  fallback: string,
): { readonly text: string; readonly fromCanvas: boolean } {
  if (comment.text.trim().length > 0) {
    return { text: comment.text, fromCanvas: false };
  }
  const firstTextMark = comment.marks?.find(
    (mark): mark is Extract<FeedbackMark, { kind: "text" }> => mark.kind === "text" && mark.text.trim().length > 0,
  );
  if (firstTextMark !== undefined) {
    return { text: firstTextMark.text, fromCanvas: true };
  }
  return { text: fallback, fromCanvas: true };
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function roundCoord(value: number): number {
  return Math.round(clamp01(value) * 10000) / 10000;
}

function perpendicularDistance(
  point: FeedbackPointTuple,
  start: FeedbackPointTuple,
  end: FeedbackPointTuple,
): number {
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq <= 1e-12) return Math.hypot(point[0] - start[0], point[1] - start[1]);
  const t = Math.max(0, Math.min(1, ((point[0] - start[0]) * dx + (point[1] - start[1]) * dy) / lengthSq));
  return Math.hypot(point[0] - (start[0] + t * dx), point[1] - (start[1] + t * dy));
}

function rdp(points: readonly FeedbackPointTuple[], epsilon: number): FeedbackPointTuple[] {
  if (points.length <= 2) return [...points];
  const first = points[0]!;
  const last = points[points.length - 1]!;
  let maxDist = -1;
  let splitIndex = 0;
  for (let index = 1; index < points.length - 1; index += 1) {
    const dist = perpendicularDistance(points[index]!, first, last);
    if (dist > maxDist) {
      maxDist = dist;
      splitIndex = index;
    }
  }
  if (maxDist > epsilon) {
    const left = rdp(points.slice(0, splitIndex + 1), epsilon);
    const right = rdp(points.slice(splitIndex), epsilon);
    return [...left.slice(0, -1), ...right];
  }
  return [first, last];
}

/** Ramer-Douglas-Peucker simplification for normalized freehand strokes. */
export function simplifyPathPoints(
  rawPoints: readonly FeedbackPointTuple[],
  epsilon = 0.0025,
  maxPoints = 180,
): readonly FeedbackPointTuple[] {
  const deduped: FeedbackPointTuple[] = [];
  for (const [rx, ry] of rawPoints) {
    const pt: FeedbackPointTuple = [roundCoord(rx), roundCoord(ry)];
    const prev = deduped.at(-1);
    if (prev === undefined || prev[0] !== pt[0] || prev[1] !== pt[1]) {
      deduped.push(pt);
    }
  }
  if (deduped.length < 2) return deduped;

  let currentEpsilon = epsilon;
  let simplified = rdp(deduped, currentEpsilon);
  while (simplified.length > maxPoints && currentEpsilon < 0.05) {
    currentEpsilon *= 1.5;
    simplified = rdp(deduped, currentEpsilon);
  }
  if (simplified.length > maxPoints) {
    const step = (simplified.length - 1) / (maxPoints - 1);
    simplified = Array.from({ length: maxPoints }, (_, index) => simplified[Math.round(index * step)]!);
  }
  const rounded = simplified.map(([x, y]) => [roundCoord(x), roundCoord(y)] as const);
  const [firstX, firstY] = rounded[0]!;
  if (rounded.every(([px, py]) => px === firstX && py === firstY)) {
    // Preserve the farthest point on tight closed loops so the stroke keeps non-zero span.
    let farthest = deduped[0]!;
    let maxDist = 0;
    for (const pt of deduped) {
      const dist = Math.hypot(pt[0] - firstX, pt[1] - firstY);
      if (dist > maxDist) {
        maxDist = dist;
        farthest = pt;
      }
    }
    if (maxDist > 0) return [rounded[0]!, farthest, rounded[rounded.length - 1]!];
  }
  return rounded;
}

/** Smooth quadratic Bézier SVG path through normalized points in pixel space. */
export function smoothSvgPath(points: readonly FeedbackPointTuple[], width: number, height: number): string {
  if (points.length === 0) return "";
  const px = (index: number) => points[index]![0] * width;
  const py = (index: number) => points[index]![1] * height;
  if (points.length === 1) return `M ${px(0)} ${py(0)}`;
  if (points.length === 2) return `M ${px(0)} ${py(0)} L ${px(1)} ${py(1)}`;

  let d = `M ${px(0)} ${py(0)}`;
  for (let index = 1; index < points.length - 1; index += 1) {
    const cx = px(index);
    const cy = py(index);
    const mx = (cx + px(index + 1)) / 2;
    const my = (cy + py(index + 1)) / 2;
    d += ` Q ${cx} ${cy} ${mx} ${my}`;
  }
  const last = points.length - 1;
  d += ` L ${px(last)} ${py(last)}`;
  return d;
}

export function pathBounds(points: readonly FeedbackPointTuple[]): {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
} {
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
}

export type ReviewScrubberCluster = {
  readonly key: string;
  readonly entries: readonly IndexedReviewComment[];
  readonly frame: number;
  readonly fraction: number;
  readonly openCount: number;
  readonly hasSelected: boolean;
  readonly hasHovered: boolean;
};

/** Cluster nearby comment markers on the review scrubber rail to avoid overlapping dots. */
export function clusterReviewMarkers(
  comments: readonly IndexedReviewComment[],
  endFrame: number,
  trackWidth: number,
  selectedId: string | undefined,
  hoveredId: string | undefined,
  minGapPx = 11,
): readonly ReviewScrubberCluster[] {
  if (comments.length === 0 || endFrame <= 0) return [];
  const width = Math.max(1, trackWidth);
  const groups: IndexedReviewComment[][] = [];
  let anchorX = -Infinity;

  for (const entry of comments) {
    const fraction = Math.max(0, Math.min(1, entry.frame / endFrame));
    const x = fraction * width;
    const current = groups.at(-1);
    if (current !== undefined && x - anchorX < minGapPx) {
      current.push(entry);
    } else {
      groups.push([entry]);
      anchorX = x;
    }
  }

  return groups.map(entries => {
    const selected = selectedId === undefined ? undefined : entries.find(entry => entry.comment.id === selectedId);
    const hovered = hoveredId === undefined ? undefined : entries.find(entry => entry.comment.id === hoveredId);
    const openCount = entries.filter(entry => !entry.comment.resolved).length;
    const representative = selected ?? hovered ?? entries.find(entry => !entry.comment.resolved) ?? entries[0]!;
    return {
      key: entries[0]!.comment.id,
      entries,
      frame: representative.frame,
      fraction: Math.max(0, Math.min(1, representative.frame / endFrame)),
      openCount,
      hasSelected: selected !== undefined,
      hasHovered: hovered !== undefined,
    };
  });
}

export function formatMarkCoordinate(mark: FeedbackMark): string {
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

function formatCommentBody(text: string): string {
  return text.length > 0 ? ` ${text.replace(/\r?\n/g, "\n  ")}` : "";
}

/** Format visible comments into concise plain text suitable for sharing with teammates, docs, or chat. */
export function formatCommentsForCopy(
  comments: readonly IndexedReviewComment[],
  fps: number,
  totalFrames: number,
): string {
  return comments.map(({ comment, number, frame }) => {
    const tc = reviewTimecode(frame, fps, totalFrames);
    const marks = comment.marks?.length ? ` [${comment.marks.map(formatMarkCoordinate).join(" ")}]` : "";
    return `#${number} [${tc}]${marks}${formatCommentBody(comment.text)}`;
  }).join("\n");
}

/**
 * Format a self-contained AI Agent prompt combining inline open comments (with stable IDs, timecodes,
 * and normalized canvas marks) with single-writer CLI resolution instructions (`hypit comments resolve <id>`).
 */
export function formatAgentReviewPrompt(input: {
  readonly header: string;
  readonly openComments: readonly IndexedReviewComment[];
  readonly fps: number;
  readonly totalFrames: number;
}): string {
  const lines = input.openComments.map(({ comment, number, frame }) => {
    const tc = reviewTimecode(frame, input.fps, input.totalFrames);
    const marks = comment.marks?.length ? ` [${comment.marks.map(formatMarkCoordinate).join(" ")}]` : "";
    return `- [${comment.id}] #${number} [${tc}]${marks}${formatCommentBody(comment.text)}`;
  });
  return lines.length === 0 ? input.header : `${input.header}\n\n${lines.join("\n")}`;
}
