import {
  flattenNleAllTracks,
  flattenNlePictureTracks,
  forEachNlePictureInput,
  indexNleComposition,
  nleCompositionSourceMap,
  nleItemEnd,
  nleLinearTimeMapping,
  nlePictureInputSourceMap,
  nleTransitionWindow,
  sliceNleCompositionTime,
  sliceNleProcessTime,
  sliceNleProcessWindow,
  sliceNleTimeMapping,
  type NleCommand,
  type NleComposition,
  type NleCompositionItem,
  type NleItem,
  type NlePictureInput,
  type NlePictureSignalTrack,
  type NleProject,
  type NleSourceTimeBounds,
  type NleTimelineItemBase,
  type NleTrack,
} from "../index.js";
import {
  addExactTemporalValues,
  assertTemporalMapPieces,
  compareExactTemporalValues,
  exactTemporalValue,
  exactTemporalZero,
  exactTemporalRational,
  isAffineTemporalMapPiece,
  scaleExactTemporalValue,
  sealLocalTemporalDomain,
  subtractExactTemporalValues,
  type ExactTemporalValue,
  type Rational,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import { studioFramePosition, studioFrameTime, studioPointerTimeBase } from "./timeline-time.js";
import type { NleStudioCrossfadeAudioRoom, NleStudioTimeRange } from "./protocol.js";

type TrimEdge = "start" | "end";
const compare = compareExactTemporalValues;

type CutRelation = NleComposition["picture"]["transitions"][number] | NleComposition["audio"]["crossfades"][number];

export type CutRelationIndex = {
  readonly byOutgoing: ReadonlyMap<string, CutRelation>;
  readonly byIncoming: ReadonlyMap<string, CutRelation>;
};

function cutRelations(composition: NleComposition): readonly CutRelation[] {
  return [...composition.picture.transitions, ...composition.audio.crossfades];
}

/** O(T) index of transition and crossfade endpoints for O(1) trim and roll bound checks. */
export function indexCutRelations(composition: NleComposition): CutRelationIndex {
  const byOutgoing = new Map<string, CutRelation>();
  const byIncoming = new Map<string, CutRelation>();
  for (const relation of cutRelations(composition)) {
    byOutgoing.set(relation.outgoing, relation);
    byIncoming.set(relation.incoming, relation);
  }
  return { byOutgoing, byIncoming };
}

function transitionOwnsEdge(
  composition: NleComposition, item: NleItem, edge: TrimEdge, relations?: CutRelationIndex,
): boolean {
  if (relations !== undefined) {
    return edge === "start" ? relations.byIncoming.has(item.id) : relations.byOutgoing.has(item.id);
  }
  return cutRelations(composition).some(value => (edge === "start" ? value.incoming : value.outgoing) === item.id);
}

/** First occupied time outward from each edge, using exact half-open Item windows. */
export function trimTrackNeighborLimits(track: { readonly items: readonly NleTimelineItemBase[] }) {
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

export function assertOrdinaryTrim(composition: NleComposition, track: NleTrack | NlePictureSignalTrack, item: NleItem, edge: TrimEdge,
  at: ExactTemporalValue, neighbor: ExactTemporalValue | undefined): void {
  if (transitionOwnsEdge(composition, item, edge)) {
    const label = composition.audio.crossfades.some(value => (edge === "start" ? value.incoming : value.outgoing) === item.id)
      ? "Audio Crossfade"
      : "Transition";
    throw new Error(`NLE Item ${item.id} ${edge} edge is controlled by its ${label}.`);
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
    const standard = index.item(id);
    if (standard === undefined) {
      const control = index.cameraItem(id) ?? index.rigItem(id);
      if (control === undefined) throw new Error(`Unknown NLE Item ${id} in Composition ${composition.id}.`);
      const track = control.medium === "camera" ? control.camera : control.rig;
      if (lockedTracks.has(track.id)) throw new Error(`NLE Studio Track ${track.name ?? track.id} is locked.`);
      const neighbors = neighborsByTrack.get(track.id) ?? trimTrackNeighborLimits(track);
      neighborsByTrack.set(track.id, neighbors);
      const neighbor = neighbors.get(id)?.[edge];
      if (neighbor !== undefined && (edge === "start" ? compare(at, neighbor) < 0 : compare(at, neighbor) > 0)) {
        throw new Error(`NLE Item ${id} ${edge} edge reaches another Item on Track ${track.id}.`);
      }
      const zero = exactTemporalZero();
      const end = nleItemEnd(control.item);
      const nextStart = edge === "start" ? at : control.item.start;
      const nextEnd = edge === "end" ? at : end;
      if (compare(nextStart, zero) < 0 || compare(nextEnd, nextStart) <= 0) {
        throw new Error(`NLE Item ${id} trim must keep a positive duration inside Programme time.`);
      }
      return [];
    }
    const { item, track } = standard;
    if (lockedTracks.has(track.id)) throw new Error(`NLE Studio Track ${track.name ?? track.id} is locked.`);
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
  if (item.kind === "adjust") {
    for (const process of item.processes) {
      const window = sliceNleProcessWindow(process.activeRange, item.duration, range);
      if (window !== undefined) sliceNleProcessTime(process.controlTime, window.oldDuration, window.range);
    }
    return;
  }
  if (item.kind === "present" && item.source === "media" && item.sourceTime.pieces.length > 0
      && item.sourceTime.pieces.every(p => isAffineTemporalMapPiece(p) && p.rate.numerator === 0 && p.wrap === undefined)) {
    sliceNleTimeMapping(item.sourceTime, item.duration, range);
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
  const itemProcesses = "picture" in item ? (item.picture.processes ?? []) : (item.processes ?? []);
  for (const process of itemProcesses) {
    const window = sliceNleProcessWindow(process.activeRange, item.duration, range);
    if (window !== undefined) sliceNleProcessTime(process.controlTime, window.oldDuration, window.range);
  }
  if (constantTime !== undefined) return { kind: "item.retime", id: item.id, time: constantTime };
}

const minimumPointerDuration: ExactTemporalValue = { ticks: "1", timeBase: { numerator: 1, denominator: studioPointerTimeBase } };
function minimumDuration(item: NleItem): ExactTemporalValue {
  return compare(item.duration, minimumPointerDuration) < 0 ? item.duration : minimumPointerDuration;
}

const maxTime = (left: ExactTemporalValue, right: ExactTemporalValue) => compare(left, right) >= 0 ? left : right;
const minTime = (left: ExactTemporalValue, right: ExactTemporalValue) => compare(left, right) <= 0 ? left : right;

function floorPointerTime(rational: Rational): ExactTemporalValue {
  const num = rational.numerator * BigInt(studioPointerTimeBase);
  const ticks = num >= 0n ? num / rational.denominator : -((-num + rational.denominator - 1n) / rational.denominator);
  return { ticks: String(ticks), timeBase: minimumPointerDuration.timeBase };
}

function ceilPointerTime(rational: Rational): ExactTemporalValue {
  const num = rational.numerator * BigInt(studioPointerTimeBase);
  const ticks = num >= 0n ? (num + rational.denominator - 1n) / rational.denominator : -((-num) / rational.denominator);
  return { ticks: String(ticks), timeBase: minimumPointerDuration.timeBase };
}

function rationalToExact(rational: Rational, direction: "floor" | "ceil"): ExactTemporalValue {
  try {
    return exactTemporalValue(rational);
  } catch {
    return direction === "floor" ? floorPointerTime(rational) : ceilPointerTime(rational);
  }
}

/** Exact analytical outward limit for affine source-time boundaries, avoiding 50+ binary-search steps. */
function analyticalSourceLimit(
  item: NleItem, edge: TrimEdge, source: NleSourceTimeBounds | undefined,
): ExactTemporalValue | undefined {
  if (item.kind === "adjust") return undefined;
  const current = edge === "start" ? item.start : nleItemEnd(item);
  if (source === undefined) return current;
  if (source.kind === "constant" || source.duration === undefined) return undefined;
  if (item.source === "composition" && item.sourceWindow !== undefined) return undefined;
  const zero = exactTemporalZero();
  const pieces = item.sourceTime.pieces;
  const piece = edge === "start"
    ? (pieces[0] !== undefined && compare(pieces[0].target.start, zero) === 0 ? pieces[0] : undefined)
    : (pieces.at(-1) !== undefined && compare(pieces.at(-1)!.target.end, item.duration) === 0 ? pieces.at(-1) : undefined);
  if (piece === undefined) return current;
  if (!("rate" in piece)) return undefined;
  if (piece.wrap !== undefined || piece.rate.numerator === 0) return undefined;
  const rNum = BigInt(piece.rate.numerator);
  const rDen = BigInt(piece.rate.denominator);
  const d = exactTemporalRational(source.duration);
  const s0 = exactTemporalRational(piece.sourceAtStart);
  if (edge === "start") {
    // Moving start earlier by dt changes source at start by -r * dt.
    const headroomNum = rNum > 0n
      ? s0.numerator * rDen
      : (d.numerator * s0.denominator - s0.numerator * d.denominator) * rDen;
    const headroomDen = (rNum > 0n ? s0.denominator : d.denominator * s0.denominator) * (rNum > 0n ? rNum : -rNum);
    if (headroomNum <= 0n) return current;
    const startR = exactTemporalRational(item.start);
    const limitNum = startR.numerator * headroomDen - headroomNum * startR.denominator;
    const limitDen = startR.denominator * headroomDen;
    if (limitNum <= 0n) return zero;
    return rationalToExact({ numerator: limitNum, denominator: limitDen }, "ceil");
  }
  const span = exactTemporalRational(subtractExactTemporalValues(piece.target.end, piece.target.start));
  const sEndNum = s0.numerator * span.denominator * rDen + rNum * span.numerator * s0.denominator;
  const sEndDen = s0.denominator * span.denominator * rDen;
  const headroomNum = rNum > 0n
    ? (d.numerator * sEndDen - sEndNum * d.denominator) * rDen
    : sEndNum * rDen;
  const headroomDen = (rNum > 0n ? d.denominator * sEndDen : sEndDen) * (rNum > 0n ? rNum : -rNum);
  if (headroomNum <= 0n) return current;
  const endR = exactTemporalRational(current);
  const limitNum = endR.numerator * headroomDen + headroomNum * endR.denominator;
  const limitDen = endR.denominator * headroomDen;
  return rationalToExact({ numerator: limitNum, denominator: limitDen }, "floor");
}

function halfDuration(duration: ExactTemporalValue): ExactTemporalValue {
  const r = exactTemporalRational(duration);
  return rationalToExact({ numerator: r.numerator, denominator: r.denominator * 2n }, "ceil");
}

function tightenRelationBounds(
  composition: NleComposition, item: NleItem, edge: TrimEdge,
  minimum: ExactTemporalValue, maximum: ExactTemporalValue,
  relations?: CutRelationIndex,
): { minimum: ExactTemporalValue; maximum: ExactTemporalValue } {
  if (relations !== undefined) {
    if (edge === "start") {
      const outgoing = relations.byOutgoing.get(item.id);
      if (outgoing !== undefined) {
        maximum = minTime(maximum, nleTransitionWindow(nleItemEnd(item), outgoing.duration).start);
      }
    } else {
      const incoming = relations.byIncoming.get(item.id);
      if (incoming !== undefined) {
        minimum = maxTime(minimum, nleTransitionWindow(item.start, incoming.duration).end);
      }
    }
    return { minimum, maximum };
  }
  const all = cutRelations(composition);
  if (edge === "start") {
    for (const outgoing of all) {
      if (outgoing.outgoing === item.id) {
        maximum = minTime(maximum, nleTransitionWindow(nleItemEnd(item), outgoing.duration).start);
      }
    }
  } else {
    for (const incoming of all) {
      if (incoming.incoming === item.id) {
        minimum = maxTime(minimum, nleTransitionWindow(item.start, incoming.duration).end);
      }
    }
  }
  return { minimum, maximum };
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
  context?: { readonly composition: NleComposition; readonly relations?: CutRelationIndex },
): NleStudioTimeRange | undefined {
  const current = right.start;
  if (left.id === right.id || compare(nleItemEnd(left), current) !== 0) return;
  const rightEnd = nleItemEnd(right);
  let minimum = addExactTemporalValues(left.start, minimumDuration(left));
  let maximum = subtractExactTemporalValues(rightEnd, minimumDuration(right));
  const composition = context?.composition ?? project.compositions.find(comp =>
    flattenNleAllTracks(comp).some(track => track.items.some(candidate => candidate.id === left.id)));
  const relations = context?.relations ?? (composition === undefined ? undefined : indexCutRelations(composition));
  const outgoingLeft = relations?.byOutgoing.get(left.id);
  const cutTransition = outgoingLeft !== undefined && outgoingLeft.incoming === right.id ? outgoingLeft : undefined;
  const beforeLeft = relations?.byIncoming.get(left.id);
  const afterRight = relations?.byOutgoing.get(right.id);
  const beforeEnd = beforeLeft === undefined ? undefined : nleTransitionWindow(left.start, beforeLeft.duration).end;
  const afterStart = afterRight === undefined ? undefined : nleTransitionWindow(rightEnd, afterRight.duration).start;
  if (composition !== undefined) {
    const half = cutTransition === undefined ? exactTemporalZero() : halfDuration(cutTransition.duration);
    if (cutTransition !== undefined) {
      minimum = maxTime(minimum, addExactTemporalValues(left.start, half));
      maximum = minTime(maximum, subtractExactTemporalValues(rightEnd, half));
    }
    if (beforeEnd !== undefined) {
      minimum = maxTime(minimum, addExactTemporalValues(beforeEnd, half));
    }
    if (afterStart !== undefined) {
      maximum = minTime(maximum, subtractExactTemporalValues(afterStart, half));
    }
  }
  const leftSource = sourceForItem(left);
  const rightSource = sourceForItem(right);
  const leftSourceMax = analyticalSourceLimit(left, "end", leftSource);
  if (leftSourceMax !== undefined) maximum = minTime(maximum, leftSourceMax);
  const rightSourceMin = analyticalSourceLimit(right, "start", rightSource);
  if (rightSourceMin !== undefined) minimum = maxTime(minimum, rightSourceMin);
  return projectEdgeRange(current, minimum, maximum, at => {
    if (compare(at, current) === 0) return true;
    if (compare(at, left.start) <= 0 || compare(at, rightEnd) >= 0) return false;
    if (cutTransition !== undefined) {
      const cutWindow = nleTransitionWindow(at, cutTransition.duration);
      if (compare(cutWindow.start, left.start) < 0 || compare(cutWindow.end, rightEnd) > 0) return false;
      if (beforeEnd !== undefined && compare(beforeEnd, cutWindow.start) > 0) return false;
      if (afterStart !== undefined && compare(cutWindow.end, afterStart) > 0) return false;
    } else {
      if (beforeEnd !== undefined && compare(beforeEnd, at) > 0) return false;
      if (afterStart !== undefined && compare(at, afterStart) > 0) return false;
    }
    try {
      planTrimEdge(left, "end", at, leftSource);
      planTrimEdge(right, "start", at, rightSource);
      return true;
    } catch {
      return false;
    }
  });
}

/** Project independent outgoing tail and incoming lead audio headroom (in edit frames), matching extendAudioSourceWindow. */
export function projectCrossfadeAudioRoom(
  left: NleItem,
  right: NleItem,
  leftSource: NleSourceTimeBounds | undefined,
  rightSource: NleSourceTimeBounds | undefined,
  rate: TemporalRate,
): NleStudioCrossfadeAudioRoom {
  const zero = exactTemporalZero();
  let outgoingTailFrames = 0;
  if (left.kind === "present" && left.source === "media" && leftSource?.kind === "timed" && leftSource.duration !== undefined) {
    const last = left.sourceTime.pieces.at(-1);
    if (last !== undefined && "rate" in last && last.rate.numerator > 0 && last.wrap === undefined) {
      const lastSpan = subtractExactTemporalValues(last.target.end, last.target.start);
      const sourceAtEnd = addExactTemporalValues(last.sourceAtStart, scaleExactTemporalValue(lastSpan, last.rate));
      if (compare(leftSource.duration, sourceAtEnd) > 0) {
        const maxTailSrc = subtractExactTemporalValues(leftSource.duration, sourceAtEnd);
        const tailProgramme = scaleExactTemporalValue(maxTailSrc, { numerator: last.rate.denominator, denominator: last.rate.numerator });
        outgoingTailFrames = studioFramePosition(tailProgramme, rate);
      }
    }
  }
  let incomingLeadFrames = 0;
  if (right.kind === "present" && right.source === "media" && rightSource?.kind === "timed" && rightSource.duration !== undefined) {
    const first = right.sourceTime.pieces[0];
    if (first !== undefined && "rate" in first && first.rate.numerator > 0 && first.wrap === undefined) {
      if (compare(first.sourceAtStart, zero) > 0) {
        const leadProgramme = scaleExactTemporalValue(first.sourceAtStart, { numerator: first.rate.denominator, denominator: first.rate.numerator });
        incomingLeadFrames = studioFramePosition(leadProgramme, rate);
      }
    }
  }
  return { outgoingTailFrames, incomingLeadFrames };
}

export function projectControlItemTrimRange(
  item: NleTimelineItemBase,
  edge: TrimEdge,
  rate: TemporalRate,
  neighbor: ExactTemporalValue | undefined,
): NleStudioTimeRange | undefined {
  const end = nleItemEnd(item);
  const minDur = compare(item.duration, minimumPointerDuration) < 0 ? item.duration : minimumPointerDuration;
  const minimum = edge === "start" ? neighbor ?? exactTemporalZero() : addExactTemporalValues(item.start, minDur);
  const maximum = edge === "end" ? neighbor ?? studioFrameTime(Number.MAX_SAFE_INTEGER, rate) : subtractExactTemporalValues(end, minDur);
  if (compare(minimum, maximum) > 0) return undefined;
  return { minimum, maximum };
}

export type NestedSourceEndGuard = {
  readonly hasReferrers: boolean;
  isSoleSourceEndTrack(trackId: string): boolean;
  isSoleSourceEndItem(itemId: string): boolean;
  acceptsTrackEnd(newTrackEnd: ExactTemporalValue): boolean;
  acceptsItemEnd(newItemEnd: ExactTemporalValue): boolean;
};

type NestedCompositionReferrers = {
  readonly items: readonly NleCompositionItem[];
  readonly pictureInputs: readonly {
    readonly id: string;
    readonly duration: ExactTemporalValue;
    readonly input: Extract<NlePictureInput, { readonly source: "composition" }>;
  }[];
};

function collectNestedCompositionReferrers(project: NleProject, targetId: string): NestedCompositionReferrers {
  const items: NleCompositionItem[] = [];
  const pictureInputs: {
    readonly id: string;
    readonly duration: ExactTemporalValue;
    readonly input: Extract<NlePictureInput, { readonly source: "composition" }>;
  }[] = [];
  for (const comp of project.compositions) {
    for (const track of flattenNlePictureTracks(comp.picture.tracks)) {
      for (const item of track.items) {
        if (item.kind === "present" && item.source === "composition" && item.composition === targetId) items.push(item);
      }
    }
    for (const signal of comp.picture.signals ?? []) {
      for (const item of signal.items) {
        if (item.source === "composition" && item.composition === targetId) items.push(item);
      }
    }
    for (const track of comp.audio.tracks) {
      for (const item of track.items) {
        if (item.source === "composition" && item.composition === targetId) items.push(item);
      }
    }
    forEachNlePictureInput(comp, (entry) => {
      if (entry.input.source !== "composition" || entry.input.composition !== targetId) return;
      const id = entry.kind === "component"
        ? `${entry.item.id}:picture-input:${entry.port}`
        : entry.kind === "process"
          ? `${entry.item.id}:${entry.process.id}:${entry.slot === "mask" ? "mask" : entry.port}`
          : entry.kind === "adjust"
            ? `${entry.item.id}:mask`
            : entry.kind === "stack"
              ? `${entry.stack.id}:${entry.process === undefined ? "mask" : `${entry.process.id}:${entry.slot === "mask" ? "mask" : entry.port}`}`
              : entry.kind === "space"
                ? `${entry.space.id}:mask`
                : `${entry.transition.id}:picture-input:${entry.port}`;
      const scopeDuration = entry.scopeDuration ?? entry.input.sourceTime.pieces.at(-1)?.target.end;
      if (scopeDuration !== undefined) pictureInputs.push({ id, duration: scopeDuration, input: entry.input });
    });
  }
  return { items, pictureInputs };
}

/**
 * Single-owner validator for nested composition `sourceEnd` constraints (matching `assertNleProject`).
 * Built once per composition observation and shared by `projectTrimRange` and `projectClosableGaps`
 * so neither has to clone or re-validate the entire `NleProject` via `applyNleTransaction`.
 */
export function createNestedSourceEndGuard(
  project: NleProject,
  composition: NleComposition,
): NestedSourceEndGuard {
  const referrers = collectNestedCompositionReferrers(project, composition.id);
  const hasReferrers = referrers.items.length > 0 || referrers.pictureInputs.length > 0;
  if (!hasReferrers) {
    return {
      hasReferrers: false,
      isSoleSourceEndTrack: () => false,
      isSoleSourceEndItem: () => false,
      acceptsTrackEnd: () => true,
      acceptsItemEnd: () => true,
    };
  }

  let currentSourceEnd = exactTemporalZero();
  let topTrackCount = 0;
  let topTrackId: string | undefined;
  let secondTrackSourceEnd = exactTemporalZero();
  let topItemCount = 0;
  let topItemId: string | undefined;
  let secondItemSourceEnd = exactTemporalZero();

  const trackMaxEnds: { readonly id: string; readonly maxEnd: ExactTemporalValue }[] = [];
  const collectTrack = (trackId: string, items: readonly NleItem[]) => {
    let trackMax = exactTemporalZero();
    for (const item of items) {
      if ("kind" in item && item.kind === "adjust") continue;
      const end = nleItemEnd(item);
      if (compare(end, trackMax) > 0) trackMax = end;
      const itemCmp = compare(end, currentSourceEnd);
      if (itemCmp > 0) {
        secondItemSourceEnd = currentSourceEnd;
        currentSourceEnd = end;
        topItemCount = 1;
        topItemId = item.id;
      } else if (itemCmp === 0) {
        topItemCount += 1;
        topItemId = undefined;
      } else if (compare(end, secondItemSourceEnd) > 0) {
        secondItemSourceEnd = end;
      }
    }
    trackMaxEnds.push({ id: trackId, maxEnd: trackMax });
  };
  for (const track of flattenNlePictureTracks(composition.picture.tracks)) collectTrack(track.id, track.items);
  for (const track of composition.audio.tracks) collectTrack(track.id, track.items);
  for (const entry of trackMaxEnds) {
    const cmp = compare(entry.maxEnd, currentSourceEnd);
    if (cmp === 0) {
      topTrackCount += 1;
      topTrackId = topTrackCount === 1 ? entry.id : undefined;
    } else if (compare(entry.maxEnd, secondTrackSourceEnd) > 0) {
      secondTrackSourceEnd = entry.maxEnd;
    }
  }

  const acceptsDuration = (duration: ExactTemporalValue): boolean => {
    if (compare(duration, currentSourceEnd) >= 0) return true;
    const domain = sealLocalTemporalDomain({ id: `${composition.id}:time`, duration });
    try {
      for (const item of referrers.items) nleCompositionSourceMap(item, domain);
      for (const { id, duration: scopeDuration, input } of referrers.pictureInputs) {
        if (input.sourceTime.pieces.length === 0) continue;
        nlePictureInputSourceMap(input, scopeDuration, domain, id);
      }
      return true;
    } catch {
      return false;
    }
  };

  const soleTrackId = topTrackCount === 1 ? topTrackId : undefined;
  const soleItemId = topItemCount === 1 ? topItemId : undefined;
  return {
    hasReferrers: true,
    isSoleSourceEndTrack: (trackId) => soleTrackId !== undefined && soleTrackId === trackId,
    isSoleSourceEndItem: (itemId) => soleItemId !== undefined && soleItemId === itemId,
    acceptsTrackEnd: (newTrackEnd) => acceptsDuration(maxTime(secondTrackSourceEnd, newTrackEnd)),
    acceptsItemEnd: (newItemEnd) => acceptsDuration(maxTime(secondItemSourceEnd, newItemEnd)),
  };
}

/** Project the connected legal range around the current edge independently of the editing grid. */
export function projectTrimRange(
  project: NleProject, composition: NleComposition, item: NleItem, edge: TrimEdge, rate: TemporalRate,
  source: NleSourceTimeBounds | undefined, neighbor: ExactTemporalValue | undefined,
  compositionMeta?: {
    readonly nestedSourceEnd?: NestedSourceEndGuard;
    readonly relations?: CutRelationIndex;
  },
): NleStudioTimeRange | undefined {
  if (transitionOwnsEdge(composition, item, edge, compositionMeta?.relations)) return;
  const end = nleItemEnd(item);
  let minimum = edge === "start" ? neighbor ?? exactTemporalZero()
    : addExactTemporalValues(item.start, minimumDuration(item));
  let maximum = edge === "end" ? neighbor ?? studioFrameTime(Number.MAX_SAFE_INTEGER, rate)
    : subtractExactTemporalValues(end, minimumDuration(item));
  const current = edge === "start" ? item.start : end;
  const relationBounds = tightenRelationBounds(composition, item, edge, minimum, maximum, compositionMeta?.relations);
  minimum = relationBounds.minimum;
  maximum = relationBounds.maximum;
  const sourceLimit = analyticalSourceLimit(item, edge, source);
  if (sourceLimit !== undefined) {
    if (edge === "start") minimum = maxTime(minimum, sourceLimit);
    else maximum = minTime(maximum, sourceLimit);
  }
  const nestedGuard = edge === "end"
    ? (compositionMeta?.nestedSourceEnd ?? createNestedSourceEndGuard(project, composition))
    : undefined;
  const checkNestedTail = nestedGuard !== undefined && nestedGuard.isSoleSourceEndItem(item.id);
  const accepts = (at: ExactTemporalValue): boolean => {
    try {
      if (compare(at, current) === 0) return true;
      planTrimEdge(item, edge, at, source);
      if (checkNestedTail && compare(at, current) < 0 && !nestedGuard.acceptsItemEnd(at)) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  };
  return projectEdgeRange(current, minimum, maximum, accepts);
}
