import { validateCaptionSegmentTime, type CaptionSegmentTiming } from "./timing.js";

const whitespace = /[\p{White_Space}\u200b\ufeff]/u;
const onlyWhitespace = /^[\p{White_Space}\u200b\ufeff]+$/u;
const whitespaceParts = /([\p{White_Space}\u200b\ufeff]+)/u;

export type CaptionPart = {
  readonly text: string;
  readonly segment?: string;
};

export type CaptionSegment = {
  readonly id: string;
  readonly start: number;
  end: number;
  readonly from: number;
  readonly timing: CaptionSegmentTiming | undefined;
};

export type CaptionContentDocument = {
  parts: CaptionPart[];
  timings: Record<string, CaptionSegmentTiming>;
};

export type CaptionTextEdit = {
  readonly before: string;
  readonly replacements: readonly {
    readonly start: number;
    readonly end: number;
    readonly text: string;
  }[];
};

export function isCaptionSeparator(value: unknown): value is string {
  return typeof value === "string" && (value === "" || onlyWhitespace.test(value));
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function captionPartsForRuns(
  runs: readonly { readonly text: string }[],
  segment: string,
): CaptionPart[] {
  return runs.flatMap(({ text }) => text.split(whitespaceParts).filter(Boolean).map(chunk => ({
    text: chunk,
    ...(onlyWhitespace.test(chunk) ? {} : { segment }),
  })));
}

export function captionText(parts: readonly { readonly text: string }[]): string {
  return parts.map(part => part.text).join("");
}

export function readCaptionContent(caption: unknown, label: string): {
  readonly parts: CaptionPart[];
  readonly segments: CaptionSegment[];
} {
  if (!record(caption) || Object.keys(caption).some(key => !["parts", "timings"].includes(key))
    || !Array.isArray(caption.parts) || !record(caption.timings)) {
    throw new Error(`${label} requires Caption text parts and a timing map.`);
  }

  const segments: CaptionSegment[] = [];
  const ids = new Set<string>();
  const timings = caption.timings as Record<string, CaptionSegmentTiming>;
  for (const [index, part] of caption.parts.entries()) {
    const subject = `${label} text part ${index + 1}`;
    if (!record(part) || !Object.keys(part).every(key => ["text", "segment"].includes(key))
      || typeof part.text !== "string" || part.text === "") {
      throw new Error(`${subject} requires literal text.`);
    }
    if (part.segment === undefined) {
      if (!onlyWhitespace.test(part.text)) throw new Error(`${subject} requires a segment identity for visible text.`);
      continue;
    }
    const id = part.segment;
    if (typeof id !== "string" || id === "" || whitespace.test(part.text)) {
      throw new Error(`${subject} requires a segment identity and text without whitespace.`);
    }
    const previous = segments.at(-1);
    if (previous?.id === id) {
      previous.end = index + 1;
    } else {
      if (ids.has(id)) throw new Error(`${subject} interrupts Caption segment ${id}.`);
      ids.add(id);
      segments.push({ id, start: index, end: index + 1, from: previous?.end ?? 0,
        timing: Object.hasOwn(timings, id) ? timings[id] : undefined });
    }
  }
  if (segments.length === 0) throw new Error(`${label} requires at least one segment of visible text.`);
  for (const [id, timing] of Object.entries(timings)) {
    if (!ids.has(id)) throw new Error(`${label} has timing for unknown Caption segment ${id}.`);
    validateCaptionSegmentTime(timing, `${label} segment ${id}`);
  }
  return { parts: caption.parts as CaptionPart[], segments };
}

/** Apply text replacements to one edited caption segment. */
export function editCaptionParts(parts: readonly CaptionPart[], segment: string, edit: unknown): CaptionPart[] {
  if (!record(edit) || edit.before !== captionText(parts) || !Array.isArray(edit.replacements)) {
    throw new Error(`Caption segment ${segment} has changed.`);
  }
  let runs: { readonly text: string }[] = [...parts];
  for (const replacement of edit.replacements) {
    if (!record(replacement)) throw new Error("Caption text replacement is invalid.");
    const { start, end, text } = replacement;
    const length = runs.reduce((total, run) => total + run.text.length, 0);
    if (typeof start !== "number" || typeof end !== "number" || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
      || start < 0 || end < start || end > length || typeof text !== "string") {
      throw new Error("Caption text replacement is invalid.");
    }
    const leading: { readonly text: string }[] = [];
    const trailing: { readonly text: string }[] = [];
    let position = 0;
    for (const run of runs) {
      const next = position + run.text.length;
      if (position < start) leading.push({ text: run.text.slice(0, start - position) });
      if (next > end) trailing.push({ text: run.text.slice(Math.max(0, end - position)) });
      position = next;
    }
    runs = [...leading, ...(text === "" ? [] : [{ text }]), ...trailing];
  }
  return captionPartsForRuns(runs, segment);
}
