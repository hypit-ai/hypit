const whitespaceOnly = /^[\p{White_Space}\u200b\ufeff]+$/u;
const openingPunctuation = /^[\p{Ps}\p{Pi}¿¡¥€£₩₹]+$/u;

function isOpeningPunctuation(value: string): boolean {
  return openingPunctuation.test(value);
}

/**
 * Segment text into linguistic words with directional punctuation attachment:
 * - Opening brackets/quotes (and quotes preceded by whitespace) attach to the following word.
 * - Closing/sentence punctuation attaches to the preceding word.
 */
export function wordSegments(value: string, language?: string): readonly string[] {
  const segments = [...new Intl.Segmenter(language ?? "und", { granularity: "word" }).segment(value)];
  const result: string[] = [];
  let pending = "";
  let hadLeadingSpace = false;
  for (const segment of segments) {
    const chunk = segment.segment;
    if (whitespaceOnly.test(chunk)) {
      pending += chunk;
      hadLeadingSpace = true;
    } else if (segment.isWordLike) {
      result.push(`${pending}${chunk}`);
      pending = "";
      hadLeadingSpace = false;
    } else if (isOpeningPunctuation(chunk) || (hadLeadingSpace && (chunk === "\"" || chunk === "'"))) {
      pending += chunk;
      hadLeadingSpace = false;
    } else if (result.length === 0) {
      pending += chunk;
      hadLeadingSpace = false;
    } else {
      result[result.length - 1] += `${pending}${chunk}`;
      pending = "";
      hadLeadingSpace = false;
    }
  }
  if (pending.length > 0) {
    if (result.length === 0) result.push(pending);
    else result[result.length - 1] += pending;
  }
  return result;
}

/** Segment text into extended grapheme clusters using the authored typography language when present. */
export function graphemeSegments(value: string, language?: string): readonly string[] {
  return [...new Intl.Segmenter(language ?? "und", { granularity: "grapheme" }).segment(value)]
    .map((segment) => segment.segment);
}
