const whitespaceOnly = /^[\p{White_Space}\u200b\ufeff]+$/u;
const openingPunctuation = /^[\p{Ps}\p{Pi}¿¡¥€£₩₹]+$/u;
const closingOrMidPunctuation = /^[\p{Pe}\p{Pf}\p{Po}\p{Pd}ぁぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶー々]+$/u;
const sentenceEndPunctuation = /[.!?。！？…]+[\p{Pe}\p{Pf}"'”’」』）)】》〉]*$/u;
const clauseBreakPunctuation = /[,;:，、；：—–]+[\p{Pe}\p{Pf}"'”’」』）)】》〉]*$/u;
const cjkNoSpaceScript = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const spaceDelimitedWordScript = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Hangul}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Devanagari}\p{Number}]/u;
const wideVisualChar = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff01-\uff60\uffe0-\uffe6\p{Extended_Pictographic}]/u;
const zeroWidthChar = /[\p{Mn}\p{Me}\p{Cf}]/u;
const trailingSoftPunctuation = /([，、,。])([\p{Pe}\p{Pf}”’」』）)】》〉]*)$/u;

export function isOpeningPunctuation(value: string): boolean {
  return openingPunctuation.test(value);
}

export function isClosingOrFollowingPunctuation(value: string): boolean {
  return closingOrMidPunctuation.test(value);
}

export function hasSentenceEndPunctuation(value: string): boolean {
  return sentenceEndPunctuation.test(value);
}

export function hasClauseBreakPunctuation(value: string): boolean {
  return clauseBreakPunctuation.test(value);
}

export function isCjkNoSpaceText(value: string): boolean {
  return cjkNoSpaceScript.test(value);
}

export function isSpaceDelimitedText(value: string): boolean {
  return spaceDelimitedWordScript.test(value);
}

/**
 * Strip soft trailing punctuation (comma / CJK period) while preserving question/exclamation marks.
 * Commonly used for clean short-form captions.
 */
export function stripTrailingSoftPunctuation(value: string): string {
  return value.replace(trailingSoftPunctuation, "$2");
}

/**
 * Estimate visual width in half-width columns:
 * East Asian wide glyphs (CJK, Hangul, Kana, fullwidth punctuation, emoji) = 2,
 * Latin/digits/ASCII/spaces = 1, combining marks / format controls = 0.
 */
export function visualColumnWidth(value: string, language?: string): number {
  let width = 0;
  for (const grapheme of graphemeSegments(value, language)) {
    if (grapheme === "\n" || grapheme === "\r") continue;
    if (wideVisualChar.test(grapheme)) width += 2;
    else if (!zeroWidthChar.test(grapheme)) width += 1;
  }
  return width;
}

/**
 * Infer natural separator between two adjacent caption tokens when separatorBefore is not authored.
 * - No space after opening punctuation or before closing/sentence punctuation.
 * - No space around CJK non-space scripts (including mixed CJK+Latin such as "AI模型" or "2026年").
 * - Single space between space-delimited words (English, Korean eojeols, Cyrillic, etc.).
 */
export function inferCaptionSeparator(previous: string, next: string): "" | " " {
  if (previous === "" || next === "") return "";
  const prevEnd = graphemeSegments(previous).at(-1) ?? "";
  const nextStart = graphemeSegments(next)[0] ?? "";
  if (isOpeningPunctuation(prevEnd)) return "";
  if (isClosingOrFollowingPunctuation(nextStart) && !isOpeningPunctuation(nextStart)) return "";
  if (isCjkNoSpaceText(prevEnd) || isCjkNoSpaceText(nextStart)) return "";
  return " ";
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
