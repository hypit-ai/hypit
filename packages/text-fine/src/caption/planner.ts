import {
  compareExactTemporalValues as compare,
  exactTemporalRational,
  exactTemporalValue,
  rational,
  subtractExactTemporalValues as subtract,
  type ExactTemporalValue,
} from "@hypit/temporal/algebra";
import {
  graphemeSegments,
  hasClauseBreakPunctuation,
  hasSentenceEndPunctuation,
  inferCaptionSeparator,
  isClosingOrFollowingPunctuation,
  isOpeningPunctuation,
  isSpaceDelimitedText,
  stripTrailingSoftPunctuation,
  visualColumnWidth,
} from "../multilingual.js";
import { captionPartsForRuns, type CaptionAttribute, type CaptionPart } from "./content.js";
import type { CaptionSegmentTiming } from "./timing.js";

export type TimedCaptionInputTime = number | ExactTemporalValue;

export type TimedCaptionToken = {
  readonly id?: string;
  readonly text: string;
  readonly start: TimedCaptionInputTime;
  readonly end: TimedCaptionInputTime;
  /**
   * Explicit separator before this token (e.g. "" inside a Korean eojeol, " " between words, "\n" for a forced line break).
   * Omit to infer naturally from adjacent scripts and punctuation.
   */
  readonly separatorBefore?: string;
  readonly attributes?: readonly CaptionAttribute[];
  /** Force starting a new Cue at this token. */
  readonly breakCueBefore?: boolean;
};

export type PlanCaptionCuesOptions = {
  readonly documentId?: string;
  readonly role?: string;
  readonly language?: string;
  /** Maximum visual columns per line (CJK/Hangul/Kana/emoji = 2, Latin/digit/space = 1). Defaults to 28 (~14 CJK chars). */
  readonly maxColumnsPerLine?: number;
  /** Maximum explicit lines per Cue. Defaults to 1 (single-line captions). */
  readonly maxLines?: number;
  /** Start a new Cue when silence between consecutive tokens is at least this many seconds. Defaults to 0.45. */
  readonly maxPauseSec?: number;
  /** Maximum Cue duration in seconds before splitting. Defaults to 5.0. */
  readonly maxCueDurationSec?: number;
  /** Start a new Cue after sentence-ending punctuation (.!?。！？…). Defaults to true. */
  readonly breakOnSentenceEnd?: boolean;
  /** Start a new Cue after clause punctuation (,;，、；：) once line utilization reaches this ratio (0..1). Defaults to 0.65. */
  readonly breakOnClauseRatio?: number;
  /** Strip soft trailing comma/CJK period from the end of each Cue (keeps ? and !). Defaults to false. */
  readonly stripTrailingPunctuation?: boolean;
  /** Close micro-gaps between adjacent Cues up to this many seconds to avoid visual flicker. Defaults to 0. */
  readonly bridgeGapSec?: number;
};

export type PlannedCaptionToken = {
  readonly id: string;
  readonly text: string;
  readonly start: ExactTemporalValue;
  readonly end: ExactTemporalValue;
  readonly separatorBefore: string;
  readonly attributes: readonly CaptionAttribute[];
};

export type PlannedCaptionCue = {
  readonly id: string;
  readonly cueId: string;
  readonly documentId: string;
  readonly role: string;
  readonly start: ExactTemporalValue;
  readonly end: ExactTemporalValue;
  readonly duration: ExactTemporalValue;
  readonly lineCount: number;
  readonly text: string;
  readonly parts: readonly CaptionPart[];
  readonly timings: Readonly<Record<string, CaptionSegmentTiming>>;
  readonly tokens: readonly PlannedCaptionToken[];
};

const leadingWhitespace = /^([\p{White_Space}\u200b\ufeff]+)/u;
const trailingWhitespace = /([\p{White_Space}\u200b\ufeff]+)$/u;
const lineBreakPattern = /\r\n|[\r\n\v\f\u0085\u2028\u2029]/u;

export function captionExactTime(value: TimedCaptionInputTime, label: string): ExactTemporalValue {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) throw new Error(`${label} requires a non-negative finite number of seconds.`);
    const millis = Math.round(value * 1000);
    return exactTemporalValue(rational(BigInt(millis), 1000n));
  }
  return value;
}

function exactSeconds(value: ExactTemporalValue): number {
  const { numerator, denominator } = exactTemporalRational(value);
  return Number(numerator) / Number(denominator);
}

type NormalizedToken = {
  readonly id: string;
  text: string;
  readonly start: ExactTemporalValue;
  readonly end: ExactTemporalValue;
  separatorBefore: string;
  readonly attributes: readonly CaptionAttribute[];
  readonly breakCueBefore: boolean;
};

type TokenCluster = {
  readonly tokens: NormalizedToken[];
  separatorBefore: string;
  readonly breakCueBefore: boolean;
  readonly start: ExactTemporalValue;
  end: ExactTemporalValue;
  width: number;
  endsSentence: boolean;
  endsClause: boolean;
};

function shouldFuseWithPrevious(previous: NormalizedToken, current: NormalizedToken): boolean {
  if (current.breakCueBefore) return false;
  if (current.separatorBefore !== "") return false;
  const prevEnd = graphemeSegments(previous.text).at(-1) ?? "";
  const currStart = graphemeSegments(current.text)[0] ?? "";
  if (prevEnd === "" || currStart === "") return false;
  // Kinsoku: opening punctuation stays attached to the following token; closing/sentence/small-kana stays attached to the previous token.
  if (isOpeningPunctuation(prevEnd)) return true;
  if (isClosingOrFollowingPunctuation(currStart) && !isOpeningPunctuation(currStart)) return true;
  // Keep space-delimited word scripts intact across zero-separator splits (e.g. Korean stem+particle inside one eojeol, English contractions).
  if (isSpaceDelimitedText(prevEnd) && isSpaceDelimitedText(currStart)) return true;
  return false;
}

function clusterText(cluster: TokenCluster): string {
  return cluster.tokens.map((token, index) => (index === 0 ? "" : token.separatorBefore) + token.text).join("");
}

function recomputeClusterMetrics(cluster: TokenCluster, language?: string): void {
  const full = clusterText(cluster);
  cluster.width = visualColumnWidth(full, language);
  cluster.endsSentence = hasSentenceEndPunctuation(full);
  cluster.endsClause = !cluster.endsSentence && hasClauseBreakPunctuation(full);
}

function lineVisualWidth(clusters: readonly TokenCluster[], from: number, toExclusive: number, language?: string): number {
  let width = 0;
  for (let index = from; index < toExclusive; index += 1) {
    const cluster = clusters[index]!;
    if (index > from) width += visualColumnWidth(cluster.separatorBefore, language);
    width += cluster.width;
  }
  return width;
}

function insertBalancedLineBreaks(
  clusters: readonly TokenCluster[],
  maxColumnsPerLine: number,
  maxLines: number,
  language?: string,
): number {
  if (clusters.length === 0) return 1;
  // Respect any author-provided explicit line breaks first.
  const explicitBreaks = clusters.slice(1).filter(cluster => lineBreakPattern.test(cluster.separatorBefore)).length;
  if (explicitBreaks > 0 || maxLines <= 1 || clusters.length === 1) {
    return explicitBreaks + 1;
  }
  const singleLineWidth = lineVisualWidth(clusters, 0, clusters.length, language);
  if (singleLineWidth <= maxColumnsPerLine) return 1;

  const targetLines = Math.min(maxLines, Math.max(2, Math.ceil(singleLineWidth / maxColumnsPerLine)));
  if (targetLines === 2) {
    let bestSplit = 1;
    let bestScore = Infinity;
    for (let split = 1; split < clusters.length; split += 1) {
      const leftWidth = lineVisualWidth(clusters, 0, split, language);
      const rightWidth = lineVisualWidth(clusters, split, clusters.length, language);
      const overflow = Math.max(0, leftWidth - maxColumnsPerLine) + Math.max(0, rightWidth - maxColumnsPerLine);
      const imbalance = Math.abs(leftWidth - rightWidth);
      const clauseBonus = clusters[split - 1]!.endsClause || clusters[split - 1]!.endsSentence ? -2.5 : 0;
      const score = overflow * 100 + imbalance + clauseBonus;
      if (score < bestScore) {
        bestScore = score;
        bestSplit = split;
      }
    }
    clusters[bestSplit]!.separatorBefore = "\n";
    clusters[bestSplit]!.tokens[0]!.separatorBefore = "\n";
    return 2;
  }

  // Balanced dynamic programming for 3+ lines.
  const n = clusters.length;
  const targetWidth = singleLineWidth / targetLines;
  const dp: number[][] = Array.from({ length: targetLines + 1 }, () => Array(n + 1).fill(Infinity));
  const prev: number[][] = Array.from({ length: targetLines + 1 }, () => Array(n + 1).fill(0));
  dp[0]![0] = 0;
  for (let line = 1; line <= targetLines; line += 1) {
    for (let end = line; end <= n; end += 1) {
      for (let start = line - 1; start < end; start += 1) {
        const base = dp[line - 1]![start]!;
        if (!Number.isFinite(base)) continue;
        const width = lineVisualWidth(clusters, start, end, language);
        const overflow = Math.max(0, width - maxColumnsPerLine);
        const delta = width - targetWidth;
        const clauseBonus = end < n && (clusters[end - 1]!.endsClause || clusters[end - 1]!.endsSentence) ? -4 : 0;
        const cost = base + overflow * overflow * 100 + delta * delta + clauseBonus;
        if (cost < dp[line]![end]!) {
          dp[line]![end] = cost;
          prev[line]![end] = start;
        }
      }
    }
  }
  const splits: number[] = [];
  let cursor = n;
  for (let line = targetLines; line >= 2; line -= 1) {
    const start = prev[line]![cursor]!;
    if (start > 0 && start < n) splits.push(start);
    cursor = start;
  }
  for (const split of splits) {
    clusters[split]!.separatorBefore = "\n";
    clusters[split]!.tokens[0]!.separatorBefore = "\n";
  }
  return splits.length + 1;
}

/**
 * Plan a stream of multilingual timed tokens into explicit Cues with language-aware clustering:
 * - Preserves Korean eojeols and space-delimited words when split into zero-separator sub-tokens.
 * - Enforces CJK opening/closing punctuation kinsoku across Cue and line boundaries.
 * - Budgets line length by East Asian visual column width instead of space-delimited word counts.
 */
export function planCaptionCues(
  tokens: readonly TimedCaptionToken[],
  options: PlanCaptionCuesOptions = {},
): readonly PlannedCaptionCue[] {
  const {
    documentId = "caption",
    role = "caption",
    language,
    maxColumnsPerLine = 28,
    maxLines = 1,
    maxPauseSec = 0.45,
    maxCueDurationSec = 5.0,
    breakOnSentenceEnd = true,
    breakOnClauseRatio = 0.65,
    stripTrailingPunctuation = false,
    bridgeGapSec = 0,
  } = options;

  if (!Number.isFinite(maxColumnsPerLine) || maxColumnsPerLine < 2) {
    throw new Error("Caption planner maxColumnsPerLine must be at least 2.");
  }
  if (!Number.isSafeInteger(maxLines) || maxLines < 1) {
    throw new Error("Caption planner maxLines must be a positive integer.");
  }

  const normalized: NormalizedToken[] = [];
  let carriedSpace = "";
  for (const [index, raw] of tokens.entries()) {
    const label = `Caption token ${index + 1}`;
    const start = captionExactTime(raw.start, `${label} start`);
    const end = captionExactTime(raw.end, `${label} end`);
    if (compare(start, end) >= 0) throw new Error(`${label} requires end > start.`);
    const leadMatch = leadingWhitespace.exec(raw.text);
    const trailMatch = trailingWhitespace.exec(raw.text);
    const trimmed = raw.text.trim();
    if (trimmed === "") {
      carriedSpace += raw.text;
      continue;
    }
    const previous = normalized.at(-1);
    let separatorBefore: string;
    if (raw.separatorBefore !== undefined) {
      separatorBefore = raw.separatorBefore;
    } else if (previous === undefined) {
      separatorBefore = "";
    } else if (carriedSpace !== "" || leadMatch !== null) {
      separatorBefore = carriedSpace + (leadMatch?.[1] ?? "");
    } else {
      separatorBefore = inferCaptionSeparator(previous.text, trimmed);
    }
    carriedSpace = trailMatch?.[1] ?? "";
    normalized.push({
      id: raw.id ?? `u${normalized.length + 1}`,
      text: trimmed,
      start,
      end,
      separatorBefore,
      attributes: raw.attributes ?? [],
      breakCueBefore: raw.breakCueBefore === true,
    });
  }
  if (normalized.length === 0) return [];

  // Group adjacent tokens into unbreakable clusters (Korean eojeol sub-tokens, CJK kinsoku punctuation, English words).
  const clusters: TokenCluster[] = [];
  for (const token of normalized) {
    const previousCluster = clusters.at(-1);
    const previousToken = previousCluster?.tokens.at(-1);
    if (previousCluster !== undefined && previousToken !== undefined && shouldFuseWithPrevious(previousToken, token)) {
      previousCluster.tokens.push(token);
      if (compare(token.end, previousCluster.end) > 0) previousCluster.end = token.end;
      recomputeClusterMetrics(previousCluster, language);
    } else {
      const cluster: TokenCluster = {
        tokens: [token],
        separatorBefore: previousCluster === undefined ? "" : token.separatorBefore,
        breakCueBefore: token.breakCueBefore,
        start: token.start,
        end: token.end,
        width: 0,
        endsSentence: false,
        endsClause: false,
      };
      recomputeClusterMetrics(cluster, language);
      clusters.push(cluster);
    }
  }

  const maxCueColumns = maxColumnsPerLine * maxLines;
  const groups: TokenCluster[][] = [];
  let current: TokenCluster[] = [];
  let currentWidth = 0;

  const flush = () => {
    if (current.length === 0) return;
    groups.push(current);
    current = [];
    currentWidth = 0;
  };

  for (const cluster of clusters) {
    if (current.length === 0) {
      cluster.separatorBefore = "";
      cluster.tokens[0]!.separatorBefore = "";
      current.push(cluster);
      currentWidth = cluster.width;
      continue;
    }
    const previous = current.at(-1)!;
    const gapSec = exactSeconds(cluster.start) - exactSeconds(previous.end);
    const nextDurationSec = exactSeconds(cluster.end) - exactSeconds(current[0]!.start);
    const sepWidth = lineBreakPattern.test(cluster.separatorBefore) ? 0 : visualColumnWidth(cluster.separatorBefore, language);
    const nextWidth = currentWidth + sepWidth + cluster.width;

    const shouldBreak =
      cluster.breakCueBefore
      || (maxPauseSec >= 0 && gapSec >= maxPauseSec)
      || (breakOnSentenceEnd && previous.endsSentence)
      || (previous.endsClause && currentWidth >= maxCueColumns * breakOnClauseRatio)
      || (maxCueDurationSec > 0 && nextDurationSec > maxCueDurationSec)
      || nextWidth > maxCueColumns;

    if (shouldBreak) {
      flush();
      cluster.separatorBefore = "";
      cluster.tokens[0]!.separatorBefore = "";
      current.push(cluster);
      currentWidth = cluster.width;
    } else {
      current.push(cluster);
      currentWidth = nextWidth;
    }
  }
  flush();

  const planned: PlannedCaptionCue[] = groups.map((cueClusters, cueIndex) => {
    // Optionally strip soft trailing punctuation (comma / CJK period) from the cue's final token.
    if (stripTrailingPunctuation) {
      const lastCluster = cueClusters.at(-1)!;
      const lastToken = lastCluster.tokens.at(-1)!;
      const stripped = stripTrailingSoftPunctuation(lastToken.text);
      if (stripped !== "") {
        lastToken.text = stripped;
        recomputeClusterMetrics(lastCluster, language);
      } else if (lastCluster.tokens.length > 1) {
        lastCluster.tokens.pop();
        recomputeClusterMetrics(lastCluster, language);
      }
    }

    const lineCount = insertBalancedLineBreaks(cueClusters, maxColumnsPerLine, maxLines, language);
    const cueTokens: PlannedCaptionToken[] = cueClusters.flatMap((cluster, clusterIndex) =>
      cluster.tokens.map((token, tokenIndex) => ({
        id: token.id,
        text: token.text,
        start: token.start,
        end: token.end,
        separatorBefore: clusterIndex === 0 && tokenIndex === 0 ? "" : token.separatorBefore,
        attributes: token.attributes,
      })),
    );

    const start = cueTokens[0]!.start;
    let end = cueTokens[0]!.end;
    for (const token of cueTokens) {
      if (compare(token.end, end) > 0) end = token.end;
    }
    const id = `cue-${cueIndex + 1}`;
    const cueId = `${documentId}:cue:${cueIndex + 1}`;
    return {
      id,
      cueId,
      documentId,
      role,
      start,
      end,
      duration: subtract(end, start),
      lineCount,
      text: cueTokens.map(token => token.separatorBefore + token.text).join(""),
      parts: [],
      timings: {},
      tokens: cueTokens,
    };
  });

  // Optionally bridge tiny gaps between adjacent cues without overlap.
  const bridged = planned.map((cue, index) => {
    const next = planned[index + 1];
    let end = cue.end;
    if (next !== undefined && bridgeGapSec > 0) {
      const gap = exactSeconds(next.start) - exactSeconds(cue.end);
      if (gap > 0 && gap <= bridgeGapSec) end = next.start;
    }
    const duration = subtract(end, cue.start);
    const timings: Record<string, CaptionSegmentTiming> = {};
    const parts: CaptionPart[] = cue.tokens.flatMap(token => {
      const segmentId = `${documentId}:unit:${token.id}`;
      timings[segmentId] = {
        start: subtract(token.start, cue.start),
        end: subtract(token.end, cue.start),
      };
      return captionPartsForRuns(
        [{ text: token.separatorBefore + token.text, ...(token.attributes.length === 0 ? {} : { attributes: token.attributes }) }],
        segmentId,
      );
    });
    return {
      ...cue,
      end,
      duration,
      parts,
      timings,
    };
  });

  return bridged;
}
