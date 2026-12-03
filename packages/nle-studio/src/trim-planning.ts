import {
  applyNleTransaction,
  indexNleComposition,
  nleCompositionDuration,
  nleCompositionSourceMap,
  nleItemEnd,
  nleLinearTimeMapping,
  sliceNleCompositionTime,
  sliceNleProcessTime,
  sliceNleTimeMapping,
  type NleCommand,
  type NleComposition,
  type NleItem,
  type NleProject,
  type NleSourceTimeBounds,
  type NleTrack,
} from "@hypit/nle";
import {
  addExactTemporalValues,
  assertTemporalMapPieces,
  compareExactTemporalValues,
  exactTemporalZero,
  exactTemporalRational,
  sealLocalTemporalDomain,
  subtractExactTemporalValues,
  type ExactTemporalValue,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import { studioFrameTime, studioPointerTimeBase } from "./timeline-time.js";
import type { NleStudioTimeRange } from "./protocol.js";

type TrimEdge = "start" | "end";
const compare = compareExactTemporalValues;

function transitionOwnsEdge(composition: NleComposition, item: NleItem, edge: TrimEdge): boolean {
  return composition.transitions.some(value => (edge === "start" ? value.incoming : value.outgoing) === item.id);
}

/** First occupied time outward from each edge, using exact half-open Item windows. */
export function trimTrackNeighborLimits(track: NleTrack) {
  const windows = track.items.map(item => ({
    id: item.id, start: item.start, end: nleItemEnd(item), limits: {} as Partial<Record<TrimEdge, ExactTemporalValue>>,
  }));
  const sweep = (edge: TrimEdge, opposite: TrimEdge, direction: 1 | -1) => {
    const ordered = windows.toSorted((left, right) => direction * compare(left[edge], right[edge]));
    let at: ExactTemporalValue | undefined;
    let priorLimit: ExactTemporalValue | undefined;
    let runningLimit: ExactTemporalValue | undefined;
    for (const window of ordered) {
      const current = window[edge];
      if (at === undefined || compare(at, current) !== 0) {
        at = current;
        // Use only intervals whose corresponding edge lies strictly on the outward side.
        priorLimit = runningLimit;
      }
      if (priorLimit !== undefined) {
        window.limits[edge] = direction * compare(priorLimit, current) > 0 ? current : priorLimit;
      }
      const otherEdge = window[opposite];
      if (runningLimit === undefined || direction * compare(otherEdge, runningLimit) > 0) runningLimit = otherEdge;
    }
  };
  sweep("start", "end", 1);
  sweep("end", "start", -1);
  return new Map(windows.map(({ id, limits }) => [id, limits]));
}

export function assertOrdinaryTrim(composition: NleComposition, track: NleTrack, item: NleItem, edge: TrimEdge,
  at: ExactTemporalValue, neighbor: ExactTemporalValue | undefined): void {
  if (transitionOwnsEdge(composition, item, edge)) {
    throw new Error(`NLE Item ${item.id} ${edge} edge is controlled by its Transition.`);
  }
  if (neighbor !== undefined && (edge === "start" ? compare(at, neighbor) < 0 : compare(at, neighbor) > 0)) {
    throw new Error(`NLE Item ${item.id} ${edge} edge reaches another Item on Track ${track.id}.`);
  }
}

export function prepareOrdinaryTrims(
  composition: NleComposition, lockedTracks: ReadonlySet<string>,
  trims: readonly Extract<NleCommand, { kind: "item.trim" }>[],
  sourceForItem: (item: NleItem) => NleSourceTimeBounds | undefined = () => undefined,
): NleCommand[] {
  const index = indexNleComposition(composition);
  const neighborsByTrack = new Map<string, ReturnType<typeof trimTrackNeighborLimits>>();
  return trims.flatMap(({ id, edge, at }) => {
    const { item, track } = index.item(id)!;
    if (lockedTracks.has(track.id)) throw new Error(`NLE Studio Track ${track.name} is locked.`);
    const neighbors = neighborsByTrack.get(track.id) ?? trimTrackNeighborLimits(track);
    neighborsByTrack.set(track.id, neighbors);
    assertOrdinaryTrim(composition, track, item, edge, at, neighbors.get(id)?.[edge]);
    const prepare = planTrimEdge(item, edge, at, sourceForItem(item));
    return prepare === undefined ? [] : [prepare];
  });
}

/** Validate one edge's window and supply any source preparation for the atomic edit. */
export function planTrimEdge(
  item: NleItem, edge: TrimEdge, at: ExactTemporalValue, source: NleSourceTimeBounds | undefined,
): NleCommand | undefined {
  const zero = exactTemporalZero();
  const offset = subtractExactTemporalValues(at, item.start);
  const range = edge === "start" ? { start: offset, end: item.duration } : { start: zero, end: offset };
  const duration = subtractExactTemporalValues(range.end, range.start);
  if (compare(at, zero) < 0 || compare(duration, zero) <= 0) {
    throw new Error(`NLE Item ${item.id} trim must keep a positive duration inside Programme time.`);
  }
  const expands = compare(range.start, zero) < 0 || compare(range.end, item.duration) > 0;
  if (item.kind === "adjust" || (item.kind === "present" && item.source === "media-frame")) {
    sliceNleTimeMapping(item.kind === "adjust" ? item.controlTime : item.sourceTime, item.duration, range);
    return;
  }
  if (expands && source === undefined) throw new Error(`NLE Item ${item.id} requires readable source bounds to extend.`);
  const constantTime = expands && source?.kind === "constant"
    ? nleLinearTimeMapping(item.duration, zero, { numerator: 0, denominator: 1 }) : undefined;
  if (item.kind === "present" && item.source === "composition") {
    const resized = { ...item, ...sliceNleCompositionTime(item, range), duration };
    if (source?.kind === "timed" && source.duration !== undefined) {
      nleCompositionSourceMap(resized, { id: item.composition, duration: source.duration });
    }
  } else {
    const mapping = sliceNleTimeMapping(constantTime ?? item.sourceTime, item.duration, range);
    if (expands && source?.kind === "timed" && source.duration !== undefined) {
      assertTemporalMapPieces(mapping.pieces,
        sealLocalTemporalDomain({ id: `${item.id}:trim`, duration }),
        sealLocalTemporalDomain({ id: `${item.id}:source`, duration: source.duration }));
    }
  }
  for (const process of [...item.picture?.processes ?? [], ...item.audio?.processes ?? []]) {
    sliceNleProcessTime(process.controlTime, item.duration, range);
  }
  if (constantTime !== undefined) return { kind: "item.retime", id: item.id, time: constantTime };
}

const minimumPointerDuration: ExactTemporalValue = { ticks: "1", timeBase: { numerator: 1, denominator: studioPointerTimeBase } };
function minimumDuration(item: NleItem): ExactTemporalValue {
  return compare(item.duration, minimumPointerDuration) < 0 ? item.duration : minimumPointerDuration;
}

/** Exact authored limits win; unknown source limits are located to pointer precision. */
function farthestTime(anchor: ExactTemporalValue, limit: ExactTemporalValue,
  accepts: (at: ExactTemporalValue) => boolean): ExactTemporalValue {
  if (compare(anchor, limit) === 0 || accepts(limit)) return limit;
  const direction = compare(limit, anchor) > 0 ? 1n : -1n;
  const ticks = (value: ExactTemporalValue) => {
    const r = exactTemporalRational(value), n = r.numerator * BigInt(studioPointerTimeBase);
    return n / r.denominator;
  };
  const origin = ticks(anchor), extent = (ticks(limit) - origin) * direction;
  const at = (distance: bigint): ExactTemporalValue => ({ ticks: String(origin + direction * distance), timeBase: minimumPointerDuration.timeBase });
  let accepted = 0n, rejected = 1n;
  while (rejected < extent && accepts(at(rejected))) { accepted = rejected; rejected = rejected * 2n < extent ? rejected * 2n : extent; }
  while (rejected - accepted > 1n) {
    const middle = (accepted + rejected) / 2n;
    if (accepts(at(middle))) accepted = middle; else rejected = middle;
  }
  return accepted === 0n ? anchor : at(accepted);
}

function projectEdgeRange(current: ExactTemporalValue, minimum: ExactTemporalValue, maximum: ExactTemporalValue,
  accepts: (at: ExactTemporalValue) => boolean): NleStudioTimeRange | undefined {
  if (compare(maximum, minimum) < 0) return;
  const range = { minimum: farthestTime(current, minimum, accepts), maximum: farthestTime(current, maximum, accepts) };
  if (compare(range.minimum, range.maximum) === 0) return;
  return range;
}

/** Prepare both authored source windows in the same edit, using the normal trim constraints. */
export function prepareRoll(
  left: NleItem, right: NleItem, at: ExactTemporalValue,
  sourceForItem: (item: NleItem) => NleSourceTimeBounds | undefined,
): NleCommand[] {
  const result = [
    planTrimEdge(left, "end", at, sourceForItem(left)),
    planTrimEdge(right, "start", at, sourceForItem(right)),
  ].filter(command => command !== undefined);
  return [...result, { kind: "item.roll", left: left.id, right: right.id, at }];
}

/** Present the connected legal time range for one shared cut. */
export function projectRollRange(
  project: NleProject, left: NleItem, right: NleItem,
  sourceForItem: (item: NleItem) => NleSourceTimeBounds | undefined,
): NleStudioTimeRange | undefined {
  const minimum = addExactTemporalValues(left.start, minimumDuration(left));
  const maximum = subtractExactTemporalValues(nleItemEnd(right), minimumDuration(right));
  const current = right.start;
  return projectEdgeRange(current, minimum, maximum, at => {
    if (compare(at, current) === 0) return true;
    try {
      applyNleTransaction(project, { commands: prepareRoll(left, right, at, sourceForItem) });
      return true;
    } catch {
      return false;
    }
  });
}

/** Project the connected legal range around the current edge independently of the editing grid. */
export function projectTrimRange(
  project: NleProject, composition: NleComposition, item: NleItem, edge: TrimEdge, rate: TemporalRate,
  source: NleSourceTimeBounds | undefined, neighbor: ExactTemporalValue | undefined,
): NleStudioTimeRange | undefined {
  if (transitionOwnsEdge(composition, item, edge)) return;
  const end = nleItemEnd(item);
  const minimum = edge === "start" ? neighbor ?? exactTemporalZero()
    : addExactTemporalValues(item.start, minimumDuration(item));
  const maximum = edge === "end" ? neighbor ?? studioFrameTime(Number.MAX_SAFE_INTEGER, rate)
    : subtractExactTemporalValues(end, minimumDuration(item));
  const current = edge === "start" ? item.start : end;
  const related = composition.transitions.some(value => value.outgoing === item.id || value.incoming === item.id)
    || composition.mattes.some(value => value.content === item.id || value.matte === item.id)
    || (edge === "end" && compare(end, nleCompositionDuration(project, composition)) === 0
      && project.compositions.some(value => value.tracks.some(track => track.items.some(candidate =>
        candidate.kind === "present" && candidate.source === "composition" && candidate.composition === composition.id))));
  const accepts = (at: ExactTemporalValue): boolean => {
    try {
      if (compare(at, current) === 0) return true;
      const prepare = planTrimEdge(item, edge, at, source);
      if (related) applyNleTransaction(project, { commands: [
        ...(prepare === undefined ? [] : [prepare]), { kind: "item.trim", id: item.id, edge, at },
      ] });
      return true;
    } catch {
      return false;
    }
  };
  return projectEdgeRange(current, minimum, maximum, accepts);
}
