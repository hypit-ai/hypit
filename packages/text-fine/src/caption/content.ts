import { validateCaptionSegmentTime, type CaptionSegmentTiming } from "./timing.js";

const whitespace = /[\p{White_Space}\u200b\ufeff]/u;
const onlyWhitespace = /^[\p{White_Space}\u200b\ufeff]+$/u;
const whitespaceParts = /([\p{White_Space}\u200b\ufeff]+)/u;

export type CaptionAttribute = {
  readonly name: string;
  readonly value: string | number | boolean;
};

export type CaptionPart = {
  readonly text: string;
  readonly segment?: string;
  readonly attributes?: readonly CaptionAttribute[];
};

export type CaptionSegment = {
  readonly id: string;
  readonly start: number;
  end: number;
  readonly from: number;
  readonly timing: CaptionSegmentTiming | undefined;
};

export type CaptionContentDocument = {
  readonly cueId: string;
  readonly documentId: string;
  readonly role: string;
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
  runs: readonly { readonly text: string; readonly attributes?: readonly CaptionAttribute[] | undefined }[],
  segment: string,
): CaptionPart[] {
  return runs.flatMap(({ text, attributes }) => text.split(whitespaceParts).filter(Boolean).map(chunk => ({
    text: chunk,
    ...(onlyWhitespace.test(chunk) ? {} : { segment }),
    ...(attributes === undefined ? {} : { attributes }),
  })));
}

export function captionText(parts: readonly { readonly text: string }[]): string {
  return parts.map(part => part.text).join("");
}

export function readCaptionContent(caption: unknown, label: string): {
  readonly parts: CaptionPart[];
  readonly segments: CaptionSegment[];
} {
  if (!record(caption) || Object.keys(caption).some(key => !["cueId", "documentId", "role", "parts", "timings"].includes(key))
    || typeof caption.cueId !== "string" || typeof caption.documentId !== "string" || typeof caption.role !== "string"
    || !Array.isArray(caption.parts) || !record(caption.timings)) {
    throw new Error(`${label} requires Caption text parts and a timing map.`);
  }

  const segments: CaptionSegment[] = [];
  const ids = new Set<string>();
  const timings = caption.timings as Record<string, CaptionSegmentTiming>;
  for (const [index, part] of caption.parts.entries()) {
    const subject = `${label} text part ${index + 1}`;
    if (!record(part) || !Object.keys(part).every(key => ["text", "attributes", "segment"].includes(key))
      || typeof part.text !== "string" || part.text === ""
      || (part.attributes !== undefined && (!Array.isArray(part.attributes) || !part.attributes.every(attribute =>
        record(attribute) && Object.keys(attribute).length === 2 && typeof attribute.name === "string"
        && (["string", "boolean"].includes(typeof attribute.value)
          || (typeof attribute.value === "number" && Number.isFinite(attribute.value))))))) {
      throw new Error(`${subject} requires literal text and valid attributes.`);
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

/** Preserve the attributes of untouched text and assign replacements to the same edited segment. */
export function editCaptionParts(parts: readonly CaptionPart[], segment: string, edit: unknown): CaptionPart[] {
  if (!record(edit) || edit.before !== captionText(parts) || !Array.isArray(edit.replacements)) {
    throw new Error(`Caption segment ${segment} has changed.`);
  }
  let runs: { readonly text: string; readonly attributes?: readonly CaptionAttribute[] | undefined }[] = [...parts];
  for (const replacement of edit.replacements) {
    if (!record(replacement)) throw new Error("Caption text replacement is invalid.");
    const { start, end, text } = replacement;
    const length = runs.reduce((total, run) => total + run.text.length, 0);
    if (typeof start !== "number" || typeof end !== "number" || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
      || start < 0 || end < start || end > length || typeof text !== "string") {
      throw new Error("Caption text replacement is invalid.");
    }
    const leading: { readonly text: string; readonly attributes?: readonly CaptionAttribute[] | undefined }[] = [];
    const trailing: { readonly text: string; readonly attributes?: readonly CaptionAttribute[] | undefined }[] = [];
    let position = 0;
    for (const run of runs) {
      const next = position + run.text.length;
      if (position < start) leading.push({ ...run, text: run.text.slice(0, start - position) });
      if (next > end) trailing.push({ ...run, text: run.text.slice(Math.max(0, end - position)) });
      position = next;
    }
    const attributes = leading.at(-1)?.attributes ?? trailing[0]?.attributes;
    runs = [...leading, ...(text === "" ? [] : [{ text, attributes }]), ...trailing];
  }
  return captionPartsForRuns(runs, segment);
}
